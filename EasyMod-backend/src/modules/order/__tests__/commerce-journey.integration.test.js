'use strict';

/**
 * Batch 3 — END-TO-END COMMERCE JOURNEY (founder directives §4 + A1/A4,
 * review §12 gate).
 *
 * The acceptance spine for the whole batch on REAL PostgreSQL:
 *   merchant authors product+variants (real product.routes.js + B1 variant API,
 *   supertest with a real JWT) → customer discovery turn through the REAL
 *   message-worker job (deterministic intent-router/search reply + Batch-3
 *   variant-slot glue authors a PRODUCT_SELECTION proposal) → variant chip tap
 *   through the worker → real interactions kernel resolveInteraction → cart
 *   bind through the gated EDIT_PREORDER_CART path → typed checkout through the
 *   real processStep machine → ORDER_SUMMARY → confirm through the real Action
 *   Gate (HMAC) → persisted order rows (variant id/label, live variant price,
 *   COD unpaid) → receipt composed from the committed ROW.
 *
 * Per founder A1 the journey is driven through production-shaped entry points:
 * every customer hop is a real Message row + processMessageJob call (the same
 * function the BullMQ worker executes), and every merchant hop is a real
 * HTTP route through src/app with the real authenticate middleware.
 * HARNESS BOUNDARY (A4-honest): the webhook ingress (signature verification)
 * and the transport are replaced by the provider-registry mock — quick-reply
 * payloads come from the SAME renderQuickReplies output the real provider
 * would carry, and taps arrive as ordinary inbound Message rows with
 * metadata.quick_reply.payload exactly as meta-webhook-events.handler persists
 * them. Cross-customer isolation is driven at the kernel entry
 * (resolveInteraction) because a real webhook cannot forge a verified inbound
 * PSID — the forged scope IS the test.
 *
 * Conventions copied from message-worker.action-gate.integration.test.js:
 * same mock set, same tests/meta-e2e/fixtures syncSchema()+seed() bootstrap
 * (migration chain + sequelize.sync, disposable-DB guard), same job shape.
 * Sequences are intentionally coupled (J1→J6 build one continuous shop-A
 * journey); jest.integration.config.js runs one worker, one file at a time.
 */

const { randomUUID } = require('crypto');

// ── External-boundary mocks (mirror of the action-gate integration harness) ──
// NOTE: jest.mock factories may only close over `mock`-prefixed variables, so
// they use Math.random instead of the top-level randomUUID below.
const mockSendMessage = jest.fn(async () => ({ providerMessageId: `meta-${Date.now()}-${Math.random().toString(36).slice(2)}` }));
const mockLookupCourierOrder = jest.fn();

jest.mock('../../../jobs/message-queue', () => ({ connection: {} }));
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
    createDeliveryOrder: jest.fn(async () => ({
        provider: 'steadfast',
        consignment_id: `CN-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        tracking_code: `TRK-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        status: 'pending',
    })),
}));
jest.mock('../../policy/policy.engine', () => ({
    evaluateOutbound: jest.fn(async () => ({
        allow: true, decisionId: 'journey-policy', reason: null, transform: null,
    })),
}));
// Merchant AI mode is seeded into shop.settings by tests/meta-e2e/fixtures;
// the resolver mock pins the SAME shape the action-gate integration harness
// pins so the AUTO send path is deterministic. The mutation clamp under test
// (resolveMutationsAllowed) is NOT mocked here — it re-reads the real
// MetaChannelSettings row (channel B: allow_order_creation=false is a genuine
// merchant-surface toggle, the state the negative spine exercises).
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
    analyzeSentiment: jest.fn(async () => ({ sentiment: 'positive', score: 1, method: 'journey-fixture' })),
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
const productSearch = require('../../product/product-search.service');
const { TTL_MS } = require('../../interactions/interaction.contract');
const { processMessageJob } = require('../../../jobs/message-worker');

const ACTION_GATE_SECRET = 'integration-action-gate-secret-at-least-32-chars';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Journey-scoped fixture identities (distinct from the action-gate suite's).
const THREADS = {};

// ── helpers ──────────────────────────────────────────────────────────────────

const makeMerchantOwner = async (shopId, tag) => {
    const { User, UserShop } = models;
    const user = await User.create({
        email: `journey-${tag}-${randomUUID().slice(0, 8)}@example.test`,
        password: 'unused-test-hash',
        full_name: `Journey ${tag}`,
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
        message: 'journey fixture',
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
    const externalId = `journey-${turnSeq}-${randomUUID()}`;
    const before = await aiMessageIds(thread);
    const inbound = await models.Message.create({
        conversation_id: thread.conversation.id,
        content: text,
        sender: 'customer',
        external_id: externalId,
        ...(metadata ? { metadata } : {}),
    });
    const result = await processMessageJob({
        id: `journey-job-${turnSeq}`,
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
    await sleep(60); // post-create async tails (courier claim/cache) like the action-gate harness
    return { result, before };
};

/** Quick-reply payloads the provider actually received on the last send. */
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

const gateAudits = async (shopId, decision, actionType) => {
    const rows = await models.AuditLog.findAll({
        where: { shop_id: shopId, action: `ai.action_gate.${decision}` },
    });
    return rows.filter((r) => r.metadata?.actionType === actionType);
};

const sql = async (query, replacements = {}) =>
    (await sequelize.query(query, { replacements, type: sequelize.QueryTypes.SELECT }));

// ── lifecycle ────────────────────────────────────────────────────────────────
beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AI_ACTION_GATE_SECRET = ACTION_GATE_SECRET;
    await syncSchema(); // migration chain (npm run migrate in a child) + sequelize.sync — meta-e2e convention
    await truncateAll(); // idempotent reruns: seed() uses fixed UUIDs (action-gate truncates in afterAll)
    await seed();      // tenant, shops A/B, subscriptions, catalog, channels, FAQ — all synthetic

    // Pilot flags are merchant-authored config (shop_pilot_features rows).
    for (const shopId of [IDS.shopA, IDS.shopB]) {
        await models.ShopPilotFeatures.create({ shop_id: shopId, interaction_choices: true });
    }

    // Channel A: full AUTO posture (mirrors the action-gate harness).
    // Channel B: the SAME AUTO send posture but allow_order_creation=false —
    // the genuine merchant-level clamp the negative spine must degrade under.
    const [settingsA] = await MetaChannelSettings.findOrCreate({ where: { channel_id: IDS.channelA } });
    await settingsA.update({ ai_auto_reply: true, automation_mode: 'AI_ACTIVE', allow_order_creation: true });
    const [settingsB] = await MetaChannelSettings.findOrCreate({ where: { channel_id: IDS.channelB } });
    await settingsB.update({ ai_auto_reply: true, automation_mode: 'AI_ACTIVE', allow_order_creation: false });

    THREADS.a = await makeThread({ shopId: IDS.shopA, metaChannelId: IDS.channelA, name: 'Journey Customer A', psid: '7000000000000101' });
    THREADS.a2 = await makeThread({ shopId: IDS.shopA, metaChannelId: IDS.channelA, name: 'Journey Customer A2', psid: '7000000000000102' });
    THREADS.a3 = await makeThread({ shopId: IDS.shopA, metaChannelId: IDS.channelA, name: 'Journey Customer A3', psid: '7000000000000103' });
    THREADS.b = await makeThread({ shopId: IDS.shopB, metaChannelId: IDS.channelB, name: 'Journey Customer B', psid: '7000000000000104' });

    THREADS.authA = await makeMerchantOwner(IDS.shopA, 'a');
    THREADS.authB = await makeMerchantOwner(IDS.shopB, 'b');
}, 240000);

afterAll(async () => {
    await truncateAll();
    await sequelize.close();
});

// ═════════════════════════════════════════════════════════════════════════════
describe('Commerce journey (Batch 3) — merchant → discovery → variant tap → cart → confirm → order → receipt', () => {

    // Shared per-scenario state (sequential by design: this IS the journey).
    const S = {};

    // ── HOP 1: merchant authors product + sellable variants (real API path) ──
    test('J1 merchant creates product then sellable variants through the real B1 routes; rows + GET persisted', async () => {
        const created = await request(app)
            .post('/api/product')
            .set(THREADS.authA)
            .send({
                name: 'Mou Chash Tunjur',
                description: 'Handloom panjabi sold in sizes',
                price: 2450,
                track_quantity: true,
                quantity: 0,
                is_active: true,
            })
            .expect(201);
        S.productId = String(created.body.data.id);
        expect(S.productId).toBeTruthy();

        // Doctrine pin (founder §5): the product body is NOT a variant write
        // surface — the relational rows live behind /:id/variants only.
        const smuggle = await request(app)
            .post('/api/product')
            .set(THREADS.authA)
            .send({ name: 'Guard Probe', price: 100, product_variants: [{ option_name: 'Size', option_value: 'Z' }] });
        expect(smuggle.status).toBe(400); // validator forbids the key (service guard is the second wall, product.service.js:233/358)

        const sync = await request(app)
            .put(`/api/product/${S.productId}/variants`)
            .set(THREADS.authA)
            .send({
                variants: [
                    { option_name: 'Size', option_value: 'M', quantity: 4, price: 2500 },
                    { option_name: 'Size', option_value: 'L', quantity: 3, price: 2600 },
                    { option_name: 'Size', option_value: 'XL', quantity: 2, price: 2700 },
                ],
            })
            .expect(200);
        expect(sync.body.data.variants).toHaveLength(3);
        S.variantIds = sync.body.data.variants.map((v) => String(v.id)).sort();
        expect(S.variantIds).toHaveLength(3);
        // stock-coherence rollup (B1 engine): product quantity mirrors the set
        expect(Number(sync.body.data.product_quantity)).toBe(9);

        const rows = await ProductVariant.findAll({ where: { product_id: S.productId } });
        expect(rows).toHaveLength(3);
        expect(rows.every((v) => v.is_active === true)).toBe(true);
        S.sizeM = rows.find((v) => v.option_value === 'M');
        S.sizeL = rows.find((v) => v.option_value === 'L');
        S.sizeXL = rows.find((v) => v.option_value === 'XL');
        expect(Number(S.sizeM.price)).toBe(2500); // live variant price ≠ product price (2450)

        const listed = await request(app)
            .get(`/api/product/${S.productId}/variants`)
            .set(THREADS.authA)
            .expect(200);
        expect(listed.body.data.variants).toHaveLength(3);

        const fetched = await request(app)
            .get(`/api/product/${S.productId}`)
            .set(THREADS.authA)
            .expect(200);
        expect(fetched.body.data.name).toBe('Mou Chash Tunjur');
        expect(Number(fetched.body.data.quantity)).toBe(9);
    }, 90000);

    // ── HOP 2: real worker discovery turn → variant-slot PRODUCT_SELECTION ────
    test('J2 discovery turn: real search returns variants; real glue authors variant-slot proposal (kernel row + wire quick replies)', async () => {
        // Real retrieval candidate (same service the router/worker uses):
        const { products, wasFallback } = await productSearch.searchForOrder({
            shopId: IDS.shopA, query: 'Mou Chash Tunjur', limit: 5,
        });
        expect(wasFallback).toBe(false);
        const hit = products.find((p) => String(p.id) === S.productId);
        expect(hit).toBeTruthy();
        expect(Array.isArray(hit.variants) && hit.variants).toHaveLength(3); // LATERAL relational variants

        const before = await aiMessageIds(THREADS.a);
        mockSendMessage.mockClear();
        const { result } = await runInbound(THREADS.a, 'tell me about Mou Chash Tunjur');
        const reply = await newAiMessage(THREADS.a, before);
        expect(result?.skipped).toBeUndefined();
        expect(reply.content).toMatch(/Mou Chash Tunjur/);

        const row = await liveProductSelection(THREADS.a);
        expect(row).not.toBeNull();
        S.discoveryRowId = String(row.id);
        expect(row.kind).toBe('PRODUCT_SELECTION');
        expect(row.status).toBe('SENT'); // markSent ran at the delivery-ack site (message-worker.js:4279-4281)
        expect(row.language).toBe('en');
        // Variant slots — the Batch-3 glue (message-worker.js:3202-3273) over the
        // SINGLE focused product; every slot carries a real variant_id.
        const slots = row.options.filter((o) => o.option_id.startsWith('select:'));
        expect(slots.map((o) => o.option_id)).toEqual(['select:1', 'select:2', 'select:3']);
        expect(slots.map((o) => String(o.variant_id)).sort()).toEqual([...S.variantIds].sort());
        expect(slots.every((o) => String(o.product_id) === S.productId)).toBe(true);
        expect(slots.map((o) => o.title)).toEqual(expect.arrayContaining(['Size M', 'Size L', 'Size XL']));
        // Offer digest now folds the variant set (interactions.service.js:243-277)
        expect(row.bound_context_version).toMatch(/^cat:v1:[0-9a-f]{32}$/);
        expect(row.bound_entity_type).toBe('variant');
        // Shortest TTL by contract: catalog facts go stale fastest.
        const ttl = TTL_MS.PRODUCT_SELECTION;
        const expiresIn = new Date(row.expires_at).getTime() - Date.now();
        expect(expiresIn).toBeGreaterThan(ttl - 120_000);
        expect(expiresIn).toBeLessThanOrEqual(ttl + 60_000);

        // The wire shape the customer actually got (provider payload):
        S.qrs = lastSentQuickReplies();
        expect(S.qrs).toHaveLength(3);
        for (const qr of S.qrs) {
            expect(qr.payload).toMatch(new RegExp(`^p1:${S.discoveryRowId}:select:[1-3]$`));
        }
        // Row link survives on the durable assistant turn:
        expect(String(reply.metadata?.interaction_id || '')).toBe(S.discoveryRowId);
    }, 90000);

    // ── HOP 3: checkout starts (typed), then the variant chip tap BINDS ───────
    test('J3 typed order start creates the session; variant tap binds variant_id through the gated EDIT_PREORDER_CART path', async () => {
        await runInbound(THREADS.a, 'I want to order Mou Chash Tunjur');
        let session = await OrderSession.findOne({
            where: { shop_id: IDS.shopA, customer_channel_id: THREADS.a.psid, status: 'ACTIVE' },
        });
        expect(session).not.toBeNull();
        S.sessionId = String(session.id);
        expect(session.current_step).toBe('COLLECTING_QUANTITY'); // single identified product
        expect(String(session.product_info.id)).toBe(S.productId);
        expect(session.product_info.variant_id).toBeUndefined();

        const stepDataBefore = JSON.stringify(session.step_data);

        // The tap: ordinary inbound carrying the delivered quick-reply payload.
        const mSlot = S.qrs.find((q) => q.title === 'Size M');
        const before = await aiMessageIds(THREADS.a);
        await runInbound(THREADS.a, 'Size M', { quick_reply: { payload: mSlot.payload } });
        const tapReply = await newAiMessage(THREADS.a, before);

        session = await OrderSession.findByPk(session.id);
        // PERSISTED BIND: variant on the configured product (product_info target —
        // cart has no line yet; the typed quantity step then carries it in).
        expect(String(session.product_info.variant_id)).toBe(String(S.sizeM.id));
        expect(session.product_info.variant_label).toBe('M');
        expect(session.product_info.price).toBe(2500); // live variant price, not 2450
        // bindVariant mirrors the same object into step_data.product_info (the
        // session's own two-mirror shape, order-session-standalone.service.js
        // :3310-3318); everything else in step_data is untouched and NO cart
        // line was created by a selection tap.
        expect(String(session.step_data.product_info.variant_id)).toBe(String(S.sizeM.id));
        expect(session.step_data.cart ?? []).toHaveLength(0);
        expect(session.step_data.language).toBe(JSON.parse(stepDataBefore).language);
        expect(session.step_data.entities ?? {}).toEqual(JSON.parse(stepDataBefore).entities ?? {});
        expect(session.current_step).toBe('COLLECTING_QUANTITY');       // tap never advanced the machine

        const consumed = await InteractionModel.findByPk(S.discoveryRowId);
        expect(consumed.status).toBe('CONSUMED');
        // Slot index comes from the TAPPED payload itself (presentation orders
        // variants by option_name+option_value, so "Size M" is select:2 here —
        // deriving keeps the pin honest about what the customer actually clicked).
        expect(consumed.resolution.option_id).toBe(mSlot.payload.split(':').slice(2).join(':'));
        expect(consumed.resolution.outcome.variant_bound).toBe(true);
        expect(String(consumed.resolution.outcome.selection.variant_id)).toBe(String(S.sizeM.id));

        expect(tapReply.content).toMatch(/set on your cart ✅/);
        expect(tapReply.content).toMatch(/“M”|“Size M”/);
        expect(tapReply.metadata?.order_flow).toMatchObject({ variant_bound: true });

        // Authorization truth: this passed the real Action Gate, not a bypass.
        const allowed = await gateAudits(IDS.shopA, 'authorized', 'EDIT_PREORDER_CART');
        expect(allowed.length).toBeGreaterThanOrEqual(1);

        // Continuity read (documented seam): the next deterministic path sees the variant.
        const sel = await interactions.getResolvedSelection({
            shopId: IDS.shopA, conversationId: THREADS.a.conversation.id,
        });
        expect(sel).toMatchObject({ product_id: S.productId, variant_id: String(S.sizeM.id) });
    }, 90000);

    // ── HOP 4: typed checkout collection to a variant-honest ORDER_SUMMARY ───
    test('J4 real processStep path carries the bound variant into the cart line and the ORDER_SUMMARY', async () => {
        let session = await OrderSession.findByPk(S.sessionId);

        await runInbound(THREADS.a, '1'); // quantity
        session = await OrderSession.findByPk(S.sessionId);
        expect(session.current_step).toBe('ADD_MORE');
        const line = session.step_data.cart.at(-1);
        // variant_id + label + LIVE variant price persisted on the cart JSON
        expect(line).toMatchObject({
            product_id: S.productId, variant_id: String(S.sizeM.id), variant_label: 'M', price: 2500, quantity: 1,
        });
        S.deliveryCharge = Number(session.step_data.delivery_charge || 0); // finalized below; refreshed after zone

        // Dynamic collection loop — the real machine AUTO-DETECTS the zone from
        // a Dhaka address and pre-resolves payment when only COD is configured,
        // so the exact remaining step order is the machine's choice (driven the
        // same way message-worker.action-gate.integration.test.js drives it).
        const answerByStep = {
            ADD_MORE: 'done',
            COLLECTING_NAME: 'Rina Akter',
            COLLECTING_PHONE: '01712345678',
            COLLECTING_ADDRESS: 'Mirpur 10, Dhaka',
            COLLECTING_ZONE: '1',
            COLLECTING_PAYMENT: 'cod',
            COLLECTING_NOTES: 'no',
        };
        for (let guard = 0; guard < 10; guard += 1) {
            session = await OrderSession.findByPk(S.sessionId);
            if (session.current_step === 'ORDER_SUMMARY') break;
            const answer = answerByStep[session.current_step];
            if (!answer) throw new Error(`unexpected order step: ${session.current_step}`);
            await runInbound(THREADS.a, answer);
        }

        session = await OrderSession.findByPk(S.sessionId);
        expect(session.current_step).toBe('ORDER_SUMMARY');
        S.deliveryCharge = Number(session.step_data.delivery_charge || 0);
        // The summary-hash content binding is stamped at CONFIRM time, not at
        // summary presentation (order-session-standalone.service.js:1145-1148):
        // nothing may be confirmed before the customer says yes.
        expect(session.step_data.confirmed_summary_hash ?? null).toBeNull();

        // The summary the customer confirms shows the variant + its live price.
        const summaryMsg = await sql(
            `SELECT content FROM messages WHERE conversation_id = :conv AND sender = 'ai' ORDER BY created_at DESC LIMIT 3`,
            { conv: THREADS.a.conversation.id },
        );
        const summaryText = summaryMsg.map((r) => r.content).join('\n');
        expect(summaryText).toMatch(/Mou Chash Tunjur · M x1 — ৳2500/);
        expect(summaryText).toMatch(/Total: ৳/);
    }, 120000);

    // ── HOP 5: confirm through the real Action Gate → persisted order ─────────
    test('J5 typed confirm passes the HMAC Action Gate and persists variant id/label + live totals + COD unpaid', async () => {
        expect(await orderCount(IDS.shopA)).toBe(0);
        await runInbound(THREADS.a, 'YES');

        const orders = await models.Order.findAll({ where: { shop_id: IDS.shopA } });
        expect(orders).toHaveLength(1);
        S.order = orders[0];
        const order = orders[0].toJSON();
        expect(order.order_status).toBe('confirmed');
        expect(order.payment_method).toBe('cod');
        expect(order.payment_status).toBe('unpaid'); // COD is NEVER paid (GATEWAY_PAYMENT_STATUS)
        expect(Number(order.subtotal)).toBe(2500);  // variant price, not product 2450
        expect(Number(order.total)).toBe(2500 + S.deliveryCharge);
        const item = (typeof order.items === 'string' ? JSON.parse(order.items) : order.items)[0];
        expect(String(item.variant_id)).toBe(String(S.sizeM.id));
        expect(item.variant_name).toBe('Size: M');
        expect(Number(item.price)).toBe(2500);

        // Relational order_items row carries the variant too.
        const oiRows = await sql(
            `SELECT variant_id, product_id, quantity, price FROM order_items WHERE order_id = :oid`,
            { oid: order.id },
        );
        expect(String(oiRows[0].variant_id)).toBe(String(S.sizeM.id));

        // Atomic per-variant stock decrement: Size M 4 → 3.
        const mRow = await ProductVariant.findByPk(S.sizeM.id);
        expect(Number(mRow.quantity)).toBe(3);

        // Gate evidence: exactly one authorized CREATE_ORDER audit, idempotency
        // key matching the created order (same pin as the action-gate suite).
        const createAudits = await gateAudits(IDS.shopA, 'authorized', 'CREATE_ORDER');
        expect(createAudits).toHaveLength(1);
        expect(createAudits[0].idempotency_key).toBe(order.idempotency_key);

        const session = await OrderSession.findByPk(S.sessionId);
        expect(String(session.created_order_id)).toBe(String(order.id));
        // Content binding now stamped at confirm (the same hash the gate token
        // and idempotency key derive from).
        expect(session.step_data.confirmed_summary_hash).toMatch(/^[0-9a-f]{16,64}$/);
    }, 90000);

    // ── HOP 6: receipt composed from the COMMITTED ROW ───────────────────────
    test('J6 receipt shows variant label + ৳ total + due-on-delivery, never "paid", and equals the row-composed text', async () => {
        const lastMsgs = await sql(
            `SELECT content FROM messages WHERE conversation_id = :conv AND sender = 'ai' ORDER BY created_at DESC LIMIT 1`,
            { conv: THREADS.a.conversation.id },
        );
        const receipt = lastMsgs[0].content;
        expect(receipt).toMatch(/Order placed successfully/);
        expect(receipt).toMatch(/\(Size: M\)/);
        expect(receipt).toMatch(/৳2500/);
        expect(receipt).toMatch(/Due on delivery/);
        expect(receipt).not.toMatch(/\bpaid\b/i);

        // Same function, same row → same bytes (the worker composed via
        // loadCommittedOrderRow + buildPostMutationResponse, message-worker.js:3105-3123;
        // both are exported on the module's _private seam).
        const { _private: workerPrivate } = require('../../../jobs/message-worker');
        const row = await workerPrivate.loadCommittedOrderRow(
            { meta: { order: { id: S.order.id, order_number: S.order.order_number } } }, IDS.shopA,
        );
        expect(row).not.toBeNull();
        expect(workerPrivate.buildPostMutationResponse({ meta: { order: S.order.toJSON() } }, 'en', row)).toBe(receipt);
    }, 30000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe('Commerce journey (Batch 3) — negative spine: selection without mutation authority', () => {
    const S2 = {};

    test('J7 channel with allow_order_creation=false: variant tap records intent (never a bind), typed quantity stops honestly, zero orders', async () => {
        // Merchant authors product + variants for shop B (same real API).
        const created = await request(app)
            .post('/api/product')
            .set(THREADS.authB)
            .send({ name: 'Nokshi Kantha Coat', price: 1990, track_quantity: true, quantity: 0, is_active: true })
            .expect(201);
        S2.productId = String(created.body.data.id);
        const sync = await request(app)
            .put(`/api/product/${S2.productId}/variants`)
            .set(THREADS.authB)
            .send({ variants: [
                { option_name: 'Size', option_value: 'M', quantity: 5, price: 2000 },
                { option_name: 'Size', option_value: 'L', quantity: 5, price: 2100 },
            ] })
            .expect(200);
        S2.variantIds = sync.body.data.variants.map((v) => String(v.id)).sort();
        S2.sizeM = sync.body.data.variants.find((v) => v.option_value === 'M');

        // Discovery: glue authors the variant slots even with mutations off —
        // presentation never needed a mutation authority (08B §1.2).
        await runInbound(THREADS.b, 'tell me about Nokshi Kantha Coat');
        const proposal = await liveProductSelection(THREADS.b);
        expect(proposal).not.toBeNull();
        expect(proposal.status).toBe('SENT');
        S2.proposalId = String(proposal.id);
        const qrs = lastSentQuickReplies();
        S2.tapM = qrs.find((q) => q.title === 'Size M');
        expect(S2.tapM).toBeTruthy();

        // Session starts (session creation itself is ungated — 08B §1.5).
        await runInbound(THREADS.b, 'I want to order Nokshi Kantha Coat');
        let session = await OrderSession.findOne({
            where: { shop_id: IDS.shopB, customer_channel_id: THREADS.b.psid, status: 'ACTIVE' },
        });
        expect(session).not.toBeNull();
        S2.sessionId = String(session.id);
        expect(session.current_step).toBe('COLLECTING_QUANTITY');
        const bytesBefore = JSON.stringify(session.step_data);
        const piBefore = JSON.stringify(session.product_info);

        // TAP the variant chip — the clamp is computed by the WORKER from the
        // real channel row (allow_order_creation=false ⇒ mutationsAllowed=false).
        const beforeTap = await aiMessageIds(THREADS.b);
        await runInbound(THREADS.b, 'Size M', { quick_reply: { payload: S2.tapM.payload } });
        const tapReply = await newAiMessage(THREADS.b, beforeTap);

        const consumed = await InteractionModel.findByPk(S2.proposalId);
        expect(consumed.status).toBe('CONSUMED'); // honest consumption, not a silent drop
        expect(consumed.resolution.outcome.selection_recorded).toBe(true);
        expect(String(consumed.resolution.outcome.selection.variant_id)).toBe(String(S2.sizeM.id));
        expect(consumed.resolution.outcome.variant_bound).toBeUndefined();

        session = await OrderSession.findByPk(S2.sessionId);
        expect(JSON.stringify(session.step_data)).toBe(bytesBefore);   // byte-identical
        expect(JSON.stringify(session.product_info)).toBe(piBefore);   // NOTHING bound
        expect(session.product_info.variant_id).toBeUndefined();
        expect(session.current_step).toBe('COLLECTING_QUANTITY');

        // Honest copy: intent recorded, no cart claim anywhere.
        expect(tapReply.content).toMatch(/You picked “Nokshi Kantha Coat” ✅/);
        expect(tapReply.content).toMatch(/with the variant you selected/);
        expect(tapReply.content).not.toMatch(/cart|কার্ট/i);

        // Gate denial is real and named (merchant clamp precedes nothing else:
        // the runtime kill-switch is ON in the test env, so this reason proves
        // it was MERCHANT MODE that refused).
        const denied = await gateAudits(IDS.shopB, 'denied', 'EDIT_PREORDER_CART');
        expect(denied.length).toBeGreaterThanOrEqual(1);
        expect(denied.some((r) => r.metadata?.reasonCode === 'merchant_mode_allows_mutation')).toBe(true);

        // Typed quantity: the first gated WRITE hard-stops honestly (08B §2.1),
        // session survives, NO cart line, NO order.
        const beforeQty = await aiMessageIds(THREADS.b);
        await runInbound(THREADS.b, '1');
        const qtyReply = await newAiMessage(THREADS.b, beforeQty);
        // The bare digit "1" is a mixed-language utterance → the reply language
        // rule answers in Bangla (order-session picks bn for bn/mixed); either
        // exact honest denial string is acceptable, silence/claim is not.
        // Verbatim from order-flow.service.js:269 (byte-exact honest denial).
        // Byte-exact honest denial lines as written in order-flow.service.js
        // (the file carries two spellings of যায়নি; either is an honest refusal,
        //  the English twin matches the en reply-language branch).
        const BN_DENIALS = ['অর্ডারটি নিরাপদে আপডেট করা যায়নি। আমাদের টিম বিষয়টি দেখে দেবে।'];
        expect(BN_DENIALS.includes(qtyReply.content) || qtyReply.content.includes('I could not safely update the order yet')).toBe(true);
        expect(qtyReply.metadata?.order_flow?.order_session).toBe('mutation_denied');
        session = await OrderSession.findByPk(S2.sessionId);
        expect(session.status).toBe('ACTIVE');
        expect(JSON.stringify(session.step_data)).toBe(bytesBefore); // still byte-identical
        expect(await orderCount(IDS.shopB)).toBe(0);                 // zero order rows
    }, 150000);

    test('J7b bn posture: a variant-slot proposal authored in Bangla answers the no-session tap with honest intent copy', async () => {
        // Documented service entry the glue itself calls (createProposal +
        // markSent) — the same functions, driven at the kernel seam so the row
        // language is deterministically bn without depending on English-script
        // catalog names for language detection.
        const variants = await ProductVariant.findAll({ where: { product_id: S2.productId } });
        const m = variants.find((v) => v.option_value === 'M');
        const proposal = await interactions.createProposal({
            shopId: IDS.shopB,
            customerId: THREADS.b.customer.id,
            customerChannelId: THREADS.b.psid,
            metaChannelId: IDS.channelB,
            conversationId: THREADS.b.conversation.id,
            kind: 'PRODUCT_SELECTION',
            language: 'bn',
            options: [{ product_id: S2.productId, variant_id: m.id, title: 'সাইজ এম' }],
        });
        // (the consumed select family of the previous turn is a sibling — this
        // new row supersedes only live rows, and there are none left live)
        expect(proposal).not.toBeNull();
        await interactions.markSent(proposal.interactionId);

        const res = await interactions.resolveInteraction({
            payload: proposal.options[0].payload,
            shopId: IDS.shopB,
            customerChannelId: THREADS.b.psid,
            metaChannelId: IDS.channelB,
            conversationId: THREADS.b.conversation.id,
            mutationsAllowed: false,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.variant_bound).toBeUndefined();
        // Honest bn copy — intent only, zero cart claims.
        expect(res.response).toContain('বেছেছেন ✅');
        expect(res.response).toContain('আপনার বেছে নেওয়া ভ্যারিয়েন্টটি দেখা হচ্ছে');
        expect(res.response).not.toMatch(/কার্টে যুক্ত|কার্ট/);
        expect(await orderCount(IDS.shopB)).toBe(0);
    }, 60000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe('Commerce journey (Batch 3) — mid-journey variant deactivation + tenant walls', () => {
    const S3 = {};

    test('J8 merchant deactivates a variant via the B1 API: the live offer tap fails closed honestly and new offers refuse it', async () => {
        const created = await request(app)
            .post('/api/product')
            .set(THREADS.authA)
            .send({ name: 'Shonali Chador', price: 1500, track_quantity: true, quantity: 0, is_active: true })
            .expect(201);
        S3.productId = String(created.body.id || created.body.data.id);

        const sync = await request(app)
            .put(`/api/product/${S3.productId}/variants`)
            .set(THREADS.authA)
            .send({ variants: [
                { option_name: 'Color', option_value: 'Blue', quantity: 3, price: 1550 },
                { option_name: 'Color', option_value: 'Red', quantity: 3, price: 1600 },
            ] })
            .expect(200);
        S3.blue = sync.body.data.variants.find((v) => v.option_value === 'Blue');

        // Live offer authored by the real glue (fresh conversation thread).
        await runInbound(THREADS.a2, 'tell me about Shonali Chador');
        const proposal = await liveProductSelection(THREADS.a2);
        expect(proposal).not.toBeNull();
        S3.proposalId = String(proposal.id);
        const qrs = lastSentQuickReplies();
        const tapBlue = qrs.find((q) => /Blue/.test(q.title));
        expect(tapBlue).toBeTruthy();
        const offerVersionBefore = proposal.bound_context_version;

        // Merchant deactivates the exact sellable combination (B1 DELETE = deactivate).
        const del = await request(app)
            .delete(`/api/product/${S3.productId}/variants/${S3.blue.id}`)
            .set(THREADS.authA)
            .expect(200);
        expect(del.body.data.variant.is_active).toBe(false);
        const reRow = await ProductVariant.findByPk(S3.blue.id);
        expect(reRow.is_active).toBe(false); // preserved row (historical refs), NOT hard-deleted

        // (a) a NEW offer folding that variant is refused at create time:
        const refused = await interactions.createProposal({
            shopId: IDS.shopA,
            customerId: THREADS.a2.customer.id,
            customerChannelId: THREADS.a2.psid,
            metaChannelId: IDS.channelA,
            conversationId: THREADS.a2.conversation.id,
            kind: 'PRODUCT_SELECTION',
            language: 'en',
            options: [{ product_id: S3.productId, variant_id: String(S3.blue.id), title: 'Color Blue' }],
        });
        expect(refused).toBeNull();
        // …and the refusal superseded NOTHING (the live offer is untouched):
        expect((await InteractionModel.findByPk(S3.proposalId)).status).toBe('SENT');

        // (b) the STILL-SENT offer: tapping the deactivated slot revalidates live
        // and refuses honestly — never a bind, never a stale offer answer.
        const before = await aiMessageIds(THREADS.a2);
        await runInbound(THREADS.a2, 'Color Blue', { quick_reply: { payload: tapBlue.payload } });
        const reply = await newAiMessage(THREADS.a2, before);
        expect(reply.content).toMatch(/no longer available/i);
        const consumed = await InteractionModel.findByPk(S3.proposalId);
        expect(consumed.status).toBe('CONSUMED');
        expect(consumed.resolution.outcome.selection_variant_unavailable).toBe(true);
        expect(consumed.resolution.outcome.variant_bound).toBeUndefined();

        // No session/cart was touched, and the offer digest genuinely folded the
        // variant set (an offer over different combinations digests differently):
        expect(consumed.bound_context_version).toBe(offerVersionBefore);
        expect(await OrderSession.count({ where: { shop_id: IDS.shopA, customer_channel_id: THREADS.a2.psid } })).toBe(0);
        expect(await orderCount(IDS.shopA)).toBe(1); // still only J5's order
    }, 150000);

    test('J9 a second customer resolving the first customer’s variant payload is rejected by row scope (state inert)', async () => {
        const created = await request(app)
            .post('/api/product')
            .set(THREADS.authA)
            .send({ name: 'Padma Gamcha Set', price: 550, track_quantity: true, quantity: 4, is_active: true })
            .expect(201);
        const gamchaId = String(created.body.data.id);

        const before = await aiMessageIds(THREADS.a3);
        await runInbound(THREADS.a3, 'tell me about Padma Gamcha Set');
        const proposal = await liveProductSelection(THREADS.a3);
        // Single focused product WITHOUT relational in-stock variants → the
        // variant glue offers nothing (no variant rows here). The honest
        // product-level proposal below is authored via the documented kernel
        // entry the glue uses, carrying the product binding.
        if (!proposal) {
            void before;
            const p = await interactions.createProposal({
                shopId: IDS.shopA,
                customerId: THREADS.a3.customer.id,
                customerChannelId: THREADS.a3.psid,
                metaChannelId: IDS.channelA,
                conversationId: THREADS.a3.conversation.id,
                kind: 'PRODUCT_SELECTION',
                language: 'en',
                options: [{ product_id: gamchaId, title: 'Padma Gamcha Set' }],
            });
            expect(p).not.toBeNull();
            await interactions.markSent(p.interactionId);
            S3.isolationRowId = String(p.interactionId);
            S3.isolationPayload = p.options[0].payload;
        } else {
            S3.isolationRowId = String(proposal.id);
            S3.isolationPayload = `p1:${S3.isolationRowId}:select:1`;
        }

        // Forgery at the kernel entry — exactly what a verified webhook context
        // can never produce (the PSID comes from the signed inbound):
        const steal = await interactions.resolveInteraction({
            payload: S3.isolationPayload,
            shopId: IDS.shopA,
            customerChannelId: '9999999999999999', // different customer PSID
            metaChannelId: IDS.channelA,
            conversationId: THREADS.a3.conversation.id,
            mutationsAllowed: true,
        });
        expect(steal).toMatchObject({ resolved: false, code: 'INTERACTION_SCOPE_CUSTOMER' });
        const row = await InteractionModel.findByPk(S3.isolationRowId);
        expect(row.status).toBe('SENT');       // rejected with zero side effect
        expect(row.resolution ?? null).toBeNull();
        expect(await orderCount(IDS.shopA)).toBe(1);
    }, 90000);
});

// ═════════════════════════════════════════════════════════════════════════════
// Contextual-commerce amendment §14: ONE coherent production-shaped conversation
// mixing Banglish, Bangla and English through the REAL worker → bridge → step
// machine → interaction kernel → Action Gate, under the live cart-only posture.
describe('Commerce journey (contextual-commerce) — J10 one coherent multilingual conversation, cart-only posture', () => {
    const J = {};

    test('J10 Banglish start captures variant+quantity, Bangla interruption preserves cart, add-another tap retains the cart, checkout tap advances, English checkout reaches a variant-honest summary, confirm stays honestly blocked with ZERO orders, cancel tears down the uncommitted session (§10 remap, interaction/1.1.0)', async () => {
        // Fixture: a product with a concrete numeric Size option (the "32" case).
        const product = await models.Product.create({
            shop_id: IDS.shopA, name: 'Denim Jeans', price: 1290,
            quantity: 30, track_quantity: true, in_stock: true, is_active: true,
        });
        const variant = await ProductVariant.create({
            product_id: product.id, shop_id: IDS.shopA, name: 'Size 32',
            option_name: 'Size', option_value: '32', price: null, quantity: 6, is_active: true,
        });
        J.thread = await makeThread({
            shopId: IDS.shopA, metaChannelId: IDS.channelA,
            name: 'Journey Customer J10', psid: '7000000000000105',
        });
        const sessionFor = () => OrderSession.findOne({
            where: { shop_id: IDS.shopA, customer_channel_id: J.thread.psid, status: 'ACTIVE' },
        });

        // ── Turn 1 (English): typed order start identifies the single product
        // (J3's proven search shape — a combined free-text start can legitimately
        // land on the picker when search returns 2+ candidates; F-C start-capture
        // is covered by the initial-capture unit suite with a controlled search).
        await runInbound(J.thread, 'I want to order Denim Jeans');
        let session = await sessionFor();
        expect(session).not.toBeNull();
        expect(session.current_step).toBe('COLLECTING_QUANTITY');

        // ── Turn 2 (Banglish): combined variant + quantity as the configure
        // answer — "32" is Size 32, "2 ta" is the quantity, ONE turn, no re-ask.
        await runInbound(J.thread, '32 size, 2 ta nibo');
        session = await sessionFor();
        expect(session.current_step).toBe('ADD_MORE'); // supplied fields captured, never re-asked
        expect(session.step_data.cart[0]).toMatchObject({
            product_id: String(product.id), variant_id: String(variant.id), quantity: 2, price: 1290,
        });
        // §9 + interaction/1.1.0: the incomplete checkout offers exactly
        // Checkout/Add-another/Change/Cancel — never Confirm or Review.
        const addMoreQrs = lastSentQuickReplies();
        const titles = addMoreQrs.map((q) => q.title);
        expect(titles).toEqual(['চেকআউট করুন', 'আরও পণ্য যোগ করুন', 'পরিবর্তন', 'বাতিল করুন']);
        expect(titles).not.toContain('নিশ্চিত করুন');
        expect(titles).not.toContain('অর্ডার নিশ্চিত করুন');
        expect(titles).not.toContain('Confirm order');
        expect((await gateAudits(IDS.shopA, 'authorized', 'EDIT_PREORDER_CART')).length).toBeGreaterThanOrEqual(1);

        // ── Turn 3 (Bangla): a price/delivery QUESTION mid-checkout defers,
        // answers, and preserves the cart (no field written, no step change).
        const cartBefore = JSON.stringify(session.step_data.cart);
        await runInbound(J.thread, 'ডেলিভারি চার্জ কত?');
        session = await sessionFor();
        expect(session.current_step).toBe('ADD_MORE');
        expect(JSON.stringify(session.step_data.cart)).toBe(cartBefore);
        expect(session.step_data.awaiting_resume).toBe('ADD_MORE');

        // ── Turn 3b (mission §5): the RESUME chip tap restores the preserved
        // ADD_MORE step honestly and RE-PRESENTS the current decision chips.
        const resumeQrs = lastSentQuickReplies();
        const resumeChip = resumeQrs.find((q) => q.title === 'অর্ডার চালান' || q.title === 'Continue order');
        expect(resumeChip).toBeTruthy();
        await runInbound(J.thread, 'অর্ডার চালান', { quick_reply: { payload: resumeChip.payload } });
        session = await sessionFor();
        expect(session.current_step).toBe('ADD_MORE');
        expect(session.step_data.awaiting_resume ?? null).toBeNull();
        const rePresented = lastSentQuickReplies();
        expect(rePresented.map((q) => q.title))
            .toEqual(['চেকআউট করুন', 'আরও পণ্য যোগ করুন', 'পরিবর্তন', 'বাতিল করুন']);

        // ── Turn 4: the Add-another TAP enters product selection, cart retained.
        // (Use the FRESH row — the resume turn superseded Turn 2's chips.)
        const addMorePayload = rePresented.find((q) => q.title === 'আরও পণ্য যোগ করুন').payload;
        await runInbound(J.thread, 'আরও পণ্য যোগ করুন', { quick_reply: { payload: addMorePayload } });
        session = await sessionFor();
        expect(session.current_step).toBe('ADDING_PRODUCT');
        expect(session.step_data.cart).toHaveLength(1);
        expect(session.step_data.cart[0].quantity).toBe(2);

        // ── Turn 5: second line added by name; original line untouched.
        await runInbound(J.thread, 'Denim Jeans');
        session = await sessionFor();
        expect(session.current_step).toBe('COLLECTING_QUANTITY');
        await runInbound(J.thread, '1');
        session = await sessionFor();
        expect(session.current_step).toBe('ADD_MORE');
        expect(session.step_data.cart).toHaveLength(2);
        expect(session.step_data.cart.map((l) => l.quantity)).toEqual([2, 1]);

        // ── Turn 6: the Checkout TAP = the typed "শেষ"/"done" operation.
        const addMoreQrs2 = lastSentQuickReplies();
        expect(addMoreQrs2.map((q) => q.title)).toEqual(['চেকআউট করুন', 'আরও পণ্য যোগ করুন', 'পরিবর্তন', 'বাতিল করুন']);
        await runInbound(J.thread, 'চেকআউট করুন', {
            quick_reply: { payload: addMoreQrs2.find((q) => q.title === 'চেকআউট করুন').payload },
        });
        session = await sessionFor();
        expect(session.current_step).toBe('COLLECTING_NAME');
        expect(session.step_data.cart).toHaveLength(2);

        // ── Turns 5-8 (English name/phone, Dhaka address): the machine's own
        // dynamic collection loop to the verified summary.
        const answerByStep = {
            COLLECTING_NAME: 'Test Customer',
            COLLECTING_PHONE: '01711111111',
            COLLECTING_ADDRESS: 'House 12, Road 5, Mirpur 10, Dhaka',
            COLLECTING_ZONE: '1',
            COLLECTING_PAYMENT: 'cod',
            COLLECTING_NOTES: 'no',
        };
        for (let guard = 0; guard < 10; guard += 1) {
            session = await sessionFor();
            if (session.current_step === 'ORDER_SUMMARY') break;
            const answer = answerByStep[session.current_step];
            if (!answer) throw new Error(`unexpected order step: ${session.current_step}`);
            await runInbound(J.thread, answer);
        }
        session = await sessionFor();
        expect(session.current_step).toBe('ORDER_SUMMARY');
        // Amendment 3: product, variant, quantity, price preserved end-to-end.
        const summaryRows = await sql(
            `SELECT content FROM messages WHERE conversation_id = :conv AND sender = 'ai' ORDER BY created_at DESC LIMIT 3`,
            { conv: J.thread.conversation.id },
        );
        const summaryText = summaryRows.map((r) => r.content).join('\n');
        expect(summaryText).toMatch(/Denim Jeans · 32 x2 — ৳2580/);
        // §5-revised: the summary ships Confirm/Edit/Cancel chips on the same
        // turn — the copy must name the taps (confirmEligible no longer gates
        // the option line).
        expect(summaryText).toMatch(/pick an option below|নিচের অপশন/u);

        // Mission §5 integration: a quantity SELF-CORRECTION at the summary
        // ("না, ২টা না, একটা" = one, not two) edits the right line, re-renders,
        // and creates zero orders by itself.
        const beforeEdit = await aiMessageIds(J.thread);
        await runInbound(J.thread, 'না, ২টা না, একটা');
        const editReply = await newAiMessage(J.thread, beforeEdit);
        expect(editReply.content).toMatch(/pick an option below|নিচের অপশন/u);
        session = await sessionFor();
        expect(session.current_step).toBe('ORDER_SUMMARY');
        expect(session.step_data.cart.map((l) => l.quantity)).toEqual([1, 1]);
        expect(await models.Order.count({ where: { shop_id: IDS.shopA, customer_id: J.thread.customer.id } })).toBe(0);

        const summaryQrs = lastSentQuickReplies();
        // The summary turn's language follows the LAST customer message (the
        // collection loop answers in English) — accept either registry title.
        const confirmSlot = summaryQrs.find((q) => q.title === 'নিশ্চিত করুন'
            || q.title === 'অর্ডার নিশ্চিত করুন' || q.title === 'Confirm order');
        expect(confirmSlot).toBeTruthy();
        const confirmPayload = confirmSlot.payload;

        // ── Turn 9: Confirm under the LIVE cart-only posture (mutations flag off):
        // honest merchant-review wording, ZERO orders attributable to this session.
        const authorizedCreatesBefore = (await gateAudits(IDS.shopA, 'authorized', 'CREATE_ORDER')).length;
        // The EXACT live stage-ii posture: cart-edits explicitly true, order
        // mutations explicitly false (an unset cart flag would fall back to the
        // mutations flag and deny cancel — the migration-of-meaning contract).
        process.env.AI_ORDER_MUTATIONS_ENABLED = 'false';
        process.env.AI_PREORDER_CART_EDITS_ENABLED = 'true';
        try {
            const beforeConfirm = await aiMessageIds(J.thread);
            await runInbound(J.thread, 'নিশ্চিত করুন', { quick_reply: { payload: confirmPayload } });
            const confirmReply = await newAiMessage(J.thread, beforeConfirm);
            expect(confirmReply.content).toMatch(/টিম সদস্য|team member/i);
            expect(confirmReply.content).not.toMatch(/অর্ডারটি নিশ্চিত করা হয়েছে|order has been confirmed/i);
            session = await sessionFor();
            expect(session.current_step).toBe('ORDER_SUMMARY');
            expect(session.created_order_id ?? null).toBeNull();
            expect((await gateAudits(IDS.shopA, 'authorized', 'CREATE_ORDER')).length).toBe(authorizedCreatesBefore);
            expect((await gateAudits(IDS.shopA, 'denied', 'CREATE_ORDER')).length).toBeGreaterThanOrEqual(1);

            // ── Turn 10 (Banglish cancel): §10 remap (founder 2026-12-03) —
            // CANCEL_ORDER_SESSION rides the cart-edits flag, so abandoning an
            // UNCOMMITTED checkout is authorized under cart-only posture. The
            // session is torn down through the real gate; zero orders remain.
            const beforeCancel = await aiMessageIds(J.thread);
            await runInbound(J.thread, 'cancel koren');
            const cancelReply = await newAiMessage(J.thread, beforeCancel);
            expect(cancelReply.content).toMatch(/বাতিল করা হলো|cancelled/i);
            session = await sessionFor();
            expect(session).toBeNull(); // no ACTIVE session survives the cancel
            const cancelledRow = await OrderSession.findOne({
                where: { shop_id: IDS.shopA, customer_channel_id: J.thread.psid, status: 'CANCELLED' },
            });
            expect(cancelledRow).not.toBeNull();
            expect(cancelledRow.created_order_id ?? null).toBeNull();
            expect((await gateAudits(IDS.shopA, 'authorized', 'CANCEL_ORDER_SESSION')).length).toBeGreaterThanOrEqual(1);
        } finally {
            delete process.env.AI_ORDER_MUTATIONS_ENABLED;
            delete process.env.AI_PREORDER_CART_EDITS_ENABLED;
        }
        // Amendment 5 (scoped, not global): zero orders for THIS customer.
        expect(await models.Order.count({ where: { shop_id: IDS.shopA, customer_id: J.thread.customer.id } })).toBe(0);
    }, 180000);
});
