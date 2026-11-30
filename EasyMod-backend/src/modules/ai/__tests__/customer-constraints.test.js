'use strict';

/**
 * PE-02 budget + attribute parser — the conservative deterministic rules that
 * decide which retrieval constraints exist. Every case here is the contract:
 * clear constraint phrasings (EN / Bengali script / Banglish, including Bengali
 * digits) yield bounds; anything ambiguous or merely numeric yields NOTHING,
 * because the fail-open path must keep pre-PE-02 retrieval byte-identical.
 */

process.env.NODE_ENV = 'test';

const {
    parseBudgetConstraint,
    parseRequestedAttributes,
    MAX_PLAUSIBLE_TAKA,
} = require('src/modules/ai/intent/customer-constraints');

describe('parseBudgetConstraint — upper bounds', () => {
    test.each([
        ['cheap saree under ৳1000', 1000],
        ['saree under 1000', 1000],
        ['under tk 800', 800],
        ['below 1500 taka', 1500],
        ['within ১২০০', 1200],
        ['১০০০৳ এর নিচে', 1000],
        ['শাড়ি ১০০০ টাকার মধ্যে', 1000],
        ['৮০০ টাকার কম', 800],
        ['১৫শের নিচে', 1500],
        ['1 hajar er niche saree', 1000],
        ['১ হাজার টাকার মধ্যে', 1000],
        ['under 2k', 2000],
        ['under 1,500', 1500],
        ['shari er niche 800 tk', 800],
        ['niche 800', 800],
        ['moddhe 1200 taka', 1200],
        ['not more than 3000', 3000],
        ['no more than 2000 taka', 2000],
        ['budget of ৳1200', 1200],
        ['budget 1000', 1000],
        ['cheaper than ৳900', 900],
        ['১০০০ টাকা', null], // bare price mention — NOT a constraint
        ['saree ৳1000', null],
    ])('%s', (message, maxPrice) => {
        expect(parseBudgetConstraint(message).maxPrice).toBe(maxPrice);
    });

    test('Bengali-digit normalization is parse-internal: inputs are never rewritten', () => {
        const message = 'শাড়ি ১০০০ টাকার নিচে';
        const before = message;
        parseBudgetConstraint(message);
        expect(message).toBe(before);
    });
});

describe('parseBudgetConstraint — lower bounds and ranges', () => {
    test.each([
        ['above 1000', 1000],
        ['at least 800 taka', 800],
        ['more than 2000', 2000],
        ['১০০০৳ এর উপরে', 1000],
        ['৫০০০০ টাকার বেশি', 50000],
    ])('min of %s', (message, minPrice) => {
        expect(parseBudgetConstraint(message).minPrice).toBe(minPrice);
    });

    test.each([
        ['1000-2000', 1000, 2000],
        ['৳1000 to 2000 taka', 1000, 2000],
        ['1000 theke 2000', 1000, 2000],
        ['১০০০ থেকে ২০০০', 1000, 2000],
        ['saree ১০০০-২০০০ টাকার', 1000, 2000],
        ['2000-1000', 1000, 2000], // reversed bounds swap — max/min swap guard
    ])('range %s', (message, minPrice, maxPrice) => {
        const got = parseBudgetConstraint(message);
        expect(got).toEqual({ minPrice, maxPrice });
    });

    test('combined min and max phrase', () => {
        expect(parseBudgetConstraint('saree under 1000 and above 500'))
            .toEqual({ minPrice: 500, maxPrice: 1000 });
    });
});

describe('parseBudgetConstraint — fail-open on anything unclear', () => {
    test.each([
        'under koto',
        'koto taka',
        'do you have cotton saree?',
        '36-38 chest size',
        'size 5-7 months baby',
        'since 2023-2024',
        'delivery by 2026-10-22T06:00:00.000Z',
        'order 01712-345-678 done?',
        '০১৭১২-৩৪৫-৬৭৮',
        'cotton saree delivery 1-2 days?',
        'call 01712345678 for taka info',
        'order 456789123',
        `under ${MAX_PLAUSIBLE_TAKA * 10}`,
        'under 50000000',
        '1.5k under',
        'under 1000 or below 1500',
        'above 2000 under 1000',
        'under 1000-2000',
        'wonder 1000',
        'underwear 1000',
        '১৫শাড়ি',
        '',
        null,
        undefined,
        1234,
    ])('%s', (message) => {
        expect(parseBudgetConstraint(message)).toEqual({ minPrice: null, maxPrice: null });
    });

    test('values at the plausible ceiling are kept, above it dropped', () => {
        expect(parseBudgetConstraint('under 1000000').maxPrice).toBe(MAX_PLAUSIBLE_TAKA);
        expect(parseBudgetConstraint('under 1,000,001').maxPrice).toBeNull();
    });
});

describe('parseRequestedAttributes', () => {
    test.each([
        ['formal panjabi under 2000', { style: 'formal' }],
        ['embroidered kurti', { style: 'embroidered' }],
        ['hand-loom saree', { style: 'handloom' }],
        ['block printed cotton', { style: 'block print' }],
        ['block-print panjabi', { style: 'block print' }],
        ['traditional saree', { style: 'traditional' }],
    ])('%s', (message, expected) => {
        expect(parseRequestedAttributes(message)).toEqual(expected);
    });

    test.each([
        'saree',
        'casual printed',            // two distinct styles → not confident
        'traditional and casual',
        '',
        null,
    ])('%s yields null', (message) => {
        expect(parseRequestedAttributes(message)).toBeNull();
    });
});
