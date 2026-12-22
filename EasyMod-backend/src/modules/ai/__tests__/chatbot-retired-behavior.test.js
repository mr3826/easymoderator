'use strict';

/**
 * Retired quarantine coverage (chatbot-rag.test.js) retargeted at the live
 * intent-router service: FAQ relevance thresholds, retrieval/provider failure
 * behaviour, safe fallback and tenant/reply-scoped response cache isolation.
 * Only provider/IO boundaries are mocked; the real router/grounding code runs.
 */

process.env.NODE_ENV = 'test';
process.env.INTENT_ROUTER_DISABLED = 'false';
process.env.AI_VISION_ENABLED = 'false';
process.env.AI_PHOTO_MATCH_ENABLED = 'false';

const SHOP = 'shop-retired-a';
const OTHER_SHOP = 'shop-retired-b';
const CONV = 'conv-retired';
const BASE_NOW = Date.parse('2026-12-22T12:00:00.000Z');
const SYS = 'Synthetic shop assistant. Use only verified shop facts and current operating context.';

const mockIntentEntries = new Map();
let mockFaqRows = [];

const mockLlmChat = jest.fn(async () => ({ text: 'Safe grounded reply from provider.', provider: 'fake' }));
const mockIncrementFaqHit = jest.fn();
const mockSearch = jest.fn(async () => []);
const mockGetByIds = jest.fn(async (ids, shopId) => mockCatalog
    .filter((p) => p.shop_id === shopId && ids.map(String).includes(String(p.id))));
const mockQueryData = jest.fn(async () => ({ success: true, results: [] }));
const mockRecordReadAction = jest.fn(async () => ({ recorded: false, reasonCode: 'domain_agent_runtime_disabled' }));

let mockCatalog = [];

jest.mock('src/config/memory-cache', () => ({
    MemoryCache: class {
        async get(key) { return mockIntentEntries.get(key) || null; }
        async setex(key, _ttl, value) { mockIntentEntries.set(key, value); return 'OK'; }
        async del(key) { mockIntentEntries.delete(key); return 1; }
    },
}));
jest.mock('src/utils/shop-settings-cache', () => ({
    getShopSettingsGeneration: jest.fn(async () => 0),
}));
jest.mock('src/modules/ai/llm.service', () => ({ chat: (...args) => mockLlmChat(...args) }));
jest.mock('src/modules/ai/bert-client.service', () => ({ classify: jest.fn(async () => null) }));
jest.mock('src/modules/ai/gemini-cache.service', () => ({ getOrCreate: jest.fn(async () => null) }));
jest.mock('src/modules/ai/vision-policy.service', () => ({
    photoMatchEnabled: () => false,
    stripImageBlocks: (messages) => messages,
}));
jest.mock('src/modules/ai/action-gate', () => ({ recordReadAction: (...args) => mockRecordReadAction(...args) }));
jest.mock('src/modules/knowledge/knowledge.service', () => ({
    incrementFaqHit: (...args) => mockIncrementFaqHit(...args),
}));
jest.mock('src/modules/product/product-search.service', () => ({
    searchByAttributes: (...args) => mockSearch(...args),
    getProductsByIds: (...args) => mockGetByIds(...args),
}));
jest.mock('src/modules/rag/rag.service', () => ({ queryData: (...args) => mockQueryData(...args) }));
jest.mock('src/modules/entities', () => ({
    Conversation: { findOne: jest.fn(async () => null) },
    Order: { findOne: jest.fn(async () => null) },
    FaqResponse: {
        findAll: jest.fn(async ({ where }) => mockFaqRows
            .filter((r) => r.shop_id === where.shop_id && r.is_active && r.status === 'published')),
        findOne: jest.fn(async ({ where }) => mockFaqRows
            .find((r) => r.id === where.id && r.shop_id === where.shop_id && r.is_active && r.status === 'published') || null),
    },
}));

const { route } = require('src/modules/ai/intent-router.service');

const callRoute = async (overrides = {}) => route({
    shopId: SHOP,
    conversationId: CONV,
    traceId: `retired-${Date.now()}`,
    language: 'en',
    systemPrompt: SYS,
    imageUrls: [],
    now: new Date(BASE_NOW),
    ...overrides,
});

const faq = (overrides = {}) => ({
    id: 'faq-1',
    shop_id: SHOP,
    is_active: true,
    status: 'published',
    category: '',
    question: 'Synthetic FAQ',
    template_en: '',
    template_bn: null,
    priority: 10,
    use_count: 0,
    ...overrides,
});

beforeEach(() => {
    jest.clearAllMocks();
    mockIntentEntries.clear();
    mockCatalog = [];
    mockFaqRows = [];
    mockLlmChat.mockResolvedValue({ text: 'Safe grounded reply from provider.', provider: 'fake' });
    mockSearch.mockResolvedValue([]);
    mockGetByIds.mockImplementation(async (ids, shopId) => mockCatalog
        .filter((p) => p.shop_id === shopId && ids.map(String).includes(String(p.id))));
    mockQueryData.mockResolvedValue({ success: true, results: [] });
    mockRecordReadAction.mockReset().mockResolvedValue({ recorded: false, reasonCode: 'domain_agent_runtime_disabled' });
});

describe('FAQ relevance thresholds (current rule: score >= 0.3 OR >= 2 token hits)', () => {
    test('just below 0.3 with a single hit falls through to the full LLM without incrementing the FAQ counter', async () => {
        const message = 'kite lamp mint nest opal pear quay'; // 7 tokens
        mockFaqRows = [faq({ id: 'faq-below', category: 'kite', template_en: 'Answer text.' })];

        const result = await callRoute({ message });

        expect(result.source).toBe('llm');
        expect(result.confidence).toBeCloseTo(0.9);
        expect(mockLlmChat).toHaveBeenCalledTimes(1);
        expect(mockIncrementFaqHit).not.toHaveBeenCalled();
    });

    test('exactly at the 0.3 threshold is accepted and still calls the LLM with FAQ context', async () => {
        const message = 'kite lamp mint nest opal pear quay reed sage tuba'; // 10 tokens
        mockFaqRows = [faq({ id: 'faq-at', category: 'kite lamp mint', template_en: 'Policy answer.' })];

        const result = await callRoute({ message });

        expect(result.source).toBe('faq');
        expect(result.confidence).toBeCloseTo(0.3);
        expect(mockIncrementFaqHit).toHaveBeenCalledWith('faq-at');
        expect(mockLlmChat).toHaveBeenCalledTimes(1);
        const prompt = mockLlmChat.mock.calls[0][0].messages[0].content;
        expect(prompt).toContain('FAQ context:');
        expect(prompt).toContain('Policy answer.');
    });

    test('above 0.3 is accepted with the FAQ tier confidence matching the matched token fraction', async () => {
        const message = 'kite lamp mint nest opal pear quay reed sage tuba'; // 10 tokens
        mockFaqRows = [faq({ id: 'faq-above', category: 'kite lamp mint nest', template_en: 'Details.' })];

        const result = await callRoute({ message });

        expect(result.source).toBe('faq');
        expect(result.confidence).toBeCloseTo(0.4);
        expect(mockIncrementFaqHit).toHaveBeenCalledWith('faq-above');
    });

    test('two absolute hits are accepted even when the token fraction is below 0.3', async () => {
        const message = 'kite lamp mint nest opal pear quay'; // 7 tokens
        mockFaqRows = [faq({ id: 'faq-two-hits', category: 'kite lamp', template_en: 'Details.' })]; // 2/7 = 0.2857

        const result = await callRoute({ message });

        expect(result.source).toBe('faq');
        expect(result.confidence).toBeCloseTo(2 / 7);
        expect(mockIncrementFaqHit).toHaveBeenCalledWith('faq-two-hits');
    });
});

describe('Retrieval failure, empty knowledge, provider failure and fallback', () => {
    test('RAG retrieval failure is recorded but does not throw or fabricate a knowledge claim', async () => {
        mockQueryData.mockRejectedValue(new Error('qdrant unavailable'));
        mockLlmChat.mockResolvedValue({ text: 'I can help with that shortly.', provider: 'fake' });

        const result = await callRoute({ message: 'delivery charge koto' });

        expect(mockQueryData).toHaveBeenCalledTimes(1);
        expect(mockLlmChat).toHaveBeenCalledTimes(1);
        expect(result.source).toBe('llm');
        expect(result.knowledgeObservation.knowledgeFailed).toBe(true);
        expect(result.response).toBe('I can help with that shortly.');
        expect(result.response).not.toMatch(/৳|inside dhaka|outside dhaka/i);
    });

    test('empty knowledge returns an honest empty observation and still answers without invented facts', async () => {
        mockQueryData.mockResolvedValue({ success: true, results: [] });
        mockLlmChat.mockResolvedValue({ text: 'Please ask the shop for delivery details.', provider: 'fake' });

        const result = await callRoute({ message: 'delivery charge koto' });

        expect(result.source).toBe('llm');
        expect(result.knowledgeObservation.knowledgeFailed).toBe(false);
        expect(mockLlmChat).toHaveBeenCalledTimes(1);
        expect(result.response).not.toMatch(/৳\d|\bpaid\b|\bconfirmed\b/i);
    });

    test('FAQ-tier provider failure falls through to the full LLM and does not report a FAQ answer', async () => {
        mockFaqRows = [faq({ id: 'faq-provider-fail', category: 'kite lamp', template_en: 'FAQ answer.' })];
        mockLlmChat
            .mockRejectedValueOnce(new Error('primary failing'))
            .mockResolvedValueOnce({ text: 'Safe generic reply.', provider: 'fake' });

        const result = await callRoute({ message: 'kite lamp' });

        expect(mockLlmChat).toHaveBeenCalledTimes(2);
        expect(result.source).toBe('llm');
        expect(result.response).toBe('Safe generic reply.');
        expect(mockIncrementFaqHit).not.toHaveBeenCalled();
    });

    test('total provider failure rejects instead of inventing a reply', async () => {
        mockLlmChat.mockRejectedValue(new Error('All LLM providers failed'));

        await expect(callRoute({ message: 'delivery charge koto' })).rejects.toThrow(/All LLM providers failed/);
        expect(mockIncrementFaqHit).not.toHaveBeenCalled();
    });
});

describe('Response cache isolation by tenant, settings generation and reply context', () => {
    const message = 'kite lamp';

    test('identical text is cached per shop and never replayed across tenants', async () => {
        mockFaqRows = [
            faq({ id: 'faq-tenant-a', shop_id: SHOP, category: 'kite lamp', template_en: 'Answer for tenant A.' }),
            faq({ id: 'faq-tenant-b', shop_id: OTHER_SHOP, category: 'kite lamp', template_en: 'Answer for tenant B.' }),
        ];
        mockLlmChat
            .mockResolvedValueOnce({ text: 'Answer for tenant A.', provider: 'fake' })
            .mockResolvedValueOnce({ text: 'Answer for tenant B.', provider: 'fake' });

        const first = await callRoute({ shopId: SHOP, message });
        expect(first.source).toBe('faq');
        expect(first.response).toBe('Answer for tenant A.');
        expect(mockLlmChat).toHaveBeenCalledTimes(1);

        const replay = await callRoute({ shopId: SHOP, message });
        expect(replay.source).toBe('cache');
        expect(replay.confidence).toBe(1.0);
        expect(replay.response).toBe('Answer for tenant A.');
        expect(mockLlmChat).toHaveBeenCalledTimes(1);

        const otherTenant = await callRoute({ shopId: OTHER_SHOP, message });
        expect(otherTenant.source).toBe('faq');
        expect(otherTenant.response).toBe('Answer for tenant B.');
        expect(mockLlmChat).toHaveBeenCalledTimes(2);

        const firstAgain = await callRoute({ shopId: SHOP, message });
        expect(firstAgain.source).toBe('cache');
        expect(firstAgain.response).toBe('Answer for tenant A.');
        expect(mockLlmChat).toHaveBeenCalledTimes(2);
    });

    test('reply context message id is part of the cache key so quoted replies cannot collide', async () => {
        mockFaqRows = [faq({ id: 'faq-reply', category: 'kite lamp', template_en: 'Reply-aware answer.' })];
        mockLlmChat
            .mockResolvedValueOnce({ text: 'Reply one.', provider: 'fake' })
            .mockResolvedValueOnce({ text: 'Reply two.', provider: 'fake' });
        const m1 = { provider_message_id: 'quoted-message-1', content: 'first quoted', sender: 'customer', status: 'resolved' };
        const m2 = { provider_message_id: 'quoted-message-2', content: 'second quoted', sender: 'customer', status: 'resolved' };

        const r1 = await callRoute({ message, replyContext: m1 });
        expect(r1.source).toBe('faq');
        expect(r1.response).toBe('Reply one.');

        const r1Replay = await callRoute({ message, replyContext: m1 });
        expect(r1Replay.source).toBe('cache');
        expect(r1Replay.response).toBe('Reply one.');
        expect(mockLlmChat).toHaveBeenCalledTimes(1);

        const r2 = await callRoute({ message, replyContext: m2 });
        expect(r2.source).toBe('faq');
        expect(r2.response).toBe('Reply two.');
        expect(mockLlmChat).toHaveBeenCalledTimes(2);

        const r1Again = await callRoute({ message, replyContext: m1 });
        expect(r1Again.source).toBe('cache');
        expect(r1Again.response).toBe('Reply one.');
        expect(mockLlmChat).toHaveBeenCalledTimes(2);
    });
});
