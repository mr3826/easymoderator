/**
 * meta-oauth.validator.js
 *
 * Joi schemas for the canonical /api/channels/meta/oauth/* surface.
 *
 * The legacy validators in modules/channel/channel.validator.js still cover the
 * old /api/channels/oauth/* surface (kept alive during the dual-write window).
 * These schemas mirror them in shape but use platform-first naming (asset, not
 * page) so they extend cleanly when more providers are added.
 */

'use strict';

const Joi = require('joi');

const PLATFORM = Joi.string().valid('facebook').required();

exports.initiate = {
    body: Joi.object({
        platform: PLATFORM.messages({
            'any.only': 'Only Facebook Pages can be connected here.',
            'any.required': 'Choose which service to connect.',
        }),
        // M02 §5.1 (docs/meta-portfolio-onboarding-20261221/01-design.md):
        // the ONLY consent selector the browser controls. The server resolves
        // the Login configuration ID from this enum; old clients (no field)
        // stay ordinary with a byte-identical authorization URL. The closed
        // Joi object rejects any browser-supplied configId/scope/tenant/
        // token/provider-URL/Graph-version field outright.
        connectionPath: Joi.string().valid('ordinary', 'portfolio').default('ordinary').messages({
            'any.only': 'Choose a supported connection option.',
        }),
    }),
};

// State token format is `{platform}:{shopId}:{userId}:{32-hex-nonce}` —
// ~115 chars for facebook. The previous length(64) cap was a leftover from a
// pre-Phase-5 nonce-only design and would 400 every real callback. Range guard
// preserved against junk values.
exports.callback = {
    body: Joi.object({
        code: Joi.string().trim().min(10).required().messages({
            'any.required': 'The sign-in was incomplete. Please connect again.',
        }),
        state: Joi.string().trim().min(40).max(128).required().messages({
            'string.min': 'The sign-in attempt is not valid. Please connect again.',
            'string.max': 'The sign-in attempt is not valid. Please connect again.',
            'any.required': 'The sign-in attempt is incomplete. Please connect again.',
        }),
    }),
};

exports.connectAsset = {
    body: Joi.object({
        // FB page id.
        assetId: Joi.string().trim().max(64).required().messages({
            'any.required': 'Select the Page you want to connect.',
        }),
        displayName: Joi.string().trim().max(255).required().messages({
            'any.required': 'The Page name is missing. Refresh and try again.',
        }),
        // tempToken is an opaque callback token returned by /oauth/callback.
        // The raw Meta user token remains server-side in the callback cache.
        // Range guard preserved so old in-flight raw tokens can fail cleanly
        // through service validation instead of Joi shape validation.
        tempToken: Joi.string().trim().min(40).max(512).required().messages({
            'string.min': 'This connection attempt has expired. Please connect again.',
            'string.max': 'This connection attempt looks malformed. Please reconnect.',
            'any.required': 'This connection attempt has expired. Please connect again.',
        }),
        platform: PLATFORM.messages({
            'any.only': 'Only Facebook Pages can be connected here.',
            'any.required': 'Choose which service to connect.',
        }),
    }),
};

exports.channelIdParam = {
    params: Joi.object({
        channelId: Joi.string().uuid().required().messages({
            'string.uuid': 'This Page reference is not valid. Refresh and try again.',
            'any.required': 'The page reference is missing. Refresh and try again.',
        }),
    }),
};

// Phase 4: cosmetic purpose label (e.g. "Sales", "Live selling"). Empty string
// clears the label; null also clears it. Max 64 chars matches DB column.
exports.updatePurposeLabel = {
    params: Joi.object({
        channelId: Joi.string().uuid().required().messages({
            'string.uuid': 'This Page reference is not valid. Refresh and try again.',
            'any.required': 'The page reference is missing. Refresh and try again.',
        }),
    }),
    body: Joi.object({
        purposeLabel: Joi.string().trim().allow('', null).max(64).messages({
            'string.max': 'purposeLabel must be at most 64 characters',
        }),
    }),
};
