'use strict';

/**
 * M06 R6 — router-level variant truth: the deterministic availability reply
 * must never answer an explicit option request with a bare parent-level
 * "in stock" claim. Unavailable combinations are honest, valid combinations
 * list per-variant price/availability, backorder is labeled distinctly, and
 * the plain no-variant parent-stock answer is preserved (positive control).
 *
 * Harness mirrors intent-router.test.js: collaborators mocked, real
 * grounding + presentation + renderer.
 */

process.env.NODE_ENV = 'test';

const mockGetGeneration = jest.fn();
const mockRecordReadAction = jest.fn(async () => ({ recorded: true }));
const mockIntentEntries = new Map();

jest.mock('src/config/memory-cache', () => ({
    MemoryCache: class {
        async get(key) { return mockIntentEntries.get(key) || null; }
        async setex(key, _ttl, value) { mockIntentEntries.set(key, value); return 'OK'; }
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
const route = (params = {}) => routeIntent({
    conversationId: 'm06-conversation',
    traceId: 'm06-trace',
    ...params,
});
const llm = require('src/modules/ai/llm.service');
const productSearch = require('src/modules/product/product-search.service');
const rag = require('src/modules/rag/rag.service');
const { FaqResponse } = require('src/modules/entities');

const SHOP = 'shop-m06';

const v = (id, optionValue, price, quantity, extra = {}) => ({
    id, option_name: 'Color / Size', option_value: optionValue, price, quantity, is_active: true, ...extra,
});

const denim = (variants, overrides = {}) => ({
    id: 'p-denim',
    shop_id: SHOP,
    name: 'Classic Blue Denim Jeans',
    price: 1290,
    is_active: true,
    in_stock: true,
    track_quantity: true,
    quantity: variants.reduce((sum, variant) => sum + (variant.quantity || 0), 0),
    allow_backorder: false,
    variants,
    images: [],
    ...overrides,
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

describe('M06 R6 — explicit option requests never get a bare parent in-stock claim', () => {
    const conflicting = denim([
        v('v-blue-32', 'Blue / 32', 1290, 5),
        v('v-black-34', 'Black / 34', 1390, 3),
    ]);

    test('"black 32 আছে?" against Blue/32 + Black/34 → honest unavailable + live options, zero LLM', async () => {
        productSearch.searchByAttributes.mockResolvedValue([conflicting]);
        const result = await route({ shopId: SHOP, message: 'denim jeans black 32 আছে?', systemPrompt: 'BASE', language: 'bn' });
        expect(result.source).toBe('grounding_product_presentation');
        expect(result.response).not.toMatch(/স্টকে আছে।/);
        expect(result.response).toContain('নেই');
        // live options stay visible so the customer can pick a real SKU
        expect(result.response).toContain('Blue');
        expect(result.response).toContain('Black');
        expect(result.productPresentation.products[0].variantResolution).toBe('EXPLICIT_UNAVAILABLE');
        expect(llm.chat).not.toHaveBeenCalled();
    });

    test('"36 সাইজটা আছে?" (no such size) → honest unavailable, never parent in-stock', async () => {
        productSearch.searchByAttributes.mockResolvedValue([conflicting]);
        const result = await route({ shopId: SHOP, message: 'denim jeans 36 সাইজটা আছে?', systemPrompt: 'BASE', language: 'bn' });
        expect(result.source).toBe('grounding_product_presentation');
        expect(result.response).not.toMatch(/স্টকে আছে।/);
        expect(result.response).toContain('নেই');
        expect(result.productPresentation.products[0].variantResolution).toBe('EXPLICIT_UNAVAILABLE');
        expect(llm.chat).not.toHaveBeenCalled();
    });

    test('"32 সাইজটা আছে?" with Blue/32 + Black/32(qty 0) → both combos listed with honest per-variant availability', async () => {
        const combos = denim([
            v('v-blue-32', 'Blue / 32', 1290, 5),
            v('v-black-32', 'Black / 32', 1390, 0),
        ]);
        productSearch.searchByAttributes.mockResolvedValue([combos]);
        const result = await route({ shopId: SHOP, message: 'denim jeans 32 সাইজটা আছে?', systemPrompt: 'BASE', language: 'bn' });
        expect(result.source).toBe('grounding_product_presentation');
        expect(result.productPresentation.products[0].variantResolution).toBe('MATCHED_COMBINATIONS');
        expect(result.response).toContain('Blue');
        expect(result.response).toContain('Black');
        // the zero-stock combination must be labeled out of stock, not hidden
        expect(result.response).toContain('স্টকে নেই');
        expect(llm.chat).not.toHaveBeenCalled();
    });

    test('backorder variant keeps its distinct প্রি-অর্ডার label (no in-stock claim)', async () => {
        const backorder = denim([v('v-blue-32', 'Blue / 32', 1290, 0)], { allow_backorder: true, quantity: 0 });
        productSearch.searchByAttributes.mockResolvedValue([backorder]);
        const result = await route({ shopId: SHOP, message: 'denim jeans 32 সাইজটা আছে?', systemPrompt: 'BASE', language: 'bn' });
        expect(result.source).toBe('grounding_product_presentation');
        expect(result.response).toMatch(/প্রি-অর্ডার/);
        expect(result.response).not.toMatch(/স্টকে আছে।/);
        expect(llm.chat).not.toHaveBeenCalled();
    });

    test('no-variant product still gets the plain parent stock answer (positive control)', async () => {
        const plain = denim([], { quantity: 7 });
        productSearch.searchByAttributes.mockResolvedValue([plain]);
        const result = await route({ shopId: SHOP, message: 'denim jeans স্টকে আছে?', systemPrompt: 'BASE', language: 'bn' });
        expect(result.source).toBe('grounding_product_presentation');
        expect(result.response).toContain('স্টকে আছে।');
        expect(llm.chat).not.toHaveBeenCalled();
    });

    test('no-variant parent at zero with allow_backorder → distinct backorder copy, not in-stock', async () => {
        const plainBackorder = denim([], { quantity: 0, allow_backorder: true });
        productSearch.searchByAttributes.mockResolvedValue([plainBackorder]);
        const result = await route({ shopId: SHOP, message: 'denim jeans স্টকে আছে?', systemPrompt: 'BASE', language: 'bn' });
        expect(result.source).toBe('grounding_product_presentation');
        expect(result.response).toMatch(/প্রি-অর্ডার/);
        expect(result.response).not.toMatch(/স্টকে আছে।/);
        expect(llm.chat).not.toHaveBeenCalled();
    });
});