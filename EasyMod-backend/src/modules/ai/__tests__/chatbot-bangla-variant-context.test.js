'use strict';

/**
 * Practical Bangla/Banglish product-context regression with synthetic products
 * whose variants overlap across products.
 *
 *   - "এই জিন্সটার দাম কত?" selects the one jeans product among overlapping
 *     Colour/Size options; the uniquely selected item stays selected across
 *     "আর কী রঙ আছে?" and "সাইজ চল্লিশ আছে?".
 *   - Ambiguous references over a two-product context ask for clarification.
 *   - An explicit product switch ("শার্টটার দাম কত?") replaces the context.
 *   - Another tenant's catalog row can never appear in verified evidence.
 */

process.env.NODE_ENV = 'test';
process.env.INTENT_ROUTER_DISABLED = 'false';
process.env.AI_VISION_ENABLED = 'false';
process.env.AI_PHOTO_MATCH_ENABLED = 'false';

const SHOP = 'shop-context-bn';
const OTHER_SHOP = 'shop-context-other';
const CONV = 'conv-context-bn';
const BASE_NOW = Date.parse('2026-12-22T13:00:00.000Z');
const SYS = 'Synthetic shop assistant. Use only live verified catalog evidence.';

let mockCatalog = [];
const mockLlmChat = jest.fn(async () => ({ text: 'LLM_DEFAULT (synthetic)', provider: 'fake' }));
const mockSearch = jest.fn(async () => []);
const mockGetByIds = jest.fn(async (ids, shopId) => mockCatalog
    .filter((p) => p.shop_id === shopId && ids.map(String).includes(String(p.id))));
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
    stripImageBlocks: (m) => m,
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
    FaqResponse: { findAll: jest.fn(async () => []), findOne: jest.fn(async () => null) },
}));

const { route } = require('src/modules/ai/intent-router.service');

const buildCatalog = () => ([
    {
        id: 'p-jeans', shop_id: SHOP, name: 'Classic Blue Denim Jeans',
        name_bn: 'ক্লাসিক নীল ডেনিম জিন্স', category: 'jeans', aliases: ['ডেনিম জিন্স', 'জিন্স'],
        price: 1290, quantity: 9, track_quantity: true, in_stock: true, is_active: true,
        ai_color: 'blue', ai_material: 'denim', tags: ['denim'], image_url: null, images: [],
        variants: [
            { id: 'v-jeans-color-blue', product_id: 'p-jeans', option_name: 'Color', option_value: 'Blue', quantity: 5, is_active: true },
            { id: 'v-jeans-color-black', product_id: 'p-jeans', option_name: 'Color', option_value: 'Black', quantity: 2, is_active: true },
            { id: 'v-jeans-size-32', product_id: 'p-jeans', option_name: 'Size', option_value: '32', quantity: 3, is_active: true },
            { id: 'v-jeans-size-40', product_id: 'p-jeans', option_name: 'Size', option_value: '40', quantity: 3, is_active: true },
        ],
    },
    {
        id: 'p-shirt', shop_id: SHOP, name: 'Cotton Casual Shirt',
        name_bn: 'কটন ক্যাজুয়াল শার্ট', category: 'shirt', aliases: ['শার্ট'],
        price: 850, quantity: 6, track_quantity: true, in_stock: true, is_active: true,
        ai_color: 'white', ai_material: 'cotton', tags: ['shirt'], image_url: null, images: [],
        variants: [
            { id: 'v-shirt-color-white', product_id: 'p-shirt', option_name: 'Color', option_value: 'White', quantity: 3, is_active: true },
            { id: 'v-shirt-color-blue', product_id: 'p-shirt', option_name: 'Color', option_value: 'Blue', quantity: 1, is_active: true },
            { id: 'v-shirt-size-m', product_id: 'p-shirt', option_name: 'Size', option_value: 'M', quantity: 2, is_active: true },
            { id: 'v-shirt-size-40', product_id: 'p-shirt', option_name: 'Size', option_value: '40', quantity: 1, is_active: true },
        ],
    },
    {
        id: 'p-other-jeans', shop_id: OTHER_SHOP, name: 'Other Tenant Jeans',
        name_bn: 'অন্য দোকানের জিন্স', category: 'jeans', aliases: ['ডেনিম জিন্স', 'জিন্স'],
        price: 333, quantity: 9, track_quantity: true, in_stock: true, is_active: true,
        ai_color: 'blue', ai_material: 'denim', tags: ['denim'], image_url: null, images: [],
        variants: [
            { id: 'v-other-color-blue', product_id: 'p-other-jeans', option_name: 'Color', option_value: 'Blue', quantity: 9, is_active: true },
            { id: 'v-other-size-40', product_id: 'p-other-jeans', option_name: 'Size', option_value: '40', quantity: 9, is_active: true },
        ],
    },
]);

const assistantTurn = (result, at) => ({
    role: 'assistant',
    content: result.response,
    sourceReferences: result.sourceReferences || null,
    grounding: result.grounding,
    productPresentation: result.productPresentation,
    createdAt: new Date(at).toISOString(),
});

const callRoute = async (message, history = [], now = BASE_NOW) => {
    const result = await route({
        shopId: SHOP,
        message,
        conversationId: CONV,
        history,
        language: 'mixed',
        systemPrompt: SYS,
        imageUrls: [],
        traceId: `bn-context-${Date.now()}`,
        now: new Date(now),
    });
    const evidence = result.grounding || {};
    return {
        ...result,
        verifiedIds: (evidence.verifiedProducts || []).map((p) => String(p.id)),
    };
};

beforeEach(() => {
    jest.clearAllMocks();
    mockCatalog = buildCatalog();
    mockLlmChat.mockResolvedValue({ text: 'LLM_DEFAULT (synthetic)', provider: 'fake' });
    mockSearch.mockClear().mockResolvedValue(mockCatalog.filter((p) => p.shop_id === SHOP));
    mockGetByIds.mockImplementation(async (ids, shopId) => mockCatalog
        .filter((p) => p.shop_id === shopId && ids.map(String).includes(String(p.id))));
    mockQueryData.mockResolvedValue({ success: true, results: [] });
    mockRecordReadAction.mockReset().mockResolvedValue({ recorded: false, reasonCode: 'domain_agent_runtime_disabled' });
});

describe('Bangla/Banglish variant context regression', () => {
    test('the exact three-question jeans sequence keeps the uniquely selected item selected', async () => {
        const turn1 = await callRoute('এই জিন্সটার দাম কত?');
        expect(turn1.verifiedIds).toEqual(['p-jeans']);
        expect(turn1.response).toMatch(/1,290|1290/);
        expect(turn1.response).not.toMatch(/850|333/);

        const history1 = [assistantTurn(turn1, BASE_NOW)];
        const turn2 = await callRoute('আর কী রঙ আছে?', history1, BASE_NOW + 1000);
        expect(turn2.verifiedIds).toEqual(['p-jeans']);
        expect(turn2.response).toMatch(/Blue/i);
        expect(turn2.response).toMatch(/Black/i);
        expect(turn2.response).not.toMatch(/White/i);

        const history2 = [...history1, assistantTurn(turn2, BASE_NOW + 1000)];
        const turn3 = await callRoute('সাইজ চল্লিশ আছে?', history2, BASE_NOW + 2000);
        expect(turn3.verifiedIds).toEqual(['p-jeans']);
        expect(turn3.response).toMatch(/40|চল্লিশ/);
        expect(turn3.response).toMatch(/yes|available|আছে|স্টকে/i);
    });

    test('ambiguous references over a two-product context ask for clarification without cards', async () => {
        const context = [{
            role: 'assistant',
            content: '(prior list)',
            sourceReferences: [
                { kind: 'product', id: 'p-jeans', contextEligible: true, title: 'Classic Blue Denim Jeans' },
                { kind: 'product', id: 'p-shirt', contextEligible: true, title: 'Cotton Casual Shirt' },
            ],
            createdAt: new Date(BASE_NOW - 1000).toISOString(),
        }];

        const colour = await callRoute('আর কী রঙ আছে?', context);
        expect(colour.clarifyReferents).toBe(true);
        expect(colour.productPresentation).toBeNull();
        expect(colour.response).toBeTruthy();
        expect(colour.response).not.toMatch(/৳|price/i);

        const size = await callRoute('সাইজ চল্লিশ আছে?', context, BASE_NOW + 1000);
        // Both products own a Size 40 option; the reply must ask which product
        // instead of silently picking one.
        expect(size.source).toBe('grounding_ambiguous_products');
        expect(size.verifiedIds).toEqual(expect.arrayContaining(['p-jeans', 'p-shirt']));
        expect(size.response).toMatch(/kon product|which product|কোন পণ্য|কোনটি/i);
        expect(size.response).toMatch(/Classic Blue Denim Jeans/);
        expect(size.response).toMatch(/Cotton Casual Shirt/);
    });

    test('an explicit product switch replaces the context for subsequent variant questions', async () => {
        const turn1 = await callRoute('এই জিন্সটার দাম কত?');
        expect(turn1.verifiedIds).toEqual(['p-jeans']);

        const history1 = [assistantTurn(turn1, BASE_NOW)];
        const turn2 = await callRoute('shirt tar dam koto?', history1, BASE_NOW + 1000);
        expect(turn2.verifiedIds).toEqual(['p-shirt']);
        expect(turn2.response).toMatch(/850/);
        expect(turn2.response).not.toMatch(/1,290|1290/);

        const history2 = [...history1, assistantTurn(turn2, BASE_NOW + 1000)];
        const turn3 = await callRoute('আর কী রঙ আছে?', history2, BASE_NOW + 2000);
        expect(turn3.verifiedIds).toEqual(['p-shirt']);
        expect(turn3.response).toMatch(/White/i);
        expect(turn3.response).not.toMatch(/Black/i);

        const history3 = [...history2, assistantTurn(turn3, BASE_NOW + 2000)];
        const turn4 = await callRoute('সাইজ চল্লিশ আছে?', history3, BASE_NOW + 3000);
        expect(turn4.verifiedIds).toEqual(['p-shirt']);
        expect(turn4.response).toMatch(/40|চল্লিশ/);
    });

    test('another tenant catalog row can never appear in verified evidence or the reply', async () => {
        // Simulate an upstream search leak: the other tenant's row is returned.
        mockSearch.mockResolvedValue([mockCatalog[0], mockCatalog[2]]);
        mockGetByIds.mockImplementation(async (ids) => mockCatalog
            .filter((p) => ids.map(String).includes(String(p.id))));

        const result = await callRoute('জিন্সের দাম কত?');

        expect(result.verifiedIds).toContain('p-jeans');
        expect(result.verifiedIds).not.toContain('p-other-jeans');
        expect(result.response).toMatch(/1,290|1290/);
        expect(result.response).not.toMatch(/333|Other Tenant Jeans|অন্য দোকানের জিন্স/);
    });
});
