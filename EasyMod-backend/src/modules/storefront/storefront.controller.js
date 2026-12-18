'use strict';

const { AppError } = require('../../utils/AppError');
const storefrontService = require('./storefront.service');

const wrap = (handler) => async (req, res, next) => {
    try {
        await handler(req, res);
    } catch (error) {
        next(error);
    }
};

const merchantShopId = (req) => {
    const shopId = req.user?.shopId;
    if (!shopId) throw new AppError('Shop ID is required', 400, 'SHOP_REQUIRED');
    return shopId;
};

module.exports = {
    getMerchant: wrap(async (req, res) => {
        const data = await storefrontService.getMerchantStorefront(merchantShopId(req));
        res.json({ success: true, data });
    }),
    createMerchant: wrap(async (req, res) => {
        const data = await storefrontService.createMerchantStorefront(merchantShopId(req), req.body);
        res.status(201).json({ success: true, data });
    }),
    updateMerchant: wrap(async (req, res) => {
        const data = await storefrontService.updateMerchantStorefront(merchantShopId(req), req.body);
        res.json({ success: true, data });
    }),
    updateSettings: wrap(async (req, res) => {
        const data = await storefrontService.updateStorefrontSettings(merchantShopId(req), req.body);
        res.json({ success: true, data });
    }),
    updateProducts: wrap(async (req, res) => {
        const data = await storefrontService.replaceSelectedProducts(merchantShopId(req), req.body.selected_products);
        res.json({ success: true, data });
    }),
    publish: wrap(async (req, res) => {
        const data = await storefrontService.setPublished(merchantShopId(req), true);
        res.json({ success: true, data });
    }),
    unpublish: wrap(async (req, res) => {
        const data = await storefrontService.setPublished(merchantShopId(req), false);
        res.json({ success: true, data });
    }),
    createHandoffRef: wrap(async (req, res) => {
        const data = await storefrontService.createMerchantHandoffRef(merchantShopId(req), req.body);
        res.status(201).json({ success: true, data });
    }),
    getStats: wrap(async (req, res) => {
        const data = await storefrontService.getMerchantStats(merchantShopId(req), Number(req.query?.days) || 7);
        res.json({ success: true, data });
    }),
    getQuote: wrap(async (req, res) => {
        const storefront = req.storefront;
        await req.assertStorefrontEnabled(storefront.shop_id);
        res.json({ success: true, data: await storefrontService.quote(storefront, req.body) });
    }),
    getMessagingHandoff: wrap(async (req, res) => {
        const storefront = req.storefront;
        await req.assertStorefrontEnabled(storefront.shop_id);
        const ctxCode = typeof req.query?.ctx === 'string' ? req.query.ctx.trim() : null;
        res.json({ success: true, data: await storefrontService.getMessagingHandoff(storefront, ctxCode) });
    }),
    getHandoffContext: wrap(async (req, res) => {
        const storefront = req.storefront;
        await req.assertStorefrontEnabled(storefront.shop_id);
        res.json({ success: true, data: await storefrontService.resolveHandoffContext(storefront, req.params.code) });
    }),
    getReceipt: wrap(async (req, res) => {
        res.json({ success: true, data: await storefrontService.getReceipt(req.params.token) });
    }),
    recordEvents: wrap(async (req, res) => {
        const storefront = req.storefront;
        await req.assertStorefrontEnabled(storefront.shop_id);
        // Per-event failures are settled inside the service; the buyer journey
        // is never failed by telemetry (recordPublicEvents only rejects on a
        // gate/validation error above it).
        await storefrontService.recordPublicEvents(storefront, req.body, req);
        res.status(202).json({ success: true, data: { recorded: true } });
    }),
    getPublic: wrap(async (req, res) => {
        const storefront = req.storefront;
        await req.assertStorefrontEnabled(storefront.shop_id);
        res.json({ success: true, data: storefrontService.publicStorefrontDetails(storefront) });
    }),
    listPublicProducts: wrap(async (req, res) => {
        const storefront = req.storefront;
        await req.assertStorefrontEnabled(storefront.shop_id);
        res.json({ success: true, data: await storefrontService.listPublicProducts(storefront) });
    }),
    checkout: wrap(async (req, res) => {
        const data = await storefrontService.checkout(
            req.storefront,
            req.body,
            req.get('Idempotency-Key'),
            req.assertStorefrontEnabled,
        );
        res.status(201).json({ success: true, data });
    }),
    getCheckoutStatus: wrap(async (req, res) => {
        const data = await storefrontService.getCheckoutStatus(req.params.slug, req.params.key);
        res.json({ success: true, data });
    }),
};
