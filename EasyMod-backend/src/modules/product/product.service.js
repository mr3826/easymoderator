const { Product, ProductVariant, Category, Shop, UserShop } = require('../entities');
const crypto = require('crypto');
const { AppError } = require('../../utils/AppError');
const { sequelize } = require('../../utils/database/database-setup');
const { Op } = require('sequelize');
const subscriptionService = require('../subscription/subscription.service');
// NOTE: product.validator's variantLimits is required LAZILY inside the
// variant sync engine. Loading it at module scope would pull the validator's
// constants import into every unit suite that partially mocks
// constants/http-status (the exact trap documented in product.api.test.js).
const { createLogger } = require('../../utils/structured-logger');
const { queueProductProcessing } = require('./product-ai.service');
const { embedProduct, removeProductEmbedding } = require('./product-embedding.service');
const { removeProductIndex: removeClipIndex } = require('./clip-client.service');
const {
    getProductMediaPaths,
    removeUnreferencedProductMedia,
} = require('./product-media.service');
const { HTTP_STATUS } = require('../../constants/http-status');

// Module-level logger for fire-and-forget side effects (embedding upserts).
// Without this, a throw inside the detached setImmediate vanished silently —
// leaving products un-embedded with no trace.
const moduleLogger = createLogger('ProductService');

// Fields that must always come from the authenticated request context
// (JWT shopId, route params, or Sequelize itself) and never from
// client-supplied body data. The Joi schemas for create/update intentionally
// end in `.unknown(true)` to stay lenient for the growing set of AI/import
// fields on this resource, which means a client can smuggle any of these
// through validation — e.g. a `shop_id` in the body would otherwise let a
// user of Shop A create or move a product into Shop B. Stripping them here,
// at the single choke point both the RESTful and legacy routes funnel
// through, closes that off regardless of what the validator allows.
const SERVER_OWNED_PRODUCT_FIELDS = ['shop_id', 'shopId', 'id', 'created_at', 'updated_at', 'createdAt', 'updatedAt'];

// B4 (Batch 3 §8, audit 07 row B4): the merchant columns the ai_* enrichment
// pipeline derives from — kept in sync with deriveAttributesFromText and the
// searchParts list in product-ai.service.js. An edit touching ANY of these
// must re-run the enrichment (pre-fix, only imagesChanged did — a rename
// silently decayed ai_* while the vector doc was re-embedded from the stale
// enrichment, audit 07 §B4). Price/quantity/status are deliberately absent:
// they feed NEITHER ai_* NOR the embedding text, and live DB reads stay
// authoritative for them at selection/checkout (see the freshness-bounds
// evidence doc) — re-inference on those edits was the redundant-inference
// defect (e).
const AI_ENRICHMENT_INPUT_FIELDS = [
    'name', 'name_bn', 'aliases', 'category', 'brand', 'sku', 'description', 'tags', 'variants',
];

const stripServerOwnedFields = (data = {}) => {
    const sanitized = { ...data };
    for (const field of SERVER_OWNED_PRODUCT_FIELDS) {
        delete sanitized[field];
    }
    return sanitized;
};

// Atomic stock update utility
const updateProductStock = async (shopId, sku, delta, transaction = null) => {
    // Find product by shop and SKU
    const product = await Product.findOne({
        where: { shop_id: shopId, sku },
        transaction
    });
    if (!product) throw new AppError('Product not found', HTTP_STATUS.NOT_FOUND);
    // Use atomic increment/decrement
    await product.increment('quantity', { by: delta, transaction });
    return product.reload({ transaction });
};
// Cursor pagination for products
const getProductsCursor = async (shopId, cursor = null, limit = 10, filters = {}) => {
    const whereClause = { shop_id: shopId };
    // Apply filters (name, category, etc.)
    if (filters.search) {
        whereClause[Op.or] = [
            { name: { [Op.iLike]: `%${filters.search}%` } },
            { description: { [Op.iLike]: `%${filters.search}%` } },
            { sku: { [Op.iLike]: `%${filters.search}%` } }
        ];
    }
    if (filters.category_id) whereClause.category_id = filters.category_id;
    if (filters.is_active !== undefined) whereClause.is_active = filters.is_active;
    if (cursor) whereClause.id = { [Op.lt]: cursor };
    const products = await Product.findAll({
        where: whereClause,
        order: [['id', 'DESC']],
        limit
    });
    return products;
};

const MAX_EXTRACT_ROWS = 200;
const HEADER_ALIASES = {
    name: ['name', 'product', 'product_name', 'title', 'product_title'],
    sku: ['sku', 'code', 'product_code', 'item_code'],
    price: ['price', 'unit_price', 'selling_price', 'sale_price'],
    category: ['category', 'category_name'],
    description: ['description', 'desc', 'details'],
    tags: ['tags', 'keywords'],
    variants: ['variants', 'options'],
    quantity: ['quantity', 'qty', 'stock'],
    brand: ['brand'],
    weight: ['weight'],
    weight_unit: ['weight_unit', 'weight unit', 'unit']
};

const normalizeHeader = (value) => value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

const mapHeaderToField = (header) => {
    const normalized = normalizeHeader(header);
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
        if (aliases.some(alias => normalizeHeader(alias) === normalized)) {
            return field;
        }
    }
    return null;
};

const parseDelimitedLine = (line, delimiter) => {
    const result = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i += 1) {
        const char = line[i];
        if (char === '"') {
            if (inQuotes && line[i + 1] === '"') {
                current += '"';
                i += 1;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (char === delimiter && !inQuotes) {
            result.push(current.trim());
            current = '';
        } else {
            current += char;
        }
    }

    result.push(current.trim());
    return result;
};

const parseDelimited = (content, delimiter = ',') => {
    const lines = content
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);

    if (lines.length === 0) {
        return { headers: [], rows: [] };
    }

    const rawHeaders = parseDelimitedLine(lines[0], delimiter);
    const headers = rawHeaders.map(mapHeaderToField);
    const rows = lines.slice(1).map(line => parseDelimitedLine(line, delimiter));

    return { headers, rows };
};

const parseTags = (value) => {
    if (!value) return [];
    return value
        .split(/[,;|]/)
        .map(tag => tag.trim())
        .filter(Boolean);
};

const parseVariants = (value) => {
    if (!value) return [];
    return value
        .split(/[,;|]/)
        .map(variant => variant.trim())
        .filter(Boolean);
};

const parsePrice = (value) => {
    if (value === undefined || value === null || value === '') return null;
    const bengaliDigits = '০১২৩৪৫৬৭৮৯';
    const asciiValue = String(value).replace(/[০-৯]/g, (digit) => String(bengaliDigits.indexOf(digit)));
    const normalized = asciiValue.replace(/[^0-9.]/g, '');
    const parsed = Number.parseFloat(normalized);
    return Number.isFinite(parsed) ? parsed : null;
};

const calculateConfidence = (product) => {
    let score = 0.4;
    if (product.name) score += 0.2;
    if (product.price && product.price > 0) score += 0.2;
    if (product.sku) score += 0.1;
    if (product.category) score += 0.1;
    return Math.min(score, 0.99);
};

/**
 * Verify user has access to shop
 */
const verifyShopAccess = async (userId, shopId) => {
    const userShop = await UserShop.findOne({
        where: {
            user_id: userId,
            shop_id: shopId,
            is_active: true
        }
    });

    if (!userShop) {
        throw new AppError('You do not have access to this shop', HTTP_STATUS.FORBIDDEN);
    }

    return userShop;
};

/**
 * Create a new product
 * CRITICAL: Tracks usage for billing on successful creation
 */
const createProduct = async (userId, shopId, productData, requestId = null) => {
    const usageRequestId = requestId || crypto.randomUUID();
    const logger = createLogger(usageRequestId, shopId, userId);

    // The product body is not a variant write surface: relational rows are
    // managed exclusively through /api/product/:id/variants (B1, evidence 05
    // §5-6) so stable IDs, tenant stamping and the stock-coherence sync run
    // inside the engine's transaction. The legacy `variants` JSON blob below
    // stays writable but is NOT stock authority.
    if (Object.prototype.hasOwnProperty.call(productData || {}, 'product_variants')) {
        throw new AppError('Relational product variants are read-only', HTTP_STATUS.BAD_REQUEST, 'PRODUCT_VARIANTS_READ_ONLY');
    }

    // SECURITY: strip shop_id/id/timestamps from client input before they can
    // reach Product.create — see SERVER_OWNED_PRODUCT_FIELDS above.
    productData = stripServerOwnedFields(productData);
    if (productData.images !== undefined) {
        productData.images = Array.isArray(productData.images) ? productData.images : [];
        productData.image_url = productData.images[0] ?? null;
    }
    // PE-12a: products.aliases is NOT NULL JSONB (migration 20260522_002), so an
    // explicit null clear maps to [] here — same defensive shape as images.
    // Items are already trimmed/deduped by the validator.
    if (productData.aliases !== undefined) {
        productData.aliases = Array.isArray(productData.aliases) ? productData.aliases : [];
    }

    // Verify shop access
    await verifyShopAccess(userId, shopId);

    // Handle track_quantity: if not tracking, clear quantity
    if (productData.track_quantity === false) {
        productData.quantity = 0;
    }

    // Verify category exists if provided
    if (productData.category_id) {
        const category = await Category.findOne({
            where: {
                id: productData.category_id,
                shop_id: shopId
            }
        });

        if (!category) {
            throw new AppError('Category not found', HTTP_STATUS.NOT_FOUND);
        }
    }

    const transaction = await sequelize.transaction();
    try {
        // Create product within transaction.
        // shop_id is spread last so it always wins over any stray client value
        // that survives stripServerOwnedFields above (defense in depth).
        const product = await Product.create({
            ...productData,
            shop_id: shopId
        }, { transaction });

        // Product usage is part of the create transaction. Any tracking failure
        // must fail closed rather than commit an uncounted product.
        const usageResult = await subscriptionService.trackUsage(
            shopId,
            'products',
            1,
            usageRequestId, // Stable header key or generated request id for usage accounting
            {
                resourceId: product.id,
                productName: product.name,
                sku: product.sku
            },
            { transaction },
        );

        if (usageResult.isRetry) {
            const duplicateProductId = usageResult.usageEvent?.resource_id
                || usageResult.usageEvent?.resource_metadata?.resourceId;
            if (duplicateProductId) {
                const duplicateError = new AppError(
                    'Product creation was already completed for this request',
                    HTTP_STATUS.CONFLICT,
                    'PRODUCT_CREATE_ALREADY_PROCESSED',
                );
                duplicateError.productId = duplicateProductId;
                throw duplicateError;
            }
            throw new AppError(
                'Product usage was already tracked without a resource id',
                HTTP_STATUS.CONFLICT,
                'PRODUCT_CREATE_ALREADY_PROCESSED',
            );
        }

        // Load the authoritative response while persistence can still roll back.
        const createdProduct = await getProductById(product.id, userId, shopId, transaction);
        await transaction.commit();

        try {
            logger.logUsage('product_created', shopId, userId, {
                productId: product.id,
                productName: product.name,
                sku: product.sku,
                transactionId: usageResult?.transactionId ?? null,
                isRetry: usageResult?.isRetry ?? false,
            });
        } catch (logError) {
            logger.error('Failed to log product usage result', logError, { productId: product.id, severity: 'warning' });
        }

        // Queue async AI image processing (fire-and-forget, non-blocking).
        try {
            Promise.resolve(queueProductProcessing(product.id, shopId)).catch((processingError) => (
                moduleLogger.error('Product processing queue failed after create', processingError, { productId: product.id, shopId })
            ));
        } catch (processingError) {
            moduleLogger.error('Product processing queue failed after create', processingError, { productId: product.id, shopId });
        }
        return createdProduct;
    } catch (error) {
        try { await transaction.rollback(); } catch (_) { /* transaction already completed */ }
        if (error.code === 'PRODUCT_CREATE_ALREADY_PROCESSED' && error.productId) {
            return getProductById(error.productId, userId, shopId);
        }
        // Uploaded media belongs to the editor draft and must survive a failed
        // create so the merchant can retry. The orphan sweep removes abandoned
        // uploads that are never attached to a product.
        throw error;
    }
};

/**
 * Update a product
 */
const updateProduct = async (productId, userId, shopId, updateData) => {
    if (Object.prototype.hasOwnProperty.call(updateData || {}, 'product_variants')) {
        throw new AppError('Relational product variants are read-only', HTTP_STATUS.BAD_REQUEST, 'PRODUCT_VARIANTS_READ_ONLY');
    }
    // SECURITY: strip shop_id/id/timestamps from client input before they can
    // reach product.update — otherwise a client could move a product it owns
    // into a different shop, or overwrite its primary key, by including
    // shop_id/id in the PATCH body. See SERVER_OWNED_PRODUCT_FIELDS above.
    updateData = stripServerOwnedFields(updateData);
    if (updateData.images !== undefined) {
        updateData.images = Array.isArray(updateData.images) ? updateData.images : [];
        updateData.image_url = updateData.images[0] ?? null;
    }
    // PE-12a: aliases null clear → [] (NOT NULL JSONB column); see createProduct.
    if (updateData.aliases !== undefined) {
        updateData.aliases = Array.isArray(updateData.aliases) ? updateData.aliases : [];
    }

    // Verify shop access
    await verifyShopAccess(userId, shopId);

    // Find product
    const product = await Product.findOne({
        where: {
            id: productId,
            shop_id: shopId
        }
    });

    if (!product) {
        throw new AppError('Product not found', HTTP_STATUS.NOT_FOUND);
    }

    // Handle track_quantity: if not tracking, clear quantity
    if (updateData.track_quantity === false) {
        updateData.quantity = 0;
    }

    // Verify category exists if being updated
    if (updateData.category_id) {
        const category = await Category.findOne({
            where: {
                id: updateData.category_id,
                shop_id: shopId
            }
        });

        if (!category) {
            throw new AppError('Category not found', HTTP_STATUS.NOT_FOUND);
        }
    }

    // Phase 1 D4: stock-change audit instrumentation needs the pre-update
    // snapshot; captured here, used only AFTER the update persists.
    const previousStockSnapshot = {
        quantity: product.quantity,
        track_quantity: product.track_quantity,
    };
    // B4(d): activation transition needs the PRE-update state — product.update
    // below mutates the instance in place.
    const wasActive = product.is_active !== false;

    const previousMediaPaths = getProductMediaPaths(product.images, product.image_url, shopId);
    const nextMediaPaths = getProductMediaPaths(
        updateData.images !== undefined ? updateData.images : product.images,
        updateData.image_url !== undefined ? updateData.image_url : product.image_url,
        shopId
    );

    // Update product. If persistence fails, keep newly uploaded paths intact:
    // the editor retains them and retries with the same URLs. The orphan sweep
    // is responsible for uploads abandoned after the client draft is discarded.
    try {
        await product.update(updateData);
    } catch (error) {
        throw error;
    }

    // Phase 1 D4 (doc 05 §4): ADDITIVE best-effort audit when this update
    // touched stock (quantity/track_quantity or relational variants). Mirrors the
    // mobile vocabulary (PRODUCT_STOCK_UPDATED on resource 'product').
    // Observability only — an audit failure NEVER changes the update outcome
    // (required:false + try/catch; the update has already persisted here).
    // `variants` is the descriptive legacy JSON form; stock authority lives in
    // quantity/track_quantity and relational product_variants records.
    const stockFieldsChanged = ['quantity', 'track_quantity']
        .some((key) => Object.prototype.hasOwnProperty.call(updateData, key));
    if (stockFieldsChanged) {
        try {
            const AuditService = require('../audit/audit.service');
            await AuditService.logOperation({
                userId,
                shopId,
                action: 'PRODUCT_STOCK_UPDATED',
                resourceType: 'product',
                resourceId: product.id,
                metadata: {
                    source: 'WEB',
                    sku: product.sku ?? null,
                    previous_quantity: previousStockSnapshot.quantity ?? null,
                    next_quantity: product.quantity ?? null,
                    previous_track_quantity: previousStockSnapshot.track_quantity ?? null,
                    next_track_quantity: product.track_quantity ?? null,
                },
            }, { required: false }).catch(() => {});
        } catch (_) { /* audit is best-effort; the update already succeeded */ }
    }

    const removedMediaPaths = previousMediaPaths.filter((item) => !nextMediaPaths.includes(item));
    if (removedMediaPaths.length > 0) {
        setImmediate(() => removeUnreferencedProductMedia({
            shopId,
            images: removedMediaPaths,
        }).catch((err) => moduleLogger.error('Product media cleanup after update failed', err, { shopId, productId })));
    }

    const imagesChanged = updateData.images !== undefined || updateData.image_url !== undefined;
    const enrichInputChanged = AI_ENRICHMENT_INPUT_FIELDS
        .some((field) => Object.prototype.hasOwnProperty.call(updateData, field));
    const deactivated = updateData.is_active === false;
    const reactivated = updateData.is_active === true && !wasActive;

    if (deactivated) {
        // B4(d): embedProduct self-skips inactive rows, so WITHOUT an explicit
        // purge the last live vector doc keeps serving RAG/inbox matches for a
        // product the customer must no longer discover. deleteProduct already
        // uses this exact removal pair — reuse it, do not invent a new path.
        setImmediate(() => removeProductEmbedding(productId, shopId).catch(
            (err) => moduleLogger.error('Embedding removal after deactivation failed', err, { productId, shopId })
        ));
        setImmediate(() => removeClipIndex(productId, shopId).catch(
            (err) => moduleLogger.error('CLIP removal after deactivation failed', err, { productId, shopId })
        ));
    } else if (imagesChanged || enrichInputChanged) {
        // B4(a)/(f): image OR merchant-text edits re-run the full pipeline.
        // processProduct refreshes ai_* from CURRENT text and re-embeds inside
        // (with the version guard), so no separate embedProduct call here —
        // calling both would be the redundant-inference defect (e).
        queueProductProcessing(productId, shopId);
    } else if (reactivated) {
        // A previously-deactivated product has NO vector point (purged on
        // deactivation) — bring it back without re-inferring unchanged ai_*.
        setImmediate(() => embedProduct(productId, shopId).catch(
            (err) => moduleLogger.error('Re-embed after reactivation threw', err, { productId, shopId })
        ));
    }
    // B4(e): price/quantity/status-only edits change NO index text (neither
    // ai_* inputs nor buildEmbeddingText) — the pre-fix unconditional re-embed
    // rewrote a byte-identical doc at provider cost. Transactional readers
    // (budget filters, StockStatusGuard, checkout) read the LIVE products row,
    // so skipping index churn here cannot affect order correctness.

    // Fetch updated product with category
    return await getProductById(productId, userId, shopId);
};

// ══════════════════════════════════════════════════════════════════════════
// B1 (Batch 3 §6A) — AUTHORITATIVE MERCHANT VARIANT WRITE PATH
//
// Data authority contract (evidence 05_VARIANT_DATA_AUTHORITY.md):
//   • product_variants rows are the ONLY sellable-combination inventory; the
//     legacy products.variants JSON blob stays descriptive metadata and is
//     never auto-converted (founder §5).
//   • Stable IDs: rows are patched, never delete-recreated. Removal from the
//     desired set DEACTIVATES (is_active=false) — order_items.variant_id is
//     ON DELETE RESTRICT and historical orders must keep their references.
//   • All multi-row effects run inside ONE transaction holding a row lock on
//     the product, so concurrent saves cannot double-create combinations or
//     interleave the parent-quantity aggregate.
//   • Stock coherence (05 §5.7): for a TRACKED product, after any
//     stock-relevant variant write, products.quantity := SUM(active variant
//     quantities) (or 0 when no active rows remain — fail closed) and
//     products.in_stock follows the sum. This is exactly the predicate the
//     overview/exception D2 computation and the frontend sum views use, so
//     every reader agrees at write time. Untracked products are never touched.
// ══════════════════════════════════════════════════════════════════════════

const VARIANT_SCALAR_FIELDS = ['option_name', 'option_value', 'sku', 'price', 'compare_at_price', 'quantity', 'is_active', 'attributes'];
const VARIANT_IMAGE_ATTR_KEYS = ['image', 'image_url'];

const pickVariantScalars = (row) => {
    const out = {};
    for (const field of VARIANT_SCALAR_FIELDS) {
        out[field] = row[field] === undefined ? null : row[field];
    }
    if (typeof out.sku !== 'string' || !out.sku.trim()) out.sku = null;
    else out.sku = out.sku.trim();
    return out;
};

const normalizeVariantWrite = (raw = {}) => {
    const out = {};
    for (const field of VARIANT_SCALAR_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
        out[field] = raw[field];
    }
    if (typeof out.option_name === 'string') out.option_name = out.option_name.trim();
    if (typeof out.option_value === 'string') out.option_value = out.option_value.trim();
    if (typeof out.sku === 'string') out.sku = out.sku.trim() || null;
    if (out.sku === '') out.sku = null;
    if (out.attributes === undefined) delete out.attributes;
    if (out.attributes === null) out.attributes = {};
    return out;
};

// DECIMAL columns arrive from Postgres as strings; compare on normalized
// values so re-writing an unchanged price is a no-op (updated_at stays stable).
const variantScalarEqual = (field, a, b) => {
    const norm = (value) => {
        if (value === undefined || value === null || value === '') return null;
        if (field === 'quantity') return Number(value) || 0;
        if (field === 'price' || field === 'compare_at_price') return Number(value);
        if (field === 'is_active') return Boolean(value);
        if (field === 'attributes') return JSON.stringify(value ?? {});
        if (field === 'option_name' || field === 'option_value') return String(value).trim();
        return String(value);
    };
    const na = norm(a);
    const nb = norm(b);
    if (na === null || nb === null) return na === nb;
    if (field === 'price' || field === 'compare_at_price' || field === 'quantity') return Number(na) === Number(nb);
    return na === nb;
};

// Image fields inside attributes must never point at another tenant's private
// uploads or at inline data: blobs. Accepted forms (05 §5.5): an absolute
// http(s) URL, or a LOCAL path that passes this shop's own product-media
// prefix check (the same guard shape product-media.service.js applies to
// products.images).
const assertVariantAttributesTenantSafe = (attributes, shopId) => {
    if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return;
    for (const key of VARIANT_IMAGE_ATTR_KEYS) {
        const value = attributes[key];
        if (value === undefined || value === null) continue;
        if (typeof value !== 'string' || !value.trim()) {
            throw new AppError('Variant image must be an http(s) URL or an uploaded image from this shop', HTTP_STATUS.BAD_REQUEST, 'VALIDATION_ERROR');
        }
        let parsed = null;
        try { parsed = new URL(value); } catch (_) { /* relative/upload path */ }
        if (parsed) {
            if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
                throw new AppError('Variant image URL scheme is not allowed', HTTP_STATUS.BAD_REQUEST, 'VALIDATION_ERROR');
            }
            continue;
        }
        if (getProductMediaPaths([value], null, shopId).length === 1) continue;
        throw new AppError('Variant image must be an http(s) URL or an uploaded image from this shop', HTTP_STATUS.BAD_REQUEST, 'VALIDATION_ERROR');
    }
};

/**
 * THE variant write engine. desiredRows: [{ id?, ...scalars }].
 *  - entry.id present  → patch that row (unknown/foreign id → 404; this also
 *    rejects another product's variant id, because the row must exist in this
 *    product's own set).
 *  - entry.id absent   → create.
 *  - existing ACTIVE row not covered → deactivated when deactivateMissing
 *    (PUT full-set sync); single-op routes pass false so a row created by a
 *    concurrent request is never silently deactivated.
 *  - existing INACTIVE row not covered → left alone (IDs are never resurrected
 *    or removed implicitly).
 */
const applyVariantSync = async (userId, shopId, productId, desiredRows = [], { deactivateMissing = true } = {}) => {
    await verifyShopAccess(userId, shopId);

    const transaction = await sequelize.transaction();
    let outcome;
    try {
        const product = await Product.findOne({
            where: { id: productId, shop_id: shopId },
            transaction,
            ...(transaction.LOCK?.UPDATE ? { lock: transaction.LOCK.UPDATE } : {}),
        });
        if (!product) throw new AppError('Product not found', HTTP_STATUS.NOT_FOUND);

        // Captured BEFORE any product.update in this transaction.
        const previousQuantity = Number(product.quantity);

        const existing = await ProductVariant.findAll({
            where: { product_id: product.id },
            transaction,
            order: [['created_at', 'ASC'], ['id', 'ASC']],
        });
        const byId = new Map(existing.map((row) => [String(row.id), row]));

        const entries = [];           // { row?, next, isCreate, isDeactivate }
        const covered = new Set();

        for (const raw of desiredRows) {
            if (raw && raw.id) {
                const key = String(raw.id);
                if (covered.has(key)) {
                    throw new AppError('Duplicate variant id in payload', HTTP_STATUS.BAD_REQUEST, 'VALIDATION_ERROR');
                }
                const row = byId.get(key);
                if (!row) throw new AppError('Product variant not found', HTTP_STATUS.NOT_FOUND);
                covered.add(key);
                const desired = normalizeVariantWrite(raw);
                for (const field of VARIANT_IMAGE_ATTR_KEYS) {
                    if (desired.attributes && desired.attributes[field] !== undefined) {
                        assertVariantAttributesTenantSafe({ [field]: desired.attributes[field] }, shopId);
                    }
                }
                entries.push({ row, next: { ...pickVariantScalars(row), ...desired }, isCreate: false });
            } else {
                const desired = normalizeVariantWrite(raw || {});
                assertVariantAttributesTenantSafe(desired.attributes, shopId);
                if (!desired.option_name || !desired.option_value) {
                    throw new AppError('Variant option name and value are required', HTTP_STATUS.BAD_REQUEST, 'VALIDATION_ERROR');
                }
                entries.push({
                    next: {
                        option_name: desired.option_name,
                        option_value: desired.option_value,
                        sku: desired.sku ?? null,
                        price: desired.price ?? null,
                        compare_at_price: desired.compare_at_price ?? null,
                        quantity: desired.quantity ?? 0,
                        is_active: desired.is_active ?? true,
                        attributes: desired.attributes ?? {},
                    },
                    isCreate: true,
                });
            }
        }

        for (const row of existing) {
            if (covered.has(String(row.id))) continue;
            const current = pickVariantScalars(row);
            if (deactivateMissing && current.is_active !== false) {
                entries.push({ row, next: { ...current, is_active: false }, isCreate: false, isDeactivate: true });
            } else {
                entries.push({ row, next: current, isCreate: false, isNoop: true });
            }
        }

        // ── Invariants over the FINAL state ───────────────────────────────
        // eslint-disable-next-line global-require
        const MAX_ACTIVE = require('./product.validator').variantLimits.MAX_VARIANTS_PER_PRODUCT;
        const activeEntries = entries.filter((e) => e.next.is_active !== false);
        if (activeEntries.length > MAX_ACTIVE) {
            throw new AppError(
                `A product supports at most ${MAX_ACTIVE} active variants`,
                HTTP_STATUS.CONFLICT, 'PRODUCT_VARIANT_LIMIT',
            );
        }
        const optionKeys = new Set();
        for (const entry of activeEntries) {
            const key = `${String(entry.next.option_name).toLowerCase()}|${String(entry.next.option_value).toLowerCase()}`;
            if (optionKeys.has(key)) {
                throw new AppError(
                    'This option combination already exists for the product',
                    HTTP_STATUS.CONFLICT, 'PRODUCT_VARIANT_DUPLICATE_OPTION',
                );
            }
            optionKeys.add(key);
        }
        // SKU uniqueness spans ALL rows (active + inactive): the partial
        // unique index idx_pv_product_sku only excludes NULL, so an inactive
        // row still holds its SKU (05 §1).
        const skuOwners = new Set();
        for (const entry of entries) {
            const sku = entry.next.sku;
            if (!sku) continue;
            if (skuOwners.has(sku)) {
                throw new AppError(
                    'Another variant already uses this SKU',
                    HTTP_STATUS.CONFLICT, 'PRODUCT_VARIANT_SKU_CONFLICT',
                );
            }
            skuOwners.add(sku);
        }

        // ── Writes ────────────────────────────────────────────────────────
        const created = [];
        const updated = [];
        const deactivated = [];
        let stockTouched = false;

        for (const entry of entries) {
            if (entry.isNoop) continue;
            if (entry.isCreate) {
                const row = await ProductVariant.create(
                    { ...entry.next, product_id: product.id, shop_id: product.shop_id },
                    { transaction },
                );
                created.push(String(row.id));
                stockTouched = true;
                continue;
            }
            const changes = {};
            for (const field of VARIANT_SCALAR_FIELDS) {
                if (!variantScalarEqual(field, entry.row[field], entry.next[field])) {
                    changes[field] = entry.next[field];
                }
            }
            if (Object.keys(changes).length === 0) continue;
            if (Object.prototype.hasOwnProperty.call(changes, 'quantity')
                || Object.prototype.hasOwnProperty.call(changes, 'is_active')) {
                stockTouched = true;
            }
            await entry.row.update(changes, { transaction });
            if (entry.isDeactivate) deactivated.push(String(entry.row.id));
            else updated.push(String(entry.row.id));
        }

        // ── Stock coherence (05 §5.7) ─────────────────────────────────────
        let quantitySynced = null;
        if (product.track_quantity === true && stockTouched) {
            const finalActive = entries
                .filter((e) => e.next.is_active !== false)
                .map((e) => Number(e.next.quantity) || 0);
            const nextQuantity = finalActive.length > 0
                ? finalActive.reduce((sum, value) => sum + value, 0)
                : 0;
            const currentQuantity = Number(product.quantity) || 0;
            const currentInStock = Boolean(product.in_stock);
            if (currentQuantity !== nextQuantity || currentInStock !== (nextQuantity > 0)) {
                await product.update({ quantity: nextQuantity, in_stock: nextQuantity > 0 }, { transaction });
                quantitySynced = nextQuantity;
            }
        }

        const finalRows = await ProductVariant.findAll({
            where: { product_id: product.id },
            transaction,
            order: [['created_at', 'ASC'], ['id', 'ASC']],
        });

        outcome = {
            product_id: String(product.id),
            variants: finalRows.map((row) => row.toJSON()),
            created,
            updated,
            deactivated,
            // The instance already carries post-update values (product.update
            // mutates it), so no re-read is needed inside the transaction.
            product_quantity: Number(product.quantity) || 0,
            product_in_stock: Boolean(product.in_stock),
            previous_quantity: Number.isFinite(previousQuantity) ? previousQuantity : null,
            stock_synced: quantitySynced,
            track_quantity: product.track_quantity === true,
        };
        await transaction.commit();
    } catch (error) {
        try { await transaction.rollback(); } catch (_) { /* already completed */ }
        if (error?.name === 'SequelizeUniqueConstraintError') {
            throw new AppError('Another variant already uses this SKU', HTTP_STATUS.CONFLICT, 'PRODUCT_VARIANT_SKU_CONFLICT');
        }
        throw error;
    }

    // ── Post-commit side effects — best-effort, never change the outcome ──
    if (outcome.stock_synced !== null) {
        try {
            // Lazy require mirrors the audit pattern below (unit suites do not
            // boot Redis).
            // eslint-disable-next-line global-require
            const { invalidate } = require('./stock-status-guard.service');
            Promise.resolve(invalidate(shopId, outcome.product_id)).catch(() => {});
        } catch (_) { /* cache stays TTL-bounded even if the guard is absent */ }
    }

    const wroteAnything = outcome.created.length > 0 || outcome.updated.length > 0 || outcome.deactivated.length > 0;
    if (!wroteAnything) return outcome;

    try {
        const AuditService = require('../audit/audit.service');
        await AuditService.logOperation({
            userId,
            shopId,
            action: 'PRODUCT_VARIANTS_UPDATED',
            resourceType: 'product',
            resourceId: outcome.product_id,
            metadata: {
                source: 'WEB',
                created_variant_ids: outcome.created,
                updated_variant_ids: outcome.updated,
                deactivated_variant_ids: outcome.deactivated,
                previous_quantity: outcome.previous_quantity,
                next_quantity: outcome.product_quantity,
                stock_synced: outcome.stock_synced,
            },
        }, { required: false }).catch(() => {});
    } catch (_) { /* audit is best-effort; the write already succeeded */ }

    return outcome;
};

const listVariants = async (productId, userId, shopId) => {
    await verifyShopAccess(userId, shopId);
    const product = await Product.findOne({ where: { id: productId, shop_id: shopId }, attributes: ['id'] });
    if (!product) throw new AppError('Product not found', HTTP_STATUS.NOT_FOUND);
    const rows = await ProductVariant.findAll({
        where: { product_id: product.id },
        order: [['created_at', 'ASC'], ['id', 'ASC']],
    });
    return { product_id: String(product.id), variants: rows.map((row) => row.toJSON()) };
};

const createVariant = async (productId, userId, shopId, variantData) => {
    const outcome = await applyVariantSync(userId, shopId, productId, [variantData], { deactivateMissing: false });
    const createdId = outcome.created[outcome.created.length - 1];
    const variant = outcome.variants.find((row) => String(row.id) === String(createdId));
    if (!variant) throw new AppError('Variant creation failed', HTTP_STATUS.INTERNAL_SERVER_ERROR);
    return variant;
};

const updateVariant = async (productId, variantId, userId, shopId, patchData) => {
    const outcome = await applyVariantSync(
        userId, shopId, productId, [{ id: variantId, ...patchData }], { deactivateMissing: false },
    );
    return outcome.variants.find((row) => String(row.id) === String(variantId));
};

// DEACTIVATE, never hard-delete: order_items.variant_id → product_variants(id)
// ON DELETE RESTRICT + historical order references (05 §5.2).
const deactivateVariant = async (productId, variantId, userId, shopId) => {
    const outcome = await applyVariantSync(
        userId, shopId, productId, [{ id: variantId, is_active: false }], { deactivateMissing: false },
    );
    const variant = outcome.variants.find((row) => String(row.id) === String(variantId));
    return {
        variant,
        deactivated: outcome.deactivated.includes(String(variantId)) || outcome.updated.includes(String(variantId)),
        product_quantity: outcome.product_quantity,
        product_in_stock: outcome.product_in_stock,
    };
};

// PUT /:id/variants entry — AUTHORITATIVE FULL-SET sync: the payload IS the
// complete desired set, so any active row the editor did not send is
// deactivated (never deleted — historical order refs stay resolvable).
// Concurrency semantics (review 08 P3-1 / register 08C R-4): a stale editor PUT
// can deactivate a row a second concurrent session created after the editor
// seeded. Accepted design for this RC: the Products editor re-fetches on every
// mount and re-adopts server ids from each response, so the window is one
// editor-open; single-op routes pass deactivateMissing:false. Optimistic
// concurrency (updated_at token / If-Match) is a later, bounded follow-up —
// surfacing this in merchant-facing notes is part of the UAT checklist.
const syncVariants = async (productId, userId, shopId, desiredRows) =>
    applyVariantSync(userId, shopId, productId, desiredRows, { deactivateMissing: true });

/**
 * Delete a product
 */
const deleteProduct = async (productId, userId, shopId) => {
    // Verify shop access
    await verifyShopAccess(userId, shopId);

    // Find product
    const product = await Product.findOne({
        where: {
            id: productId,
            shop_id: shopId
        }
    });

    if (!product) {
        throw new AppError('Product not found', HTTP_STATUS.NOT_FOUND);
    }

    const mediaPaths = getProductMediaPaths(product.images, product.image_url, shopId);

    // Delete product
    await product.destroy();

    if (mediaPaths.length > 0) {
        await removeUnreferencedProductMedia({ shopId, images: mediaPaths });
    }

    // Remove from vector store and CLIP cache (fire-and-forget)
    setImmediate(() => removeProductEmbedding(productId, shopId));
    setImmediate(() => removeClipIndex(productId, shopId));

    return { message: 'Product deleted successfully' };
};

/**
 * Get a single product by ID
 */
const getProductById = async (productId, userId, shopId, transaction = null) => {
    // Verify shop access
    await verifyShopAccess(userId, shopId);

    const query = {
        where: {
            id: productId,
            shop_id: shopId
        },
        // Bug #5: include relational variants instead of relying on JSON blob
        include: [
            {
                model: Category,
                as: 'category_ref',
                attributes: ['id', 'name']
            },
            {
                model: ProductVariant,
                as: 'product_variants',
                where: { is_active: true },
                required: false,
                order: [['created_at', 'ASC']]
            }
        ]
    };
    if (transaction) query.transaction = transaction;
    const product = await Product.findOne(query);

    if (!product) {
        throw new AppError('Product not found', HTTP_STATUS.NOT_FOUND);
    }

    const productData = product.toJSON ? product.toJSON() : product;
    return productData;
};

/**
 * List all products for a shop with filters
 */
const listProducts = async (userId, shopId, filters = {}) => {
    // Verify shop access
    await verifyShopAccess(userId, shopId);

    // Build where clause
    const whereClause = {
        shop_id: shopId
    };

    // Add search filter (search in name, description, and SKU)
    if (filters.search) {
        whereClause[Op.or] = [
            { name: { [Op.iLike]: `%${filters.search}%` } },
            { description: { [Op.iLike]: `%${filters.search}%` } },
            { sku: { [Op.iLike]: `%${filters.search}%` } }
        ];
    }

    // Add category filter
    if (filters.category_id) {
        whereClause.category_id = filters.category_id;
    }

    // Add status filter
    if (filters.is_active !== undefined) {
        whereClause.is_active = filters.is_active;
    }

    // Add price range filter
    if (filters.min_price !== undefined || filters.max_price !== undefined) {
        whereClause.price = {};

        if (filters.min_price !== undefined) {
            whereClause.price[Op.gte] = filters.min_price;
        }

        if (filters.max_price !== undefined) {
            whereClause.price[Op.lte] = filters.max_price;
        }
    }

    // Get all products with filters
    // Bug #5: also include relational variants
    const products = await Product.findAll({
        where: whereClause,
        include: [
            {
                model: Category,
                as: 'category_ref',
                attributes: ['id', 'name']
            },
            {
                model: ProductVariant,
                as: 'product_variants',
                where: { is_active: true },
                required: false
            }
        ],
        order: [
            ['created_at', 'DESC']
        ]
    });

    // Map products to include category name and status string
    const mappedProducts = products.map(product => {
        const productData = product.toJSON();
        return {
            ...productData,
            category: productData.category_ref?.name || null,
            status: productData.is_active ? 'active' : 'inactive'
        };
    });

    return mappedProducts;
};

/**
 * V2: Search products with filters
 */
const searchProducts = async (userId, shopId, payload = {}) => {
    await verifyShopAccess(userId, shopId);

    const whereClause = {
        shop_id: shopId
    };

    if (payload.query) {
        whereClause[Op.or] = [
            { name: { [Op.iLike]: `%${payload.query}%` } },
            { description: { [Op.iLike]: `%${payload.query}%` } },
            { category: { [Op.iLike]: `%${payload.query}%` } }
        ];
    }

    if (payload.filters) {
        const { category, min_price, max_price, in_stock } = payload.filters;
        if (category) {
            whereClause.category = category;
        }
        if (in_stock !== undefined) {
            whereClause.in_stock = in_stock;
        }
        if (min_price !== undefined || max_price !== undefined) {
            whereClause.price = {};
            if (min_price !== undefined) {
                whereClause.price[Op.gte] = min_price;
            }
            if (max_price !== undefined) {
                whereClause.price[Op.lte] = max_price;
            }
        }
    }

    const limit = Number(payload.limit || 10);

    const products = await Product.findAll({
        where: whereClause,
        order: [['created_at', 'DESC']],
        limit
    });

    return products;
};

/**
 * Detects the delimiter based on filename and content type
 * @param {string} filename - Name of the uploaded file
 * @param {string} contentType - MIME type of the content
 * @returns {string} The detected delimiter (tab or comma)
 */
const detectDelimiter = (filename, contentType) => {
    const lowerName = filename.toLowerCase();
    const isTsv = lowerName.endsWith('.tsv') || contentType === 'text/tab-separated-values';
    return isTsv ? '\t' : ',';
};

/**
 * Validates that required columns are present in the headers
 * @param {string[]} headers - Array of column headers
 * @throws {AppError} If required columns are missing
 */
const validateRequiredColumns = (headers) => {
    const mappedFields = headers.filter(Boolean);

    if (!mappedFields.includes('name')) {
        throw new AppError(
            'CSV is missing a required "name" column. Accepted aliases: name, product, product_name, title.',
            HTTP_STATUS.BAD_REQUEST
        );
    }

    if (!mappedFields.includes('price')) {
        throw new AppError(
            'CSV is missing a required "price" column. Accepted aliases: price, unit_price, selling_price, sale_price.',
            HTTP_STATUS.BAD_REQUEST
        );
    }
};

/**
 * Creates an empty product object with default values
 * @returns {Object} Empty product object
 */
const createEmptyProduct = () => ({
    id: crypto.randomUUID(),
    name: null,
    sku: null,
    price: null,
    category: null,
    description: null,
    tags: [],
    variants: [],
    quantity: null,
    brand: null,
    weight: null,
    weight_unit: null
});

/**
 * Applies a single field value to a product object
 * @param {Object} product - Product object to update
 * @param {string} field - Field name
 * @param {*} value - Field value
 */
const applyFieldValue = (product, field, value) => {
    if (value === undefined || value === null || value === '') return;

    const fieldParsers = {
        tags: parseTags,
        variants: parseVariants,
        price: parsePrice,
        weight: parsePrice,
        quantity: (v) => Number.parseInt(String(v), 10),
        weight_unit: (v) => String(v).trim().toLowerCase(),
        default: (v) => String(v).trim()
    };

    const parser = fieldParsers[field] || fieldParsers.default;
    product[field] = parser(value);
};

/**
 * Validates a single product row
 * @param {Object} product - Product to validate
 * @param {number} rowIndex - Row index for error reporting
 * @returns {Object|null} Error object if invalid, null if valid
 */
const validateProductRow = (product, rowIndex) => {
    if (!product.name) {
        return { row: rowIndex, error: 'Missing product name' };
    }

    if (product.price !== null && (product.price < 0 || !Number.isFinite(product.price))) {
        return { row: rowIndex, error: `Invalid price "${product.price}" — must be a positive number` };
    }

    return null;
};

/**
 * Builds a product object from a row of data
 * @param {string[]} row - Row data array
 * @param {string[]} headers - Column headers
 * @returns {Object} Built product object
 */
const buildProductFromRow = (row, headers) => {
    const product = createEmptyProduct();

    headers.forEach((field, index) => {
        if (!field) return;
        applyFieldValue(product, field, row[index]);
    });

    return product;
};

/**
 * Creates a processed product with metadata
 * @param {Object} product - Base product object
 * @returns {Object} Product with metadata
 */
const createProcessedProduct = (product) => ({
    ...product,
    status: 'pending',
    ai_generated: true,
    confidence: calculateConfidence(product),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
});

/**
 * Extract products from uploaded content without persisting
 * Refactored to reduce complexity - orchestration only
 */
const extractProductsFromContent = async (userId, shopId, payload) => {
    await verifyShopAccess(userId, shopId);

    const { content, filename = '', content_type = '' } = payload;
    const delimiter = detectDelimiter(filename, content_type);

    if (!content) {
        throw new AppError('Unsupported or empty content for extraction.', HTTP_STATUS.BAD_REQUEST);
    }

    const { headers, rows } = parseDelimited(content, delimiter);
    if (headers.length === 0 || rows.length === 0) {
        throw new AppError('No tabular data found in the uploaded file.', HTTP_STATUS.BAD_REQUEST);
    }

    validateRequiredColumns(headers);

    const products = [];
    let skipped = 0;
    const rowErrors = [];
    const limitedRows = rows.slice(0, MAX_EXTRACT_ROWS);

    for (const row of limitedRows) {
        const rowIndex = limitedRows.indexOf(row) + 2; // +1 header, +1 for 1-based display
        const product = buildProductFromRow(row, headers);

        const error = validateProductRow(product, rowIndex);
        if (error) {
            skipped += 1;
            rowErrors.push(error);
            continue;
        }

        products.push(createProcessedProduct(product));
    }

    return {
        products,
        stats: {
            total: rows.length,
            parsed: products.length,
            skipped,
            rowErrors: rowErrors.length > 0 ? rowErrors : undefined
        }
    };
};

/**
 * B4: Bulk update products — price, status, is_active.
 * Only updates products belonging to the given shopId.
 *
 * @param {string} shopId
 * @param {string[]} productIds
 * @param {object} updates - may contain: price, status, is_active
 * @returns {{ updated: number }}
 */
const bulkUpdateProducts = async (shopId, productIds, updates) => {
    if (!Array.isArray(productIds) || productIds.length === 0) {
        throw new AppError('productIds must be a non-empty array', HTTP_STATUS.BAD_REQUEST);
    }

    const ALLOWED_FIELDS = ['price', 'status', 'is_active'];
    const safeUpdates = {};
    for (const field of ALLOWED_FIELDS) {
        if (updates[field] !== undefined) {
            safeUpdates[field] = updates[field];
        }
    }

    if (Object.keys(safeUpdates).length === 0) {
        throw new AppError('No valid update fields provided. Allowed: price, status, is_active', HTTP_STATUS.BAD_REQUEST);
    }

    const [updatedCount] = await Product.update(safeUpdates, {
        where: {
            id: { [Op.in]: productIds },
            shop_id: shopId
        }
    });

    // B4(d)/(e): the bulk surface only accepts price/status/is_active. Price
    // and status appear in NEITHER the embedding text nor the ai_* inputs —
    // the pre-fix per-id re-embed loop rewrote byte-identical docs for a pure
    // price change (redundant inference). is_active is the ONLY field here
    // with an index consequence: deactivation must PURGE (embedProduct
    // self-skips inactive rows, so re-embedding leaves the dead doc serving
    // matches), activation must restore the doc.
    if (updatedCount > 0) {
        if (safeUpdates.is_active === false) {
            setImmediate(async () => {
                for (const productId of productIds) {
                    await Promise.resolve(removeProductEmbedding(productId, shopId)).catch(
                        (err) => moduleLogger.error('Bulk deactivation embedding removal failed', err, { productId, shopId })
                    );
                    await Promise.resolve(removeClipIndex(productId, shopId)).catch(
                        (err) => moduleLogger.error('Bulk deactivation CLIP removal failed', err, { productId, shopId })
                    );
                }
            });
        } else if (safeUpdates.is_active === true) {
            setImmediate(async () => {
                for (const productId of productIds) {
                    await Promise.resolve(embedProduct(productId, shopId)).catch(
                        (err) => moduleLogger.error('Bulk re-embed threw', err, { productId, shopId })
                    );
                }
            });
        }
    }

    return { updated: updatedCount };
};

module.exports = {
    createProduct,
    updateProduct,
    deleteProduct,
    getProductById,
    listProducts,
    searchProducts,
    verifyShopAccess,
    extractProductsFromContent,
    bulkUpdateProducts,
    // B1 authoritative variant write path (evidence 05 §6)
    listVariants,
    createVariant,
    updateVariant,
    deactivateVariant,
    syncVariants,
};
