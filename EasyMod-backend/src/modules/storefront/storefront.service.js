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
const { Shop, Product, ProductVariant, Conversation, MetaChannel, Customer, Order } = require('../entities');
const orderService = require('../order/order.service');
const deliveryZones = require('../delivery/delivery-zones.service');
const funnelEvents = require('../analytics/funnel-events.service');

const BUYER_CONSENT_POLICY_VERSION = 'storefront-order-processing-v2';
const HANDOFF_REF_TTL_MS = 48 * 60 * 60 * 1000;
const HANDOFF_REF_MAX_USES = 10;
const PUBLIC_PRODUCT_ATTRIBUTES = ['id', 'name', 'name_bn', 'description', 'description_bn', 'price', 'image_url', 'images'];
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
            available: product.track_quantity === true && Number.isFinite(Number(product.quantity))
                ? Number(product.quantity) > 0
                : null,
        });
    }
    return result;
};

const validateSelectionWithinOrder = (storefrontId) => async ({ transaction, items }) => {
    const sharedLock = transaction?.LOCK?.SHARE || transaction?.LOCK?.UPDATE;
    const storefrontQuery = {
        where: { id: storefrontId, is_published: true },
        transaction,
    };
    if (sharedLock) storefrontQuery.lock = sharedLock;
    const currentStorefront = await Storefront.findOne(storefrontQuery);
    if (!currentStorefront) throw new AppError('Storefront is not available', 404, 'STOREFRONT_UNAVAILABLE');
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

// Receipt capability (Stage I). The token is a domain-separated HMAC of the
// checkout payload identity under a server secret: unguessable without the
// secret, and STABLE across idempotent replays so a buyer who retries after a
// dropped connection receives the same receipt link. Only SHA-256(token) is
// stored; the row cascades away with the order.
const deriveReceiptToken = (storefrontId, payloadHash) => {
    const secret = config.sessionSecret;
    if (!secret) return null; // receipt views degrade to the in-page summary
    return crypto
        .createHmac('sha256', secret)
        .update(`storefront-receipt:${storefrontId}:${payloadHash}`)
        .digest('base64url')
        .slice(0, 43);
};

const issueReceipt = async (order, shopId, token) => {
    if (!token) return null;
    const tokenHash = crypto.createHash('sha256').update(`receipt:${token}`).digest('hex');
    try {
        const existing = await StorefrontReceipt.findOne({
            where: { order_id: order.id },
            attributes: ['id', 'token_hash'],
        });
        if (existing) return token;
        await StorefrontReceipt.create({ token_hash: tokenHash, order_id: order.id, shop_id: shopId });
        return token;
    } catch (error) {
        // A lost receipt write must never undo a committed order; a racing
        // replay wrote the equivalent row — the deterministic token is valid.
        return token;
    }
};

const getMessagingHandoff = async (storefront) => {
    try {
        const channel = await MetaChannel.findOne({
            where: { shop_id: storefront.shop_id, platform: 'facebook', status: 'CONNECTED' },
            attributes: ['meta_asset_id', 'display_name'],
            order: [['created_at', 'ASC']],
        });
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

const checkout = async (storefront, payload, idempotencyKey, assertEnabled) => {
    validateIdempotencyKey(idempotencyKey);
    if (typeof assertEnabled === 'function') await assertEnabled(storefront.shop_id);
    const safeItems = payload.items.map((item) => ({
        product_id: item.product_id,
        variant_id: item.variant_id || null,
        quantity: item.quantity,
    }));
    const settings = plain(storefront).settings || {};
    const campaignRef = typeof payload.campaign_ref === 'string' && payload.campaign_ref
        ? payload.campaign_ref.slice(0, 64)
        : null;
    const ctxCode = typeof payload.ctx === 'string' && payload.ctx ? payload.ctx : null;

    // Server resolves shop, published state (in-transaction below), catalog
    // membership, live prices and the merchant-configured delivery charge.
    const quoted = await quote(storefront, { items: safeItems, delivery_address: payload.delivery_address });
    const deliveryFee = quoted.delivery_fee;
    if (!Number.isFinite(deliveryFee) || deliveryFee < 0 || deliveryFee > 50000) {
        throw new AppError('Delivery charge could not be resolved from the shop settings', 409, 'STOREFRONT_SETTINGS_INVALID');
    }
    if (payload.expected_total !== undefined && payload.expected_total !== null) {
        const expected = Number(payload.expected_total);
        if (Number.isFinite(expected) && Math.abs(expected - quoted.total) > 0.005) {
            // Price/stock/fee moved after the buyer's last quote: the client
            // re-fetches the quote and requires an explicit re-confirmation
            // instead of silently charging a different total (COS-06).
            throw new AppError('Product price, stock or delivery charge changed. Review the updated total and confirm again.', 409, 'CHECKOUT_TOTAL_CHANGED');
        }
    }

    // Verified handoff linkage (Journey B): only when the arriving buyer proves
    // they are the conversation customer by entering the SAME phone at checkout.
    // This preserves the relationship without merging identities by name and
    // without treating the link code as authentication.
    let handoffVerified = false;
    if (ctxCode) {
        const ref = await findUsableHandoffRef(storefront, ctxCode);
        if (ref?.customer_id) {
            const linkedCustomer = await Customer.findByPk(ref.customer_id, { attributes: ['id', 'shop_id', 'phone'] });
            handoffVerified = Boolean(linkedCustomer
                && linkedCustomer.shop_id === storefront.shop_id
                && String(linkedCustomer.phone || '').trim() === String(payload.customer_phone).trim());
        }
    }

    const hashPayload = {
        storefront_id: storefront.id,
        items: safeItems,
        customer_name: payload.customer_name,
        customer_phone: payload.customer_phone,
        delivery_address: payload.delivery_address,
        consent: payload.consent,
        expected_total: roundMoney(Number(payload.expected_total ?? quoted.total)),
        campaign_ref: campaignRef,
        ctx: ctxCode ? crypto.createHash('sha256').update(`handoff:${ctxCode}`).digest('hex') : null,
    };
    const payloadHash = crypto.createHash('sha256').update(stableStringify(hashPayload)).digest('hex');
    const order = await orderService.createStorefrontCodOrder(storefront.shop_id, {
        items: safeItems,
        customer_name: payload.customer_name,
        customer_phone: payload.customer_phone,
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
        validateSelection: validateSelectionWithinOrder(storefront.id),
    });
    if (handoffVerified) {
        StorefrontHandoffRef.update(
            { uses: sequelize.literal('uses + 1') },
            { where: { code_hash: hashPayload.ctx } },
        ).catch(() => {});
    }
    const receiptToken = await issueReceipt(order, storefront.shop_id, deriveReceiptToken(storefront.id, payloadHash));
    return {
        order_id: order.id,
        order_number: order.order_number,
        total: Number(order.total),
        payment_status: order.payment_status,
        order_status: order.order_status,
        payment_method: 'COD',
        receipt_token: receiptToken,
        receipt_path: receiptToken ? `/store/${storefront.slug}/receipt/${receiptToken}` : null,
        summary: {
            items: quoted.items.map((line) => ({
                name: line.name,
                name_bn: line.name_bn,
                option_name: line.option_name,
                option_value: line.option_value,
                quantity: line.quantity,
                unit_price: line.unit_price,
                line_total: line.line_total,
            })),
            subtotal: quoted.subtotal,
            delivery_fee: quoted.delivery_fee,
            delivery_zone: quoted.delivery_zone,
            total: quoted.total,
            currency: 'BDT',
        },
    };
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
        items: listValue(order.items).map((item) => ({
            name: item.productName || item.product_name || item.name || null,
            variant_name: item.variant_name || null,
            quantity: item.quantity,
            unit_price: item.price,
            line_total: item.total,
        })),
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
    const since = new Date(Date.now() - Math.min(Math.max(Number(days) || 7, 1), 90) * 86400000);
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
            attributes: ['id', 'customer_id', 'order_status', 'total', 'metadata'],
        }),
    ]);
    const byAction = {};
    const visitSessions = new Set();
    for (const row of eventRows) {
        const data = plain(row);
        byAction[data.action] = (byAction[data.action] || 0) + 1;
        const session = data.metadata?.session_id;
        if (data.action === 'funnel:storefront_view' && session) visitSessions.add(session);
    }
    const delivered = orders.filter((order) => plain(order).order_status === 'delivered');
    return {
        days: 7,
        since: since.toISOString(),
        visits: visitSessions.size,
        add_to_carts: byAction['funnel:storefront_add_to_cart'] || 0,
        handoff_copies: byAction['funnel:storefront_handoff_copied'] || 0,
        orders: orders.length,
        unique_customers: new Set(orders.map((order) => plain(order).customer_id).filter(Boolean)).size,
        delivered_orders: delivered.length,
        delivered_revenue_bdt: roundMoney(delivered.reduce((sum, order) => sum + Number(plain(order).total || 0), 0)),
        campaign_refs: [...new Set(orders
            .map((order) => plain(order).metadata?.storefront?.campaign_ref)
            .filter(Boolean))].slice(0, 10),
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
    getReceipt,
    getMessagingHandoff,
    createMerchantHandoffRef,
    resolveHandoffContext,
    recordPublicEvents,
    getMerchantStats,
};
