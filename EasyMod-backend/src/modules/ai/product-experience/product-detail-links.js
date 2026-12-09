'use strict';

// Card UX refinement (founder mission 2026-12-09 §3/§4): the ONLY producer of
// chat-visible product detail links. A link exists exactly when the shop's
// storefront is entitled, published, the shop is active, AND this specific
// product is in the storefront's curated selection — the same authorities the
// public routes enforce, never a parallel policy. Anything else stays
// detailLink UNKNOWN, which today's card shape already renders correctly.

const storeDetailUrl = (slug, productId) => {
    try {
        const { getOrigins } = require('../../../config/origins');
        const appOrigin = getOrigins().app;
        const parsed = new URL(appOrigin);
        // Local dev serves the SPA over http; production origins are https by
        // contract. A link the wire-level provider guard would strip anyway
        // must not survive presentation either — one rule, fail-closed.
        if (parsed.protocol !== 'https:') return null;
        if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(String(slug || ''))) return null;
        if (!productId) return null;
        const url = new URL(`/store/${encodeURIComponent(slug)}`, parsed);
        url.searchParams.set('p', String(productId));
        return url.toString();
    } catch (_) {
        return null;
    }
};

const attachStorefrontDetailLinks = async (presentation) => {
    if (!presentation || !Array.isArray(presentation.products) || !presentation.products.length) {
        return presentation;
    }
    let context = null;
    try {
        const storefrontService = require('../../storefront/storefront.service');
        context = await storefrontService.getPublicStorefrontContext(presentation.shopId);
        if (!context) return presentation;
        let attached = 0;
        for (const product of presentation.products) {
            if (!product || !product.id) continue;
            if (!(await storefrontService.isProductPubliclyIncluded(context, product.id))) continue;
            const url = storeDetailUrl(context.slug, product.id);
            if (!url) continue;
            product.detailLink = { state: 'STOREFRONT_VERIFIED', url };
            attached += 1;
        }
        if (presentation.products.length === 1 && attached === 1) {
            presentation.detailLink = presentation.products[0].detailLink;
        }
    } catch (_) {
        // Link enrichment must never break a grounded reply: every product
        // keeps the UNKNOWN detail state it was built with.
        for (const product of presentation.products || []) {
            if (product && product.detailLink && product.detailLink.state === 'STOREFRONT_VERIFIED') {
                product.detailLink = { state: 'UNKNOWN', url: null };
            }
        }
        presentation.detailLink = { state: 'UNKNOWN', url: null };
    }
    return presentation;
};

// Row-based lanes (the order-machine SELECTING_PRODUCT picker rebuilds cards
// from catalog rows, not evidence DTOs) get the identical authority check:
// a map of productId -> url for exactly the products this shop's published
// storefront publicly includes. Any gate failure yields an empty map — no
// link, never a guessed one.
const buildStorefrontDetailUrlMap = async (shopId, productIds) => {
    const map = {};
    try {
        if (!shopId || !Array.isArray(productIds) || !productIds.length) return map;
        const storefrontService = require('../../storefront/storefront.service');
        const context = await storefrontService.getPublicStorefrontContext(shopId);
        if (!context) return map;
        for (const productId of productIds) {
            if (!productId) continue;
            if (!(await storefrontService.isProductPubliclyIncluded(context, productId))) continue;
            const url = storeDetailUrl(context.slug, productId);
            if (url) map[String(productId)] = url;
        }
        return map;
    } catch (_) {
        return {};
    }
};

module.exports = { attachStorefrontDetailLinks, buildStorefrontDetailUrlMap, storeDetailUrl };
