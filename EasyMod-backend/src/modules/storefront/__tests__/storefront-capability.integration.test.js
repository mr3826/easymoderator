'use strict';

/**
 * M12 Storefront Excellence — real-PostgreSQL capability lane.
 *
 * Proves the properties the unit mocks cannot:
 *  - SF-01: deliberate identical repeat purchases get DISTINCT receipt links.
 *  - SF-03: a committed-order replay resolves AFTER catalog price changes and
 *    product removal (pre-gate/quote resolution), and checkout-status recovers
 *    it by key alone — never across shops.
 *  - D1: receipt-write failure yields a null receipt (never a false link) and
 *    a later retry recovers it; key rotation via CHANNEL_ENCRYPTION_KEY_PREVIOUS
 *    keeps replays returning the ORIGINAL token; legacy rows stay compatible.
 *  - D2: delivery drift between quote and commit is rejected INSIDE the order
 *    transaction (no order row), and the success summary is the committed truth.
 *  - D4: shop suspension at the commit boundary blocks the order.
 *  - D5: +88 / Bangla-digit phones normalize before customer adoption and
 *    handoff phone-match.
 *  - SF-09: COD checkout creates no courier/payment side effects.
 */

const crypto = require('crypto');

const { sequelize } = require('../../../utils/database/database-setup');
const {
    Tenant,
    Shop,
    Subscription,
    Product,
    Order,
    OrderItem,
    Customer,
    Conversation,
    CourierDispatch,
    Storefront,
    StorefrontProduct,
    StorefrontReceipt,
    StorefrontHandoffRef,
    ShopAddon,
    ShopPilotFeatures,
} = require('../../entities');
const storefrontService = require('../storefront.service');
const { createStorefrontGate } = require('../storefront.gates');
const deliveryZones = require('../../delivery/delivery-zones.service');
const { syncSchema, truncateAll } = require('../../../../tests/meta-e2e/fixtures');

const uuid = () => crypto.randomUUID();
const openGate = async () => true;
const ORIGINAL_KEY = process.env.CHANNEL_ENCRYPTION_KEY;

let shopA;
let shopB;
let productPlain;
let storefront;
let storefrontB;

const buyer = (phone, overrides = {}) => ({
    customer_name: 'M12 Buyer',
    customer_phone: phone,
    delivery_address: {
        district: 'Dhaka',
        upazila: 'Mirpur',
        area: 'Mirpur',
        street_address: 'House 7, Road 2, Mirpur 10',
    },
    consent: true,
    items: [{ product_id: productPlain, quantity: 1 }],
    expected_total: 550, // 500 + 50 inside_dhaka
    ...overrides,
});

const checkoutKey = () => `m12-${uuid().slice(0, 18)}`;
// M12: the public checkout response carries no orders-table PK; tests re-anchor
// on the per-shop-unique order_number (sequence-backed) instead.
const orderByNumber = (shop, orderNumber) => Order.findOne({
    where: { shop_id: shop.id, order_number: orderNumber },
});

beforeAll(async () => {
    await syncSchema();
    await truncateAll();

    const tenant = await Tenant.create({ name: `m12-${uuid().slice(0, 8)}` });
    const suffix = uuid().slice(0, 8);
    shopA = await Shop.create({
        tenant_id: tenant.id,
        unique_code: `M12A-${suffix}`,
        shop_name: 'M12 shop A',
        name: 'M12 shop A',
        settings: { delivery: { area_pricing: [
            { zone: 'inside_dhaka', charge: 50 },
            { zone: 'sub_dhaka', charge: 80 },
            { zone: 'outside_dhaka', charge: 130 },
        ] } },
    });
    shopB = await Shop.create({
        tenant_id: tenant.id,
        unique_code: `M12B-${suffix}`,
        shop_name: 'M12 shop B',
        name: 'M12 shop B',
    });
    for (const shop of [shopA, shopB]) {
        await Subscription.create({
            shop_id: shop.id,
            status: 'active',
            plan_code: 'MERCHANT',
            plan_name: 'EasyModerator',
            plan_price: 0,
            billing_cycle: 'per_order',
            billing_model: 'per_order',
            per_order_charge_bdt: 10,
            conversations_limit: -1,
            orders_limit: -1,
            products_limit: -1,
            current_period_start: new Date(),
            current_period_end: new Date(Date.now() + 30 * 86400000),
            next_billing_date: new Date(Date.now() + 30 * 86400000),
        });
        await ShopPilotFeatures.create({ shop_id: shop.id, storefront: true });
        await ShopAddon.create({ shop_id: shop.id, addon_code: 'STOREFRONT', enabled: true });
    }
    productPlain = (await Product.create({
        shop_id: shopA.id,
        name: 'M12 T-shirt',
        name_bn: 'এম১২ টি-শার্ট',
        price: 500,
        quantity: 100,
        track_quantity: true,
        is_active: true,
        in_stock: true,
    })).id;
    storefront = await Storefront.create({
        shop_id: shopA.id,
        slug: `m12-live-${suffix}`,
        title: 'M12 Live Shop',
        settings: {},
        is_published: true,
        published_at: new Date(),
    });
    await StorefrontProduct.create({
        storefront_id: storefront.id,
        product_id: productPlain,
        variant_ids: [],
        position: 0,
    });
    storefrontB = await Storefront.create({
        shop_id: shopB.id,
        slug: `m12-other-${suffix}`,
        title: 'Other shop',
        settings: {},
        is_published: true,
        published_at: new Date(),
    });
}, 180000);

afterAll(async () => {
    process.env.CHANNEL_ENCRYPTION_KEY = ORIGINAL_KEY;
    delete process.env.CHANNEL_ENCRYPTION_KEY_PREVIOUS;
    await sequelize.close();
});

describe('M12 receipt capability (SF-01/SF-13, D1)', () => {
    test('deliberate identical repeat purchases get DISTINCT receipt links resolving to their OWN orders', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const first = await storefrontService.checkout(record, buyer('01712000001'), checkoutKey(), openGate);
        const second = await storefrontService.checkout(record, buyer('01712000001'), checkoutKey(), openGate);

        // M12 privacy: the checkout response is a public anonymous payload —
        // no orders-table PK ever.
        expect(first).not.toHaveProperty('order_id');
        expect(second).not.toHaveProperty('order_id');
        expect(first.order_number).not.toBe(second.order_number);
        expect(first.receipt_token).toBeTruthy();
        expect(second.receipt_token).toBeTruthy();
        expect(first.receipt_token).not.toBe(second.receipt_token);

        const receiptA = await storefrontService.getReceipt(first.receipt_token);
        const receiptB = await storefrontService.getReceipt(second.receipt_token);
        expect(receiptA.order_number).not.toBe(receiptB.order_number);
        const orderA = await orderByNumber(shopA, first.order_number);
        const orderB = await orderByNumber(shopA, second.order_number);
        expect(receiptA.order_number).toBe(orderA.order_number);
        expect(receiptB.order_number).toBe(orderB.order_number);
        expect(receiptA).not.toHaveProperty('shop_id');
        expect(receiptA).not.toHaveProperty('metadata');
        expect(receiptA).not.toHaveProperty('order_id');
        expect(receiptA).not.toHaveProperty('customer_name');
        expect(receiptA).not.toHaveProperty('customer_phone');
        expect(receiptA).not.toHaveProperty('delivery_address');

        await shopA.update({ is_active: false });
        await expect(storefrontService.getReceipt(first.receipt_token))
            .resolves.toEqual(expect.objectContaining({ order_number: orderA.order_number }));
        await shopA.update({ is_active: true });
    });

    test('a replay returns the ORIGINAL token after key rotation via CHANNEL_ENCRYPTION_KEY_PREVIOUS', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const key = checkoutKey();
        const first = await storefrontService.checkout(record, buyer('01712000002'), key, openGate);

        // Rotate: new primary, old key retained as previous.
        process.env.CHANNEL_ENCRYPTION_KEY = 'e'.repeat(64);
        process.env.CHANNEL_ENCRYPTION_KEY_PREVIOUS = ORIGINAL_KEY;
        const replay = await storefrontService.checkout(record, buyer('01712000002'), key, openGate);
        expect(replay).not.toHaveProperty('order_id');
        expect(replay.order_number).toBe(first.order_number);
        expect(replay.receipt_token).toBe(first.receipt_token);

        // Rotation WITHOUT retaining the old key: honest null, order intact.
        delete process.env.CHANNEL_ENCRYPTION_KEY_PREVIOUS;
        const degraded = await storefrontService.checkout(record, buyer('01712000002'), key, openGate);
        expect(degraded.order_number).toBe(first.order_number);
        expect(degraded.receipt_token).toBeNull();
        expect(degraded.receipt_path).toBeNull();
        expect(degraded.summary.total).toBe(550);

        process.env.CHANNEL_ENCRYPTION_KEY = ORIGINAL_KEY;
    });

    test('a failed receipt write never yields a false link; a retry recovers the receipt', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const key = checkoutKey();
        const createSpy = jest.spyOn(StorefrontReceipt, 'create').mockRejectedValueOnce(new Error('storage down'));

        const result = await storefrontService.checkout(record, buyer('01712000003'), key, openGate);
        createSpy.mockRestore();
        expect(result).not.toHaveProperty('order_id');
        expect(result.order_number).toBeTruthy();
        expect(result.receipt_token).toBeNull();
        expect(result.receipt_path).toBeNull();
        expect(await orderByNumber(shopA, result.order_number)).toBeTruthy(); // order committed

        // Recovery: the retry resolves the committed order and issues the
        // missing receipt — the buyer gets a durable link after all.
        const retry = await storefrontService.checkout(record, buyer('01712000003'), key, openGate);
        expect(retry.order_number).toBe(result.order_number);
        expect(retry.receipt_token).toMatch(/^[A-Za-z0-9_-]{32,64}$/);
        const receipt = await storefrontService.getReceipt(retry.receipt_token);
        const order = await orderByNumber(shopA, result.order_number);
        expect(receipt.order_number).toBe(order.order_number);
    });

    test('legacy receipt rows (no ciphertext) replay via the verified payload-HMAC derivation', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const key = checkoutKey();
        const first = await storefrontService.checkout(record, buyer('01712000004'), key, openGate);
        const order = await orderByNumber(shopA, first.order_number);
        const payloadHash = order.metadata.storefront.idempotency_payload_hash;

        // Simulate a pre-migration row: hash of the legacy deterministic token.
        const legacyToken = crypto.createHmac('sha256', process.env.SESSION_SECRET)
            .update(`storefront-receipt:${storefront.id}:${payloadHash}`)
            .digest('base64url')
            .slice(0, 43);
        await StorefrontReceipt.destroy({ where: { order_id: order.id } });
        await StorefrontReceipt.create({
            token_hash: crypto.createHash('sha256').update(`receipt:${legacyToken}`).digest('hex'),
            order_id: order.id,
            shop_id: shopA.id,
        });

        const replay = await storefrontService.checkout(record, buyer('01712000004'), key, openGate);
        expect(replay.receipt_token).toBe(legacyToken);
        const receipt = await storefrontService.getReceipt(legacyToken);
        expect(receipt.order_number).toBe(order.order_number);

        // After SESSION_SECRET rotation the legacy original is unrecoverable:
        // honest null, never a broken link presented as valid.
        const originalSecret = process.env.SESSION_SECRET;
        process.env.SESSION_SECRET = 'rotated-session-secret-at-least-32-chars!!';
        jest.resetModules();
        // config caches env at require time; reload the service graph so the
        // rotated secret is observed, then restore.
        const rotatedService = require('../storefront.service');
        const rotatedReplay = await rotatedService.checkout(record, buyer('01712000004'), key, openGate);
        expect(rotatedReplay.order_number).toBe(order.order_number);
        expect(rotatedReplay.receipt_token).toBeNull();
        process.env.SESSION_SECRET = originalSecret;
        jest.resetModules();
    });
});

describe('M12 lost-response recovery (SF-03, D3)', () => {
    test('a premature checkout-status 404 does not reserve the key; commit and retry return one original order', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const key = checkoutKey();
        const phone = '01712000015';

        await expect(storefrontService.getCheckoutStatus(storefront.slug, key))
            .rejects.toMatchObject({ status: 404, code: 'CHECKOUT_NOT_FOUND' });

        const first = await storefrontService.checkout(record, buyer(phone), key, openGate);
        const retry = await storefrontService.checkout(record, buyer(phone), key, openGate);

        expect(retry).not.toHaveProperty('order_id');
        expect(retry.order_number).toBe(first.order_number);
        expect(retry.receipt_token).toBe(first.receipt_token);
        expect(await Order.count({ where: { shop_id: shopA.id, idempotency_key: key } })).toBe(1);
    });

    test('a replay resolves the committed order AFTER a catalog price change and after product removal', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const key = checkoutKey();
        const first = await storefrontService.checkout(record, buyer('01712000005'), key, openGate);
        const stockAfter = Number((await Product.findByPk(productPlain)).quantity);

        // Price moves after commit — the pre-tx quote would now 409.
        await Product.update({ price: 900 }, { where: { id: productPlain } });
        const replay = await storefrontService.checkout(record, buyer('01712000005'), key, openGate);
        expect(replay.order_number).toBe(first.order_number);
        expect(replay.receipt_token).toBe(first.receipt_token);
        expect(replay.summary.total).toBe(550); // committed truth, not live price
        expect(Number((await Product.findByPk(productPlain)).quantity)).toBe(stockAfter);

        // Product removed from the storefront entirely — replay still resolves.
        await StorefrontProduct.destroy({ where: { storefront_id: storefront.id, product_id: productPlain } });
        const replayAfterRemoval = await storefrontService.checkout(record, buyer('01712000005'), key, openGate);
        expect(replayAfterRemoval.order_number).toBe(first.order_number);

        // Restore catalog + price for later tests.
        await Product.update({ price: 500 }, { where: { id: productPlain } });
        await StorefrontProduct.create({
            storefront_id: storefront.id, product_id: productPlain, variant_ids: [], position: 0,
        });
    });

    test('checkout-status recovers by key, survives unpublish, and never crosses shops', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const key = checkoutKey();
        const first = await storefrontService.checkout(record, buyer('01712000006'), key, openGate);

        await storefront.update({ is_published: false });
        const status = await storefrontService.getCheckoutStatus(storefront.slug, key);
        // M12 privacy: checkout-status is the same public payload — no PK.
        expect(status).not.toHaveProperty('order_id');
        expect(status.order_number).toBe(first.order_number);
        expect(status.receipt_token).toBe(first.receipt_token);
        await storefront.update({ is_published: true, published_at: new Date() });

        // Another shop's slug can never resolve this key.
        await expect(storefrontService.getCheckoutStatus(storefrontB.slug, key))
            .rejects.toMatchObject({ status: 404, code: 'CHECKOUT_NOT_FOUND' });
        // Unknown keys and malformed keys fail closed.
        await expect(storefrontService.getCheckoutStatus(storefront.slug, checkoutKey()))
            .rejects.toMatchObject({ status: 404, code: 'CHECKOUT_NOT_FOUND' });
        await expect(storefrontService.getCheckoutStatus(storefront.slug, 'short'))
            .rejects.toMatchObject({ status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' });
    });
});

describe('M12 atomic commercial confirmation (SF-02/06, D2)', () => {
    test('delivery drift between quote and commit is rejected INSIDE the transaction — no order row', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const phone = '01712000007';
        const zonesSpy = jest.spyOn(deliveryZones, 'getShopZoneCharges');
        const liveZones = await deliveryZones.getShopZoneCharges(shopA.id);
        // First call (pre-tx quote) sees the live zones; the in-transaction
        // re-resolution sees a merchant settings change that landed between
        // quote and commit.
        zonesSpy
            .mockResolvedValueOnce(liveZones)
            .mockResolvedValueOnce({
                zones: [
                    { zone: 'inside_dhaka', charge: 80 },
                    { zone: 'sub_dhaka', charge: 100 },
                    { zone: 'outside_dhaka', charge: 150 },
                ],
                defaultCharge: null,
            });

        await expect(storefrontService.checkout(record, buyer(phone), checkoutKey(), openGate))
            .rejects.toMatchObject({ status: 409, code: 'CHECKOUT_TOTAL_CHANGED' });
        zonesSpy.mockRestore();
        expect(await Order.count({ where: { customer_phone: phone } })).toBe(0);
    });

    test('a new checkout without expected_total is rejected; the success summary is the committed order truth', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const { expected_total: _drop, ...noTotal } = buyer('01712000008');
        await expect(storefrontService.checkout(record, noTotal, checkoutKey(), openGate))
            .rejects.toMatchObject({ status: 400, code: 'CHECKOUT_TOTAL_REQUIRED' });

        const result = await storefrontService.checkout(record, buyer('01712000008'), checkoutKey(), openGate);
        const order = await orderByNumber(shopA, result.order_number);
        expect(result.summary.subtotal).toBe(Number(order.subtotal));
        expect(result.summary.delivery_fee).toBe(Number(order.delivery_fee));
        expect(result.summary.total).toBe(Number(order.total));
        expect(result.summary.items[0]).toEqual(expect.objectContaining({
            name: 'M12 T-shirt',
            name_bn: 'এম১২ টি-শার্ট',
            quantity: 1,
            unit_price: 500,
            line_total: 500,
        }));
        // SF-17: the receipt renders Bangla from the committed snapshot.
        const receipt = await storefrontService.getReceipt(result.receipt_token);
        expect(receipt.items[0].name_bn).toBe('এম১২ টি-শার্ট');
    });
});

describe('M12 suspension, phone normalization and COD safety (D4/D5, SF-09)', () => {
    test('public and commit gates use current shop, subscription and entitlement state', async () => {
        const gate = createStorefrontGate();
        const subscription = await Subscription.findOne({ where: { shop_id: shopA.id } });
        const pilotFeatures = await ShopPilotFeatures.findByPk(shopA.id);
        const addon = await ShopAddon.findOne({ where: { shop_id: shopA.id, addon_code: 'STOREFRONT' } });
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);

        await shopA.update({ is_active: false });
        await expect(gate(shopA.id)).rejects.toMatchObject({ status: 404, code: 'STOREFRONT_UNAVAILABLE' });
        await expect(storefrontService.getPublicStorefrontRecord(storefront.slug)).resolves.toBeNull();
        await shopA.update({ is_active: true });

        await subscription.update({ status: 'suspended' });
        await expect(gate(shopA.id)).rejects.toMatchObject({ status: 404, code: 'STOREFRONT_UNAVAILABLE' });
        await expect(storefrontService.checkout(record, buyer('01712000016'), checkoutKey(), openGate))
            .rejects.toMatchObject({ status: 404, code: 'STOREFRONT_UNAVAILABLE' });
        await subscription.update({ status: 'active' });

        await pilotFeatures.update({ storefront: false });
        await expect(gate(shopA.id)).rejects.toMatchObject({ status: 404, code: 'STOREFRONT_UNAVAILABLE' });
        await pilotFeatures.update({ storefront: true });

        await addon.update({ enabled: false });
        await expect(gate(shopA.id)).rejects.toMatchObject({ status: 404, code: 'STOREFRONT_UNAVAILABLE' });
        await addon.update({ enabled: true });
    });

    test('a suspended shop blocks checkout at the commit boundary', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        await shopA.update({ is_active: false });
        await expect(storefrontService.checkout(record, buyer('01712000009'), checkoutKey(), openGate))
            .rejects.toMatchObject({ status: 409, code: 'SHOP_SUSPENDED' });
        expect(await Order.count({ where: { customer_phone: '01712000009' } })).toBe(0);
        await shopA.update({ is_active: true });
    });

    test('+88 and Bangla-digit phones normalize to canonical storage and adopt the same customer', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const canonical = await storefrontService.checkout(record, buyer('01712000010'), checkoutKey(), openGate);
        const plus88 = await storefrontService.checkout(record, buyer('+8801712000010'), checkoutKey(), openGate);
        const bangla = await storefrontService.checkout(record, buyer('০১৭১২০০০০১০'), checkoutKey(), openGate);

        for (const result of [canonical, plus88, bangla]) {
            const order = await orderByNumber(shopA, result.order_number);
            expect(order.customer_phone).toBe('01712000010');
        }
        const customers = await Customer.findAll({ where: { shop_id: shopA.id, phone: '01712000010' } });
        expect(customers).toHaveLength(1);
        const orders = await Order.findAll({ where: { customer_phone: '01712000010' } });
        expect(orders.every((order) => order.customer_id === customers[0].id)).toBe(true);
    });

    test('handoff phone-match uses normalized values; expired and used-up refs never restore', async () => {
        const messengerCustomer = await Customer.create({
            shop_id: shopA.id, name: 'M12 Messenger', phone: '01712000011',
            channel_type: 'messenger', channel_user_id: 'psid-m12-1',
        });
        const conversation = await Conversation.create({
            shop_id: shopA.id, customer_id: messengerCustomer.id, channel: 'messenger',
            role: 'user', message: 'price?',
        });
        const minted = await storefrontService.createMerchantHandoffRef(shopA.id, { conversation_id: conversation.id });
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);

        // The buyer enters the +88 form of the SAME phone — normalization must
        // still verify the handoff and adopt the messenger customer row.
        const result = await storefrontService.checkout(record, buyer('+8801712000011', { ctx: minted.code }), checkoutKey(), openGate);
        const order = await orderByNumber(shopA, result.order_number);
        expect(order.customer_id).toBe(messengerCustomer.id);
        expect(order.metadata.storefront.handoff).toBe('verified_conversation_ref');

        // Expired ref: no restore.
        const expiredCode = crypto.randomBytes(18).toString('base64url');
        await StorefrontHandoffRef.create({
            code_hash: crypto.createHash('sha256').update(`handoff:${expiredCode}`).digest('hex'),
            shop_id: shopA.id,
            conversation_id: conversation.id,
            customer_id: messengerCustomer.id,
            expires_at: new Date(Date.now() - 1000),
        });
        await expect(storefrontService.resolveHandoffContext(record, expiredCode)).resolves.toEqual({ restored: false });

        // Used-up ref: no restore.
        const usedCode = crypto.randomBytes(18).toString('base64url');
        await StorefrontHandoffRef.create({
            code_hash: crypto.createHash('sha256').update(`handoff:${usedCode}`).digest('hex'),
            shop_id: shopA.id,
            conversation_id: conversation.id,
            customer_id: messengerCustomer.id,
            expires_at: new Date(Date.now() + 60000),
            uses: 10,
        });
        await expect(storefrontService.resolveHandoffContext(record, usedCode)).resolves.toEqual({ restored: false });
    });

    test('COD checkout creates no courier dispatch and no payment mutation (SF-09)', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const result = await storefrontService.checkout(record, buyer('01712000012'), checkoutKey(), openGate);
        const order = await orderByNumber(shopA, result.order_number);
        expect(order.payment_status).toBe('unpaid');
        expect(order.order_status).toBe('confirmed');
        expect(order.fulfillment_status).toBe('unfulfilled');
        expect(order.payment_method).toBe('COD');
        expect(await CourierDispatch.count({ where: { order_id: order.id } })).toBe(0);
        expect(await OrderItem.count({ where: { order_id: order.id } })).toBe(1);
    });
});
