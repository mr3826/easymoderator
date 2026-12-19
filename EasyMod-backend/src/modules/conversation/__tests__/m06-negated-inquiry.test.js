'use strict';

/**
 * M06 T06/T11 — a negated purchase that ALSO asks a read-only question must
 * fall through to the grounded pipeline (handled:false) with zero order
 * mutations, while bare negated commands stay handled:true no_mutation.
 */

process.env.NODE_ENV = 'test';

const OrderSessionService = require('../../order/order-session-standalone.service');
const productSearch = require('../../product/product-search.service');
const Customer = require('../../customer/customer.entity');

jest.mock('../../order/order-session-standalone.service', () => ({
    getActiveSession: jest.fn(),
    getResumableSession: jest.fn(),
    processStep: jest.fn(),
    startOrderSession: jest.fn(),
    cancelSession: jest.fn(),
    suspendSession: jest.fn(),
    resumeSession: jest.fn(),
    markAwaitingResume: jest.fn(),
}));
jest.mock('../../product/product-search.service', () => ({ searchForOrder: jest.fn() }));
jest.mock('../../customer/customer.entity', () => ({ findOne: jest.fn() }));
jest.mock('../../ai/image-product-matcher.service', () => ({ matchImageMessage: jest.fn() }));

const { handleOrderFlow } = require('../order-flow.service');

const SHOP = '11111111-1111-1111-1111-111111111111';
const base = (overrides = {}) => ({
    shopId: SHOP,
    customerChannelId: 'fb-psid-m06',
    platform: 'facebook',
    message: '',
    entities: {},
    language: 'bn',
    imageUrls: [],
    ...overrides,
});

beforeEach(() => {
    jest.clearAllMocks();
    OrderSessionService.getActiveSession.mockResolvedValue(null);
    OrderSessionService.getResumableSession.mockResolvedValue(null);
    Customer.findOne.mockResolvedValue({ id: 'cust-1' });
});

describe('M06 T06 — negated inquiry vs bare negation', () => {
    test('"দাম জানতে চাই, অর্ডার করব না" falls through to the grounded pipeline with zero mutations', async () => {
        const res = await handleOrderFlow(base({ message: 'দাম জানতে চাই, অর্ডার করব না' }));
        expect(res.handled).toBe(false);
        expect(res.meta).toEqual(expect.objectContaining({ order_session: 'no_mutation' }));
        expect(productSearch.searchForOrder).not.toHaveBeenCalled();
        expect(OrderSessionService.startOrderSession).not.toHaveBeenCalled();
        expect(OrderSessionService.processStep).not.toHaveBeenCalled();
    });

    test('availability inquiry with negated order also falls through', async () => {
        const res = await handleOrderFlow(base({ message: 'স্টকে আছে কিনা জানতে চাই, অর্ডার করব না' }));
        expect(res.handled).toBe(false);
        expect(productSearch.searchForOrder).not.toHaveBeenCalled();
        expect(OrderSessionService.startOrderSession).not.toHaveBeenCalled();
    });

    test('bare negated purchase stays handled with no mutation', async () => {
        const res = await handleOrderFlow(base({ message: 'এখনই অর্ডার করবেন না' }));
        expect(res.handled).toBe(true);
        expect(res.meta).toEqual(expect.objectContaining({ order_session: 'no_mutation' }));
        expect(productSearch.searchForOrder).not.toHaveBeenCalled();
        expect(OrderSessionService.startOrderSession).not.toHaveBeenCalled();
    });

    test('negated cancel never cancels anything', async () => {
        const res = await handleOrderFlow(base({ message: 'ক্যানসেল করবেন না' }));
        expect(res.handled).toBe(true);
        expect(OrderSessionService.cancelSession).not.toHaveBeenCalled();
        expect(OrderSessionService.startOrderSession).not.toHaveBeenCalled();
    });
});
