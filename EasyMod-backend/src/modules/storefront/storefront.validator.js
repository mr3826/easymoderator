'use strict';

const Joi = require('joi');
const { extractMobile } = require('../../utils/validators/phone.validator');

const UUID = Joi.string().uuid();
const slug = Joi.string().trim().lowercase().min(2).max(80)
    .pattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);

const storeFields = {
    title: Joi.string().trim().min(1).max(160),
    description: Joi.string().trim().max(3000).allow('', null),
    logo_url: Joi.string().uri({ scheme: ['http', 'https'] }).max(2048).allow('', null),
    slug,
};

const checkoutItem = Joi.object({
    product_id: UUID.required(),
    variant_id: UUID.optional(),
    quantity: Joi.number().integer().min(1).max(99).required(),
    // These client fields are deliberately discarded; the order authority reads live catalog prices.
    price: Joi.any().strip(),
    total: Joi.any().strip(),
}).unknown(false);

module.exports = {
    create: {
        body: Joi.object({
            ...storeFields,
            title: storeFields.title.required(),
        }).unknown(false),
    },
    update: {
        body: Joi.object(storeFields).min(1).unknown(false),
    },
    settings: {
        body: Joi.object({
            // null = price checkout from the shop's delivery settings (zones).
            delivery_fee: Joi.number().min(0).max(50000).allow(null),
            delivery_note: Joi.string().trim().max(250).allow('', null),
        }).min(1).unknown(false),
    },
    products: {
        body: Joi.object({
            selected_products: Joi.array().max(100).items(Joi.object({
                product_id: UUID.required(),
                variant_ids: Joi.array().max(100).unique().items(UUID).optional(),
            }).unknown(false)).unique('product_id').required(),
        }).unknown(false),
    },
    slug: {
        params: Joi.object({ slug: Joi.string().trim().lowercase().min(2).max(80).pattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).required() }),
    },
    checkout: {
        params: Joi.object({ slug: Joi.string().trim().lowercase().min(2).max(80).pattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).required() }),
        body: Joi.object({
            customer_name: Joi.string().trim().min(1).max(100).required(),
            // M12 D5 (SF-10): accept BD mobile formats (+88/88/01…, Bangla
            // digits, common separators) and normalize to canonical
            // 01XXXXXXXXX at the boundary — the shared validator is the one
            // authority; the service re-normalizes for direct callers.
            customer_phone: Joi.string().trim().max(24).required()
                .custom((value, helpers) => {
                    const normalized = extractMobile(value);
                    if (!normalized) return helpers.error('any.invalid');
                    return normalized;
                }, 'BD mobile normalization'),
            delivery_address: Joi.object({
                division: Joi.string().trim().max(100).allow('').optional(),
                district: Joi.string().trim().min(1).max(100).required(),
                upazila: Joi.string().trim().min(1).max(100).optional(),
                // The thana/area is what a courier's destination directory is
                // keyed by; without it a checkout order can be created but not
                // booked without a merchant correction.
                area: Joi.string().trim().min(1).max(100).optional(),
                street_address: Joi.string().trim().min(5).max(500).required(),
                zone: Joi.string().trim().max(50).allow('').optional(),
            }).or('area', 'upazila').unknown(false).required(),
            consent: Joi.boolean().valid(true).required(),
            items: Joi.array().min(1).max(50).items(checkoutItem).required(),
            // First-party live-sale attribution; opaque handoff context code;
            // the last server-quoted total the buyer explicitly confirmed.
            // None of these are commercial authority — the server recomputes.
            campaign_ref: Joi.string().trim().pattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).optional(),
            ctx: Joi.string().pattern(/^[A-Za-z0-9_-]{16,64}$/).optional(),
            // M12 D2 (SF-06): REQUIRED for new checkouts, enforced in the
            // service AFTER committed-order replay resolution so in-flight
            // retries from pre-upgrade bundles never 400 on the replay path.
            // Joi keeps it optional for exactly that exemption.
            expected_total: Joi.number().min(0).max(1000000).optional(),
            shop_id: Joi.any().forbidden(),
            customer_id: Joi.any().forbidden(),
        }).unknown(false),
    },
    quote: {
        params: Joi.object({ slug: Joi.string().trim().lowercase().min(2).max(80).pattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).required() }),
        body: Joi.object({
            items: Joi.array().min(1).max(50).items(Joi.object({
                product_id: UUID.required(),
                variant_id: UUID.optional(),
                quantity: Joi.number().integer().min(1).max(99).required(),
                price: Joi.any().strip(),
                total: Joi.any().strip(),
            }).unknown(false)).required(),
            delivery_address: Joi.object({
                division: Joi.string().trim().max(100).allow('').optional(),
                district: Joi.string().trim().max(100).allow('').optional(),
                upazila: Joi.string().trim().max(100).allow('').optional(),
                area: Joi.string().trim().max(100).allow('').optional(),
                street_address: Joi.string().trim().max(500).allow('').optional(),
                zone: Joi.string().trim().max(50).allow('').optional(),
            }).unknown(false).optional(),
        }).unknown(false),
    },
    events: {
        params: Joi.object({ slug: Joi.string().trim().lowercase().min(2).max(80).pattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).required() }),
        body: Joi.object({
            session_id: Joi.string().trim().max(80).required(),
            campaign_ref: Joi.string().trim().pattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).optional(),
            events: Joi.array().min(1).max(10).items(Joi.object({
                name: Joi.string().valid('storefront_view', 'storefront_product_view', 'storefront_add_to_cart', 'storefront_checkout_started', 'storefront_handoff_copied').required(),
                product_id: UUID.optional(),
                variant_id: UUID.optional(),
                position: Joi.number().integer().min(0).max(999).optional(),
            }).unknown(false)).required(),
            shop_id: Joi.any().forbidden(),
        }).unknown(false),
    },
    receipt: {
        params: Joi.object({ token: Joi.string().pattern(/^[A-Za-z0-9_-]{32,64}$/).required() }),
    },
    // M12 D3b: reload/lost-response recovery. The idempotency key is the
    // unguessable capability; same shape the checkout header requires.
    checkoutStatus: {
        params: Joi.object({
            slug: Joi.string().trim().lowercase().min(2).max(80).pattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).required(),
            key: Joi.string().pattern(/^[A-Za-z0-9._:-]{16,128}$/).required(),
        }),
    },
    handoffContext: {
        params: Joi.object({
            slug: Joi.string().trim().lowercase().min(2).max(80).pattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).required(),
            code: Joi.string().pattern(/^[A-Za-z0-9_-]{16,64}$/).required(),
        }),
    },
    handoffRefCreate: {
        body: Joi.object({
            conversation_id: UUID.required(),
        }).unknown(false),
    },
};
