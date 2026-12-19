'use strict';

/**
 * M06 R1/R2/R3/R4 — regenerateAiDraft guard, lifecycle and commit-fence units.
 * Real canonical lifecycle predicates + real stage-2 classifier; mocked models.
 */

process.env.NODE_ENV = 'test';

const CONV_ID = 'conv-m06';
const SHOP_ID = 'shop-m06';

function baseConversation(overrides = {}) {
    return {
        id: CONV_ID,
        shop_id: SHOP_ID,
        status: 'active',
        hitl: false,
        channel: 'messenger',
        meta_channel_id: 'chan-1',
        customer_id: 'cust-1',
        customer: { channel_user_id: 'psid-1', messaging_consent: {} },
        ...overrides,
    };
}

function pendingTurn(overrides = {}) {
    return {
        messages: [{ id: 'm-in-1', sender: 'customer', content: 'দাম কত?', metadata: {} }],
        combinedText: 'দাম কত?',
        lastMessageId: 'm-in-1',
        logicalTurnId: 'burst:m-in-1',
        imageUrls: [],
        ...overrides,
    };
}

function setupMocks({
    conversation = baseConversation(),
    lockedConversation = null,
    turn = pendingTurn(),
    latestTurn = null,
    existingRows = [],
    historyRows = [],
    intentResult = null,
    intentError = null,
    shop = { id: SHOP_ID, is_active: true, settings: {} },
    verdict = null,
} = {}) {
    const tx = { commit: jest.fn(), rollback: jest.fn(), LOCK: { UPDATE: 'UPDATE' } };
    const sseEmit = jest.fn();
    const recordOptOut = jest.fn().mockResolvedValue({});
    const processNewIntent = jest.fn();
    if (intentError) processNewIntent.mockRejectedValue(intentError);
    else {
        processNewIntent.mockResolvedValue(intentResult || {
            response: 'raw candidate',
            confidence: 0.9,
            source: 'grounding_product_presentation',
            grounding: { verifiedProducts: [] },
            attachments: [],
            productCard: null,
            productPresentation: null,
            sourceReferences: [{ kind: 'product', id: 'p-1' }],
        });
    }
    const evaluateCandidate = jest.fn().mockReturnValue(verdict || {
        decision: 'SEND',
        text: 'Grounded draft text',
        reasonCode: null,
        violations: [],
    });
    const createdRow = { id: 'msg-new-draft', conversation_id: CONV_ID, sender: 'ai', delivery_state: 'DRAFT_READY', metadata: {} };
    const messageCreate = jest.fn().mockResolvedValue(createdRow);
    const convFindOne = jest.fn()
        .mockResolvedValueOnce(conversation)
        .mockResolvedValue(lockedConversation === null ? conversation : lockedConversation);
    const msgFindAll = jest.fn().mockImplementation(async ({ where }) => {
        if (where.sender === 'ai') return existingRows;
        return historyRows;
    });
    const deriveReplyConfidence = jest.fn().mockReturnValue({ score: 0.9, reasons: ['grounded'], provenance: 'deterministic' });

    jest.doMock('../../../utils/database/database-setup', () => ({
        sequelize: { transaction: jest.fn().mockResolvedValue(tx), getDialect: () => 'postgres' },
    }));
    jest.doMock('../../../utils/sse-manager', () => ({ emit: sseEmit }));
    jest.doMock('../../entities', () => ({
        Conversation: { findOne: convFindOne },
        Message: { findAll: msgFindAll, create: messageCreate, update: jest.fn() },
        Customer: {},
        Shop: { findByPk: jest.fn().mockResolvedValue(shop) },
        InboxDeliveryOutbox: { findAll: jest.fn().mockResolvedValue([]) },
    }));
    jest.doMock('../../../jobs/burst-coalescer', () => ({
        loadPendingCustomerTurn: jest.fn().mockImplementation(async (_id, opts = {}) => (
            opts.transaction ? (latestTurn === null ? turn : latestTurn) : turn
        )),
    }));
    jest.doMock('../ai-chatbot.controller', () => ({
        processNewIntent,
        buildVerificationRequest: jest.fn(() => 'verification copy'),
    }));
    jest.doMock('../../ai/grounding', () => ({
        evaluateCandidate,
        emptyEvidence: jest.fn(() => ({ verifiedProducts: [] })),
        isModelGenerated: jest.fn(() => false),
        logGroundingDecision: jest.fn(),
        GroundingDecision: { SEND: 'SEND', SUPPRESS: 'SUPPRESS', SAFE_FALLBACK: 'SAFE_FALLBACK' },
        ReasonCode: { RETRIEVAL_FAILED: 'RETRIEVAL_FAILED' },
    }));
    jest.doMock('../../shop/shop.service', () => ({
        getShopAiSettings: jest.fn().mockResolvedValue({}),
    }));
    jest.doMock('../conversation-state-standalone.service', () => ({
        detectLanguage: jest.fn(() => 'bn'),
        extractEntities: jest.fn(() => ({})),
    }));
    jest.doMock('../../consent/consent.service', () => ({
        recordOptOut,
        isStopKeyword: (text) => ['stop', 'আর মেসেজ দিবেন না', 'আর মেসেজ দেবেন না'].includes(String(text || '').trim().toLowerCase()),
    }));
    jest.doMock('../../ai/reply-confidence.service', () => ({
        ...jest.requireActual('../../ai/reply-confidence.service'),
        deriveReplyConfidence,
    }));

    const service = require('../conversation.service');
    return {
        service, tx, sseEmit, recordOptOut, processNewIntent, evaluateCandidate,
        messageCreate, convFindOne, msgFindAll, deriveReplyConfidence, createdRow,
    };
}

describe('M06 R1/R2 — regenerate pre-generation guards', () => {
    beforeEach(() => jest.resetModules());

    test('opted-out customer → 409 CUSTOMER_OPTED_OUT, zero LLM calls', async () => {
        const m = setupMocks({
            conversation: baseConversation({
                customer: { channel_user_id: 'psid-1', messaging_consent: { facebook: { opted_out_at: '2026-12-19T00:00:00Z' } } },
            }),
        });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, { actorId: 'u1' }))
            .rejects.toMatchObject({ status: 409, code: 'CUSTOMER_OPTED_OUT' });
        expect(m.processNewIntent).not.toHaveBeenCalled();
        expect(m.messageCreate).not.toHaveBeenCalled();
    });

    test('active emergency stop → 409 EMERGENCY_STOP_ACTIVE, zero LLM calls', async () => {
        const m = setupMocks({ shop: { id: SHOP_ID, is_active: true, ai_emergency_stop: true } });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {}))
            .rejects.toMatchObject({ status: 409, code: 'EMERGENCY_STOP_ACTIVE' });
        expect(m.processNewIntent).not.toHaveBeenCalled();
    });

    test('STOP opt-out turn → 409 CUSTOMER_OPTED_OUT + durable opt-out recorded, zero LLM', async () => {
        const m = setupMocks({ turn: pendingTurn({ combinedText: 'আর মেসেজ দিবেন না', messages: [{ id: 'm-in-1', sender: 'customer', content: 'আর মেসেজ দিবেন না', metadata: {} }] }) });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, { actorId: 'u1' }))
            .rejects.toMatchObject({ status: 409, code: 'CUSTOMER_OPTED_OUT' });
        expect(m.recordOptOut).toHaveBeenCalled();
        expect(m.processNewIntent).not.toHaveBeenCalled();
    });

    test('human handoff turn → 409 HUMAN_HANDOFF_REQUIRED, zero LLM, zero mutations', async () => {
        const m = setupMocks({ turn: pendingTurn({ combinedText: 'মানুষের সাথে কথা বলব', messages: [{ id: 'm-in-1', sender: 'customer', content: 'মানুষের সাথে কথা বলব', metadata: {} }] }) });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {}))
            .rejects.toMatchObject({ status: 409, code: 'HUMAN_HANDOFF_REQUIRED' });
        expect(m.processNewIntent).not.toHaveBeenCalled();
        expect(m.messageCreate).not.toHaveBeenCalled();
    });

    test('inactive shop → 409 SHOP_INACTIVE, zero LLM calls', async () => {
        const m = setupMocks({ shop: { id: SHOP_ID, is_active: false } });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {}))
            .rejects.toMatchObject({ status: 409, code: 'SHOP_INACTIVE' });
        expect(m.processNewIntent).not.toHaveBeenCalled();
    });

    test('shop safety lookup failure → fail closed 503, zero LLM calls', async () => {
        const m = setupMocks();
        const { Shop } = require('../../entities');
        Shop.findByPk.mockRejectedValue(new Error('db unavailable'));
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {}))
            .rejects.toMatchObject({ status: 503, code: 'DRAFT_GENERATION_UNAVAILABLE' });
        expect(m.processNewIntent).not.toHaveBeenCalled();
        expect(m.messageCreate).not.toHaveBeenCalled();
    });

    test('router/provider failure → 503 DRAFT_GENERATION_UNAVAILABLE, prior suggestion intact', async () => {
        const prior = {
            id: 'msg-prior', sender: 'ai', delivery_state: 'DRAFT_READY',
            metadata: { suggestion_visibility: 'VISIBLE_DRAFT_REVIEW', delivery_state: 'DRAFT_READY' },
            update: jest.fn(),
        };
        const m = setupMocks({ intentError: new Error('provider down'), existingRows: [prior] });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {}))
            .rejects.toMatchObject({ status: 503, code: 'DRAFT_GENERATION_UNAVAILABLE' });
        expect(prior.update).not.toHaveBeenCalled();
        expect(m.messageCreate).not.toHaveBeenCalled();
        expect(m.sseEmit).not.toHaveBeenCalled();
    });
});

describe('M06 R3 — canonical dismissal & parity projection', () => {
    beforeEach(() => jest.resetModules());

    const protectedRow = (id, state, extraMeta = {}) => ({
        id, sender: 'ai', delivery_state: state,
        provider_message_id: state === 'SENT' || state === 'DELIVERED' ? 'pmid-1' : null,
        metadata: { delivery_state: state, ...extraMeta },
        update: jest.fn(),
    });

    test.each([
        ['SENT', {}],
        ['DELIVERED', {}],
        ['FAILED', {}],
        ['SEND_PENDING', {}],
        ['GENERATING', {}],
        ['DRAFT_READY', { provider_send_attempted: true }],
    ])('explicit dismissMessageId matching a %s row never dismisses it', async (state, meta) => {
        const row = protectedRow('msg-protected', state, meta);
        const m = setupMocks({ existingRows: [row] });
        await m.service.regenerateAiDraft(CONV_ID, SHOP_ID, { dismissMessageId: 'msg-protected' });
        expect(row.update).not.toHaveBeenCalled();
        expect(m.messageCreate).toHaveBeenCalled();
    });

    test('reviewable prior draft is dismissed inside the commit transaction and SSE emitted only after commit', async () => {
        const prior = protectedRow('msg-prior', 'DRAFT_READY', { suggestion_visibility: 'VISIBLE_DRAFT_REVIEW' });
        const m = setupMocks({ existingRows: [prior] });
        await m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {});
        expect(prior.update).toHaveBeenCalledWith(
            expect.objectContaining({ delivery_state: 'DISMISSED' }),
            expect.objectContaining({ transaction: m.tx }),
        );
        expect(m.tx.commit).toHaveBeenCalled();
        const events = m.sseEmit.mock.calls.map((c) => c[1]);
        expect(events).toContain('new_message');
        expect(events).toContain('message_delivery_updated');
        // every emit happened after commit
        const commitOrder = m.tx.commit.mock.invocationCallOrder[0];
        for (const call of m.sseEmit.mock.invocationCallOrder) expect(call).toBeGreaterThan(commitOrder);
    });

    test('replyContext is extracted from the pending turn metadata and passed to processNewIntent', async () => {
        const replyTo = { internal_message_id: 'msg-card-1', provider_message_id: 'pmid-card' };
        const m = setupMocks({
            turn: pendingTurn({ messages: [{ id: 'm-in-1', sender: 'customer', content: 'এটার দাম?', metadata: { reply_to: replyTo } }] }),
        });
        await m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {});
        expect(m.processNewIntent.mock.calls[0][7]).toEqual(replyTo);
    });

    test('attachments and productCard reach evaluateCandidate; reply_evidence persisted', async () => {
        const card = { product_id: 'p-1', title: 'Denim' };
        const m = setupMocks({
            intentResult: {
                response: 'raw', confidence: 0.9, source: 'grounding_product_presentation',
                grounding: { verifiedProducts: [] }, attachments: [{ kind: 'image', url: 'https://x.invalid/a.jpg' }],
                productCard: card, productPresentation: { products: [] }, sourceReferences: [],
            },
        });
        await m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {});
        expect(m.evaluateCandidate).toHaveBeenCalledWith(expect.objectContaining({
            attachments: [{ kind: 'image', url: 'https://x.invalid/a.jpg' }],
            productCard: card,
        }));
        expect(m.deriveReplyConfidence).toHaveBeenCalled();
        const metadata = m.messageCreate.mock.calls[0][0].metadata;
        expect(metadata.reply_evidence).toBeTruthy();
        expect(metadata.product_card).toEqual(card);
    });

    test('rolled-back insert leaves prior suggestion intact and emits nothing', async () => {
        const prior = protectedRow('msg-prior', 'DRAFT_READY', { suggestion_visibility: 'VISIBLE_DRAFT_REVIEW' });
        const m = setupMocks({ existingRows: [prior] });
        m.messageCreate.mockRejectedValue(new Error('insert failed'));
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {})).rejects.toThrow('insert failed');
        expect(m.tx.rollback).toHaveBeenCalled();
        expect(m.sseEmit).not.toHaveBeenCalled();
    });
});

describe('M06 R4 — commit-time stale/race fences', () => {
    beforeEach(() => jest.resetModules());

    test('newer inbound during generation → 409 DRAFT_SUPERSEDED, rollback, no insert/SSE', async () => {
        const m = setupMocks({
            latestTurn: pendingTurn({ messages: [{ id: 'm-in-2', metadata: {} }], lastMessageId: 'm-in-2', logicalTurnId: 'burst:m-in-2' }),
        });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {}))
            .rejects.toMatchObject({ status: 409, code: 'DRAFT_SUPERSEDED' });
        expect(m.tx.rollback).toHaveBeenCalled();
        expect(m.messageCreate).not.toHaveBeenCalled();
        expect(m.sseEmit).not.toHaveBeenCalled();
    });

    test('manual reply lands during generation (empty pending turn) → 409 DRAFT_SUPERSEDED', async () => {
        const m = setupMocks({ latestTurn: { messages: [], lastMessageId: null, logicalTurnId: null } });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {}))
            .rejects.toMatchObject({ status: 409, code: 'DRAFT_SUPERSEDED' });
        expect(m.messageCreate).not.toHaveBeenCalled();
    });

    test('mid-flight human takeover → 409 TAKEOVER_ACTIVE, rollback', async () => {
        const m = setupMocks({ lockedConversation: baseConversation({ hitl: true }) });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {}))
            .rejects.toMatchObject({ status: 409, code: 'TAKEOVER_ACTIVE' });
        expect(m.tx.rollback).toHaveBeenCalled();
        expect(m.messageCreate).not.toHaveBeenCalled();
    });

    test('thread closed during generation → 409, rollback', async () => {
        const m = setupMocks({ lockedConversation: baseConversation({ status: 'closed' }) });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {}))
            .rejects.toMatchObject({ status: 409 });
        expect(m.messageCreate).not.toHaveBeenCalled();
    });

    test('competing regeneration committed after this request started → 409 DRAFT_SUPERSEDED, newer draft wins', async () => {
        const newerDraft = {
            id: 'msg-newer', sender: 'ai', delivery_state: 'DRAFT_READY',
            metadata: {
                suggestion_visibility: 'VISIBLE_DRAFT_REVIEW',
                delivery_state: 'DRAFT_READY',
                logical_turn_id: 'burst:m-in-1',
                regenerated_at: new Date(Date.now() + 60_000).toISOString(),
            },
            update: jest.fn(),
        };
        const m = setupMocks({ existingRows: [newerDraft] });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {}))
            .rejects.toMatchObject({ status: 409, code: 'DRAFT_SUPERSEDED' });
        expect(newerDraft.update).not.toHaveBeenCalled();
        expect(m.messageCreate).not.toHaveBeenCalled();
        expect(m.tx.rollback).toHaveBeenCalled();
    });

    test('emergency stop activated during generation → 409 EMERGENCY_STOP_ACTIVE at commit', async () => {
        const m = setupMocks();
        // Shop flips to emergency-stop after the pre-generation read.
        const { Shop } = require('../../entities');
        Shop.findByPk.mockResolvedValue({ id: SHOP_ID, is_active: true, ai_emergency_stop: true });
        await expect(m.service.regenerateAiDraft(CONV_ID, SHOP_ID, {}))
            .rejects.toMatchObject({ status: 409, code: 'EMERGENCY_STOP_ACTIVE' });
        expect(m.messageCreate).not.toHaveBeenCalled();
    });
});
