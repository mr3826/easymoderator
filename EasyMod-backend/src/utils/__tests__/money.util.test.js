'use strict';

const { toPisha, fromPisha, roundMoney, addMoney, orderMoney } = require('../money.util');

describe('M08 ORD-05 money core', () => {
    test('kills the float accumulation class', () => {
        expect(addMoney(0.1, 0.2)).toBe(0.3);
        expect(addMoney(...Array(10).fill(0.1))).toBe(1);
    });

    test('toPisha rounds half-up with the EPSILON guard', () => {
        expect(toPisha(19.995)).toBe(2000); // binary edge under naive *100
        expect(toPisha('49.99')).toBe(4999);
        expect(toPisha(0)).toBe(0);
    });

    test('roundMoney matches the historical storefront contract', () => {
        expect(roundMoney(1234.567)).toBe(1234.57);
        expect(roundMoney(0.005)).toBe(0.01);
        expect(roundMoney('10')).toBe(10);
    });

    test('orderMoney is exact and guards dishonest shapes', () => {
        const totals = orderMoney({ subtotal: addMoney(19.99, 49.99), discount: 5.5, tax: 0, deliveryFee: 60 });
        expect(totals.subtotal).toBe(69.98);
        expect(totals.total).toBe(124.48);
        expect(() => orderMoney({ subtotal: 10, discount: 11 })).toThrow(RangeError);
        expect(() => orderMoney({ subtotal: -1 })).toThrow(RangeError);
        expect(() => orderMoney({ subtotal: Number.NaN })).toThrow(TypeError);
        expect(() => orderMoney({ subtotal: 10, discount: Number.POSITIVE_INFINITY })).toThrow(TypeError);
    });

    test('poisha boundaries persist two decimals', () => {
        expect(fromPisha(1)).toBe(0.01);
        expect(fromPisha(toPisha(1 / 3))).toBe(0.33);
    });
});
