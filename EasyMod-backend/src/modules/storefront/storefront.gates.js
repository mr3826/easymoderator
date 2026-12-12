'use strict';

const { AppError } = require('../../utils/AppError');

const STOREFRONT_STANDING_STATUSES = new Set(['active', 'past_due', 'trialing']);

const isStorefrontSubscriptionStanding = (subscription) => {
    if (!subscription) return false;
    const status = String(subscription.status || '').toLowerCase();
    if (!STOREFRONT_STANDING_STATUSES.has(status)) return false;
    try {
        const { isAiActive } = require('../subscription/subscription.access');
        return isAiActive(subscription);
    } catch (_) {
        return false;
    }
};

const getDefaultShopState = async (shopId) => {
    const { Shop, Subscription } = require('../entities');
    if (typeof Shop?.findByPk !== 'function' || typeof Subscription?.findOne !== 'function') {
        throw new Error('Storefront commercial state models are unavailable');
    }
    const [shop, subscription] = await Promise.all([
        Shop.findByPk(shopId, { attributes: ['id', 'is_active'] }),
        Subscription.findOne({ where: { shop_id: shopId }, attributes: ['id', 'status'] }),
    ]);
    return { shop, subscription };
};

function createStorefrontGate(overrides = {}) {
    return async function assertStorefrontEnabled(shopId) {
        let getPilotFeatures = overrides.getPilotFeaturesStrict || overrides.getPilotFeatures;
        let assertAddonEnabled = overrides.assertAddonEnabled;
        const getShopState = overrides.getShopState || getDefaultShopState;
        try {
            if (!getPilotFeatures) {
                const pilotFeatures = require('../pilot-features/pilot-features.service');
                getPilotFeatures = pilotFeatures.getPilotFeaturesStrict;
            }
            if (!assertAddonEnabled) {
                ({ assertAddonEnabled } = require('../shop-addons/shop-addons.service'));
            }
        } catch (_) {
            throw new AppError('Storefront availability cannot be verified', 503, 'STOREFRONT_GATE_UNAVAILABLE');
        }

        if (!shopId || typeof getPilotFeatures !== 'function' || typeof assertAddonEnabled !== 'function') {
            throw new AppError('Storefront availability cannot be verified', 503, 'STOREFRONT_GATE_UNAVAILABLE');
        }

        let features;
        try {
            features = await getPilotFeatures(shopId);
        } catch (_) {
            // The strict pilot read has its own internal 503 code
            // (PILOT_FEATURES_UNAVAILABLE). Public storefront callers receive
            // the single gate-unavailable contract, never an upstream code.
            throw new AppError('Storefront availability cannot be verified', 503, 'STOREFRONT_GATE_UNAVAILABLE');
        }
        if (features?.storefront !== true) {
            throw new AppError('Storefront is not enabled for this shop', 404, 'STOREFRONT_UNAVAILABLE');
        }

        let shopState;
        try {
            shopState = await getShopState(shopId);
        } catch (_) {
            throw new AppError('Storefront availability cannot be verified', 503, 'STOREFRONT_GATE_UNAVAILABLE');
        }
        if (!shopState?.shop || shopState.shop.is_active === false
            || !isStorefrontSubscriptionStanding(shopState.subscription)) {
            throw new AppError('Storefront is not enabled for this shop', 404, 'STOREFRONT_UNAVAILABLE');
        }

        try {
            const addonResult = await assertAddonEnabled(shopId, 'STOREFRONT');
            if (addonResult === false || addonResult?.enabled === false) {
                throw new AppError('Storefront is not enabled for this shop', 404, 'STOREFRONT_UNAVAILABLE');
            }
        } catch (error) {
            // The add-on service has its own internal codes. Public storefront
            // callers receive one availability contract regardless of which
            // entitlement layer responded: denials map to 404, verification
            // failures to 503. ADDON_DISABLED is not emitted by
            // shop-addons.service today, but the same "entitlement off" code
            // is the established convention on sibling add-on surfaces
            // (ads-studio.routes.js) and gate overrides, so the clause is
            // retained defensively to keep any such denial inside the 404
            // public contract — pinned by the gate regression tests.
            if (error?.code === 'ADDON_NOT_AVAILABLE' || error?.code === 'ADDON_DISABLED') {
                throw new AppError('Storefront is not enabled for this shop', 404, 'STOREFRONT_UNAVAILABLE');
            }
            if (error?.code === 'ADDON_GATE_UNAVAILABLE') {
                throw new AppError('Storefront availability cannot be verified', 503, 'STOREFRONT_GATE_UNAVAILABLE');
            }
            throw error;
        }
    };
}

module.exports = { createStorefrontGate, isStorefrontSubscriptionStanding };
