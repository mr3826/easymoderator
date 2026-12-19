/**
 * Product Search Service
 *
 * Searches products using AI-extracted attributes and returns LIVE product
 * data from the DB. This is the grounding layer — ensures the chatbot
 * never hallucinates stale prices, stock, or sizes.
 *
 * Called by: intent-router when customer sends a product image.
 */

const { sequelize } = require('../../utils/database/database-setup');
const { QueryTypes } = require('sequelize');

const PRODUCT_VARIANT_LATERAL_JOIN = `
    LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object(
            'id', v.id,
            'option_name', v.option_name,
            'option_value', v.option_value,
            'price', v.price,
            'quantity', v.quantity,
            'is_active', v.is_active,
            'attributes', v.attributes
        ) ORDER BY v.option_name, v.option_value) AS product_variants
        FROM product_variants v
        WHERE v.product_id = p.id AND v.is_active = true
    ) product_variant_records ON TRUE`;

/**
 * Builds full-text search query from all available signals
 * @param {Object} params - Search parameters
 * @returns {string} Sanitized tsquery string
 */
const buildSearchQuery = ({ query, category, color, material, tags = [] }) => {
    const searchTerms = [query, category, color, material, ...(tags || [])].filter(Boolean);
    return searchTerms
        // WS-A3 (2026-12-08): punctuation is a word BOUNDARY, not glue. The old
        // rule DELETED every non-alphanumeric char, so "হুডি-র" fused into
        // "হুডির" — a tsquery lexeme no catalog row stores — and "hi,saree"
        // would fuse across the comma too. Replacing with a space keeps each
        // real word intact for the OR tsquery; sanitizeTsQuery then drops the
        // 1-char connective fragment ("র") on its length filter.
        .map(t => t.toLowerCase().replace(/[^a-z0-9\u0980-\u09FF\s]/g, ' ').trim())
        .filter(Boolean)
        .join(' | ');  // OR semantics — match any term
};

/**
 * Checks if search has meaningful attributes
 * @param {string} tsQuery - Built search query
 * @param {string} category - Category filter
 * @param {string} color - Color filter
 * @returns {boolean} True if search has no useful attributes
 */
const hasNoSearchAttributes = (tsQuery, category, color) => !tsQuery && !category && !color;

/**
 * A price bound is only usable as a finite non-negative number. Anything else
 * (null/undefined/''/NaN/Infinity/negatives/garbage strings) becomes null,
 * which the SQL gates read as "not constrained" — the fail-open path.
 */
const toPriceBound = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, ''));
    return Number.isFinite(n) && n >= 0 ? n : null;
};

/**
 * Merchant-defined attributes (ai_attributes JSON) containment filter.
 * Values are sanitised to lowercase safe tokens and serialised to JSON — they
 * reach Postgres ONLY as a quoted replacement string cast to jsonb in the SQL,
 * never interpolated. '{}' is the inert sentinel: it is always valid JSON so
 * the CAST can never error, and the gated clauses stay inactive on it.
 */
const buildAttributesJsonFilter = (attributes) => {
    if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return '{}';
    const clean = {};
    for (const [rawKey, rawValue] of Object.entries(attributes)) {
        const key = String(rawKey).trim().toLowerCase();
        const value = typeof rawValue === 'string' ? rawValue.trim().toLowerCase() : '';
        if (!key || !value) continue;
        if (!/^[a-z0-9_ -]{1,40}$/.test(key) || !/^[a-z0-9 _-]{1,60}$/.test(value)) continue;
        clean[key] = value;
    }
    return Object.keys(clean).length ? JSON.stringify(clean) : '{}';
};

/**
 * Builds SQL query replacements object
 * @param {Object} params - Search parameters
 * @param {string} tsQuery - Built search query
 * @returns {Object} Query replacements
 */
const buildQueryReplacements = ({ shopId, category, color, material, limit, minPrice, maxPrice, attributes }, tsQuery) => ({
    shopId,
    category: category || '',
    color: color || '',
    material: material || '',
    categoryWild: `%${category || ''}%`,
    colorWild: `%${color || ''}%`,
    materialWild: `%${material || ''}%`,
    // PE-02 budget bounds. null means "not constrained"; the SQL gates on
    // IS NULL so an absent bound is exactly the pre-PE-02 behaviour.
    minPrice: toPriceBound(minPrice),
    maxPrice: toPriceBound(maxPrice),
    // PE-02 merchant-attribute containment (ai_attributes JSON).
    attributesJson: buildAttributesJsonFilter(attributes),
    tsQuery,
    tsQuerySafe: sanitizeTsQuery(tsQuery),
    limit
});

/**
 * Gets the search SQL query string
 * @returns {string} SQL query
 */
const getSearchSql = () => `
    SELECT
        p.id,
        p.shop_id,
        p.name,
        p.name_bn,
        p.category,
        p.price,
        p.compare_at_price,
        p.quantity,
        p.track_quantity,
        p.in_stock,
        p.allow_backorder,
        p.is_active,
        p.variants,
        p.images,
        p.image_url,
        p.tags,
        p.aliases,
        p.brand,
        p.description,
        p.ai_description,
        p.ai_tags,
        p.ai_category,
        p.ai_color_primary,
        p.ai_material,
        p.ai_attributes,
        product_variant_records.product_variants,
        -- relevance score
        (
            CASE WHEN p.ai_category ILIKE :category THEN 4 ELSE 0 END +
            CASE WHEN p.ai_color_primary ILIKE :color THEN 3 ELSE 0 END +
            CASE WHEN p.ai_material ILIKE :material THEN 2 ELSE 0 END +
            CASE WHEN :attributesJson != '{}' AND CAST(lower(p.ai_attributes::text) AS jsonb)
                      @> CAST(:attributesJson AS jsonb) THEN 1 ELSE 0 END +
            CASE WHEN :tsQuery != '' THEN
                ts_rank(
                    to_tsvector('english',
                        coalesce(p.name,'') || ' ' ||
                        coalesce(p.name_bn,'') || ' ' ||
                        coalesce(p.ai_search_text,'') || ' ' ||
                        coalesce(p.ai_category,'') || ' ' ||
                        coalesce(p.ai_color_primary,'') || ' ' ||
                        coalesce(p.ai_material,'') || ' ' ||
                        coalesce(p.category,'')
                    ),
                    to_tsquery('english', :tsQuerySafe)
                ) * 10
            ELSE 0 END
        ) AS relevance
    FROM products p
    ${PRODUCT_VARIANT_LATERAL_JOIN}
    WHERE
        p.shop_id = :shopId
        AND p.deleted_at IS NULL
        AND p.is_active = true
        AND (
            -- Each attribute filter MUST be gated on the attribute being present.
            -- An absent filter becomes the wildcard '%%' (see buildQueryReplacements),
            -- and 'anything' ILIKE '%%' is TRUE — so an ungated clause turned this
            -- WHERE into a tautology and every free-text query matched the whole
            -- catalogue. The chatbot then injected 5 arbitrary products as
            -- "RELEVANT SHOP PRODUCTS ... use ONLY these facts", which is exactly
            -- the wrong-price hallucination the grounding block exists to prevent.
            (:category != '' AND p.ai_category ILIKE :categoryWild)
            OR (:color != '' AND p.ai_color_primary ILIKE :colorWild)
            OR (:material != '' AND p.ai_material ILIKE :materialWild)
            OR (:category != '' AND p.category ILIKE :categoryWild)
            OR (:attributesJson != '{}' AND CAST(lower(p.ai_attributes::text) AS jsonb)
                      @> CAST(:attributesJson AS jsonb))
            OR (
                :tsQuery != '' AND
                to_tsvector('english',
                    coalesce(p.name,'') || ' ' ||
                    coalesce(p.name_bn,'') || ' ' ||
                    coalesce(p.ai_search_text,'') || ' ' ||
                    coalesce(p.ai_category,'') || ' ' ||
                    coalesce(p.ai_color_primary,'') || ' ' ||
                    coalesce(p.ai_material,'') || ' ' ||
                    coalesce(p.category,'')
                ) @@ to_tsquery('english', :tsQuerySafe)
            )
        )
        -- PE-02 budget bounds (AND, unlike the identity clauses above). These
        -- are NULL-gated, never wildcard-gated: an absent bound is literally
        -- NULL IS NULL -> TRUE and the row set is unchanged. A present bound
        -- excludes rows outside the range BEFORE the evidence layer sees them,
        -- so an over-budget product can never land in the VERIFIED set; with
        -- the constraint applied, a catalog that only sells above the budget
        -- legitimately resolves to NOT_FOUND instead of a top-5 dump.
        -- (Rows with no recorded price are excluded when a bound is present —
        -- an unknown price cannot be certified within budget.)
        AND (:minPrice IS NULL OR p.price >= :minPrice)
        AND (:maxPrice IS NULL OR p.price <= :maxPrice)
    ORDER BY relevance DESC, p.quantity DESC, p.created_at DESC
    LIMIT :limit
`;

/**
 * Search products for a shop using vision-extracted attributes.
 * Refactored to reduce complexity - orchestration only.
 *
 * @param {object} params
 * @param {string} params.shopId
 * @param {string} [params.category]      - e.g. "saree"
 * @param {string} [params.color]         - e.g. "blue"
 * @param {string} [params.material]      - e.g. "cotton"
 * @param {string} [params.query]         - free-text search query
 * @param {string[]} [params.tags]        - extracted tags
 * @param {number} [params.limit]         - max results (default 5)
 * @param {number|string|null} [params.minPrice] - PE-02 lower price bound (taka)
 * @param {number|string|null} [params.maxPrice] - PE-02 upper price bound (taka)
 * @param {Object} [params.attributes]    - PE-02 merchant-attribute containment,
 *                                          e.g. { style: "handloom" }
 * @returns {Promise<ProductResult[]>}
 */
const searchByAttributes = async (params) => {
    const { shopId, category, color, limit = 5, throwOnError = false, minPrice, maxPrice } = params;

    const tsQuery = buildSearchQuery(params);

    if (hasNoSearchAttributes(tsQuery, category, color)) {
        // Even the top-N dump honours a stated budget: dumping an expensive
        // product into the prompt for a customer who asked to stay under a
        // limit is the misleading answer PE-02 exists to stop.
        return fallbackSearch(shopId, limit, { throwOnError, minPrice, maxPrice });
    }

    const results = await sequelize.query(
        getSearchSql(),
        {
            replacements: buildQueryReplacements(params, tsQuery),
            type: QueryTypes.SELECT
        }
    ).catch(err => {
        console.error('[ProductSearch] Query error:', err.message);
        if (throwOnError) throw err;
        return [];
    });

    return results.map(formatProduct);
};

/**
 * Get a specific product by ID with live data (for order session validation).
 */
const getProductLive = async (productId, shopId) => {
    const results = await sequelize.query(`
        SELECT p.id, p.shop_id, p.name, p.name_bn, p.price, p.compare_at_price,
               p.quantity, p.track_quantity, p.in_stock, p.allow_backorder, p.is_active, p.variants,
               p.images, p.image_url, p.category, p.aliases, p.ai_category,
               product_variant_records.product_variants
        FROM products p
        ${PRODUCT_VARIANT_LATERAL_JOIN}
        WHERE p.id = :productId AND p.shop_id = :shopId AND p.deleted_at IS NULL
        LIMIT 1
    `, {
        replacements: { productId, shopId },
        type: QueryTypes.SELECT
    });
    return results[0] ? formatProduct(results[0]) : null;
};

const toFiniteNumber = (value) => {
    // null / undefined / empty string are ABSENT (invalid) counts, distinct from a
    // real 0 (sold out). Only a genuine finite number is a valid quantity.
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};

/**
 * Resolve a selected variant (by variant id, or size/color option value) inside
 * a live product row. Returns:
 *   { status: 'none' }            — no variant requested → use product level
 *   { status: 'matched', variant }— the requested variant found
 *   { status: 'missing' }         — a variant was requested but the product has
 *                                   no variant data to satisfy it (never guess)
 */
const resolveSelectedVariant = (product, selector) => {
    if (!selector) return { status: 'none' };
    const { variantId, size, color } = selector;
    if (!variantId && !size && !color) return { status: 'none' };
    const variants = Array.isArray(product.variants) ? product.variants : [];
    if (!variants.length) return { status: 'missing' };

    if (variantId) {
        const byId = variants.find((v) => v && v.id != null && String(v.id) === String(variantId));
        if (byId) return { status: 'matched', variant: byId };
        return { status: 'missing' };
    }
    const wanted = [size, color]
        .filter((s) => typeof s === 'string' && s.trim())
        .map((s) => s.trim().toLowerCase());
    const byValue = variants.find((v) => {
        if (!v) return false;
        const value = typeof v.option_value === 'string' ? v.option_value.trim().toLowerCase() : '';
        const parts = value.split('/').map((part) => part.trim()).filter(Boolean);
        const attributes = v.attributes && typeof v.attributes === 'object' ? v.attributes : {};
        const attributeValues = Object.values(attributes).map((part) => String(part).trim().toLowerCase());
        const availableValues = new Set([value, ...parts, ...attributeValues].filter(Boolean));
        return wanted.length > 1
            ? wanted.every((item) => availableValues.has(item))
            : wanted.some((item) => availableValues.has(item));
    });
    return byValue ? { status: 'matched', variant: byValue } : { status: 'missing' };
};

/**
 * Validate stock for a product before ordering.
 *
 * D-P2-02 (variant authority): when a specific variant is selected (by id or by
 * size/color) the gate is that VARIANT's own finite quantity — the field the
 * grounding layer already prints as per-size availability. Product-level stock is
 * consulted ONLY when no variant is selected. A selected variant that is missing,
 * inactive, or has invalid/insufficient/stale stock fails CLOSED; there is no
 * silent substitution of product-level availability for an out-of-stock size.
 *
 * Returns { available, reason, product?, selectedVariant?, quantity? }.
 */
const checkStock = async (productId, shopId, requestedQty = 1, variantSelector = null) => {
    const product = await getProductLive(productId, shopId);
    if (!product) return { available: false, reason: 'Product not found' };
    if (!product.is_active) return { available: false, reason: 'Product is no longer available' };
    const productAllowsBackorder = product.allow_backorder === true && product.in_stock !== false;
    if (!product.in_stock && !productAllowsBackorder) return { available: false, reason: 'Product is out of stock' };

    const selection = resolveSelectedVariant(product, variantSelector);
    if (selection.status === 'missing') {
        // A concrete option was requested but the live product cannot honour it
        // (unknown / cross-shop / stale-claimed variant id). Do not fall back to
        // product-level stock — that would order a size we never verified.
        return { available: false, reason: 'The selected option is not available for this product', variant_missing: true };
    }

    if (selection.status === 'matched') {
        const variant = selection.variant;
        if (variant.is_active === false) {
            return { available: false, reason: 'The selected option is no longer available', selectedVariant: variant };
        }
        if (product.track_quantity) {
            const vQty = toFiniteNumber(variant.quantity);
            if (vQty === null) {
                // Tracked product with an unresolvable variant quantity → fail closed.
                return { available: false, reason: 'Stock for the selected option is unavailable', selectedVariant: variant, invalid_variant_stock: true };
            }
            if (vQty < requestedQty && !productAllowsBackorder) {
                return { available: false, reason: `Only ${vQty} unit(s) left in stock`, quantity: vQty, selectedVariant: variant };
            }
            return {
                available: true,
                reason: null,
                product,
                selectedVariant: variant,
                quantity: vQty,
                backorder: vQty < requestedQty,
            };
        }
        // Not tracked at product level: product.in_stock already gated above.
        return { available: true, reason: null, product, selectedVariant: variant };
    }

    // No variant selected → preserve the original product-level semantics.
    if (product.track_quantity && product.quantity < requestedQty && !productAllowsBackorder) {
        // Expose the live count so callers can localise "only N left" without re-querying.
        return { available: false, reason: `Only ${product.quantity} unit(s) left in stock`, quantity: product.quantity };
    }
    return {
        available: true,
        reason: null,
        product,
        backorder: product.track_quantity && product.quantity < requestedQty,
    };
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const fallbackSearch = async (shopId, limit, { throwOnError = false, minPrice = null, maxPrice = null } = {}) => {
    const results = await sequelize.query(`
        SELECT p.id, p.shop_id, p.name, p.name_bn, p.price, p.compare_at_price,
               p.quantity, p.track_quantity, p.in_stock, p.allow_backorder, p.is_active, p.variants, p.images, p.image_url,
               p.tags, p.aliases, p.brand, p.description, p.ai_description, p.ai_tags,
               p.category, p.ai_category, p.ai_color_primary, p.ai_material, p.ai_attributes,
               product_variant_records.product_variants
        FROM products p
        ${PRODUCT_VARIANT_LATERAL_JOIN}
        WHERE p.shop_id = :shopId AND p.deleted_at IS NULL AND p.is_active = true
        AND (:minPrice IS NULL OR p.price >= :minPrice)
        AND (:maxPrice IS NULL OR p.price <= :maxPrice)
        ORDER BY p.quantity DESC, p.created_at DESC
        LIMIT :limit
    `, {
        replacements: { shopId, limit, minPrice: toPriceBound(minPrice), maxPrice: toPriceBound(maxPrice) },
        type: QueryTypes.SELECT,
    }).catch(err => {
        console.error('[ProductSearch] Fallback query error:', err.message);
        if (throwOnError) throw err;
        return [];
    });
    return results.map(formatProduct);
};

const formatProduct = (row) => {
    const relationalVariants = parseJson(row.product_variants, []);
    const legacyVariants = parseJson(row.variants, []);
    const price = row.price == null || row.price === '' ? null : Number.parseFloat(row.price);
    return ({
    id:               row.id,
    shop_id:          row.shop_id || null,
    name:             row.name,
    name_bn:          row.name_bn || null,
    category:         row.category || null,
    price:            Number.isFinite(price) ? price : null,
    compare_at_price: row.compare_at_price ? parseFloat(row.compare_at_price) : null,
    quantity:         row.quantity || 0,
    // Only meaningful when the merchant actually counts stock. Defaults to
    // false: a caller that did not select the column must not be allowed to
    // read quantity 0 as "sold out" for a shop that never tracked quantity.
    track_quantity:   row.track_quantity === true,
    in_stock:         row.in_stock !== false,
    allow_backorder:  row.allow_backorder === true,
    is_active:        row.is_active !== false,
    variants:         Array.isArray(relationalVariants) && relationalVariants.length
        ? relationalVariants
        : legacyVariants,
    images:           parseJson(row.images, []),
    image_url:        row.image_url || null,
    tags:             parseJson(row.tags, []),
    aliases:          parseJson(row.aliases, []),
    brand:            row.brand || null,
    description:      row.description || null,
    // AI fields (search-only — do NOT expose prices/stock from here)
    ai_description:   row.ai_description || null,
    ai_tags:          parseJson(row.ai_tags, []),
    ai_color:         row.ai_color_primary || null,
    ai_material:      row.ai_material || null,
    ai_attributes:    parseJson(row.ai_attributes, {})
    });
};

const parseJson = (val, fallback) => {
    if (!val) return fallback;
    if (typeof val === 'object') return val;
    try { return JSON.parse(val); } catch { return fallback; }
};

/**
 * Sanitize a tsquery string to prevent syntax errors.
 * Converts free text to a safe OR tsquery.
 */
const sanitizeTsQuery = (q) => {
    if (!q) return '';
    // Split on spaces/pipes, sanitize each word, join with |
    const words = q.split(/[\s|]+/)
        .map(w => w.replace(/[^a-z0-9\u0980-\u09FF]/g, '').trim())
        .filter(w => w.length >= 2);
    if (!words.length) return '';
    return words.join(' | ');
};

/**
 * Fetch live product records by a list of IDs.
 * Used by the RAG tier to convert vector-store hits (product_id metadata)
 * into full DB records with current price, stock, and variants.
 *
 * @param {string[]} productIds
 * @param {string} shopId
 * @returns {Promise<ProductResult[]>}
 */
const getProductsByIds = async (productIds, shopId, { throwOnError = false } = {}) => {
    if (!productIds.length) return [];
    const results = await sequelize.query(`
        SELECT
            p.id, p.shop_id, p.name, p.name_bn, p.category, p.price, p.compare_at_price,
            p.quantity, p.track_quantity, p.in_stock, p.allow_backorder, p.is_active, p.variants, p.images, p.image_url,
            p.tags, p.aliases, p.brand, p.description, p.ai_description, p.ai_tags,
            p.ai_category, p.ai_color_primary, p.ai_material, p.ai_attributes,
            product_variant_records.product_variants
        FROM products p
        ${PRODUCT_VARIANT_LATERAL_JOIN}
        WHERE p.shop_id = :shopId
          AND p.id IN (:productIds)
          AND p.deleted_at IS NULL
          AND p.is_active = true
        LIMIT 10
    `, {
        replacements: { shopId, productIds },
        type: QueryTypes.SELECT
    }).catch(err => {
        console.error('[ProductSearch] getProductsByIds error:', err.message);
        if (throwOnError) throw err;
        return [];
    });
    return results.map(formatProduct);
};

/**
 * Find products a customer can actually order from a free-text message.
 *
 * Unlike searchByAttributes (which falls back to dumping the whole catalog when
 * the message has no usable search terms), this NEVER falls back — it returns an
 * empty list when the message produced no real full-text query. That distinction
 * matters for the order-capture flow: we must only auto-start an order session
 * when we can confidently identify the product the customer named. Linking an
 * arbitrary fallback product to an order would be worse than asking which item.
 *
 * @param {object} params
 * @param {string} params.shopId
 * @param {string} params.query    - raw customer message
 * @param {number} [params.limit]  - max results (default 5)
 * @param {number|string|null} [params.minPrice] - PE-02 lower price bound (taka)
 * @param {number|string|null} [params.maxPrice] - PE-02 upper price bound (taka).
 *        When present, rows outside the range are excluded from the result set
 *        (and hence from any VERIFIED evidence built over it) — a product the
 *        customer asked to stay under a budget with must never be offered.
 *        Absent/invalid bounds change nothing.
 * @param {Object} [params.attributes] - PE-02 merchant-attribute containment
 * @returns {Promise<{ products: ProductResult[], wasFallback: boolean }>}
 */
const searchForOrder = async ({ shopId, query, limit = 5, minPrice, maxPrice, attributes }) => {
    const tsQuery = buildSearchQuery({ query });
    if (hasNoSearchAttributes(tsQuery, null, null)) {
        // No real product terms in the message → don't guess a product. A
        // stated budget does not make the message identifiable — this stays
        // the no-fallback path by design.
        return { products: [], wasFallback: true };
    }

    const results = await sequelize.query(
        getSearchSql(),
        {
            replacements: buildQueryReplacements({ shopId, limit, minPrice, maxPrice, attributes }, tsQuery),
            type: QueryTypes.SELECT
        }
    ).catch(err => {
        console.error('[ProductSearch] searchForOrder query error:', err.message);
        return [];
    });

    return { products: results.map(formatProduct), wasFallback: false };
};

module.exports = {
    searchByAttributes,
    searchForOrder,
    getProductsByIds,
    getProductLive,
    checkStock
};
