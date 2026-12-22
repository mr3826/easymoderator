'use strict';

/**
 * Merchant payment scenarios migrated from the retired quarantine suite
 * tests/smart-payment-detection.test.js (Mocha/Chai + destructive force-sync).
 *
 * Service-backed and real-repository coverage instead of the removed
 * smart-payment-detection.service.js:
 *   - OrderSessionService.getEnabledPaymentGateways / processStep / claim flow
 *   - PaymentConfig canonical rows (COD, self-MFS wallet, merchant_gateway)
 *   - payment-claim.service + owner-notification owner-confirmation route
 *   - real JWT auth + verifyShopAccess / owner role middleware via supertest
 * Every external payment provider call is absent; only synthetic fixtures and
 * the disposable integration PostgreSQL/Redis are touched.
 */

const request = require('supertest');
const crypto = require('crypto');
const app = require('../../../app');
const models = require('../../entities');
const { sequelize } = require('../../../utils/database/database-setup');
const { generateAccessToken } = require('../../../utils/jwt.util');
const { syncSchema, truncateAll, seed, IDS, EXPECTED } = require('../../../../tests/meta-e2e/fixtures');
const OrderSessionService = require('../../order/order-session-standalone.service');
const paymentTaxonomy = require('../payment-taxonomy');
const paymentClaimService = require('../payment-claim.service');

const { PaymentConfig, TrxIDLog, PaymentTransaction, OwnerNotification, Order, AuditLog } = models;
const { User, UserShop, Customer } = models;
const OrderSession = require('../../order/order-session.entity');

let OWNER_A;
let STAFF_A;
let OWNER_B;
let seq = 0;

const nextId = () => `${Date.now().toString(36)}${(seq += 1).toString(36)}${crypto.randomBytes(3).toString('hex')}`;

const makeUser = async (shopId, role, tag) => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const user = await User.create({
        email: `payment-${tag}-${suffix}@example.test`,
        password: 'unused-test-hash',
        full_name: `Payment ${tag}`,
        settings: {},
    });
    await UserShop.create({ user_id: user.id, shop_id: shopId, role, is_active: true });
    const token = generateAccessToken({
        userId: user.id,
        email: user.email,
        shopId,
        tokenVersion: user.token_version || 0,
        mfaVerified: true,
    });
    return { user, auth: `Bearer ${token}` };
};

const makeThread = async (psid = `8${String(++seq).padStart(4, '0')}000000000`) => {
    const customer = await Customer.create({
        shop_id: IDS.shopA,
        name: 'Synthetic Payment Customer',
        channel_type: 'messenger',
        channel_user_id: psid,
        meta_channel_id: IDS.channelA,
        messaging_consent: { facebook: { opted_in: true } },
    });
    return { customer, psid };
};

const createCodConfig = () => PaymentConfig.create({
    shop_id: IDS.shopA,
    gateway: 'cod',
    provider: 'cod',
    account_type: 'standard',
    is_enabled: true,
    is_preferred: false,
    verification_level: 'live_certified',
    config: {},
});

const createSelfMfsWallet = ({ number = '01711111111', enabled = true, preferred = true } = {}) => PaymentConfig.create({
    shop_id: IDS.shopA,
    gateway: 'self-mfs',
    provider: 'bkash',
    account_type: 'self',
    is_enabled: enabled,
    is_preferred: preferred,
    verification_level: 'configured_unverified',
    credentials: { mfs_type: 'bkash', mfs_mode: 'self', mfs_number: number },
    config: {},
});

const createMerchantGatewayConfig = () => PaymentConfig.create({
    shop_id: IDS.shopA,
    gateway: 'self-mfs',
    provider: 'bkash',
    account_type: 'merchant_gateway',
    is_enabled: true,
    is_preferred: false,
    verification_level: 'live_certified',
    credentials: {
        mfs_type: 'bkash',
        mfs_mode: 'business',
        app_key: 'synthetic-app-key',
        app_secret: 'synthetic-app-secret',
        username: 'synthetic-merchant-user',
    },
    config: {},
});

const resetPaymentRows = async () => {
    const shops = [IDS.shopA, IDS.shopB];
    await OwnerNotification.destroy({ where: { shop_id: shops } });
    await TrxIDLog.destroy({ where: { shop_id: shops } });
    await PaymentTransaction.destroy({ where: { shop_id: shops } });
    await OrderSession.destroy({ where: { shop_id: shops } });
    await Order.destroy({ where: { shop_id: shops } });
    await PaymentConfig.destroy({ where: { shop_id: shops } });
    await AuditLog.destroy({ where: { shop_id: shops } });
};

const startSession = async (thread, auth) => {
    const res = await request(app)
        .post('/api/order-session/start')
        .set('Authorization', auth)
        .send({
            customer_id: thread.customer.id,
            customer_channel_id: thread.psid,
            meta_channel_id: IDS.channelA,
            channel: 'messenger',
            initial_message: 'order',
            product_info: {
                id: IDS.knownProduct,
                name: EXPECTED.knownProductName,
                price: EXPECTED.knownProductPrice,
                quantity: 1,
            },
        });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.session_id).toBeTruthy();
    return res.body.session_id;
};

const step = async (sessionId, auth, answer) => {
    const res = await request(app)
        .post(`/api/order-session/${sessionId}/step`)
        .set('Authorization', auth)
        .send({ answer });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    return res.body;
};

const advanceToPaymentDecision = async (sessionId, auth) => {
    let body = await step(sessionId, auth, '1'); // quantity
    expect(body.current_step).toBe('ADD_MORE');
    body = await step(sessionId, auth, 'done');
    expect(body.current_step).toBe('COLLECTING_NAME');
    body = await step(sessionId, auth, 'Synthetic Customer');
    expect(body.current_step).toBe('COLLECTING_PHONE');
    body = await step(sessionId, auth, '01722222222');
    expect(body.current_step).toBe('COLLECTING_ADDRESS');
    body = await step(sessionId, auth, 'Synthetic delivery address 123');
    if (body.current_step === 'COLLECTING_ZONE') {
        body = await step(sessionId, auth, '1');
    }
    return body;
};

const readSession = (sessionId) => OrderSession.findByPk(sessionId);

const createPendingOrder = async () => {
    const suffix = nextId();
    return Order.create({
        shop_id: IDS.shopA,
        customer_name: 'Synthetic Customer',
        customer_phone: '01722222222',
        order_number: `PAY-${suffix}`,
        total: 1907,
        subtotal: 1847,
        delivery_fee: 60,
        payment_status: 'pending',
        order_status: 'pending',
        fulfillment_status: 'unfulfilled',
        payment_method: 'self-mfs',
        items: [{
            product_id: IDS.knownProduct,
            name: EXPECTED.knownProductName,
            price: EXPECTED.knownProductPrice,
            quantity: 1,
        }],
        metadata: {},
    });
};

const paymentRowCounts = async () => ({
    trxLogs: await TrxIDLog.count({ where: { shop_id: IDS.shopA } }),
    transactions: await PaymentTransaction.count({ where: { shop_id: IDS.shopA } }),
    notifications: await OwnerNotification.count({ where: { shop_id: IDS.shopA } }),
    orders: await Order.count({ where: { shop_id: IDS.shopA } }),
});

beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.BKASH_ENABLED;
    await syncSchema();
    await truncateAll();
    await seed();
    OWNER_A = await makeUser(IDS.shopA, 'owner', 'owner-a');
    STAFF_A = await makeUser(IDS.shopA, 'staff', 'staff-a');
    OWNER_B = await makeUser(IDS.shopB, 'owner', 'owner-b');
}, 240000);

beforeEach(async () => {
    delete process.env.BKASH_ENABLED;
    await resetPaymentRows();
});

afterAll(async () => {
    await truncateAll();
    await sequelize.close();
});

describe('Merchant payment scenarios (retired quarantine coverage, real repository)', () => {
    test('COD-only: only COD is available, COD is recorded at zone hand-off, and no online/paid state exists', async () => {
        await createCodConfig();
        expect(await OrderSessionService.getEnabledPaymentGateways(IDS.shopA)).toEqual(['cod']);

        const thread = await makeThread();
        const sessionId = await startSession(thread, OWNER_A.auth);
        const body = await advanceToPaymentDecision(sessionId, OWNER_A.auth);

        expect(body.current_step).toBe('COLLECTING_NOTES');
        expect(body.prompt).toMatch(/COD|ক্যাশ অন ডেলিভারি/);
        expect(body.prompt).not.toMatch(/বিকাশ|bKash|নগদ|Nagad|Rocket/i);

        const session = await readSession(sessionId);
        expect(session.step_data.enabled_gateways).toEqual(['cod']);
        expect(session.step_data.payment_method).toBe('cod');

        const counts = await paymentRowCounts();
        expect(counts.orders).toBe(0);
        expect(counts.transactions).toBe(0);
        expect(counts.notifications).toBe(0);
        expect(counts.trxLogs).toBe(0);
    });

    test('COD + self-MFS: only configured options appear; choosing বিকাশে পাঠাব is intent, not payment receipt', async () => {
        await createCodConfig();
        await createSelfMfsWallet();
        expect(await OrderSessionService.getEnabledPaymentGateways(IDS.shopA)).toEqual(['cod', 'self-mfs']);

        const thread = await makeThread();
        const sessionId = await startSession(thread, OWNER_A.auth);
        let body = await advanceToPaymentDecision(sessionId, OWNER_A.auth);
        expect(body.current_step).toBe('COLLECTING_PAYMENT');
        expect(body.prompt).toMatch(/COD|ক্যাশ অন ডেলিভারি/);
        expect(body.prompt).toMatch(/বিকাশ|bKash/);
        expect(body.prompt).not.toMatch(/merchant|মার্চেন্ট/i);

        body = await step(sessionId, OWNER_A.auth, 'বিকাশে পাঠাব');
        expect(body.current_step).toBe('AWAITING_PAYMENT_CLAIM');
        expect(body.prompt).toContain('01711111111');

        let session = await readSession(sessionId);
        expect(session.step_data.payment_method).toBe('self-mfs');
        expect(session.step_data.payment_provider).toBe('bkash');
        expect(session.step_data.payment_wallet).toMatchObject({ provider: 'bkash', number: '01711111111' });
        // Selecting a method must never create a claim, notification, transaction, or order.
        expect(await paymentRowCounts()).toEqual({ trxLogs: 0, transactions: 0, notifications: 0, orders: 0 });

        // A bare payment claim statement without a TrxID is not settlement evidence.
        body = await step(sessionId, OWNER_A.auth, 'টাকা পাঠিয়েছি');
        expect(body.current_step).toBe('AWAITING_PAYMENT_CLAIM');
        session = await readSession(sessionId);
        expect(session.step_data.payment_claim_trx_id).toBeUndefined();
        expect(await paymentRowCounts()).toEqual({ trxLogs: 0, transactions: 0, notifications: 0, orders: 0 });

        body = await step(sessionId, OWNER_A.auth, 'skip');
        expect(body.current_step).toBe('COLLECTING_NOTES');
        expect(await paymentRowCounts()).toEqual({ trxLogs: 0, transactions: 0, notifications: 0, orders: 0 });
    });

    test('Missing or unavailable method: documented fallback/refusal, no silent substitution', async () => {
        // No configured payment accounts => documented COD fallback.
        expect(await OrderSessionService.getEnabledPaymentGateways(IDS.shopA)).toEqual(['cod']);

        // Disabled self-MFS account is ignored.
        await createSelfMfsWallet({ enabled: false });
        expect(await OrderSessionService.getEnabledPaymentGateways(IDS.shopA)).toEqual(['cod']);

        await PaymentConfig.destroy({ where: { shop_id: IDS.shopA } });
        await createCodConfig();
        await createSelfMfsWallet();

        const thread = await makeThread();
        const sessionId = await startSession(thread, OWNER_A.auth);
        let body = await advanceToPaymentDecision(sessionId, OWNER_A.auth);
        expect(body.current_step).toBe('COLLECTING_PAYMENT');

        // An unconfigured method is refused (re-prompt); it is never silently mapped to COD or self-MFS.
        body = await step(sessionId, OWNER_A.auth, 'paypal');
        expect(body.current_step).toBe('COLLECTING_PAYMENT');
        expect(body.prompt).toMatch(/COD|ক্যাশ অন ডেলিভারি/);
        expect(body.prompt).toMatch(/বিকাশ|bKash/);
        let session = await readSession(sessionId);
        expect(session.step_data.payment_method).toBeUndefined();

        // Enabled self-MFS row with no resolvable wallet number falls back to notes with no wallet prompt and no claim.
        await PaymentConfig.destroy({ where: { shop_id: IDS.shopA } });
        await createCodConfig();
        await createSelfMfsWallet();
        const walletRow = await PaymentConfig.findOne({ where: { shop_id: IDS.shopA, account_type: 'self' } });
        await walletRow.update({ credentials: { mfs_type: 'bkash', mfs_mode: 'self' } });
        expect(await paymentClaimService.resolvePaymentWallet(IDS.shopA)).toBeNull();

        const thread2 = await makeThread();
        const sessionId2 = await startSession(thread2, OWNER_A.auth);
        body = await advanceToPaymentDecision(sessionId2, OWNER_A.auth);
        body = await step(sessionId2, OWNER_A.auth, 'বিকাশে পাঠাব');
        expect(body.current_step).toBe('COLLECTING_NOTES');
        expect(body.prompt).not.toContain('01711111111');
        session = await readSession(sessionId2);
        expect(session.step_data.payment_method).toBe('self-mfs');
        expect(await paymentRowCounts()).toEqual({ trxLogs: 0, transactions: 0, notifications: 0, orders: 0 });
    });

    test('Multiple methods: merchant gateway stays inert/separate from self-MFS; owner confirmation remains required', async () => {
        await createCodConfig();
        await createSelfMfsWallet();
        const merchantRow = await createMerchantGatewayConfig();

        // Merchant payment (bKash gateway automation) is inert without BKASH_ENABLED and is not a self-MFS wallet.
        expect(paymentTaxonomy.isAutomatable(merchantRow)).toBe(false);
        expect(await OrderSessionService.getEnabledPaymentGateways(IDS.shopA)).toEqual(['cod', 'self-mfs']);
        const wallet = await paymentClaimService.resolvePaymentWallet(IDS.shopA);
        expect(wallet).toMatchObject({ provider: 'bkash', account_type: 'self', number: '01711111111' });
        expect(wallet.account_id).not.toBe(merchantRow.id);

        const thread = await makeThread();
        const sessionId = await startSession(thread, OWNER_A.auth);
        let body = await advanceToPaymentDecision(sessionId, OWNER_A.auth);
        expect(body.current_step).toBe('COLLECTING_PAYMENT');
        body = await step(sessionId, OWNER_A.auth, 'বিকাশে পাঠাব');
        expect(body.current_step).toBe('AWAITING_PAYMENT_CLAIM');
        expect(body.prompt).toContain('01711111111');
        expect(body.prompt).not.toMatch(/merchant|গেটওয়ে|gateway/i);
    });

    test('Claim intake → owner approval: claim is unverified, duplicates/wrong-shop/unauthorized actors change nothing', async () => {
        await createSelfMfsWallet();
        const order = await createPendingOrder();
        const trxId = 'BIC123456';

        const claimRes = await request(app)
            .post('/api/payment/claims')
            .set('Authorization', OWNER_A.auth)
            .send({ orderId: order.id, trxId, senderPhone: '01733333333', customerMessage: 'টাকা পাঠিয়েছি' });
        expect(claimRes.status).toBe(201);
        expect(claimRes.body).toMatchObject({ success: true, created: true, duplicate: false, status: 'payment_claimed' });
        expect(claimRes.body.reply.en).not.toMatch(/payment confirmed|paid/i);
        expect(claimRes.body.reply.bn).not.toMatch(/পেমেন্ট নিশ্চিত/);

        const trxLog = await TrxIDLog.findOne({ where: { shop_id: IDS.shopA, trx_id: trxId } });
        const txn = await PaymentTransaction.findOne({ where: { shop_id: IDS.shopA, transaction_id: trxId } });
        const notification = await OwnerNotification.findOne({
            where: { shop_id: IDS.shopA, type: 'payment_confirmation' },
            order: [['created_at', 'DESC']],
        });
        expect(trxLog).toBeTruthy();
        expect(trxLog.verified_at).toBeNull();
        expect(txn).toMatchObject({ status: 'payment_claimed', payment_gateway: null });
        expect(txn.verified_at).toBeNull();
        expect(Number(txn.amount)).toBe(1907);
        expect(notification).toBeTruthy();
        expect(notification.status).toBe('pending');
        expect(notification.customer_data.orderId).toBe(order.id);
        expect(notification.customer_data.transactionId).toBe(trxId);

        let storedOrder = await Order.findByPk(order.id);
        expect(storedOrder.payment_status).toBe('pending');
        expect(storedOrder.order_status).toBe('pending');
        expect(storedOrder.paid_at).toBeNull();

        // Duplicate claim event: no new ledger/transaction/notification.
        const duplicateRes = await request(app)
            .post('/api/payment/claims')
            .set('Authorization', OWNER_A.auth)
            .send({ orderId: order.id, trxId, senderPhone: '01733333333' });
        expect(duplicateRes.body).toMatchObject({ success: true, duplicate: true, created: false });
        expect(await TrxIDLog.count({ where: { shop_id: IDS.shopA } })).toBe(1);
        expect(await PaymentTransaction.count({ where: { shop_id: IDS.shopA } })).toBe(1);
        expect(await OwnerNotification.count({ where: { shop_id: IDS.shopA } })).toBe(1);

        // Wrong-shop actor: claim against another tenant's order fails and changes nothing.
        const crossShopClaim = await request(app)
            .post('/api/payment/claims')
            .set('Authorization', OWNER_B.auth)
            .send({ orderId: order.id, trxId: 'BIC999999' });
        expect(crossShopClaim.status).toBe(404);
        expect(await TrxIDLog.count({ where: { shop_id: IDS.shopA } })).toBe(1);
        expect(await TrxIDLog.count({ where: { shop_id: IDS.shopB } })).toBe(0);
        expect(await PaymentTransaction.count({ where: { shop_id: IDS.shopA } })).toBe(1);
        expect(await OwnerNotification.count({ where: { shop_id: IDS.shopA } })).toBe(1);

        // Wrong-shop owner and same-shop staff cannot approve the owner notification.
        const approvalPath = `/api/notifications/payment-confirmation/${notification.id}/approve`;
        const wrongShopApprove = await request(app).post(approvalPath).set('Authorization', OWNER_B.auth);
        expect(wrongShopApprove.status).toBe(403);
        const staffApprove = await request(app).post(approvalPath).set('Authorization', STAFF_A.auth);
        expect(staffApprove.status).toBe(403);

        storedOrder = await Order.findByPk(order.id);
        expect(storedOrder.payment_status).toBe('pending');
        expect(storedOrder.order_status).toBe('pending');
        expect(await AuditLog.count({ where: { shop_id: IDS.shopA, action: 'owner_payment_approve' } })).toBe(0);

        // Authorized owner approval is the only transition to verified/paid.
        const approveRes = await request(app).post(approvalPath).set('Authorization', OWNER_A.auth);
        expect(approveRes.status).toBe(200);
        expect(approveRes.body).toMatchObject({ success: true, orderId: order.id });

        storedOrder = await Order.findByPk(order.id);
        expect(storedOrder.payment_status).toBe('paid');
        expect(storedOrder.order_status).toBe('confirmed');
        expect(storedOrder.paid_at).toBeTruthy();
        const verifiedTxn = await PaymentTransaction.findByPk(txn.id);
        expect(verifiedTxn.status).toBe('verified');
        expect(verifiedTxn.verified_at).toBeTruthy();
        expect(await TrxIDLog.count({ where: { shop_id: IDS.shopA } })).toBe(1);
        expect(await PaymentTransaction.count({ where: { shop_id: IDS.shopA } })).toBe(1);
        expect(await OwnerNotification.count({ where: { shop_id: IDS.shopA } })).toBe(1);
        const completedNotification = await OwnerNotification.findByPk(notification.id);
        expect(completedNotification.status).toBe('completed');
        expect(completedNotification.owner_response).toBe('approve');
        expect(await AuditLog.count({ where: { shop_id: IDS.shopA, action: 'owner_payment_approve' } })).toBe(1);

        // Duplicate approval event: rejected with no second transition/audit/notification.
        const secondApprove = await request(app).post(approvalPath).set('Authorization', OWNER_A.auth);
        expect(secondApprove.status).toBe(409);
        expect((await Order.findByPk(order.id)).payment_status).toBe('paid');
        expect(await AuditLog.count({ where: { shop_id: IDS.shopA, action: 'owner_payment_approve' } })).toBe(1);
        expect(await OwnerNotification.count({ where: { shop_id: IDS.shopA } })).toBe(1);
    });
});
