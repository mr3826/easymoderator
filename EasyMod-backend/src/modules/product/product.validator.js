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

module.exports = new ProductValidator();
