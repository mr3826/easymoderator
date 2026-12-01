const Joi = require('joi');
const { VALIDATION, PAGINATION } = require('../../constants/http-status');

// PE-12a merchant write path for the two retrieval fields the read side already
// consumes (intent-router matches name/name_bn/aliases). Before this, neither
// key existed on the create/update schemas, and validate.middleware.js runs
// stripUnknown on bodies — so merchant POSTs silently dropped them. Caps are
// pinned to the live columns: products.name_bn VARCHAR(500) and products.aliases
// JSONB (migration 20260522_002_fix_products_schema). Storage shape mirrors the
// entity: aliases is a JSON array of strings, same as tags/images.
const MAX_NAME_BN_LENGTH = 500;
const MAX_ALIASES = 10;
const MAX_ALIAS_LENGTH = 120;

// B1 (Batch 3 §6A) authoritative merchant variant write path. Caps mirror the
// LIVE product_variants columns read back from the deployed schema (evidence
// 05 §1): option_name VARCHAR(100), option_value VARCHAR(255), price/
// compare_at_price DECIMAL(10,2), quantity INTEGER NOT NULL DEFAULT 0. sku is
// VARCHAR(255) in the DB but the entity declares STRING(100)
// (product-variant.entity.js) — the write path enforces the narrower 100 so
// the entity stays the contract. Prices are optional and NULL MEANS INHERIT
// products.price (order.service.js resolves variant?.price ?? product.price);
// a set price must be positive with at most 2 decimals — otherwise checkout
// would 409 CATLOG_PRICE_INVALID on merchant-authored data.
const MAX_VARIANT_OPTION_NAME = 100;
const MAX_VARIANT_OPTION_VALUE = 255;
const MAX_VARIANT_SKU = 100;
const MAX_VARIANT_QUANTITY = 1000000;
const MAX_VARIANT_PRICE = 99999999.99; // DECIMAL(10,2) ceiling
const MAX_VARIANTS_PER_PRODUCT = 50;
const MAX_VARIANT_ATTR_KEYS = 20;
const MAX_VARIANT_ATTR_STRING = 500;

const nameBnSchema = Joi.string()
    .trim()
    .allow(null)
    .optional()
    .max(MAX_NAME_BN_LENGTH)
    .messages({
        'string.base': 'Bangla name must be text',
        'string.empty': 'Bangla name cannot be blank — send null to clear it',
        'string.max': `Bangla name must not exceed ${MAX_NAME_BN_LENGTH} characters`
    });

// Duplicates are collapsed case-insensitively (first spelling wins); blank and
// non-string entries are REJECTED with 400, never silently stripped — an alias
// list is a merchant-authored retrieval asset, so a malformed item means the
// payload was built wrong and must surface.
const aliasesSchema = Joi.array()
    .items(Joi.any())
    .max(MAX_ALIASES)
    .allow(null)
    .messages({
        'array.base': 'Product aliases must be an array',
        'array.max': `Product aliases are limited to ${MAX_ALIASES} entries`,
        'aliases.nonString': 'Product aliases must all be text',
        'aliases.blank': 'Product aliases cannot be blank',
        'aliases.tooLong': `Each alias must be ${MAX_ALIAS_LENGTH} characters or fewer`
    })
    .custom((value, helpers) => {
        const seen = new Set();
        const normalized = [];
        for (const entry of value) {
            if (typeof entry !== 'string') {
                return helpers.error('aliases.nonString');
            }
            const alias = entry.trim();
            if (!alias) {
                return helpers.error('aliases.blank');
            }
            if (alias.length > MAX_ALIAS_LENGTH) {
                return helpers.error('aliases.tooLong');
            }
            const key = alias.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            normalized.push(alias);
        }
        return normalized;
    });

// Attributes is a JSONB column intended for small flat metadata (color hex,
// image URL). NESTED structures, arrays and null values are rejected: they
// cannot be validated for tenant rules at the service boundary and would turn
// the column into an unbounded blob. The note at the bottom of this comment
// block applies to money fields below.
const variantAttributesSchema = Joi.object()
    .pattern(
        Joi.string().trim().min(1).max(64),
        Joi.alternatives().try(
            Joi.string().trim().max(MAX_VARIANT_ATTR_STRING),
            // Joi.number() already rejects NaN/Infinity by default.
            Joi.number(),
            Joi.boolean()
        )
    )
    .max(MAX_VARIANT_ATTR_KEYS)
    .allow(null)
    .messages({
        'object.base': 'Variant attributes must be a flat object',
        'object.unknown': 'Variant attribute values must be text, number or boolean',
        'object.max': `Variant attributes are limited to ${MAX_VARIANT_ATTR_KEYS} keys`,
        'string.max': `Variant attribute text must be ${MAX_VARIANT_ATTR_STRING} characters or fewer`
    });

// DECIMAL(10,2) columns silently ROUND extra decimals in Postgres; that would
// make the merchant's saved price differ from what the editor sent. Reject at
// the boundary instead. (Joi's .precision() is NOT used: empirically it does
// not reject 10.005 on this Joi version — see the variants validator matrix.)
const twoDecimals = (value, helpers) => {
    if (value === null || value === undefined) return value;
    const scaled = Math.abs(value) * 100;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-6) {
        return helpers.error('number.precision');
    }
    return value;
};

const variantMoney = (label) => Joi.number()
    .positive()
    .max(MAX_VARIANT_PRICE)
    .allow(null)
    .custom(twoDecimals)
    .messages({
        'number.base': `${label} must be a number`,
        'number.positive': `${label} must be a positive number — send null to inherit the product price`,
        'number.max': `${label} must not exceed ${MAX_VARIANT_PRICE}`,
        'number.precision': `${label} must have at most 2 decimal places`
    });

// The concrete sellable combination identity is (option_name, option_value);
// grounding (product-evidence.service.js relationalVariantsOf) DROPS rows whose
// option_name/option_value are not non-empty strings, so the write path must
// never accept blanks. Case-insensitive de-duplication happens in the service.
// `defaults` applies create-time defaults (quantity 0, is_active true). It is
// ONLY safe on the create schema: a Joi default materializes the key in the
// validated value, so a PATCH that omits quantity would otherwise look like an
// explicit quantity:0 write and zero the row's stock. Patch/sync-item schemas
// must not set defaults; the SERVICE applies them only to rows it creates.
const buildVariantFieldSchema = ({ required, defaults }) => ({
    option_name: Joi.string().trim().min(1).max(MAX_VARIANT_OPTION_NAME)[required ? 'required' : 'optional']().messages({
        'string.empty': 'Variant option name is required',
        'string.max': `Variant option name must not exceed ${MAX_VARIANT_OPTION_NAME} characters`
    }),
    option_value: Joi.string().trim().min(1).max(MAX_VARIANT_OPTION_VALUE)[required ? 'required' : 'optional']().messages({
        'string.empty': 'Variant option value is required',
        'string.max': `Variant option value must not exceed ${MAX_VARIANT_OPTION_VALUE} characters`
    }),
    // Empty string is accepted at the boundary and normalized to NULL in the
    // service — the partial unique index only excludes NULL skus, so storing
    // '' would make a second unscoped variant collide on '' (evidence 05 §1).
    sku: Joi.string().trim().allow('', null).optional().max(MAX_VARIANT_SKU).messages({
        'string.max': `Variant SKU must not exceed ${MAX_VARIANT_SKU} characters`
    }),
    price: variantMoney('Variant price'),
    compare_at_price: variantMoney('Variant compare at price'),
    quantity: (() => {
        const quantity = Joi.number().integer().min(0).max(MAX_VARIANT_QUANTITY).messages({
            'number.base': 'Variant quantity must be a number',
            'number.integer': 'Variant quantity must be a whole number',
            'number.min': 'Variant quantity must be a non-negative integer',
            'number.max': `Variant quantity must not exceed ${MAX_VARIANT_QUANTITY}`
        });
        return defaults ? quantity.default(0) : quantity.optional();
    })(),
    is_active: Joi.boolean().optional(),
    attributes: variantAttributesSchema
});

const variantUuidParam = {
    id: Joi.string().uuid().required().messages({ 'string.uuid': 'Product ID must be a valid UUID' }),
    variantId: Joi.string().uuid().required().messages({ 'string.uuid': 'Variant ID must be a valid UUID' })
};

class ProductValidator {
    createProduct = {
        body: Joi.object({
            name: Joi.string().trim().required().max(VALIDATION.MAX_NAME_LENGTH).messages({
                'string.empty': 'Product name is required',
                'string.max': `Product name must not exceed ${VALIDATION.MAX_NAME_LENGTH} characters`
            }),
            name_bn: nameBnSchema,
            aliases: aliasesSchema,
            description: Joi.string().trim().allow(null).optional(),
            sku: Joi.string().trim().allow(null).optional().max(VALIDATION.MAX_SKU_LENGTH).messages({
                'string.max': `SKU must not exceed ${VALIDATION.MAX_SKU_LENGTH} characters`
            }),
            category_id: Joi.string().uuid().allow(null).optional().messages({
                'string.uuid': 'Category ID must be a valid UUID'
            }),
            price: Joi.number().positive().required().messages({
                'number.base': 'Price is required',
                'number.positive': 'Price must be a positive number'
            }),
            compare_at_price: Joi.number().positive().optional().messages({
                'number.positive': 'Compare at price must be a positive number'
            }),
            cost_per_item: Joi.number().positive().optional().messages({
                'number.positive': 'Cost per item must be a positive number'
            }),
            track_quantity: Joi.boolean().optional(),
            quantity: Joi.number().integer().min(0).optional().messages({
                'number.min': 'Quantity must be a non-negative integer'
            }),
            allow_backorder: Joi.boolean().optional(),
            low_stock_threshold: Joi.number().integer().min(0).allow(null).optional().messages({
                'number.min': 'Low stock threshold must be a non-negative integer'
            }),
            images: Joi.array().items(Joi.string()).optional(),
            weight: Joi.number().positive().allow(null).optional().messages({
                'number.positive': 'Weight must be a positive number'
            }),
            weight_unit: Joi.string().valid('kg', 'g', 'lb', 'oz').allow(null).optional().messages({
                'any.only': 'Weight unit must be one of: kg, g, lb, oz'
            }),
            is_active: Joi.boolean().optional(),
            is_featured: Joi.boolean().optional(),
            tags: Joi.array().items(Joi.string()).optional(),
            variants: Joi.array().items(Joi.alternatives().try(
                Joi.string().trim().min(1),
                Joi.object({
                    name: Joi.string().trim().required(),
                    options: Joi.array().items(Joi.string().trim().min(1)).required(),
                    price_adjustment: Joi.number().optional(),
                    priceAdjustment: Joi.number().optional(),
                    sku: Joi.string().allow('').optional()
                }),
            )).optional(),
            product_variants: Joi.forbidden(),
            seo_title: Joi.string().trim().optional().max(60),
            seo_description: Joi.string().trim().optional().max(160),
            ai_generated: Joi.boolean().optional(),
            confidence: Joi.number().min(0).max(1).optional(),
            brand: Joi.string().trim().allow(null).optional().max(VALIDATION.MAX_SKU_LENGTH).messages({
                'string.max': `Brand must not exceed ${VALIDATION.MAX_SKU_LENGTH} characters`
            }),
            allow_discounts: Joi.boolean().optional(),
            charge_tax: Joi.boolean().optional(),
            send_low_stock_alert: Joi.boolean().optional(),
            track_quantity: Joi.boolean().optional()
        }).unknown(true)
    };

    updateProduct = {
        params: Joi.object({
            id: Joi.string().uuid().required().messages({
                'string.uuid': 'Product ID must be a valid UUID'
            })
        }),
        body: Joi.object({
            name: Joi.string().trim().optional().max(VALIDATION.MAX_NAME_LENGTH).messages({
                'string.max': `Product name must not exceed ${VALIDATION.MAX_NAME_LENGTH} characters`
            }),
            name_bn: nameBnSchema,
            aliases: aliasesSchema,
            description: Joi.string().trim().allow(null).optional(),
            sku: Joi.string().trim().allow(null).optional().max(VALIDATION.MAX_SKU_LENGTH).messages({
                'string.max': `SKU must not exceed ${VALIDATION.MAX_SKU_LENGTH} characters`
            }),
            category_id: Joi.string().uuid().allow(null).optional().messages({
                'string.uuid': 'Category ID must be a valid UUID'
            }),
            price: Joi.number().positive().optional().messages({
                'number.positive': 'Price must be a positive number'
            }),
            compare_at_price: Joi.number().positive().optional().messages({
                'number.positive': 'Compare at price must be a positive number'
            }),
            cost_per_item: Joi.number().positive().optional().messages({
                'number.positive': 'Cost per item must be a positive number'
            }),
            track_quantity: Joi.boolean().optional(),
            quantity: Joi.number().integer().min(0).optional().messages({
                'number.min': 'Quantity must be a non-negative integer'
            }),
            allow_backorder: Joi.boolean().optional(),
            low_stock_threshold: Joi.number().integer().min(0).allow(null).optional().messages({
                'number.min': 'Low stock threshold must be a non-negative integer'
            }),
            images: Joi.array().items(Joi.string()).optional(),
            weight: Joi.number().positive().allow(null).optional().messages({
                'number.positive': 'Weight must be a positive number'
            }),
            weight_unit: Joi.string().valid('kg', 'g', 'lb', 'oz').allow(null).optional().messages({
                'any.only': 'Weight unit must be one of: kg, g, lb, oz'
            }),
            is_active: Joi.boolean().optional(),
            is_featured: Joi.boolean().optional(),
            tags: Joi.array().items(Joi.string()).optional(),
            variants: Joi.array().items(Joi.alternatives().try(
                Joi.string().trim().min(1),
                Joi.object({
                    name: Joi.string().trim().required(),
                    options: Joi.array().items(Joi.string().trim().min(1)).required(),
                    price_adjustment: Joi.number().optional(),
                    priceAdjustment: Joi.number().optional(),
                    sku: Joi.string().allow('').optional()
                }),
            )).optional(),
            product_variants: Joi.forbidden(),
            seo_title: Joi.string().trim().optional().max(60),
            seo_description: Joi.string().trim().optional().max(160),
            ai_generated: Joi.boolean().optional(),
            confidence: Joi.number().min(0).max(1).optional(),
            brand: Joi.string().trim().allow(null).optional().max(VALIDATION.MAX_SKU_LENGTH).messages({
                'string.max': `Brand must not exceed ${VALIDATION.MAX_SKU_LENGTH} characters`
            }),
            allow_discounts: Joi.boolean().optional(),
            charge_tax: Joi.boolean().optional(),
            send_low_stock_alert: Joi.boolean().optional(),
            track_quantity: Joi.boolean().optional()
        }).unknown(true)
    };

    getProducts = {
        query: Joi.object({
            page: Joi.number().integer().min(1).default(1),
            limit: Joi.number().integer().min(1).max(PAGINATION.MAX_LIMIT).default(PAGINATION.DEFAULT_LIMIT),
            category_id: Joi.string().uuid().optional(),
            is_active: Joi.boolean().optional(),
            search: Joi.string().trim().optional(),
            min_price: Joi.number().min(0).optional().messages({
                'number.min': 'Minimum price must be non-negative'
            }),
            max_price: Joi.number().min(0).optional().messages({
                'number.min': 'Maximum price must be non-negative'
            }),
            sort_by: Joi.string().valid('name', 'price', 'created_at', 'updated_at').default('created_at'),
            sort_order: Joi.string().valid('asc', 'desc').default('desc')
        })
    };

    getProductById = {
        params: Joi.object({
            id: Joi.string().uuid().required().messages({
                'string.uuid': 'Product ID must be a valid UUID'
            })
        })
    };

    deleteProduct = {
        params: Joi.object({
            id: Joi.string().uuid().required().messages({
                'string.uuid': 'Product ID must be a valid UUID'
            })
        })
    };

    // ── B1 authoritative variant write path (evidence 05 §6) ──────────────────
    // GET /api/product/:id/variants
    listVariants = {
        params: Joi.object({ id: variantUuidParam.id })
    };

    // POST /api/product/:id/variants — one concrete sellable row
    createVariant = {
        params: Joi.object({ id: variantUuidParam.id }),
        body: Joi.object(buildVariantFieldSchema({ required: true, defaults: true }))
    };

    // PATCH /api/product/:id/variants/:variantId — partial scalar patch; the
    // row's ID is stable (never delete-recreate, founder §5). No defaults:
    // omitted fields keep their stored values.
    updateVariant = {
        params: Joi.object(variantUuidParam),
        body: Joi.object(buildVariantFieldSchema({ required: false, defaults: false }))
            .min(1).messages({ 'object.min': 'At least one variant field to update is required' })
    };

    // DELETE /api/product/:id/variants/:variantId — DEACTIVATES the row
    // (is_active=false). Hard deletes are not offered: order_items.variant_id
    // is ON DELETE RESTRICT and historical order references must survive.
    deleteVariant = {
        params: Joi.object(variantUuidParam)
    };

    // PUT /api/product/:id/variants — full-set sync for the Products editor.
    // Item with id → patch; without id → create; existing ACTIVE row absent
    // from the set → deactivate (never delete). ≤ MAX_VARIANTS_PER_PRODUCT
    // ACTIVE rows after sync (service-enforced; the array cap here is the
    // payload-size ceiling).
    syncVariants = {
        params: Joi.object({ id: variantUuidParam.id }),
        body: Joi.object({
            variants: Joi.array()
                .items(Joi.object({
                    id: Joi.string().uuid().optional().messages({
                        'string.uuid': 'Variant id must be a valid UUID'
                    }),
                    ...buildVariantFieldSchema({ required: true, defaults: false })
                }))
                .max(MAX_VARIANTS_PER_PRODUCT * 2)
                .required()
                .messages({
                    'array.base': 'variants must be an array of variant rows',
                    // Payload-size ceiling only: inactive rows may be echoed back,
                    // so the array may exceed the 50 ACTIVE limit. The service
                    // enforces the authoritative cap on the FINAL active count.
                    'array.max': `The variants payload may contain at most ${MAX_VARIANTS_PER_PRODUCT * 2} rows`
                })
        })
    };

    aiExtract = {
        body: Joi.object({
            filename: Joi.string().trim().optional(),
            content_type: Joi.string().trim().optional(),
            content: Joi.string().trim().required().max(VALIDATION.MAX_CONTENT_LENGTH || 2000000).messages({
                'string.empty': 'Uploaded content is required',
                'string.max': 'Uploaded content exceeds the maximum size'
            })
        })
    };

    // Legacy route validators (for backward compatibility)
    // POST /product/update - expects product_id in body or query
    legacyUpdate = {
        body: Joi.object({
            product_id: Joi.string().uuid().optional(),
            id: Joi.string().uuid().optional(),
            name: Joi.string().trim().optional().max(VALIDATION.MAX_NAME_LENGTH),
            description: Joi.string().trim().optional(),
            price: Joi.number().positive().optional(),
            quantity: Joi.number().integer().min(0).optional(),
            is_active: Joi.boolean().optional()
        }).min(1).messages({
            'object.min': 'At least one field to update is required'
        }),
        query: Joi.object({
            product_id: Joi.string().uuid().optional(),
            id: Joi.string().uuid().optional()
        })
    };

    // POST /product/delete - expects product_id in body or query
    legacyDelete = {
        body: Joi.object({
            product_id: Joi.string().uuid().optional(),
            id: Joi.string().uuid().optional()
        }),
        query: Joi.object({
            product_id: Joi.string().uuid().optional(),
            id: Joi.string().uuid().optional()
        })
    };

    // GET /product/get - expects id in query
    legacyGet = {
        query: Joi.object({
            product_id: Joi.string().uuid().optional(),
            id: Joi.string().uuid().optional()
        })
    };
}

const validator = new ProductValidator();

// Single source of truth for the variant limits the service re-checks against
// the FINAL state of the set (payload caps cannot see untouched rows).
validator.variantLimits = {
    MAX_VARIANTS_PER_PRODUCT,
    MAX_VARIANT_QUANTITY
};

module.exports = validator;
