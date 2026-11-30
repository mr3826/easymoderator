'use strict';

/**
 * PE-09 VERIFICATION LANE (mutationsAllowed=true) — NOT enablement.
 *
 * This exercises the chatbot confirm path with mutations ALLOWED at the worker
 * boundary to pin, against a REAL Postgres, the three §17 invariants that must
 * hold BEFORE checkout enablement is ever a founder decision:
 *
 *   1. exactly-once order creation — a concurrent double-confirm AND a replayed
 *      confirmed turn produce ONE Order row (never re-create on retry);
 *   2. receipt truth (B1/OT-14) — the created order reaches the customer as an
 *      invoice-grade text derived from the CREATED ROW (order number + totals +
 *      product line + COD "due on delivery"), NOT the old one-line status;
 *   3. negated intent does NOT mutate; and
 *   4. the kill switch / mode-off path stays zero-mutation.
 *
 * It changes NO environment defaults: render-production-env.js keeps every
 * mutation flag false (deploy-time founder decision). The AUTO + allow_order_
 * creation here is the same in-test posture the existing
 * message-worker.action-gate.integration.test.js uses; the runtime flag stays
 * unset (test env → allowed) exactly as that suite relies on.
 *
 * Lane: runs ONLY under `npm run test:integration` (jest.integration.config.js,
 * real disposable Postgres + Redis). Excluded from the dummy-DB unit gate by the
 * *.integration.test.js name — so it must mirror that suite's harness.
 */

const { randomUUID } = require('crypto');

const mockSendMessage = jest.fn(async () => ({ providerMessageId: `meta-${randomUUID()}` }));
const mockCreateDeliveryOrder = jest.fn(async () => ({
    provider: 'steadfast',
    consignment_id: `CN-${randomUUID()}`,
    tracking_code: `TRK-${randomUUID()}`,
    status: 'pending',
}));
const mockLookupCourierOrder = jest.fn();

jest.mock('../message-queue', () => ({ connection: {} }));
jest.mock('../../config/redis', () => ({
    cacheRedis: {
        get: jest.fn(async () => null),
        set: jest.fn(async () => 'OK'),
        setex: jest.fn(async () => 'OK'),
        del: jest.fn(async () => 1),
        incr: jest.fn(async () => 1),
        expire: jest.fn(async () => 1),
    },
}));
jest.mock('../../modules/channel-providers/provider.registry', () => ({
    getProvider: jest.fn(() => ({ sendMessage: mockSendMessage })),
}));
jest.mock('../../modules/delivery/delivery.service', () => ({
    getActiveProvider: jest.fn(async () => ({
        provider: 'steadfast', instance: { getOrderStatusByInvoice: mockLookupCourierOrder },
    })),
    resolveAiDefaultProvider: jest.fn(async () => ({
        blocked: false, provider: 'steadfast',
        instance: { getOrderStatusByInvoice: mockLookupCourierOrder },
        pickup: null, readiness: { ready: true, status: 'ACTIVE', missing: [] }, source: 'ai_default',
    })),
    createDeliveryOrder: mockCreateDeliveryOrder,
}));
jest.mock('../../modules/policy/policy.engine', () => ({
    evaluateOutbound: jest.fn(async () => ({ allow: true, decisionId: 'mutations-verify-policy', reason: null, transform: null })),
}));
jest.mock('../../modules/shop/shop.service', () => ({
    getShopAiSettings: jest.fn(async () => ({
        ai_auto_reply: true, automation_mode: 'AI_ACTIVE', allow_order_creation: true, confidence_threshold: 0.75,
    })),
}));
jest.mock('../../modules/ai/sentiment.service', () => ({
    analyzeSentiment: jest.fn(async () => ({ sentiment: 'positive', score: 1, method: 'mutations-fixture' })),
    shouldAutoEscalate: jest.fn(() => false),
}));
jest.mock('../../utils/sse-manager', () => ({ broadcast: jest.fn(), emit: jest.fn() }));
jest.mock('../../utils/ops-alert', () => ({ opsAlert: jest.fn(async () => {}) }));

const {
    IDS,
    CUSTOMER_PSID,
    syncSchema,
    truncateAll,
    seed,
} = require('../../../tests/meta-e2e/fixtures');
const {
    AuditLog,
    Conversation,
    CourierDispatch,
    Customer,
    Message,
    Order,
    Product,
    Subscription,
} = require('../../modules/entities');
const MetaChannelSettings = require('../../modules/channel-providers/meta-channel-settings.entity');
const OrderSession = require('../../modules/order/order-session.entity');
const OrderSessionService = require('../../modules/order/order-session-standalone.service');
const { processMessageJob } = require('../message-worker');
const { sequelize } = require('../../utils/database/database-setup');

const CONVERSATION_ID = 'aaaaaaaa-2222-4222-8222-22222222222a';
const CUSTOMER_ID = 'aaaaaaaa-3333-4333-8333-33333333333a';
const ACTION_GATE_SECRET = 'integration-action-gate-secret-at-least-32-chars';

let conversation;
let customer;
let messageSequence = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getActiveSession = () => OrderSessionService.getActiveSession(
    IDS.shopA, CUSTOMER_PSID, IDS.channelA, CUSTOMER_ID,
);

const runInbound = async (text, opts = {}) => {
    messageSequence += 1;
    const externalId = `mutations-${messageSequence}-${randomUUID()}`;
    const inbound = await Message.create({
        conversation_id: CONVERSATION_ID, content: text, sender: 'customer', external_id: externalId,
    });
    return processMessageJob({
        id: `mutations-job-${messageSequence}`,
        attemptsMade: 0,
        data: {
            shopId: IDS.shopA,
            conversationId: CONVERSATION_ID,
            messageId: inbound.id,
            externalId,
            message: text,
            platform: 'facebook',
            recipientId: CUSTOMER_PSID,
            metaChannelId: IDS.channelA,
            senderInfo: { name: 'Mutations Customer' },
            ...opts,
        },
    });
};

const driveToSummary = async () => {
    await runInbound('I want to order black panjabi');
    for (let attempt = 0; attempt < 12; attempt += 1) {
        const session = await getActiveSession();
        if (!session) throw new Error('order session was not created');
        if (session.current_step === 'ORDER_SUMMARY') return session;
        const answerByStep = {
            SELECTING_PRODUCT: 'black panjabi',
            PRODUCT_CONFIRMATION: 'yes',
            COLLECTING_QUANTITY: '1',
            ADD_MORE: 'done',
            COLLECTING_NAME: 'Mutations Customer',
            COLLECTING_PHONE: '01711111111',
            COLLECTING_ADDRESS: 'Mirpur 10, Dhaka',
            COLLECTING_ZONE: '1',
            COLLECTING_PAYMENT: 'cod',
            COLLECTING_NOTES: 'no',
        };
        const answer = answerByStep[session.current_step];
        if (!answer) throw new Error(`unexpected order step: ${session.current_step}`);
        await runInbound(answer);
    }
    throw new Error('order session did not reach ORDER_SUMMARY');
};

const reopenSummary = async (session) => {
    await OrderSession.update(
        { status: 'ACTIVE', current_step: 'ORDER_SUMMARY', created_order_id: null },
        { where: { id: session.id } },
    );
    return OrderSession.findByPk(session.id);
};

const lastSentText = () => {
    const calls = mockSendMessage.mock.calls;
    if (!calls.length) return '';
    const arg = calls[calls.length - 1][0];
    return String(arg?.normalizedMessage?.text || '');
};

const authorizedCreateOrders = async () => {
    const rows = await AuditLog.findAll({
        where: { shop_id: IDS.shopA, action: 'ai.action_gate.authorized' },
    });
    return rows.filter((row) => row.metadata?.actionType === 'CREATE_ORDER');
};

beforeAll(async () => {
    await syncSchema();
    await seed();
    customer = await Customer.create({
        id: CUSTOMER_ID, shop_id: IDS.shopA, name: 'Mutations Customer',
        channel_type: 'messenger', channel_user_id: CUSTOMER_PSID, meta_channel_id: IDS.channelA,
        phone: '01711111111', messaging_consent: { facebook: { opted_in: true } },
    });
    conversation = await Conversation.create({
        id: CONVERSATION_ID, shop_id: IDS.shopA, customer_id: customer.id,
        channel: 'messenger', meta_channel_id: IDS.channelA, role: 'user',
        message: 'mutations fixture', status: 'active', hitl: false,
    });
    const [settings] = await MetaChannelSettings.findOrCreate({ where: { channel_id: IDS.channelA } });
    await settings.update({ ai_auto_reply: true, automation_mode: 'AI_ACTIVE', allow_order_creation: true });
    process.env.AI_ACTION_GATE_SECRET = ACTION_GATE_SECRET;
});

beforeEach(async () => {
    messageSequence = 0;
    mockSendMessage.mockClear();
    mockCreateDeliveryOrder.mockClear();
    mockLookupCourierOrder.mockReset();
    process.env.NODE_ENV = 'test';
    process.env.AI_ACTION_GATE_SECRET = ACTION_GATE_SECRET;
    await CourierDispatch.destroy({ where: { shop_id: IDS.shopA } });
    await AuditLog.destroy({ where: { shop_id: IDS.shopA } });
    await Message.destroy({ where: { conversation_id: CONVERSATION_ID } });
    await OrderSession.destroy({ where: { shop_id: IDS.shopA } });
    await Order.destroy({ where: { shop_id: IDS.shopA } });
    await Product.update(
        { price: 1847, quantity: 10, in_stock: true, is_active: true },
        { where: { id: 'cccccccc-0000-4000-8000-00000000000c', shop_id: IDS.shopA } },
    );
    await Subscription.update({ orders_used: 0, conversations_used: 0 }, { where: { shop_id: IDS.shopA } });
    const [settings] = await MetaChannelSettings.findOrCreate({ where: { channel_id: IDS.channelA } });
    await settings.update({ ai_auto_reply: true, automation_mode: 'AI_ACTIVE', allow_order_creation: true });
    await conversation.update({ hitl: false, status: 'active', message: 'mutations fixture' });
});

afterAll(async () => {
    await truncateAll();
    await sequelize.close();
});

describe('PE-09 mutationsAllowed=true verification lane (created-row → sent text + exactly-once)', () => {
    test('a confirmed order reaches the customer as invoice-grade text from the created row', async () => {
        await driveToSummary();
        await runInbound('YES');
        await sleep(50);

        const orders = await Order.findAll({ where: { shop_id: IDS.shopA } });
        expect(orders).toHaveLength(1);
        const order = orders[0];

        // The mutations path genuinely ran: an authorized CREATE_ORDER exists.
        expect(await authorizedCreateOrders()).toHaveLength(1);

        const sent = lastSentText();
        // order identifier + a real money figure + a product line + COD due-on-delivery.
        expect(sent).toContain(order.order_number);
        expect(sent).toContain('৳');
        expect(sent).toMatch(/Black Panjabi|panjabi/i);
        expect(sent).toMatch(/Due on delivery|ডেলিভারিতে পরিশোধ/i);
        expect(sent).toMatch(/COD|Cash on Delivery|ক্যাশ অন ডেলিভারি/i);
        // never "paid" for a fresh COD order, and never the old one-liner.
        expect(sent).not.toMatch(/Paid\s*✅/);
        expect(sent).not.toMatch(/Order #[^\n]*\|\s*Status:/);
        expect(sent).not.toMatch(/অর্ডার #[^\n]*\|\s*স্ট্যাটাস:/);
        // the total figure shown matches the created row, not a model guess.
        expect(sent).toContain(String(Number(order.total)));
    });

    test('concurrent double-confirm creates exactly ONE order (never re-create on retry)', async () => {
        await driveToSummary();
        // Fire two confirm jobs at once — the advisory lock + unique idempotency
        // index must collapse them to a single committed order. allSettled so a
        // sibling that loses the conversation lock (skips) can't mask the check.
        await Promise.allSettled([runInbound('YES'), runInbound('YES')]);
        await sleep(120);

        expect(await Order.count({ where: { shop_id: IDS.shopA } })).toBe(1);
        // receipt-delivery independence: the successful turn still sent a receipt.
        expect(mockSendMessage).toHaveBeenCalled();
        expect(lastSentText()).toContain((await Order.findOne({ where: { shop_id: IDS.shopA } })).order_number);
    });

    test('a replayed confirmed turn (summary reopened) still yields exactly one order', async () => {
        const session = await driveToSummary();
        await runInbound('YES');
        await sleep(50);
        const reopened = await reopenSummary(session);
        expect(reopened?.current_step).toBe('ORDER_SUMMARY');

        await runInbound('YES');
        await sleep(50);

        expect(await Order.count({ where: { shop_id: IDS.shopA } })).toBe(1);
        expect(await CourierDispatch.count({ where: { shop_id: IDS.shopA } })).toBe(1);
        expect(mockCreateDeliveryOrder).toHaveBeenCalledTimes(1);
    });

    test('a negated intent at the summary does not mutate', async () => {
        await driveToSummary();
        await runInbound('no');
        await sleep(50);

        expect(await Order.count({ where: { shop_id: IDS.shopA } })).toBe(0);
        expect(await authorizedCreateOrders()).toHaveLength(0);
    });

    test('channel allow_order_creation=false keeps the confirm zero-mutation', async () => {
        await driveToSummary();
        const settings = await MetaChannelSettings.findOne({ where: { channel_id: IDS.channelA } });
        await settings.update({ allow_order_creation: false });

        await runInbound('YES');
        await sleep(50);

        expect(await Order.count({ where: { shop_id: IDS.shopA } })).toBe(0);
        expect(await authorizedCreateOrders()).toHaveLength(0);
    });

    test('the production kill switch (AI_ORDER_MUTATIONS_ENABLED=false) denies before creation', async () => {
        await driveToSummary();
        const previousNodeEnv = process.env.NODE_ENV;
        const previousRuntime = process.env.DOMAIN_AGENT_RUNTIME_ENABLED;
        const previousMutations = process.env.AI_ORDER_MUTATIONS_ENABLED;
        try {
            process.env.NODE_ENV = 'production';
            process.env.DOMAIN_AGENT_RUNTIME_ENABLED = 'true';
            process.env.AI_ORDER_MUTATIONS_ENABLED = 'false';
            await runInbound('YES');
        } finally {
            process.env.NODE_ENV = previousNodeEnv;
            if (previousRuntime === undefined) delete process.env.DOMAIN_AGENT_RUNTIME_ENABLED;
            else process.env.DOMAIN_AGENT_RUNTIME_ENABLED = previousRuntime;
            if (previousMutations === undefined) delete process.env.AI_ORDER_MUTATIONS_ENABLED;
            else process.env.AI_ORDER_MUTATIONS_ENABLED = previousMutations;
        }

        expect(await Order.count({ where: { shop_id: IDS.shopA } })).toBe(0);
        expect(await authorizedCreateOrders()).toHaveLength(0);
    });
});
