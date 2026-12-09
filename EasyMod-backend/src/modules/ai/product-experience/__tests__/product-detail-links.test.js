'use strict';

/**
 * Card UX refinement (founder mission 2026-12-09 §3/§4) — View-details link
 * AUTHORIZATION. The link is the only new externally-visible surface this
 * change adds, so every gate that can suppress it is pinned here:
 *  - a link exists ONLY under the real storefront authorities (entitled +
 *    published + active + per-product inclusion), never a parallel policy;
 *  - the URL is this deployment's app origin, https, /store/<slug>?p=<id>;
 *  - any authority that cannot answer yields NO link (fail closed), and a
 *    throw resets every product back to the UNKNOWN detail state it had.
 */

process.env.NODE_ENV = 'test';
process.env.APP_URL = 'https://app.easymod.test';

jest.mock('src/modules/storefront/storefront.service', () => ({
    getPublicStorefrontContext: jest.fn(),
    isProductPubliclyIncluded: jest.fn(),
}));

const storefrontService = require('src/modules/storefront/storefront.service');
const {
    attachStorefrontDetailLinks,
    buildStorefrontDetailUrlMap,
    storeDetailUrl,
} = require('src/modules/ai/product-experience/product-detail-links');

const SHOP = 'shop-a';
const CTX = { id: 'sf-1', slug: 'easystyle' };

const product = (id, overrides = {}) => ({
    id, shopId: SHOP, detailLink: { state: 'UNKNOWN', url: null }, ...overrides,
});
const presentation = (products) => ({ shopId: SHOP, selection: products.length === 1 ? 'SINGLE' : 'MULTIPLE', products, detailLink: { state: 'UNKNOWN', url: null } });

beforeEach(() => {
    storefrontService.getPublicStorefrontContext.mockReset();
    storefrontService.isProductPubliclyIncluded.mockReset();
});

describe('storeDetailUrl (the only URL producer)', () => {
    test('builds an https app-origin /store/<slug>?p=<id> url', () => {
        expect(storeDetailUrl('easystyle', 'p-9')).toBe('https://app.easymod.test/store/easystyle?p=p-9');
    });
    test('refuses a malformed slug', () => {
        expect(storeDetailUrl('Bad Slug!', 'p-9')).toBeNull();
    });
    test('refuses a missing product id', () => {
        expect(storeDetailUrl('easystyle', null)).toBeNull();
    });
});

describe('attachStorefrontDetailLinks', () => {
    test('attaches a verified link to exactly the included products (single sets the presentation-level link too)', async () => {
        storefrontService.getPublicStorefrontContext.mockResolvedValue(CTX);
        storefrontService.isProductPubliclyIncluded.mockImplementation((ctx, id) => id === 'p-1');
        const pres = presentation([product('p-1'), product('p-2')]);
        const out = await attachStorefrontDetailLinks(pres);
        expect(out.products[0].detailLink).toEqual({ state: 'STOREFRONT_VERIFIED', url: 'https://app.easymod.test/store/easystyle?p=p-1' });
        expect(out.products[1].detailLink).toEqual({ state: 'UNKNOWN', url: null });
        // MULTIPLE → presentation-level detailLink stays UNKNOWN (no single target).
        expect(out.detailLink).toEqual({ state: 'UNKNOWN', url: null });
    });

    test('no published storefront → nothing attached, presentation untouched', async () => {
        storefrontService.getPublicStorefrontContext.mockResolvedValue(null);
        const pres = presentation([product('p-1')]);
        const out = await attachStorefrontDetailLinks(pres);
        expect(out.products[0].detailLink).toEqual({ state: 'UNKNOWN', url: null });
        expect(storefrontService.isProductPubliclyIncluded).not.toHaveBeenCalled();
    });

    test('single included product sets the presentation-level link', async () => {
        storefrontService.getPublicStorefrontContext.mockResolvedValue(CTX);
        storefrontService.isProductPubliclyIncluded.mockResolvedValue(true);
        const out = await attachStorefrontDetailLinks(presentation([product('p-1')]));
        expect(out.detailLink).toEqual({ state: 'STOREFRONT_VERIFIED', url: 'https://app.easymod.test/store/easystyle?p=p-1' });
    });

    test('a thrown authority resets every product to UNKNOWN (links are an enhancement, never a broken reply)', async () => {
        storefrontService.getPublicStorefrontContext.mockImplementation(() => { throw new Error('db down'); });
        const pres = presentation([product('p-1'), product('p-2')]);
        const out = await attachStorefrontDetailLinks(pres);
        expect(out.products.every(p => p.detailLink.state === 'UNKNOWN')).toBe(true);
        expect(out.detailLink).toEqual({ state: 'UNKNOWN', url: null });
    });

    test('empty products array is returned unchanged', async () => {
        const pres = { shopId: SHOP, products: [], detailLink: { state: 'UNKNOWN', url: null } };
        expect(await attachStorefrontDetailLinks(pres)).toBe(pres);
    });
});

describe('buildStorefrontDetailUrlMap (the picker lane)', () => {
    test('maps exactly the publicly-included product ids', async () => {
        storefrontService.getPublicStorefrontContext.mockResolvedValue(CTX);
        storefrontService.isProductPubliclyIncluded.mockImplementation((ctx, id) => id === 'p-2');
        const map = await buildStorefrontDetailUrlMap(SHOP, ['p-1', 'p-2', 'p-3']);
        expect(Object.keys(map)).toEqual(['p-2']);
        expect(map['p-2']).toBe('https://app.easymod.test/store/easystyle?p=p-2');
    });

    test('no context → empty map', async () => {
        storefrontService.getPublicStorefrontContext.mockResolvedValue(null);
        expect(await buildStorefrontDetailUrlMap(SHOP, ['p-1'])).toEqual({});
    });

    test('throw → empty map (fail closed)', async () => {
        storefrontService.getPublicStorefrontContext.mockRejectedValue(new Error('boom'));
        expect(await buildStorefrontDetailUrlMap(SHOP, ['p-1'])).toEqual({});
    });
});
