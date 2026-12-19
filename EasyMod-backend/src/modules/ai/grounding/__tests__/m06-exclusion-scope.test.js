'use strict';

process.env.NODE_ENV = 'test';
process.env.API_URL = 'https://api.easymod.tech';
process.env.PUBLIC_ASSET_URL = 'https://assets.easymod.tech';

/**
 * M06 F-10 — search-lane exclusion must drop ONLY the ruled-out product.
 *
 * filterExcludedCandidates is the shared narrowing the router applies BEFORE
 * the explicit-name promotion (WS-C M7). A customer who names BOTH the product
 * they rule out and the product they want ("X বাদ দিয়ে Y দেখান") must keep Y.
 * The verbatim-quote check was scoped to the WHOLE message, so a requested
 * product whose full name is quoted after the cue was wrongly excluded too —
 * collapsing a real catalog to NOT_FOUND ("we don't sell that"), a false claim.
 * The term-coverage and identity-name checks are already scoped to the excluded
 * noun; the quote check must be as well.
 */

const grounding = require('src/modules/ai/grounding');

const SHOP = 'shop-a';

const row = (overrides = {}) => ({
    id: 'product-1',
    shop_id: SHOP,
    name: 'Classic Blue Denim Jacket',
    category: 'jacket',
    price: 2400,
    is_active: true,
    variants: [],
    ...overrides,
});

const jacket = row({ id: 'jacket-1', name: 'Classic Blue Denim Jacket' });
const jeans = row({ id: 'jeans-1', name: 'Classic Blue Denim Jeans', category: 'jeans', price: 1290 });

describe('M06 F-10 — exclusion scope is the ruled-out noun, not the whole message', () => {
    test('naming both the excluded and the requested product keeps the requested one', () => {
        const message = 'Classic Blue Denim Jacket বাদ দিয়ে Classic Blue Denim Jeans দেখান';
        const kept = grounding.filterExcludedCandidates({
            shopId: SHOP, message, candidates: [jacket, jeans],
        });
        const ids = kept.map((p) => p.id);
        expect(ids).not.toContain('jacket-1');
        expect(ids).toContain('jeans-1');
    });

    test('M7 control: a single ruled-out product quoted before the cue is still removed', () => {
        const message = 'Classic Blue Denim Jeans বাদ দিয়ে আর কী আছে?';
        const kept = grounding.filterExcludedCandidates({
            shopId: SHOP, message, candidates: [jacket, jeans],
        });
        const ids = kept.map((p) => p.id);
        expect(ids).not.toContain('jeans-1');
        expect(ids).toContain('jacket-1');
    });

    test('no exclusion cue returns the candidate set unchanged', () => {
        const message = 'Classic Blue Denim Jeans দেখান';
        const kept = grounding.filterExcludedCandidates({
            shopId: SHOP, message, candidates: [jacket, jeans],
        });
        expect(kept.map((p) => p.id)).toEqual(['jacket-1', 'jeans-1']);
    });

    test('English exclusion scopes to the ruled-out noun as well', () => {
        const message = 'show me Classic Blue Denim Jeans other than Classic Blue Denim Jacket';
        const kept = grounding.filterExcludedCandidates({
            shopId: SHOP, message, candidates: [jacket, jeans],
        });
        const ids = kept.map((p) => p.id);
        expect(ids).not.toContain('jacket-1');
        expect(ids).toContain('jeans-1');
    });
});