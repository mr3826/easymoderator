'use strict';

/**
 * Retired quarantine coverage (chatbot-rag.test.js) retargeted at the live
 * AIChatbotController.processNewIntent boundary.
 *
 * The old POST /api/ai-chatbot/process route was intentionally removed; these
 * tests pin the real 9-argument signature, the exact shop/channel/customer
 * scope forwarded to the router and order-session fallback, reply-context
 * forwarding, clarification presentation suppression, and fail-closed
 * behaviour when knowledge/provider calls fail.
 */

process.env.NODE_ENV = 'test';

const SHOP_ID = '11111111-1111-4111-8111-111111111111';
const CHANNEL_ID = '22222222-2222-4222-8222-222222222222';
const CONVERSATION_ID = '33333333-3333-4333-8333-333333333333';

const mockConversationState = {
    detectLanguage: jest.fn(() => 'mixed'),
    extractEntities: jest.fn(() => ({})),
    markForHumanHandoff: jest.fn(),
    updateConversationState: jest.fn(),
    storeAIResponse: jest.fn(),
    ingestMessage: jest.fn(),
};
const mockOrderSession = {
    startOrderSession: jest.fn(),
    processStep: jest.fn(),
    getActiveSession: jest.fn(),
};
const mockMetaChannel = {
    findConnectedById: jest.fn(),
    findUniqueConnectedByShopAndPlatform: jest.fn(),
    getSettings: jest.fn(),
};
const mockIntentRouter = { buildSystemPrompt: jest.fn(), route: jest.fn() };
const mockKnowledge = { getKnowledgeForAI: jest.fn(), getRelevantFaqs: jest.fn() };
const mockOperatingContext = { getOperatingContext: jest.fn() };
const mockConsent = { isStopKeyword: jest.fn(() => false), recordOptOut: jest.fn() };
const mockGrounding = {
    emptyEvidence: jest.fn((shopId) => ({ shopId, verifiedProducts: [], knowledgeIds: [] })),
    contextSelectedVariants: jest.fn(() => ({})),
    evaluateCandidate: jest.fn(() => ({ decision: 'SEND', text: 'grounded', reasonCode: null, violations: [] })),
    logGroundingDecision: jest.fn(),
    isModelGenerated: jest.fn(() => false),
    GroundingDecision: { SEND: 'SEND', SUPPRESS: 'SUPPRESS', SAFE_FALLBACK: 'SAFE_FALLBACK' },
    ReasonCode: { RETRIEVAL_FAILED: 'RETRIEVAL_FAILED' },
};
const mockBuildPresentation = jest.fn(() => ({ presentation: 'built' }));
const mockRenderMessengerPresentation = jest.fn(() => ({
    attachments: [{ type: 'image', url: 'https://example.test/authorized.png' }],
    productCard: { title: 'Authorized card' },
}));
const mockAttachLinks = jest.fn(async (presentation) => presentation);

jest.mock('express-validator', () => ({ validationResult: jest.fn(() => ({ isEmpty: () => true })) }));
jest.mock('../conversation-state-standalone.service', () => mockConversationState);
jest.mock('../../order/order-session-standalone.service', () => mockOrderSession);
jest.mock('../../channel-providers/meta-channel.service', () => mockMetaChannel);
jest.mock('../../shop/shop.service', () => ({ getShopAiSettings: jest.fn() }));
jest.mock('../../../utils/cache.service', () => ({ getForShop: jest.fn(async () => null), setForShop: jest.fn(async () => undefined) }));
jest.mock('../../ai/prompt-sanitizer.service', () => ({ isTooLong: jest.fn(() => false) }));
jest.mock('../../entities', () => ({
    SupportTicket: { create: jest.fn() },
    Shop: { findByPk: jest.fn() },
    Customer: { findOne: jest.fn() },
    Subscription: { findOne: jest.fn() },
}));
jest.mock('../../ai/intent-router.service', () => mockIntentRouter);
jest.mock('../../knowledge/knowledge.service', () => mockKnowledge);
jest.mock('../../ai/shop-operating-context.service', () => mockOperatingContext);
jest.mock('../../subscription/subscription.plans', () => ({ planHasFeature: jest.fn(() => false) }));
jest.mock('../../consent/consent.service', () => mockConsent);
jest.mock('../../ai/grounding', () => mockGrounding);
jest.mock('../../ai/product-experience/product-presentation', () => ({
    buildProductPresentation: (...args) => mockBuildPresentation(...args),
    renderMessengerProductPresentation: (...args) => mockRenderMessengerPresentation(...args),
}));
jest.mock('../../ai/product-experience/product-detail-links', () => ({
    attachStorefrontDetailLinks: (...args) => mockAttachLinks(...args),
}));
jest.mock('../../../utils/structured-logger', () => ({
    createLogger: jest.fn(() => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() })),
}));

const AIChatbotController = require('../ai-chatbot.controller');

const INGESTION = Object.freeze({
    shop_id: SHOP_ID,
    customer_channel_id: 'psid-customer-1',
    platform: 'facebook',
    conversation_id: CONVERSATION_ID,
    meta_channel_id: CHANNEL_ID,
    customer_id: 'customer-1',
    sender_info: { name: 'Synthetic Customer' },
});
const SETTINGS = Object.freeze({
    automation_mode: 'AI_ACTIVE',
    confidence_threshold: 75,
    tone_persona: 'friendly_bd',
    model_preset: 'standard',
    allow_order_creation: true,
});

const routerResult = (overrides = {}) => ({
    response: 'grounded reply',
    responseCondensed: null,
    confidence: 0.88,
    source: 'model',
    sourceReferences: [{ kind: 'product', id: 'p-1', title: 'Synthetic jeans' }],
    grounding: {
        shopId: SHOP_ID,
        verifiedProducts: [{ id: 'p-1', shop_id: SHOP_ID, name: 'Synthetic jeans' }],
        sourceText: '',
        policyText: '',
        knowledgeIds: [],
        knowledgeFound: false,
    },
    knowledgeObservation: { knowledgeFailed: false, knowledgeOutcome: 'NOT_REQUESTED' },
    fallbackUsed: false,
    provider: 'gemini-lite',
    humanRequired: false,
    ...overrides,
});

beforeEach(() => {
    jest.clearAllMocks();
    mockConversationState.detectLanguage.mockReturnValue('mixed');
    mockConversationState.extractEntities.mockReturnValue({});
    mockKnowledge.getKnowledgeForAI.mockResolvedValue({ faqs: [], businessInfo: { shopName: 'Synthetic Shop' } });
    mockKnowledge.getRelevantFaqs.mockResolvedValue([{ id: 'faq-1', question: 'delivery?' }]);
    mockOperatingContext.getOperatingContext.mockResolvedValue('--- SHOP PAYMENT & DELIVERY ---\nCOD only.');
    mockIntentRouter.buildSystemPrompt.mockReturnValue('BASE PROMPT');
    mockIntentRouter.route.mockResolvedValue(routerResult());
    mockBuildPresentation.mockReturnValue({ presentation: 'built' });
    mockRenderMessengerPresentation.mockReturnValue({
        attachments: [{ type: 'image', url: 'https://example.test/authorized.png' }],
        productCard: { title: 'Authorized card' },
    });
    mockAttachLinks.mockImplementation(async (presentation) => presentation);
    mockGrounding.contextSelectedVariants.mockReturnValue({});
});

describe('processNewIntent — live signature and scope (retired quarantine coverage)', () => {
    test('forwards exact shop, channel, conversation, reply context and router options, then returns grounded shape', async () => {
        const history = [{ role: 'user', content: 'আগের মেসেজ' }];
        const imageUrls = [];
        const replyContext = { provider_message_id: 'm-quoted-1', content: 'quoted text', sender: 'customer', status: 'resolved' };
        const entities = { product_types: ['jeans'] };

        const result = await AIChatbotController.processNewIntent(
            'এই জিন্সটার দাম কত?',
            history,
            entities,
            'mixed',
            SETTINGS,
            INGESTION,
            imageUrls,
            replyContext,
            { mutationsAllowed: true },
        );

        expect(mockKnowledge.getRelevantFaqs).toHaveBeenCalledWith(SHOP_ID, 'এই জিন্সটার দাম কত?', 5);
        expect(mockIntentRouter.buildSystemPrompt).toHaveBeenCalledWith(
            { faqs: [], businessInfo: { shopName: 'Synthetic Shop' } },
            'mixed',
            false,
            'friendly_bd',
            [{ id: 'faq-1', question: 'delivery?' }],
            '--- SHOP PAYMENT & DELIVERY ---\nCOD only.',
        );
        expect(mockIntentRouter.route).toHaveBeenCalledWith({
            shopId: SHOP_ID,
            message: 'এই জিন্সটার দাম কত?',
            conversationId: CONVERSATION_ID,
            history,
            language: 'mixed',
            systemPrompt: 'BASE PROMPT',
            imageUrls,
            preferredProvider: 'gemini-lite',
            confidenceThreshold: 75,
            replyContext,
        });
        expect(mockGrounding.contextSelectedVariants).toHaveBeenCalledWith(history, { shopId: SHOP_ID });
        expect(mockBuildPresentation).toHaveBeenCalledWith(
            expect.objectContaining({ shopId: SHOP_ID }),
            expect.objectContaining({ message: 'এই জিন্সটার দাম কত?', language: 'mixed' }),
        );
        expect(result).toMatchObject({
            response: 'grounded reply',
            confidence: 0.88,
            source: 'model',
            sourceReferences: [{ kind: 'product', id: 'p-1', title: 'Synthetic jeans' }],
            provider: 'gemini-lite',
            humanRequired: false,
            productPresentation: { presentation: 'built' },
            attachments: [{ type: 'image', url: 'https://example.test/authorized.png' }],
            productCard: { title: 'Authorized card' },
        });
        expect(result.grounding).toEqual(routerResult().grounding);
    });

    test('referent clarification suppresses presentation, cards and attachments but preserves evidence', async () => {
        const evidence = {
            shopId: SHOP_ID,
            verifiedProducts: [
                { id: 'p-jeans-a', shop_id: SHOP_ID, name: 'Classic Jeans' },
                { id: 'p-jeans-b', shop_id: SHOP_ID, name: 'Slim Jeans' },
            ],
        };
        const references = [
            { kind: 'product', id: 'p-jeans-a', title: 'Classic Jeans' },
            { kind: 'product', id: 'p-jeans-b', title: 'Slim Jeans' },
        ];
        mockIntentRouter.route.mockResolvedValue(routerResult({
            response: 'কোন জিন্সটি খুঁজছেন?',
            clarifyReferents: true,
            grounding: evidence,
            sourceReferences: references,
        }));

        const result = await AIChatbotController.processNewIntent(
            'আর কী রঙ আছে?', [], {}, 'mixed', SETTINGS, INGESTION,
        );

        expect(mockBuildPresentation).not.toHaveBeenCalled();
        expect(mockRenderMessengerPresentation).not.toHaveBeenCalled();
        expect(result.productPresentation).toBeNull();
        expect(result.attachments).toEqual([]);
        expect(result.productCard).toBeNull();
        expect(result.grounding).toBe(evidence);
        expect(result.sourceReferences).toBe(references);
    });

    test('knowledge and router failures degrade to safe fallback with no order/session/handoff mutation when mutations are disabled', async () => {
        mockKnowledge.getKnowledgeForAI.mockRejectedValue(new Error('knowledge store unavailable'));
        mockKnowledge.getRelevantFaqs.mockRejectedValue(new Error('faq lookup unavailable'));
        mockOperatingContext.getOperatingContext.mockRejectedValue(new Error('context unavailable'));
        mockIntentRouter.route.mockRejectedValue(new Error('All LLM providers failed'));

        const result = await AIChatbotController.processNewIntent(
            'order korte chai',
            [],
            {},
            'mixed',
            SETTINGS,
            INGESTION,
            [],
            null,
            { mutationsAllowed: false },
        );

        expect(mockIntentRouter.buildSystemPrompt).toHaveBeenCalledWith({}, 'mixed', false, 'friendly_bd', null, '');
        expect(result.confidence).toBe(0.3);
        expect(result.response).toEqual(expect.any(String));
        expect(result.response).not.toMatch(/৳|\b(?:stock|paid|confirmed)\b/i);
        expect(mockOrderSession.startOrderSession).not.toHaveBeenCalled();
        expect(mockConversationState.markForHumanHandoff).not.toHaveBeenCalled();
        expect(mockGrounding.evaluateCandidate).not.toHaveBeenCalled();
    });

    test('order-intent fallback starts the session with exact tenant/channel/customer scope', async () => {
        mockIntentRouter.route.mockRejectedValue(new Error('router unavailable'));
        mockOrderSession.startOrderSession.mockResolvedValue({ prompt: 'কয়টা নিবেন?', session_id: 'session-1' });
        const entities = { product_types: ['jeans'] };

        const result = await AIChatbotController.processNewIntent(
            'order korte chai',
            [],
            entities,
            'mixed',
            SETTINGS,
            INGESTION,
        );

        expect(result).toEqual({ response: 'কয়টা নিবেন?', confidence: 0.75 });
        expect(mockOrderSession.startOrderSession).toHaveBeenCalledTimes(1);
        const payload = mockOrderSession.startOrderSession.mock.calls[0][0];
        expect(payload).toEqual({
            shop_id: SHOP_ID,
            customer_channel_id: 'psid-customer-1',
            platform: 'facebook',
            conversation_id: CONVERSATION_ID,
            meta_channel_id: CHANNEL_ID,
            customer_id: 'customer-1',
            initial_message: 'order korte chai',
            entities,
            product_info: expect.any(Object),
        });
        expect(mockConversationState.markForHumanHandoff).not.toHaveBeenCalled();
    });

    test('draftOnly rethrows router failure before any mutating keyword fallback', async () => {
        mockIntentRouter.route.mockRejectedValue(new Error('provider down'));

        await expect(AIChatbotController.processNewIntent(
            'order korte chai',
            [],
            {},
            'mixed',
            SETTINGS,
            INGESTION,
            [],
            null,
            { mutationsAllowed: true, draftOnly: true },
        )).rejects.toThrow('provider down');

        expect(mockOrderSession.startOrderSession).not.toHaveBeenCalled();
        expect(mockConversationState.markForHumanHandoff).not.toHaveBeenCalled();
    });
});
