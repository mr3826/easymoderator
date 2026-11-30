'use strict';

/**
 * B1 / OT-14 (Batch 2) — post-create order message TRUTH.
 *
 * Two layers:
 *   1. buildPostMutationResponse composed directly from a created-order row —
 *      the §17 field-by-field truth matrix (COD never paid, accurate status,
 *      real line items/totals/delivery charge, TrxID only if present, BN/EN,
 *      missing-status fail-safe with NO fabricated word, no invented URLs,
 *      length clamp).
 *   2. A behavioral pin through processMessageJob: a committed order reaches the
 *      customer as invoice-grade text (order number + total + COD "due on
 *      delivery") and NOT the old `Order #X | Status: Y` one-liner; and when the
 *      send is blocked the SAME receipt is stored HELD (receipt-delivery
 *      independence, §17) — never re-created here (the real exactly-once re-
 *      create pin lives in the integration lane).
 */

process.env.NODE_ENV = 'test';
process.env.API_URL = 'https://api.easymod.tech';
process.env.PUBLIC_ASSET_URL = 'https://api.easymod.tech';

const mockBurstTurn = { result: null };
jest.mock('src/jobs/burst-coalescer', () => ({
    clearBurstState: jest.fn(async () => {}),
    cancelBurstFlush: jest.fn(async () => {}),
    scheduleBurstFlush: jest.fn(async () => ({ id: 'burst-job-1' })),
    loadPendingCustomerTurn: jest.fn(async () => mockBurstTurn.result || {
        messages: [], messageIds: [], combinedText: '', imageUrls: [],
        logicalTurnId: null, lastMessageId: null,
    }),
}));

const mockChannel = {
    id: 'channel-1', shop_id: 'shop-1', platform: 'facebook',
    status: 'CONNECTED', meta_asset_id: 'page-1',
};

const mockOrderFindOne = jest.fn();
const mockGetShopAiSettings = jest.fn();
const mockGetChannelSettings = jest.fn();
const mockCacheGet = jest.fn(async () => null);
const mockCacheDel = jest.fn(async () => 1);
const mockFindUniqueChannel = jest.fn(async () => mockChannel);
const mockFindChannelById = jest.fn(async () => mockChannel);
const mockFindChannelByAsset = jest.fn(async () => null);
const mockEvaluateOutbound = jest.fn();
const mockSendMessage = jest.fn();
const mockGetProvider = jest.fn(() => ({ sendMessage: mockSendMessage }));
const mockProcessNewIntent = jest.fn();
const mockHandleOrderFlow = jest.fn();
const mockHasPurchaseIntent = jest.fn();
const mockConversationFindOne = jest.fn();
const mockMessageFindAll = jest.fn();
const mockMessageCount = jest.fn();
const mockMessageFindOne = jest.fn();
const mockStoreAIResponse = jest.fn();
const mockStoredMessageUpdate = jest.fn();
const mockUpdateConversationState = jest.fn();
const mockSubscriptionFindOne = jest.fn();
const mockRecoveryStartTurn = jest.fn();
const mockRecoveryTransition = jest.fn();
const mockMessageFindByPk = jest.fn();
const mockResolveInteraction = jest.fn();
const mockFindNumberedLivePayload = jest.fn();
const mockRenderQuickReplies = jest.fn();
const mockMarkSent = jest.fn();
const mockCreateProposal = jest.fn();
const mockIsInteractionChoicesEnabled = jest.fn(async () => true);
const mockGetSessionForInteraction = jest.fn();

jest.mock('src/modules/interactions/interactions.service', () => ({
    resolveInteraction: mockResolveInteraction,
    findNumberedLivePayload: mockFindNumberedLivePayload,
    renderQuickReplies: mockRenderQuickReplies,
    markSent: mockMarkSent,
    createProposal: mockCreateProposal,
    contextVersionFor: (session) => `${session.current_step}:`,
}));
jest.mock('src/modules/pilot-features/pilot-features.service', () => ({
    isInteractionChoicesEnabled: mockIsInteractionChoicesEnabled,
}));

jest.mock('bullmq', () => ({
    Worker: jest.fn(),
    Queue: jest.fn(() => ({ add: jest.fn() })),
    UnrecoverableError: class UnrecoverableError extends Error {},
}));
jest.mock('src/jobs/message-queue', () => ({ connection: {} }));
jest.mock('src/config/redis', () => ({
    cacheRedis: {
        get: mockCacheGet,
        set: jest.fn(async () => 'OK'),
        setex: jest.fn(async () => 'OK'),
        del: mockCacheDel,
    },
}));
jest.mock('src/utils/ops-alert', () => ({ opsAlert: jest.fn(async () => {}) }));
jest.mock('src/utils/sse-manager', () => ({ emit: jest.fn() }));
jest.mock('src/modules/conversation/conversation.entity', () => ({
    Conversation: { findOne: mockConversationFindOne },
    Message: { findAll: mockMessageFindAll, count: mockMessageCount, findByPk: mockMessageFindByPk },
}));
jest.mock('src/modules/conversation/conversation-state-standalone.service', () => ({
    detectLanguage: jest.fn(() => 'en'),
    extractEntities: jest.fn(() => ({})),
    storeAIResponse: mockStoreAIResponse,
    updateConversationState: mockUpdateConversationState,
}));
jest.mock('src/modules/channel-providers/provider.registry', () => ({ getProvider: mockGetProvider }));
jest.mock('src/modules/policy/policy.engine', () => ({ evaluateOutbound: mockEvaluateOutbound }));
jest.mock('src/modules/channel-providers/meta-channel.service', () => ({
    findConnectedById: mockFindChannelById,
    findByMetaAssetId: mockFindChannelByAsset,
    findUniqueConnectedByShopAndPlatform: mockFindUniqueChannel,
    getSettings: mockGetChannelSettings,
}));
jest.mock('src/modules/customer/customer.entity', () => ({
    findOne: jest.fn(async () => ({
        id: 'customer-1', shop_id: 'shop-1', channel_type: 'messenger', channel_user_id: 'recipient-1',
    })),
}));
jest.mock('src/modules/shop/shop.service', () => ({ getShopAiSettings: mockGetShopAiSettings }));
jest.mock('src/modules/entities', () => ({
    Shop: { findByPk: jest.fn(async () => ({ settings: {} })) },
    // B1: the committed-order branch loads the authoritative created row.
    Order: { findOne: (...args) => mockOrderFindOne(...args) },
    Subscription: { findOne: mockSubscriptionFindOne },
}));
jest.mock('src/modules/subscription/subscription.access', () => ({ isAiActive: jest.fn(() => true) }));
jest.mock('src/modules/ai/sentiment.service', () => ({
    analyzeSentiment: jest.fn(async () => ({ sentiment: 'neutral', score: 1, method: 'keyword' })),
    shouldAutoEscalate: jest.fn(() => false),
}));
jest.mock('src/modules/conversation/order-flow.service', () => ({
    handleOrderFlow: mockHandleOrderFlow,
    hasPurchaseIntent: mockHasPurchaseIntent,
}));
jest.mock('src/modules/conversation/ai-chatbot.controller', () => ({ processNewIntent: mockProcessNewIntent }));
jest.mock('src/modules/conversation/human-handoff.service', () => ({ escalateToHuman: jest.fn(async () => {}) }));
jest.mock('src/modules/notification/merchant-notification.service', () => ({ notifyShop: jest.fn(async () => ({ queued: true })) }));
jest.mock('src/modules/notification/notification-events', () => ({ NOTIFICATION_EVENTS: { AI_HITL: 'ai_hitl' } }));
jest.mock('src/modules/knowledge/knowledge-gap-capture.service', () => ({ recordKnowledgeGap: jest.fn(async () => {}) }));
jest.mock('src/modules/analytics/growth-metrics.service', () => ({ recordActivation: jest.fn(() => Promise.resolve()) }));
jest.mock('src/modules/analytics/funnel-events.service', () => ({ recordInternalFunnelEvent: jest.fn(() => Promise.resolve()) }));
jest.mock('src/modules/shop/ai-messaging', () => ({ buildGreeting: jest.fn(() => '') }));
jest.mock('src/modules/shop/shop.entity', () => ({ findByPk: jest.fn(async () => ({ name: 'Test shop', settings: {} })) }));
jest.mock('src/modules/ai/recovery/turn-recovery.service', () => ({
    startTurn: mockRecoveryStartTurn,
    transition: mockRecoveryTransition,
    isHoldingSuppressed: jest.fn(() => false),
    isHardTimeoutSuppressed: jest.fn(() => false),
}));
jest.mock('src/modules/order/order-session-standalone.service', () => ({
    getActiveSession: jest.fn(async () => null),
    getSessionForInteraction: mockGetSessionForInteraction,
}));
jest.mock('src/modules/ai/intent/stage2-rules', () => ({
    classify: jest.fn(() => ({ intentId: 'GENERAL_INQUIRY', domain: 'CONVERSATION', slots: {}, confidence: 1, source: 'RULE', matchedRule: 'test' })),
}));
jest.mock('src/modules/ai/contracts/intent.contract', () => ({
    createIntentRecord: jest.fn((input) => ({ ...input })),
}));
jest.mock('src/modules/ai/grounding', () => ({
    GroundingDecision: { SEND: 'SEND', SUPPRESS: 'SUPPRESS', SAFE_FALLBACK: 'SAFE_FALLBACK' },
    ReasonCode: { GROUNDED: 'GROUNDED', RETRIEVAL_FAILED: 'RETRIEVAL_FAILED' },
    emptyEvidence: jest.fn(() => ({
        productStatus: 'NO_CANDIDATE', mediaStatus: 'NOT_REQUESTED', mediaProductId: null, verifiedProducts: [], knowledgeIds: [],
    })),
    evaluateCandidate: jest.fn(({ candidate }) => ({
        decision: 'SEND', reasonCode: 'GROUNDED', text: candidate, attachments: [], productCard: null, violations: [],
    })),
    logGroundingDecision: jest.fn(),
    isModelGenerated: jest.fn(() => false),
    withSourceText: jest.fn((evidence) => evidence),
    revalidateEvidenceProducts: jest.fn(() => ({ valid: true, changedProductIds: [] })),
}));
jest.mock('src/modules/product/product-search.service', () => ({
    getProductsByIds: jest.fn(async (ids = []) => ids.map((id) => ({
        id, shop_id: 'shop-1', name: `Live ${id}`, price: 1200, quantity: 4,
        track_quantity: false, in_stock: true, is_active: true, variants: [], images: [],
        image_url: `https://api.easymod.tech/uploads/product-images/shop-1/${id}.jpg`, tags: [],
    }))),
}));

const { processMessageJob, _private } = require('src/jobs/message-worker');
const { buildPostMutationResponse, loadCommittedOrderRow } = _private;

const makeJob = (overrides = {}) => ({
    id: 'job-1',
    data: {
        shopId: 'shop-1',
        conversationId: 'conv-1',
        messageId: 'message-1',
        externalId: 'external-1',
        message: 'yes',
        platform: 'facebook',
        recipientId: 'recipient-1',
        senderInfo: {},
        ...overrides,
    },
    moveToDelayed: jest.fn(),
    token: 'job-token',
});

const shopSettings = (automation_mode = 'AUTO') => ({
    automation_mode,
    confidence_threshold: 75,
    staticConfigAvailable: { DELIVERY_POLICY: false, DELIVERY_CHARGE: false },
});

const channelSettings = {
    automation_mode: 'AI_ACTIVE', ai_auto_reply: true, business_hours: null,
    confidence_threshold_send: 0.75, confidence_threshold_suggest: 0.5, allow_order_creation: true,
};

// A realistic COD created-order row as loadCommittedOrderRow would return it
// (GATEWAY_PAYMENT_STATUS: cod → payment_status 'unpaid').
const COD_ROW = {
    id: 'ord-cod-1',
    shop_id: 'shop-1',
    order_number: 'ORD-2026-0001',
    order_status: 'confirmed',
    payment_method: 'cod',
    payment_status: 'unpaid',
    items: [
        { name: 'Black Panjabi', productName: 'Black Panjabi', quantity: 2, price: 1847, total: 3694 },
    ],
    subtotal: 3694,
    delivery_fee: 60,
    total: 3754,
    shop_name: 'Style House',
    created_at: '2026-11-30T10:00:00.000Z',
};

beforeEach(() => {
    jest.clearAllMocks();
    mockMessageFindByPk.mockResolvedValue(null);
    mockIsInteractionChoicesEnabled.mockResolvedValue(true);
    mockFindNumberedLivePayload.mockResolvedValue(null);
    mockRenderQuickReplies.mockResolvedValue(null);
    mockCreateProposal.mockResolvedValue(null);
    mockMarkSent.mockResolvedValue(true);
    mockGetSessionForInteraction.mockResolvedValue(null);
    mockOrderFindOne.mockResolvedValue(COD_ROW);
    mockChannel.status = 'CONNECTED';
    mockFindUniqueChannel.mockReset().mockImplementation(async () => mockChannel);
    mockCacheGet.mockReset().mockResolvedValue(null);
    mockCacheDel.mockReset().mockResolvedValue(1);
    mockConversationFindOne.mockResolvedValue({ id: 'conv-1', hitl: false, status: 'open', metadata: {} });
    mockMessageFindAll.mockResolvedValue([]);
    mockMessageCount.mockResolvedValue(0);
    mockGetShopAiSettings.mockReset().mockResolvedValue(shopSettings());
    mockGetChannelSettings.mockReset().mockResolvedValue({ ...channelSettings });
    mockSubscriptionFindOne.mockResolvedValue({ status: 'active' });
    mockRecoveryStartTurn.mockImplementation(async ({ traceId }) => ({
        turn: { trace_id: traceId, turn_started_at: new Date(), state: 'RECEIVED' },
    }));
    mockRecoveryTransition.mockResolvedValue(undefined);
    mockHandleOrderFlow.mockResolvedValue({ handled: false });
    mockHasPurchaseIntent.mockReturnValue(false);
    mockProcessNewIntent.mockResolvedValue({
        response: 'candidate response', confidence: 0.95, source: 'llm',
        grounding: { productStatus: 'NO_CANDIDATE', mediaStatus: 'NOT_REQUESTED', mediaProductId: null, verifiedProducts: [], knowledgeIds: [] },
        attachments: [],
    });
    mockEvaluateOutbound.mockReset().mockResolvedValue({ allow: true, decisionId: 'policy-1', transform: null });
    mockSendMessage.mockReset().mockResolvedValue({ providerMessageId: 'provider-1' });
    mockStoreAIResponse.mockImplementation(async (_conversationId, content, opts = {}) => ({
        message: {
            id: 'ai-1', content,
            metadata: { ...(opts.interaction_id ? { interaction_id: opts.interaction_id } : {}) },
            update: mockStoredMessageUpdate,
        },
    }));
});

// ── Layer 1: composer truth matrix (direct) ──────────────────────────────────
describe('B1 buildPostMutationResponse — created-row truth matrix', () => {
    const orderFlow = (order) => ({ meta: { completed: true, order } });

    test('COD (unpaid) reads "due on delivery" and is NEVER marked paid', () => {
        const text = buildPostMutationResponse(orderFlow(COD_ROW), 'en', COD_ROW);
        expect(text).toContain('ORD-2026-0001');
        expect(text).toContain('Black Panjabi');
        expect(text).toContain('x2');
        expect(text).toContain('৳3694');
        expect(text).toContain('৳3754');            // total
        expect(text).toMatch(/Due on delivery/i);
        expect(text).not.toMatch(/Paid\s*✅/);
        // line items + totals present, payment state accurate
        expect(text).toMatch(/Cash on Delivery/i);
    });

    test('prepaid self-mfs that is actually PAID reads paid', () => {
        const row = { ...COD_ROW, payment_method: 'self-mfs', payment_status: 'paid', order_number: 'ORD-P' };
        const text = buildPostMutationResponse(orderFlow(row), 'en', row);
        expect(text).toMatch(/Paid\s*✅/);
        expect(text).not.toMatch(/Due on delivery/i);
    });

    test('missing order_status → NO fabricated status word (no "confirmed", no "Status")', () => {
        const row = { order_number: 'ORD-MISSING7' };
        const text = buildPostMutationResponse(orderFlow(row), 'en', row);
        expect(text).toContain('ORD-MISSING7');
        expect(text).not.toMatch(/confirmed/i);
        expect(text).not.toMatch(/Status/i);
        expect(text).not.toMatch(/স্ট্যাটাস/);
    });

    test('empty order_status string is treated as the bug-path (no status word)', () => {
        const row = { order_number: 'ORD-EMPTY', order_status: '   ' };
        const text = buildPostMutationResponse(orderFlow(row), 'en', row);
        expect(text).toContain('ORD-EMPTY');
        expect(text).not.toMatch(/Status/i);
    });

    test('BN copy for a mixed/Bangla turn uses Bangla invoice labels', () => {
        const bn = buildPostMutationResponse(orderFlow(COD_ROW), 'bn', COD_ROW);
        const mixed = buildPostMutationResponse(orderFlow(COD_ROW), 'mixed', COD_ROW);
        expect(bn).toContain('অর্ডার');
        expect(bn).toContain('সর্বমোট');
        expect(bn).toContain('ডেলিভারিতে পরিশোধ');   // due on delivery
        expect(bn).not.toMatch(/Paid\s*✅/);
        expect(mixed).toContain('ডেলিভারিতে পরিশোধ');
    });

    test('line items present are rendered with quantity and ৳ line total', () => {
        const row = {
            ...COD_ROW,
            items: [
                { name: 'Saree', quantity: 1, price: 1200, total: 1200 },
                { name: 'Kurti', quantity: 3, price: 500, total: 1500, variant_name: 'Red: M' },
            ],
        };
        const text = buildPostMutationResponse(orderFlow(row), 'en', row);
        expect(text).toContain('Saree x1 — ৳1200');
        expect(text).toContain('Kurti');
        expect(text).toContain('Red: M');
        expect(text).toContain('x3');
        expect(text).toContain('৳1500');
    });

    test('TrxID reaches the customer ONLY if the row carries one', () => {
        const withTrx = { ...COD_ROW, payment_method: 'self-mfs', payment_status: 'pending', trx_id: 'TRX998877' };
        const textWith = buildPostMutationResponse(orderFlow(withTrx), 'en', withTrx);
        expect(textWith).toContain('TRX998877');
        expect(textWith).toMatch(/verification pending/i);

        const textWithout = buildPostMutationResponse(orderFlow(COD_ROW), 'en', COD_ROW);
        expect(textWithout).not.toMatch(/TrxID/i);
    });

    test('no invented URLs / order_url are ever emitted', () => {
        const text = buildPostMutationResponse(orderFlow(COD_ROW), 'en', COD_ROW);
        expect(text).not.toMatch(/https?:\/\//i);
        expect(text).not.toMatch(/order_url/i);
    });

    test('a huge cart is clamped under the Messenger text ceiling (still cites order number)', () => {
        const row = {
            ...COD_ROW,
            items: Array.from({ length: 500 }, (_, i) => ({
                name: `Item ${i} with a fairly long descriptive product name`, quantity: 2, price: 999, total: 1998,
            })),
        };
        const text = buildPostMutationResponse(orderFlow(row), 'en', row);
        expect(text.length).toBeLessThan(4000);
        expect(text).toContain('ORD-2026-0001');
    });

    test('no order number at all → deepest fallback, no fabricated identifier/hash', () => {
        const text = buildPostMutationResponse(orderFlow({ order_status: 'confirmed' }), 'en', { order_status: 'confirmed' });
        expect(text).toMatch(/has been received/i);
        expect(text).not.toMatch(/#/);
        expect(text).not.toMatch(/undefined|null|\[object/i);
    });

    test('regression: the OLD "Order #X | Status: Y" one-liner is gone', () => {
        const text = buildPostMutationResponse(orderFlow(COD_ROW), 'en', COD_ROW);
        expect(text).not.toMatch(/Order #[^\n]*\|\s*Status:/);
        expect(text).not.toMatch(/অর্ডার #[^\n]*\|\s*স্ট্যাটাস:/);
    });
});

describe('B1 loadCommittedOrderRow — read-only, fail-safe, tenant-scoped', () => {
    test('loads by id and returns a plain row for composition', async () => {
        mockOrderFindOne.mockResolvedValueOnce({ id: 'ord-x', toJSON: () => COD_ROW });
        const row = await loadCommittedOrderRow({ meta: { order: { id: 'ord-x' } } }, 'shop-1');
        expect(row).toMatchObject({ order_number: 'ORD-2026-0001' });
        const where = mockOrderFindOne.mock.calls[0][0].where;
        expect(where.shop_id).toBe('shop-1');
        expect(where.id).toBe('ord-x');
    });

    test('returns null (never throws) when the read fails', async () => {
        mockOrderFindOne.mockRejectedValueOnce(new Error('db down'));
        await expect(loadCommittedOrderRow({ meta: { order: { id: 'ord-x' } } }, 'shop-1')).resolves.toBeNull();
    });

    test('returns null when there is neither id nor order_number', async () => {
        await expect(loadCommittedOrderRow({ meta: { order: {} } }, 'shop-1')).resolves.toBeNull();
        expect(mockOrderFindOne).not.toHaveBeenCalled();
    });
});

// ── Layer 2: behavioral — created order reaches customer as invoice-grade text ─
describe('B1 committed order in the worker send path', () => {
    const committedFlow = () => ({
        handled: true,
        response: 'ignored — the deterministic receipt replaces this',
        confidence: 1,
        meta: {
            completed: true,
            order: { id: COD_ROW.id, order_number: COD_ROW.order_number, order_status: COD_ROW.order_status },
        },
    });

    test('AUTO: the SENT text is the invoice-grade receipt, not the old one-liner', async () => {
        mockHandleOrderFlow.mockResolvedValueOnce(committedFlow());
        mockMessageFindOne.mockResolvedValue(null);

        const result = await processMessageJob(makeJob());

        expect(result).toEqual(expect.objectContaining({ sent: true }));
        expect(mockOrderFindOne).toHaveBeenCalled();
        const sent = mockSendMessage.mock.calls[0][0].normalizedMessage.text;
        expect(sent).toContain('ORD-2026-0001');
        expect(sent).toContain('Black Panjabi');
        expect(sent).toContain('৳3754');
        expect(sent).toMatch(/Due on delivery/i);
        expect(sent).not.toMatch(/Paid\s*✅/);
        expect(sent).not.toMatch(/Order #[^\n]*\|\s*Status:/);
        // no raw image / card re-attached to the receipt
        const nm = mockSendMessage.mock.calls[0][0].normalizedMessage;
        expect(nm.attachments == null || nm.attachments.length === 0).toBe(true);
        expect(nm.product_card == null).toBe(true);
    });

    test('send-blocked after commit: the SAME receipt is stored HELD (never re-created)', async () => {
        mockHandleOrderFlow.mockResolvedValueOnce(committedFlow());
        mockEvaluateOutbound.mockResolvedValueOnce({ allow: false, reason: 'DRAFT_MODE', decisionId: 'deny-1' });

        const result = await processMessageJob(makeJob());

        expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'post_mutation_template' }));
        expect(mockSendMessage).not.toHaveBeenCalled();
        const held = mockStoreAIResponse.mock.calls[0][1];
        expect(held).toContain('ORD-2026-0001');
        expect(held).toContain('৳3754');
        expect(held).toMatch(/Due on delivery/i);
        expect(held).not.toMatch(/Order #[^\n]*\|\s*Status:/);
    });

    test('a NON-committed order-flow turn passes its own text through unchanged (old behavior only for non-order replies)', async () => {
        mockHandleOrderFlow.mockResolvedValueOnce({
            handled: true,
            response: 'Review: ৳1907 — confirm?',
            confidence: 1,
            meta: { order_session: 'continue', step: 'ORDER_SUMMARY', session_id: 'sess-9' },
        });
        mockGetSessionForInteraction.mockResolvedValue(null);

        const result = await processMessageJob(makeJob());

        expect(result).toEqual(expect.objectContaining({ sent: true }));
        // The receipt builder never ran — no created row was loaded.
        expect(mockOrderFindOne).not.toHaveBeenCalled();
        const sent = mockSendMessage.mock.calls[0][0].normalizedMessage.text;
        expect(sent).toContain('Review: ৳1907');
        expect(sent).not.toMatch(/Due on delivery|ডেলিভারিতে পরিশোধ/);
        expect(sent).not.toMatch(/Order placed successfully|অর্ডার সফলভাবে/);
    });

    test('a plain non-order AI reply is unaffected by the receipt change', async () => {
        mockHandleOrderFlow.mockResolvedValueOnce({ handled: false });
        mockProcessNewIntent.mockResolvedValueOnce({
            response: 'Our sarees are ৳1200.',
            confidence: 0.95, source: 'llm',
            grounding: { productStatus: 'NO_CANDIDATE', mediaStatus: 'NOT_REQUESTED', mediaProductId: null, verifiedProducts: [], knowledgeIds: [] },
            attachments: [],
        });

        const result = await processMessageJob(makeJob({ message: 'price of saree?' }));

        expect(result).toEqual(expect.objectContaining({ sent: true }));
        expect(mockOrderFindOne).not.toHaveBeenCalled();
        expect(mockSendMessage.mock.calls[0][0].normalizedMessage.text).toContain('Our sarees are ৳1200');
    });
});
