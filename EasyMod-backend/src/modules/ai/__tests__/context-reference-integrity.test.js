'use strict';

/**
 * WS-C (2026-12-09) — Contextual Conversation and Product Reference Integrity.
 * Regression suite for remediations M1–M6, pinned after the read-only audit at
 * c32146ce (report: WORKSTREAM-C-CONTEXT-INTEGRITY-20261209/02_FINAL-REPORT.md).
 *
 *   M1  attribute/pronoun follow-up over a multi-product context that claims
 *       NO identity → deterministic CLARIFICATION (names only), no cards.
 *   M2  a unique validated selection pointer converges the context lane.
 *   M3  stem-aware stopword membership (সাইজটা/এটার/আগেরটা/অন্য/আর are
 *       question grammar, never identity claims).
 *   M4  an exclusion cue REMOVES the named rows from the verified set.
 *   M5  keyword-FAQ tier (and exact-text cache) never preempt a reference
 *       follow-up over live product context.
 *   M6  deterministic context turns skip the paid RAG read; the Gemini
 *       cachedContent POST is gated at a realistic size floor.
 *
 * The REAL resolver/router/assembly run; only provider/IO boundaries are
 * mocked. Turn persistence mirrors the worker store site and controller
 * presentation exactly.
 */

process.env.NODE_ENV = 'test';
process.env.INTENT_ROUTER_DISABLED = 'false';
process.env.AI_VISION_ENABLED = 'false';
process.env.AI_PHOTO_MATCH_ENABLED = 'false';

const SHOP = 'shop-wsc';
const CONV = 'conv-wsc';
const BASE_NOW = Date.parse('2026-12-09T12:00:00.000Z');
const SYS = 'Synthetic audit shop. Use only the live mockCatalog and shop facts provided.';

let mockCatalog = [];
let mockFaqRows = [];
const mockLlmChat = jest.fn(async () => ({ text: 'LLM_DEFAULT (synthetic)', provider: 'fake' }));
const mockSearch = jest.fn(async () => []);
const mockGetByIds = jest.fn(async (ids, shopId) => mockCatalog
    .filter(p => p.shop_id === shopId && ids.map(String).includes(String(p.id))));
const mockQueryData = jest.fn(async () => ({ success: true, results: [] }));
const mockRecordReadAction = jest.fn(async () => ({ recorded: false, reasonCode: 'domain_agent_runtime_disabled' }));

jest.mock('src/config/memory-cache', () => ({
    MemoryCache: class {
        async get() { return null; }
        async setex() { return 'OK'; }
        async del() { return 1; }
    },
}));
jest.mock('src/utils/shop-settings-cache', () => ({
    getShopSettingsGeneration: jest.fn(async () => 0),
}));
jest.mock('src/modules/ai/llm.service', () => ({ chat: (...a) => mockLlmChat(...a) }));
jest.mock('src/modules/ai/bert-client.service', () => ({ classify: jest.fn(async () => null) }));
jest.mock('src/modules/ai/gemini-cache.service', () => ({ getOrCreate: jest.fn(async () => null) }));
jest.mock('src/modules/ai/vision-policy.service', () => ({
    photoMatchEnabled: () => false,
    stripImageBlocks: m => m,
}));
jest.mock('src/modules/ai/action-gate', () => ({ recordReadAction: (...a) => mockRecordReadAction(...a) }));
jest.mock('src/modules/knowledge/knowledge.service', () => ({ incrementFaqHit: jest.fn() }));
jest.mock('src/modules/product/product-search.service', () => ({
    searchByAttributes: (...a) => mockSearch(...a),
    getProductsByIds: (...a) => mockGetByIds(...a),
}));
jest.mock('src/modules/rag/rag.service', () => ({ queryData: (...a) => mockQueryData(...a) }));
jest.mock('src/modules/entities', () => ({
    Conversation: { findOne: jest.fn(async () => null) },
    Order: { findOne: jest.fn(async () => null) },
    FaqResponse: {
        findAll: jest.fn(async ({ where }) => mockFaqRows
            .filter(r => r.shop_id === where.shop_id && r.is_active && r.status === 'published')),
        findOne: jest.fn(async ({ where }) => mockFaqRows.find(r => r.id === where.id) || null),
    },
}));

const { route } = require('src/modules/ai/intent-router.service');
const grounding = require('src/modules/ai/grounding');

const buildCatalog = () => ([
    {
        id: 'p-jeans', shop_id: SHOP, name: 'Classic Blue Denim Jeans',
        name_bn: 'ক্লাসিক নীল ডেনিম জিন্স', category: 'jeans', aliases: ['ডেনিম জিন্স'],
        price: 1290, quantity: 9, track_quantity: true, in_stock: true, is_active: true,
        ai_color: 'blue', ai_material: 'denim', tags: ['denim'], image_url: null, images: [],
        variants: [
            { id: 'v-jeans-blue', option_name: 'Color', option_value: 'Blue', quantity: 5, is_active: true },
            { id: 'v-jeans-28', option_name: 'Size', option_value: '28', quantity: 2, is_active: true },
            { id: 'v-jeans-32', option_name: 'Size', option_value: '32', quantity: 3, is_active: true },
        ],
    },
    {
        id: 'p-kurti', shop_id: SHOP, name: "Women's Floral Cotton Kurti",
        name_bn: 'ফুলকটন কুর্তি', category: 'kurti', aliases: ['কুর্তি'],
        price: 1490, quantity: 4, track_quantity: true, in_stock: true, is_active: true,
        tags: [], image_url: null, images: [],
        variants: [{ id: 'v-kurti-m', option_name: 'Size', option_value: 'M', quantity: 2, is_active: true }],
    },
    {
        id: 'p-panjabi', shop_id: SHOP, name: 'Premium Black Panjabi',
        name_bn: 'প্রিমিয়াম কালো পাঞ্জাবি', category: 'panjabi', aliases: ['পাঞ্জাবি'],
        price: 2850, quantity: 3, track_quantity: true, in_stock: true, is_active: true,
        tags: [], image_url: null, images: [],
        variants: [{ id: 'v-panjabi-xl', option_name: 'Size', option_value: 'XL', quantity: 2, is_active: true }],
    },
    {
        id: 'p-hoodie', shop_id: SHOP, name: 'Everyday Pullover Hoodie – White',
        name_bn: 'হুডি', category: 'hoodie', aliases: ['হুডি'],
        price: 1590, quantity: 2, track_quantity: true, in_stock: true, is_active: true,
        tags: [], image_url: null, images: [],
        variants: [{ id: 'v-hoodie-l', option_name: 'Size', option_value: 'L', quantity: 2, is_active: true }],
    },
]);

const injectContext = (ids, { presentation = null, now = BASE_NOW - 1000 } = {}) => ([{
    role: 'assistant',
    content: '(injected prior grounded turn)',
    sourceReferences: ids.map(id => ({
        kind: 'product', id, contextEligible: true,
        title: (mockCatalog.find(p => p.id === id) || {}).name || id,
    })),
    productPresentation: presentation,
    createdAt: new Date(now).toISOString(),
}]);

const callRoute = async (message, history, now = BASE_NOW) => {
    const llmBefore = mockLlmChat.mock.calls.length;
    const ragBefore = mockQueryData.mock.calls.length;
    const result = await route({
        shopId: SHOP, message, conversationId: CONV, history,
        language: 'mixed', systemPrompt: SYS, imageUrls: [],
        traceId: `wsc-${llmBefore}`, now: new Date(now),
    });
    const evidence = result.grounding || {};
    return {
        ...result,
        verifiedIds: (evidence.verifiedProducts || []).map(p => String(p.id)),
        llmCalls: mockLlmChat.mock.calls.length - llmBefore,
        ragCalls: mockQueryData.mock.calls.length - ragBefore,
    };
};

beforeEach(() => {
    mockCatalog = buildCatalog();
    mockFaqRows = [];
    mockLlmChat.mockClear();
    mockSearch.mockClear().mockResolvedValue(mockCatalog.filter(p => p.shop_id === SHOP));
    mockGetByIds.mockClear();
    mockQueryData.mockClear();
    mockRecordReadAction.mockClear();
});

describe('M3 — reference grammar is never an identity claim', () => {
    test('inflected incident forms resolve to zero identifying terms', () => {
        expect(grounding.identifyingTerms('32 সাইজটা আছে?')).toEqual([]);
        expect(grounding.identifyingTerms('এটা অন্য রং আছে?')).toEqual([]);
        expect(grounding.identifyingTerms('এটার দাম কত?')).toEqual([]);
        expect(grounding.identifyingTerms('আগেরটা দেখাও')).toEqual([]);
        expect(grounding.isAttributeOnlyQuery('32 সাইজটা আছে?')).toBe(true);
        expect(grounding.isAttributeOnlyQuery('এটা অন্য রং আছে?')).toBe(true);
    });
    test('product identity survives the stem-parity drop', () => {
        expect(grounding.identifyingTerms('জুতার দাম?')).toContain('shoes');
        expect(grounding.identifyingTerms('লাল জামা আছে?'))
            .toEqual(expect.arrayContaining(['red', 'dress']));
        expect(grounding.identifyingTerms('হুডি-র দাম কত?')).toContain('হুডি-র');
    });
});

describe('M2 — validated selection converges the context lane', () => {
    const rows = () => [mockCatalog.find(p => p.id === 'p-jeans'), mockCatalog.find(p => p.id === 'p-kurti')];
    test('a unique selection pointer narrows an unnamed size follow-up', () => {
        const evidence = grounding.resolveContextualAttributeEvidence({
            shopId: SHOP, message: '32 সাইজটা আছে?',
            contextProducts: rows(), selectedProductIds: ['p-jeans'],
        });
        expect(evidence.verifiedProducts.map(p => p.id)).toEqual(['p-jeans']);
    });
    test('pointers spread over several products stay ambiguous', () => {
        const evidence = grounding.resolveContextualAttributeEvidence({
            shopId: SHOP, message: '32 সাইজটা আছে?',
            contextProducts: rows(), selectedProductIds: ['p-jeans', 'p-kurti'],
        });
        expect(evidence.verifiedProducts.map(p => p.id)).toEqual(['p-jeans', 'p-kurti']);
    });
    test('no pointer keeps #361 continuity byte-identical', () => {
        const evidence = grounding.resolveContextualAttributeEvidence({
            shopId: SHOP, message: '32 সাইজটা আছে?', contextProducts: rows(),
        });
        expect(evidence.verifiedProducts.map(p => p.id)).toEqual(['p-jeans', 'p-kurti']);
    });
    test('an exclusion turn is never narrowed by a stale pointer', () => {
        const evidence = grounding.resolveContextualAttributeEvidence({
            shopId: SHOP, message: 'হুডি ছাড়া আর কী আছে?',
            contextProducts: rows(), selectedProductIds: ['p-jeans'],
        });
        expect(evidence.verifiedProducts.map(p => p.id)).toEqual(['p-jeans', 'p-kurti']);
    });
    test('router carries the pointer through to convergence', async () => {
        const r = await callRoute('32 সাইজটা আছে?', injectContext(['p-jeans', 'p-kurti'], {
            presentation: {
                shopId: SHOP,
                products: [{ id: 'p-jeans', selectedVariant: { id: 'v-jeans-32', option: 'Size', value: '32' } }],
            },
        }));
        expect(r.verifiedIds).toEqual(['p-jeans']);
        expect(r.clarifyReferents).toBe(false);
    });
});

describe('M1 — multi-context reference follow-ups clarify instead of enumerating', () => {
    test('size follow-up over 3 discussed products asks which one, facts-free', async () => {
        const r = await callRoute('32 সাইজটা আছে?', injectContext(['p-jeans', 'p-kurti', 'p-panjabi']));
        expect(r.source).toBe('grounding_ambiguous_products');
        expect(r.clarifyReferents).toBe(true);
        expect(r.confidence).toBe(1.0);
        expect(r.llmCalls).toBe(0);
        expect(r.response).not.toContain('৳');
        expect(r.response).toContain('Classic Blue Denim Jeans');
        expect(r.response).toContain('Premium Black Panjabi');
        // The discussed set survives as next-turn context, so a one-word
        // answer converges immediately (pinned by the M2 router test).
        const follow = await callRoute('পাঞ্জাবি', [...injectContext(['p-jeans', 'p-kurti', 'p-panjabi']),
            { role: 'user', content: '32 সাইজটা আছে?', createdAt: new Date(BASE_NOW).toISOString() },
            { role: 'assistant', content: r.response, sourceReferences: [
                { kind: 'product', id: 'p-jeans', contextEligible: true, title: 'Classic Blue Denim Jeans' },
                { kind: 'product', id: 'p-kurti', contextEligible: true, title: "Women's Floral Cotton Kurti" },
                { kind: 'product', id: 'p-panjabi', contextEligible: true, title: 'Premium Black Panjabi' },
            ], createdAt: new Date(BASE_NOW + 1000).toISOString() },
        ], BASE_NOW + 2000);
        expect(follow.verifiedIds).toContain('p-panjabi');
    });
    test('a follow-up that DOES claim an identity keeps deterministic resolution', async () => {
        const r = await callRoute('পাঞ্জাবির দাম কত?', injectContext(['p-jeans', 'p-kurti', 'p-panjabi']));
        expect(r.clarifyReferents).toBe(false);
        expect(r.verifiedIds).toEqual(['p-panjabi']);
        expect(r.llmCalls).toBe(0);
    });
    test('media requests over the discussed set keep the visual answer', async () => {
        const r = await callRoute('এগুলোর ছবি দেখাও', injectContext(['p-jeans', 'p-kurti', 'p-panjabi']));
        expect(r.clarifyReferents).toBe(false);
    });
});

describe('M4 — exclusion removes the ruled-out product', () => {
    test('category-word exclusion drops the named row from the set', async () => {
        const r = await callRoute('জিন্স বাদ দিয়ে আর কী আছে?',
            injectContext(['p-jeans', 'p-kurti', 'p-panjabi', 'p-hoodie']));
        expect(r.verifiedIds).not.toContain('p-jeans');
        expect(r.verifiedIds.sort()).toEqual(['p-hoodie', 'p-kurti', 'p-panjabi']);
    });
    test('excluding the only discussed product fails open, never empty', () => {
        const evidence = grounding.resolveContextualAttributeEvidence({
            shopId: SHOP, message: 'জিন্স বাদ দেন', contextProducts: [mockCatalog[0]],
        });
        expect(evidence.verifiedProducts.map(p => p.id)).toEqual(['p-jeans']);
    });
    // G-1 production proof (f835f3f6 @ 11:10:12Z): the bare 'ছাড়' substring in
    // PRICE_NEGOTIATION matched inside 'ছাড়া' and answered the exclusion turn
    // with the discount handoff. Now excluded-word-safe end to end.
    test('the exclusion particle no longer hijacks the price-negotiation tier', async () => {
        const r = await callRoute('হুডি ছাড়া আর কী আছে?',
            injectContext(['p-jeans', 'p-kurti', 'p-panjabi', 'p-hoodie']));
        expect(r.source).not.toBe('grounding_price_negotiation');
        expect(r.verifiedIds).not.toContain('p-hoodie');
        expect(r.verifiedIds.sort()).toEqual(['p-jeans', 'p-kurti', 'p-panjabi']);
    });
    test('genuine negotiation wording still answers as negotiation', async () => {
        const r = await callRoute('এটাতে কোনো ছাড় চলবে?', []);
        expect(r.source).toBe('grounding_price_negotiation');
    });
});

describe('M7 — exclusion also applies to the search lane (live-leg gap 23:35:45Z)', () => {
    test('the excluded noun phrase is attributed correctly', () => {
        expect(grounding.extractExcludedNoun('হুডি ছাড়া আর কী আছে?')).toBe('হুডি');
        expect(grounding.extractExcludedNoun('Classic Blue Denim Jeans বাদ দিয়ে আর কী আছে?'))
            .toBe('Classic Blue Denim Jeans');
        expect(grounding.extractExcludedNoun('anything other than the premium hoodie?')).toBeTruthy();
        expect(grounding.extractExcludedNoun('বাদ দিন')).toBeNull();
    });
    test('a fully named exclusion never verifies the ruled-out row', () => {
        const jeans = mockCatalog.find(p => p.id === 'p-jeans');
        const kurti = mockCatalog.find(p => p.id === 'p-kurti');
        const evidence = grounding.resolveProductEvidence({
            shopId: SHOP, message: 'Classic Blue Denim Jeans ছাড়া আর কী আছে?',
            candidates: [jeans, kurti],
        });
        expect(evidence.verifiedProducts.map(p => p.id)).not.toContain('p-jeans');
        expect(evidence.relatedProducts.map(p => p.id)).not.toContain('p-jeans');
    });
    test('no attributable noun keeps today\'s resolution byte-identical', () => {
        const jeans = mockCatalog.find(p => p.id === 'p-jeans');
        const kurti = mockCatalog.find(p => p.id === 'p-kurti');
        // 'বাদ দিন' names nothing to exclude: the filter must be a no-op and
        // resolution must equal the pre-M7 outcome (jeans row does not match
        // the bare cue word — NOT_FOUND, exactly as before the change).
        expect(grounding.filterExcludedCandidates({ shopId: SHOP, message: 'বাদ দিন', candidates: [jeans, kurti] }))
            .toEqual([jeans, kurti]);
        const evidence = grounding.resolveProductEvidence({
            shopId: SHOP, message: 'বাদ দিন', candidates: [jeans, kurti],
        });
        expect(evidence.verifiedProducts).toHaveLength(0);
    });
    test('router end-to-end: fresh thread exclusion never ships the excluded card', async () => {
        const r = await callRoute('Classic Blue Denim Jeans ছাড়া আর কী আছে?', []);
        expect(r.verifiedIds).not.toContain('p-jeans');
        expect(r.clarifyReferents).toBe(false);
        expect(r.llmCalls).toBe(0);
    });
});

describe('M5 — FAQ/cache tiers never preempt a live referent', () => {
    const colorFaq = {
        id: 'faq-color', shop_id: SHOP, is_active: true, status: 'published',
        category: 'রং', template_bn: 'আমাদের সব পোশাকের রং আছে এবং ছবিতে দেখানো হয়েছে।',
    };
    test('attribute follow-up over context bypasses the FAQ tier', async () => {
        mockFaqRows = [colorFaq];
        const r = await callRoute('এটা অন্য রং আছে?', injectContext(['p-jeans', 'p-kurti']));
        expect(r.source).not.toBe('faq');
        expect(r.clarifyReferents).toBe(true);
    });
    test('the same text without product context still answers from FAQ', async () => {
        mockFaqRows = [colorFaq];
        mockLlmChat.mockImplementationOnce(async () => ({
            text: 'রং ছবিতে দেখানো হয়েছে।', provider: 'fake',
        }));
        const r = await callRoute('এটা অন্য রং আছে?', []);
        expect(r.source).toBe('faq');
    });
});

describe('M6 — deterministic context turns pay nothing for RAG', () => {
    test('a context-lane attribute turn performs zero knowledge retrievals', async () => {
        const r = await callRoute('32 সাইজটা আছে?', injectContext(['p-jeans', 'p-kurti']));
        expect(r.ragCalls).toBe(0);
        expect(r.llmCalls).toBe(0);
    });
    test('policy-cued turns keep knowledge retrieval', async () => {
        const r = await callRoute('ডেলিভারি চার্জ কত?', injectContext(['p-jeans', 'p-kurti']));
        expect(r.ragCalls).toBe(1);
    });
    test('search lanes keep the knowledge tier', async () => {
        const r = await callRoute('নতুন শাড়ি এসেছে?', []);
        expect(r.ragCalls).toBe(1);
    });
    test('sub-floor prompts never reach the Gemini cachedContent API', async () => {
        const gemini = jest.requireActual('src/modules/ai/gemini-cache.service');
        const fetchSpy = jest.spyOn(globalThis, 'fetch')
            .mockResolvedValue({ ok: true, json: async () => ({ name: 'cachedContents/x' }) });
        const name = await gemini.getOrCreate(SHOP, 'y'.repeat(5000));
        expect(name).toBeNull();
        expect(fetchSpy).not.toHaveBeenCalled();
        fetchSpy.mockRestore();
    });
});
