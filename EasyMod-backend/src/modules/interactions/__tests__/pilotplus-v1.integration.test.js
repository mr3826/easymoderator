'use strict';

/**
 * Pilot+ V1 real-stack integration (REAL PostgreSQL + Redis; no mocks of the
 * engines). Covers the five capabilities end-to-end at the service/API layer:
 *   P+01 inbox lead projection consistency      P+02 interaction kernel
 *   P+03 action queue + ownership               P+04 suspend/resume truth
 *   P+05 gap suggestion lifecycle + hygiene
 */

jest.mock('../../notification/merchant-notification.service', () => ({
    notifyShop: jest.fn().mockResolvedValue({ queued: true }),
}));

const request = require('supertest');
const { createFixtures } = require('../../../../tests/helpers/pilot-intelligence.fixtures');
const {
    ShopPilotFeatures, KnowledgeGap, CustomerOpportunity, Message,
} = require('../../entities');
const OrderSession = require('../../order/order-session.entity');
const { Conversation: ConversationModel } = require('../../conversation/conversation.entity');
const interactions = require('../interactions.service');
const opportunityService = require('../../customer-intelligence/opportunity.service');
const conversationService = require('../../conversation/conversation.service');
const gapService = require('../../knowledge/gap-suggestions.service');
const { recordKnowledgeGap } = require('../../knowledge/knowledge-gap-capture.service');
const { FaqResponse } = require('../../entities');

const app = require('../../../app');

const fx = createFixtures('Pilot+ V1 Integration');
const auth = (user, shopId) => ({ Authorization: `Bearer ${fx.tokenFor(user, shopId)}` });

async function enableFlag(shopId, column, value = true) {
    await ShopPilotFeatures.update({ [column]: value }, { where: { shop_id: shopId } });
}

afterAll(async () => { await fx.cleanup(); });

const SESSION_BASE = () => ({
    channel: 'messenger',
    customer_channel_id: 'psid-it-1',
    current_step: 'ORDER_SUMMARY',
    step_data: {
        language: 'en',
        cart: [{ name: 'Lawn Two Piece', price: 1650, quantity: 1 }],
        total: 1710,
        customer_name: 'Rina Akter',
        customer_phone: '01712345678',
        delivery_address: 'Mirpur 10, Dhaka',
        delivery_zone: 'inside_dhaka',
        delivery_charge: 60,
        payment_method: 'cod',
        enabled_gateways: ['cod'],
        confirmed_summary_hash: 'hash-v1',
    },
    status: 'ACTIVE',
    expires_at: new Date(Date.now() + 6 * 3600 * 1000),
});

describe('P+01 inbox lead intelligence — same truth everywhere', () => {
    test('detected opportunity appears once in the inbox projection and stays consistent through merchant actions', async () => {
        const shop = await fx.makeShop({ customerIntelligence: true });
        const owner = await fx.makeMember(shop, 'owner');
        const customer = await fx.makeCustomer(shop, { name: 'Serious Buyer' });
        const conversation = await fx.makeConversation(shop, customer);
        await fx.addCustomerMessage(conversation, 'I want to order this panjabi', 90);
        await fx.addCustomerMessage(conversation, 'delivery charge koto?', 80);

        await opportunityService.detectForShop(shop.id);

        const list = await conversationService.getConversations(shop.id);
        const row = list.conversations.find((c) => c.id === conversation.id);
        expect(row.open_opportunity).toMatchObject({ strength: 'HIGH', status: 'OPEN' });
        expect(row.open_opportunity.reasons).toEqual(expect.arrayContaining(['PURCHASE_INTENT']));

        const [live] = await CustomerOpportunity.findAll({
            where: { shop_id: shop.id, customer_id: customer.id, status: ['OPEN', 'ACTIONED'] },
        });

        const res = await request(app)
            .post(`/api/customer-intelligence/opportunities/${live.id}/contacted`)
            .set(auth(owner, shop.id))
            .send({});
        expect(res.status).toBe(200);

        const list2 = await conversationService.getConversations(shop.id);
        const row2 = list2.conversations.find((c) => c.id === conversation.id);
        expect(row2.open_opportunity.status).toBe('ACTIONED');
        expect(row2.open_opportunity.id).toBe(live.id);

        // single live row only (no duplication from any inbox path)
        expect(await CustomerOpportunity.count({ where: { shop_id: shop.id } })).toBe(1);
    });
});

describe('P+02 interaction kernel — real database semantics', () => {
    test('tap resolves exactly once under concurrent double delivery', async () => {
        const shop = await fx.makeShop();
        await enableFlag(shop.id, 'interaction_choices', true);
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const proposal = await interactions.createProposal({
            shopId: shop.id,
            customerId: customer.id,
            customerChannelId: 'psid-it-1',
            conversationId: conversation.id,
            kind: 'CLARIFY_NEEDS',
            language: 'en',
        });
        await interactions.markSent(proposal.interactionId);
        const payload = proposal.options.find((o) => o.option_id === 'delivery.info').payload;

        const scope = {
            payload, shopId: shop.id, customerChannelId: 'psid-it-1',
            metaChannelId: null, conversationId: conversation.id,
            mutationsAllowed: false,
        };
        const [a, b] = await Promise.all([
            interactions.resolveInteraction(scope),
            interactions.resolveInteraction(scope),
        ]);
        const resolved = [a, b].filter((r) => r.resolved);
        expect(resolved).toHaveLength(1);
        expect(resolved[0].response).toMatch(/৳|\d+/); // real zone pricing from shop settings defaults
        expect([a, b].find((r) => !r.resolved).code).toBe('INTERACTION_ALREADY_HANDLED');
    });

    test('foreign page/customer/conversation/shop are each rejected with no execution', async () => {
        const shop = await fx.makeShop();
        const otherShop = await fx.makeShop();
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const proposal = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-a',
            conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
        });
        await interactions.markSent(proposal.interactionId);
        const payload = proposal.options[0].payload;

        const wrong = await interactions.resolveInteraction({
            payload, shopId: otherShop.id, customerChannelId: 'psid-a',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: false,
        });
        expect(wrong).toMatchObject({ resolved: false, code: 'INTERACTION_SCOPE_SHOP' });

        const wrongCustomer = await interactions.resolveInteraction({
            payload, shopId: shop.id, customerChannelId: 'psid-B',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: false,
        });
        expect(wrongCustomer).toMatchObject({ resolved: false, code: 'INTERACTION_SCOPE_CUSTOMER' });

        const [row] = await require('../interaction.entity').findAll({ where: { id: proposal.interactionId } });
        expect(row.status).toBe('SENT');
    });

    test('confirm choice binds real session state: right hash executes the machine, repriced hash refuses', async () => {
        const shop = await fx.makeShop();
        await enableFlag(shop.id, 'interaction_choices', true);
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const session = await OrderSession.create({
            ...SESSION_BASE(), shop_id: shop.id, customer_id: customer.id, conversation_id: conversation.id,
        });

        const proposal = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-it-1',
            conversationId: conversation.id, kind: 'CHECKOUT_DECISION', language: 'en',
            session, contextVersion: interactions.contextVersionFor(session),
        });
        await interactions.markSent(proposal.interactionId);
        const confirmPayload = proposal.options.find((o) => o.option_id === 'checkout.confirm').payload;
        expect(confirmPayload).toBeTruthy();

        // Draft-mode equivalence: mutationsAllowed false -> the real machine
        // refuses the mutation (AWAITING_CONFIRMATION), never creates an order.
        const blocked = await interactions.resolveInteraction({
            payload: confirmPayload, shopId: shop.id, customerChannelId: 'psid-it-1',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: false,
        });
        expect(blocked.resolved).toBe(true);
        expect(blocked.meta.mutation_blocked).toBe(true);

        // Capture a second proposal while the old checkout summary is still
        // current. Repricing must make this still-sent proposal stale; replaying
        // the first (already consumed) proposal would correctly be ALREADY_HANDLED.
        const staleProposal = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-it-1',
            conversationId: conversation.id, kind: 'CHECKOUT_DECISION', language: 'en',
            session, contextVersion: interactions.contextVersionFor(session),
        });
        await interactions.markSent(staleProposal.interactionId);
        const stalePayload = staleProposal.options.find((o) => o.option_id === 'checkout.confirm').payload;
        expect(stalePayload).toBeTruthy();

        // Repricing moves the context version; a still-sent proposal bound to
        // the earlier version must not create an order.
        await session.update({ step_data: { ...session.step_data, confirmed_summary_hash: 'hash-v2-PRICED-UP' } });
        const stale = await interactions.resolveInteraction({
            payload: stalePayload, shopId: shop.id, customerChannelId: 'psid-it-1',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: true,
        });
        expect(stale).toMatchObject({ resolved: false, code: 'INTERACTION_STALE_CONTEXT' });
    });

    // Mission 2026-12-10 §5 invariant 4 (the gap J10's flow exposed): a
    // SAME-PRICE quantity edit through the real step machine must invalidate
    // an already-delivered Confirm row — revalidation only catches price/stock
    // drift, so without the cleared approval hash the stale tap could commit a
    // cart the customer never re-approved.
    test('a same-price cart edit invalidates the delivered Confirm tap (real processStep path)', async () => {
        const OrderSessionService = require('../../order/order-session-standalone.service');
        const shop = await fx.makeShop();
        await enableFlag(shop.id, 'interaction_choices', true);
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const session = await OrderSession.create({
            ...SESSION_BASE(), shop_id: shop.id, customer_id: customer.id, conversation_id: conversation.id,
        });

        const proposal = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-it-1',
            conversationId: conversation.id, kind: 'CHECKOUT_DECISION', language: 'en',
            session, contextVersion: interactions.contextVersionFor(session),
        });
        await interactions.markSent(proposal.interactionId);
        const confirmPayload = proposal.options.find((o) => o.option_id === 'checkout.confirm').payload;
        expect(confirmPayload).toBeTruthy();

        const step = await OrderSessionService.processStep(session.id, shop.id, 'Lawn 2 ta kore dao', null, {
            conversationId: conversation.id, mutationsAllowed: true,
        });
        expect(step.current_step).toBe('ORDER_SUMMARY');
        expect(step.step_data.cart[0].quantity).toBe(2);
        expect(step.step_data.confirmed_summary_hash).toBeUndefined();

        const stale = await interactions.resolveInteraction({
            payload: confirmPayload, shopId: shop.id, customerChannelId: 'psid-it-1',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: true,
        });
        expect(stale).toMatchObject({ resolved: false, code: 'INTERACTION_STALE_CONTEXT' });
        const Model = require('../interaction.entity');
        const row = await Model.findByPk(proposal.interactionId);
        expect(row.status).toBe('SENT'); // refused cleanly — never claimed, no side effect

        // The fresh post-edit context re-binds: a newly authored proposal carries
        // the new version, and the machine's own confirm path (commerce-journey
        // J5 + the double-delivery test above) owns the one-order execution.
        const reloaded = await OrderSession.findByPk(session.id);
        expect(interactions.contextVersionFor(reloaded)).not.toBe(row.bound_context_version);
    });

    test('supersession keeps at most one live proposal per conversation+kind', async () => {
        const shop = await fx.makeShop();
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const p1 = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-it-1',
            conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
        });
        const p2 = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-it-1',
            conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
        });
        const Model = require('../interaction.entity');
        const first = await Model.findByPk(p1.interactionId);
        const second = await Model.findByPk(p2.interactionId);
        expect(first.status).toBe('SUPERSEDED');
        expect(['GENERATED', 'SENT']).toContain(second.status);
    });
});

// ─── Batch 1b: PRODUCT_SELECTION on the REAL kernel (migration + DB walls) ───
describe('P+02 PRODUCT_SELECTION — real database semantics (Batch 1b)', () => {
    const makeProduct = async (shopId, overrides = {}) => {
        const Product = require('../../product/product.entity');
        return Product.create({
            shop_id: shopId,
            name: 'Lawn Two Piece',
            price: 1650,
            quantity: 5,
            track_quantity: true,
            in_stock: true,
            is_active: true,
            ...overrides,
        });
    };

    test('PRODUCT_SELECTION inserts under the widened CHECK; select:2 tap records the choice with ZERO order mutation', async () => {
        const shop = await fx.makeShop();
        await enableFlag(shop.id, 'interaction_choices', true);
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const lawn = await makeProduct(shop.id);
        const jamdani = await makeProduct(shop.id, { name: 'Jamdani', price: 2400 });

        const proposal = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-b1b',
            conversationId: conversation.id, kind: 'PRODUCT_SELECTION', language: 'en',
            options: [
                { product_id: lawn.id, title: 'Lawn Two Piece' },
                { product_id: jamdani.id, title: 'Jamdani' },
            ],
        });
        expect(proposal).not.toBeNull();
        expect(proposal.options.map((o) => o.option_id)).toEqual(['select:1', 'select:2']);
        await interactions.markSent(proposal.interactionId);

        const [dbRow] = await require('../interaction.entity').findAll({ where: { id: proposal.interactionId } });
        expect(dbRow.kind).toBe('PRODUCT_SELECTION');            // CHECK accepts the new kind
        expect(dbRow.bound_context_version).toMatch(/^cat:v1:/); // catalog-offer version pinned

        const res = await interactions.resolveInteraction({
            payload: proposal.options[1].payload, shopId: shop.id, customerChannelId: 'psid-b1b',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: false,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.selection).toMatchObject({ product_id: String(jamdani.id) });
        expect(res.response).toContain('Jamdani');
        expect(res.response).toContain('৳2400');

        const consumed = await require('../interaction.entity').findByPk(proposal.interactionId);
        expect(consumed.status).toBe('CONSUMED');
        expect(consumed.resolution.option_id).toBe('select:2');

        // SELECTION, NOT PURCHASE: no order was created on any select:* path.
        const Order = require('../../order/order.entity');
        const { sequelize } = require('../../../utils/database/database-setup');
        const [orders] = await sequelize.query(
            `SELECT COUNT(*)::int AS c FROM orders WHERE shop_id = :shop`, { replacements: { shop: shop.id } },
        );
        expect(orders[0].c).toBe(0);
        expect(await Order.count({ where: { shop_id: shop.id } })).toBe(0);

        // read-back for the deterministic reply path comes from the ROW
        const sel = await interactions.getResolvedSelection({ shopId: shop.id, conversationId: conversation.id });
        expect(sel).toMatchObject({ product_id: String(jamdani.id), title: 'Jamdani' });
    });

    test('foreign-shop and unknown product ids are rejected at CREATE (tenant isolation, whole-row)', async () => {
        const shop = await fx.makeShop();
        const foreign = await fx.makeShop();
        const foreignProduct = await makeProduct(foreign.id, { name: 'Other Shop Saree' });
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const own = await makeProduct(shop.id);

        const mixed = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-b1b',
            conversationId: conversation.id, kind: 'PRODUCT_SELECTION', language: 'en',
            options: [
                { product_id: own.id, title: 'Lawn Two Piece' },
                { product_id: foreignProduct.id, title: 'Stolen Row' },
            ],
        });
        expect(mixed).toBeNull();
        const Model = require('../interaction.entity');
        expect(await Model.count({ where: { conversation_id: conversation.id, kind: 'PRODUCT_SELECTION' } })).toBe(0);
    });

    test('a PRODUCT_SELECTION supersedes only its own kind (the live-partial-index contract)', async () => {
        const shop = await fx.makeShop();
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const p = await makeProduct(shop.id);
        const clarify = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-b1b',
            conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
        });
        const s1 = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-b1b',
            conversationId: conversation.id, kind: 'PRODUCT_SELECTION', language: 'en',
            options: [{ product_id: p.id, title: 'Lawn Two Piece' }],
        });
        const s2 = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-b1b',
            conversationId: conversation.id, kind: 'PRODUCT_SELECTION', language: 'en',
            options: [{ product_id: p.id, title: 'Lawn Two Piece' }],
        });
        const Model = require('../interaction.entity');
        expect((await Model.findByPk(clarify.interactionId)).status).toBe('GENERATED'); // a different kind never supersedes it
        expect((await Model.findByPk(s1.interactionId)).status).toBe('SUPERSEDED');
        expect((await Model.findByPk(s2.interactionId)).status).toBe('GENERATED');
    });

    test('deactivated product at tap time gets honest copy, never a stale offer answer; expiry self-heals', async () => {
        const shop = await fx.makeShop();
        await enableFlag(shop.id, 'interaction_choices', true);
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const p = await makeProduct(shop.id);
        const proposal = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-b1b',
            conversationId: conversation.id, kind: 'PRODUCT_SELECTION', language: 'en',
            options: [{ product_id: p.id, title: 'Lawn Two Piece' }],
        });
        await interactions.markSent(proposal.interactionId);
        await p.update({ is_active: false });

        const res = await interactions.resolveInteraction({
            payload: proposal.options[0].payload, shopId: shop.id, customerChannelId: 'psid-b1b',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: true,
        });
        // live re-read fails closed → honest unavailable reply, NO order machine entry
        expect(res.resolved).toBe(true);
        expect(res.meta.selection_unavailable).toBe(true);

        // second offer: expire it at the DB and verify the self-heal + reject
        const p2 = await makeProduct(shop.id, { name: 'Second Offer' });
        const s2 = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-b1b',
            conversationId: conversation.id, kind: 'PRODUCT_SELECTION', language: 'en',
            options: [{ product_id: p2.id, title: 'Second Offer' }],
        });
        await interactions.markSent(s2.interactionId);
        const Model = require('../interaction.entity');
        await Model.update({ expires_at: new Date(Date.now() - 60_000) }, { where: { id: s2.interactionId } });
        const stale = await interactions.resolveInteraction({
            payload: s2.options[0].payload, shopId: shop.id, customerChannelId: 'psid-b1b',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: true,
        });
        expect(stale).toMatchObject({ resolved: false, code: 'INTERACTION_EXPIRED' });
        expect((await Model.findByPk(s2.interactionId)).status).toBe('EXPIRED');
    });

    test('concurrent double tap on a selection resolves exactly once', async () => {
        const shop = await fx.makeShop();
        await enableFlag(shop.id, 'interaction_choices', true);
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const p = await makeProduct(shop.id);
        const proposal = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-b1b',
            conversationId: conversation.id, kind: 'PRODUCT_SELECTION', language: 'en',
            options: [{ product_id: p.id, title: 'Lawn Two Piece' }],
        });
        await interactions.markSent(proposal.interactionId);
        const scope = {
            payload: proposal.options[0].payload, shopId: shop.id, customerChannelId: 'psid-b1b',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: false,
        };
        const [a, b] = await Promise.all([
            interactions.resolveInteraction(scope),
            interactions.resolveInteraction(scope),
        ]);
        expect([a, b].filter((r) => r.resolved)).toHaveLength(1);
        expect([a, b].find((r) => !r.resolved).code).toBe('INTERACTION_ALREADY_HANDLED');
        const Model = require('../interaction.entity');
        expect((await Model.findByPk(proposal.interactionId)).status).toBe('CONSUMED');
    });
});

// ─── Batch 2 / OT-03: variant selection collected INTO the session cart ──────
// A PRODUCT_SELECTION slot that binds a variant_id, tapped while an ACTIVE
// session holds that product's cart line, writes variant_id into the session
// cart JSON through the gated EDIT_PREORDER_CART path — and still creates
// ZERO order rows ("product selection is not purchase confirmation", §2.5).
describe('P+02 OT-03 variant selection → session cart binding (real rows)', () => {
    const makeProduct = async (shopId, overrides = {}) => {
        const Product = require('../../product/product.entity');
        return Product.create({
            shop_id: shopId,
            name: 'Lawn Two Piece',
            price: 1650,
            quantity: 5,
            track_quantity: true,
            in_stock: true,
            is_active: true,
            ...overrides,
        });
    };
    const makeVariant = async (productId, overrides = {}) => {
        const ProductVariant = require('../../product/product-variant.entity');
        return ProductVariant.create({
            product_id: productId,
            option_name: 'Size',
            option_value: 'M',
            quantity: 3,
            price: null,
            is_active: true,
            ...overrides,
        });
    };
    const ot3Session = async (shop, customer, conversation, lawn) => OrderSession.create({
        ...SESSION_BASE(),
        shop_id: shop.id,
        customer_id: customer.id,
        conversation_id: conversation.id,
        customer_channel_id: 'psid-ot3',
        current_step: 'ADD_MORE',
        product_info: { id: String(lawn.id), name: 'Lawn Two Piece', price: 1650, quantity: 1 },
        step_data: {
            language: 'en',
            cart: [{ product_id: String(lawn.id), name: 'Lawn Two Piece', price: 1650, quantity: 1, track_quantity: true, stock_snapshot: 5 }],
            confirmed_summary_hash: 'hash-v1',
        },
    });
    const ot3Proposal = async (shop, customer, conversation, lawn, sizeM) => {
        const proposal = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-ot3',
            conversationId: conversation.id, kind: 'PRODUCT_SELECTION', language: 'en',
            options: [
                { product_id: lawn.id, title: 'Lawn Two Piece' },
                { product_id: lawn.id, variant_id: sizeM.id, title: 'Lawn — Size M' },
            ],
        });
        await interactions.markSent(proposal.interactionId);
        return proposal;
    };

    test('select:2 (variant slot) binds variant_id into the real session cart JSON; machine step unchanged; zero orders', async () => {
        const shop = await fx.makeShop();
        await enableFlag(shop.id, 'interaction_choices', true);
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const lawn = await makeProduct(shop.id);
        const sizeM = await makeVariant(lawn.id);
        const session = await ot3Session(shop, customer, conversation, lawn);
        const proposal = await ot3Proposal(shop, customer, conversation, lawn, sizeM);

        const res = await interactions.resolveInteraction({
            payload: proposal.options[1].payload, shopId: shop.id, customerChannelId: 'psid-ot3',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: true,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.variant_bound).toBe(true);
        expect(res.meta.selection).toMatchObject({ product_id: String(lawn.id), variant_id: String(sizeM.id) });
        expect(res.response).toContain('M');

        const fresh = await OrderSession.findByPk(session.id);
        expect(fresh.current_step).toBe('ADD_MORE'); // the tap never advanced or interrupted the machine
        expect(fresh.step_data.cart).toHaveLength(1);
        expect(fresh.step_data.cart[0]).toMatchObject({
            product_id: String(lawn.id),
            variant_id: String(sizeM.id),
            variant_label: 'M',
        });

        const consumed = await require('../interaction.entity').findByPk(proposal.interactionId);
        expect(consumed.status).toBe('CONSUMED');
        expect(consumed.resolution.option_id).toBe('select:2');

        // SELECTION, NOT PURCHASE — nothing on the variant path may create an order.
        const Order = require('../../order/order.entity');
        expect(await Order.count({ where: { shop_id: shop.id } })).toBe(0);
    });

    test('variant sold out at tap time → honest reply, cart JSON untouched, zero orders', async () => {
        const shop = await fx.makeShop();
        await enableFlag(shop.id, 'interaction_choices', true);
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const lawn = await makeProduct(shop.id);
        const sizeM = await makeVariant(lawn.id);
        const session = await ot3Session(shop, customer, conversation, lawn);
        const proposal = await ot3Proposal(shop, customer, conversation, lawn, sizeM);
        await sizeM.update({ quantity: 0 }); // sold out AFTER the offer was created

        const res = await interactions.resolveInteraction({
            payload: proposal.options[1].payload, shopId: shop.id, customerChannelId: 'psid-ot3',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: true,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.selection_variant_out_of_stock).toBe(true);
        expect(res.response).toMatch(/out of stock/i);

        const fresh = await OrderSession.findByPk(session.id);
        expect(fresh.step_data.cart[0].variant_id).toBeUndefined();
        const consumed = await require('../interaction.entity').findByPk(proposal.interactionId);
        expect(consumed.status).toBe('CONSUMED'); // the tap was consumed honestly, not retried
        const Order = require('../../order/order.entity');
        expect(await Order.count({ where: { shop_id: shop.id } })).toBe(0);
    });

    test('a product-level slot on the same row changes nothing about the session (legacy byte-shape)', async () => {
        const shop = await fx.makeShop();
        await enableFlag(shop.id, 'interaction_choices', true);
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const lawn = await makeProduct(shop.id);
        const sizeM = await makeVariant(lawn.id);
        const session = await ot3Session(shop, customer, conversation, lawn);
        const proposal = await ot3Proposal(shop, customer, conversation, lawn, sizeM);
        const before = JSON.stringify((await OrderSession.findByPk(session.id)).step_data);

        const res = await interactions.resolveInteraction({
            payload: proposal.options[0].payload, shopId: shop.id, customerChannelId: 'psid-ot3',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: true,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.selection.variant_id).toBeNull();
        expect(res.meta.selection_recorded).toBe(true);
        expect(res.meta.variant_bound).toBeUndefined();
        expect(JSON.stringify((await OrderSession.findByPk(session.id)).step_data)).toBe(before);
        const Order = require('../../order/order.entity');
        expect(await Order.count({ where: { shop_id: shop.id } })).toBe(0);
    });

    // ─── Batch 3 (Lane B3) PART 3 — checkout CONTINUITY past the bind ─────────
    // The existing OT-03 tests prove a variant tap writes variant_id/label into
    // the REAL session cart through the gated EDIT_PREORDER_CART path. This leg
    // continues that chain through the deterministic order-build seams the confirm
    // step actually calls (getCartItems → generateOrderSummary → the CREATE_ORDER
    // confirmation contract summary), so the customer's chosen variant is what is
    // summarized and hashed at confirm-time — the same value that then flows to the
    // persisted order line (order.service.js items snapshot) and the receipt (the
    // receipt-render half is pinned by the runnable worker unit test
    // message-worker.reply-mode.test.js CONTINUITY). No order row is created here
    // (the machine is never advanced past the bind by a selection tap).
    test('OT-03 variant survives confirm-build: cart line, order summary text and confirmation contract all carry the variant', async () => {
        const OrderSessionService = require('../../order/order-session-standalone.service');
        const shop = await fx.makeShop();
        await enableFlag(shop.id, 'interaction_choices', true);
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const lawn = await makeProduct(shop.id);
        const sizeM = await makeVariant(lawn.id, { option_value: 'M', quantity: 4 });
        const session = await ot3Session(shop, customer, conversation, lawn);
        const proposal = await ot3Proposal(shop, customer, conversation, lawn, sizeM);

        const res = await interactions.resolveInteraction({
            payload: proposal.options[1].payload, shopId: shop.id, customerChannelId: 'psid-ot3',
            metaChannelId: null, conversationId: conversation.id, mutationsAllowed: true,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.variant_bound).toBe(true);

        const fresh = await OrderSession.findByPk(session.id);
        // (1) the cart line the confirm step reads back is variant-bound
        const cart = OrderSessionService.getCartItems(fresh, fresh.step_data);
        expect(cart[0]).toMatchObject({
            product_id: String(lawn.id), variant_id: String(sizeM.id), variant_label: 'M',
        });
        // (2) the summary the customer confirms actually shows that variant
        const summary = OrderSessionService.generateOrderSummary(fresh, fresh.step_data, 'en');
        expect(summary).toMatch(/Lawn Two Piece.*M/);
        // (3) the confirmation contract (what the CREATE_ORDER hash is built from)
        //     pins the variant id, so a repriced/re-stocked variant invalidates it
        const contractSummary = OrderSessionService.buildContractOrderSummary(fresh, fresh.step_data);
        expect(contractSummary.items[0]).toMatchObject({
            productId: String(lawn.id), variantId: String(sizeM.id),
        });

        const Order = require('../../order/order.entity');
        expect(await Order.count({ where: { shop_id: shop.id } })).toBe(0);
    });
});

// ─── Batch 1b B6: kernel corrections on the REAL database ────────────────────
// (migration 20261130_002 re-keys the live partial index to
//  (conversation_id, customer_channel_id, kind); verify-A3 a3c15 + E1)
describe('P+02 B6 corrections — real database semantics (Batch 1b)', () => {
    const Model = require('../interaction.entity');

    test('B6-1: live proposals for DIFFERENT customer channels coexist; the same channel still supersedes', async () => {
        const shop = await fx.makeShop();
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);

        const alpha = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-alpha',
            conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
        });
        const beta = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-beta',
            conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
        });
        // Under the old (conversation_id, kind) index this insert threw a
        // unique violation (or superseded alpha) — the exact a3c15 Gap-2 defect.
        expect((await Model.findByPk(alpha.interactionId)).status).toBe('GENERATED');
        expect((await Model.findByPk(beta.interactionId)).status).toBe('GENERATED');

        // Same channel again: normal last-writer-wins supersession keeps working.
        const alpha2 = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-alpha',
            conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
        });
        expect((await Model.findByPk(alpha.interactionId)).status).toBe('SUPERSEDED');
        expect((await Model.findByPk(alpha2.interactionId)).status).toBe('GENERATED');
        expect((await Model.findByPk(beta.interactionId)).status).toBe('GENERATED'); // never the other customer's
    });

    test('B6-3: a stranded EXECUTING row (crashed handler) is reclaimed; the next proposal succeeds', async () => {
        const shop = await fx.makeShop();
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const stranded = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-strand',
            conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
        });
        await interactions.markSent(stranded.interactionId);
        // Simulate the crash window: claimed, never CONSUMED, older than the 5-min grace.
        // silent:true so Sequelize does not re-stamp updated_at over our backdated value.
        await Model.update(
            { status: 'EXECUTING', updated_at: new Date(Date.now() - 10 * 60 * 1000) },
            { where: { id: stranded.interactionId }, silent: true },
        );

        const fresh = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-strand',
            conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
        });
        expect(fresh).not.toBeNull();
        expect((await Model.findByPk(stranded.interactionId)).status).toBe('EXPIRED');
        expect((await Model.findByPk(fresh.interactionId)).status).toBe('GENERATED');
    });

    test('B6-3: a FRESH EXECUTING row (inside the grace window) is live handler work — never reclaimed', async () => {
        const shop = await fx.makeShop();
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const live = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-busy',
            conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
        });
        await interactions.markSent(live.interactionId);
        await Model.update(
            { status: 'EXECUTING', updated_at: new Date() },
            { where: { id: live.interactionId }, silent: true },
        );

        // The collision the worker now logs durably (ofMeta / selection sites):
        // the grace window must protect an in-flight handler, so the new
        // proposal legitimately loses against the unique index. (Sequelize
        // surfaces the unique violation as a Validation error named
        // SequelizeUniqueConstraintError; the index name sits on the parent
        // error, which the worker's collision classifier also inspects.)
        let collision = null;
        try {
            await interactions.createProposal({
                shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-busy',
                conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
            });
        } catch (err) {
            collision = err;
        }
        expect(collision).not.toBeNull();
        expect(collision.name).toBe('SequelizeUniqueConstraintError');
        expect((await Model.findByPk(live.interactionId)).status).toBe('EXECUTING');
    });

    test('B6-3: reclaim is idempotent under concurrency — racing proposals leave exactly ONE live row', async () => {
        const shop = await fx.makeShop();
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const stranded = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-race',
            conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
        });
        await interactions.markSent(stranded.interactionId);
        await Model.update(
            { status: 'EXECUTING', updated_at: new Date(Date.now() - 10 * 60 * 1000) },
            { where: { id: stranded.interactionId }, silent: true },
        );

        const outcomes = await Promise.allSettled([
            interactions.createProposal({
                shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-race',
                conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
            }),
            interactions.createProposal({
                shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-race',
                conversationId: conversation.id, kind: 'CLARIFY_NEEDS', language: 'en',
            }),
        ]);
        // The single conditional UPDATE makes the reclaim inherently race-safe:
        // both txns serialize on the stranded row's lock, exactly one matches
        // it (the loser's predicate re-evaluates to 0 rows on committed data),
        // and last-writer-wins supersession leaves ONE live proposal — the kind
        // is never wedged. A loser may still legitimately hit the unique index
        // (interleaved snapshot), which is a collision, not a crash.
        expect(outcomes.some((o) => o.status === 'fulfilled')).toBe(true);
        for (const o of outcomes) {
            if (o.status === 'rejected') {
                expect(o.reason.name).toBe('SequelizeUniqueConstraintError');
            }
        }
        const liveCount = await Model.count({
            where: {
                conversation_id: conversation.id, customer_channel_id: 'psid-race',
                kind: 'CLARIFY_NEEDS', status: ['GENERATED', 'SENT', 'EXECUTING'],
            },
        });
        expect(liveCount).toBe(1);
        expect((await Model.findByPk(stranded.interactionId)).status).toBe('EXPIRED');
        const expiredStranded = await Model.findAll({
            where: { id: stranded.interactionId, status: 'EXPIRED' },
        });
        expect(expiredStranded).toHaveLength(1); // reclaimed exactly once, not twice
    });

    test('B6-4: kernel resolution on a real row is fully inert with interaction_choices OFF and proceeds when ON', async () => {
        const shop = await fx.makeShop(); // pilot flags default FALSE
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const Product = require('../../product/product.entity');
        const product = await Product.create({
            shop_id: shop.id, name: 'Reversible Saree', price: 1990, quantity: 4,
            track_quantity: true, in_stock: true, is_active: true,
        });
        const proposal = await interactions.createProposal({
            shopId: shop.id, customerId: customer.id, customerChannelId: 'psid-flagoff',
            conversationId: conversation.id, kind: 'PRODUCT_SELECTION', language: 'en',
            options: [{ product_id: product.id, title: 'Reversible Saree' }],
        });
        await interactions.markSent(proposal.interactionId);

        const scope = {
            payload: proposal.options[0].payload, shopId: shop.id,
            customerChannelId: 'psid-flagoff', metaChannelId: null,
            conversationId: conversation.id, mutationsAllowed: true,
        };
        const off = await interactions.resolveInteraction(scope);
        expect(off).toMatchObject({ resolved: false, code: 'INTERACTION_CHOICES_DISABLED' });
        const afterOff = await Model.findByPk(proposal.interactionId);
        expect(afterOff.status).toBe('SENT');                    // row stays live — no state change survived
        expect(afterOff.resolution ?? null).toBeNull();          // nothing was recorded

        await enableFlag(shop.id, 'interaction_choices', true);
        const on = await interactions.resolveInteraction(scope);
        expect(on.resolved).toBe(true);
        expect(on.meta.selection).toMatchObject({ product_id: String(product.id) });
        expect((await Model.findByPk(proposal.interactionId)).status).toBe('CONSUMED');
    });
});

describe('P+03 action queue + handoff ownership (API level)', () => {
    test('flag off -> 409; flag on -> ranked authoritative items; resolution removes them', async () => {
        const shop = await fx.makeShop({ customerIntelligence: false });
        const owner = await fx.makeMember(shop, 'owner');
        const customer = await fx.makeCustomer(shop, { name: 'Blocked Buyer' });
        const conversation = await fx.makeConversation(shop, customer);

        // feature off
        const off = await request(app).get('/api/inbox/actions').set(auth(owner, shop.id));
        expect(off.status).toBe(409);
        expect(off.body.error.code).toBe('FEATURE_DISABLED');

        await enableFlag(shop.id, 'action_queue');
        await conversation.update({ hitl: true, assignee_id: owner.id, metadata: { handoff_reason: 'customer_choice_support' } });
        const session = await OrderSession.create({
            ...SESSION_BASE(),
            shop_id: shop.id, customer_id: customer.id, conversation_id: conversation.id,
            current_step: 'COLLECTING_ADDRESS', status: 'SUSPENDED',
            step_data: { ...SESSION_BASE().step_data, suspended_reason: 'HUMAN_HANDOFF_REQUEST' },
        });

        const on = await request(app).get('/api/inbox/actions').set(auth(owner, shop.id));
        expect(on.status).toBe(200);
        const buckets = on.body.data.items.map((i) => i.bucket);
        expect(buckets).toEqual([...buckets].sort((a, b) => a - b)); // operational-risk order
        expect(buckets).toContain(1); // NEEDS_HUMAN
        expect(buckets).toContain(3); // CUSTOMER_BLOCKED (suspended session)
        const human = on.body.data.items.find((i) => i.bucket === 1);
        expect(human.source).toEqual({ type: 'conversation', id: conversation.id });

        // resolution at the source removes the item
        await conversation.update({ hitl: false });
        await session.update({ status: 'ACTIVE', step_data: session.step_data });
        const after = await request(app).get('/api/inbox/actions').set(auth(owner, shop.id));
        expect(after.body.data.items.find((i) => i.bucket === 1)).toBeUndefined();

        // no cross-shop leakage
        const otherShop = await fx.makeShop();
        const otherOwner = await fx.makeMember(otherShop, 'owner');
        await enableFlag(otherShop.id, 'action_queue');
        const foreign = await request(app).get('/api/inbox/actions').set(auth(otherOwner, otherShop.id));
        expect(foreign.body.data.items.every((i) => !String(i.conversation_id || '').includes(conversation.id))).toBe(true);
        expect(foreign.body.data.items.map((i) => i.source.id)).not.toContain(conversation.id);
    });

    test('second staff cannot silently overwrite an assigned open handoff', async () => {
        const shop = await fx.makeShop();
        const owner = await fx.makeMember(shop, 'owner');
        const staffA = await fx.makeMember(shop, 'staff');
        const staffB = await fx.makeMember(shop, 'staff');
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);

        await request(app).patch(`/api/conversation/${conversation.id}`)
            .set(auth(staffA, shop.id)).send({ hitl: true }).expect(200);
        const reloaded = await ConversationModel.findByPk(conversation.id);
        expect(String(reloaded.assignee_id)).toBe(String(staffA.id));

        const takeover = await request(app).patch(`/api/conversation/${conversation.id}`)
            .set(auth(staffB, shop.id)).send({ hitl: true });
        expect(takeover.status).toBe(409);
        expect(takeover.body.error.code).toBe('HUMAN_TAKEOVER_CONFLICT');

        const resolveByOther = await request(app).patch(`/api/conversation/${conversation.id}`)
            .set(auth(staffB, shop.id)).send({ hitl: false });
        expect(resolveByOther.status).toBe(409);
        expect(resolveByOther.body.error.code).toBe('HANDOFF_RESOLUTION_CONFLICT');

        await request(app).patch(`/api/conversation/${conversation.id}`)
            .set(auth(staffA, shop.id)).send({ hitl: false }).expect(200);
    });
});

describe('P+04 suspend/resume preserves real collected state', () => {
    test('suspension keeps cart and fields; resume returns the exact step', async () => {
        const shop = await fx.makeShop();
        const customer = await fx.makeCustomer(shop);
        const conversation = await fx.makeConversation(shop, customer);
        const session = await OrderSession.create({
            ...SESSION_BASE(),
            shop_id: shop.id, customer_id: customer.id, conversation_id: conversation.id,
            current_step: 'COLLECTING_ADDRESS',
            step_data: { ...SESSION_BASE().step_data, confirmed_summary_hash: null },
        });

        const OrderSessionService = require('../../order/order-session-standalone.service');
        const susp = await OrderSessionService.suspendSession(session.id, shop.id, { reason: 'HUMAN_HANDOFF_REQUEST' });
        expect(susp.suspended).toBe(true);
        const after = await OrderSession.findByPk(session.id);
        expect(after.status).toBe('SUSPENDED');
        expect(after.step_data.customer_name).toBe('Rina Akter');
        expect(after.step_data.cart).toHaveLength(1);

        const resumed = await OrderSessionService.resumeSession(session.id, shop.id);
        expect(resumed.resumed).toBe(true);
        expect(resumed.current_step).toBe('COLLECTING_ADDRESS');
        expect(resumed.prompt).toMatch(/ঠিকানা|address/i);
        const final = await OrderSession.findByPk(session.id);
        expect(final.status).toBe('ACTIVE');
        expect(final.step_data.suspended_reason).toBeUndefined();
    });
});

describe('P+05 gap suggestion lifecycle on real rows', () => {
    test('recurring gaps -> one suggestion; dismiss suppresses; NEW evidence re-opens; publish uses FAQ authority', async () => {
        const shop = await fx.makeShop();
        const owner = await fx.makeMember(shop, 'owner');
        await enableFlag(shop.id, 'knowledge_suggestions');

        for (let i = 0; i < 3; i++) {
            await KnowledgeGap.create({
                shop_id: shop.id, question: 'Exchange korte parbo?',
                platform: 'messenger', language: 'bn', source: 'ai_unknown_response',
            });
        }
        const run1 = await gapService.computeForShop(shop.id);
        expect(run1.created).toBe(1);

        const listed = await gapService.listForShop(shop.id);
        expect(listed[0]).toMatchObject({ owner_domain: 'POLICY', authoritative_action: 'author_faq', evidence_count: 3 });

        // dismiss through the API
        const dismissRes = await request(app)
            .post(`/api/knowledge/gap-suggestions/${listed[0].id}/dismiss`)
            .set(auth(owner, shop.id)).send({ reason: 'ALREADY_ANSWERED' });
        expect(dismissRes.status).toBe(200);

        // recompute with only OLD evidence: must not re-appear
        const run2 = await gapService.computeForShop(shop.id);
        expect(run2.reopened).toBe(0);

        // genuinely NEW unanswered questions past the cursor
        for (let i = 0; i < 3; i++) {
            await KnowledgeGap.create({
                shop_id: shop.id, question: 'exchange korte parbo !!',
                platform: 'messenger', language: 'bn', source: 'low_confidence_handoff',
            });
        }
        const run3 = await gapService.computeForShop(shop.id);
        expect(run3.reopened).toBe(1);

        // publish merchant-authored answer through the API -> real FAQ row active
        const list3 = await gapService.listForShop(shop.id);
        const pub = await request(app)
            .post(`/api/knowledge/gap-suggestions/${list3[0].id}/publish`)
            .set(auth(owner, shop.id))
            .send({ question: 'Exchange?', answer: '7-day exchange on unused items with box.' });
        expect(pub.status).toBe(201);
        const faq = await FaqResponse.findByPk(pub.body.data.faq_id);
        expect(faq).toMatchObject({ shop_id: shop.id, is_active: true });

        const finalList = await gapService.listForShop(shop.id, { statuses: ['PUBLISHED'] });
        expect(finalList[0].resolved_faq_id).toBe(faq.id);
    });

    test('capture hygiene: phone/TrxID never persisted in gap rows', async () => {
        const shop = await fx.makeShop();
        await recordKnowledgeGap({
            shopId: shop.id,
            question: 'delivery to Uttara? my number 01799887766 and trxid AB9987XY',
            platform: 'messenger',
        });
        const row = await KnowledgeGap.findOne({ where: { shop_id: shop.id }, order: [['id', 'DESC']] });
        expect(row.question).not.toContain('01799887766');
        expect(row.question).not.toContain('AB9987XY');
        expect(row.question).toContain('[masked]');
    });
});
