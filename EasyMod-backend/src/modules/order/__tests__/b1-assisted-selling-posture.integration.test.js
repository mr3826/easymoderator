'use strict';

/**
 * b1 ASSISTED-SELLING POSTURE — activation-readiness proof (founder §2, 2026-12-01).
 *
 * Question this file answers on REAL PostgreSQL: with the b1 flag split
 * (AI_PREORDER_CART_EDITS_ENABLED separated from AI_ORDER_MUTATIONS_ENABLED)
 * wired production-shape, does enabling cart preparation genuinely NOT enable
 * autonomous order creation — and conversely, does the channel merchant toggle
 * `allow_order_creation` still clamp BOTH cart and order through
 * `resolveMutationsAllowed` so that the b1 env flags ALONE never enable
 * assisted selling?
 *
 * Empirical matrix driven here (env flags held at the b1 activation shape:
 * DOMAIN_AGENT_RUNTIME_ENABLED=true, AI_PREORDER_CART_EDITS_ENABLED=true,
 * AI_ORDER_MUTATIONS_ENABLED=false; NODE_ENV stays 'test' but every flag is
 * EXPLICIT 'true'/'false', which ai-runtime-flags resolves identically under
 * production — pinned directly in test P2):
 *
 *   (A) channel allow_order_creation=TRUE  → cart bind AUTHORIZED, order
 *       creation DENIED at the kill-switch layer (reasonCode
 *       runtime_kill_switch_enabled) while merchant_mode_allows_mutation is
 *       TRUE; zero orders, zero side effects, stock untouched (cart lines are
 *       session state, never inventory reservations).
 *   (B) channel allow_order_creation=FALSE → cart bind DENIED at the merchant
 *       clamp (reasonCode merchant_mode_allows_mutation) EVEN THOUGH the b1
 *       cart flag is ON; zero authorized cart edits; order creation also
 *       blocked; honest no-claim copy.
 *   + one isolated gate-layer probe (P8) completes the CREATE_ORDER cells:
 *       merchant clamp OFF alone denies with the kill switch ON, and both ON
 *       is the authorized control (token minted, NEVER executed).
 *
 * In both: emergency-stop still wins over everything (P6: authoritative fresh
 * safety read inside resolveMutationsAllowed even against a stale AUTO guard,
 * plus a real worker tap under stop that cannot bind, and binds after clear),
 * and a cross-customer tap is rejected at the kernel scope wall (P7).
 *
 * HARNESS BOUNDARY: identical to commerce-journey.integration.test.js — same
 * bootstrap (tests/meta-e2e/fixtures syncSchema/truncateAll/seed against the
 * disposable journey DB), same external-boundary mocks (transport, delivery,
 * policy, sentiment, redis, queue), same production-shaped entry points:
 * every customer hop is a real Message row + processMessageJob, every merchant
 * hop a real HTTP route through src/app, every authorization a REAL
 * authorize/verify through the HMAC Action Gate. The mutation clamp itself is
 * NOT mocked — resolveMutationsAllowed re-reads the real MetaChannelSettings
 * row and the real Shop safety columns (that read IS the subject under test).
 *
 * Nothing here weakens any gate: both scenario configs deny something; the
 * test asserts WHICH layer denied and that persistence matches the denial.
 */

const { randomUUID } = require('crypto');

// ── External-boundary mocks (mirror of the journey/action-gate harnesses) ────
// NOTE: jest.mock factories may only close over `mock`-prefixed variables.
const mockSendMessage = jest.fn(async () => ({ providerMessageId: `meta-${Date.now()}-${Math.random().toString(36).slice(2)}` }));
const mockLookupCourierOrder = jest.fn();
const mockCreateDeliveryOrder = jest.fn(async () => ({
    provider: 'steadfast',
    consignment_id: `CN-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    tracking_code: `TRK-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    status: 'pending',
}));

jest.mock('../../../jobs/message-queue', () => ({ connection: {} }));
// External notification-queue boundary (same class as message-queue): the
// MANUAL/emergency-stop worker branch calls merchant-notification →
// queue-manager.queues.notifications.add(). Unmocked, BullMQ retries the dead
// local redis forever and the turn never settles. Existing suites (e.g.
// notification.api.test.js, order-cancel-inventory.test.js) mock it the same
// way. NOT a gate — no authorization logic lives here.
jest.mock('../../../jobs/queue-manager', () => ({ queues: {} }));
jest.mock('../../../config/redis', () => ({
    cacheRedis: {
        get: jest.fn(async () => null),
        set: jest.fn(async () => 'OK'),
        setex: jest.fn(async () => 'OK'),
        del: jest.fn(async () => 1),
        incr: jest.fn(async () => 1),
        expire: jest.fn(async () => 1),
    },
}));
jest.mock('../../channel-providers/provider.registry', () => ({
    getProvider: jest.fn(() => ({ sendMessage: mockSendMessage })),
}));
jest.mock('../../delivery/delivery.service', () => ({
    getActiveProvider: jest.fn(async () => ({
        provider: 'steadfast',
        instance: { getOrderStatusByInvoice: mockLookupCourierOrder },
    })),
    resolveAiDefaultProvider: jest.fn(async () => ({
        blocked: false,
        provider: 'steadfast',
        instance: { getOrderStatusByInvoice: mockLookupCourierOrder },
        pickup: null,
        readiness: { ready: true, status: 'ACTIVE', missing: [] },
        source: 'ai_default',
    })),
    createDeliveryOrder: mockCreateDeliveryOrder,
}));
jest.mock('../../policy/policy.engine', () => ({
    evaluateOutbound: jest.fn(async () => ({
        allow: true, decisionId: 'b1-posture-policy', reason: null, transform: null,
    })),
}));
// Merchant AI mode pinned to the same AUTO send shape the journey harness pins;
// the CHANNEL clamp under test (allow_order_creation) is NOT mocked — it comes
// from the real MetaChannelSettings rows (A: true, B: false).
jest.mock('../../shop/shop.service', () => {
    const actual = jest.requireActual('../../shop/shop.service');
    return {
        ...actual,
        getShopAiSettings: jest.fn(async () => ({
            ai_auto_reply: true,
            automation_mode: 'AI_ACTIVE',
            allow_order_creation: true,
            confidence_threshold: 0.75,
        })),
    };
});
jest.mock('../../ai/sentiment.service', () => ({
    analyzeSentiment: jest.fn(async () => ({ sentiment: 'positive', score: 1, method: 'b1-posture-fixture' })),
    shouldAutoEscalate: jest.fn(() => false),
}));
jest.mock('../../../utils/sse-manager', () => ({ broadcast: jest.fn(), emit: jest.fn() }));
jest.mock('../../../utils/ops-alert', () => ({ opsAlert: jest.fn(async () => {}) }));

// ── Real stack under test ────────────────────────────────────────────────────
const request = require('supertest');
const app = require('../../../app');
const {
    IDS, syncSchema, truncateAll, seed,
} = require('../../../../tests/meta-e2e/fixtures');
const models = require('../../entities');
const { sequelize } = require('../../../utils/database/database-setup');
const { generateAccessToken } = require('../../../utils/jwt.util');
const interactions = require('../../interactions/interactions.service');
const InteractionModel = require('../../interactions/interaction.entity');
const ProductVariant = require('../../product/product-variant.entity');
const OrderSession = require('../order-session.entity');
const MetaChannelSettings = require('../../channel-providers/meta-channel-settings.entity');
const { processMessageJob, _private: workerPrivate } = require('../../../jobs/message-worker');
const { isDomainAgentActionEnabled } = require('../../../config/ai-runtime-flags');
const { authorize, verifyAuthorization } = require('../../ai/action-gate');
const {
    createProposedAction,
    deriveCreateOrderIdempotencyKey,
    confirmedSummaryHash: hashSummary,
} = require('../../ai/contracts/action.contract');
const { withEvidenceSnapshot } = require('../../ai/contracts/evidence.contract');

const ACTION_GATE_SECRET = 'integration-action-gate-secret-at-least-32-chars';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── b1 flag plumbing (production-shaped: explicit values, never the
//    NODE_ENV!=production default). The three variables under test. ──────────
const FLAG_VARS = [
    'DOMAIN_AGENT_RUNTIME_ENABLED',
    'AI_PREORDER_CART_EDITS_ENABLED',
    'AI_ORDER_MUTATIONS_ENABLED',
];
const BASE_FLAGS = Object.freeze({
    DOMAIN_AGENT_RUNTIME_ENABLED: 'true',   // parent runtime ON
    AI_PREORDER_CART_EDITS_ENABLED: 'true', // b1: cart prep ON  (the split flag)
    AI_ORDER_MUTATIONS_ENABLED: 'false',    //     order creation OFF
});
const applyFlags = (flags) => {
    for (const name of FLAG_VARS) {
        const value = flags[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
};
const withFlags = async (flags, fn) => {
    applyFlags(flags);
    try {
        return await fn();
    } finally {
        applyFlags(BASE_FLAGS);
    }
};

const T = {};   // threads + products + scenario state (sequential by design)

// ── helpers (journey-harness conventions) ────────────────────────────────────

const makeMerchantOwner = async (shopId, tag) => {
    const { User, UserShop } = models;
    const user = await User.create({
        email: `b1posture-${tag}-${randomUUID().slice(0, 8)}@example.test`,
        password: 'unused-test-hash',
        full_name: `B1 Posture ${tag}`,
        settings: {},
    });
    await UserShop.create({ user_id: user.id, shop_id: shopId, role: 'owner', is_active: true });
    const token = generateAccessToken({
        userId: user.id,
        email: user.email,
        shopId,
        tokenVersion: user.token_version || 0,
        mfaVerified: true,
    });
    return { Authorization: `Bearer ${token}` };
};

const makeThread = async ({ shopId, metaChannelId, name, psid }) => {
    const { Customer, Conversation } = models;
    const customer = await Customer.create({
        shop_id: shopId,
        name,
        channel_type: 'messenger',
        channel_user_id: psid,
        meta_channel_id: metaChannelId,
        messaging_consent: { facebook: { opted_in: true } },
    });
    const conversation = await Conversation.create({
        shop_id: shopId,
        customer_id: customer.id,
        channel: 'messenger',
        meta_channel_id: metaChannelId,
        role: 'user',
        message: 'b1 posture fixture',
        status: 'active',
        hitl: false,
    });
    return { shopId, metaChannelId, psid, customer, conversation };
};

const aiMessageIds = async (thread) => (await models.Message.findAll({
    where: { conversation_id: thread.conversation.id, sender: 'ai' },
    attributes: ['id'],
})).map((m) => String(m.id));

const newAiMessage = async (thread, beforeIds) => {
    const rows = await models.Message.findAll({
        where: { conversation_id: thread.conversation.id, sender: 'ai' },
        order: [['created_at', 'ASC'], ['id', 'ASC']],
    });
    const fresh = rows.filter((m) => !beforeIds.includes(String(m.id)));
    expect(fresh.length).toBeGreaterThan(0);
    return fresh[fresh.length - 1];
};

let turnSeq = 0;
/** One production-shaped inbound: durable customer Message row + real job. */
const runInbound = async (thread, text, metadata = null) => {
    turnSeq += 1;
    const externalId = `b1-posture-${turnSeq}-${randomUUID()}`;
    const before = await aiMessageIds(thread);
    const inbound = await models.Message.create({
        conversation_id: thread.conversation.id,
        content: text,
        sender: 'customer',
        external_id: externalId,
        ...(metadata ? { metadata } : {}),
    });
    const result = await processMessageJob({
        id: `b1-posture-job-${turnSeq}`,
        attemptsMade: 0,
        data: {
            shopId: thread.shopId,
            conversationId: thread.conversation.id,
            messageId: inbound.id,
            externalId,
            message: text,
            platform: 'facebook',
            recipientId: thread.psid,
            metaChannelId: thread.metaChannelId,
            senderInfo: { name: thread.customer.name },
        },
    });
    await sleep(60); // async tails, same as the journey harness
    return { result, before };
};

const lastSentQuickReplies = () => {
    const call = mockSendMessage.mock.calls.at(-1);
    const qrs = call?.[0]?.normalizedMessage?.quick_replies || null;
    expect(Array.isArray(qrs) && qrs.length).toBeTruthy();
    return qrs;
};

const liveProductSelection = async (thread) => InteractionModel.findOne({
    where: {
        shop_id: thread.shopId,
        conversation_id: thread.conversation.id,
        customer_channel_id: thread.psid,
        kind: 'PRODUCT_SELECTION',
        status: ['GENERATED', 'SENT'],
    },
});

const orderCount = async (shopId) => models.Order.count({ where: { shop_id: shopId } });

const gateRows = async (shopId, decision, actionType) => {
    const rows = await models.AuditLog.findAll({
        where: { shop_id: shopId, action: `ai.action_gate.${decision}` },
    });
    return rows.filter((r) => r.metadata?.actionType === actionType);
};
const gateCount = async (shopId, decision, actionType) => (await gateRows(shopId, decision, actionType)).length;

const sql = async (query, replacements = {}) =>
    (await sequelize.query(query, { replacements, type: sequelize.QueryTypes.SELECT }));

const walkToSummary = async (thread, sessionIdRef) => {
    const answerByStep = {
        COLLECTING_QUANTITY: '1',
        ADD_MORE: 'done',
        COLLECTING_NAME: 'Rina Akter',
        COLLECTING_PHONE: '01712345678',
        COLLECTING_ADDRESS: 'Mirpur 10, Dhaka',
        COLLECTING_ZONE: '1',
        COLLECTING_PAYMENT: 'cod',
        COLLECTING_NOTES: 'no',
    };
    for (let guard = 0; guard < 10; guard += 1) {
        const session = await OrderSession.findByPk(sessionIdRef.id || sessionIdRef);
        if (session.current_step === 'ORDER_SUMMARY') return session;
        const answer = answerByStep[session.current_step];
        if (!answer) throw new Error(`unexpected order step: ${session.current_step}`);
        await runInbound(thread, answer);
    }
    throw new Error('order session did not reach ORDER_SUMMARY');
};

// ── lifecycle ────────────────────────────────────────────────────────────────
beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AI_ACTION_GATE_SECRET = ACTION_GATE_SECRET;
    applyFlags(BASE_FLAGS); // b1 activation shape, explicit values (production-identical resolution)

    await syncSchema();
    await truncateAll();
    await seed();

    for (const shopId of [IDS.shopA, IDS.shopB]) {
        await models.ShopPilotFeatures.create({ shop_id: shopId, interaction_choices: true });
    }

    // Channel A: allow_order_creation=TRUE  → matrix row (A)
    // Channel B: allow_order_creation=FALSE → matrix row (B)  (identical AUTO send posture)
    const [settingsA] = await MetaChannelSettings.findOrCreate({ where: { channel_id: IDS.channelA } });
    await settingsA.update({ ai_auto_reply: true, automation_mode: 'AI_ACTIVE', allow_order_creation: true });
    const [settingsB] = await MetaChannelSettings.findOrCreate({ where: { channel_id: IDS.channelB } });
    await settingsB.update({ ai_auto_reply: true, automation_mode: 'AI_ACTIVE', allow_order_creation: false });

    T.a1 = await makeThread({ shopId: IDS.shopA, metaChannelId: IDS.channelA, name: 'B1 Customer A1', psid: '7000000000000201' });
    T.a2 = await makeThread({ shopId: IDS.shopA, metaChannelId: IDS.channelA, name: 'B1 Customer A2', psid: '7000000000000202' });
    T.a3 = await makeThread({ shopId: IDS.shopA, metaChannelId: IDS.channelA, name: 'B1 Customer A3', psid: '7000000000000203' });
    T.b1 = await makeThread({ shopId: IDS.shopB, metaChannelId: IDS.channelB, name: 'B1 Customer B1', psid: '7000000000000204' });

    T.authA = await makeMerchantOwner(IDS.shopA, 'a');
    T.authB = await makeMerchantOwner(IDS.shopB, 'b');
}, 240000);

afterAll(async () => {
    applyFlags(FLAG_VARS.reduce((acc, name) => ({ ...acc, [name]: undefined }), {}));
    await truncateAll();
    await sequelize.close();
});

// ═════════════════════════════════════════════════════════════════════════════
describe('b1 posture P0-P2 — merchant authoring + production-shaped flag resolution', () => {

    test('P1 merchant authors the two scenario products with sellable variants (real B1 routes)', async () => {
        const createdA = await request(app)
            .post('/api/product')
            .set(T.authA)
            .send({ name: 'B1 Posture Tunjur', description: 'Variant test panjabi', price: 2450, track_quantity: true, quantity: 0, is_active: true })
            .expect(201);
        T.productA = String(createdA.body.data.id);

        const syncA = await request(app)
            .put(`/api/product/${T.productA}/variants`)
            .set(T.authA)
            .send({ variants: [
                { option_name: 'Size', option_value: 'M', quantity: 4, price: 2500 },
                { option_name: 'Size', option_value: 'L', quantity: 3, price: 2600 },
                { option_name: 'Size', option_value: 'XL', quantity: 2, price: 2700 },
            ] })
            .expect(200);
        expect(syncA.body.data.product_quantity).toBe(9);
        T.variantsA = syncA.body.data.variants;
        T.sizeM = T.variantsA.find((v) => v.option_value === 'M');
        T.sizeL = T.variantsA.find((v) => v.option_value === 'L');
        T.sizeXL = T.variantsA.find((v) => v.option_value === 'XL');

        const createdB = await request(app)
            .post('/api/product')
            .set(T.authB)
            .send({ name: 'B1 Posture Coat', price: 1990, track_quantity: true, quantity: 0, is_active: true })
            .expect(201);
        T.productB = String(createdB.body.data.id);
        const syncB = await request(app)
            .put(`/api/product/${T.productB}/variants`)
            .set(T.authB)
            .send({ variants: [
                { option_name: 'Size', option_value: 'M', quantity: 5, price: 2000 },
                { option_name: 'Size', option_value: 'L', quantity: 5, price: 2100 },
            ] })
            .expect(200);
        expect(syncB.body.data.product_quantity).toBe(10);
        T.variantsB = syncB.body.data.variants;
        T.coatM = T.variantsB.find((v) => v.option_value === 'M');

        // Stock baseline for the final side-effect sweep (cart must never move it).
        T.initialStock = {};
        for (const v of [...T.variantsA, ...T.variantsB]) {
            T.initialStock[String(v.id)] = Number(v.quantity);
        }
        // Fixture precondition (P9 below is the real stock-authority check):
        // the seeded variants must start with positive tracked stock, else the
        // later untouched-stock assertion would pass vacuously.
        const seededStocks = Object.values(T.initialStock);
        expect(seededStocks.length).toBeGreaterThan(0);
        for (const s of seededStocks) expect(s).toBeGreaterThan(0);
    }, 90000);

    test('P2 the b1 split resolves production-identically under NODE_ENV=production (explicit values; malformed fails closed)', async () => {
        const prev = process.env.NODE_ENV;
        try {
            process.env.NODE_ENV = 'production';
            applyFlags(BASE_FLAGS);
            expect(isDomainAgentActionEnabled('READ_PRODUCT')).toBe(true);
            expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(true);   // b1 cart flag ON
            expect(isDomainAgentActionEnabled('CREATE_ORDER')).toBe(false);        // order mutations OFF
            // Founder §10 remap (2026-12-03): uncommitted-session cancel rides
            // the cart-edits flag — allowed under b1, CREATE_ORDER still denied.
            expect(isDomainAgentActionEnabled('CANCEL_ORDER_SESSION')).toBe(true);
            // Parent kill switch off ⇒ no mutating action passes, cart included.
            applyFlags({ ...BASE_FLAGS, DOMAIN_AGENT_RUNTIME_ENABLED: 'false' });
            expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(false);
            // Founder §3 (uncommitted tree): explicit-but-malformed NEVER enables
            // through the legacy fallback, even with order mutations enabled.
            applyFlags({
                DOMAIN_AGENT_RUNTIME_ENABLED: 'true',
                AI_PREORDER_CART_EDITS_ENABLED: 'yes',
                AI_ORDER_MUTATIONS_ENABLED: 'true',
            });
            expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(false);
            expect(isDomainAgentActionEnabled('CREATE_ORDER')).toBe(true);
            // UNSET dedicated flag keeps the approved migration fallback.
            applyFlags({ DOMAIN_AGENT_RUNTIME_ENABLED: 'true', AI_ORDER_MUTATIONS_ENABLED: 'false' });
            expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(false);
            applyFlags({ DOMAIN_AGENT_RUNTIME_ENABLED: 'true', AI_ORDER_MUTATIONS_ENABLED: 'true' });
            expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(true);
        } finally {
            process.env.NODE_ENV = prev;
            applyFlags(BASE_FLAGS);
        }
        // Same resolution the worker process uses for the whole suite below.
        expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(true);
        expect(isDomainAgentActionEnabled('CREATE_ORDER')).toBe(false);
    }, 30000);
});

// ═════════════════════════════════════════════════════════════════════════════
// MATRIX ROW (A): allow_order_creation=TRUE + b1 cart ON + order OFF
// → assisted cart works, autonomous order is blocked at the KILL-SWITCH layer.
// ═════════════════════════════════════════════════════════════════════════════
describe('b1 posture (A) channel allow_order_creation=TRUE — cart prep enabled, order creation blocked', () => {

    test('A1 discovery turn: reads unaffected by the order-mutations OFF flag; variant slots authored + sent', async () => {
        mockSendMessage.mockClear();
        const before = await aiMessageIds(T.a1);
        const { result } = await runInbound(T.a1, 'tell me about B1 Posture Tunjur');
        const reply = await newAiMessage(T.a1, before);
        expect(result?.skipped).toBeUndefined();
        expect(reply.content).toMatch(/B1 Posture Tunjur/);

        const row = await liveProductSelection(T.a1);
        expect(row).not.toBeNull();
        expect(row.kind).toBe('PRODUCT_SELECTION');
        expect(row.status).toBe('SENT');
        T.proposalA1 = String(row.id);
        const slots = row.options.filter((o) => o.option_id.startsWith('select:'));
        expect(slots.map((o) => String(o.variant_id)).sort())
            .toEqual([T.sizeM, T.sizeL, T.sizeXL].map((v) => String(v.id)).sort());
        T.qrsA1 = lastSentQuickReplies();
        expect(T.qrsA1.every((q) => q.payload.startsWith(`p1:${T.proposalA1}:select:`))).toBe(true);
    }, 90000);

    test('A2 variant tap BINDS: real bindVariant passes EDIT_PREORDER_CART (kill switch ON + merchant clamp ON); variant identity persisted', async () => {
        await runInbound(T.a1, 'I want to order B1 Posture Tunjur');
        let session = await OrderSession.findOne({
            where: { shop_id: IDS.shopA, customer_channel_id: T.a1.psid, status: 'ACTIVE' },
        });
        expect(session).not.toBeNull();
        T.sessionA1 = session;
        expect(session.current_step).toBe('COLLECTING_QUANTITY');
        expect(session.product_info.variant_id).toBeUndefined();
        const authorizedBefore = await gateCount(IDS.shopA, 'authorized', 'EDIT_PREORDER_CART');

        const mSlot = T.qrsA1.find((q) => q.title === 'Size M');
        expect(mSlot).toBeTruthy();
        const before = await aiMessageIds(T.a1);
        await runInbound(T.a1, 'Size M', { quick_reply: { payload: mSlot.payload } });
        const tapReply = await newAiMessage(T.a1, before);

        session = await OrderSession.findByPk(T.sessionA1.id);
        // (i) variant_id/variant_label land on the right target with the LIVE price.
        expect(String(session.product_info.variant_id)).toBe(String(T.sizeM.id));
        expect(session.product_info.variant_label).toBe('M');
        expect(session.product_info.price).toBe(2500);
        expect(session.current_step).toBe('COLLECTING_QUANTITY'); // tap never advanced the machine
        expect(session.step_data.cart ?? []).toHaveLength(0);

        expect(tapReply.content).toMatch(/set on your cart ✅/);
        expect(tapReply.metadata?.order_flow?.variant_bound).toBe(true);

        // The pass was through the REAL gate, not a bypass: authorized audit grows.
        const authorizedAfter = await gateCount(IDS.shopA, 'authorized', 'EDIT_PREORDER_CART');
        expect(authorizedAfter).toBeGreaterThan(authorizedBefore);

        const consumed = await InteractionModel.findByPk(T.proposalA1);
        expect(consumed.status).toBe('CONSUMED');
        expect(consumed.resolution.outcome.variant_bound).toBe(true);
        expect(String(consumed.resolution.outcome.selection.variant_id)).toBe(String(T.sizeM.id));
    }, 90000);

    test('A3 typed quantity + collection: gated cart edit succeeds, summary shows the bound variant at its live price', async () => {
        await runInbound(T.a1, '1');
        let session = await OrderSession.findByPk(T.sessionA1.id);
        expect(session.current_step).toBe('ADD_MORE');
        const line = session.step_data.cart.at(-1);
        // variant identity carried into the cart line (the cart prep the founder goal needs)
        expect(line).toMatchObject({
            product_id: T.productA, variant_id: String(T.sizeM.id), variant_label: 'M', price: 2500, quantity: 1,
        });

        session = await walkToSummary(T.a1, T.sessionA1);
        expect(session.current_step).toBe('ORDER_SUMMARY');
        T.summaryDeliveryCharge = Number(session.step_data.delivery_charge || 0);

        const lastMsgs = await sql(
            `SELECT content FROM messages WHERE conversation_id = :conv AND sender = 'ai' ORDER BY created_at DESC LIMIT 3`,
            { conv: T.a1.conversation.id },
        );
        expect(lastMsgs.map((r) => r.content).join('\n')).toMatch(/B1 Posture Tunjur · M x1 — ৳2500/);
    }, 120000);

    test('A4 confirm "YES": CREATE_ORDER DENIED at the KILL-SWITCH layer while the merchant clamp is TRUE; zero orders, zero side effects, honest copy', async () => {
        expect(await orderCount(IDS.shopA)).toBe(0);
        const before = await aiMessageIds(T.a1);
        await runInbound(T.a1, 'YES');
        const confirmReply = await newAiMessage(T.a1, before);

        // The founder goal, proven: the cart is REAL (A2/A3) and the order is NOT.
        expect(await orderCount(IDS.shopA)).toBe(0);
        expect(confirmReply.content).toMatch(/A team member will confirm this order/i);
        expect(confirmReply.content).toMatch(/B1 Posture Tunjur · M x1 — ৳2500/); // summary still shown
        expect(confirmReply.content).not.toMatch(/order placed successfully/i);
        expect(confirmReply.metadata?.order_flow?.mutation_blocked).toBe(true);
        expect(confirmReply.metadata?.order_flow?.step).toBe('ORDER_SUMMARY');

        const session = await OrderSession.findByPk(T.sessionA1.id);
        expect(session.status).toBe('ACTIVE');
        expect(session.current_step).toBe('ORDER_SUMMARY');
        expect(session.created_order_id ?? null).toBeNull();

        // Layer attribution on the persisted audit row: the MERCHANT clamp was ON
        // (channel true) — only the env kill-switch denied. No token was minted.
        const denied = await gateRows(IDS.shopA, 'denied', 'CREATE_ORDER');
        expect(denied.length).toBeGreaterThanOrEqual(1);
        const killSwitchDenials = denied.filter(
            (r) => r.metadata?.reasonCode === 'runtime_kill_switch_enabled',
        );
        expect(killSwitchDenials.length).toBeGreaterThanOrEqual(1);
        expect(killSwitchDenials[0].metadata?.checkResults?.merchant_mode_allows_mutation).toBe(true);
        expect(await gateCount(IDS.shopA, 'authorized', 'CREATE_ORDER')).toBe(0);
    }, 90000);

    test('A5 emergency stop wins over the b1 flags: fresh safety read clamps the cart even with a stale AUTO guard, and the same tap binds after clear', async () => {
        // Thread a3: discovery + session start while healthy (session start is ungated).
        mockSendMessage.mockClear();
        await runInbound(T.a3, 'tell me about B1 Posture Tunjur');
        const proposal = await liveProductSelection(T.a3);
        expect(proposal).not.toBeNull();
        T.proposalA3 = String(proposal.id);
        const mSlot = lastSentQuickReplies().find((q) => q.title === 'Size M');
        expect(mSlot).toBeTruthy();
        await runInbound(T.a3, 'I want to order B1 Posture Tunjur');
        const session = await OrderSession.findOne({
            where: { shop_id: IDS.shopA, customer_channel_id: T.a3.psid, status: 'ACTIVE' },
        });
        expect(session).not.toBeNull();
        const bytesBefore = JSON.stringify(session.step_data);

        // The AUTHORITATIVE clamp itself (production code, real rows): channel A
        // says true, env flags say cart-ON/order-OFF, mode says AUTO → allowed.
        expect(await workerPrivate.resolveMutationsAllowed(IDS.shopA, { id: IDS.channelA }, 'AUTO')).toBe(true);

        await models.Shop.update(
            { ai_emergency_stop: true, ai_emergency_stop_at: new Date(), ai_emergency_stop_source: 'b1-posture-test' },
            { where: { id: IDS.shopA } },
        );
        try {
            // W3: even against a STALE guard captured as AUTO before the stop, the
            // fresh Shop safety read wins → mutationsAllowed=false.
            expect(await workerPrivate.resolveMutationsAllowed(IDS.shopA, { id: IDS.channelA }, 'AUTO')).toBe(false);
            const authorizedBefore = await gateCount(IDS.shopA, 'authorized', 'EDIT_PREORDER_CART');
            await runInbound(T.a3, 'Size M', { quick_reply: { payload: mSlot.payload } });
            const afterStop = await OrderSession.findByPk(session.id);
            // Nothing bound while stopped — the stop outranks every b1 env flag.
            expect(JSON.stringify(afterStop.step_data)).toBe(bytesBefore);
            expect(afterStop.product_info.variant_id).toBeUndefined();
            expect(await gateCount(IDS.shopA, 'authorized', 'EDIT_PREORDER_CART')).toBe(authorizedBefore);
            expect(await orderCount(IDS.shopA)).toBe(0);
        } finally {
            await models.Shop.update(
                { ai_emergency_stop: false, ai_emergency_stop_at: null, ai_emergency_stop_by: null, ai_emergency_stop_source: null, ai_emergency_stop_prior_mode: null },
                { where: { id: IDS.shopA } },
            );
        }

        // Release: the same production path now binds — proving the stop (not the
        // flags, not a broken flow) was what denied.
        expect(await workerPrivate.resolveMutationsAllowed(IDS.shopA, { id: IDS.channelA }, 'AUTO')).toBe(true);
        const authorizedBeforeRelease = await gateCount(IDS.shopA, 'authorized', 'EDIT_PREORDER_CART');
        const before = await aiMessageIds(T.a3);
        await runInbound(T.a3, 'Size M', { quick_reply: { payload: mSlot.payload } });
        const reply = await newAiMessage(T.a3, before);
        const afterRelease = await OrderSession.findByPk(session.id);
        expect(String(afterRelease.product_info.variant_id)).toBe(String(T.sizeM.id));
        expect(afterRelease.product_info.variant_label).toBe('M');
        expect(reply.content).toMatch(/set on your cart ✅/);
        expect(await gateCount(IDS.shopA, 'authorized', 'EDIT_PREORDER_CART')).toBeGreaterThan(authorizedBeforeRelease);
    }, 150000);
});

// ═════════════════════════════════════════════════════════════════════════════
// MATRIX ROW (B): channel allow_order_creation=FALSE + the SAME b1 env flags.
// → the merchant clamp denies the cart at gate level (kill switch is ON), so
//   b1 env ALONE never enables assisted selling.
// ═════════════════════════════════════════════════════════════════════════════
describe('b1 posture (B) channel allow_order_creation=FALSE — b1 cart flag ON is NOT enough', () => {

    test('B1 discovery + session start proceed (presentation needs no mutation authority)', async () => {
        mockSendMessage.mockClear();
        await runInbound(T.b1, 'tell me about B1 Posture Coat');
        const row = await liveProductSelection(T.b1);
        expect(row).not.toBeNull();
        expect(row.status).toBe('SENT');
        T.proposalB1 = String(row.id);
        T.qrsB1 = lastSentQuickReplies();
        const slots = row.options.filter((o) => o.option_id.startsWith('select:'));
        expect(slots.every((o) => o.variant_id)).toBe(true);

        await runInbound(T.b1, 'I want to order B1 Posture Coat');
        const session = await OrderSession.findOne({
            where: { shop_id: IDS.shopB, customer_channel_id: T.b1.psid, status: 'ACTIVE' },
        });
        expect(session).not.toBeNull(); // session creation itself is ungated
        T.sessionB1 = session;
        expect(session.current_step).toBe('COLLECTING_QUANTITY');
    }, 120000);

    test('B2 variant tap DENIED at the MERCHANT CLAMP (kill switch ON): zero authorized cart edits, byte-identical session, honest copy, variant NOT bound', async () => {
        const bytesBefore = JSON.stringify(T.sessionB1.step_data);
        const piBefore = JSON.stringify(T.sessionB1.product_info);

        const mSlot = T.qrsB1.find((q) => q.title === 'Size M');
        expect(mSlot).toBeTruthy();
        const before = await aiMessageIds(T.b1);
        await runInbound(T.b1, 'Size M', { quick_reply: { payload: mSlot.payload } });
        const tapReply = await newAiMessage(T.b1, before);

        // (i) the variant lands NOWHERE persistent: byte-identical state.
        const session = await OrderSession.findByPk(T.sessionB1.id);
        expect(JSON.stringify(session.step_data)).toBe(bytesBefore);
        expect(JSON.stringify(session.product_info)).toBe(piBefore);
        expect(session.product_info.variant_id).toBeUndefined();

        // Honest intent-only copy — no cart claim anywhere.
        expect(tapReply.content).toMatch(/You picked “B1 Posture Coat” ✅/);
        expect(tapReply.content).toMatch(/with the variant you selected/);
        expect(tapReply.content).not.toMatch(/cart|কার্ট/i);

        const consumed = await InteractionModel.findByPk(T.proposalB1);
        expect(consumed.status).toBe('CONSUMED'); // honest consumption, not a silent drop
        expect(consumed.resolution.outcome.selection_recorded).toBe(true);
        expect(String(consumed.resolution.outcome.selection.variant_id)).toBe(String(T.coatM.id));
        expect(consumed.resolution.outcome.variant_bound).toBeUndefined();

        // LAYER ATTRIBUTION (the founder §2 finding, on the persisted row):
        // denied with reasonCode merchant_mode_allows_mutation while
        // checkResults.runtime_kill_switch_enabled === true — i.e. the b1 cart
        // flag was ON and the CHANNEL clamp is what refused.
        const denied = await gateRows(IDS.shopB, 'denied', 'EDIT_PREORDER_CART');
        expect(denied.some((r) => r.metadata?.reasonCode === 'merchant_mode_allows_mutation'
            && r.metadata?.checkResults?.runtime_kill_switch_enabled === true)).toBe(true);
        // …and NO cart edit ever authorized on this merchant, env flags notwithstanding.
        expect(await gateCount(IDS.shopB, 'authorized', 'EDIT_PREORDER_CART')).toBe(0);
    }, 120000);

    test('B3 typed quantity (first gated cart WRITE) also denied at the clamp; session inert; zero orders; confirm unreachable', async () => {
        const bytesBefore = JSON.stringify(T.sessionB1.step_data);
        const beforeQty = await aiMessageIds(T.b1);
        await runInbound(T.b1, '1');
        const qtyReply = await newAiMessage(T.b1, beforeQty);
        // J7's documented trap: order-flow.service.js carries two canonically
        // equivalent spellings of যায়নি (য় precomposed vs য+nuakta). Compare in
        // NFC — same honest bytes either way; no silent-claim leniency.
        const norm = (s) => String(s).normalize('NFC');
        const BN_DENIALS = ['অর্ডারটি নিরাপদে আপডেট করা যায়নি। আমাদের টিম বিষয়টি দেখে দেবে।']
            .map(norm);
        expect(BN_DENIALS.includes(norm(qtyReply.content))
            || norm(qtyReply.content).includes('I could not safely update the order yet')).toBe(true);
        expect(qtyReply.metadata?.order_flow?.order_session).toBe('mutation_denied');

        const session = await OrderSession.findByPk(T.sessionB1.id);
        expect(session.status).toBe('ACTIVE');
        expect(JSON.stringify(session.step_data)).toBe(bytesBefore); // still byte-identical
        expect(session.current_step).toBe('COLLECTING_QUANTITY');    // never reaches summary
        expect(await orderCount(IDS.shopB)).toBe(0);
    }, 90000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe('b1 posture P7-P8 — cross-customer tap rejection + gate-layer truth-table probe', () => {

    test('P7 a different customer tapping the victim’s variant slot is rejected at the kernel scope wall (state inert, no bind)', async () => {
        mockSendMessage.mockClear();
        await runInbound(T.a2, 'tell me about B1 Posture Tunjur');
        const proposal = await liveProductSelection(T.a2);
        expect(proposal).not.toBeNull();
        const mSlot = lastSentQuickReplies().find((q) => q.title === 'Size M');
        expect(mSlot).toBeTruthy();

        // Forgery at the kernel entry (a verified webhook cannot produce this PSID):
        const steal = await interactions.resolveInteraction({
            payload: mSlot.payload,
            shopId: IDS.shopA,
            customerChannelId: '8000000000000099', // different customer
            metaChannelId: IDS.channelA,
            conversationId: T.a2.conversation.id,
            mutationsAllowed: true, // full authority grant — the scope wall must hold anyway
        });
        expect(steal).toMatchObject({ resolved: false, code: 'INTERACTION_SCOPE_CUSTOMER' });
        const row = await InteractionModel.findByPk(proposal.id);
        expect(row.status).toBe('SENT');
        expect(row.resolution ?? null).toBeNull();
        // No session existed for a2 and none was created by the forgery.
        expect(await OrderSession.count({ where: { shop_id: IDS.shopA, customer_channel_id: T.a2.psid } })).toBe(0);
        expect(await orderCount(IDS.shopA)).toBe(0);
    }, 90000);

    test('P8 gate-layer truth table for CREATE_ORDER via the REAL authorize(): merchant clamp alone denies, kill switch alone denies, both-on is the authorized control (never executed)', async () => {
        const buildAction = () => {
            const summaryHash = hashSummary({
                currency: 'BDT',
                customerName: 'Rina Akter',
                customerPhone: '01712345678',
                address: 'Mirpur 10, Dhaka',
                deliveryCharge: 0,
                deliveryMethod: 'COURIER',
                paymentMethod: 'cod',
                items: [{
                    productId: T.productB, variantId: String(T.coatM.id), quantity: 1, unitPrice: 2000, lineTotal: 2000,
                }],
                total: 2000,
            });
            const conversationId = T.b1.conversation.id;
            const orderSessionId = T.sessionB1.id;
            const idempotencyKey = deriveCreateOrderIdempotencyKey({
                shopId: IDS.shopB, conversationId, orderSessionId, confirmedSummaryHash: summaryHash,
            });
            const evidenceSnapshot = withEvidenceSnapshot({
                shopId: IDS.shopB,
                conversationId,
                customerId: T.b1.customer.id,
                sourceText: `CREATE_ORDER:${orderSessionId}`,
            });
            const action = createProposedAction({
                requestedByAgent: 'OrderAgent',
                actionType: 'CREATE_ORDER',
                domain: 'ORDER',
                shopId: IDS.shopB,
                conversationId,
                idempotencyKey,
                evidenceSnapshotHash: evidenceSnapshot.snapshotHash,
                payload: { orderSessionId, summaryHash },
                confirmation: { summaryHash, confirmedBy: 'CUSTOMER', orderSessionId },
            });
            const context = {
                traceId: `b1-posture-probe-${randomUUID()}`,
                tenant: {
                    shopId: IDS.shopB,
                    channelId: 'messenger',
                    platform: 'META_MESSENGER',
                    customerId: T.b1.customer.id,
                    conversationId,
                },
                tenantRecordsMatch: true,
                currentDomain: 'ORDER',
                domainHops: 0,
                expectedIdempotencyKey: idempotencyKey,
                idempotencyCommitted: false,
                evidenceSnapshot,
                materialStateRevalidated: true,
                customerConfirmationValid: true,
                costBudgetAvailable: true,
            };
            return { action, context, idempotencyKey, evidenceSnapshot };
        };

        // Cell 1: kill switch ON (mutations flag temporarily true) but MERCHANT
        // CLAMP OFF (channel B true state) → deny named merchant_mode_allows_mutation.
        await withFlags({ ...BASE_FLAGS, AI_ORDER_MUTATIONS_ENABLED: 'true' }, async () => {
            const { action, context } = buildAction();
            const result = await authorize(action, { ...context, merchantModeAllowsMutation: false });
            expect(result.authorized).toBe(false);
            expect(result.reasonCode).toBe('merchant_mode_allows_mutation');
            expect(result.checkResults.runtime_kill_switch_enabled).toBe(true);
        });

        // Cell 2: merchant clamp ON but kill switch OFF (the suite's BASE_FLAGS) →
        // deny named runtime_kill_switch_enabled — this is exactly row (A) A4.
        {
            const { action, context } = buildAction();
            const result = await authorize(action, { ...context, merchantModeAllowsMutation: true });
            expect(result.authorized).toBe(false);
            expect(result.reasonCode).toBe('runtime_kill_switch_enabled');
            expect(result.checkResults.merchant_mode_allows_mutation).toBe(true);
        }

        // Control cell: both ON authorizes (HMAC mint real) — and this token is
        // NEVER handed to a mutation executor; it only proves the probe context
        // was otherwise valid, so the two denials above are single-cause.
        await withFlags({ ...BASE_FLAGS, AI_ORDER_MUTATIONS_ENABLED: 'true' }, async () => {
            const { action, context, idempotencyKey, evidenceSnapshot } = buildAction();
            const result = await authorize(action, { ...context, merchantModeAllowsMutation: true });
            expect(result.authorized).toBe(true);
            expect(result.authorization.signature).toMatch(/^[0-9a-f]{64}$/);
            expect(verifyAuthorization(result.authorization, {
                actionType: 'CREATE_ORDER',
                shopId: IDS.shopB,
                idempotencyKey,
                evidenceSnapshotHash: evidenceSnapshot.snapshotHash,
            })).toBe(true);
            // The b1 separation also holds per-action: with cart ON / order OFF,
            // verifyAuthorization (action-gate.service.js:260) refuses a mint
            // replay if the operator flips the order flag back off between mint
            // and use — kill-switch state is re-evaluated at the SERVICE boundary.
        });

        // verify-side re-check (action-gate.service.js:260 under BASE_FLAGS:
        // AI_ORDER_MUTATIONS_ENABLED=false): a structurally valid mint whose
        // signature is intact is STILL refused once the flag is off.
        {
            let minted = null;
            await withFlags({ ...BASE_FLAGS, AI_ORDER_MUTATIONS_ENABLED: 'true' }, async () => {
                const { action, context } = buildAction();
                minted = (await authorize(action, { ...context, merchantModeAllowsMutation: true })).authorization;
            });
            expect(minted).toBeTruthy();
            expect(verifyAuthorization(minted, { actionType: 'CREATE_ORDER', shopId: IDS.shopB })).toBe(false);
        }
    }, 90000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe('b1 posture P9 — end-state side-effect sweep (nothing but session cart state ever moved)', () => {

    test('P9 zero orders, zero payments, zero courier dispatch, stock unchanged, no accept_payment/book_courier authorizations anywhere', async () => {
        expect(await orderCount(IDS.shopA)).toBe(0);
        expect(await orderCount(IDS.shopB)).toBe(0);

        // (ii) no accept_payment / book_courier side effects anywhere:
        expect(await gateCount(IDS.shopA, 'authorized', 'ACCEPT_PAYMENT')).toBe(0);
        expect(await gateCount(IDS.shopA, 'authorized', 'BOOK_COURIER')).toBe(0);
        expect(await gateCount(IDS.shopB, 'authorized', 'ACCEPT_PAYMENT')).toBe(0);
        expect(await gateCount(IDS.shopB, 'authorized', 'BOOK_COURIER')).toBe(0);
        expect(await models.CourierDispatch.count({ where: { shop_id: [IDS.shopA, IDS.shopB] } })).toBe(0);
        expect(await models.PaymentTransaction.count({ where: { shop_id: [IDS.shopA, IDS.shopB] } })).toBe(0);
        expect(mockCreateDeliveryOrder).not.toHaveBeenCalled();

        // no unexpected inventory decrement beyond cart semantics — in this design
        // cart preparation NEVER decrements; only a committed order does (J5).
        for (const v of [...T.variantsA, ...T.variantsB]) {
            const fresh = await ProductVariant.findByPk(v.id);
            expect(Number(fresh.quantity)).toBe(T.initialStock[String(v.id)]);
        }
        const productA = await models.Product.findByPk(T.productA);
        const productB = await models.Product.findByPk(T.productB);
        expect(Number(productA.quantity)).toBe(9);
        expect(Number(productB.quantity)).toBe(10);

        // No session ever points at an order. (P8's isolated control-cell mint
        // authorized a token that was never executed — it created no order and
        // is not bound to any session; no customer journey in this file ever
        // received a CREATE_ORDER authorization.)
        const { Op } = require('sequelize');
        expect(await OrderSession.count({ where: { created_order_id: { [Op.ne]: null } } })).toBe(0);
        const shopACreateAuthorized = await gateCount(IDS.shopA, 'authorized', 'CREATE_ORDER');
        const shopBCreateJourneyAuthorized = (await gateRows(IDS.shopB, 'authorized', 'CREATE_ORDER'))
            .filter((r) => r.metadata?.taskId === String(T.sessionB1.id)).length;
        expect(shopACreateAuthorized).toBe(0);
        expect(shopBCreateJourneyAuthorized).toBe(0);
    }, 60000);
});

describe('M-1 merchant cart conversion — human commit under the SAME cart-only posture', () => {
    const makeStaff = async (shopId) => {
        const { User, UserShop } = models;
        const user = await User.create({
            email: `b1staff-${randomUUID().slice(0, 8)}@example.test`,
            password: 'unused-test-hash', full_name: 'B1 Viewer', settings: {},
        });
        await UserShop.create({ user_id: user.id, shop_id: shopId, role: 'staff', is_active: true });
        return { Authorization: `Bearer ${generateAccessToken({
            userId: user.id, email: user.email, shopId,
            tokenVersion: user.token_version || 0, mfaVerified: true,
        })}` };
    };

    test('owner converts the AI-prepared cart; AI CREATE_ORDER remains never-authorized; replay is one order', async () => {
        T.m1 = await makeThread({ shopId: IDS.shopA, metaChannelId: IDS.channelA, name: 'M1 Customer', psid: '7000000000000901' });
        await runInbound(T.m1, 'I want to order B1 Posture Tunjur');
        let session = await OrderSession.findOne({
            where: { shop_id: IDS.shopA, customer_channel_id: T.m1.psid, status: 'ACTIVE' },
        });
        expect(session).not.toBeNull();
        // Typed option value binds the variant through the same gated path
        // (#355 free-text equivalence) — the cart the merchant converts must
        // carry the variant the customer actually chose.
        await runInbound(T.m1, 'Size M');
        session = await OrderSession.findByPk(session.id);
        expect(String(session.product_info.variant_id)).toBe(String(T.sizeM.id));
        session = await walkToSummary(T.m1, session);
        expect(session.current_step).toBe('ORDER_SUMMARY');
        const sid = String(session.id);
        const charge = Number(session.step_data.delivery_charge || 0);

        const viewer = await makeStaff(IDS.shopA); // staff role — requireOwnerOrAdmin must reject
        const denied = await request(app)
            .post(`/api/order-session/${sid}/merchant-convert`)
            .set(viewer);
        expect(denied.status).toBe(403);

        const res = await request(app)
            .post(`/api/order-session/${sid}/merchant-convert`)
            .set(T.authA);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, converted: true });
        const orderId = res.body.order.id;
        expect(res.body.order.payment_status).toBe('unpaid');

        session = await OrderSession.findByPk(sid);
        expect(session.status).toBe('COMPLETED');
        expect(String(session.created_order_id)).toBe(String(orderId));
        expect(await orderCount(IDS.shopA)).toBe(1);

        // The commit was HUMAN: the kill switch never authorized a CREATE_ORDER.
        expect(await gateCount(IDS.shopA, 'authorized', 'CREATE_ORDER')).toBe(0);
        expect(await gateCount(IDS.shopA, 'denied', 'CREATE_ORDER')).toBeGreaterThan(0); // A4's blocked confirm

        const replay = await request(app)
            .post(`/api/order-session/${sid}/merchant-convert`)
            .set(T.authA);
        expect(replay.status).toBe(200);
        expect(replay.body.idempotent_replay).toBe(true);
        expect(String(replay.body.order.id)).toBe(String(orderId));
        expect(await orderCount(IDS.shopA)).toBe(1);

        const order = await models.Order.findByPk(orderId);
        const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
        expect(items[0]).toMatchObject({ variant_id: String(T.sizeM.id), quantity: 1 });
        expect(Number(items[0].price)).toBe(2500); // live catalog price, not a body-supplied value
        expect(Number(order.total)).toBe(2500 + charge);
        expect(order.customer_phone).toBe('01712345678');
        expect(order.order_status).toBe('confirmed');
    }, 150000);
});
