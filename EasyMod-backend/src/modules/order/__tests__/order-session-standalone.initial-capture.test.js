'use strict';

/**
 * Contextual-commerce §7 (progressive clarification): startOrderSession must
 * capture quantity/variant the customer ALREADY supplied in the starting
 * message ("duitta nibo", "32 size er jeans ta nibo") through the SAME gated
 * step machine — never re-ask for it. No recognized field, a denied clamp or a
 * question-shaped message keeps today's ask byte-identical.
 */

const mockOrderSessionModel = {
    findOne: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
};
jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: { define: jest.fn(() => mockOrderSessionModel), transaction: jest.fn() },
}));
jest.mock('../order.service', () => ({ createOrderInternal: jest.fn() }));
jest.mock('../../payment/self-mfs-handler.service', () => ({ verifyPaymentScreenshot: jest.fn() }));
jest.mock('../../rto-shield/rto-shield.service', () => ({ checkPhone: jest.fn() }));
jest.mock('../../product/product-search.service', () => ({
    checkStock: jest.fn(),
    searchForOrder: jest.fn(),
}));
jest.mock('../../product/product-variant.entity', () => ({ findAll: jest.fn(async () => []) }));
jest.mock('../../ai/image-product-matcher.service', () => ({ matchImageMessage: jest.fn() }));
jest.mock('../../customer/customer.entity', () => ({ findOne: jest.fn(async () => ({ id: 'cust-1' })), findByPk: jest.fn() }));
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
const productSearch = require('../../product/product-search.service');
const ProductVariant = require('../../product/product-variant.entity');

const CONV = '22222222-2222-2222-2222-222222222222';
const META = '33333333-3333-3333-3333-333333333333';

const makeCreatedSession = (productInfo) => ({
    id: 'sess-new',
    shop_id: 'shop-1',
    customer_id: null,
    customer_channel_id: 'psid-1',
    meta_channel_id: META,
    status: 'ACTIVE',
    current_step: 'COLLECTING_QUANTITY',
    step_data: { language: 'bn' },
    product_info: productInfo,
    expires_at: new Date(Date.now() + 60 * 60 * 1000),
    update: jest.fn().mockResolvedValue(undefined),
});

const startArgs = (message, over = {}) => ({
    shop_id: 'shop-1',
    customer_channel_id: 'psid-1',
    meta_channel_id: META,
    conversation_id: CONV,
    channel: 'messenger',
    initial_message: message,
    language: 'bn',
    product_info: { id: 'prod-1', name: 'Classic Blue Denim Jeans', price: 1290 },
    mutationsAllowed: true,
    ...over,
});

beforeEach(() => {
    jest.clearAllMocks();
    mockOrderSessionModel.findOne.mockResolvedValue(null); // no existing session
    ProductVariant.findAll.mockResolvedValue([]);
    productSearch.checkStock.mockResolvedValue({
        available: true, quantity: 30,
        product: { price: 1290, quantity: 30, track_quantity: true },
    });
});

describe('startOrderSession — §7 supplied-field capture', () => {
    test('"2 ta jeans nibo" carts quantity 2 and lands on ADD_MORE — quantity is never re-asked', async () => {
        const session = makeCreatedSession({ id: 'prod-1', name: 'Classic Blue Denim Jeans', price: 1290, quantity: 30, track_quantity: true });
        mockOrderSessionModel.create.mockResolvedValue(session);
        const r = await OrderSessionService.startOrderSession(startArgs('2 ta jeans nibo'));
        expect(r.session_id).toBe('sess-new');
        expect(r.prompt).toContain('কার্টে যোগ হয়েছে');
        expect(session.update).toHaveBeenCalledWith(expect.objectContaining({ current_step: 'ADD_MORE' }));
        const cartWrite = session.update.mock.calls.find(([patch]) => patch.step_data && patch.step_data.cart);
        expect(cartWrite[0].step_data.cart[0]).toMatchObject({ product_id: 'prod-1', quantity: 2 });
    });

    test('"duitta nibo" (spoken quantity) is captured the same way', async () => {
        const session = makeCreatedSession({ id: 'prod-1', name: 'Jeans', price: 1290, quantity: 30, track_quantity: true });
        mockOrderSessionModel.create.mockResolvedValue(session);
        const r = await OrderSessionService.startOrderSession(startArgs('duitta nibo'));
        expect(r.prompt).toContain('কার্টে যোগ হয়েছে');
        const cartWrite = session.update.mock.calls.find(([patch]) => patch.step_data && patch.step_data.cart);
        expect(cartWrite[0].step_data.cart[0].quantity).toBe(2);
    });

    test('"32 size er jeans ta nibo" binds Size 32 and asks ONLY the remaining quantity', async () => {
        ProductVariant.findAll.mockResolvedValue([
            { id: 'v-32', option_name: 'Size', option_value: '32', price: null, quantity: 6 },
        ]);
        const session = makeCreatedSession({ id: 'prod-1', name: 'Classic Blue Denim Jeans', price: 1290, quantity: 30, track_quantity: true });
        mockOrderSessionModel.create.mockResolvedValue(session);
        const r = await OrderSessionService.startOrderSession(startArgs('32 size er jeans ta nibo'));
        expect(r.prompt).toContain('32');
        expect(r.prompt).toContain('কয়টা নিবেন');
        const piWrite = session.update.mock.calls.find(([patch]) => patch.product_info && patch.product_info.variant_id);
        expect(piWrite[0].product_info.variant_id).toBe('v-32');
        expect(session.update).not.toHaveBeenCalledWith(expect.objectContaining({ current_step: 'ADD_MORE' }));
    });

    test('C05 combined "Jeans টা 32 সাইজ, ২টা নিবো" captures variant AND quantity at start', async () => {
        ProductVariant.findAll.mockResolvedValue([
            { id: 'v-32', option_name: 'Size', option_value: '32', price: null, quantity: 6 },
        ]);
        productSearch.checkStock.mockResolvedValue({
            available: true, quantity: 6,
            product: { price: 1290, quantity: 30, track_quantity: true },
            selectedVariant: { id: 'v-32', quantity: 6, price: null },
        });
        const session = makeCreatedSession({ id: 'prod-1', name: 'Classic Blue Denim Jeans', price: 1290, quantity: 30, track_quantity: true });
        mockOrderSessionModel.create.mockResolvedValue(session);
        const r = await OrderSessionService.startOrderSession(startArgs('Jeans টা 32 সাইজ, ২টা নিবো'));
        expect(r.prompt).toContain('কার্টে যোগ হয়েছে');
        const cartWrite = session.update.mock.calls.find(([patch]) => patch.step_data && patch.step_data.cart);
        expect(cartWrite[0].step_data.cart[0]).toMatchObject({ product_id: 'prod-1', quantity: 2, variant_id: 'v-32' });
    });

    test('a plain "jeans ta nibo" keeps today’s quantity ask byte-identical', async () => {
        const session = makeCreatedSession({ id: 'prod-1', name: 'Jeans', price: 1290, quantity: 30, track_quantity: true });
        mockOrderSessionModel.create.mockResolvedValue(session);
        const r = await OrderSessionService.startOrderSession(startArgs('jeans ta nibo'));
        expect(r.prompt).toBe('কয়টা নিবেন?');
        expect(session.update).not.toHaveBeenCalled();
    });

    test('a number inside a product name ("iPhone 15 nibo") is NEVER captured as pieces', async () => {
        const session = makeCreatedSession({ id: 'prod-1', name: 'iPhone 15', price: 1290, quantity: 30, track_quantity: true });
        mockOrderSessionModel.create.mockResolvedValue(session);
        const r = await OrderSessionService.startOrderSession(startArgs('iPhone 15 nibo'));
        expect(r.prompt).toBe('কয়টা নিবেন?');
    });

    test('a denied clamp (mutationsAllowed false) never auto-configures', async () => {
        const session = makeCreatedSession({ id: 'prod-1', name: 'Jeans', price: 1290, quantity: 30, track_quantity: true });
        mockOrderSessionModel.create.mockResolvedValue(session);
        const r = await OrderSessionService.startOrderSession(startArgs('2 ta jeans nibo', { mutationsAllowed: false }));
        expect(r.prompt).toBe('কয়টা নিবেন?');
        expect(session.update).not.toHaveBeenCalled();
    });

    test('the merchant/dashboard default (no clamp passed) keeps today’s behavior', async () => {
        const session = makeCreatedSession({ id: 'prod-1', name: 'Jeans', price: 1290, quantity: 30, track_quantity: true });
        mockOrderSessionModel.create.mockResolvedValue(session);
        const args = startArgs('2 ta jeans nibo');
        delete args.mutationsAllowed;
        const r = await OrderSessionService.startOrderSession(args);
        expect(r.prompt).toBe('কয়টা নিবেন?');
    });

    test('a question-shaped starting message never auto-configures', async () => {
        const session = makeCreatedSession({ id: 'prod-1', name: 'Jeans', price: 1290, quantity: 30, track_quantity: true });
        mockOrderSessionModel.create.mockResolvedValue(session);
        const r = await OrderSessionService.startOrderSession(startArgs('2 ta ache?'));
        expect(r.prompt).toBe('কয়টা নিবেন?');
    });
});
