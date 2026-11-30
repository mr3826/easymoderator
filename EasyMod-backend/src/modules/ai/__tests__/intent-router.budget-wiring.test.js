'use strict';

/**
 * PE-02 wiring: the deterministic customer-text constraints must reach the
 * retrieval call at query-construction time in route() — the text path, and a
 * budget in a photo caption on the photo path. Mocking strategy is copied
 * from intent-router.test.js (same collaborator set, all mocked) so this
 * exercises the real parser + real construction code, not a stub of either.
 *
 * Pins:
 *   1. Parsed bounds arrive as minPrice/maxPrice on searchByAttributes.
 *   2. The customer message itself is passed through VERBATIM (Bengali digits
 *      included) — normalization exists only inside the parser.
 *   3. No cue → null bounds → the pre-PE-02 call shape is unchanged.
 *   4. An explicit style term rides along as `attributes`.
 */

process.env.NODE_ENV = 'test';
// Requiring intent-router transitively loads src/utils/database/database-setup
// (via shop-operating-context → shop.entity). With no DATABASE_URL it falls
// back to the sqlite dialect, which on some hosts has no compiled sqlite3
// binding (see the same trap noted for grounding-boundary tests). No query is
// executed by this suite — everything DB-shaped is mocked — so a Postgres URL
// that never connects is the safe local/CI-common denominator.
process.env.DATABASE_URL = 'postgres://eval:eval@127.0.0.1:5432/easymod_unit_none';

const mockGetGeneration = jest.fn();
const mockRecordReadAction = jest.fn(async () => ({ recorded: true }));
const mockIntentEntries = new Map();

jest.mock('src/config/memory-cache', () => ({
    MemoryCache: class {
        async get(key) { return mockIntentEntries.get(key) || null; }
        async setex() { return 'OK'; }
        async del(key) { mockIntentEntries.delete(key); return 1; }
    },
}));
jest.mock('src/utils/shop-settings-cache', () => ({
    getShopSettingsGeneration: mockGetGeneration,
}));
jest.mock('src/modules/ai/llm.service', () => ({ chat: jest.fn() }));
jest.mock('src/modules/ai/bert-client.service', () => ({ classify: jest.fn(async () => null) }));
jest.mock('src/modules/ai/gemini-cache.service', () => ({ getOrCreate: jest.fn(async () => null) }));
jest.doMock(require.resolve('../action-gate'), () => ({ recordReadAction: (...args) => mockRecordReadAction(...args) }));
jest.mock('src/modules/knowledge/knowledge.service', () => ({ incrementFaqHit: jest.fn() }));
jest.mock('src/modules/product/product-search.service', () => ({
    searchByAttributes: jest.fn(),
    getProductsByIds: jest.fn(),
}));
jest.mock('src/modules/rag/rag.service', () => ({ queryData: jest.fn() }));
jest.mock('../../entities', () => ({
    Order: { findOne: jest.fn(async () => null) },
    FaqResponse: { findAll: jest.fn(async () => []), findOne: jest.fn(async () => null) },
}));

jest.resetModules();
const { route: routeIntent } = require('src/modules/ai/intent-router.service');
const llm = require('src/modules/ai/llm.service');
const productSearch = require('src/modules/product/product-search.service');
const rag = require('src/modules/rag/rag.service');
const { FaqResponse } = require('src/modules/entities');

const SHOP = 'shop-1';
const route = (params = {}) => routeIntent({
    conversationId: 'test-conversation-budget',
    traceId: 'test-trace-budget',
    ...params,
});

beforeEach(() => {
    jest.clearAllMocks();
    mockIntentEntries.clear();
    mockGetGeneration.mockResolvedValue(0);
    mockRecordReadAction.mockReset().mockResolvedValue({ recorded: true });
    llm.chat.mockResolvedValue({ text: 'ok', provider: 'gemini' });
    rag.queryData.mockResolvedValue({ results: [] });
    productSearch.searchByAttributes.mockResolvedValue([]);
    productSearch.getProductsByIds.mockResolvedValue([]);
    FaqResponse.findOne.mockResolvedValue(null);
});

const searchParams = () => productSearch.searchByAttributes.mock.calls.at(-1)[0];

describe('budget constraints at query construction (text path)', () => {
    test('Bengali-script budget reaches search params and the message stays verbatim', async () => {
        const message = 'শাড়ি ১০০০৳ এর নিচে';
        await route({ shopId: SHOP, message, systemPrompt: 'BASE', language: 'bn' });
        expect(productSearch.searchByAttributes).toHaveBeenCalledTimes(1);
        const params = searchParams();
        expect(params.minPrice).toBeNull();
        expect(params.maxPrice).toBe(1000);
        expect(params.query).toBe(message); // digits never normalized on the wire
        expect(params.attributes).toBeNull();
    });

    test('Banglish "1 hajar er niche" parses to ৳1000 max', async () => {
        await route({ shopId: SHOP, message: 'saree 1 hajar er niche', systemPrompt: 'BASE', language: 'mixed' });
        expect(searchParams().maxPrice).toBe(1000);
    });

    test('range with currency cue yields both bounds', async () => {
        await route({ shopId: SHOP, message: 'panjabi 1000-2000 taka', systemPrompt: 'BASE', language: 'en' });
        expect(searchParams()).toEqual(expect.objectContaining({ minPrice: 1000, maxPrice: 2000 }));
    });

    test('fail-open: no constraint phrasing keeps the pre-PE-02 null bounds', async () => {
        await route({ shopId: SHOP, message: 'do you have cotton saree?', systemPrompt: 'BASE', language: 'en' });
        const params = searchParams();
        expect(params.minPrice).toBeNull();
        expect(params.maxPrice).toBeNull();
        expect(params.attributes).toBeNull();
    });

    test('an explicit style term is carried as merchant-attribute filter', async () => {
        await route({ shopId: SHOP, message: 'formal panjabi under 2000', systemPrompt: 'BASE', language: 'en' });
        const params = searchParams();
        expect(params.attributes).toEqual({ style: 'formal' });
        expect(params.maxPrice).toBe(2000);
    });
});

describe('budget applies source-agnostically (vector-tier re-merge leak)', () => {
    test('an over-budget vector hit cannot re-enter the candidate set when SQL excluded it', async () => {
        const prevProvider = process.env.EMBEDDING_PROVIDER;
        process.env.EMBEDDING_PROVIDER = 'gemini'; // semantic product tier on
        try {
            productSearch.searchByAttributes.mockResolvedValue([{
                id: 'ok-1', shop_id: SHOP, name: 'Cotton Saree', price: 800,
                quantity: 5, track_quantity: false, in_stock: true, is_active: true, variants: [],
            }]);
            productSearch.getProductsByIds.mockResolvedValue([{
                id: 'ov-1', shop_id: SHOP, name: 'Silk Saree Deluxe', price: 1500,
                quantity: 2, track_quantity: false, in_stock: true, is_active: true, variants: [],
            }]);
            rag.queryData.mockResolvedValue({
                success: true,
                results: [{ score: 0.9, metadata: { type: 'product', product_id: 'ov-1' } }],
            });

            const result = await route({
                shopId: SHOP, message: 'saree under 1000', systemPrompt: 'BASE', language: 'en',
            });

            // SQL received the bound (max 1000) — the ov-1 row can only have
            // arrived through the vector re-merge path.
            expect(searchParams().maxPrice).toBe(1000);
            const verifiedIds = (result.grounding?.verifiedProducts || []).map((p) => p.id);
            expect(verifiedIds).not.toContain('ov-1');
            // Alternatives render from the same filtered candidate list, so
            // the over-budget row must not be offered either.
            expect(result.response).not.toContain('Silk Saree Deluxe');
            expect(result.response).not.toContain('1500');
        } finally {
            if (prevProvider === undefined) delete process.env.EMBEDDING_PROVIDER;
            else process.env.EMBEDDING_PROVIDER = prevProvider;
        }
    });
});

describe('budget constraints on the photo path (caption is customer text)', () => {
    test('a budget in the caption filters candidates', async () => {
        process.env.AI_PHOTO_MATCH_ENABLED = 'false';
        try {
            await route({
                shopId: SHOP,
                message: 'ei shari ta 800 tk er niche',
                imageUrls: ['https://cdn.example.com/customer-photo-1.jpg'],
                systemPrompt: 'BASE',
                language: 'mixed',
            });
            expect(productSearch.searchByAttributes).toHaveBeenCalledTimes(1);
            expect(searchParams().maxPrice).toBe(800);
        } finally {
            delete process.env.AI_PHOTO_MATCH_ENABLED;
        }
    });
});
