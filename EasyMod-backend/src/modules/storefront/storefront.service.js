'use strict';

const crypto = require('crypto');
const { Op } = require('sequelize');
const config = require('../../config/config');
const { AppError } = require('../../utils/AppError');
const { sequelize } = require('../../utils/database/database-setup');
const {
    Storefront,
    StorefrontProduct,
    StorefrontReceipt,
    StorefrontHandoffRef,
} = require('./storefront.entity');
const {
    Shop,
    Subscription,
    ShopAddon,
    ShopPilotFeatures,
    Product,
    ProductVariant,
    Conversation,
    MetaChannel,
    Customer,
    Order,
} = require('../entities');
const orderService = require('../order/order.service');
const { findOrderByIdempotencyKey } = require('../order/order-idempotency.service');
const deliveryZones = require('../delivery/delivery-zones.service');
const funnelEvents = require('../analytics/funnel-events.service');
const { extractMobile } = require('../../utils/validators/phone.validator');
const receiptCipher = require('./storefront-receipt-cipher');
const { isStorefrontSubscriptionStanding } = require('./storefront.gates');

const BUYER_CONSENT_POLICY_VERSION = 'storefront-order-processing-v2';
const HANDOFF_REF_TTL_MS = 48 * 60 * 60 * 1000;
const HANDOFF_REF_MAX_USES = 10;
const PUBLIC_PRODUCT_ATTRIBUTES = ['id', 'name', 'name_bn', 'description', 'description_bn', 'price', 'image_url', 'images', 'quantity'];
const PUBLIC_VARIANT_ATTRIBUTES = ['id', 'product_id', 'option_name', 'option_value', 'price', 'quantity', 'is_active'];

// Server-bound public journey events (Stage J). Metadata never carries PII:
// ids, positions, and a random session id only; the funnel scrubber is the
// backstop, but the producer controls the field set anyway.
const PUBLIC_STOREFRONT_EVENTS = Object.freeze([
    'storefront_view',
    'storefront_product_view',
    'storefront_add_to_cart',
    'storefront_checkout_started',
    'storefront_handoff_copied',
]);

const plain = (record) => record?.toJSON ? record.toJSON() : record;
const listValue = (value) => {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') {
        try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch (_) { return []; }
    }
    return [];
};
const safePrice = (value) => {
    const price = Number(value);
    return Number.isFinite(price) && price > 0 ? price : null;
};
const slugPart = (value) => String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'shop';

const stableStringify = (value) => {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
};

const getPublicStorefrontRecord = async (storeSlug) => {
    if (typeof storeSlug !== 'string' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(storeSlug)) return null;
    const storefront = await Storefront.findOne({ where: { slug: storeSlug, is_published: true } });
    if (!storefront) return null;
    const shop = await Shop.findByPk(storefront.shop_id, { attributes: ['id', 'is_active'] });
    if (!shop || shop.is_active === false) return null;
    return storefront;
};

// Card UX refinement (founder mission 2026-12-09 §4): the SAME authority the
// public routes enforce — pilot feature strict, STOREFRONT addon, publication,
// active shop — but NON-THROWING: chat links are an enhancement, and a gate
// that cannot answer must yield no link rather than 503 a conversation.
const getPublicStorefrontContext = async (shopId) => {
    try {
        if (!shopId) return null;
        // Reuse the ONE storefront entitlement+addon gate the public routes
        // use (storefront.gates) so chat links can never be authorized by a
        // looser parallel policy; the gate THROWS when unavailable/denied, so
        // every outcome here (throw included) collapses to "no context".
        const { createStorefrontGate } = require('./storefront.gates');
        await createStorefrontGate()(shopId);
        const storefront = await Storefront.findOne({ where: { shop_id: shopId, is_published: true } });
        if (!storefront) return null;
        const shop = await Shop.findByPk(shopId, { attributes: ['id', 'is_active'] });
        if (!shop || shop.is_active === false) return null;
        return { id: storefront.id, slug: storefront.slug, shopId: String(storefront.shop_id) };
    } catch (_) {
        return null;
    }
};

// Product-level inclusion is real data, not assumed: only rows in
// storefront_products may be deep-linked publicly — and, mirroring
// listPublicProducts exactly, only ACTIVE products of this shop. A deactivated
// row is public-visible nowhere, so it must never get a chat link either.
const isProductPubliclyIncluded = async (context, productId) => {
    try {
        if (!context?.id || !productId) return false;
        const selection = await StorefrontProduct.findOne({
            where: { storefront_id: context.id, product_id: productId },
        });
        if (!selection) return false;
        const product = await Product.findOne({
            where: { id: productId, shop_id: context.shopId, is_active: true },
            attributes: ['id'],
        });
        return Boolean(product);
    } catch (_) {
        return false;
    }
};

const serializeMerchantStorefront = async (storefront, transaction = null) => {
    const data = plain(storefront);
    const selected = await StorefrontProduct.findAll({
        where: { storefront_id: data.id },
        order: [['position', 'ASC'], ['created_at', 'ASC']],
        ...(transaction ? { transaction } : {}),
    });
    return {
        id: data.id,
        shop_id: data.shop_id,
        slug: data.slug,
        title: data.title,
        description: data.description,
        logo_url: data.logo_url,
        settings: data.settings || { delivery_fee: 0 },
        is_published: data.is_published === true,
        published_at: data.published_at,
        selected_products: selected.map((item) => ({
            product_id: item.product_id,
            variant_ids: listValue(item.variant_ids),
            position: item.position,
        })),
    };
};

const getMerchantStorefront = async (shopId) => {
    const storefront = await Storefront.findOne({ where: { shop_id: shopId } });
    return storefront ? serializeMerchantStorefront(storefront) : null;
};

const createMerchantStorefront = async (shopId, payload) => {
    const exists = await Storefront.findOne({ where: { shop_id: shopId } });
    if (exists) throw new AppError('This shop already has a storefront', 409, 'STOREFRONT_EXISTS');
    const slug = payload.slug || `${slugPart(payload.title)}-${crypto.randomBytes(12).toString('hex')}`;
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(slug)) {
        throw new AppError('Storefront slug must contain lowercase letters, numbers, and hyphens', 400, 'INVALID_STOREFRONT_SLUG');
    }
    try {
        const storefront = await Storefront.create({
            shop_id: shopId,
            slug,
            title: payload.title,
            description: payload.description || null,
            logo_url: payload.logo_url || null,
            // Empty by design: with no explicit flat fee the shop's own
            // delivery settings (area_pricing zones) price checkout — the
            // shared authority (Commerce OS Stage B). A numeric
            // settings.delivery_fee is an explicit per-store override.
            settings: {},
        });
        return serializeMerchantStorefront(storefront);
    } catch (error) {
        if (error.name === 'SequelizeUniqueConstraintError') {
            if (error.fields?.shop_id) {
                throw new AppError('This shop already has a storefront', 409, 'STOREFRONT_EXISTS');
            }
            throw new AppError('The storefront slug is already in use', 409, 'STOREFRONT_SLUG_TAKEN');
        }
        throw error;
    }
};

const updateMerchantStorefront = async (shopId, payload) => {
    const storefront = await Storefront.findOne({ where: { shop_id: shopId } });
    if (!storefront) throw new AppError('Storefront not found', 404, 'STOREFRONT_NOT_FOUND');
    const updates = {};
    for (const field of ['title', 'description', 'logo_url', 'slug']) {
        if (payload[field] !== undefined) updates[field] = payload[field] || null;
    }
    if (updates.title === null) throw new AppError('Storefront title is required', 400, 'INVALID_STOREFRONT_TITLE');
    try {
        await storefront.update(updates);
    } catch (error) {
        if (error.name === 'SequelizeUniqueConstraintError') {
            throw new AppError('The storefront slug is already in use', 409, 'STOREFRONT_SLUG_TAKEN');
        }
        throw error;
    }
    return serializeMerchantStorefront(storefront);
};

const updateStorefrontSettings = async (shopId, updates) => {
    const storefront = await Storefront.findOne({ where: { shop_id: shopId } });
    if (!storefront) throw new AppError('Storefront not found', 404, 'STOREFRONT_NOT_FOUND');
    const current = plain(storefront).settings || {};
    await storefront.update({ settings: { ...current, ...updates } });
    return { settings: plain(storefront).settings };
};

const validateSelectedProducts = async (shopId, selectedProducts, transaction) => {
    if (selectedProducts.length === 0) return [];
    const productIds = selectedProducts.map((item) => item.product_id).sort();
    const products = await Product.findAll({
        where: { id: { [Op.in]: productIds }, shop_id: shopId, is_active: true },
        order: [['id', 'ASC']],
        transaction,
        ...(transaction?.LOCK?.UPDATE ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    if (products.length !== new Set(productIds).size) {
        throw new AppError('Every selected product must be active and belong to this shop', 400, 'INVALID_STOREFRONT_PRODUCT');
    }
    const variants = await ProductVariant.findAll({
        where: { product_id: { [Op.in]: productIds }, is_active: true },
        order: [['product_id', 'ASC'], ['id', 'ASC']],
        transaction,
        ...(transaction?.LOCK?.UPDATE ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    const activeByProduct = new Map();
    for (const variant of variants) {
        if (!activeByProduct.has(variant.product_id)) activeByProduct.set(variant.product_id, new Set());
        activeByProduct.get(variant.product_id).add(variant.id);
    }
    return selectedProducts.map((selection, position) => {
        const activeIds = activeByProduct.get(selection.product_id) || new Set();
        const requestedIds = selection.variant_ids === undefined
            ? [...activeIds]
            : selection.variant_ids;
        if (activeIds.size > 0 && requestedIds.length === 0) {
            throw new AppError('Select at least one active variant for each variant product', 400, 'INVALID_STOREFRONT_VARIANTS');
        }
        if (activeIds.size === 0 && requestedIds.length > 0) {
            throw new AppError('A selected variant does not belong to an active variant product', 400, 'INVALID_STOREFRONT_VARIANTS');
        }
        if (requestedIds.some((variantId) => !activeIds.has(variantId))) {
            throw new AppError('Every selected variant must be active and belong to its selected product', 400, 'INVALID_STOREFRONT_VARIANTS');
        }
        return {
            product_id: selection.product_id,
            variant_ids: requestedIds,
            position,
        };
    });
};

const replaceSelectedProducts = async (shopId, selections) => sequelize.transaction(async (transaction) => {
    const query = { where: { shop_id: shopId }, transaction };
    if (transaction?.LOCK?.UPDATE) query.lock = transaction.LOCK.UPDATE;
    const storefront = await Storefront.findOne(query);
    if (!storefront) throw new AppError('Storefront not found', 404, 'STOREFRONT_NOT_FOUND');
    const rows = await validateSelectedProducts(shopId, selections, transaction);
    await StorefrontProduct.destroy({ where: { storefront_id: storefront.id }, transaction });
    if (rows.length) {
        await StorefrontProduct.bulkCreate(rows.map((row) => ({ storefront_id: storefront.id, ...row })), { transaction });
    }
    return serializeMerchantStorefront(storefront, transaction);
});

const setPublished = async (shopId, isPublished) => sequelize.transaction(async (transaction) => {
    const query = { where: { shop_id: shopId }, transaction };
    if (transaction?.LOCK?.UPDATE) query.lock = transaction.LOCK.UPDATE;
    const storefront = await Storefront.findOne(query);
    if (!storefront) throw new AppError('Storefront not found', 404, 'STOREFRONT_NOT_FOUND');
    if (isPublished) {
        const selections = await StorefrontProduct.findAll({
            where: { storefront_id: storefront.id },
            order: [['position', 'ASC']],
            transaction,
            ...(transaction?.LOCK?.UPDATE ? { lock: transaction.LOCK.UPDATE } : {}),
        });
        if (selections.length === 0) {
            throw new AppError('Select at least one active product before publishing', 409, 'STOREFRONT_CATALOG_EMPTY');
        }
        const normalized = await validateSelectedProducts(shopId, selections.map((item) => ({
            product_id: item.product_id,
            variant_ids: listValue(item.variant_ids),
        })), transaction);
        if (normalized.length !== selections.length) {
            throw new AppError('Storefront catalog is not publishable', 409, 'STOREFRONT_CATALOG_INVALID');
        }
    }
    await storefront.update({
        is_published: isPublished,
        published_at: isPublished ? new Date() : null,
    }, { transaction });
    return serializeMerchantStorefront(storefront, transaction);
});

const flatFeeOrNull = (settings = {}) => (
    settings.delivery_fee === null || settings.delivery_fee === undefined
    || !Number.isFinite(Number(settings.delivery_fee))
        ? null
        : Number(settings.delivery_fee)
);

const publicStorefrontDetails = (storefront) => {
    const data = plain(storefront);
    const settings = data.settings || {};
    const flatFee = flatFeeOrNull(settings);
    return {
        slug: data.slug,
        title: data.title,
        description: data.description,
        logo_url: data.logo_url,
        settings: {
            delivery_fee: flatFee,
            delivery_fee_mode: flatFee === null ? 'merchant_zones' : 'flat',
            delivery_note: typeof settings.delivery_note === 'string' ? settings.delivery_note : null,
        },
    };
};

// Customer-facing media: http(s) image strings only, capped, from either the
// single image_url or the legacy JSON blob — never merchant-private metadata.
const publicImages = (product) => {
    const source = [product.image_url, ...listValue(product.images)]
        .filter((value) => typeof value === 'string' && value.trim())
        .map((value) => value.trim())
        .filter((value) => /^https?:\/\//i.test(value) && value.length <= 2048);
    return [...new Set(source)].slice(0, 6);
};

// Stage E honesty: availability is a per-row FACT only when the shop tracks
// stock for the product (variant row quantity is the inventory atom); otherwise
// it is UNKNOWN (null) and the UI must not claim stock. Never a Cartesian
// product, never the parent rollup pretending to be variant truth.
const variantAvailability = (product, variant) => {
    if (product.track_quantity !== true) return null;
    const quantity = Number(variant.quantity);
    if (!Number.isFinite(quantity)) return null;
    return quantity > 0;
};

const productAvailability = (publicVariants) => {
    if (publicVariants.some((variant) => variant.available === true)) return true;
    if (publicVariants.length > 0 && publicVariants.every((variant) => variant.available === false)) return false;
    return null;
};

const publicQuantity = (product, quantity) => {
    if (product.track_quantity !== true) return null;
    const parsed = Number(quantity);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

const listPublicProducts = async (storefront) => {
    const selections = await StorefrontProduct.findAll({
        where: { storefront_id: storefront.id },
        order: [['position', 'ASC'], ['created_at', 'ASC']],
    });
    if (!selections.length) return [];
    const productIds = selections.map((item) => item.product_id);
    const [products, variants] = await Promise.all([
        Product.findAll({
            where: { id: { [Op.in]: productIds }, shop_id: storefront.shop_id, is_active: true },
            attributes: [...PUBLIC_PRODUCT_ATTRIBUTES, 'track_quantity'],
        }),
        ProductVariant.findAll({
            where: { product_id: { [Op.in]: productIds }, is_active: true },
            attributes: PUBLIC_VARIANT_ATTRIBUTES,
            order: [['product_id', 'ASC'], ['created_at', 'ASC']],
        }),
    ]);
    const productById = new Map(products.map((record) => [record.id, plain(record)]));
    const variantsByProduct = new Map();
    for (const record of variants) {
        const item = plain(record);
        if (!variantsByProduct.has(item.product_id)) variantsByProduct.set(item.product_id, []);
        variantsByProduct.get(item.product_id).push(item);
    }

    const result = [];
    for (const selection of selections) {
        const product = productById.get(selection.product_id);
        if (!product) continue;
        const selectedVariantIds = new Set(listValue(selection.variant_ids));
        const activeVariants = variantsByProduct.get(product.id) || [];
        if (activeVariants.length > 0) {
            const publicVariants = activeVariants
                .filter((variant) => selectedVariantIds.has(variant.id))
                .map((variant) => {
                    const rawPrice = variant.price === null || variant.price === undefined
                        ? product.price
                        : variant.price;
                    return {
                        id: variant.id,
                        option_name: variant.option_name,
                        option_value: variant.option_value,
                        price: safePrice(rawPrice),
                        quantity: publicQuantity(product, variant.quantity),
                        available: variantAvailability(product, variant),
                    };
                })
                .filter((variant) => variant.price !== null);
            if (!publicVariants.length) continue;
            result.push({
                id: product.id,
                name: product.name,
                name_bn: product.name_bn || null,
                description: product.description || null,
                description_bn: product.description_bn || null,
                image_url: product.image_url || null,
                images: publicImages(product),
                available: productAvailability(publicVariants),
                variants: publicVariants,
            });
            continue;
        }
        if (selectedVariantIds.size > 0) continue;
        const price = safePrice(product.price);
        if (price === null) continue;
        result.push({
            id: product.id,
            name: product.name,
            name_bn: product.name_bn || null,
            description: product.description || null,
            description_bn: product.description_bn || null,
            image_url: product.image_url || null,
            images: publicImages(product),
            price,
            quantity: publicQuantity(product, product.quantity),
            available: product.track_quantity === true && Number.isFinite(Number(product.quantity))
                ? Number(product.quantity) > 0
                : null,
        });
    }
    return result;
};

const validateSelectionWithinOrder = (storefrontId, txContext = {}) => async ({ transaction, items }) => {
    const sharedLock = transaction?.LOCK?.SHARE || transaction?.LOCK?.UPDATE;
    const storefrontQuery = {
        where: { id: storefrontId, is_published: true },
        transaction,
    };
    if (sharedLock) storefrontQuery.lock = sharedLock;
    const currentStorefront = await Storefront.findOne(storefrontQuery);
    if (!currentStorefront) throw new AppError('Storefront is not available', 404, 'STOREFRONT_UNAVAILABLE');
    // M12 D4 (SF-04): suspension and shop settings are enforced at the COMMIT
    // boundary. Keep the same transaction lock for the shop row so a settings
    // or suspension update cannot commit around this checkout snapshot.
    const shopQuery = { where: { id: currentStorefront.shop_id }, transaction };
    if (sharedLock) shopQuery.lock = sharedLock;
    const shop = await Shop.findOne(shopQuery);
    if (!shop || shop.is_active === false) {
        throw new AppError('This shop is not accepting orders right now', 409, 'SHOP_SUSPENDED');
    }
    const subscriptionQuery = {
        where: { shop_id: currentStorefront.shop_id },
        attributes: ['id', 'status'],
        transaction,
    };
    // Storefront orders reserve usage later in this same transaction. Take an
    // update lock here so concurrent checkouts serialize without a SHARE ->
    // UPDATE lock-upgrade deadlock.
    if (transaction?.LOCK?.UPDATE) subscriptionQuery.lock = transaction.LOCK.UPDATE;
    else if (sharedLock) subscriptionQuery.lock = sharedLock;
    const subscription = await Subscription.findOne(subscriptionQuery);
    if (!isStorefrontSubscriptionStanding(subscription)) {
        throw new AppError('Storefront is not available', 404, 'STOREFRONT_UNAVAILABLE');
    }
    const pilotQuery = {
        where: { shop_id: currentStorefront.shop_id },
        attributes: ['shop_id', 'storefront'],
        transaction,
    };
    if (sharedLock) pilotQuery.lock = sharedLock;
    const pilotFeatures = await ShopPilotFeatures.findOne(pilotQuery);
    if (!pilotFeatures?.storefront) {
        throw new AppError('Storefront is not available', 404, 'STOREFRONT_UNAVAILABLE');
    }
    const addonQuery = {
        where: { shop_id: currentStorefront.shop_id, addon_code: 'STOREFRONT' },
        attributes: ['id', 'enabled'],
        transaction,
    };
    if (sharedLock) addonQuery.lock = sharedLock;
    const addon = await ShopAddon.findOne(addonQuery);
    if (!addon?.enabled) {
        throw new AppError('Storefront is not available', 404, 'STOREFRONT_UNAVAILABLE');
    }
    // Review F7: hand the already-loaded in-tx rows to the commercial-terms
    // assertion so it does not re-query the same storefront/shop.
    txContext.storefront = currentStorefront;
    txContext.shop = shop;
    const selections = await StorefrontProduct.findAll({
        where: { storefront_id: storefrontId },
        transaction,
        ...(sharedLock ? { lock: sharedLock } : {}),
    });
    const byProduct = new Map(selections.map((selection) => [selection.product_id, new Set(listValue(selection.variant_ids))]));
    for (const item of items) {
        if (!byProduct.has(item.product_id)) {
            throw new AppError('A product in this order is not listed in the storefront', 400, 'STOREFRONT_PRODUCT_NOT_SELECTED');
        }
        const selectedVariantIds = byProduct.get(item.product_id);
        if (item.variant_id ? !selectedVariantIds.has(item.variant_id) : selectedVariantIds.size > 0) {
            throw new AppError('Choose a listed product variant before checkout', 400, 'STOREFRONT_VARIANT_NOT_SELECTED');
        }
    }
};

const validateIdempotencyKey = (key) => {
    if (typeof key !== 'string' || key.length < 16 || key.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(key)) {
        throw new AppError('A valid Idempotency-Key header is required', 400, 'IDEMPOTENCY_KEY_REQUIRED');
    }
};

// M12 D2 (SF-02): the buyer-confirmed total is asserted INSIDE the order
// transaction, after the core re-priced the live catalog and before Order.create.
// The delivery charge is re-resolved from the locked storefront settings + the
// shop's zone authority — the pre-transaction quote is never the commit truth.
const assertCommercialTermsWithinOrder = (storefront, expectedTotal, txContext = {}) => async ({ transaction, totals, orderData }) => {
    // Review F7: reuse the storefront/shop already loaded in-tx by
    // validateSelectionWithinOrder; only re-read if the context is empty (e.g.
    // a caller that did not run selection validation).
    let currentStorefront = txContext.storefront;
    if (!currentStorefront) {
        const sharedLock = transaction?.LOCK?.SHARE || transaction?.LOCK?.UPDATE;
        const settingsQuery = { where: { id: storefront.id }, transaction };
        if (sharedLock) settingsQuery.lock = sharedLock;
        currentStorefront = await Storefront.findOne(settingsQuery);
    }
    if (!currentStorefront) throw new AppError('Storefront is not available', 404, 'STOREFRONT_UNAVAILABLE');
    const flatFee = flatFeeOrNull(plain(currentStorefront).settings || {});
    const zones = await deliveryZones.getShopZoneCharges(storefront.shop_id, { transaction, shop: txContext.shop });
    const resolved = deliveryZones.resolveDeliveryCharge(orderData.delivery_address || null, zones, flatFee);
    const feeDrift = Math.abs(resolved.charge - Number(orderData.delivery_fee || 0)) > 0.005;
    const totalDrift = Math.abs((Number(totals.subtotal) + resolved.charge) - expectedTotal) > 0.005;
    if (feeDrift || totalDrift) {
        throw new AppError('Product price, stock or delivery charge changed. Review the updated total and confirm again.', 409, 'CHECKOUT_TOTAL_CHANGED');
    }
};

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

// Authoritative shopping summary from the published catalog + merchant delivery
// settings. The server resolves every price; client values are never authority.
// This is the same resolution checkout performs, so a quote match means the
// buyer sees the truth they will be charged (Stage F, COS-06/08).
const quote = async (storefront, payload) => {
    const catalog = await listPublicProducts(storefront);
    const byId = new Map(catalog.map((product) => [product.id, product]));
    const lines = [];
    let subtotal = 0;
    for (const item of payload.items) {
        const product = byId.get(item.product_id);
        if (!product) {
            throw new AppError('A product in this order is not listed in the storefront', 400, 'STOREFRONT_PRODUCT_NOT_SELECTED');
        }
        const variants = Array.isArray(product.variants) ? product.variants : [];
        let unitPrice = null;
        let variantId = null;
        let available = null;
        if (variants.length > 0) {
            const variant = item.variant_id ? variants.find((entry) => entry.id === item.variant_id) : null;
            if (!variant) {
                throw new AppError(item.variant_id
                    ? 'Choose a listed product variant before checkout'
                    : 'Select a product variant before checkout',
                item.variant_id ? 400 : 400,
                item.variant_id ? 'STOREFRONT_VARIANT_NOT_SELECTED' : 'PRODUCT_VARIANT_REQUIRED');
            }
            unitPrice = variant.price;
            variantId = variant.id;
            available = variant.available;
        } else {
            if (item.variant_id) {
                throw new AppError('Selected product variant is not available', 400, 'INVALID_PRODUCT_VARIANT');
            }
            unitPrice = product.price;
            available = product.available;
        }
        if (unitPrice === null || unitPrice === undefined) {
            throw new AppError('Catalog price is unavailable for a listed product', 409, 'CATALOG_PRICE_INVALID');
        }
        const lineTotal = roundMoney(Number(unitPrice) * item.quantity);
        subtotal = roundMoney(subtotal + lineTotal);
        const chosenVariant = variantId ? variants.find((entry) => entry.id === variantId) : null;
        lines.push({
            product_id: product.id,
            variant_id: variantId,
            name: product.name || null,
            name_bn: product.name_bn || null,
            option_name: chosenVariant?.option_name || null,
            option_value: chosenVariant?.option_value || null,
            quantity: item.quantity,
            unit_price: Number(unitPrice),
            line_total: lineTotal,
            available,
        });
    }
    const zones = await deliveryZones.getShopZoneCharges(storefront.shop_id);
    const flatFee = flatFeeOrNull(plain(storefront).settings || {});
    const resolved = deliveryZones.resolveDeliveryCharge(payload?.delivery_address || null, zones, flatFee);
    return {
        items: lines,
        subtotal,
        delivery_fee: resolved.charge,
        delivery_zone: resolved.zone,
        delivery_source: resolved.source,
        total: roundMoney(subtotal + resolved.charge),
        currency: 'BDT',
    };
};

// Merchant-minted, opaque, bounded handoff context (Stage G Journey B). The
// plaintext code exists only in the shared link; the row stores a hash. It is
// NOT authentication and carries no Messenger identifier in any public surface.
const createMerchantHandoffRef = async (shopId, { conversation_id: conversationId }) => {
    const conversation = await Conversation.findByPk(conversationId, {
        attributes: ['id', 'shop_id', 'customer_id'],
    });
    if (!conversation || conversation.shop_id !== shopId) {
        throw new AppError('Conversation not found for this shop', 404, 'CONVERSATION_NOT_FOUND');
    }
    const code = crypto.randomBytes(18).toString('base64url');
    const expiresAt = new Date(Date.now() + HANDOFF_REF_TTL_MS);
    await StorefrontHandoffRef.create({
        code_hash: crypto.createHash('sha256').update(`handoff:${code}`).digest('hex'),
        shop_id: shopId,
        conversation_id: conversation.id,
        customer_id: conversation.customer_id || null,
        expires_at: expiresAt,
    });
    return { code, expires_at: expiresAt.toISOString() };
};

const findUsableHandoffRef = async (storefront, code) => {
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(code)) return null;
    const ref = await StorefrontHandoffRef.findOne({
        where: { code_hash: crypto.createHash('sha256').update(`handoff:${code}`).digest('hex') },
    });
    if (!ref) return null;
    if (ref.shop_id !== storefront.shop_id) return null;
    if (ref.expires_at && new Date(ref.expires_at).getTime() < Date.now()) return null;
    if (Number(ref.uses || 0) >= HANDOFF_REF_MAX_USES) return null;
    return ref;
};

const resolveHandoffContext = async (storefront, code) => {
    const ref = await findUsableHandoffRef(storefront, code);
    return { restored: Boolean(ref && ref.customer_id) };
};

// Receipt capability (Stage I, reworked by M12 D1 — SF-01/SF-13). The token is
// a RANDOM 256-bit capability per COMMITTED order: two deliberate repeat
// purchases with identical payloads get distinct links (the old payload-HMAC
// derivation collided on token_hash and handed the second buyer a link to the
// FIRST order). SHA-256(token) is the lookup index; the additive token_encrypted
// column lets a replay return the ORIGINAL token even after key rotation.
// Issuance returns a token ONLY when a row is committed — a failed write yields
// a null receipt (the order stays committed; the buyer keeps the honest in-page
// summary and can recover the link by retrying). The row cascades with the order.
const receiptTokenHash = (token) => crypto.createHash('sha256').update(`receipt:${token}`).digest('hex');

// Legacy derivation kept ONLY to replay rows issued before the capability
// migration. Those links keep resolving via hash lookup forever; a replay
// re-derives the token and returns it only when it still matches the stored
// hash (after SESSION_SECRET rotation the original is unrecoverable → null).
const deriveLegacyReceiptToken = (storefrontId, payloadHash) => {
    const secret = config.sessionSecret;
    if (!secret) return null;
    return crypto
        .createHmac('sha256', secret)
        .update(`storefront-receipt:${storefrontId}:${payloadHash}`)
        .digest('base64url')
        .slice(0, 43);
};

// Returns { found, token }: `found` distinguishes "no row" (issue a new receipt)
// from "row exists but token unrecoverable" (honest null). One lookup serves
// both the fresh-commit and replay paths (review F8).
const readReceiptToken = async (orderId, storefrontId, payloadHash) => {
    const row = await StorefrontReceipt.findOne({
        where: { order_id: orderId },
        attributes: ['id', 'token_hash', 'token_encrypted'],
    });
    if (!row) return { found: false, token: null };
    if (row.token_encrypted) {
        try {
            return { found: true, token: receiptCipher.decryptToken(row.token_encrypted) };
        } catch (_) {
            return { found: true, token: null }; // key material lost: honest null, never a forged link
        }
    }
    const legacy = deriveLegacyReceiptToken(storefrontId, payloadHash);
    if (legacy && receiptTokenHash(legacy) === row.token_hash) return { found: true, token: legacy };
    return { found: true, token: null };
};

const issueReceiptForOrder = async (order, shopId) => {
    const token = crypto.randomBytes(32).toString('base64url');
    let tokenEncrypted;
    try {
        tokenEncrypted = receiptCipher.encryptToken(token);
    } catch (_) {
        return null; // cipher key unavailable: degrade to the in-page summary
    }
    try {
        await StorefrontReceipt.create({
            token_hash: receiptTokenHash(token),
            token_encrypted: tokenEncrypted,
            order_id: order.id,
            shop_id: shopId,
        });
        return token;
    } catch (error) {
        if (error.name === 'SequelizeUniqueConstraintError') {
            // A racing replay already wrote this order's receipt — return the
            // ORIGINAL token, never the one that lost the race.
            try {
                const row = await StorefrontReceipt.findOne({
                    where: { order_id: order.id },
                    attributes: ['id', 'token_hash', 'token_encrypted'],
                });
                if (row?.token_encrypted) return receiptCipher.decryptToken(row.token_encrypted);
            } catch (_) { /* fall through to honest null */ }
        }
        return null;
    }
};

// One entry point for both the fresh-commit and replay paths: an existing row
// always wins (original token); a missing row is (re)issued — this is the
// honest recovery path after a lost receipt write.
const getOrIssueReceiptToken = async (order, storefrontId, shopId, payloadHash) => {
    try {
        const { found, token } = await readReceiptToken(order.id, storefrontId, payloadHash);
        if (found) return token; // existing row wins (token may be null if unrecoverable)
        return await issueReceiptForOrder(order, shopId);
    } catch (_) {
        return null; // receipt storage failure must never undo a committed order
    }
};

const getMessagingHandoff = async (storefront, ctxCode = null) => {
    try {
        let channel = null;
        if (ctxCode) {
            const ref = await findUsableHandoffRef(storefront, ctxCode).catch(() => null);
            if (ref?.conversation_id && typeof Conversation?.findOne === 'function') {
                const originConversation = await Conversation.findOne({
                    where: { id: ref.conversation_id, shop_id: storefront.shop_id },
                    attributes: ['id', 'meta_channel_id'],
                }).catch(() => null);
                if (originConversation?.meta_channel_id) {
                    channel = await MetaChannel.findOne({
                        where: {
                            id: originConversation.meta_channel_id,
                            shop_id: storefront.shop_id,
                            platform: 'facebook',
                            status: 'CONNECTED',
                        },
                        attributes: ['meta_asset_id', 'display_name'],
                    }).catch(() => null);
                }
            }
        }
        if (!channel) {
            channel = await MetaChannel.findOne({
                where: { shop_id: storefront.shop_id, platform: 'facebook', status: 'CONNECTED' },
                attributes: ['meta_asset_id', 'display_name'],
                order: [['created_at', 'ASC']],
            });
        }
        if (!channel || !channel.meta_asset_id) return { available: false };
        return {
            available: true,
            mme_url: `https://m.me/${encodeURIComponent(String(channel.meta_asset_id))}`,
            page_name: channel.display_name || storefront.title,
        };
    } catch (error) {
        // Handoff is an assist path, not order truth: degrade to unavailable.
        return { available: false };
    }
};

const recordPublicEvents = async (storefront, body, req) => {
    const sessionId = String(body?.session_id || '').slice(0, 80) || null;
    const events = Array.isArray(body?.events) ? body.events.slice(0, 10) : [];
    const allowed = new Set(PUBLIC_STOREFRONT_EVENTS);
    // funnel-events reads the durable session_id column from req.body.sessionId.
    const reqLike = { ip: req?.ip, headers: req?.headers, body: { ...(req?.body || {}), sessionId } };
    await Promise.allSettled(events
        .filter((event) => event && allowed.has(event.name))
        .map((event) => funnelEvents.recordInternalFunnelEvent({
            event: event.name,
            shopId: storefront.shop_id,
            req: reqLike,
            metadata: {
                slug: storefront.slug,
                product_id: typeof event.product_id === 'string' ? event.product_id.slice(0, 64) : null,
                variant_id: typeof event.variant_id === 'string' ? event.variant_id.slice(0, 64) : null,
                position: Number.isInteger(event.position) ? event.position : null,
                campaign_ref: typeof body.campaign_ref === 'string' ? body.campaign_ref.slice(0, 64) : null,
                session_id: sessionId,
            },
        })));
    return { recorded: true };
};

// M12 D2/D3: the checkout response is built ONLY from the committed order
// snapshot — never from the pre-transaction quote (SF-02's stale summary).
const buildCheckoutResponse = async (order, storefront) => {
    const data = plain(order);
    const metadata = data.metadata || {};
    const receiptToken = await getOrIssueReceiptToken(
        data,
        metadata.storefront?.storefront_id || storefront.id,
        data.shop_id || storefront.shop_id,
        metadata.storefront?.idempotency_payload_hash || null,
    );
    // M12: no orders-table PK in the public payload — buyers authenticate with
    // the receipt token / idempotency key, and order_number is the per-shop
    // display anchor. The internal id stays server-side.
    return {
        order_number: data.order_number,
        total: Number(data.total),
        payment_status: data.payment_status,
        order_status: data.order_status,
        payment_method: 'COD',
        receipt_token: receiptToken,
        receipt_path: receiptToken ? `/store/${storefront.slug}/receipt/${receiptToken}` : null,
        summary: {
            items: listValue(data.items).map((item) => ({
                name: item.productName || item.product_name || item.name || null,
                name_bn: item.name_bn || null,
                option_name: item.option_name || null,
                option_value: item.option_value || null,
                quantity: item.quantity,
                unit_price: Number(item.price),
                line_total: Number(item.total),
            })),
            subtotal: Number(data.subtotal),
            delivery_fee: Number(data.delivery_fee || 0),
            delivery_zone: data.delivery_zone || null,
            total: Number(data.total),
            currency: 'BDT',
        },
    };
};

const checkout = async (storefront, payload, idempotencyKey, assertEnabled) => {
    validateIdempotencyKey(idempotencyKey);
    // M12 D5 (SF-10): one shared normalization authority before hashing,
    // handoff phone-match and customer lookup. Storage stays canonical
    // 01XXXXXXXXX; +88/88 and Bangla-digit inputs are accepted.
    const customerPhone = extractMobile(payload.customer_phone);
    if (!customerPhone) {
        throw new AppError('Enter a valid Bangladesh mobile number (01XXXXXXXXX)', 400, 'INVALID_CUSTOMER_PHONE');
    }
    const safeItems = payload.items.map((item) => ({
        product_id: item.product_id,
        variant_id: item.variant_id || null,
        quantity: item.quantity,
    }));
    const campaignRef = typeof payload.campaign_ref === 'string' && payload.campaign_ref
        ? payload.campaign_ref.slice(0, 64)
        : null;
    const ctxCode = typeof payload.ctx === 'string' && payload.ctx ? payload.ctx : null;
    const expectedTotal = payload.expected_total === undefined || payload.expected_total === null
        ? null
        : Number(payload.expected_total);

    const hashFor = (expected, phone = customerPhone) => {
        const hashPayload = {
            storefront_id: storefront.id,
            items: safeItems,
            customer_name: payload.customer_name,
            customer_phone: phone,
            delivery_address: payload.delivery_address,
            consent: payload.consent,
            expected_total: roundMoney(expected),
            campaign_ref: campaignRef,
            ctx: ctxCode ? crypto.createHash('sha256').update(`handoff:${ctxCode}`).digest('hex') : null,
        };
        return crypto.createHash('sha256').update(stableStringify(hashPayload)).digest('hex');
    };

    const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
    const parseObject = (value) => {
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
        if (typeof value !== 'string') return {};
        try {
            const parsed = JSON.parse(value);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (_) {
            return {};
        }
    };
    const normalizeReplayValue = (value) => {
        if (Array.isArray(value)) return value.map(normalizeReplayValue);
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.entries(value)
                .filter(([, entry]) => entry !== undefined)
                .map(([key, entry]) => [key, normalizeReplayValue(entry)]));
        }
        return typeof value === 'string' ? value.trim() : value;
    };
    const normalizeReplayText = (value) => value == null ? null : String(value).trim();
    const normalizeReplayAddress = (value) => {
        if (typeof value === 'string') {
            const trimmed = value.trim();
            try {
                return stableStringify(normalizeReplayValue(JSON.parse(trimmed)));
            } catch (_) {
                return trimmed;
            }
        }
        return value == null ? null : stableStringify(normalizeReplayValue(value));
    };
    const normalizeReplayItems = (items) => listValue(items)
        .map((item) => ({
            product_id: item?.product_id == null ? null : String(item.product_id),
            variant_id: item?.variant_id == null ? null : String(item.variant_id),
            quantity: Number(item?.quantity),
        }))
        .sort((left, right) => {
            const leftKey = stableStringify(left);
            const rightKey = stableStringify(right);
            return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
        });
    const sameReplayItems = (left, right) => {
        const leftItems = normalizeReplayItems(left);
        const rightItems = normalizeReplayItems(right);
        return leftItems.length === rightItems.length
            && leftItems.every((item, index) => stableStringify(item) === stableStringify(rightItems[index]));
    };

    let handoffVerification;
    const resolveHandoffVerification = async () => {
        if (handoffVerification) return handoffVerification;
        if (!ctxCode) {
            handoffVerification = { verified: false, customer: null };
            return handoffVerification;
        }
        const ref = await findUsableHandoffRef(storefront, ctxCode);
        if (!ref?.customer_id) {
            handoffVerification = { verified: false, customer: null };
            return handoffVerification;
        }
        const linkedCustomer = await Customer.findByPk(ref.customer_id, { attributes: ['id', 'shop_id', 'phone'] });
        handoffVerification = {
            verified: Boolean(linkedCustomer
                && linkedCustomer.shop_id === storefront.shop_id
                && extractMobile(linkedCustomer.phone) === customerPhone),
            customer: linkedCustomer,
        };
        return handoffVerification;
    };

    const legacyReplayMatches = async (committedData, committedMetadata) => {
        const storefrontMetadata = parseObject(committedMetadata.storefront || committedMetadata);
        if (committedData.channel && committedData.channel !== 'storefront') return false;
        if (storefrontMetadata.storefront_id
            && String(storefrontMetadata.storefront_id) !== String(storefront.id)) return false;

        const committedTotal = Number(committedData.total);
        const storedHash = storefrontMetadata.idempotency_payload_hash;
        if (typeof storedHash === 'string' && Number.isFinite(committedTotal)) {
            // M12 hashes use the committed total. The second candidate preserves
            // hashes created before phone normalization became canonical.
            if (storedHash === hashFor(committedTotal)
                || storedHash === hashFor(committedTotal, payload.customer_phone)) {
                return true;
            }
        }

        // Older rows may have no usable hash (or may have hashed a client total),
        // so compare only immutable checkout fields that the order snapshot kept.
        if (!sameReplayItems(safeItems, committedData.items)) return false;
        if (!hasOwn(committedData, 'customer_name')
            || normalizeReplayText(committedData.customer_name) !== normalizeReplayText(payload.customer_name)) {
            return false;
        }
        const committedPhone = extractMobile(committedData.customer_phone);
        if (!committedPhone || committedPhone !== customerPhone) return false;
        if (!hasOwn(committedData, 'delivery_address')
            || normalizeReplayAddress(committedData.delivery_address) !== normalizeReplayAddress(payload.delivery_address)) {
            return false;
        }

        const committedCampaign = typeof storefrontMetadata.campaign_ref === 'string'
            && storefrontMetadata.campaign_ref
            ? storefrontMetadata.campaign_ref.slice(0, 64)
            : null;
        if (committedCampaign !== campaignRef) return false;

        const buyerConsent = parseObject(storefrontMetadata.buyer_consent);
        if (hasOwn(buyerConsent, 'accepted') && Boolean(buyerConsent.accepted) !== Boolean(payload.consent)) {
            return false;
        }

        const storedContext = storefrontMetadata.ctx_hash
            ?? storefrontMetadata.context_hash
            ?? storefrontMetadata.handoff_context_hash;
        if (storedContext !== undefined) {
            const currentContextHash = ctxCode
                ? crypto.createHash('sha256').update(`handoff:${ctxCode}`).digest('hex')
                : null;
            if (storedContext !== currentContextHash && storedContext !== ctxCode) return false;
        }

        const handoff = await resolveHandoffVerification();
        const committedHandoff = storefrontMetadata.handoff === 'verified_conversation_ref';
        if (committedHandoff) {
            if (!handoff.verified) return false;
            if (committedData.customer_id && handoff.customer?.id
                && String(committedData.customer_id) !== String(handoff.customer.id)) return false;
        } else if (ctxCode && handoff.verified) {
            // A newly verified handoff changes the attribution/context of the
            // committed checkout even when the legacy row has no payload hash.
            return false;
        }
        return true;
    };

    // M12 D3a (SF-03 server leg): a committed order resolves BEFORE the gate
    // and quote, so a lost-response retry succeeds even when the catalog,
    // price or publication state changed after the commit. This deliberately
    // bypasses CURRENT publication state — consistent with the receipt-
    // survives-unpublish contract.
    //
    // Review F1: resolve the committed order even when expected_total is absent
    // (a pre-upgrade bundle whose debounced quote had not landed). The
    // idempotency key is the capability; with a confirmed total we verify the
    // payload hash, without one we verify the committed hash/snapshot before
    // replaying a pre-upgrade order. CHECKOUT_TOTAL_REQUIRED below therefore
    // only fires for genuinely NEW checkouts.
    const committed = await findOrderByIdempotencyKey(storefront.shop_id, idempotencyKey);
    if (committed) {
        const committedData = plain(committed);
        const committedMetadata = parseObject(committedData.metadata);
        if (expectedTotal !== null && Number.isFinite(expectedTotal)) {
            const storedHash = parseObject(committedMetadata.storefront || committedMetadata).idempotency_payload_hash;
            if (storedHash !== hashFor(expectedTotal)) {
                throw new AppError('Idempotency key was already used with a different checkout payload', 409, 'IDEMPOTENCY_KEY_REUSED');
            }
        } else if (!(await legacyReplayMatches(committedData, committedMetadata))) {
            throw new AppError('Idempotency key was already used with a different checkout payload', 409, 'IDEMPOTENCY_KEY_REUSED');
        }
        return buildCheckoutResponse(committedData, storefront);
    }

    if (typeof assertEnabled === 'function') await assertEnabled(storefront.shop_id);

    // Server resolves shop, published state (in-transaction below), catalog
    // membership, live prices and the merchant-configured delivery charge.
    const quoted = await quote(storefront, { items: safeItems, delivery_address: payload.delivery_address });
    const deliveryFee = quoted.delivery_fee;
    if (!Number.isFinite(deliveryFee) || deliveryFee < 0 || deliveryFee > 50000) {
        throw new AppError('Delivery charge could not be resolved from the shop settings', 409, 'STOREFRONT_SETTINGS_INVALID');
    }
    // M12 D2 (SF-06): a NEW checkout must carry the buyer-confirmed total.
    // Enforcement lives here (after replay resolution) rather than in Joi so
    // in-flight retries from pre-upgrade bundles never 400 on the replay path.
    if (expectedTotal === null || !Number.isFinite(expectedTotal)) {
        throw new AppError('Confirm the server-quoted total before placing the order', 400, 'CHECKOUT_TOTAL_REQUIRED');
    }
    if (Math.abs(expectedTotal - quoted.total) > 0.005) {
        // Price/stock/fee moved after the buyer's last quote: the client
        // re-fetches the quote and requires an explicit re-confirmation
        // instead of silently charging a different total (COS-06).
        throw new AppError('Product price, stock or delivery charge changed. Review the updated total and confirm again.', 409, 'CHECKOUT_TOTAL_CHANGED');
    }

    // Verified handoff linkage (Journey B): only when the arriving buyer proves
    // they are the conversation customer by entering the SAME phone at checkout.
    // Both sides use the shared normalization authority (M12 D5).
    let handoffVerified = false;
    if (ctxCode) {
        handoffVerified = (await resolveHandoffVerification()).verified;
    }

    const payloadHash = hashFor(expectedTotal);
    const commercialContext = {};
    const order = await orderService.createStorefrontCodOrder(storefront.shop_id, {
        items: safeItems,
        customer_name: payload.customer_name,
        customer_phone: customerPhone,
        delivery_address: payload.delivery_address,
        delivery_area: payload.delivery_address.area || payload.delivery_address.upazila || null,
        delivery_zone: quoted.delivery_zone,
        delivery_fee: deliveryFee,
        discount: 0,
        tax: 0,
        order_status: 'confirmed',
        payment_status: 'unpaid',
        fulfillment_status: 'unfulfilled',
        payment_method: 'COD',
        channel: 'storefront',
        metadata: {
            storefront: {
                slug: storefront.slug,
                storefront_id: storefront.id,
                idempotency_payload_hash: payloadHash,
                fee_source: quoted.delivery_source,
                delivery_zone: quoted.delivery_zone,
                ...(campaignRef ? { campaign_ref: campaignRef } : {}),
                ...(handoffVerified ? { handoff: 'verified_conversation_ref' } : {}),
                buyer_consent: {
                    accepted: true,
                    policy_version: BUYER_CONSENT_POLICY_VERSION,
                    accepted_at: new Date().toISOString(),
                },
            },
        },
    }, idempotencyKey, {
        // No shared-order-service change needed for the verified handoff:
        // findOrCreateStorefrontCustomer is keyed on (shop_id, phone) and we
        // only mark handoff when the ref's customer phone matches the checkout
        // phone, so the order adopts that exact customer row (unique
        // shop+phone index). The link is preserved as provenance in metadata.
        payloadHash,
        // Review F7: one shared in-tx context — selection validation loads the
        // storefront/shop once and the commercial-terms assertion reuses them.
        validateSelection: validateSelectionWithinOrder(storefront.id, commercialContext),
        assertCommercialTerms: assertCommercialTermsWithinOrder(storefront, expectedTotal, commercialContext),
    });
    if (handoffVerified) {
        StorefrontHandoffRef.update(
            { uses: sequelize.literal('uses + 1') },
            { where: { code_hash: crypto.createHash('sha256').update(`handoff:${ctxCode}`).digest('hex') } },
        ).catch(() => {});
    }
    return buildCheckoutResponse(order, storefront);
};

// M12 D3b (SF-03 client leg): reload/lost-response recovery. The unguessable
// idempotency key is the capability; the slug binds the shop. Resolves the
// COMMITTED order regardless of current publication/entitlement state (same
// contract as receipt lookup) and never exposes another shop's key.
const getCheckoutStatus = async (slug, key) => {
    if (typeof slug !== 'string' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(slug)) {
        throw new AppError('No committed checkout was found for this key', 404, 'CHECKOUT_NOT_FOUND');
    }
    validateIdempotencyKey(key);
    const storefront = await Storefront.findOne({ where: { slug } });
    if (!storefront) throw new AppError('No committed checkout was found for this key', 404, 'CHECKOUT_NOT_FOUND');
    const order = await findOrderByIdempotencyKey(storefront.shop_id, key);
    if (!order || plain(order).channel !== 'storefront') {
        throw new AppError('No committed checkout was found for this key', 404, 'CHECKOUT_NOT_FOUND');
    }
    return buildCheckoutResponse(order, storefront);
};

// Customer receipt view (Stage I). Unguessable token → order; projection is
// strictly customer-facing. The order number alone (sequential per shop) is
// deliberately never a lookup key.
const getReceipt = async (token) => {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(token)) {
        throw new AppError('This receipt link is not valid', 404, 'RECEIPT_NOT_FOUND');
    }
    const receipt = await StorefrontReceipt.findOne({
        where: { token_hash: crypto.createHash('sha256').update(`receipt:${token}`).digest('hex') },
        include: [{
            model: Order,
            as: 'order',
            attributes: ['id', 'order_number', 'order_status', 'payment_status', 'fulfillment_status',
                'items', 'subtotal', 'delivery_fee', 'total', 'channel', 'created_at', 'shop_id', 'metadata'],
        }],
    });
    if (!receipt || !receipt.order || receipt.order.channel !== 'storefront') {
        throw new AppError('This receipt link is not valid', 404, 'RECEIPT_NOT_FOUND');
    }
    const order = plain(receipt.order);
    const storefront = await Storefront.findOne({
        where: { id: order.metadata?.storefront?.storefront_id || null },
        attributes: ['id', 'slug', 'title'],
    }).catch(() => null);
    const fallbackStore = storefront || await Storefront.findOne({
        where: { shop_id: order.shop_id },
        attributes: ['id', 'slug', 'title'],
    });
    const assistance = fallbackStore ? await getMessagingHandoff(fallbackStore) : { available: false };
    return {
        order_number: order.order_number,
        placed_at: order.created_at,
        order_status: order.order_status,
        payment_status: order.payment_status,
        payment_method: 'COD',
        fulfillment_status: order.fulfillment_status,
        store_title: fallbackStore?.title || null,
        items: listValue(order.items).map((item) => {
            // M12 SF-17: the receipt page renders Bangla names and variant
            // labels. New orders carry them in the snapshot; legacy rows map
            // the "Option: Value" variant_name string best-effort.
            let optionName = item.option_name || null;
            let optionValue = item.option_value || null;
            if (!optionName && typeof item.variant_name === 'string' && item.variant_name.includes(':')) {
                const separator = item.variant_name.indexOf(':');
                optionName = item.variant_name.slice(0, separator).trim() || null;
                optionValue = item.variant_name.slice(separator + 1).trim() || null;
            }
            return {
                name: item.productName || item.product_name || item.name || null,
                name_bn: item.name_bn || null,
                variant_name: item.variant_name || null,
                option_name: optionName,
                option_value: optionValue,
                quantity: item.quantity,
                unit_price: item.price,
                line_total: item.total,
            };
        }),
        subtotal: Number(order.subtotal),
        delivery_fee: Number(order.delivery_fee || 0),
        total: Number(order.total),
        currency: 'BDT',
        assistance,
    };
};

// Stage J first-party measurement for the merchant: events vs visits vs unique
// customers vs real orders vs delivered revenue — from the shop's own rows.
// Window-scoped scan (pilot scale); semantics stay honest: a handoff copy is
// NOT a sent message, and created orders are NOT completed revenue.
const getMerchantStats = async (shopId, days = 7) => {
    // M12 D12 (SF-14): the response reports the ACTUAL window, and campaign
    // attribution is a per-campaign breakdown of committed order metadata.
    // CI-11: delivered figures follow the shared order-outcome classifier
    // (same semantics as Customer 360 / Order Confidence) — still not payment.
    const windowDays = Math.min(Math.max(Number(days) || 7, 1), 90);
    const since = new Date(Date.now() - windowDays * 86400000);
    const { AuditLog } = require('../audit/audit-log.entity');
    const funnelActions = [
        'funnel:storefront_view',
        'funnel:storefront_product_view',
        'funnel:storefront_add_to_cart',
        'funnel:storefront_checkout_started',
        'funnel:storefront_handoff_copied',
    ];
    const [eventRows, orders] = await Promise.all([
        AuditLog.findAll({
            where: {
                shop_id: shopId,
                resource_type: 'funnel_event',
                action: { [Op.in]: funnelActions },
                created_at: { [Op.gte]: since },
            },
            attributes: ['action', 'metadata'],
        }),
        Order.findAll({
            where: { shop_id: shopId, channel: 'storefront', created_at: { [Op.gte]: since } },
            attributes: ['id', 'customer_id', 'order_status', 'total', 'metadata',
                // CI-11: the outcome classifier's recorded inputs — a courier
                // delivery_status (or a delivered_at stamp) counts even when
                // order_status lagged, and partial_delivered does not.
                'delivery_status', 'delivered_at', 'delivery_consignment_id',
                'delivery_tracking_code', 'delivery_dispatched_at'],
        }),
    ]);
    const { classifyOrderOutcome, OUTCOMES } = require('../customer-intelligence/order-outcome');
    const byAction = {};
    const visitSessions = new Set();
    for (const row of eventRows) {
        const data = plain(row);
        byAction[data.action] = (byAction[data.action] || 0) + 1;
        const session = data.metadata?.session_id;
        if (data.action === 'funnel:storefront_view' && session) visitSessions.add(session);
    }
    const delivered = orders.filter((order) => classifyOrderOutcome(plain(order)) === OUTCOMES.DELIVERED);
    const byCampaign = new Map();
    for (const order of orders) {
        const data = plain(order);
        const ref = data.metadata?.storefront?.campaign_ref;
        if (!ref) continue;
        const entry = byCampaign.get(ref) || { campaign_ref: ref, orders: 0, delivered_orders: 0, delivered_revenue_bdt: 0 };
        entry.orders += 1;
        if (classifyOrderOutcome(data) === OUTCOMES.DELIVERED) {
            entry.delivered_orders += 1;
            entry.delivered_revenue_bdt = roundMoney(entry.delivered_revenue_bdt + Number(data.total || 0));
        }
        byCampaign.set(ref, entry);
    }
    return {
        days: windowDays,
        since: since.toISOString(),
        visits: visitSessions.size,
        add_to_carts: byAction['funnel:storefront_add_to_cart'] || 0,
        handoff_copies: byAction['funnel:storefront_handoff_copied'] || 0,
        orders: orders.length,
        unique_customers: new Set(orders.map((order) => plain(order).customer_id).filter(Boolean)).size,
        delivered_orders: delivered.length,
        delivered_revenue_bdt: roundMoney(delivered.reduce((sum, order) => sum + Number(plain(order).total || 0), 0)),
        // CI-11 provenance: delivered_* now follows the shared order-outcome
        // classifier (delivery_status/delivered_at aware) instead of a raw
        // order_status string — Customer 360 and this view can never disagree.
        classification: 'order-outcome/1',
        campaign_refs: [...byCampaign.keys()].slice(0, 10),
        campaigns: [...byCampaign.values()]
            .sort((a, b) => b.orders - a.orders || a.campaign_ref.localeCompare(b.campaign_ref))
            .slice(0, 20),
    };
};

module.exports = {
    BUYER_CONSENT_POLICY_VERSION,
    PUBLIC_STOREFRONT_EVENTS,
    getPublicStorefrontRecord,
    getPublicStorefrontContext,
    isProductPubliclyIncluded,
    getMerchantStorefront,
    createMerchantStorefront,
    updateMerchantStorefront,
    updateStorefrontSettings,
    replaceSelectedProducts,
    setPublished,
    publicStorefrontDetails,
    listPublicProducts,
    quote,
    checkout,
    getCheckoutStatus,
    getReceipt,
    getMessagingHandoff,
    createMerchantHandoffRef,
    resolveHandoffContext,
    recordPublicEvents,
    getMerchantStats,
};
