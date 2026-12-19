'use strict';

/**
 * M06 R6/T01/T02/T04 — variant truth through REAL evidence + presentation:
 * every explicit attribute must land on ONE eligible SKU; "black 32" against
 * a blue/32 + black/34 catalog must never match either; combinations and
 * explicit unavailability are honest; backorder is labeled distinctly.
 */

process.env.NODE_ENV = 'test';

const {
    resolveContextualAttributeEvidence,
    buildFacts,
} = require('../../grounding/product-evidence.service');
const {
    buildProductPresentation,
    renderMessengerProductPresentation,
} = require('../product-presentation');

const SHOP = 'shop-m06';

const denim = (variants, overrides = {}) => ({
    id: 'p-denim',
    shop_id: SHOP,
    name: 'Classic Blue Denim Jeans',
    price: 1290,
    is_active: true,
    in_stock: true,
    track_quantity: true,
    quantity: variants.reduce((sum, v) => sum + (v.quantity || 0), 0),
    allow_backorder: false,
    variants,
    images: [],
    ...overrides,
});

const v = (id, optionName, optionValue, price, quantity, extra = {}) => ({
    id, option_name: optionName, option_value: optionValue, price, quantity, is_active: true, ...extra,
});

const presentationFor = (product, message, language = 'bn') => {
    const evidence = resolveContextualAttributeEvidence({ shopId: SHOP, message, contextProducts: [product] });
    return buildProductPresentation(evidence, { message, language, selectedVariants: {} });
};

describe('M06 R6 — all explicit attributes on one eligible SKU', () => {
    const catalog = denim([
        v('v-blue-32', 'Color / Size', 'Blue / 32', 1290, 5),
        v('v-black-34', 'Color / Size', 'Black / 34', 1390, 3),
    ]);

    test('"black 32" never matches blue/32 or black/34', () => {
        const presentation = presentationFor(catalog, 'black 32');
        const product = presentation.products[0];
        expect(product.selectedVariant).toBeNull();
        expect(product.variantResolution).toBe('EXPLICIT_UNAVAILABLE');
        const rendered = renderMessengerProductPresentation(presentation, 'bn');
        expect(rendered.text).not.toMatch(/স্টকে আছে।|In stock\./);
    });

    test('"blue 32" matches exactly the blue/32 SKU with its live price', () => {
        const presentation = presentationFor(catalog, 'blue 32');
        const product = presentation.products[0];
        expect(product.selectedVariant?.id).toBe('v-blue-32');
        expect(product.variantResolution).toBe('MATCHED_SINGLE');
        expect(product.price.amount).toBe(1290);
    });

    test('bare "32" resolves the single size-bearing SKU', () => {
        const presentation = presentationFor(catalog, '32 সাইজটা আছে?');
        expect(presentation.products[0].selectedVariant?.id).toBe('v-blue-32');
    });

    test('"etar black ta ase?" preserves the black SKU (Banglish anaphora)', () => {
        const presentation = presentationFor(catalog, 'etar black ta ase?');
        expect(presentation.products[0].selectedVariant?.id).toBe('v-black-34');
    });

    test('disabled variant is never selected', () => {
        const withDisabled = denim([
            v('v-blue-32', 'Color / Size', 'Blue / 32', 1290, 5),
            v('v-black-32', 'Color / Size', 'Black / 32', 1390, 4, { is_active: false }),
        ]);
        const presentation = presentationFor(withDisabled, 'black 32');
        expect(presentation.products[0].selectedVariant).toBeNull();
        expect(presentation.products[0].variantResolution).toBe('EXPLICIT_UNAVAILABLE');
    });
});

describe('M06 R6 — combinations and explicit unavailability', () => {
    const combos = denim([
        v('v-blue-32', 'Color / Size', 'Blue / 32', 1290, 5),
        v('v-black-32', 'Color / Size', 'Black / 32', 1390, 0),
    ]);

    test('"32 সাইজটা আছে?" surfaces both combinations with honest availability', () => {
        const presentation = presentationFor(combos, '32 সাইজটা আছে?');
        const product = presentation.products[0];
        expect(product.variantResolution).toBe('MATCHED_COMBINATIONS');
        expect(product.matchingVariants.map((m) => m.id).sort()).toEqual(['v-black-32', 'v-blue-32']);
        const rendered = renderMessengerProductPresentation(presentation, 'bn');
        // must NOT be a bare parent-level "in stock" claim
        expect(rendered.text).not.toBe('স্টকে আছে।');
        expect(rendered.text.length).toBeGreaterThan(0);
    });

    test('"36 সাইজটা আছে?" is explicitly unavailable and lists live options', () => {
        const presentation = presentationFor(combos, '36 সাইজটা আছে?');
        const product = presentation.products[0];
        expect(product.variantResolution).toBe('EXPLICIT_UNAVAILABLE');
        const rendered = renderMessengerProductPresentation(presentation, 'bn');
        expect(rendered.text).not.toMatch(/স্টকে আছে।|In stock\./);
    });
});

describe('M06 R6/T04 — backorder is distinct from in-stock', () => {
    test('tracked parent at zero with allow_backorder → BACKORDER fact, not IN_STOCK', () => {
        const product = denim([v('v-blue-32', 'Color / Size', 'Blue / 32', 1290, 0)], {
            allow_backorder: true, quantity: 0,
        });
        const facts = buildFacts(product);
        expect(facts.stock.value).toBe('BACKORDER');
        expect(facts.allowBackorder.value).toBe(true);
    });

    test('zero-stock variant without backorder stays OUT_OF_STOCK', () => {
        const product = denim([v('v-blue-32', 'Color / Size', 'Blue / 32', 1290, 0)]);
        const facts = buildFacts(product);
        expect(facts.stock.value).toBe('OUT_OF_STOCK');
    });

    test('backorder copy is labeled distinctly in the rendered presentation', () => {
        const product = denim([v('v-blue-32', 'Color / Size', 'Blue / 32', 1290, 0)], {
            allow_backorder: true, quantity: 0,
        });
        const presentation = presentationFor(product, '32 সাইজটা আছে?');
        const rendered = renderMessengerProductPresentation(presentation, 'bn');
        expect(rendered.text).toMatch(/প্রি-অর্ডার|ব্যাকঅর্ডার/);
        expect(rendered.text).not.toMatch(/স্টকে আছে।/);
    });
});
