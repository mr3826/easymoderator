/**
 * meta-oauth.controller.js
 *
 * Canonical OAuth controller for /api/channels/meta/oauth/*.
 *
 * Phase 5: delegates initiate/callback/connect-asset to channel.oauth.service,
 * which writes exclusively to meta_channels (legacy dual-write removed).
 */

'use strict';

const oauthService = require('./meta-oauth.service');
const { createLogger } = require('../../utils/structured-logger');
const { serializeChannel } = require('./meta-channel.serializer');
const {
    isPortfolioDiscoveryAvailable,
    isHistoryPreviewGateEnabled,
    isPagePostReferenceAvailable,
} = require('./meta-portfolio-discovery.service');

const logger = createLogger('MetaOAuthController');

/**
 * GET /api/channels/meta/oauth/capabilities
 *
 * Returns only effective, server-derived feature flags. The portfolio Login
 * configuration value is intentionally never exposed; gate-on/config-invalid
 * is represented by the sanitized whitelist reason instead.
 */
exports.capabilities = async (req, res, next) => {
    try {
        const shopId = req.user?.shopId;
        const portfolio = await isPortfolioDiscoveryAvailable(shopId);
        const pagePostReferenceEnabled = await isPagePostReferenceAvailable(shopId);
        res.json({
            success: true,
            data: {
                portfolioDiscoveryEnabled: portfolio.available === true,
                portfolioReason: portfolio.reason || null,
                historyPreviewEnabled: isHistoryPreviewGateEnabled() === true,
                pagePostReferenceEnabled: pagePostReferenceEnabled === true,
            },
        });
    } catch (err) {
        next(err);
    }
};

/**
 * POST /api/channels/meta/oauth/initiate
 * body: { platform: 'facebook', connectionPath?: 'ordinary'|'portfolio' }
 * returns: { redirectUrl, state }
 *
 * M02 §5.1: connectionPath is validated (and defaulted to 'ordinary') by
 * meta-oauth.validator; the service resolves the configuration ID server-side
 * and fails closed with 409 FEATURE_DISABLED / PORTFOLIO_CONFIG_UNAVAILABLE,
 * which flow to the error middleware unchanged via next(err).
 */
exports.initiate = async (req, res, next) => {
    try {
        const { platform, connectionPath = 'ordinary' } = req.body;
        const { userId, shopId } = req.user;
        const result = req.requestId
            ? await oauthService.initiateOAuth(userId, shopId, platform, null, req.requestId, connectionPath)
            : await oauthService.initiateOAuth(userId, shopId, platform, null, null, connectionPath);
        logger.info('OAuth initiated', { shopId, platform });
        res.json({ success: true, data: result });
    } catch (err) {
        next(err);
    }
};

/**
 * POST /api/channels/meta/oauth/callback
 * body: { code, state }
 * returns: { pages, tempToken }    (front-end picks one to connect)
 */
exports.callback = async (req, res, next) => {
    try {
        const { code, state } = req.body;
        const { userId, shopId } = req.user;
        const result = req.requestId
            ? await oauthService.handleCallback(code, state, userId, shopId, req.requestId)
            : await oauthService.handleCallback(code, state, userId, shopId);
        logger.info('OAuth callback processed', { shopId, pageCount: result.pages?.length ?? 0 });
        res.json({ success: true, data: result });
    } catch (err) {
        next(err);
    }
};

/**
 * POST /api/channels/meta/oauth/connect-asset
 * body: { assetId, displayName, tempToken, platform }
 * returns: connected channel record + webhook subscription state
 */
exports.connectAsset = async (req, res, next) => {
    try {
        const { assetId, displayName, tempToken, platform } = req.body;
        const { userId, shopId } = req.user;
        const channel = await oauthService.connectPage(
            assetId,
            displayName,
            tempToken,
            userId,
            shopId,
            platform
        );
        logger.info('Asset connected', { shopId, assetId, platform, hasWarning: !!channel.webhookWarning });
        res.json({
            success: true,
            data: serializeChannel(channel, { webhookWarning: channel.webhookWarning }),
        });
    } catch (err) {
        next(err);
    }
};
