'use strict';

/**
 * Batch 3 / amendment §7 (B5) — order-status evidence integrity.
 *
 * Contracts under test, both inside the Stage 1.5 read path of
 * intent-router.service.js (order-lookup region + digit branch ONLY):
 *
 *  A. EXISTS vs KNOWN — a found order whose authoritative order_status is
 *     missing must never print an invented status word (`|| 'processing'`);
 *     payment status stays distinct from fulfillment status; the lookup stays
 *     tenant+customer scoped so a same-number order owned by another customer
 *     or shop leaks nothing; authorized human handoff is preserved; the fix
 *     lives in the existing order-status read path (no second service).
 *
 *  B. digit interception — /\b(\d{5,8})\b/ may hijack a message into the order
 *     lookup only on precedence (check order as implemented in
 *     resolveOrderNumberToken, intent-router.service.js:377-397):
 *       P1 standalone bare number (customer replying to "send your order number")
 *       P2 price-token context (currency mark / budget cue → money, NOT an order)
 *       P3 order-authorized context (order-domain word beside the token)
 *       P4 default: route normally.
 *     Exact customer-authorized lookup behavior is unchanged.
 */

process.env.NODE_ENV = 'test';

const mockCacheSetex = jest.fn();

jest.mock('src/config/memory-cache', () => ({
    MemoryCache: class {
        async get() { return null; }
        async setex(...args) { return mockCacheSetex(...args); }
        async del() { return 1; }
    },
}));
jest.mock('src/utils/shop-settings-cache', () => ({
    getShopSettingsGeneration: jest.fn(async () => 0),
}));
jest.mock('src/modules/ai/llm.service', () => ({ chat: jest.fn() }));
jest.mock('src/modules/ai/bert-client.service', () => ({ classify: jest.fn(async () => null) }));
jest.mock('src/modules/ai/gemini-cache.service', () => ({ getOrCreate: jest.fn(async () => null) }));
jest.mock('src/modules/ai/prompt-sanitizer.service', () => ({ scrubPII: (value) => value }));
jest.mock('src/modules/knowledge/knowledge.service', () => ({ incrementFaqHit: jest.fn() }));
jest.mock('src/modules/product/product-search.service', () => ({
    searchByAttributes: jest.fn(),
    getProductsByIds: jest.fn(),
}));
jest.mock('src/modules/rag/rag.service', () => ({ queryData: jest.fn() }));
jest.mock('src/modules/entities', () => ({
    Conversation: { findOne: jest.fn() },
    Order: { findOne: jest.fn() },
    AuditLog: { create: jest.fn(async values => values) },
    FaqResponse: { findAll: jest.fn(async () => []), findOne: jest.fn(async () => null) },
}));

const { route } = require('src/modules/ai/intent-router.service');
const { Conversation, Order } = require('src/modules/entities');
const llm = require('src/modules/ai/llm.service');
const productSearch = require('src/modules/product/product-search.service');
const rag = require('src/modules/rag/rag.service');

const SHOP = 'shop-1';
const CONV = 'conversation-1';

// The words a missing order_status must NEVER be papered over with.
const INVENTED_STATUS_WORDS = /\b(processing|confirmed|shipped|delivered|packed|packing)\b/i;

beforeEach(() => {
    jest.clearAllMocks();
    llm.chat.mockResolvedValue({ text: 'ok from llm', provider: 'gemini' });
    rag.queryData.mockResolvedValue({ results: [] });
    productSearch.searchByAttributes.mockResolvedValue([]);
    productSearch.getProductsByIds.mockResolvedValue([]);
});

const ask = (message, extra = {}) => route({
    shopId: SHOP,
    conversationId: CONV,
    message,
    ...extra,
});

// Order.findOne backed by a tiny table so scope predicates are REAL: a row is
// returned only when shop_id + order_number + customer_id ALL match the where.
const orderTable = (rows) => Order.findOne.mockImplementation(async ({ where = {} } = {}) => {
    const hit = rows.find(row => row.shop_id === where.shop_id
        && row.order_number === where.order_number
        && row.customer_id === where.customer_id);
    return hit ? { ...hit } : null;
});

describe('A — order-status EXISTS vs KNOWN (no invented status words)', () => {
    test('a found order with NULL order_status answers honestly instead of inventing "processing" (en)', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });
        orderTable([{
            shop_id: SHOP, customer_id: 'customer-a', order_number: '222222',
            order_status: null, payment_status: null, delivery_status: null, delivery_tracking_code: null,
        }]);

        const result = await ask('order 222222 status?', { language: 'en' });

        // EXISTS is known: the order itself is acknowledged…
        expect(result.response).toContain('Order #222222');
        // …KNOWN is honest: no invented word anywhere, explicit not-yet-available.
        expect(result.response).not.toMatch(INVENTED_STATUS_WORDS);
        expect(result.response).toMatch(/not yet available/i);
        expect(result.source).toBe('exact_match');
        expect(result.humanRequired).toBeUndefined();
        expect(llm.chat).not.toHaveBeenCalled();
    });

    test('an EMPTY-STRING order_status is unknown too, not "processing"', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });
        orderTable([{
            shop_id: SHOP, customer_id: 'customer-a', order_number: '222223',
            order_status: '', payment_status: null, delivery_status: null, delivery_tracking_code: null,
        }]);

        const result = await ask('order 222223 status?', { language: 'en' });

        expect(result.response).toContain('Order #222223');
        expect(result.response).not.toMatch(INVENTED_STATUS_WORDS);
        expect(result.response).toMatch(/not yet available/i);
    });

    test('bn customers get the honest unknown-status wording in Bangla, with no invented word', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });
        orderTable([{
            shop_id: SHOP, customer_id: 'customer-a', order_number: '222224',
            order_status: null, payment_status: null, delivery_status: null, delivery_tracking_code: null,
        }]);

        const result = await ask('order 222224 er status bangla', { language: 'bn' });

        expect(result.response).toContain('Order #222224');
        expect(result.response).toMatch(/জানানো হয়নি/);
        expect(result.response).not.toMatch(INVENTED_STATUS_WORDS);
    });

    test('a present authoritative order_status is still shown verbatim (no over-correction)', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });
        orderTable([{
            shop_id: SHOP, customer_id: 'customer-a', order_number: '222225',
            order_status: 'placed', payment_status: 'unpaid', delivery_status: 'pending', delivery_tracking_code: null,
        }]);

        const result = await ask('order 222225 status?', { language: 'en' });

        expect(result.response).toMatch(/Status:\s*placed/);
        expect(result.response).not.toMatch(/not yet available/i);
        expect(result.source).toBe('exact_match');
    });

    test('payment status is never merged into (or used to invent) the fulfillment status', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });
        orderTable([{
            shop_id: SHOP, customer_id: 'customer-a', order_number: '222226',
            order_status: null, payment_status: 'paid', delivery_status: null, delivery_tracking_code: null,
        }]);

        const result = await ask('order 222226 status?', { language: 'en' });

        // Payment line present, payment stays under its own label…
        expect(result.response).toMatch(/Payment:\s*paid/);
        // …and the missing order/fulfillment status is NOT answered with the
        // payment value nor any invented word.
        expect(result.response).not.toMatch(/Status:\s*paid/i);
        expect(result.response).not.toMatch(INVENTED_STATUS_WORDS);
        expect(result.response).toMatch(/not yet available/i);
    });

    test('a same order_number owned by another customer or another shop leaks nothing', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });
        // The other rows EXIST with sensitive status/tracking values, but under
        // different scope keys — a correctly scoped query must never see them.
        orderTable([
            {
                shop_id: SHOP, customer_id: 'customer-b', order_number: '777777',
                order_status: 'delivered', payment_status: 'paid', delivery_status: 'delivered',
                delivery_tracking_code: 'TRACK-SECRET-B',
            },
            {
                shop_id: 'shop-2', customer_id: 'customer-a', order_number: '777777',
                order_status: 'shipped', payment_status: 'paid', delivery_status: 'shipped',
                delivery_tracking_code: 'TRACK-SECRET-S2',
            },
        ]);

        const result = await ask('order 777777 status?', { language: 'en' });

        // Lookup is tenant+customer pinned.
        expect(Order.findOne).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ shop_id: SHOP, customer_id: 'customer-a', order_number: '777777' }),
        }));
        // Nothing leaks; the customer gets the preserved human handoff instead.
        expect(result.source).toBe('order_status_handoff');
        expect(result.humanRequired).toBe(true);
        expect(result.response).not.toMatch(/delivered|shipped|TRACK-SECRET/i);
        expect(mockCacheSetex).not.toHaveBeenCalled();
        expect(llm.chat).not.toHaveBeenCalled();
    });

    test('unknown order (not found) still routes to the honest human handoff', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });
        Order.findOne.mockResolvedValue(null);

        const result = await ask('order 999999 status?', { language: 'en' });

        expect(result.source).toBe('order_status_handoff');
        expect(result.humanRequired).toBe(true);
        expect(result.response).not.toMatch(INVENTED_STATUS_WORDS);
        expect(llm.chat).not.toHaveBeenCalled();
    });
});

describe('B — digit-branch precedence (no hijack of product/budget numerics)', () => {
    test('P3: "order 12345" keeps the exact authorized lookup', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });
        orderTable([{
            shop_id: SHOP, customer_id: 'customer-a', order_number: '12345',
            order_status: 'placed', payment_status: null, delivery_status: null, delivery_tracking_code: null,
        }]);

        const result = await ask('order 12345', { language: 'en' });

        expect(Order.findOne).toHaveBeenCalledWith(expect.objectContaining({
            where: { shop_id: SHOP, order_number: '12345', customer_id: 'customer-a' },
        }));
        expect(result.source).toBe('exact_match');
        expect(llm.chat).not.toHaveBeenCalled();
    });

    test('P1: standalone bare number "123456" keeps the exact authorized lookup', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });
        orderTable([{
            shop_id: SHOP, customer_id: 'customer-a', order_number: '123456',
            order_status: 'placed', payment_status: null, delivery_status: null, delivery_tracking_code: null,
        }]);

        const result = await ask('123456', { language: 'en' });

        expect(Order.findOne).toHaveBeenCalledWith(expect.objectContaining({
            where: { shop_id: SHOP, order_number: '123456', customer_id: 'customer-a' },
        }));
        expect(result.source).toBe('exact_match');
        expect(llm.chat).not.toHaveBeenCalled();
    });

    test('P1: "#123456" is still the order-number reply', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });
        orderTable([{
            shop_id: SHOP, customer_id: 'customer-a', order_number: '123456',
            order_status: 'placed', payment_status: null, delivery_status: null, delivery_tracking_code: null,
        }]);

        await ask('#123456', { language: 'en' });

        expect(Order.findOne).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ order_number: '123456' }),
        }));
        expect(llm.chat).not.toHaveBeenCalled();
    });

    test('P3: "tracking 786554" stays order-domain — lookup attempted, handoff on miss, LLM never unbound', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });
        Order.findOne.mockResolvedValue(null);

        const result = await ask('tracking 786554', { language: 'en' });

        expect(Order.findOne).toHaveBeenCalled();
        expect(result.source).toBe('order_status_handoff');
        expect(result.humanRequired).toBe(true);
        expect(llm.chat).not.toHaveBeenCalled();
    });

    test('P2: "৳1200 er saree" (4-digit) never entered the digit branch, before or after the fix', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });

        const result = await ask('৳1200 er saree ache?', { language: 'mixed' });

        // REPRO-MAP NEGATIVE: \b\d{5,8}\b does not match a 4-digit amount, so
        // this variant was never hijacked — pinned so the fix keeps it free.
        // The product/budget pipeline (searchByAttributes) must own the turn.
        expect(Order.findOne).not.toHaveBeenCalled();
        expect(result.source).not.toBe('order_status_handoff');
        expect(productSearch.searchByAttributes).toHaveBeenCalled();
    });

    test('P2: "under 1200" (4-digit) likewise never hijacked', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });

        const result = await ask('under 1200', { language: 'en' });

        expect(Order.findOne).not.toHaveBeenCalled();
        expect(result.source).not.toBe('order_status_handoff');
        expect(productSearch.searchByAttributes).toHaveBeenCalled();
    });

    test('P2: "৳12000 er saree" is a product/budget query, not an order lookup', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });

        const result = await ask('৳12000 er saree ache?', { language: 'mixed' });

        // Not hijacked into the order path, and it DOES continue to live
        // product retrieval (the customer still gets a product answer).
        expect(Order.findOne).not.toHaveBeenCalled();
        expect(result.source).not.toBe('order_status_handoff');
        expect(productSearch.searchByAttributes).toHaveBeenCalled();
    });

    test('P2: "under 12000 tk" is a budget query, not an order lookup', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });

        const result = await ask('under 12000 tk ache?', { language: 'en' });

        expect(Order.findOne).not.toHaveBeenCalled();
        expect(result.source).not.toBe('order_status_handoff');
        // PE-02 budget parser receives the number the order branch released.
        expect(productSearch.searchByAttributes).toHaveBeenCalledWith(
            expect.objectContaining({ maxPrice: 12000 }),
        );
    });

    test('P2: bare "৳123456" is a price token, not the order-number reply rule', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });

        const result = await ask('৳123456', { language: 'mixed' });

        expect(Order.findOne).not.toHaveBeenCalled();
        expect(result.source).not.toBe('order_status_handoff');
    });

    test('time token "12:00 am" never fires the digit branch', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });

        const result = await ask('call at 12:00 am', { language: 'en' });

        expect(Order.findOne).not.toHaveBeenCalled();
        expect(result.source).not.toBe('order_status_handoff');
    });

    test('P4: spaced phone number "0171 2345678" routes normally, not as an order', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });

        const result = await ask('call 0171 2345678 please', { language: 'en' });

        expect(Order.findOne).not.toHaveBeenCalled();
        expect(result.source).not.toBe('order_status_handoff');
    });

    test('P4: product-model numeric "saree model 123456 available?" routes normally', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });

        const result = await ask('saree model 123456 available?', { language: 'en' });

        expect(Order.findOne).not.toHaveBeenCalled();
        expect(result.source).not.toBe('order_status_handoff');
        expect(productSearch.searchByAttributes).toHaveBeenCalled();
    });

    test('image messages keep skipping the digit branch entirely (existing guard)', async () => {
        Conversation.findOne.mockResolvedValue({ customer_id: 'customer-a' });

        const result = await ask('where is order 123456?', { imageUrls: ['https://cdn.example/photo.jpg'] });

        // The image guard precedes the digit match: no order lookup is attempted.
        expect(Order.findOne).not.toHaveBeenCalled();
        expect(result.source).not.toBe('order_status_handoff');
    });
});
