'use strict';

/**
 * P+02 interaction kernel — security-critical unit coverage (channel-neutral).
 * Mirrors acceptance contract AC2-AC8 in docs/pilot-plus-v1/03 §11.
 */

process.env.NODE_ENV = 'test';

jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: {
        transaction: jest.fn(async (cb) => cb({ transactionId: 'tx' })),
        define: jest.fn(() => ({})),
    },
}));
const mockKernelLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('../../../utils/structured-logger', () => ({
    createLogger: jest.fn(() => mockKernelLogger),
}));
jest.mock('../interaction.entity', () => ({
    findByPk: jest.fn(),
    findAll: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
}));
jest.mock('../../order/order-session-standalone.service', () => ({
    getSessionForInteraction: jest.fn(),
    processStep: jest.fn(),
    cancelSession: jest.fn(),
    resumeSession: jest.fn(),
    resumeAwaitingStep: jest.fn(), // mission §5: question-deferred ACTIVE resume
    getActiveSession: jest.fn(),
    getShopDeliveryZones: jest.fn(),
    buildDeliveryZonePrompt: jest.fn(() => 'zones'),
    generateOrderSummary: jest.fn(() => 'SUMMARY ৳1650'),
    bindVariant: jest.fn(), // OT-03 (Batch 2): variant collection into the session cart
}));
// Batch 1b PRODUCT_SELECTION: catalog entities the service validates against.
jest.mock('../../product/product.entity', () => ({
    findAll: jest.fn(),
    findOne: jest.fn(),
}));
jest.mock('../../product/product-variant.entity', () => ({
    findAll: jest.fn(),
    findOne: jest.fn(),
}));
jest.mock('../../conversation/human-handoff.service', () => ({
    escalateToHuman: jest.fn(),
}));
jest.mock('../../pilot-features/pilot-features.service', () => ({
    isInteractionChoicesEnabled: jest.fn(),
}));

const Model = require('../interaction.entity');
const OrderSessionService = require('../../order/order-session-standalone.service');
const { escalateToHuman } = require('../../conversation/human-handoff.service');
const PilotFeatures = require('../../pilot-features/pilot-features.service');
const Product = require('../../product/product.entity');
const ProductVariant = require('../../product/product-variant.entity');
const interactions = require('../interactions.service');
const contract = require('../interaction.contract');
const { Op } = require('sequelize');

const SHOP = '11111111-1111-1111-1111-111111111111';
const PSID = 'psid-1';
const CONV = '22222222-2222-2222-2222-222222222222';
const META = '33333333-3333-3333-3333-333333333333';
const IID = '44444444-4444-4444-4444-444444444444';
const SID = '55555555-5555-5555-5555-555555555555';

const liveRow = (over = {}) => ({
    id: IID,
    shop_id: SHOP,
    customer_channel_id: PSID,
    meta_channel_id: META,
    conversation_id: CONV,
    kind: 'CHECKOUT_DECISION',
    bound_entity_type: 'order_session',
    bound_entity_id: SID,
    bound_context_version: 'ORDER_SUMMARY:abc123',
    options: [
        { option_id: 'checkout.review', operation_id: 'checkout.review', title: 'আবার দেখুন' },
        { option_id: 'checkout.confirm', operation_id: 'checkout.confirm', title: 'অর্ডার নিশ্চিত করুন' },
        { option_id: 'checkout.cancel', operation_id: 'checkout.cancel', title: 'বাতিল করুন' },
    ],
    language: 'bn',
    status: 'SENT',
    expires_at: new Date(Date.now() + 60 * 60 * 1000),
    ...over,
});

const scope = {
    shopId: SHOP,
    customerChannelId: PSID,
    metaChannelId: META,
    conversationId: CONV,
    mutationsAllowed: true,
};

beforeEach(() => {
    jest.clearAllMocks();
    PilotFeatures.isInteractionChoicesEnabled.mockResolvedValue(true);
    Model.update.mockResolvedValue([1]);
    OrderSessionService.getSessionForInteraction.mockResolvedValue({
        id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'ORDER_SUMMARY',
        step_data: { confirmed_summary_hash: 'abc123' },
    });
});

describe('payload format', () => {
    test('round-trips through build/parse and rejects anything forged', () => {
        const payload = contract.buildPayload(IID, 'checkout.confirm');
        expect(contract.parsePayload(payload)).toEqual({ interactionId: IID, optionId: 'checkout.confirm' });
        expect(contract.parsePayload(`p1:${IID}:not.an.operation`)).toBeNull();
        expect(contract.parsePayload('p1:not-a-uuid:checkout.confirm')).toBeNull();
        expect(contract.parsePayload('pay now')).toBeNull();
        expect(contract.parsePayload(null)).toBeNull();
    });

    test('registry enforces Meta transport limits and closed sets', () => {
        const opts = contract.optionsForKind('CHECKOUT_DECISION', 'bn', { boundSession: true });
        expect(opts.length).toBeLessThanOrEqual(contract.MAX_QUICK_REPLIES);
        for (const o of opts) expect(o.title.length).toBeLessThanOrEqual(contract.MAX_TITLE_CHARS);
        expect(contract.validateOptions(opts)).toBe(true);
        // confirm is ONLY offered when bound to a live session
        const unbound = contract.optionsForKind('CHECKOUT_DECISION', 'bn', { boundSession: false });
        expect(unbound.some((o) => o.option_id === 'checkout.confirm')).toBe(false);
    });
});

describe('resolveInteraction — authorization and single execution', () => {
    test('valid choice dispatches exactly once; replay is a no-op', async () => {
        Model.findByPk.mockResolvedValue(liveRow());
        OrderSessionService.processStep.mockResolvedValue({ prompt: 'done', completed: true, order: { id: 'ord-1' } });

        const payload = contract.buildPayload(IID, 'checkout.confirm');
        const first = await interactions.resolveInteraction({ payload, ...scope });
        expect(first.resolved).toBe(true);
        expect(first.meta.order.id).toBe('ord-1');

        // second tap: conditional claim update matches zero rows
        Model.update.mockResolvedValue([0]);
        const second = await interactions.resolveInteraction({ payload, ...scope });
        expect(second.resolved).toBe(false);
        expect(second.code).toBe('INTERACTION_ALREADY_HANDLED');
        expect(OrderSessionService.processStep).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['shop', { shopId: '99999999-9999-9999-9999-999999999999' }, 'INTERACTION_SCOPE_SHOP'],
        ['customer', { customerChannelId: 'other-psid' }, 'INTERACTION_SCOPE_CUSTOMER'],
        ['page/channel', { metaChannelId: '99999999-9999-9999-9999-999999999999' }, 'INTERACTION_SCOPE_CHANNEL'],
        ['conversation', { conversationId: '99999999-9999-9999-9999-999999999999' }, 'INTERACTION_SCOPE_CONVERSATION'],
    ])('forged context (%s) is rejected before any dispatch', async (_name, override, code) => {
        Model.findByPk.mockResolvedValue(liveRow());
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.confirm'),
            ...scope, ...override,
        });
        expect(res).toEqual(expect.objectContaining({ resolved: false, code }));
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('unknown option not in the row is rejected', async () => {
        Model.findByPk.mockResolvedValue(liveRow());
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'delivery.info'), ...scope,
        });
        expect(res.code).toBe('INTERACTION_OPTION_UNKNOWN');
    });

    test('expired choice fails safely without side effects', async () => {
        Model.findByPk.mockResolvedValue(liveRow({ expires_at: new Date(Date.now() - 1000) }));
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.confirm'), ...scope,
        });
        expect(res.code).toBe('INTERACTION_EXPIRED');
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('a GENERATED choice cannot be resolved before its message is delivered', async () => {
        Model.findByPk.mockResolvedValue(liveRow({ status: 'GENERATED' }));
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.confirm'), ...scope,
        });
        expect(res).toEqual(expect.objectContaining({ resolved: false, code: 'INTERACTION_NOT_SENT' }));
        expect(Model.update).not.toHaveBeenCalled();
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('a previously consumed choice is classified as a replay no-op', async () => {
        Model.findByPk.mockResolvedValue(liveRow({ status: 'CONSUMED' }));
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.confirm'), ...scope,
        });
        expect(res).toEqual(expect.objectContaining({ resolved: false, code: 'INTERACTION_ALREADY_HANDLED' }));
        expect(Model.update).not.toHaveBeenCalled();
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('a per-shop kill switch turned off before dispatch blocks an in-flight choice', async () => {
        Model.findByPk.mockResolvedValue(liveRow());
        PilotFeatures.isInteractionChoicesEnabled
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce(false);

        // The worker's preflight sees ON; the authoritative resolver sees the
        // revocation after the proposal has been claimed.
        expect(await PilotFeatures.isInteractionChoicesEnabled(SHOP)).toBe(true);

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.confirm'), ...scope,
        });

        expect(res).toEqual(expect.objectContaining({ resolved: false, code: 'INTERACTION_CHOICES_DISABLED' }));
        expect(Model.update).toHaveBeenCalledWith(
            expect.objectContaining({ status: 'SENT' }),
            expect.objectContaining({ where: expect.objectContaining({ id: IID, status: 'EXECUTING' }) }),
        );
        expect(PilotFeatures.isInteractionChoicesEnabled).toHaveBeenCalledTimes(2);
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('old confirm cannot fire after repricing (bound context version moved)', async () => {
        Model.findByPk.mockResolvedValue(liveRow());
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'ORDER_SUMMARY',
            step_data: { confirmed_summary_hash: 'DIFFERENT-PRICE-HASH' },
        });
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.confirm'), ...scope,
        });
        expect(res.code).toBe('INTERACTION_STALE_CONTEXT');
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('completed session context rejects the tap', async () => {
        Model.findByPk.mockResolvedValue(liveRow());
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'COMPLETED', current_step: 'ORDER_SUMMARY', step_data: {},
        });
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.confirm'), ...scope,
        });
        expect(res.code).toBe('INTERACTION_STALE_CONTEXT');
    });

    test('confirm tap re-enters the SAME gated machine path with the caller mutationsAllowed', async () => {
        Model.findByPk.mockResolvedValue(liveRow());
        OrderSessionService.processStep.mockResolvedValue({ prompt: 'needs approval', mutation_blocked: true });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.confirm'), ...scope, mutationsAllowed: false,
        });

        expect(OrderSessionService.processStep).toHaveBeenCalledWith(
            SID, SHOP, 'confirm', null,
            { mutationsAllowed: false, conversationId: CONV, traceId: null },
        );
        expect(res.meta.mutation_blocked).toBe(true);
    });

    test('handler failure rolls the row back so retry/free-text still work', async () => {
        Model.findByPk.mockResolvedValue(liveRow({ kind: 'CHECKOUT_DECISION' }));
        OrderSessionService.generateOrderSummary.mockImplementation(() => { throw new Error('boom'); });
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.review'), ...scope,
        });
        expect(res.code).toBe('INTERACTION_EXECUTION_FAILED');
        // one of the update calls restored SENT after the failure
        expect(Model.update).toHaveBeenCalledWith(
            expect.objectContaining({ status: 'SENT' }),
            expect.objectContaining({ where: expect.objectContaining({ status: 'EXECUTING' }) }),
        );
    });

    test('confirm on a SUSPENDED (paused) session is rejected as stale, never executed', async () => {
        Model.findByPk.mockResolvedValue(liveRow());
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'SUSPENDED', current_step: 'ORDER_SUMMARY',
            step_data: { confirmed_summary_hash: 'abc123' },
        });
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.confirm'), ...scope, mutationsAllowed: true,
        });
        expect(res).toMatchObject({ resolved: false, code: 'INTERACTION_STALE_CONTEXT' });
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
        expect(Model.update).not.toHaveBeenCalledWith(
            expect.objectContaining({ status: 'EXECUTING' }),
            expect.anything(),
        );
    });

    test('support.human handoff uses the authoritative escalateToHuman path', async () => {
        Model.findByPk.mockResolvedValue(liveRow({
            kind: 'CLARIFY_NEEDS', bound_entity_type: null, bound_entity_id: null, bound_context_version: null,
            options: [{ option_id: 'support.human', operation_id: 'support.human', title: 'x' }],
        }));
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'support.human'), ...scope, conversation: { id: CONV },
        });
        expect(res.resolved).toBe(true);
        expect(escalateToHuman).toHaveBeenCalledWith(expect.objectContaining({
            shopId: SHOP, conversationId: CONV, reason: 'customer_choice_support',
        }));
    });

    test('checkout.resume resumes a suspended session and re-asks', async () => {
        Model.findByPk.mockResolvedValue(liveRow({
            kind: 'CHECKOUT_RESUME',
            bound_context_version: 'COLLECTING_ADDRESS:',
            options: [{ option_id: 'checkout.resume', operation_id: 'checkout.resume', title: 'x' }],
        }));
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'SUSPENDED', current_step: 'COLLECTING_ADDRESS', step_data: {},
        });
        OrderSessionService.resumeSession.mockResolvedValue({ resumed: true, current_step: 'COLLECTING_ADDRESS', prompt: 'ঠিকানা দিন' });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.resume'), ...scope,
        });
        expect(res.response).toBe('ঠিকানা দিন');
        expect(OrderSessionService.resumeSession).toHaveBeenCalled();
        // Mission §5: the worker needs the bound session id on the resume meta
        // to re-author the decision chips at the resumed step.
        expect(res.meta).toEqual(expect.objectContaining({
            resumed_step: 'COLLECTING_ADDRESS', session_id: SID,
        }));
    });

    // Mission §5: after an informational question the session stays ACTIVE with
    // awaiting_resume — the RESUME chip must honestly restore that step, not
    // falsely claim the order is gone (resumeSession only handles SUSPENDED).
    test('checkout.resume on an ACTIVE question-deferred session restores the step honestly', async () => {
        Model.findByPk.mockResolvedValue(liveRow({
            kind: 'CHECKOUT_RESUME',
            bound_context_version: 'ADD_MORE:',
            options: [{ option_id: 'checkout.resume', operation_id: 'checkout.resume', title: 'x' }],
        }));
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'ADD_MORE',
            step_data: { awaiting_resume: 'ADD_MORE' },
        });
        OrderSessionService.resumeSession.mockResolvedValue({ resumed: false });
        OrderSessionService.resumeAwaitingStep.mockResolvedValue({
            resumed: true, current_step: 'ADD_MORE', prompt: 'আর কিছু নিতে চান?',
        });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.resume'), ...scope,
        });

        expect(OrderSessionService.resumeAwaitingStep).toHaveBeenCalled();
        expect(res.response).toBe('আর কিছু নিতে চান?');
        expect(res.meta).toEqual(expect.objectContaining({ resumed_step: 'ADD_MORE', session_id: SID }));
    });

    test('support.continue carries the resumed step + session id too', async () => {
        Model.findByPk.mockResolvedValue(liveRow({
            kind: 'HUMAN_SUPPORT',
            bound_context_version: 'ADD_MORE:',
            options: [{ option_id: 'support.continue', operation_id: 'support.continue', title: 'x' }],
        }));
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'SUSPENDED', current_step: 'ADD_MORE', step_data: {},
        });
        OrderSessionService.resumeSession.mockResolvedValue({ resumed: true, current_step: 'ADD_MORE', prompt: 'বলুন' });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'support.continue'), ...scope,
        });
        expect(res.meta).toEqual(expect.objectContaining({ resumed_step: 'ADD_MORE', session_id: SID }));
    });
});

describe('numbered choice resolution', () => {
    test('a bare number cannot select a GENERATED proposal before delivery', async () => {
        Model.findAll.mockImplementation(({ where }) => Promise.resolve(
            where.status === 'SENT' ? [] : [liveRow({ status: 'GENERATED' })],
        ));

        const payload = await interactions.findNumberedLivePayload({
            shopId: SHOP, conversationId: CONV, number: '2',
        });

        expect(payload).toBeNull();
        expect(Model.findAll).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ status: 'SENT' }),
        }));
    });

    // Mission 2026-12-10 §5: ONLY the numbered product/variant picker is
    // presented as a ১/২/৩ list, so only PRODUCT_SELECTION rows may answer a
    // bare digit. Decision/resume chips are unnumbered buttons — hijacking a
    // typed quantity or zone digit with a stale decision row swallowed real
    // field answers (reproduced: "1" at COLLECTING_QUANTITY was eaten by a
    // live CHECKOUT_RESUME row from an earlier question interruption).
    test.each(['CHECKOUT_DECISION', 'CHECKOUT_RESUME', 'HUMAN_SUPPORT', 'CLARIFY_NEEDS'])(
        'a bare number never hijacks a live %s row — it falls through to the machine',
        async (kind) => {
            Model.findAll.mockResolvedValue([liveRow({ kind })]);
            const payload = await interactions.findNumberedLivePayload({
                shopId: SHOP, conversationId: CONV, number: '2',
            });
            expect(payload).toBeNull();
        });
});

describe('proposal creation', () => {
    test('supersedes the live sibling of the same kind and stores opaque-bound options', async () => {
        Model.create.mockResolvedValue({ id: IID });
        const proposal = await interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, metaChannelId: META, conversationId: CONV,
            kind: 'CHECKOUT_DECISION', language: 'en',
            session: { id: SID, current_step: 'ORDER_SUMMARY', step_data: { confirmed_summary_hash: 'h1' } },
            contextVersion: interactions.contextVersionFor({ current_step: 'ORDER_SUMMARY', step_data: { confirmed_summary_hash: 'h1' } }),
        });
        expect(proposal.interactionId).toBe(IID);
        expect(proposal.options.every((o) => o.payload.startsWith(`p1:${IID}:`))).toBe(true);
        expect(Model.update).toHaveBeenCalledWith(
            expect.objectContaining({ status: 'SUPERSEDED' }),
            expect.objectContaining({ where: expect.objectContaining({ kind: 'CHECKOUT_DECISION' }) }),
        );
    });

    // ── B6-1 (verify-A3 a3c15 Gap-2): supersession is CUSTOMER-CHANNEL scoped ──
    test('B6-1: the supersession key includes customer_channel_id — a foreign PSID can never void another customer\'s live proposal', async () => {
        Model.create.mockResolvedValue({ id: IID });
        await interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, metaChannelId: META, conversationId: CONV,
            kind: 'CLARIFY_NEEDS', language: 'en',
        });
        const supersede = Model.update.mock.calls.find(([patch]) => patch.status === 'SUPERSEDED');
        expect(supersede).toBeDefined();
        expect(supersede[1].where).toEqual(expect.objectContaining({
            conversation_id: CONV,
            customer_channel_id: PSID, // the whole point of migration 20261130_002
            kind: 'CLARIFY_NEEDS',
            status: ['GENERATED', 'SENT'],
        }));
    });

    // ── B6-3 (verify-A3 E1): stranded EXECUTING reclaim ───────────────────────
    test('B6-3: a stale EXECUTING sibling is conditionally expired in the same transaction before supersede/create', async () => {
        Model.create.mockResolvedValue({ id: IID });
        await interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, conversationId: CONV,
            kind: 'CLARIFY_NEEDS', language: 'en',
        });
        const reclaim = Model.update.mock.calls.find(([patch]) => patch.status === 'EXPIRED');
        expect(reclaim).toBeDefined();
        const [patch, opts] = reclaim;
        expect(patch.updated_at).toBeTruthy();
        expect(opts.where).toEqual(expect.objectContaining({
            conversation_id: CONV,
            customer_channel_id: PSID,
            kind: 'CLARIFY_NEEDS',
            status: 'EXECUTING',
        }));
        // Single conditional UPDATE, CAS-safe: only rows older than the grace
        // window (5 min — far beyond any live dispatch) are touched.
        const cutoff = opts.where.updated_at[Op.lt];
        expect(cutoff).toBeInstanceOf(Date);
        const age = Date.now() - cutoff.getTime();
        expect(age).toBeGreaterThanOrEqual(4 * 60 * 1000);
        expect(age).toBeLessThanOrEqual(6 * 60 * 1000);
        // same transaction as the supersede + create (atomic with the proposal)
        const supersede = Model.update.mock.calls.find(([p]) => p.status === 'SUPERSEDED');
        expect(reclaim[1].transaction).toBe(supersede[1].transaction);
        expect(Model.create.mock.calls[0][1].transaction).toBe(reclaim[1].transaction);
        // grep-able structured log for operators
        expect(mockKernelLogger.warn).toHaveBeenCalledWith(
            'INTERACTION_STRANDED_RECLAIM',
            expect.objectContaining({ kind: 'CLARIFY_NEEDS', reclaimed: 1 }),
        );
    });

    test('B6-3: no reclaim log and no status change attempted beyond the grace window when nothing is stranded', async () => {
        Model.update.mockImplementation(async () => [0]); // every conditional update matches zero rows
        Model.create.mockResolvedValue({ id: IID });
        await interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, conversationId: CONV,
            kind: 'CLARIFY_NEEDS', language: 'en',
        });
        expect(mockKernelLogger.warn).not.toHaveBeenCalledWith(
            'INTERACTION_STRANDED_RECLAIM', expect.anything(),
        );
        // fresh EXECUTING siblings (updated_at within grace) are never matched:
        // the reclaim predicate always carries the cutoff, the live handler is
        // protected by the window itself (real-DB proof in pilotplus integration)
        const reclaim = Model.update.mock.calls.find(([patch]) => patch.status === 'EXPIRED');
        expect(reclaim[1].where.updated_at[Op.lt]).toBeInstanceOf(Date);
    });

    test('renderQuickReplies enforces live status and expiry', async () => {
        Model.findByPk.mockResolvedValue(liveRow());
        const rendered = await interactions.renderQuickReplies(IID);
        expect(rendered.quick_replies).toHaveLength(3);
        expect(rendered.textFallback).toMatch(/1\)/);

        Model.findByPk.mockResolvedValue(liveRow({ status: 'CONSUMED' }));
        expect(await interactions.renderQuickReplies(IID)).toBeNull();
        Model.findByPk.mockResolvedValue(liveRow({ expires_at: new Date(Date.now() - 1) }));
        expect(await interactions.renderQuickReplies(IID)).toBeNull();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 1b — PRODUCT_SELECTION: catalog data as row-bound options, selection is
// NOT a purchase: no confirm, no cart mutation, no order path on any select:* tap.
// ─────────────────────────────────────────────────────────────────────────────
const PROD = '66666666-6666-6666-6666-666666666666';
const PROD2 = '77777777-7777-7777-7777-777777777777';
const VAR = '88888888-8888-8888-8888-888888888888';

const liveProduct = (over = {}) => ({
    id: PROD, shop_id: SHOP, name: 'Lawn Two Piece', name_bn: 'লন টু পিস',
    price: '1650.00', quantity: 5, track_quantity: true, in_stock: true,
    is_active: true, category: 'Two Piece',
    ...over,
});

const psRow = (over = {}) => ({
    id: IID,
    shop_id: SHOP,
    customer_channel_id: PSID,
    meta_channel_id: META,
    conversation_id: CONV,
    kind: 'PRODUCT_SELECTION',
    bound_entity_type: 'product',
    bound_entity_id: PROD,
    bound_context_version: 'cat:v1:deadbeef',
    options: [
        { option_id: 'select:1', operation_id: 'select:1', title: 'Lawn Two Piece', product_id: PROD, variant_id: null, quantity: null },
        { option_id: 'select:2', operation_id: 'select:2', title: 'Jamdani', product_id: PROD2, variant_id: VAR, quantity: null },
        { option_id: 'product.info', operation_id: 'product.info', title: 'তথ্য দেখুন' },
        { option_id: 'variant.info', operation_id: 'variant.info', title: 'ভ্যারিয়েন্ট' },
    ],
    language: 'bn',
    status: 'SENT',
    expires_at: new Date(Date.now() + 60 * 60 * 1000),
    ...over,
});

const psScope = {
    shopId: SHOP, customerChannelId: PSID, metaChannelId: META, conversationId: CONV,
    mutationsAllowed: false,
};

describe('PRODUCT_SELECTION — proposal creation (catalog data as row DATA)', () => {
    beforeEach(() => {
        Product.findAll.mockResolvedValue([
            liveProduct(),
            { id: PROD2, shop_id: SHOP, name: 'Jamdani', name_bn: null, price: '2400.00', quantity: 0, track_quantity: true, in_stock: true, is_active: true, category: null },
        ]);
        ProductVariant.findAll.mockResolvedValue([{ id: VAR, product_id: PROD2 }]);
        Model.create.mockResolvedValue({ id: IID });
        OrderSessionService.getActiveSession.mockResolvedValue(null);
    });

    test('renders positional select:N options from validated catalog rows and binds product data to the row', async () => {
        const proposal = await interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, metaChannelId: META, conversationId: CONV,
            kind: 'PRODUCT_SELECTION', language: 'bn',
            options: [
                { product_id: PROD, title: 'Lawn Two Piece' },
                { product_id: PROD2, variant_id: VAR, title: 'Jamdani' },
                { option_id: 'product.info' },
            ],
        });
        expect(proposal.options.map((o) => o.option_id)).toEqual(['select:1', 'select:2', 'product.info']);
        expect(proposal.options[0].payload).toBe(contract.buildPayload(IID, 'select:1'));
        expect(proposal.expiresAt - Date.now()).toBeLessThanOrEqual(contract.TTL_MS.PRODUCT_SELECTION);

        const stored = Model.create.mock.calls[0][0];
        expect(stored.kind).toBe('PRODUCT_SELECTION');
        expect(stored.options[0].product_id).toBe(PROD);   // DATA on the row, never authority
        expect(stored.bound_entity_type).toBe('product');
        expect(stored.bound_entity_id).toBe(String(PROD)); // primary = first bound slot
        expect(String(stored.bound_context_version)).toMatch(/^cat:v1:[0-9a-f]{32}$/);
        expect(stored.allowed_operation_ids).toEqual(contract.KIND_OPERATIONS.PRODUCT_SELECTION);
    });

    test('cross-tenant product ids reject the WHOLE proposal (tenant isolation at create)', async () => {
        Product.findAll.mockResolvedValue([liveProduct()]); // foreign shop's PROD2 missing from the shop-scoped read
        const proposal = await interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, conversationId: CONV,
            kind: 'PRODUCT_SELECTION', language: 'bn',
            options: [
                { product_id: PROD, title: 'Lawn Two Piece' },
                { product_id: PROD2, title: 'Stolen From Another Shop' },
            ],
        });
        expect(proposal).toBeNull();
        expect(Model.create).not.toHaveBeenCalled();
        // shop-scoped validation query — the payload never carries ids
        expect(Product.findAll.mock.calls[0][0].where.shop_id).toBe(SHOP);
    });

    test('variant ids must belong to their slot product (product-validated variant join)', async () => {
        ProductVariant.findAll.mockResolvedValue([{ id: VAR, product_id: PROD }]); // belongs to the WRONG product
        const proposal = await interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, conversationId: CONV,
            kind: 'PRODUCT_SELECTION', language: 'bn',
            options: [{ product_id: PROD2, variant_id: VAR, title: 'Jamdani (Red)' }],
        });
        expect(proposal).toBeNull();
        expect(Model.create).not.toHaveBeenCalled();
    });

    // ── Batch 3 / Lane B3: the variant set is part of the offer (§9/A2) ──────
    test('B3: the cat:v1 offer digest FOLLOWS the variant set — different variant ids on one product change the version; product-only slots keep the exact deployed part string (byte-stable, A3)', async () => {
        Model.create.mockResolvedValue({ id: IID });
        const VAR2 = '99998888-8888-8888-8888-888888888888';
        ProductVariant.findAll.mockResolvedValue([
            { id: VAR, product_id: PROD2 }, { id: VAR2, product_id: PROD2 },
        ]);
        const create = (options) => interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, metaChannelId: META, conversationId: CONV,
            kind: 'PRODUCT_SELECTION', language: 'bn', options,
        });

        await create([{ product_id: PROD2, variant_id: VAR, title: 'Size M' }]);
        const d1 = Model.create.mock.calls[0][0].bound_context_version;
        await create([{ product_id: PROD2, variant_id: VAR2, title: 'Size L' }]);
        const d2 = Model.create.mock.calls[1][0].bound_context_version;
        await create([{ product_id: PROD2, title: 'Jamdani' }]);
        const d3 = Model.create.mock.calls[2][0].bound_context_version;

        expect(d1).toMatch(/^cat:v1:[0-9a-f]{32}$/);
        expect(d2).toMatch(/^cat:v1:[0-9a-f]{32}$/);
        expect(d1).not.toBe(d2); // variant-set change is offer-staleness evidence
        // The product-only digest equals the PRE-Batch-3 formula exactly
        // (sha256 over `${id}:${price}:${quantity}` — deployed rows' context
        // versions remain reproducible; no legacy row re-derives).
        const digest = (parts) => `cat:v1:${require('crypto').createHash('sha256').update(parts).digest('hex').slice(0, 32)}`;
        expect(d3).toBe(digest(`${PROD2}:2400.00:0`));
    });

    test('B3: variant slot titles are capped to the Meta 20-char limit in the stored row (contract slice, not caller trust)', async () => {
        Model.create.mockResolvedValue({ id: IID });
        await interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, metaChannelId: META, conversationId: CONV,
            kind: 'PRODUCT_SELECTION', language: 'bn',
            options: [{ product_id: PROD2, variant_id: VAR, title: 'Chikan Work Pure Silk Saree Extra Long' }],
        });
        const stored = Model.create.mock.calls[0][0];
        expect(stored.options[0].title.length).toBeLessThanOrEqual(20);
        expect(stored.options[0].variant_id).toBe(VAR);
    });

    test('catalog-less rows are refused; legacy kinds ignore `options` byte-identically', async () => {
        expect(await interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, conversationId: CONV, kind: 'PRODUCT_SELECTION',
        })).toBeNull();

        Model.create.mockResolvedValue({ id: IID });
        await interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, metaChannelId: META, conversationId: CONV,
            kind: 'CLARIFY_NEEDS', language: 'bn',
            options: [{ product_id: PROD, title: 'must be ignored' }], // ignored for legacy kinds
        });
        const legacy = Model.create.mock.calls[0][0];
        expect(legacy.options).toEqual(contract.optionsForKind('CLARIFY_NEEDS', 'bn'));
        expect(legacy.bound_entity_type).toBeNull();
        expect(legacy.bound_context_version).toBeNull();
    });

    test('a second PRODUCT_SELECTION proposal supersedes the first (one live kind per conversation)', async () => {
        await interactions.createProposal({
            shopId: SHOP, customerChannelId: PSID, conversationId: CONV,
            kind: 'PRODUCT_SELECTION', language: 'bn',
            options: [{ product_id: PROD, title: 'Lawn Two Piece' }],
        });
        expect(Model.update).toHaveBeenCalledWith(
            expect.objectContaining({ status: 'SUPERSEDED' }),
            expect.objectContaining({ where: expect.objectContaining({ kind: 'PRODUCT_SELECTION', conversation_id: CONV }) }),
        );
    });
});

describe('PRODUCT_SELECTION — resolveInteraction (selection, never a purchase)', () => {
    beforeEach(() => {
        PilotFeatures.isInteractionChoicesEnabled.mockResolvedValue(true);
        Model.update.mockResolvedValue([1]);
        OrderSessionService.getActiveSession.mockResolvedValue(null);
        Product.findOne.mockResolvedValue(liveProduct());
    });

    test('select:1 tap records the choice from the ROW (payload carries no id) and answers with LIVE facts, zero mutations', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:1'), ...psScope,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.selection_recorded).toBe(true);
        expect(res.meta.selection).toEqual({ product_id: PROD, variant_id: null, quantity: null, title: 'Lawn Two Piece' });
        expect(res.response).toContain('লন টু পিস');   // live DB name, not just the offer title
        expect(res.response).toContain('৳1650');       // live price rendered
        // live re-read scoped to the ROW's shop — the sole authority
        expect(Product.findOne).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: PROD, shop_id: SHOP } }),
        );
        // NO mutation: nothing touched the order machine at all
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
        expect(OrderSessionService.cancelSession).not.toHaveBeenCalled();
        expect(OrderSessionService.resumeSession).not.toHaveBeenCalled();
        expect(escalateToHuman).not.toHaveBeenCalled();
    });

    test('a session at SELECTING_PRODUCT receives the choice via the EXISTING step machine (typed-number equivalent)', async () => {
        const selectingSession = {
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'SELECTING_PRODUCT',
            step_data: { product_candidates: [{ id: PROD }, { id: PROD2 }] },
        };
        Model.findByPk.mockResolvedValue(psRow({
            bound_entity_type: 'order_session', bound_entity_id: SID,
            bound_context_version: 'SELECTING_PRODUCT:',
            // OT-03 pin: product-level slot — select:1 stays byte-identical.
            options: [
                { option_id: 'select:1', operation_id: 'select:1', title: 'Lawn Two Piece', product_id: PROD, variant_id: null, quantity: null },
                { option_id: 'select:2', operation_id: 'select:2', title: 'Jamdani', product_id: PROD2, variant_id: VAR, quantity: null },
            ],
        }));
        OrderSessionService.getSessionForInteraction.mockResolvedValue(selectingSession);
        OrderSessionService.getActiveSession.mockResolvedValue(selectingSession);
        Product.findOne.mockImplementation(({ where }) => Promise.resolve(where.id === PROD
            ? liveProduct()
            : { ...liveProduct(), id: PROD2, name: 'Jamdani', name_bn: null, price: '2400.00' }));
        OrderSessionService.processStep.mockResolvedValue({ prompt: 'কয়টা নিবেন?', current_step: 'COLLECTING_QUANTITY' });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:1'), ...psScope, mutationsAllowed: true,
        });
        expect(res.resolved).toBe(true);
        expect(res.response).toBe('কয়টা নিবেন?');
        expect(OrderSessionService.processStep).toHaveBeenCalledWith(
            SID, SHOP, '1', null,
            { mutationsAllowed: true, conversationId: CONV, traceId: null },
        );
        // OT-03 byte-identity: a slot WITHOUT variant_id never enters the
        // variant revalidation/binding path at all.
        expect(OrderSessionService.bindVariant).not.toHaveBeenCalled();
        expect(ProductVariant.findOne).not.toHaveBeenCalled();
    });

    // ── Batch 2 / OT-03: variant selection collected into the session cart ───
    const liveVariant = (over = {}) => ({
        id: VAR, product_id: PROD2, option_name: 'Size', option_value: 'Red',
        quantity: 3, price: null, is_active: true, ...over,
    });

    test('OT-03 variant slot at SELECTING_PRODUCT advances the machine AND binds the variant', async () => {
        const selectingSession = {
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'SELECTING_PRODUCT',
            step_data: { product_candidates: [{ id: PROD }, { id: PROD2 }] },
        };
        Model.findByPk.mockResolvedValue(psRow({
            bound_entity_type: 'order_session', bound_entity_id: SID,
            bound_context_version: 'SELECTING_PRODUCT:',
        }));
        OrderSessionService.getSessionForInteraction.mockResolvedValue(selectingSession);
        OrderSessionService.getActiveSession.mockResolvedValue(selectingSession);
        Product.findOne.mockImplementation(({ where }) => Promise.resolve(where.id === PROD
            ? liveProduct()
            : { ...liveProduct(), id: PROD2, name: 'Jamdani', name_bn: null, price: '2400.00' }));
        ProductVariant.findOne.mockResolvedValue(liveVariant());
        OrderSessionService.processStep.mockResolvedValue({ prompt: 'কয়টা নিবেন?', current_step: 'COLLECTING_QUANTITY' });
        OrderSessionService.bindVariant.mockResolvedValue({
            bound: true, target: 'product_info', current_step: 'COLLECTING_QUANTITY', variant_label: 'Red',
        });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:2'), ...psScope, mutationsAllowed: true,
        });
        expect(res.resolved).toBe(true);
        expect(res.response).toBe('কয়টা নিবেন?\n\nভ্যারিয়েন্ট: “Red” ✅');
        expect(res.meta.variant_bound).toBe(true);
        expect(OrderSessionService.processStep).toHaveBeenCalledWith(
            SID, SHOP, '2', null,
            { mutationsAllowed: true, conversationId: CONV, traceId: null },
        );
        // the bind forwards the VERIFIED inbound scope + the caller's
        // mutationsAllowed — never a new mutation class, never a bypass.
        expect(OrderSessionService.bindVariant).toHaveBeenCalledWith(
            expect.objectContaining({ id: SID }), PROD2, String(VAR),
            expect.objectContaining({
                shopId: SHOP, customerChannelId: PSID, metaChannelId: META,
                mutationsAllowed: true, variant: expect.objectContaining({ label: 'Red' }),
            }),
        );
    });

    test('OT-03 foreign/inactive/deleted variant → honest copy, nothing bound, machine NOT advanced', async () => {
        const selectingSession = {
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'SELECTING_PRODUCT',
            step_data: { product_candidates: [{ id: PROD }, { id: PROD2 }] },
        };
        Model.findByPk.mockResolvedValue(psRow());
        OrderSessionService.getActiveSession.mockResolvedValue(selectingSession);
        Product.findOne.mockImplementation(({ where }) => Promise.resolve(where.id === PROD
            ? liveProduct()
            : { ...liveProduct(), id: PROD2, name: 'Jamdani', name_bn: null, price: '2400.00' }));
        ProductVariant.findOne.mockResolvedValue(null); // deleted / deactivated / reassigned away

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:2'), ...psScope, mutationsAllowed: true,
        });
        expect(res.resolved).toBe(true); // the tap is consumed — the choice was honest, not failed
        expect(res.meta.selection_variant_unavailable).toBe(true);
        expect(res.meta.selection.variant_id).toBe(VAR); // intent still recorded for the read-back
        expect(res.response).toMatch(/নেই|no longer available/i);
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
        expect(OrderSessionService.bindVariant).not.toHaveBeenCalled();
    });

    test('OT-03 variant out of stock at tap time → honest copy, NOT bound (snapshot never trusted)', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        Product.findOne.mockImplementation(({ where }) => Promise.resolve(where.id === PROD
            ? liveProduct()
            : { ...liveProduct(), id: PROD2, name: 'Jamdani', name_bn: null, price: '2400.00' })); // track_quantity true
        ProductVariant.findOne.mockResolvedValue(liveVariant({ quantity: 0 }));

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:2'), ...psScope,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.selection_variant_out_of_stock).toBe(true);
        expect(res.response).toMatch(/স্টকে নেই|out of stock/i);
        expect(OrderSessionService.bindVariant).not.toHaveBeenCalled();
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('OT-03 variant + active session at a later step binds the cart line without advancing the machine', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        Product.findOne.mockImplementation(({ where }) => Promise.resolve(where.id === PROD
            ? liveProduct()
            : { ...liveProduct(), id: PROD2, name: 'Jamdani', name_bn: null, price: '2400.00' }));
        ProductVariant.findOne.mockResolvedValue(liveVariant({ price: '1750.00' }));
        OrderSessionService.getActiveSession.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'ADD_MORE',
            step_data: { cart: [{ product_id: PROD2, name: 'Jamdani', price: 2400, quantity: 1 }] },
        });
        OrderSessionService.bindVariant.mockResolvedValue({
            bound: true, target: 'cart', line_index: 0, current_step: 'ADD_MORE', variant_label: 'Red',
        });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:2'), ...psScope,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.variant_bound).toBe(true);
        expect(res.response).toContain('Red');
        expect(res.response).toContain('Jamdani');
        // the machine's step never moves on this tap — only the pending cart does
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
        expect(OrderSessionService.bindVariant).toHaveBeenCalledWith(
            expect.objectContaining({ id: SID }), PROD2, String(VAR),
            expect.objectContaining({ mutationsAllowed: false, customerChannelId: PSID, metaChannelId: META }),
        );
    });

    // Batch 3 (Lane B3) no-half-bind: the REAL bindVariant fails closed when the
    // mutation gate denies it (order-session-standalone.js authorizeSessionMutation
    // throws EDIT_PREORDER_CART → catch → { bound:false }). A variant-slot tap
    // under mutations OFF must therefore record intent ONLY and never claim a
    // bind — the customer is still on the same offer, nothing is half-written.
    test('OT-03 variant tap while the cart gate DENIES the bind → intent recorded, variant NOT bound, machine NOT advanced', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        Product.findOne.mockImplementation(({ where }) => Promise.resolve(where.id === PROD
            ? liveProduct()
            : { ...liveProduct(), id: PROD2, name: 'Jamdani', name_bn: null, price: '2400.00' }));
        ProductVariant.findOne.mockResolvedValue(liveVariant());
        OrderSessionService.getActiveSession.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'ADD_MORE',
            step_data: { cart: [{ product_id: PROD2, name: 'Jamdani', price: 2400, quantity: 1 }] },
        });
        // bindVariant fails closed (denied / no match) — the exact contract of the
        // gated cart edit under mutationsAllowed=false.
        OrderSessionService.bindVariant.mockResolvedValue({ bound: false, reason: 'bind_denied' });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:2'), ...psScope, mutationsAllowed: false,
        });

        expect(res.resolved).toBe(true);
        expect(res.meta.variant_bound).toBeUndefined(); // never claims a bind that failed
        expect(res.meta.selection_recorded).toBe(true); // the intent is still captured
        expect(res.meta.selection).toMatchObject({ product_id: PROD2, variant_id: VAR });
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
        // the offer is untouched — the customer can pick another slot or type.
        expect(res.response).toMatch(/পণ্য|picked|order/i);
    });

    // B3/A2 (this lane): the REAL denial shape. authorizeSessionMutation THROWS
    // 'Action Gate denied EDIT_PREORDER_CART: <reason>' (order-session-standalone
    // .service.js:452) — bindVariant propagates it, handleSelectionTap catches at
    // interactions.service.js:630-635 → {bound:false, reason:'bind_denied'}. Pin
    // the FULL customer-visible honesty of that posture: exact bn copy, zero
    // cart/order language, intent carried for the order_flow mirror.
    test('B3/A2 denial via THROW (kill-switch OFF): variant tap with an active cart → honest intent-only bn copy, no bind claim', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        Product.findOne.mockImplementation(({ where }) => Promise.resolve(where.id === PROD
            ? liveProduct()
            : { ...liveProduct(), id: PROD2, name: 'Jamdani', name_bn: null, price: '2400.00' }));
        ProductVariant.findOne.mockResolvedValue(liveVariant());
        OrderSessionService.getActiveSession.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'ADD_MORE',
            step_data: { cart: [{ product_id: PROD2, name: 'Jamdani', price: 2400, quantity: 1 }] },
        });
        OrderSessionService.bindVariant.mockRejectedValue(
            new Error('Action Gate denied EDIT_PREORDER_CART: runtime_kill_switch_enabled'),
        );

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:2'), ...psScope,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.selection_recorded).toBe(true);
        expect(res.meta.variant_bound).toBeUndefined();
        expect(res.meta.selection).toEqual({ product_id: PROD2, variant_id: VAR, quantity: null, title: 'Jamdani' });
        // Exact truthful acknowledgment (bn): pick noted, LIVE facts, typed-order
        // invite — and NOTHING asserting the variant entered a cart or an order.
        expect(res.response).toContain('“Jamdani” বেছেছেন ✅');
        expect(res.response).toContain('দাম: ৳2400');
        expect(res.response).toContain('আপনার বেছে নেওয়া ভ্যারিয়েন্টটি দেখা হচ্ছে');
        expect(res.response).toContain('অর্ডার করতে চাইলে “অর্ডার করব” লিখুন');
        expect(res.response).not.toMatch(/কার্টে যুক্ত|অর্ডারে যুক্ত|added to your (?:order|cart)|set on your cart/);
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    // B3/A2: the same posture for an English conversation — exact en copy pinned.
    test('B3/A2 no session + kill-switch OFF: en intent-only copy says "picked" + "with the variant you selected" — never a cart claim', async () => {
        Model.findByPk.mockResolvedValue(psRow({ language: 'en' }));
        Product.findOne.mockImplementation(({ where }) => Promise.resolve(where.id === PROD
            ? liveProduct()
            : { ...liveProduct(), id: PROD2, name: 'Jamdani', name_bn: null, price: '2400.00' }));
        ProductVariant.findOne.mockResolvedValue(liveVariant());
        OrderSessionService.getActiveSession.mockResolvedValue(null);

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:2'), ...psScope,
        });
        expect(res.meta.selection_recorded).toBe(true);
        expect(res.response).toContain('You picked “Jamdani” ✅');
        expect(res.response).toContain('with the variant you selected');
        expect(res.response).toContain('Say “order it” when you want to place it');
        expect(res.response).not.toMatch(/added to your (?:order|cart)|set on your cart|cart/);
        expect(OrderSessionService.bindVariant).not.toHaveBeenCalled();
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    // B3/A2: picker-step denial — the machine advances (session row only), the
    // denied bind adds NO variant note to the reply, mutationsAllowed forwarded.
    test('B3/A2 denial at SELECTING_PRODUCT: step prompt byte-identical to a product-only tap, variant note suppressed, mutationsAllowed:false forwarded', async () => {
        const selectingSession = {
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'SELECTING_PRODUCT',
            step_data: { product_candidates: [{ id: PROD }, { id: PROD2 }] },
        };
        Model.findByPk.mockResolvedValue(psRow({
            bound_entity_type: 'order_session', bound_entity_id: SID,
            bound_context_version: 'SELECTING_PRODUCT:',
        }));
        OrderSessionService.getSessionForInteraction.mockResolvedValue(selectingSession);
        OrderSessionService.getActiveSession.mockResolvedValue(selectingSession);
        Product.findOne.mockImplementation(({ where }) => Promise.resolve(where.id === PROD
            ? liveProduct()
            : { ...liveProduct(), id: PROD2, name: 'Jamdani', name_bn: null, price: '2400.00' }));
        ProductVariant.findOne.mockResolvedValue(liveVariant());
        OrderSessionService.processStep.mockResolvedValue({ prompt: 'কয়টা নিবেন?', current_step: 'COLLECTING_QUANTITY' });
        OrderSessionService.bindVariant.mockRejectedValue(
            new Error('Action Gate denied EDIT_PREORDER_CART: runtime_kill_switch_enabled'),
        );

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:2'), ...psScope,
        });
        // Exactly the machine's prompt — the bound-only “ভ্যারিয়েন্ট: … ✅” note is
        // suppressed because bound.bound is false (interactions.service.js:650-656).
        expect(res.response).toBe('কয়টা নিবেন?');
        expect(res.meta.variant_bound).toBeUndefined();
        expect(res.meta.selection.variant_id).toBe(VAR);
        expect(OrderSessionService.processStep).toHaveBeenCalledWith(
            SID, SHOP, '2', null,
            { mutationsAllowed: false, conversationId: CONV, traceId: null },
        );
        expect(OrderSessionService.bindVariant).toHaveBeenCalledWith(
            expect.objectContaining({ id: SID }), PROD2, String(VAR),
            expect.objectContaining({ mutationsAllowed: false }),
        );
    });

    test('OT-03 no session → intent-only reply; meta.selection carries variant_id for the order_flow mirror', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        Product.findOne.mockImplementation(({ where }) => Promise.resolve(where.id === PROD
            ? liveProduct()
            : { ...liveProduct(), id: PROD2, name: 'Jamdani', name_bn: null, price: '2400.00' }));
        ProductVariant.findOne.mockResolvedValue(liveVariant());
        OrderSessionService.getActiveSession.mockResolvedValue(null);

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:2'), ...psScope,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.selection_recorded).toBe(true);
        expect(res.meta.selection).toEqual({ product_id: PROD2, variant_id: VAR, quantity: null, title: 'Jamdani' });
        expect(OrderSessionService.bindVariant).not.toHaveBeenCalled();
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('a session NOT awaiting a pick (capture/summary step) is never fed the tap — intent recorded only', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        OrderSessionService.getActiveSession.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'COLLECTING_ADDRESS', step_data: {},
        });
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:1'), ...psScope,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.selection_recorded).toBe(true);
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('tapped product deactivated since the offer → honest unavailable copy, consumed with no mutation', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        Product.findOne.mockResolvedValue(null); // missing/soft-deleted/inactive fails closed
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:1'), ...psScope,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.selection_unavailable).toBe(true);
        expect(res.response).toMatch(/নেই|no longer/i);
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('duplicate tap is exactly-once: the replay claims nothing and re-dispatches nothing', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        const payload = contract.buildPayload(IID, 'select:1');
        const first = await interactions.resolveInteraction({ payload, ...psScope });
        expect(first.resolved).toBe(true);

        Model.update.mockResolvedValue([0]); // CAS: someone already claimed it
        const second = await interactions.resolveInteraction({ payload, ...psScope });
        expect(second).toMatchObject({ resolved: false, code: 'INTERACTION_ALREADY_HANDLED' });
        expect(Product.findOne).toHaveBeenCalledTimes(1); // dispatch ran exactly once
    });

    test('expired selection self-heals and dispatches nothing', async () => {
        Model.findByPk.mockResolvedValue(psRow({ expires_at: new Date(Date.now() - 1000) }));
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:1'), ...psScope,
        });
        expect(res.code).toBe('INTERACTION_EXPIRED');
        expect(Product.findOne).not.toHaveBeenCalled();
    });

    test('foreign shop scope is rejected before any catalog read (row, not payload, is the authority)', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:1'), ...psScope,
            shopId: '99999999-9999-9999-9999-999999999999',
        });
        expect(res.code).toBe('INTERACTION_SCOPE_SHOP');
        expect(Product.findOne).not.toHaveBeenCalled();
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('option not on the row is rejected; select:14 parses in the registry but is never offered', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:4'), ...psScope,
        });
        expect(res.code).toBe('INTERACTION_OPTION_UNKNOWN');
    });

    test('kill switch OFF at the dispatch boundary rolls the selection back to live', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        PilotFeatures.isInteractionChoicesEnabled
            .mockResolvedValueOnce(true)   // worker preflight
            .mockResolvedValueOnce(false); // authoritative re-read at dispatch
        expect(await PilotFeatures.isInteractionChoicesEnabled(SHOP)).toBe(true); // worker sees ON
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'select:1'), ...psScope,
        });
        expect(res.code).toBe('INTERACTION_CHOICES_DISABLED');
        expect(Model.update).toHaveBeenCalledWith(
            expect.objectContaining({ status: 'SENT' }),
            expect.objectContaining({ where: expect.objectContaining({ id: IID, status: 'EXECUTING' }) }),
        );
        expect(Product.findOne).not.toHaveBeenCalled();
    });

    test('product.info returns grounded LIVE text with zero mutation', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'product.info'), ...psScope,
        });
        expect(res.resolved).toBe(true);
        expect(res.meta.selection_read).toBe(true);
        expect(res.response).toContain('৳1650');
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('variant.info lists LIVE variants and says so honestly when none exist', async () => {
        Model.findByPk.mockResolvedValue(psRow());
        ProductVariant.findAll.mockResolvedValue([
            { option_value: 'Red', price: '1750.00', quantity: 2 },
            { option_value: 'Blue', price: null, quantity: 0 },
        ]);
        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'variant.info'), ...psScope,
        });
        expect(res.response).toContain('Red');
        expect(res.response).toContain('৳1750');

        ProductVariant.findAll.mockResolvedValue([]);
        Model.findByPk.mockResolvedValue(psRow());
        const none = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'variant.info'), ...psScope,
        });
        expect(none.response).toMatch(/ভ্যারিয়েন্ট|variant/i);
    });
});

describe('PRODUCT_SELECTION — numbered equivalence + resolved-selection read-back', () => {
    test('a bare number maps POSITIONALLY onto the live PRODUCT_SELECTION row (select:n)', async () => {
        Model.findAll.mockResolvedValue([psRow({ status: 'SENT' })]);
        const payload = await interactions.findNumberedLivePayload({
            shopId: SHOP, conversationId: CONV, number: '2',
        });
        expect(payload).toBe(contract.buildPayload(IID, 'select:2'));
    });

    // Review finding 3: D5 must read the CURRENT session step, not the row's
    // authoring-time version — a picker row left SENT while the customer typed
    // a product name (session now at COLLECTING_QUANTITY) must not swallow the
    // quantity digit.
    test('a stale picker row does not hijack a digit once the session moved to a capture step (current-time D5)', async () => {
        Model.findAll.mockResolvedValue([psRow({ status: 'SENT', bound_context_version: 'SELECTING_PRODUCT:', bound_entity_type: 'order_session', bound_entity_id: SID })]);
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'COLLECTING_QUANTITY', step_data: {},
        });
        const payload = await interactions.findNumberedLivePayload({
            shopId: SHOP, conversationId: CONV, number: '2',
        });
        expect(payload).toBeNull();

        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'SELECTING_PRODUCT', step_data: {},
        });
        const live = await interactions.findNumberedLivePayload({
            shopId: SHOP, conversationId: CONV, number: '2',
        });
        expect(live).toBe(contract.buildPayload(IID, 'select:2'));
    });

    // Review finding 3 (product-bound variant): a live DISCOVERY offer must
    // also fall through while the customer's active session is on a capture
    // step — the digit is a field answer there, not a picker choice.
    test('a product-bound offer cannot hijack a digit while the active session is in a capture step', async () => {
        Model.findAll.mockResolvedValue([psRow({ status: 'SENT' })]); // bound_entity_type: 'product'
        OrderSessionService.getActiveSession.mockResolvedValue({ id: SID, current_step: 'COLLECTING_NOTES' });
        expect(await interactions.findNumberedLivePayload({
            shopId: SHOP, conversationId: CONV, number: '2',
        })).toBeNull();

        OrderSessionService.getActiveSession.mockResolvedValue(null);
        expect(await interactions.findNumberedLivePayload({
            shopId: SHOP, conversationId: CONV, number: '2',
        })).toBe(contract.buildPayload(IID, 'select:2'));
    });

    test('getResolvedSelection reads the latest CONSUMED selection from the ROW', async () => {
        Model.findOne.mockResolvedValue({
            id: IID,
            options: [{ option_id: 'select:2', operation_id: 'select:2', title: 'Jamdani', product_id: PROD2, variant_id: VAR, quantity: null }],
            resolution: { option_id: 'select:2', resolved_at: new Date().toISOString() },
        });
        const sel = await interactions.getResolvedSelection({ shopId: SHOP, conversationId: CONV });
        expect(sel).toMatchObject({ product_id: PROD2, variant_id: VAR, title: 'Jamdani', interactionId: IID });
        expect(Model.findOne).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ shop_id: SHOP, conversation_id: CONV, kind: 'PRODUCT_SELECTION', status: 'CONSUMED' }),
        }));
    });

    test('getResolvedSelection is null for no row, non-select options, and stale resolutions', async () => {
        Model.findOne.mockResolvedValue(null);
        expect(await interactions.getResolvedSelection({ shopId: SHOP, conversationId: CONV })).toBeNull();

        Model.findOne.mockResolvedValue({
            id: IID, options: [{ option_id: 'select:1', product_id: PROD, title: 'x' }],
            resolution: { option_id: 'support.human' },
        });
        expect(await interactions.getResolvedSelection({ shopId: SHOP, conversationId: CONV })).toBeNull();

        Model.findOne.mockResolvedValue({
            id: IID, options: [{ option_id: 'select:1', product_id: PROD, title: 'x' }],
            resolution: { option_id: 'select:1', resolved_at: new Date(Date.now() - 2 * contract.TTL_MS.PRODUCT_SELECTION).toISOString() },
        });
        expect(await interactions.getResolvedSelection({ shopId: SHOP, conversationId: CONV })).toBeNull();
    });
});

describe('checkout.continue — contextual-commerce §9 Continue ≠ Confirm', () => {
    const continueRow = (version = 'ADD_MORE:') => liveRow({
        bound_context_version: version,
        options: [
            { option_id: 'checkout.continue', operation_id: 'checkout.continue', title: 'চেকআউট করুন' },
            { option_id: 'checkout.change', operation_id: 'checkout.change', title: 'পরিবর্তন' },
            { option_id: 'checkout.cancel', operation_id: 'checkout.cancel', title: 'বাতিল করুন' },
        ],
    });

    test('at ADD_MORE feeds the canonical typed equivalent "done" to the EXISTING machine', async () => {
        Model.findByPk.mockResolvedValue(continueRow());
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'ADD_MORE', step_data: {},
        });
        OrderSessionService.processStep.mockResolvedValue({ prompt: 'আপনার নাম কী?', current_step: 'COLLECTING_NAME' });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.continue'), ...scope,
        });

        expect(res.resolved).toBe(true);
        expect(OrderSessionService.processStep).toHaveBeenCalledWith(
            SID, SHOP, 'done', null, expect.objectContaining({ mutationsAllowed: true }),
        );
        expect(res.meta.continued).toBe(true);
        expect(res.meta.step).toBe('COLLECTING_NAME');
    });

    test('at a capture step it is an honest no-op — "done" is NEVER fed into a name/phone field', async () => {
        // Version-matched row so the kernel's stale-context fence passes and the
        // DISPATCH-level step guard is what this test exercises (defense in depth).
        Model.findByPk.mockResolvedValue(continueRow('COLLECTING_NAME:'));
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'COLLECTING_NAME', step_data: {},
        });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.continue'), ...scope,
        });

        expect(res.resolved).toBe(true);
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
        expect(res.response).toContain('চালিয়ে যাওয়ার মতো কিছু নেই');
    });

    test('a stale continue tap (session moved on) rejects with no machine call', async () => {
        Model.findByPk.mockResolvedValue(continueRow()); // bound ADD_MORE:
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'COLLECTING_NAME', step_data: {},
        });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.continue'), ...scope,
        });

        expect(res.resolved).toBe(false);
        expect(res.code).toBe('INTERACTION_STALE_CONTEXT');
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });
});

describe('checkout.add_more — incomplete-checkout "add another product" (interaction/1.1.0)', () => {
    const addMoreRow = (version = 'ADD_MORE:') => liveRow({
        bound_context_version: version,
        options: [
            { option_id: 'checkout.continue', operation_id: 'checkout.continue', title: 'চেকআউট করুন' },
            { option_id: 'checkout.add_more', operation_id: 'checkout.add_more', title: 'আরও পণ্য যোগ করুন' },
            { option_id: 'checkout.change', operation_id: 'checkout.change', title: 'পরিবর্তন' },
            { option_id: 'checkout.cancel', operation_id: 'checkout.cancel', title: 'বাতিল করুন' },
        ],
    });

    test('at ADD_MORE feeds the canonical typed equivalent "add" to the EXISTING machine', async () => {
        Model.findByPk.mockResolvedValue(addMoreRow());
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'ADD_MORE', step_data: {},
        });
        OrderSessionService.processStep.mockResolvedValue({ prompt: 'কোন পণ্য?', current_step: 'ADDING_PRODUCT' });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.add_more'), ...scope,
        });

        expect(res.resolved).toBe(true);
        expect(OrderSessionService.processStep).toHaveBeenCalledWith(
            SID, SHOP, 'add', null, expect.objectContaining({ mutationsAllowed: true }),
        );
        expect(res.meta.add_more).toBe(true);
        expect(res.meta.step).toBe('ADDING_PRODUCT');
    });

    test('at a capture step it is an honest no-op — "add" is NEVER fed into a name/phone field', async () => {
        Model.findByPk.mockResolvedValue(addMoreRow('COLLECTING_NAME:'));
        OrderSessionService.getSessionForInteraction.mockResolvedValue({
            id: SID, shop_id: SHOP, status: 'ACTIVE', current_step: 'COLLECTING_NAME', step_data: {},
        });

        const res = await interactions.resolveInteraction({
            payload: contract.buildPayload(IID, 'checkout.add_more'), ...scope,
        });

        expect(res.resolved).toBe(true);
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
        expect(res.response).toBeTruthy();
    });
});
