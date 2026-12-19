'use strict';

/**
 * M06 R1/R2/T08 — HTTP chatbot controller grounding safety:
 * SUPPRESS never leaks the raw candidate; missing thresholds fail closed to
 * the 0.75 default; STOP is handled before any LLM call; draftOnly rethrows
 * router failures instead of entering the mutating keyword fallback.
 */

process.env.NODE_ENV = 'test';

const SHOP_ID = '11111111-1111-4111-8111-111111111111';
const CHANNEL_ID = '22222222-2222-4222-8222-222222222222';

const mockConversationStateService = {
    ingestMessage: jest.fn(),
    detectLanguage: jest.fn(() => 'bn'),
    extractEntities: jest.fn(() => ({})),
    updateConversationState: jest.fn(),
    storeAIResponse: jest.fn(),
    markForHumanHandoff: jest.fn(),
};
const mockOrderSessionService = {
    processStep: jest.fn(),
    startOrderSession: jest.fn(),
    getActiveSession: jest.fn(),
};
const mockMetaChannelService = {
    findConnectedById: jest.fn(),
    findUniqueConnectedByShopAndPlatform: jest.fn(),
    getSettings: jest.fn(),
};
const mockIntentRouter = { buildSystemPrompt: jest.fn(), route: jest.fn() };
const mockKnowledgeService = { getKnowledgeForAI: jest.fn(), getRelevantFaqs: jest.fn() };
const mockOperatingContextService = { getOperatingContext: jest.fn() };
const mockConsentService = { recordOptOut: jest.fn(), isStopKeyword: jest.fn(() => false) };
const mockShop = { findByPk: jest.fn() };
const mockCustomer = { findOne: jest.fn() };

jest.mock('express-validator', () => ({ validationResult: jest.fn(() => ({ isEmpty: () => true })) }));
jest.mock('../conversation-state-standalone.service', () => mockConversationStateService);
jest.mock('../../order/order-session-standalone.service', () => mockOrderSessionService);
jest.mock('../../channel-providers/meta-channel.service', () => mockMetaChannelService);
jest.mock('../../shop/shop.service', () => ({ getShopAiSettings: jest.fn() }));
jest.mock('../../../utils/cache.service', () => ({ getForShop: jest.fn(async () => null), setForShop: jest.fn(async () => undefined) }));
jest.mock('../../ai/prompt-sanitizer.service', () => ({ isTooLong: jest.fn(() => false) }));
jest.mock('../../entities', () => ({ SupportTicket: { create: jest.fn() }, Shop: mockShop, Customer: mockCustomer }));
jest.mock('../../ai/intent-router.service', () => mockIntentRouter);
jest.mock('../../knowledge/knowledge.service', () => mockKnowledgeService);
jest.mock('../../ai/shop-operating-context.service', () => mockOperatingContextService);
jest.mock('../../subscription/subscription.plans', () => ({ planHasFeature: jest.fn(() => false) }));
jest.mock('../../consent/consent.service', () => mockConsentService);
jest.mock('../../ai/grounding', () => ({
    evaluateCandidate: jest.fn(() => ({ decision: 'SEND', text: 'grounded reply', reasonCode: null, violations: [] })),
    logGroundingDecision: jest.fn(),
    isModelGenerated: jest.fn(() => false),
    contextSelectedVariants: jest.fn(() => ({})),
    GroundingDecision: { SEND: 'SEND', SUPPRESS: 'SUPPRESS', SAFE_FALLBACK: 'SAFE_FALLBACK' },
    ReasonCode: { RETRIEVAL_FAILED: 'RETRIEVAL_FAILED' },
}));
jest.mock('../../../utils/structured-logger', () => ({
    createLogger: jest.fn(() => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() })),
}));

const AIChatbotController = require('../ai-chatbot.controller');
const shopService = require('../../shop/shop.service');
const grounding = require('../../ai/grounding');
const { AI_REPLY_MODES } = require('../../shop/ai-reply-mode');

const makeResponse = () => ({ status: jest.fn(function s() { return this; }), json: jest.fn() });
const baseRequest = (overrides = {}) => ({
    body: {
        shop_id: SHOP_ID,
        customer_channel_id: 'psid-1',
        platform: 'facebook',
        meta_channel_id: CHANNEL_ID,
        message: 'দাম কত?',
        ...overrides,
    },
});

beforeEach(() => {
    jest.clearAllMocks();
    shopService.getShopAiSettings.mockResolvedValue({ automation_mode: AI_REPLY_MODES.DRAFT, confidence_threshold: 75 });
    mockShop.findByPk.mockResolvedValue({ id: SHOP_ID, is_active: true, settings: {} });
    // Default: a consented Meta customer (opted_in, no opt-out) so the durable
    // consent read does not block the grounding/threshold tests below.
    mockCustomer.findOne.mockResolvedValue({ id: 'cust-1', shop_id: SHOP_ID, messaging_consent: { facebook: { opted_in: true } } });
    mockMetaChannelService.findConnectedById.mockResolvedValue({ id: CHANNEL_ID, shop_id: SHOP_ID, platform: 'facebook', status: 'CONNECTED' });
    mockMetaChannelService.findUniqueConnectedByShopAndPlatform.mockResolvedValue(null);
    mockMetaChannelService.getSettings.mockResolvedValue({});
    mockConversationStateService.ingestMessage.mockResolvedValue({
        conversation_id: 'conversation-1',
        conversation_history: [],
        customer_id: 'cust-1',
        active_order_session: null,
    });
    mockConversationStateService.storeAIResponse.mockResolvedValue(undefined);
    mockKnowledgeService_getKnowledge();
    mockIntentRouter.buildSystemPrompt.mockReturnValue('BASE');
    mockIntentRouter.route.mockResolvedValue({
        response: 'grounded reply', confidence: 0.9, source: 'model', grounding: { verifiedProducts: [] },
    });
    grounding.evaluateCandidate.mockReturnValue({ decision: 'SEND', text: 'grounded reply', reasonCode: null, violations: [] });
});

function mockKnowledgeService_getKnowledge() {
    const knowledgeService = require('../../knowledge/knowledge.service');
    const operatingContextService = require('../../ai/shop-operating-context.service');
    knowledgeService.getKnowledgeForAI.mockResolvedValue({});
    knowledgeService.getRelevantFaqs.mockResolvedValue([]);
    operatingContextService.getOperatingContext.mockResolvedValue('--- SHOP CONTEXT ---');
}

describe('M06 T08 — SUPPRESS must never leak the raw model candidate', () => {
    test('SUPPRESS with null text stores safe verification copy, not the raw response', async () => {
        mockIntentRouter.route.mockResolvedValue({
            response: 'RAW UNSUPPORTED CLAIM ৳1', confidence: 0.95, source: 'model', grounding: {},
        });
        grounding.evaluateCandidate.mockReturnValue({ decision: 'SUPPRESS', text: null, reasonCode: 'NO_EVIDENCE', violations: ['unsupported'] });
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest(), res);
        const stored = mockConversationStateService.storeAIResponse.mock.calls[0]?.[1];
        expect(stored).toBeTruthy();
        expect(stored).not.toContain('RAW UNSUPPORTED');
        const payload = res.json.mock.calls[0]?.[0];
        expect(JSON.stringify(payload)).not.toContain('RAW UNSUPPORTED');
    });

    test('SAFE_FALLBACK keeps the grounded fallback copy', async () => {
        grounding.evaluateCandidate.mockReturnValue({ decision: 'SAFE_FALLBACK', text: 'safe fallback copy', reasonCode: null, violations: [] });
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest(), res);
        expect(mockConversationStateService.storeAIResponse.mock.calls[0][1]).toBe('safe fallback copy');
    });
});

describe('M06 R2 — threshold normalization fails closed', () => {
    test('missing confidence_threshold defaults to 0.75 and holds a 0.5 answer', async () => {
        shopService.getShopAiSettings.mockResolvedValue({ automation_mode: AI_REPLY_MODES.DRAFT });
        mockIntentRouter.route.mockResolvedValue({ response: 'maybe answer', confidence: 0.5, source: 'model', grounding: {} });
        grounding.evaluateCandidate.mockReturnValue({ decision: 'SEND', text: 'maybe answer', reasonCode: null, violations: [] });
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest(), res);
        expect(mockConversationStateService.storeAIResponse.mock.calls[0][1]).not.toBe('maybe answer');
    });

    test('0–1 fractional threshold is honored (0.8 threshold passes 0.9)', async () => {
        shopService.getShopAiSettings.mockResolvedValue({ automation_mode: AI_REPLY_MODES.DRAFT, confidence_threshold: 0.8 });
        mockIntentRouter.route.mockResolvedValue({ response: 'confident answer', confidence: 0.9, source: 'model', grounding: {} });
        grounding.evaluateCandidate.mockReturnValue({ decision: 'SEND', text: 'confident answer', reasonCode: null, violations: [] });
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest(), res);
        expect(mockConversationStateService.storeAIResponse.mock.calls[0][1]).toBe('confident answer');
    });
});

describe('M06 R1 — STOP before LLM on the HTTP path', () => {
    test('full-turn Bangla opt-out records consent and never calls the router', async () => {
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest({ message: 'আর মেসেজ দিবেন না' }), res);
        expect(mockConsentService.recordOptOut).toHaveBeenCalled();
        expect(mockIntentRouter.route).not.toHaveBeenCalled();
        expect(mockConversationStateService.storeAIResponse.mock.calls[0][1]).toContain('স্বয়ংক্রিয়');
    });

    test('processNewIntent returns the opt-out acknowledgement without routing', async () => {
        const result = await AIChatbotController.processNewIntent(
            'আর মেসেজ দিবেন না', [], {}, 'bn', {},
            { shop_id: SHOP_ID, conversation_id: 'conversation-1', customer_channel_id: 'psid-1', platform: 'facebook' },
        );
        expect(result.source).toBe('stop_opt_out');
        expect(mockIntentRouter.route).not.toHaveBeenCalled();
    });
});

describe('M06 R2/T11 — draft regeneration must not enter the mutating fallback', () => {
    const ingestion = { shop_id: SHOP_ID, conversation_id: 'conversation-1', customer_channel_id: 'psid-1', platform: 'facebook' };

    test('draftOnly rethrows router failure; zero order-session or handoff mutations', async () => {
        mockIntentRouter.route.mockRejectedValue(new Error('router down'));
        await expect(AIChatbotController.processNewIntent(
            'দাম কত?', [], {}, 'bn', {}, ingestion, [], null, { draftOnly: true, mutationsAllowed: false },
        )).rejects.toThrow('router down');
        expect(mockOrderSessionService.startOrderSession).not.toHaveBeenCalled();
        expect(mockConversationStateService.markForHumanHandoff).not.toHaveBeenCalled();
    });

    test('DRAFT-mode fallback never starts an order session on price keywords', async () => {
        mockIntentRouter.route.mockRejectedValue(new Error('router down'));
        const result = await AIChatbotController.processNewIntent(
            'দাম কত?', [], {}, 'bn', {}, ingestion, [], null, { mutationsAllowed: false },
        );
        expect(mockOrderSessionService.startOrderSession).not.toHaveBeenCalled();
        expect(result.response).toBeTruthy();
    });

    test('draftOnly rethrows even on return/cancel keywords (no handoff mutation)', async () => {
        mockIntentRouter.route.mockRejectedValue(new Error('router down'));
        await expect(AIChatbotController.processNewIntent(
            'return my order', [], {}, 'en', {}, ingestion, [], null, { draftOnly: true, mutationsAllowed: false },
        )).rejects.toThrow('router down');
        expect(mockConversationStateService.markForHumanHandoff).not.toHaveBeenCalled();
    });
});

// ── M06 whole-branch review Important #3/#4/#5: controller fail-closed authority ──
const activeSessionIngestion = () => ({
    conversation_id: 'conversation-1',
    conversation_history: [],
    customer_id: 'cust-1',
    active_order_session: { id: 'os-1', status: 'ACTIVE' },
});
const autoSettings = (extra = {}) => ({
    automation_mode: AI_REPLY_MODES.AUTO,
    allow_order_creation: true,
    confidence_threshold: 75,
    ...extra,
});

describe('M06 R2 review #4 — unknown shop state is never permission', () => {
    test('a missing shop row (findByPk → null) forces MANUAL and blocks the order session', async () => {
        shopService.getShopAiSettings.mockResolvedValue(autoSettings());
        mockShop.findByPk.mockResolvedValue(null);
        mockConversationStateService.ingestMessage.mockResolvedValue(activeSessionIngestion());
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest(), res);
        expect(mockOrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('a shop lookup rejection forces MANUAL and blocks the order session', async () => {
        shopService.getShopAiSettings.mockResolvedValue(autoSettings());
        mockShop.findByPk.mockRejectedValue(new Error('db down'));
        mockConversationStateService.ingestMessage.mockResolvedValue(activeSessionIngestion());
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest(), res);
        expect(mockOrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('an active shop continues the order session (positive control)', async () => {
        shopService.getShopAiSettings.mockResolvedValue(autoSettings());
        mockShop.findByPk.mockResolvedValue({ id: SHOP_ID, is_active: true, settings: {} });
        mockConversationStateService.ingestMessage.mockResolvedValue(activeSessionIngestion());
        mockOrderSessionService.processStep.mockResolvedValue({ prompt: 'order step', confidence: 1.0 });
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest(), res);
        expect(mockOrderSessionService.processStep).toHaveBeenCalled();
    });
});

describe('M06 R2 review #5 — onboarding clamp governs commercial mutations', () => {
    test('an AUTO shop within its first 48h cannot continue an ACTIVE order session', async () => {
        shopService.getShopAiSettings.mockResolvedValue(autoSettings({ shop_created_at: new Date().toISOString() }));
        mockConversationStateService.ingestMessage.mockResolvedValue(activeSessionIngestion());
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest(), res);
        expect(mockOrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('an AUTO shop past 48h continues the order session (positive control)', async () => {
        shopService.getShopAiSettings.mockResolvedValue(autoSettings({ shop_created_at: new Date(Date.now() - 72 * 3600 * 1000).toISOString() }));
        mockConversationStateService.ingestMessage.mockResolvedValue(activeSessionIngestion());
        mockOrderSessionService.processStep.mockResolvedValue({ prompt: 'order step', confidence: 1.0 });
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest(), res);
        expect(mockOrderSessionService.processStep).toHaveBeenCalled();
    });
});

describe('M06 R1 review #3 — durable opt-out blocks the HTTP controller path', () => {
    test('an already-opted-out customer’s ordinary text does not continue an order session or route', async () => {
        shopService.getShopAiSettings.mockResolvedValue(autoSettings());
        mockCustomer.findOne.mockResolvedValue({
            id: 'cust-1', shop_id: SHOP_ID,
            messaging_consent: { facebook: { opted_in: true, opted_out_at: '2026-12-19T00:00:00Z' } },
        });
        mockConversationStateService.ingestMessage.mockResolvedValue(activeSessionIngestion());
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest({ message: 'দাম কত?' }), res);
        expect(mockOrderSessionService.processStep).not.toHaveBeenCalled();
        expect(mockIntentRouter.route).not.toHaveBeenCalled();
        expect(mockConversationStateService.storeAIResponse.mock.calls[0][1]).toContain('স্বয়ংক্রিয়');
    });

    test('a consent-read failure fails closed (no order session, no autonomous routing)', async () => {
        shopService.getShopAiSettings.mockResolvedValue(autoSettings());
        mockCustomer.findOne.mockRejectedValue(new Error('consent store down'));
        mockConversationStateService.ingestMessage.mockResolvedValue(activeSessionIngestion());
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest({ message: 'দাম কত?' }), res);
        expect(mockOrderSessionService.processStep).not.toHaveBeenCalled();
        expect(mockIntentRouter.route).not.toHaveBeenCalled();
    });

    test('a non-Meta webchat turn skips the durable Meta consent read', async () => {
        shopService.getShopAiSettings.mockResolvedValue({ automation_mode: AI_REPLY_MODES.DRAFT, confidence_threshold: 75 });
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest({ platform: 'webchat', meta_channel_id: undefined }), res);
        expect(mockCustomer.findOne).not.toHaveBeenCalled();
    });

    test('a consented customer continues the order session (positive control)', async () => {
        shopService.getShopAiSettings.mockResolvedValue(autoSettings());
        mockCustomer.findOne.mockResolvedValue({ id: 'cust-1', shop_id: SHOP_ID, messaging_consent: { facebook: { opted_in: true } } });
        mockConversationStateService.ingestMessage.mockResolvedValue(activeSessionIngestion());
        mockOrderSessionService.processStep.mockResolvedValue({ prompt: 'order step', confidence: 1.0 });
        const res = makeResponse();
        await AIChatbotController.processMessage(baseRequest(), res);
        expect(mockOrderSessionService.processStep).toHaveBeenCalled();
    });
});
