/**
 * Step-machine behavior tests for OrderSessionService.handleCurrentStep:
 *
 * 1. COLLECTING_NAME must not swallow a bare confirmation ("confirm korun",
 *    "ok") as the customer's name — re-prompts instead. Exact-match only, so
 *    real names that merely contain a confirm word ("Jia") still pass.
 * 2. ORDER_SUMMARY confirmation issues the customer's invoice and appends it
 *    to the success message; invoice failure never un-confirms the order.
 */

jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: { define: jest.fn(() => ({})), transaction: jest.fn() },
}));
jest.mock('../order.service', () => ({
    createOrderInternal: jest.fn(),
}));
jest.mock('../../payment/self-mfs-handler.service', () => ({ verifyPaymentScreenshot: jest.fn() }));
jest.mock('../../rto-shield/rto-shield.service', () => ({ checkPhone: jest.fn() }));
jest.mock('../../product/product-search.service', () => ({
    checkStock: jest.fn(),
    searchForOrder: jest.fn(),
}));
// Contextual-commerce §6: matchTypedVariant reads concrete variant rows. The
// default empty set keeps every legacy step test on its exact prior path;
// variant-disambiguation tests override findAll per case.
jest.mock('../../product/product-variant.entity', () => ({ findAll: jest.fn(async () => []) }));
jest.mock('../../ai/image-product-matcher.service', () => ({
    matchImageMessage: jest.fn(),
}));
jest.mock('../../customer/customer.entity', () => ({ findByPk: jest.fn() }));
jest.mock('../../shop/shop.entity', () => ({ findByPk: jest.fn() }));
jest.mock('../../payment/payment-config.entity', () => ({ findAll: jest.fn() }));
jest.mock('../../shop/shop-bd-settings', () => ({ getBdSettings: jest.fn(), hasSelfMfs: jest.fn() }));
jest.mock('../../invoice/chat-invoice.service', () => ({ issueInvoiceForOrder: jest.fn() }));
jest.mock('../../ai/action-gate', () => ({
    authorize: jest.fn(async (action) => ({
        authorized: true,
        authorization: {
            actionType: action.actionType,
            shopId: action.shopId,
            idempotencyKey: action.idempotencyKey,
        },
    })),
    verifyAuthorization: jest.fn(() => true),
}));

const OrderSessionService = require('../order-session-standalone.service');
const { createOrderInternal } = require('../order.service');
const productSearch = require('../../product/product-search.service');
const { matchImageMessage } = require('../../ai/image-product-matcher.service');
const { authorize } = require('../../ai/action-gate');
const { issueInvoiceForOrder } = require('../../invoice/chat-invoice.service');
const RtoShieldService = require('../../rto-shield/rto-shield.service');
const ShopEntity = require('../../shop/shop.entity');
const PaymentConfigEntity = require('../../payment/payment-config.entity');
let previousPhotoMatchFlag;

const makeSession = (overrides = {}) => ({
    id: 'sess-1',
    shop_id: 'shop-1',
    customer_id: null,
    channel: 'messenger',
    current_step: 'COLLECTING_NAME',
    step_data: {},
    product_info: { id: 'prod-1', name: 'Azal Lawn Two Piece', price: 1650, quantity: 1 },
    update: jest.fn().mockResolvedValue(undefined),
    ...overrides,
});

beforeEach(() => {
    jest.clearAllMocks();
    previousPhotoMatchFlag = process.env.AI_PHOTO_MATCH_ENABLED;
    delete process.env.AI_PHOTO_MATCH_ENABLED;
    productSearch.searchForOrder.mockResolvedValue({ products: [], wasFallback: true });
    matchImageMessage.mockResolvedValue({ products: [], method: 'no_match', confidence: 0 });
    // Parcel dispatch is fire-and-forget via setImmediate — keep it out of tests.
    jest.spyOn(OrderSessionService, 'dispatchParcelWithRetry').mockResolvedValue(undefined);
    jest.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
    jest.restoreAllMocks();
    if (previousPhotoMatchFlag === undefined) delete process.env.AI_PHOTO_MATCH_ENABLED;
    else process.env.AI_PHOTO_MATCH_ENABLED = previousPhotoMatchFlag;
});

describe('COLLECTING_NAME', () => {
    // Mission 2026-12-10 §5: navigation/control input must never be stored as
    // a name — bare negations and checkout-control words are re-asked.
    test.each(['Confirm korun', 'ok', 'YES', 'হ্যাঁ', 'ji', 'না', 'নাই', 'নেই', 'no', 'na', 'nope',
        'বাতিল', 'ক্যানসেল', 'ক্যান্সেল', 'শেষ', 'sesh', 'done', 'ক্যানসেল করবেন না'])(
        're-prompts instead of storing "%s" as the name', async (echo) => {
            const session = makeSession();
            const res = await OrderSessionService.handleCurrentStep(session, echo, null);

            expect(res.current_step).toBe('COLLECTING_NAME');
            expect(res.step_data.name).toBeUndefined();
            expect(res.prompt).toMatch(/নাম|name/i);
        });

    // Exact-match only: genuine names containing keyword fragments stay valid.
    test.each(['Evan', 'Jia', 'Hannan', 'Noor', 'Nahid', 'নাফিসা', 'Nayi Noor', 'Shesh Narayan'])('accepts the real name "%s"', async (name) => {
        const session = makeSession();
        const res = await OrderSessionService.handleCurrentStep(session, name, null);

        expect(res.current_step).toBe('COLLECTING_PHONE');
        expect(res.step_data.name).toBe(name);
    });
});

describe('COLLECTING_PHONE', () => {
    test('continues a flagged phone without disclosing a risk signal or declining the order', async () => {
        RtoShieldService.checkPhone.mockResolvedValue({
            flagged: true,
            tier: 'block',
            risk_score: 95,
            reason: 'global network signal',
        });
        const session = makeSession({
            current_step: 'COLLECTING_PHONE',
            step_data: { language: 'en', name: 'Evan' },
        });

        const result = await OrderSessionService.handleCurrentStep(session, '01712345678', null);

        expect(result.current_step).toBe('COLLECTING_ADDRESS');
        expect(result.step_data.phone).toBe('01712345678');
        expect(result.prompt).toMatch(/delivery address/i);
        expect(JSON.stringify(result)).not.toMatch(/global network signal|risk_score|flagged|blacklist|declin/i);
        expect(RtoShieldService.checkPhone).not.toHaveBeenCalled();
    });
});

describe('ORDER_SUMMARY confirmation → order + invoice', () => {
    const stepData = {
        name: 'Evan',
        phone: '01886895874',
        address: 'Mirpur, Dhaka',
        delivery_charge: 60,
        payment_method: 'cod',
    };

    beforeEach(() => {
        productSearch.checkStock.mockResolvedValue({ available: true });
        createOrderInternal.mockResolvedValue({
            id: 'ord-1', order_number: '100001', total: 1710,
            shop_id: 'shop-1', customer_name: 'Evan', payment_method: 'cod',
        });
    });

    // The step machine fires parcel dispatch via setImmediate. Drain it while
    // the dispatch spy is still installed, or it leaks past test teardown.
    const drainImmediates = () => new Promise(resolve => setImmediate(resolve));

    test('appends the invoice to the confirmation message', async () => {
        issueInvoiceForOrder.mockResolvedValue({
            invoice: { invoice_number: 'INV-100001' },
            text: '🧾 ইনভয়েস / INVOICE\nইনভয়েস নং: INV-100001\n💰 সর্বমোট / Total: ৳1710',
        });
        const session = makeSession({ current_step: 'ORDER_SUMMARY', step_data: stepData });

        const res = await OrderSessionService.handleCurrentStep(session, 'YES', null, { conversationId: 'conv-1' });
        await drainImmediates();

        expect(OrderSessionService.dispatchParcelWithRetry).toHaveBeenCalled();
        expect(res.completed).toBe(true);
        expect(res.prompt).toContain('100001');           // order number
        expect(res.prompt).toContain('INV-100001');        // invoice attached
        const [orderArg, optsArg] = issueInvoiceForOrder.mock.calls[0];
        expect(orderArg.id).toBe('ord-1');
        expect(optsArg.items).toEqual([
            expect.objectContaining({ name: 'Azal Lawn Two Piece', quantity: 1, total: 1650 }),
        ]);
    });

    test('invoice failure does not un-confirm the order', async () => {
        issueInvoiceForOrder.mockRejectedValue(new Error('db hiccup'));
        const session = makeSession({ current_step: 'ORDER_SUMMARY', step_data: stepData });

        const res = await OrderSessionService.handleCurrentStep(session, 'YES', null, { conversationId: 'conv-1' });
        await drainImmediates();

        expect(res.completed).toBe(true);
        expect(res.prompt).toContain('100001');
        expect(res.prompt).toMatch(/অর্ডার সফলভাবে|placed successfully/);
    });

    test.each([
        'y',
        'হ্যাঁ না',
        'na hoile',
        'nibo na',
        'why so expensive?',
        'ok kintu address change korbo',
    ])('does not create an order for non-confirmation "%s"', async (answer) => {
        const session = makeSession({ current_step: 'ORDER_SUMMARY', step_data: stepData });

        const res = await OrderSessionService.handleCurrentStep(session, answer, null, { conversationId: 'conv-1' });

        expect(res.completed).toBe(false);
        expect(res.current_step).toBe('ORDER_SUMMARY');
        expect(createOrderInternal).not.toHaveBeenCalled();
    });

    // Mission 2026-12-10 §5: a bare "না" at the summary must neither confirm
    // nor auto-cancel — and the reply must not assume an edit intent either.
    test.each(['না', 'নাই', 'no', 'na'])('answers bare "%s" with a neutral clarification, state unchanged', async (answer) => {
        const session = makeSession({ current_step: 'ORDER_SUMMARY', step_data: stepData });

        const res = await OrderSessionService.handleCurrentStep(session, answer, null, { conversationId: 'conv-1' });

        expect(res.completed).toBe(false);
        expect(res.current_step).toBe('ORDER_SUMMARY');
        expect(createOrderInternal).not.toHaveBeenCalled();
        expect(res.prompt).toMatch(/নিশ্চিত করা হয়নি|not been confirmed/i);
        expect(res.prompt).not.toMatch(/কী পরিবর্তন/);
    });

    test.each(['ha', 'confirm korun', 'জি'])('accepts an exact confirmation "%s"', async (answer) => {
        const session = makeSession({ current_step: 'ORDER_SUMMARY', step_data: stepData });

        const res = await OrderSessionService.handleCurrentStep(session, answer, null, { conversationId: 'conv-1' });
        await drainImmediates();

        expect(res.completed).toBe(true);
        expect(createOrderInternal).toHaveBeenCalledTimes(1);
    });

    test('keeps a confirmed summary awaiting confirmation when mutations are disabled', async () => {
        const session = makeSession({ current_step: 'ORDER_SUMMARY', step_data: stepData });

        const res = await OrderSessionService.handleCurrentStep(
            session,
            'YES',
            null,
            { mutationsAllowed: false }
        );

        expect(res.completed).toBe(false);
        expect(res.mutation_blocked).toBe(true);
        expect(res.state).toBe('AWAITING_CONFIRMATION');
        expect(res.current_step).toBe('ORDER_SUMMARY');
        expect(res.prompt).toMatch(/team member|টিম সদস্য/i);
        expect(createOrderInternal).not.toHaveBeenCalled();
    });

    // Founder's live failure: order creation threw a 400 "Insufficient stock"
    // (AppError, exposed as `.status`), but the catch read `.statusCode` →
    // undefined → treated as 5xx → customer saw the scary generic line instead
    // of the real reason. A genuine business 4xx must surface its own message.
    test('surfaces the real reason on a business 4xx (out of stock)', async () => {
        const appErr = Object.assign(new Error('Insufficient stock for product: Azal Lawn Two Piece'), { status: 400 });
        createOrderInternal.mockRejectedValue(appErr);
        const session = makeSession({ current_step: 'ORDER_SUMMARY', step_data: stepData });

        const res = await OrderSessionService.handleCurrentStep(session, 'YES', null, { conversationId: 'conv-1' });

        expect(res.completed).toBeFalsy();
        expect(res.current_step).toBe('ORDER_SUMMARY');           // stays so they can adjust
        expect(res.prompt).toBe('Insufficient stock for product: Azal Lawn Two Piece');
    });

    test('keeps the generic apology on a real 5xx (server fault)', async () => {
        const serverErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { status: 500 });
        createOrderInternal.mockRejectedValue(serverErr);
        const session = makeSession({
            current_step: 'ORDER_SUMMARY',
            step_data: { ...stepData, language: 'en' },
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'YES', null, { conversationId: 'conv-1' });

        expect(res.completed).toBeFalsy();
        expect(res.prompt).toMatch(/contact you shortly/i);       // generic, not the raw DB error
        expect(res.prompt).not.toMatch(/ECONNREFUSED/);
    });
});

// Mission 2026-12-10 §5: "না, ২টা না, একটা" means ONE — the last
// non-negated quantity wins, and corrections resolve before generic yes/no.
describe('quantity correction parsing (detectQuantityCorrection)', () => {
    test.each([
        ['না, ২টা না, একটা', { quantity: 1, rejectedQuantity: 2 }],
        ['২টা না ৩টা না ১টা', { quantity: 1, rejectedQuantity: 3 }],
        ['একটা না, দুইটা', { quantity: 2, rejectedQuantity: 1 }],
        ['na, 2 ta na, 1 ta', { quantity: 1, rejectedQuantity: 2 }],
        // Review finding 1: the Bangla full stop (danda) is terminal
        // punctuation — it must not defeat the correction.
        ['না, ২টা না, একটা।', { quantity: 1, rejectedQuantity: 2 }],
        ['একটা না, দুইটা।', { quantity: 2, rejectedQuantity: 1 }],
    ])('"%s" resolves to quantity %i (rejected %i)', (text, expected) => {
        expect(OrderSessionService.detectQuantityCorrection(text)).toEqual(expected);
    });

    test.each([
        'না ২টা',               // negated mention with no later candidate
        '২টা আর ৩টা',           // two positive mentions — legacy behavior unchanged
        'iPhone 15 nibo',       // number inside a product name
        'দুইটা দাও',
        'না',
    ])('"%s" is not a correction', (text) => {
        expect(OrderSessionService.detectQuantityCorrection(text)).toBeNull();
    });

    test('COLLECTING_QUANTITY captures the corrected number, not the rejected one', async () => {
        productSearch.checkStock.mockResolvedValue({ available: true });
        const session = makeSession({
            current_step: 'COLLECTING_QUANTITY',
            product_info: { id: 'prod-1', name: 'Azal Lawn Two Piece', price: 1650, quantity: 10, track_quantity: true },
        });
        const res = await OrderSessionService.handleCurrentStep(session, 'না, ২টা না, একটা', null);
        expect(res.current_step).toBe('ADD_MORE');
        expect(res.step_data.cart).toHaveLength(1);
        expect(res.step_data.cart[0].quantity).toBe(1);
    });
});

// Mission §5 invariant 4: every pending-cart write invalidates the approved
// summary binding, so an old Confirm tap can never commit an edited cart.
describe('confirmed_summary_hash invalidation on cart writes', () => {
    test('typed quantity capture clears the stale approval hash', async () => {
        productSearch.checkStock.mockResolvedValue({ available: true });
        const session = makeSession({
            current_step: 'COLLECTING_QUANTITY',
            step_data: { confirmed_summary_hash: 'HASH-Q' },
            product_info: { id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 10, track_quantity: true },
        });
        const res = await OrderSessionService.handleCurrentStep(session, '2', null);
        expect(res.current_step).toBe('ADD_MORE');
        expect(res.step_data.confirmed_summary_hash).toBeUndefined();
    });

    test('cart edit at the summary clears the stale approval hash', async () => {
        const session = makeSession({
            current_step: 'ORDER_SUMMARY',
            step_data: {
                confirmed_summary_hash: 'HASH-E',
                name: 'Evan', phone: '01886895874', address: 'Mirpur, Dhaka',
                delivery_charge: 60, payment_method: 'cod',
                cart: [{ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 2 }],
            },
            product_info: null,
        });
        const res = await OrderSessionService.handleCurrentStep(session, 'Azal 1 ta kore dao', null);
        expect(res.current_step).toBe('ORDER_SUMMARY');
        expect(res.step_data.cart[0].quantity).toBe(1);
        expect(res.step_data.confirmed_summary_hash).toBeUndefined();
    });
});

describe('detectCartEdit — corrected quantity before yes/no', () => {
    const cart2 = [
        { name: 'Jamdani Saree', quantity: 2, price: 3000 },
        { name: 'Kameez Set', quantity: 3, price: 1200 },
    ];
    test('targets the unique line whose quantity was just rejected', () => {
        expect(OrderSessionService.detectCartEdit('জামদানি না, ২টা না, ১টা', cart2))
            .toEqual({ action: 'setqty', index: 0, quantity: 1 });
    });
    test('single-line cart corrects without naming the product', () => {
        expect(OrderSessionService.detectCartEdit('না, ২টা না, একটা', [cart2[0]]))
            .toEqual({ action: 'setqty', index: 0, quantity: 1 });
    });
    test('ambiguous target (two lines share the rejected quantity) stays NO edit', () => {
        const dup = [
            { name: 'Jamdani Saree', quantity: 2, price: 3000 },
            { name: 'Kameez Set', quantity: 2, price: 1200 },
        ];
        expect(OrderSessionService.detectCartEdit('না, ২টা না, একটা', dup)).toEqual({ action: null });
    });
});

// Founder feedback 2026-06-12: the bot assumed 1 piece and never verified the
// quantity, so the invoice product count was wrong. A dedicated step now asks.
describe('COLLECTING_QUANTITY (verify pieces, not assume 1)', () => {
    beforeEach(() => {
        // Requested quantity is verified against live stock before advancing.
        productSearch.checkStock.mockResolvedValue({ available: true });
    });

    test.each([
        ['ami 3 ta nibo', 3],
        ['2', 2],
        ['৫', 5],          // Bengali numeral
        ['duita', 2],       // spoken word
        ['ekta', 1],
    ])('parses "%s" → quantity %i, carts the item and asks add-more', async (answer, expected) => {
        const session = makeSession({ current_step: 'COLLECTING_QUANTITY', step_data: { language: 'bn' } });
        const res = await OrderSessionService.handleCurrentStep(session, answer, null);

        // Multi-product: after quantity we offer "add another or checkout" instead
        // of jumping straight to the name step.
        expect(res.current_step).toBe('ADD_MORE');
        expect(productSearch.checkStock).toHaveBeenCalledWith('prod-1', 'shop-1', expected);
        expect(session.update).toHaveBeenCalledWith(
            expect.objectContaining({ product_info: expect.objectContaining({ quantity: expected }) })
        );
        // The configured item is now the first line in the cart.
        expect(res.step_data.cart).toEqual([
            expect.objectContaining({ product_id: 'prod-1', quantity: expected }),
        ]);
    });

    test('re-prompts (stays on the step) when no quantity is given', async () => {
        const session = makeSession({ current_step: 'COLLECTING_QUANTITY', step_data: { language: 'en' } });
        const res = await OrderSessionService.handleCurrentStep(session, 'asdf', null);

        expect(res.current_step).toBe('COLLECTING_QUANTITY');
        expect(res.prompt).toMatch(/how many/i);
    });

    // Founder's live failure: ordering 3 of a 2-in-stock item used to sail past
    // here (stock checked without the quantity) and only blew up at order
    // creation with a scary generic error. Now it's caught early and re-asked.
    test('re-asks with the remaining count when requested qty exceeds stock', async () => {
        productSearch.checkStock.mockResolvedValue({
            available: false, reason: 'Only 2 unit(s) left in stock', quantity: 2,
        });
        const session = makeSession({ current_step: 'COLLECTING_QUANTITY', step_data: { language: 'en' } });
        const res = await OrderSessionService.handleCurrentStep(session, '3', null);

        expect(res.current_step).toBe('COLLECTING_QUANTITY');
        expect(res.prompt).toMatch(/only 2 in stock/i);
        // Must NOT advance or persist the impossible quantity.
        expect(session.update).not.toHaveBeenCalledWith(
            expect.objectContaining({ product_info: expect.objectContaining({ quantity: 3 }) })
        );
    });

    test('stays on quantity collection when the stock lookup is unavailable', async () => {
        productSearch.checkStock.mockRejectedValue(new Error('db down'));
        const session = makeSession({ current_step: 'COLLECTING_QUANTITY', step_data: { language: 'bn' } });
        const res = await OrderSessionService.handleCurrentStep(session, '2', null);

        expect(res.current_step).toBe('COLLECTING_QUANTITY');
        expect(res.prompt).toContain('স্টক এখন যাচাই করা যাচ্ছে না');
    });
});

// Multi-product: a customer can put several products in one order via an
// add-another loop. Decision: deterministic loop, minimal editing (add + cancel).
describe('ADD_MORE (multi-product cart)', () => {
    const cartWith = (...items) => items;

    beforeEach(() => {
        productSearch.checkStock.mockResolvedValue({ available: true });
    });

    test('"done" proceeds to checkout (name step)', async () => {
        const session = makeSession({
            current_step: 'ADD_MORE',
            step_data: { language: 'en', cart: cartWith({ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 }) },
        });
        const res = await OrderSessionService.handleCurrentStep(session, 'done', null);

        expect(res.current_step).toBe('COLLECTING_NAME');
        expect(res.prompt).toMatch(/name/i);
    });

    test('a Bengali "শেষ" also proceeds to checkout', async () => {
        const session = makeSession({
            current_step: 'ADD_MORE',
            step_data: { language: 'bn', cart: cartWith({ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 }) },
        });
        const res = await OrderSessionService.handleCurrentStep(session, 'শেষ', null);
        expect(res.current_step).toBe('COLLECTING_NAME');
    });

    test.each([
        'no',
        'না',
        'আর লাগবে না',
        'no, confirm this',
        'না, অর্ডার করুন',
        'confirm kore den',
        'order ta confirm koren',
        'এইটাই দেন',
    ])('treats "%s" as done adding products and proceeds to name collection', async (answer) => {
        const session = makeSession({
            current_step: 'ADD_MORE',
            step_data: { language: 'bn', cart: cartWith({ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 }) },
        });

        const res = await OrderSessionService.handleCurrentStep(session, answer, null);

        expect(res.current_step).toBe('COLLECTING_NAME');
        expect(res.prompt).toMatch(/নাম|name/i);
        expect(productSearch.searchForOrder).not.toHaveBeenCalled();
        expect(console.info).toHaveBeenCalledWith(
            '[OrderSession] add_more_reply_proceed_to_confirm_order',
            expect.objectContaining({
                normalized_intent: 'proceed_to_confirm_order',
                original_message: answer,
            })
        );
    });

    test('a vague Bengali no outside ADD_MORE does not confirm the product', async () => {
        const session = makeSession({
            current_step: 'PRODUCT_CONFIRMATION',
            step_data: { language: 'bn' },
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'না', null);

        expect(res.current_step).toBe('PRODUCT_CONFIRMATION');
        expect(res.prompt).toMatch(/নিশ্চিত|confirm/i);
    });

    test('naming a second product identifies it and asks its quantity', async () => {
        productSearch.searchForOrder.mockResolvedValue({
            products: [{ id: 'prod-2', name: 'Silk Dupatta', price: 500, in_stock: true }],
            wasFallback: false,
        });
        const session = makeSession({
            current_step: 'ADD_MORE',
            step_data: { language: 'en', cart: cartWith({ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 }) },
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'Silk Dupatta', null);

        expect(res.current_step).toBe('COLLECTING_QUANTITY');
        expect(session.update).toHaveBeenCalledWith(
            expect.objectContaining({ product_info: expect.objectContaining({ id: 'prod-2', name: 'Silk Dupatta' }) })
        );
    });

    test('explicit add-another language remains a product-add intent', async () => {
        productSearch.searchForOrder.mockResolvedValue({
            products: [{ id: 'prod-4', name: 'Blue Shirt', price: 800, in_stock: true }],
            wasFallback: false,
        });
        const session = makeSession({
            current_step: 'ADD_MORE',
            step_data: { language: 'bn', cart: cartWith({ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 }) },
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'আরেকটা নীল শার্ট দেন', null);

        expect(res.current_step).toBe('COLLECTING_QUANTITY');
        expect(productSearch.searchForOrder).toHaveBeenCalledWith({
            shopId: 'shop-1',
            query: 'আরেকটা নীল শার্ট দেন',
            limit: 5,
        });
        expect(session.update).toHaveBeenCalledWith(
            expect.objectContaining({ product_info: expect.objectContaining({ id: 'prod-4', name: 'Blue Shirt' }) })
        );
    });

    test('cart removal language at ADD_MORE removes only the referenced product', async () => {
        const session = makeSession({
            current_step: 'ADD_MORE',
            step_data: {
                language: 'en',
                cart: cartWith(
                    { product_id: 'prod-1', name: 'Blue Shirt', price: 800, quantity: 1 },
                    { product_id: 'prod-2', name: 'Silk Dupatta', price: 500, quantity: 1 }
                ),
            },
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'remove the shirt', null);

        expect(res.current_step).toBe('ORDER_SUMMARY');
        expect(res.step_data.cart).toEqual([
            expect.objectContaining({ product_id: 'prod-2', name: 'Silk Dupatta' }),
        ]);
        expect(productSearch.searchForOrder).not.toHaveBeenCalled();
    });

    test('single-line quantity edit at ADD_MORE updates that cart item', async () => {
        const session = makeSession({
            current_step: 'ADD_MORE',
            step_data: { language: 'bn', cart: cartWith({ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 }) },
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'quantity 2 করেন', null);

        expect(res.current_step).toBe('ORDER_SUMMARY');
        expect(res.step_data.cart).toEqual([
            expect.objectContaining({ product_id: 'prod-1', quantity: 2 }),
        ]);
        expect(productSearch.searchForOrder).not.toHaveBeenCalled();
    });

    test('the second product quantity appends a second cart line and loops back to add-more', async () => {
        const session = makeSession({
            current_step: 'COLLECTING_QUANTITY',
            product_info: { id: 'prod-2', name: 'Silk Dupatta', price: 500, quantity: 1 },
            step_data: { language: 'en', cart: cartWith({ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 }) },
        });

        const res = await OrderSessionService.handleCurrentStep(session, '2', null);

        expect(res.current_step).toBe('ADD_MORE');
        expect(res.step_data.cart).toHaveLength(2);
        expect(res.step_data.cart[1]).toEqual(expect.objectContaining({ product_id: 'prod-2', quantity: 2 }));
    });

    test('an ambiguous second product routes to the numbered picker', async () => {
        productSearch.searchForOrder.mockResolvedValue({
            products: [
                { id: 'prod-2', name: 'Silk Dupatta', price: 500, in_stock: true },
                { id: 'prod-3', name: 'Cotton Dupatta', price: 350, in_stock: true },
            ],
            wasFallback: false,
        });
        const session = makeSession({
            current_step: 'ADD_MORE',
            step_data: { language: 'en', cart: cartWith({ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 }) },
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'dupatta', null);

        expect(res.current_step).toBe('SELECTING_PRODUCT');
        expect(res.prompt).toMatch(/1\./); // a numbered list
    });
});

describe('multi-item order: summary, create, invoice', () => {
    const drainImmediates = () => new Promise(resolve => setImmediate(resolve));
    const twoLineCart = () => ([
        { product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 },
        { product_id: 'prod-2', name: 'Silk Dupatta', price: 500, quantity: 2 },
    ]);
    const stepData = () => ({
        language: 'en',
        name: 'Evan',
        phone: '01886895874',
        address: 'Mirpur, Dhaka',
        delivery_charge: 60,
        payment_method: 'cod',
        cart: twoLineCart(),
    });

    test('the summary lists every line and sums items + delivery', () => {
        const session = makeSession({ product_info: null, step_data: {} });
        const summary = OrderSessionService.generateOrderSummary(session, stepData(), 'en');

        expect(summary).toContain('Azal Lawn');
        expect(summary).toContain('Silk Dupatta');
        expect(summary).toContain('2650');  // items subtotal: 1650 + 2*500
        expect(summary).toContain('2710');  // grand total: + 60 delivery
    });

    test('confirming creates an order with N items and an N-line invoice', async () => {
        productSearch.checkStock.mockResolvedValue({ available: true });
        createOrderInternal.mockResolvedValue({
            id: 'ord-2', order_number: '100002', total: 2710, shop_id: 'shop-1', payment_method: 'cod',
        });
        issueInvoiceForOrder.mockResolvedValue({
            invoice: { invoice_number: 'INV-100002' },
            text: '🧾 INVOICE\nTotal: ৳2710',
        });
        const session = makeSession({
            current_step: 'ORDER_SUMMARY',
            product_info: { id: 'prod-2', name: 'Silk Dupatta', price: 500, quantity: 2 },
            step_data: stepData(),
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'confirm', null, { conversationId: 'conv-1' });
        await drainImmediates();

        expect(res.completed).toBe(true);

        // Order created with both lines (catalog-priced — price omitted).
        const [, orderData] = createOrderInternal.mock.calls[0];
        expect(orderData.items).toEqual([
            { product_id: 'prod-1', quantity: 1 },
            { product_id: 'prod-2', quantity: 2 },
        ]);

        // Stock re-checked for EVERY line before committing.
        expect(productSearch.checkStock).toHaveBeenCalledWith('prod-1', 'shop-1', 1);
        expect(productSearch.checkStock).toHaveBeenCalledWith('prod-2', 'shop-1', 2);

        // Invoice carries both display lines.
        const [, optsArg] = issueInvoiceForOrder.mock.calls[0];
        expect(optsArg.items).toHaveLength(2);
        expect(optsArg.items[1]).toEqual(expect.objectContaining({ name: 'Silk Dupatta', quantity: 2, total: 1000 }));
    });

    test('requires a fresh customer confirmation when tracked stock changes but remains available', async () => {
        productSearch.checkStock.mockResolvedValue({
            available: true,
            product: { id: 'prod-1', track_quantity: true, quantity: 8, price: 1650 },
        });
        authorize.mockResolvedValueOnce({ authorized: false, reasonCode: 'material_state_revalidated' });
        const session = makeSession({
            current_step: 'ORDER_SUMMARY',
            product_info: { id: 'prod-1', name: 'Azal Lawn Two Piece', price: 1650, quantity: 1, track_quantity: true, stock_snapshot: 10 },
            step_data: {
                language: 'en',
                name: 'Evan',
                phone: '01886895874',
                address: 'Mirpur, Dhaka',
                delivery_charge: 60,
                payment_method: 'cod',
                cart: [{ product_id: 'prod-1', name: 'Azal Lawn Two Piece', price: 1650, quantity: 1, track_quantity: true, stock_snapshot: 10 }],
            },
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'confirm', null, { conversationId: 'conv-1' });

        expect(res.current_step).toBe('ORDER_SUMMARY');
        expect(res.mutation_blocked).toBe(true);
        expect(res.prompt).toMatch(/stock availability changed/i);
        expect(res.step_data.cart[0].stock_snapshot).toBe(8);
        expect(authorize.mock.calls[0][1].materialStateRevalidated).toBe(false);
        expect(authorize.mock.calls[0][1].customerConfirmationValid).toBe(false);
        expect(createOrderInternal).not.toHaveBeenCalled();
    });

    test('confirmation appends the shop closing message (thank-you + social links)', async () => {
        productSearch.checkStock.mockResolvedValue({ available: true });
        createOrderInternal.mockResolvedValue({
            id: 'ord-3', order_number: '100003', total: 1650, shop_id: 'shop-1', payment_method: 'cod',
        });
        issueInvoiceForOrder.mockResolvedValue({ invoice: { invoice_number: 'INV-100003' }, text: '🧾 INVOICE' });
        ShopEntity.findByPk.mockResolvedValue({
            settings: {
                ai: { closing: { enabled: true, custom_text: 'Thank you for shopping!' } },
                businessInfo: { socialLinks: { facebook: 'https://fb.com/rina' } },
            },
        });
        const session = makeSession({
            current_step: 'ORDER_SUMMARY',
            product_info: { id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 },
            step_data: {
                language: 'en', name: 'Evan', phone: '01886895874', address: 'Mirpur, Dhaka',
                delivery_charge: 60, payment_method: 'cod',
                cart: [{ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 }],
            },
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'confirm', null, { conversationId: 'conv-1' });
        await drainImmediates();

        expect(res.completed).toBe(true);
        expect(res.prompt).toContain('Thank you for shopping!');
        expect(res.prompt).toContain('Follow us:');
        expect(res.prompt).toContain('https://fb.com/rina');
    });

    test('an out-of-stock line at confirmation cancels with the real reason', async () => {
        productSearch.checkStock
            .mockResolvedValueOnce({ available: true })                                  // prod-1 ok
            .mockResolvedValueOnce({ available: false, reason: 'out of stock' });         // prod-2 gone
        const session = makeSession({
            current_step: 'ORDER_SUMMARY',
            product_info: { id: 'prod-2', name: 'Silk Dupatta', price: 500, quantity: 2 },
            step_data: stepData(),
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'confirm', null, { conversationId: 'conv-1' });

        expect(res.completed).toBeFalsy();
        expect(res.cancelled).toBe(true);
        expect(res.prompt).toMatch(/Silk Dupatta/);
        expect(createOrderInternal).not.toHaveBeenCalled();
    });
});

// Founder feedback 2026-06-12: with only COD available, asking the customer to
// "select a payment method" (with COD the sole option) is pointless friction.
describe('COLLECTING_ZONE → payment routing', () => {
    beforeEach(() => {
        ShopEntity.findByPk.mockResolvedValue(null); // → default BD zones
    });

    const zoneSession = () => makeSession({
        current_step: 'COLLECTING_ZONE',
        step_data: {
            language: 'bn',
            address: 'Mirpur 10, Dhaka',
            delivery_zones: [{ zone: 'inside_dhaka', charge: 60 }],
        },
    });

    test('skips the payment step when COD is the only enabled gateway', async () => {
        PaymentConfigEntity.findAll.mockResolvedValue([{ gateway: 'cod' }]);
        const res = await OrderSessionService.handleCurrentStep(zoneSession(), '1', null);

        expect(res.current_step).toBe('COLLECTING_NOTES');
        expect(res.step_data.payment_method).toBe('cod');
        expect(res.prompt).not.toMatch(/পেমেন্ট পদ্ধতি নির্বাচন|select payment method/i);
    });

    test('still asks for payment when a second gateway is enabled', async () => {
        PaymentConfigEntity.findAll.mockResolvedValue([{ gateway: 'cod' }, { gateway: 'self-mfs' }]);
        const res = await OrderSessionService.handleCurrentStep(zoneSession(), '1', null);

        expect(res.current_step).toBe('COLLECTING_PAYMENT');
        expect(res.prompt).toMatch(/পেমেন্ট পদ্ধতি/);
    });
});

// Pilot+ P0-2: an OCR screenshot is NOT payment verification. The step machine
// must never tell a customer "Payment confirmed" from a screenshot, and the
// historical AWAITING_MFS_SCREENSHOT step (whose gateway condition was already
// unsatisfiable — enabled ids are only 'cod'|'self-mfs') recovers to the
// payment question instead of claiming verification. Payment truth remains
// merchant confirmation / verified gateway webhook only.
describe('self-MFS payment truth (P0-2)', () => {
    const { verifyPaymentScreenshot } = require('../../payment/self-mfs-handler.service');

    test('a legacy AWAITING_MFS_SCREENSHOT step never claims payment confirmed', async () => {
        verifyPaymentScreenshot.mockResolvedValue({ verified: true, trxId: 'TRXFAKE1', amount: 1650 });
        const session = makeSession({
            current_step: 'AWAITING_MFS_SCREENSHOT',
            step_data: {
                language: 'en',
                enabled_gateways: ['cod', 'self-mfs'],
                delivery_zone: 'inside_dhaka',
                delivery_charge: 60,
                total: 1710,
            },
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'see attachment', {
            imageUrl: 'https://cdn.example.test/screenshot.png',
        });

        expect(verifyPaymentScreenshot).not.toHaveBeenCalled();
        expect(res.step_data.mfs_payment_verified).toBeUndefined();
        expect(res.prompt).not.toMatch(/Payment confirmed|পেমেন্ট নিশ্চিত/i);
        expect(res.current_step).toBe('COLLECTING_PAYMENT');
    });

    test('answering "bkash" when self-mfs is enabled advances without any screenshot claim', async () => {
        const session = makeSession({
            current_step: 'COLLECTING_PAYMENT',
            step_data: { language: 'en', enabled_gateways: ['cod', 'self-mfs'], delivery_zone: 'inside_dhaka', delivery_charge: 60 },
        });
        const res = await OrderSessionService.handleCurrentStep(session, 'bkash', null);

        expect(verifyPaymentScreenshot).not.toHaveBeenCalled();
        expect(res.current_step).toBe('COLLECTING_NOTES');
        expect(res.prompt).not.toMatch(/screenshot|স্ক্রিনশট/i);
        expect(res.step_data.payment_method).toBe('self-mfs');
    });

    test('service source contains no OCR-confirmation success path at all', () => {
        const fs = require('fs');
        const src = fs.readFileSync(require.resolve('../order-session-standalone.service'), 'utf8');
        expect(src).not.toMatch(/verifyPaymentScreenshot/);
        expect(src).not.toMatch(/Payment confirmed ✅/);
        expect(src).not.toMatch(/পেমেন্ট নিশ্চিত হয়েছে/);
        expect(src).not.toMatch(/mfs_payment_verified\s*=\s*true/);
    });
});

// Contract §3.2 (A4): the self-MFS claim sub-flow. These tests ADD machine
// cases without weakening any pin above — intake happens only when a real
// wallet number resolves; the customer is shown EXACTLY ONE number; TrxID is
// collected (never an OTP); the claim is materialized AFTER order creation and
// nothing in the flow may say the payment itself is confirmed.
describe('self-MFS claim sub-flow (§3.2, A4)', () => {
    const claimService = require('../../payment/payment-claim.service');
    const drainImmediates = () => new Promise(resolve => setImmediate(resolve));

    const walletAccount = {
        id: 'acct-1',
        provider: 'bkash',
        account_type: 'self',
        gateway: 'self-mfs',
        is_preferred: true,
        is_enabled: true,
        credentials: { mfs_type: 'bkash', mfs_number: '01711111111' },
    };
    const claimStepData = (over = {}) => ({
        language: 'en',
        enabled_gateways: ['cod', 'self-mfs'],
        delivery_zone: 'inside_dhaka',
        delivery_charge: 60,
        payment_method: 'self-mfs',
        payment_provider: 'bkash',
        payment_wallet: { account_id: 'acct-1', provider: 'bkash', number: '01711111111' },
        payment_account_id: 'acct-1',
        payment_claim_amount: 1710,
        payment_policy: { policy: 'none', value: null, advance_amount: 0, remainder: 1710, snapshot_at: '2026-11-26T00:00:00.000Z' },
        ...over,
    });

    test('selecting the wallet with a configured number enters claim intake showing ONE number + total', async () => {
        PaymentConfigEntity.findAll.mockResolvedValue([walletAccount]);
        const session = makeSession({
            current_step: 'COLLECTING_PAYMENT',
            product_info: { id: 'prod-1', name: 'Saree', price: 1650, quantity: 1 },
            step_data: {
                language: 'en',
                enabled_gateways: ['cod', 'self-mfs'],
                delivery_zone: 'inside_dhaka',
                delivery_charge: 60,
                cart: [{ product_id: 'prod-1', name: 'Saree', price: 1650, quantity: 1 }],
            },
        });
        const res = await OrderSessionService.handleCurrentStep(session, 'bkash', null);

        expect(res.current_step).toBe('AWAITING_PAYMENT_CLAIM');
        expect(res.prompt).toContain('01711111111');
        expect(res.prompt).toContain('৳1710');
        // one number only, never a list of alternatives:
        expect(res.prompt).not.toMatch(/018/);
        expect(res.prompt).toMatch(/never ask for an OTP/i);
        expect(res.step_data.payment_account_id).toBe('acct-1'); // §3.5 stamp
        expect(res.step_data.payment_wallet.number).toBe('01711111111');
        expect(res.step_data.payment_claim_amount).toBe(1710);
        expect(res.step_data.payment_policy).toMatchObject({ policy: 'none' });
    });

    test('with no resolvable number the machine behaves exactly as before (legacy pending path)', async () => {
        PaymentConfigEntity.findAll.mockResolvedValue([]);
        const session = makeSession({
            current_step: 'COLLECTING_PAYMENT',
            step_data: { language: 'en', enabled_gateways: ['cod', 'self-mfs'], delivery_zone: 'inside_dhaka', delivery_charge: 60 },
        });
        const res = await OrderSessionService.handleCurrentStep(session, 'bkash', null);
        expect(res.current_step).toBe('COLLECTING_NOTES');
        expect(res.step_data.payment_account_id).toBeUndefined();
    });

    test('TrxID answer normalizes; garbage re-prompts; skip continues WITHOUT a claim', async () => {
        const ok = makeSession({ current_step: 'AWAITING_PAYMENT_CLAIM', step_data: claimStepData() });
        const resOk = await OrderSessionService.handleCurrentStep(ok, ' 8a3f 2b9xk1 ', null);
        expect(resOk.step_data.payment_claim_trx_id).toBe('8A3F2B9XK1');
        expect(resOk.current_step).toBe('AWAITING_PAYMENT_SENDER');
        expect(resOk.prompt).toMatch(/Which number did you send/i);
        expect(resOk.prompt).not.toMatch(/\bOTP\b/i); // sender is a number, not a code

        const bad = makeSession({ current_step: 'AWAITING_PAYMENT_CLAIM', step_data: claimStepData() });
        const resBad = await OrderSessionService.handleCurrentStep(bad, 'i forgot it', null);
        expect(resBad.current_step).toBe('AWAITING_PAYMENT_CLAIM');
        expect(resBad.step_data.payment_claim_trx_id).toBeUndefined();

        const skip = makeSession({ current_step: 'AWAITING_PAYMENT_CLAIM', step_data: claimStepData() });
        const resSkip = await OrderSessionService.handleCurrentStep(skip, 'skip', null);
        expect(resSkip.current_step).toBe('COLLECTING_NOTES');
        expect(resSkip.step_data.payment_claim_trx_id).toBeUndefined();
        expect(resSkip.prompt).toMatch(/stays pending/i);
    });

    test('sender number is optional and BD-validated (asked once)', async () => {
        const good = makeSession({ current_step: 'AWAITING_PAYMENT_SENDER', step_data: claimStepData({ payment_claim_trx_id: '8A3F2B9XK1' }) });
        const resGood = await OrderSessionService.handleCurrentStep(good, '+8801933333333', null);
        expect(resGood.current_step).toBe('COLLECTING_NOTES');
        expect(resGood.step_data.payment_claim_sender_phone).toBe('01933333333');

        const bad = makeSession({ current_step: 'AWAITING_PAYMENT_SENDER', step_data: claimStepData({ payment_claim_trx_id: '8A3F2B9XK1' }) });
        const resBad = await OrderSessionService.handleCurrentStep(bad, 'banana', null);
        expect(resBad.current_step).toBe('AWAITING_PAYMENT_SENDER');
        expect(resBad.step_data.payment_claim_sender_phone).toBeUndefined();

        const skip = makeSession({ current_step: 'AWAITING_PAYMENT_SENDER', step_data: claimStepData({ payment_claim_trx_id: '8A3F2B9XK1' }) });
        const resSkip = await OrderSessionService.handleCurrentStep(skip, 'skip', null);
        expect(resSkip.current_step).toBe('COLLECTING_NOTES');
        expect(resSkip.step_data.payment_claim_sender_phone).toBeNull();
    });

    test('confirmation materializes the claim AFTER order creation, stamps attribution, and never says payment confirmed', async () => {
        PaymentConfigEntity.findAll.mockResolvedValue([walletAccount]);
        productSearch.checkStock.mockResolvedValue({ available: true });
        createOrderInternal.mockResolvedValue({
            id: 'ord-9', order_number: '100009', total: 1710, shop_id: 'shop-1',
            payment_method: 'self-mfs', payment_status: 'pending',
        });
        const { issueInvoiceForOrder } = require('../../invoice/chat-invoice.service');
        issueInvoiceForOrder.mockResolvedValue({ invoice: {}, text: '🧾 INVOICE' });
        const claimSpy = jest.spyOn(claimService, 'createSelfMfsClaimForOrder').mockResolvedValue({
            created: true,
            reply: {
                en: "We've received your payment details (TrxID 8A3F2B9XK1). The shop owner will confirm shortly.",
                bn: '✅ পেমেন্ট তথ্য পেয়েছি (TrxID 8A3F2B9XK1)। দোকান মালিক নিশ্চিত করবেন।',
            },
        });

        const session = makeSession({
            current_step: 'ORDER_SUMMARY',
            product_info: { id: 'prod-1', name: 'Saree', price: 1650, quantity: 1 },
            step_data: claimStepData({
                name: 'Evan', phone: '01886895874', address: 'Mirpur 10',
                payment_claim_trx_id: '8A3F2B9XK1', payment_claim_sender_phone: '01933333333',
                cart: [{ product_id: 'prod-1', name: 'Saree', price: 1650, quantity: 1 }],
            }),
        });
        const res = await OrderSessionService.handleCurrentStep(session, 'confirm', null, { conversationId: 'conv-9' });
        await drainImmediates();

        expect(res.completed).toBe(true);
        // §3.5: the created order carries the account FK + policy snapshot.
        const [, orderData] = createOrderInternal.mock.calls[0];
        expect(orderData.payment_method_id).toBe('acct-1');
        expect(orderData.metadata.payment_policy).toMatchObject({ policy: 'none' });
        // the claim runs with the STAMPED wallet (no silent number switching):
        expect(claimSpy).toHaveBeenCalledWith('shop-1', expect.objectContaining({ id: 'ord-9' }),
            expect.objectContaining({
                trxId: '8A3F2B9XK1',
                account: expect.objectContaining({ account_id: 'acct-1', number: '01711111111' }),
                senderPhone: '01933333333',
                displayedAmount: 1710,
            }));
        expect(res.prompt).toContain('shop owner will confirm shortly');
        expect(res.prompt).not.toMatch(/Payment confirmed|পেমেন্ট নিশ্চিত/i);
        claimSpy.mockRestore();
    });

    test('claim write failure never un-confirms the order and says so honestly', async () => {
        productSearch.checkStock.mockResolvedValue({ available: true });
        createOrderInternal.mockResolvedValue({
            id: 'ord-10', order_number: '100010', total: 1710, shop_id: 'shop-1',
        });
        const { issueInvoiceForOrder } = require('../../invoice/chat-invoice.service');
        issueInvoiceForOrder.mockResolvedValue({ invoice: {}, text: '🧾 INVOICE' });
        const claimSpy = jest.spyOn(claimService, 'createSelfMfsClaimForOrder')
            .mockRejectedValue(new Error('db down'));

        const session = makeSession({
            current_step: 'ORDER_SUMMARY',
            product_info: { id: 'prod-1', name: 'Saree', price: 1650, quantity: 1 },
            step_data: claimStepData({
                name: 'Evan', phone: '01886895874', address: 'Mirpur 10',
                payment_claim_trx_id: '8A3F2B9XK1',
                cart: [{ product_id: 'prod-1', name: 'Saree', price: 1650, quantity: 1 }],
            }),
        });
        const res = await OrderSessionService.handleCurrentStep(session, 'confirm', null, { conversationId: 'conv-10' });
        await drainImmediates();

        expect(res.completed).toBe(true); // order stands
        expect(res.prompt).toMatch(/could not be recorded/i);
        expect(res.prompt).not.toMatch(/received your payment details/i);
        claimSpy.mockRestore();
    });

    test('duplicate TrxID gets the already-used reply family, order unchanged', async () => {
        productSearch.checkStock.mockResolvedValue({ available: true });
        createOrderInternal.mockResolvedValue({ id: 'ord-11', order_number: '100011', total: 1710, shop_id: 'shop-1' });
        const { issueInvoiceForOrder } = require('../../invoice/chat-invoice.service');
        issueInvoiceForOrder.mockResolvedValue({ invoice: {}, text: '🧾 INVOICE' });
        const claimSpy = jest.spyOn(claimService, 'createSelfMfsClaimForOrder').mockResolvedValue({
            created: false, duplicate: true, reason: 'trx_id_log',
            duplicateReply: {
                en: 'This TrxID (8A3F2B9XK1) was already used. Please pay with a new transaction or contact the shop.',
                bn: 'এই TrxID (8A3F2B9XK1) আগেই ব্যবহার হয়েছে। নতুন payment করুন বা দোকানকে জানান।',
            },
        });

        const session = makeSession({
            current_step: 'ORDER_SUMMARY',
            product_info: { id: 'prod-1', name: 'Saree', price: 1650, quantity: 1 },
            step_data: claimStepData({
                name: 'Evan', phone: '01886895874', address: 'Mirpur 10',
                payment_claim_trx_id: '8A3F2B9XK1',
                cart: [{ product_id: 'prod-1', name: 'Saree', price: 1650, quantity: 1 }],
            }),
        });
        const res = await OrderSessionService.handleCurrentStep(session, 'confirm', null, { conversationId: 'conv-11' });
        await drainImmediates();

        expect(res.completed).toBe(true);
        expect(res.prompt).toMatch(/already used/i);
        expect(res.step_data.payment_claim_duplicate).toBe('trx_id_log');
        claimSpy.mockRestore();
    });
});

// P+04 belt: identity-capturing steps must refuse question-shaped answers
// instead of storing "delivery charge koto?" as the customer's name, while
// ordinary names/addresses/digits keep flowing through unchanged.
describe('question-shape belt on capture steps (P+04)', () => {
    test.each([
        ['COLLECTING_NAME', 'delivery charge koto?'],
        ['COLLECTING_NAME', 'আপনার নাম কি?'],
        ['COLLECTING_PHONE', 'number ta ki apnar?'],
        ['COLLECTING_ADDRESS', 'which area deliver covers?'],
        ['COLLECTING_ZONE', 'কত charge?'],
    ])('%s refuses to store question %s as field data', async (step, answer) => {
        const session = makeSession({ current_step: step, step_data: { language: 'en' } });
        const res = await OrderSessionService.handleCurrentStep(session, answer, null);

        expect(res.question_deferred).toBe(true);
        expect(res.current_step).toBe(step);
        expect(session.update).not.toHaveBeenCalled();
    });

    test.each([
        ['COLLECTING_NAME', 'Rahim Uddin'],
        ['COLLECTING_NAME', 'Karim'],
        ['COLLECTING_PHONE', '01712345678'],
        ['COLLECTING_ADDRESS', 'House 12, Road 5, Mirpur 10, Dhaka'],
        ['COLLECTING_ZONE', '1'],
    ])('%s still accepts plain answer %s', async (step, answer) => {
        const session = makeSession({
            current_step: step,
            step_data: { language: 'en', enabled_gateways: ['cod'], delivery_charge: 60 },
        });
        const res = await OrderSessionService.handleCurrentStep(session, answer, null);

        expect(res.question_deferred).toBeUndefined();
    });
});

describe('customer-photo order selection policy', () => {
    test('unset photo flag skips image matching while preserving text lookup', async () => {
        const product = { id: 'prod-1', name: 'Lawn' };
        productSearch.searchForOrder.mockResolvedValue({ products: [product], wasFallback: false });

        const result = await OrderSessionService.identifyProduct('shop-1', 'lawn', {
            imageUrl: 'https://cdn.example.test/synthetic.jpg',
        });

        expect(result).toEqual({ products: [product], wasFallback: false });
        expect(matchImageMessage).not.toHaveBeenCalled();
    });

    test('unset photo flag skips image matching when text lookup has no result', async () => {
        const result = await OrderSessionService.identifyProduct('shop-1', '', {
            imageUrl: 'https://cdn.example.test/synthetic.jpg',
        });

        expect(result).toEqual({ products: [], wasFallback: true });
        expect(matchImageMessage).not.toHaveBeenCalled();
    });

    test('explicit opt-in keeps the image matcher available', async () => {
        const product = { id: 'prod-1', name: 'Lawn' };
        process.env.AI_PHOTO_MATCH_ENABLED = 'true';
        matchImageMessage.mockResolvedValue({ products: [product], method: 'vision', confidence: 0.9 });

        const result = await OrderSessionService.identifyProduct('shop-1', '', {
            imageUrl: 'https://cdn.example.test/synthetic.jpg',
        });

        expect(matchImageMessage).toHaveBeenCalledWith({
            shopId: 'shop-1', imageUrl: 'https://cdn.example.test/synthetic.jpg', text: '',
        });
        expect(result).toEqual({ products: [product], wasFallback: false });
    });

    test('product prompts do not advertise photo selection while matching is disabled', () => {
        expect(OrderSessionService.generateStepPrompt('ADDING_PRODUCT', {}, 'en')).not.toMatch(/photo/i);
        expect(OrderSessionService.buildAddMorePrompt({ name: 'Lawn' }, [], 'en')).not.toMatch(/photo/i);
        expect(OrderSessionService.buildMultiAddPrompt([{ name: 'Lawn', quantity: 1 }], [], [], 'en'))
            .not.toMatch(/photo/i);
    });
});

// Founder feedback 2026-06-13: infer the delivery zone from the typed address and
// apply the charge automatically; only ask inside/outside Dhaka when it's unclear.
describe('COLLECTING_ADDRESS → zone auto-detection', () => {
    beforeEach(() => {
        ShopEntity.findByPk.mockResolvedValue(null); // → default BD zones (60/80/120)
        PaymentConfigEntity.findAll.mockResolvedValue([{ gateway: 'cod' }]); // COD only
    });

    const addressSession = () => makeSession({
        current_step: 'COLLECTING_ADDRESS',
        step_data: { language: 'bn', name: 'Evan', phone: '01712345678' },
    });

    test('a Dhaka-city address auto-applies inside_dhaka and skips the zone question', async () => {
        const res = await OrderSessionService.handleCurrentStep(addressSession(), 'Mirpur 10, Dhaka', null);

        expect(res.step_data.delivery_zone).toBe('inside_dhaka');
        expect(res.step_data.delivery_charge).toBe(60);
        expect(res.current_step).toBe('COLLECTING_NOTES');
        expect(res.step_data.payment_method).toBe('cod');
        expect(res.prompt).toMatch(/৳60/);
        expect(res.prompt).not.toMatch(/ডেলিভারি এলাকা নির্বাচন|select your delivery area/i);
    });

    test('an out-of-Dhaka district auto-applies outside_dhaka', async () => {
        const res = await OrderSessionService.handleCurrentStep(addressSession(), 'Agrabad, Chittagong', null);

        expect(res.step_data.delivery_zone).toBe('outside_dhaka');
        expect(res.step_data.delivery_charge).toBe(120);
        expect(res.current_step).toBe('COLLECTING_NOTES');
    });

    test('a sub-Dhaka area auto-applies sub_dhaka', async () => {
        const res = await OrderSessionService.handleCurrentStep(addressSession(), 'Savar Bazar Road', null);

        expect(res.step_data.delivery_zone).toBe('sub_dhaka');
        expect(res.step_data.delivery_charge).toBe(80);
    });

    test('an unrecognisable address falls back to ASKING the zone', async () => {
        const res = await OrderSessionService.handleCurrentStep(addressSession(), 'House 5, Road 3, Block C', null);

        expect(res.current_step).toBe('COLLECTING_ZONE');
        expect(res.step_data.delivery_zone).toBeUndefined();
        expect(res.prompt).toMatch(/এলাকা|delivery area/i);
    });

    test('with a second gateway enabled, detection still routes to the payment step', async () => {
        PaymentConfigEntity.findAll.mockResolvedValue([{ gateway: 'cod' }, { gateway: 'self-mfs' }]);
        const res = await OrderSessionService.handleCurrentStep(addressSession(), 'Uttara Sector 7', null);

        expect(res.step_data.delivery_zone).toBe('inside_dhaka');
        expect(res.current_step).toBe('COLLECTING_PAYMENT');
        expect(res.prompt).toMatch(/পেমেন্ট পদ্ধতি/);
    });
});

// Founder feedback 2026-06-12: the bot replied in Bengali AND English at once.
// Every prompt must now be a single language matching the customer.
describe('single-language prompts (never both at once)', () => {
    test('an English session emits no Bengali script', async () => {
        const session = makeSession({ current_step: 'COLLECTING_NAME', step_data: { language: 'en' } });
        const res = await OrderSessionService.handleCurrentStep(session, 'Evan', null);

        expect(res.prompt).toMatch(/mobile number/i);
        expect(res.prompt).not.toMatch(/[ঀ-৿]/); // no Bengali codepoints
    });

    test('a Bengali session adds no English translation', async () => {
        const session = makeSession({ current_step: 'COLLECTING_NAME', step_data: { language: 'bn' } });
        const res = await OrderSessionService.handleCurrentStep(session, 'Evan', null);

        expect(res.prompt).toMatch(/মোবাইল/);
        expect(res.prompt).not.toMatch(/mobile number/i);
    });
});

// M6 (2026-11-26): getEnabledPaymentGateways must SELECT and CONSUME the
// automation columns — is_enabled / verification_level / credentials are what
// isAutomatable reads, so without them the automatable branch was dead by
// accident. The fail-closed posture itself is unchanged (R-12: flag off ⇒
// gateway rows never surface; nothing configured ⇒ COD fallback).
describe('M6 — getEnabledPaymentGateways consumes is_enabled; automatable branch live', () => {
    let prevFlag;
    beforeEach(() => { prevFlag = process.env.BKASH_ENABLED; });
    afterEach(() => {
        if (prevFlag === undefined) delete process.env.BKASH_ENABLED;
        else process.env.BKASH_ENABLED = prevFlag;
    });

    test('the query selects the automation columns (is_enabled/verification_level/credentials)', async () => {
        PaymentConfigEntity.findAll.mockResolvedValue([]);
        await OrderSessionService.getEnabledPaymentGateways('shop-1');
        expect(PaymentConfigEntity.findAll).toHaveBeenCalledWith(expect.objectContaining({
            where: { shop_id: 'shop-1', is_enabled: true },
            attributes: expect.arrayContaining(['is_enabled', 'verification_level', 'credentials']),
        }));
    });

    test('automatable gateway row (flag ON + live_certified + creds + enabled) surfaces — branch reachable', async () => {
        process.env.BKASH_ENABLED = 'true';
        PaymentConfigEntity.findAll.mockResolvedValue([
            {
                gateway: 'self-mfs', provider: 'bkash', account_type: 'merchant_gateway',
                is_enabled: true, verification_level: 'live_certified',
                credentials: { app_key: 'k', app_secret: 's', username: 'u' },
            },
        ]);
        const gateways = await OrderSessionService.getEnabledPaymentGateways('shop-1');
        expect(gateways).toContain('self-mfs');
    });

    test('R-12 posture unchanged: flag OFF (default) → gateway row never surfaces, COD fallback', async () => {
        delete process.env.BKASH_ENABLED;
        PaymentConfigEntity.findAll.mockResolvedValue([
            {
                gateway: 'self-mfs', provider: 'bkash', account_type: 'merchant_gateway',
                is_enabled: true, verification_level: 'live_certified',
                credentials: { app_key: 'k', app_secret: 's', username: 'u' },
            },
        ]);
        expect(await OrderSessionService.getEnabledPaymentGateways('shop-1')).toEqual(['cod']);
    });

    test('a disabled row is consumed away even if it slipped past the query filter', async () => {
        PaymentConfigEntity.findAll.mockResolvedValue([
            { gateway: 'cod', is_enabled: true },
            { gateway: 'self-mfs', provider: 'bkash', account_type: 'self', is_enabled: false },
        ]);
        expect(await OrderSessionService.getEnabledPaymentGateways('shop-1')).toEqual(['cod']);
    });
});

// F1/BLOCK (2026-11-26 ruling): a self-MFS collection is the FULL order total,
// so the wallet step must never promise "remaining X on delivery" that nothing
// enforces. The promise renders ONLY for an explicit 'advance' basis — which no
// backend path produces today (gateway partial initiation still 409s, D-7).
describe('F1 — the wallet step promises only what the backend enforces', () => {
    const wallet = { provider: 'bkash', number: '01711111111' };

    test('full-basis due shows the FULL total with NO "remaining on delivery" promise (en + bn)', () => {
        const due = {
            amount: 1710,
            partial: false,
            amount_basis: 'full',
            snapshot: { policy: 'percentage', advance_amount: 855, remainder: 855, amount_basis: 'full' },
        };
        const en = OrderSessionService.buildWalletPaymentPrompt(wallet, due, 1710, 'en');
        const bn = OrderSessionService.buildWalletPaymentPrompt(wallet, due, 1710, 'bn');
        expect(en).toMatch(/Order total: ৳1710\./);
        expect(en).toMatch(/Send ৳1710 to bKash 01711111111/);
        expect(en).not.toMatch(/remaining .* on delivery/i);
        expect(bn).not.toMatch(/বাকি .* ডেলিভারির সময়/);
        expect(bn).toMatch(/৳1710 .* 01711111111-এ পাঠান/);
    });

    test('partial WITHOUT the enforceable basis gets full-total treatment (no unenforced promise)', () => {
        const due = { amount: 855, partial: true, snapshot: { remainder: 855 } };
        const en = OrderSessionService.buildWalletPaymentPrompt(wallet, due, 1710, 'en');
        expect(en).not.toMatch(/remaining .* on delivery/i);
        expect(en).toMatch(/Send ৳1710/); // asks the full total, never the unenforced half
    });

    test('explicit advance basis (genuinely partial-collectable) keeps the honest promise', () => {
        const due = { amount: 855, partial: true, amount_basis: 'advance', snapshot: { remainder: 855 } };
        const en = OrderSessionService.buildWalletPaymentPrompt(wallet, due, 1710, 'en');
        expect(en).toMatch(/Advance required now: ৳855 \(remaining ৳855 on delivery\)/);
    });

    test('machine pin: claim intake carries amount_basis=full and shows the full total only', async () => {
        PaymentConfigEntity.findAll.mockResolvedValue([{
            id: 'acct-1', provider: 'bkash', account_type: 'self', gateway: 'self-mfs',
            is_preferred: true, is_enabled: true, credentials: { mfs_type: 'bkash', mfs_number: '01711111111' },
        }]);
        const session = makeSession({
            current_step: 'COLLECTING_PAYMENT',
            product_info: { id: 'prod-1', name: 'Saree', price: 1650, quantity: 1 },
            step_data: {
                language: 'en',
                enabled_gateways: ['cod', 'self-mfs'],
                delivery_zone: 'inside_dhaka',
                delivery_charge: 60,
                cart: [{ product_id: 'prod-1', name: 'Saree', price: 1650, quantity: 1 }],
            },
        });
        const res = await OrderSessionService.handleCurrentStep(session, 'bkash', null);

        expect(res.current_step).toBe('AWAITING_PAYMENT_CLAIM');
        expect(res.step_data.payment_claim_amount).toBe(1710); // FULL order total
        expect(res.step_data.payment_policy).toMatchObject({ amount_basis: 'full' });
        expect(res.prompt).not.toMatch(/remaining .* on delivery|বাকি .* ডেলিভারির সময়/i);
    });
});

// ─── Batch 2 / OT-03: variant selection collected into the session cart ──────
describe('OT-03 bindVariant — variant collection into the pending session cart', () => {
    const ot3Session = (over = {}) => makeSession({
        customer_channel_id: 'psid-ot3',
        status: 'ACTIVE',
        current_step: 'ADD_MORE',
        product_info: { id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 },
        step_data: {
            language: 'en',
            cart: [{ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 }],
        },
        ...over,
    });

    test('binds the variant onto the matching cart line through the EDIT_PREORDER_CART gate', async () => {
        const session = ot3Session();
        const res = await OrderSessionService.bindVariant(session, 'prod-1', 'var-m', {
            shopId: 'shop-1', customerChannelId: 'psid-ot3',
            conversationId: 'conv-1', mutationsAllowed: true,
            variant: { label: 'M', price: 1750 },
        });

        expect(res).toMatchObject({ bound: true, target: 'cart', line_index: 0, variant_label: 'M' });
        const upd = session.update.mock.calls.find(([patch]) => patch.step_data);
        expect(upd[0].step_data.cart).toEqual([
            { product_id: 'prod-1', name: 'Azal Lawn', price: 1750, quantity: 1, variant_id: 'var-m', variant_label: 'M' },
        ]);
        // Session state, not an order: the ONLY gate touched is the same cart
        // edit class the typed path uses — never CREATE_ORDER.
        const editCall = authorize.mock.calls.find(([a]) => a.actionType === 'EDIT_PREORDER_CART');
        expect(editCall).toBeDefined();
        expect(editCall[0].payload.edit).toBe('set_variant');
        expect(editCall[1].merchantModeAllowsMutation).toBe(true);
        expect(authorize.mock.calls.every(([a]) => a.actionType !== 'CREATE_ORDER')).toBe(true);
    });

    test('replacing a previously bound variant keeps the line identity and overwrites the value', async () => {
        const session = ot3Session({
            step_data: {
                language: 'en',
                cart: [{ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 2, variant_id: 'var-old', variant_label: 'L' }],
            },
        });
        const res = await OrderSessionService.bindVariant(session, 'prod-1', 'var-m', {
            shopId: 'shop-1', customerChannelId: 'psid-ot3', mutationsAllowed: true, variant: { label: 'M' },
        });
        expect(res.bound).toBe(true);
        expect(session.step_data.cart[0]).toMatchObject({ variant_id: 'var-m', variant_label: 'M', quantity: 2 });
    });

    test('binds product_info when the product is being configured but not yet carted', async () => {
        const session = ot3Session({
            current_step: 'COLLECTING_QUANTITY',
            step_data: { language: 'en' },
            product_info: { id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1, track_quantity: true, stock_snapshot: 8 },
        });
        const res = await OrderSessionService.bindVariant(session, 'prod-1', 'var-m', {
            shopId: 'shop-1', customerChannelId: 'psid-ot3', mutationsAllowed: true, variant: { label: 'M' },
        });
        expect(res).toMatchObject({ bound: true, target: 'product_info', current_step: 'COLLECTING_QUANTITY' });
        const upd = session.update.mock.calls.find(([patch]) => patch.product_info);
        expect(upd[0].product_info).toMatchObject({ id: 'prod-1', variant_id: 'var-m', variant_label: 'M' });
        expect(upd[0].product_info.stock_snapshot).toBe(8); // untouched catalog facts survive
    });

    // Mission §5 invariant 4: any cart change must invalidate a previously
    // approved summary (bound_context_version pins confirmed_summary_hash).
    test('bindVariant clears confirmed_summary_hash on the cart line', async () => {
        const session = ot3Session({
            step_data: {
                language: 'en',
                confirmed_summary_hash: 'HASH-1',
                cart: [{ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1 }],
            },
        });
        await OrderSessionService.bindVariant(session, 'prod-1', 'var-m', {
            shopId: 'shop-1', customerChannelId: 'psid-ot3', mutationsAllowed: true, variant: { label: 'M' },
        });
        const upd = session.update.mock.calls.find(([patch]) => patch.step_data);
        expect(upd[0].step_data.confirmed_summary_hash).toBeUndefined();
        expect(session.step_data.confirmed_summary_hash).toBeUndefined();
    });

    test('bindVariant clears the approval hash even when only product_info is being configured', async () => {
        const session = ot3Session({
            current_step: 'COLLECTING_QUANTITY',
            step_data: { language: 'en', confirmed_summary_hash: 'HASH-2' },
            product_info: { id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1, track_quantity: true, stock_snapshot: 8 },
        });
        await OrderSessionService.bindVariant(session, 'prod-1', 'var-m', {
            shopId: 'shop-1', customerChannelId: 'psid-ot3', mutationsAllowed: true, variant: { label: 'M' },
        });
        const upd = session.update.mock.calls.find(([patch]) => patch.product_info);
        expect(upd[0].step_data).toBeDefined();
        expect(upd[0].step_data.confirmed_summary_hash).toBeUndefined();
    });

    test('another customer cannot bind into this session — rejected BEFORE any gate call', async () => {
        const session = ot3Session();
        const res = await OrderSessionService.bindVariant(session, 'prod-1', 'var-m', {
            shopId: 'shop-1', customerChannelId: 'psid-VICTIM', mutationsAllowed: true,
        });
        expect(res).toEqual({ bound: false, reason: 'scope_mismatch' });
        expect(authorize).not.toHaveBeenCalled();
        expect(session.update).not.toHaveBeenCalled();
    });

    test('a different shop is a scope mismatch', async () => {
        const session = ot3Session();
        const res = await OrderSessionService.bindVariant(session, 'prod-1', 'var-m', {
            shopId: 'shop-999', customerChannelId: 'psid-ot3', mutationsAllowed: true,
        });
        expect(res).toEqual({ bound: false, reason: 'scope_mismatch' });
        expect(authorize).not.toHaveBeenCalled();
    });

    test('a SUSPENDED (paused) session is not eligible', async () => {
        const session = ot3Session({ status: 'SUSPENDED' });
        const res = await OrderSessionService.bindVariant(session, 'prod-1', 'var-m', {
            shopId: 'shop-1', customerChannelId: 'psid-ot3', mutationsAllowed: true,
        });
        expect(res).toEqual({ bound: false, reason: 'session_not_active' });
        expect(authorize).not.toHaveBeenCalled();
    });

    test('an expired session is rejected', async () => {
        const session = ot3Session({ expires_at: new Date(Date.now() - 1000) });
        const res = await OrderSessionService.bindVariant(session, 'prod-1', 'var-m', {
            shopId: 'shop-1', customerChannelId: 'psid-ot3', mutationsAllowed: true,
        });
        expect(res).toEqual({ bound: false, reason: 'session_expired' });
        expect(authorize).not.toHaveBeenCalled();
    });

    test('a cart without a matching product line binds nothing (no phantom line)', async () => {
        const session = ot3Session({ product_info: null });
        const res = await OrderSessionService.bindVariant(session, 'prod-9', 'var-m', {
            shopId: 'shop-1', customerChannelId: 'psid-ot3', mutationsAllowed: true,
        });
        expect(res).toEqual({ bound: false, reason: 'no_matching_line' });
        expect(session.update.mock.calls.filter(([patch]) => patch.step_data)).toHaveLength(0);
    });

    test('the kill switch is honored: mutationsAllowed=false + gate denial writes nothing', async () => {
        authorize.mockResolvedValueOnce({ authorized: false, reasonCode: 'merchant_mode_allows_mutation' });
        const session = ot3Session();
        await expect(OrderSessionService.bindVariant(session, 'prod-1', 'var-m', {
            shopId: 'shop-1', customerChannelId: 'psid-ot3', mutationsAllowed: false,
        })).rejects.toThrow(/Action Gate denied EDIT_PREORDER_CART/);
        expect(session.update).not.toHaveBeenCalled();
    });

    test('COLLECTING_QUANTITY: a variant-carrying product_info validates the QUANTITY against the variant and the new line keeps variant_id + label', async () => {
        productSearch.checkStock.mockResolvedValue({
            available: true,
            quantity: 2,
            product: { price: 1650, quantity: 5, track_quantity: true, in_stock: true },
            selectedVariant: { id: 'var-m', quantity: 2, price: null },
        });
        const session = makeSession({
            customer_channel_id: 'psid-ot3',
            current_step: 'COLLECTING_QUANTITY',
            step_data: { language: 'en' },
            product_info: { id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1, variant_id: 'var-m', variant_label: 'M', track_quantity: true },
        });

        const res = await OrderSessionService.handleCurrentStep(session, '2', null, { conversationId: 'conv-1', mutationsAllowed: true });

        expect(res.current_step).toBe('ADD_MORE');
        // D-P2-02 selector is passed for a variant-carrying configuration
        expect(productSearch.checkStock).toHaveBeenCalledWith('prod-1', 'shop-1', 2, { variantId: 'var-m' });
        expect(res.step_data.cart[0]).toMatchObject({ product_id: 'prod-1', quantity: 2, variant_id: 'var-m', variant_label: 'M', stock_snapshot: 2 });
    });

    test('an out-of-stock variant quantity fails closed at the quantity step, product rollup cannot substitute', async () => {
        productSearch.checkStock.mockResolvedValue({
            available: false, reason: 'Only 1 unit(s) left in stock', quantity: 1,
            product: { price: 1650, quantity: 5, track_quantity: true },
            selectedVariant: { id: 'var-m', quantity: 1 },
        });
        const session = makeSession({
            current_step: 'COLLECTING_QUANTITY',
            step_data: { language: 'en' },
            product_info: { id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1, variant_id: 'var-m' },
        });
        const res = await OrderSessionService.handleCurrentStep(session, '3', null);
        expect(res.current_step).toBe('COLLECTING_QUANTITY');
        expect(res.prompt).toMatch(/only 1 in stock/i);
    });

    test('summary revalidation uses the VARIANT price and count for a variant line', async () => {
        productSearch.checkStock.mockResolvedValue({
            available: true,
            quantity: 3,
            product: { price: 1650, quantity: 5, track_quantity: true, in_stock: true },
            selectedVariant: { id: 'var-m', price: 1750, quantity: 3 },
        });
        createOrderInternal.mockResolvedValue({
            id: 'ord-9', order_number: '100009', total: 1810, shop_id: 'shop-1', payment_method: 'cod',
        });
        issueInvoiceForOrder.mockResolvedValue({ invoice: { invoice_number: 'INV-100009' }, text: '🧾 INVOICE' });
        const session = makeSession({
            current_step: 'ORDER_SUMMARY',
            product_info: null,
            step_data: {
                language: 'en', name: 'Evan', phone: '01886895874', address: 'Mirpur, Dhaka',
                delivery_charge: 60, payment_method: 'cod',
                cart: [{ product_id: 'prod-1', name: 'Azal Lawn', price: 1650, quantity: 1, variant_id: 'var-m', track_quantity: true, stock_snapshot: 3 }],
            },
        });

        const res = await OrderSessionService.handleCurrentStep(session, 'YES', null, { conversationId: 'conv-1', mutationsAllowed: true });
        await new Promise(resolve => setImmediate(resolve));

        // variant price 1750 (not the parent 1650) repriced the line
        expect(res.step_data.cart[0].price).toBe(1750);
        expect(res.completed).toBe(true);
        const [, orderData] = createOrderInternal.mock.calls[0];
        expect(orderData.items).toEqual([{ product_id: 'prod-1', quantity: 1, variant_id: 'var-m' }]);
    });

    test('summary line renders the variant label; product-level lines render byte-identically', () => {
        const withVariant = OrderSessionService.generateOrderSummary(makeSession(), {
            language: 'en',
            cart: [{ product_id: 'prod-1', name: 'Lawn', variant_id: 'var-m', variant_label: 'Size M', price: 1750, quantity: 2 }],
        }, 'en');
        expect(withVariant).toContain('📦 Lawn · Size M x2 — ৳3500');

        const plain = OrderSessionService.generateOrderSummary(makeSession(), {
            language: 'en',
            cart: [{ product_id: 'prod-1', name: 'Lawn', price: 1650, quantity: 2 }],
        }, 'en');
        expect(plain).toContain('📦 Lawn x2 — ৳3300');
        expect(plain).not.toContain('·');
    });

    test('getCartItems fallback synthesizes a variant-carrying line from product_info (and stays legacy without one)', () => {
        const bound = OrderSessionService.getCartItems(
            { product_info: { id: 'prod-1', name: 'Lawn', price: 1650, quantity: 1, variant_id: 'var-m', variant_label: 'M' } }, {},
        );
        expect(bound[0]).toMatchObject({ product_id: 'prod-1', variant_id: 'var-m', variant_label: 'M' });
        const legacy = OrderSessionService.getCartItems(
            { product_info: { id: 'prod-1', name: 'Lawn', price: 1650, quantity: 1 } }, {},
        );
        expect(Object.keys(legacy[0])).not.toContain('variant_id');
        expect(Object.keys(legacy[0])).not.toContain('variant_label');
    });
});

describe('COLLECTING_QUANTITY — contextual-commerce §6 typed variant equivalence', () => {
    const ProductVariant = require('../../product/product-variant.entity');
    const jeans = () => makeSession({
        current_step: 'COLLECTING_QUANTITY',
        status: 'ACTIVE',
        expires_at: new Date(Date.now() + 60 * 60 * 1000),
        customer_channel_id: 'psid-1',
        step_data: { language: 'bn' },
        product_info: { id: 'prod-1', name: 'Classic Blue Denim Jeans', price: 1290, quantity: 30, track_quantity: true },
    });
    const sizeRow = (over = {}) => ({ id: 'v-32', option_name: 'Size', option_value: '32', price: null, quantity: 6, ...over });

    beforeEach(() => {
        ProductVariant.findAll.mockResolvedValue([]);
        productSearch.checkStock.mockResolvedValue({
            available: true, quantity: 30,
            product: { price: 1290, quantity: 30, track_quantity: true },
        });
    });
    afterEach(() => { ProductVariant.findAll.mockResolvedValue([]); });

    test('"32" binds the Size-32 variant — NEVER 32 units (the misinterpretation accident)', async () => {
        ProductVariant.findAll.mockResolvedValue([sizeRow()]);
        const bindSpy = jest.spyOn(OrderSessionService, 'bindVariant')
            .mockResolvedValue({ bound: true, target: 'product_info', current_step: 'COLLECTING_QUANTITY' });
        const session = jeans();
        const r = await OrderSessionService.handleCurrentStep(session, '32', null, {});
        expect(bindSpy).toHaveBeenCalledWith(session, 'prod-1', 'v-32', expect.objectContaining({
            variant: expect.objectContaining({ label: '32' }),
        }));
        expect(r.current_step).toBe('COLLECTING_QUANTITY');
        expect(r.prompt).toContain('32');
        expect(r.step_data.cart).toBeUndefined();
        expect(productSearch.checkStock).not.toHaveBeenCalled();
    });

    test('Bengali inflection "নীলটা" binds the নীল option (same matcher as the tap lane)', async () => {
        ProductVariant.findAll.mockResolvedValue([sizeRow({ id: 'v-blue', option_name: 'Color', option_value: 'নীল' })]);
        const bindSpy = jest.spyOn(OrderSessionService, 'bindVariant')
            .mockResolvedValue({ bound: true, target: 'product_info', current_step: 'COLLECTING_QUANTITY' });
        const r = await OrderSessionService.handleCurrentStep(jeans(), 'নীলটা', null, {});
        expect(bindSpy).toHaveBeenCalledWith(expect.anything(), 'prod-1', 'v-blue', expect.anything());
        expect(r.prompt).toContain('নীল');
    });

    test('"2" with sizes 28/30/32 is a QUANTITY (no option match → legacy path)', async () => {
        ProductVariant.findAll.mockResolvedValue([
            sizeRow({ id: 'v-28', option_value: '28' }), sizeRow({ id: 'v-30', option_value: '30' }), sizeRow(),
        ]);
        const bindSpy = jest.spyOn(OrderSessionService, 'bindVariant');
        const r = await OrderSessionService.handleCurrentStep(jeans(), '2', null, {});
        expect(bindSpy).not.toHaveBeenCalled();
        expect(productSearch.checkStock).toHaveBeenCalledWith('prod-1', 'shop-1', 2);
        expect(r.current_step).toBe('ADD_MORE');
        expect(r.step_data.cart[0].quantity).toBe(2);
    });

    test('"2 ta" keeps the quantity meaning even when a "2" option exists (explicit unit wins)', async () => {
        ProductVariant.findAll.mockResolvedValue([sizeRow({ id: 'v-2', option_value: '2' })]);
        const bindSpy = jest.spyOn(OrderSessionService, 'bindVariant');
        const r = await OrderSessionService.handleCurrentStep(jeans(), '2 ta', null, {});
        expect(bindSpy).not.toHaveBeenCalled();
        expect(r.current_step).toBe('ADD_MORE');
        expect(r.step_data.cart[0].quantity).toBe(2);
    });

    test('an out-of-stock option is answered honestly and nothing binds', async () => {
        ProductVariant.findAll.mockResolvedValue([sizeRow({ quantity: 0 })]);
        const bindSpy = jest.spyOn(OrderSessionService, 'bindVariant');
        const r = await OrderSessionService.handleCurrentStep(jeans(), '32', null, {});
        expect(bindSpy).not.toHaveBeenCalled();
        expect(r.current_step).toBe('COLLECTING_QUANTITY');
        expect(r.prompt).toContain('স্টকে নেই');
        expect(r.step_data.cart).toBeUndefined();
    });

    test('once a variant is chosen, numbers are quantities again (legacy byte-path)', async () => {
        ProductVariant.findAll.mockResolvedValue([sizeRow()]);
        const session = jeans();
        session.product_info.variant_id = 'v-32';
        const bindSpy = jest.spyOn(OrderSessionService, 'bindVariant');
        const r = await OrderSessionService.handleCurrentStep(session, '32', null, {});
        expect(bindSpy).not.toHaveBeenCalled();
        expect(r.current_step).toBe('ADD_MORE');
        expect(r.step_data.cart[0].quantity).toBe(32);
    });

    test('a gate denial binds nothing, stays on the step, and never falls through to quantity', async () => {
        ProductVariant.findAll.mockResolvedValue([sizeRow()]);
        jest.spyOn(OrderSessionService, 'bindVariant').mockRejectedValue(new Error('Action Gate denied'));
        const r = await OrderSessionService.handleCurrentStep(jeans(), '32', null, {});
        expect(r.current_step).toBe('COLLECTING_QUANTITY');
        expect(r.prompt).toContain('যুক্ত করা যায়নি');
        expect(r.step_data.cart).toBeUndefined();
        expect(productSearch.checkStock).not.toHaveBeenCalled();
    });

    test('C05 combined "32 সাইজ, ২টা নিবো" binds Size 32 AND carts quantity 2 in one turn', async () => {
        ProductVariant.findAll.mockResolvedValue([sizeRow()]);
        productSearch.checkStock.mockResolvedValue({
            available: true, quantity: 6,
            product: { price: 1290, quantity: 30, track_quantity: true },
            selectedVariant: { id: 'v-32', quantity: 6, price: null },
        });
        const session = jeans();
        const r = await OrderSessionService.handleCurrentStep(session, '32 সাইজ, ২টা নিবো', null, {});
        expect(r.current_step).toBe('ADD_MORE');
        expect(r.step_data.cart[0]).toMatchObject({ product_id: 'prod-1', quantity: 2, variant_id: 'v-32' });
        expect(productSearch.checkStock).toHaveBeenCalledWith('prod-1', 'shop-1', 2, { variantId: 'v-32' });
    });

    test('ambiguous option values (two rows match) never bind the wrong one', async () => {
        ProductVariant.findAll.mockResolvedValue([
            sizeRow({ id: 'v-a', option_name: 'Size', option_value: '32' }),
            sizeRow({ id: 'v-b', option_name: 'Waist', option_value: '32' }),
        ]);
        const bindSpy = jest.spyOn(OrderSessionService, 'bindVariant');
        const r = await OrderSessionService.handleCurrentStep(jeans(), '32', null, {});
        expect(bindSpy).not.toHaveBeenCalled();
        expect(r.current_step).toBe('ADD_MORE'); // falls to the legacy quantity path
    });
});

// WS-C P1/P2 (2026-12-10 live leg): the single-gateway branch announced COD
// while storing the actual gateway (self-mfs), and an order-status question
// during review-pending fell through to the product-search not-found copy.
describe('WS-C payment announcement + review-pending status', () => {
    const zoneChoice = { zone: 'inside_dhaka', charge: 60 };

    test('P1: a lone self-mfs gateway is announced as itself, never as COD', async () => {
        PaymentConfigEntity.findAll.mockResolvedValueOnce([
            { gateway: 'self-mfs', provider: null, account_type: null, is_enabled: true, verification_level: null, credentials: null },
        ]);
        const session = makeSession({ current_step: 'COLLECTING_ADDRESS' });
        const stepData = { language: 'bn' };
        const out = await OrderSessionService._advanceAfterZone(session, stepData, zoneChoice, 'bn', true);
        expect(stepData.payment_method).toBe('self-mfs');
        expect(out.prompt).toContain('বিকাশ');
        expect(out.prompt).not.toContain('ক্যাশ অন ডেলিভারি');
        expect(out.nextStep).toBe('COLLECTING_NOTES');
    });

    test('P1: COD-only announcement stays byte-identical', async () => {
        PaymentConfigEntity.findAll.mockResolvedValueOnce([]);
        const session = makeSession({ current_step: 'COLLECTING_ADDRESS' });
        const stepData = { language: 'bn' };
        const out = await OrderSessionService._advanceAfterZone(session, stepData, zoneChoice, 'bn', true);
        expect(stepData.payment_method).toBe('cod');
        expect(out.prompt).toContain(
            'পেমেন্ট: ক্যাশ অন ডেলিভারি (COD)।\nকোনো বিশেষ নির্দেশনা আছে? (না থাকলে "না" লিখুন)');
    });

    test('P2: blocked confirmation marks review-pending; the status question answers in-domain', async () => {
        const stepData = {
            name: 'Evan', phone: '01886895874', address: 'Mirpur, Dhaka',
            delivery_charge: 60, payment_method: 'cod', language: 'bn',
        };
        const session = makeSession({ current_step: 'ORDER_SUMMARY', step_data: stepData });
        const res = await OrderSessionService.handleCurrentStep(session, 'YES', null, {
            conversationId: 'conv-1', mutationsAllowed: false,
        });
        expect(res.state).toBe('AWAITING_CONFIRMATION');
        expect(res.step_data.merchant_review_pending).toBe(true);
        expect(session.update).toHaveBeenCalled();

        const pending = makeSession({
            current_step: 'ORDER_SUMMARY',
            step_data: { ...stepData, merchant_review_pending: true },
        });
        const status = await OrderSessionService.handleCurrentStep(pending, 'অর্ডারটা কোন স্টেজে?', null, {
            conversationId: 'conv-1',
        });
        expect(status.order_status_pending_answer).toBe(true);
        expect(status.prompt).toContain('নিশ্চিতকরণের অপেক্ষায়');
        expect(status.prompt).not.toContain('পাচ্ছি না');
        expect(status.completed).toBe(false);
    });

    test('P2: a normal pending customer reply is NOT swallowed by the status path', async () => {
        const stepData = {
            name: 'Evan', phone: '01886895874', address: 'Mirpur, Dhaka',
            delivery_charge: 60, payment_method: 'cod', language: 'bn',
            merchant_review_pending: true,
        };
        const session = makeSession({ current_step: 'ORDER_SUMMARY', step_data: stepData });
        const res = await OrderSessionService.handleCurrentStep(session, 'ঠিকানা বদলাবো', null, {
            conversationId: 'conv-1', mutationsAllowed: false,
        });
        expect(res.order_status_pending_answer).toBeUndefined();
    });
});
