'use strict';

const { normalizeBdMobile, phoneVariants } = require('../phone-identity.util');
const ci = require('../../modules/customer-intelligence/order-outcome');

describe('M08 ORD-09 shared phone identity', () => {
    test('normalizes every common BD mobile spelling', () => {
        expect(normalizeBdMobile('+8801712345678')).toBe('01712345678');
        expect(normalizeBdMobile('8801712345678')).toBe('01712345678');
        expect(normalizeBdMobile('01712345678')).toBe('01712345678');
        expect(normalizeBdMobile('1712345678')).toBe('01712345678');
        expect(normalizeBdMobile('01712-345678')).toBe('01712345678');
    });

    test('invalid numbers never associate records', () => {
        expect(normalizeBdMobile(null)).toBeNull();
        expect(normalizeBdMobile('12345')).toBeNull();
        expect(normalizeBdMobile('0171234')).toBeNull();
        expect(phoneVariants('not-a-phone')).toEqual([]);
    });

    test('phoneVariants covers the stored spellings', () => {
        expect(phoneVariants('+8801712345678')).toEqual([
            '01712345678', '+8801712345678', '8801712345678', '1712345678',
        ]);
    });

    test('customer-intelligence re-export keeps the identical helpers (no behavior fork)', () => {
        expect(ci.normalizeBdMobile).toBe(normalizeBdMobile);
        expect(ci.phoneVariants).toBe(phoneVariants);
    });
});
