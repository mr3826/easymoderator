const Joi = require('joi');
const { BUCKET_KEYS } = require('./order-worklist.buckets');

// M08 ORD-11/12: one line-item schema for create AND bulk rows (the bulk path
// previously validated nothing). variant_id joins the contract — the service
// has enforced variant bindings since ORD-01; a schema that dropped or denied
// it made variant SKUs unbuyable through the very endpoints that list them.
const orderItemSchema = () => Joi.object({
    product_id: Joi.string().uuid().required().messages({
        'string.uuid': 'Product ID must be a valid UUID',
        'any.required': 'Product ID is required for each item'
    }),
    variant_id: Joi.string().uuid().optional().messages({
        'string.uuid': 'Variant ID must be a valid UUID'
    }),
    quantity: Joi.number().integer().min(1).required().messages({
        'number.min': 'Quantity must be at least 1',
        'any.required': 'Quantity is required'
    }),
    price: Joi.number().positive().optional().messages({
        'number.positive': 'Price must be a positive number'
    }),
    total: Joi.number().positive().optional().messages({
        'number.positive': 'Total must be a positive number'
    })
});

const createOrderBodySchema = () => Joi.object({
            customer_id: Joi.string().uuid().optional().messages({
                'string.uuid': 'Customer ID must be a valid UUID'
            }),
            customer_name: Joi.string().trim().min(1).max(100).required().messages({
                'string.min': 'Customer name must be at least 1 character',
                'string.max': 'Customer name must not exceed 100 characters',
                'any.required': 'Customer name is required'
            }),
            customer_phone: Joi.string().trim().pattern(/^01[3-9]\d{8}$/).required().messages({
                'string.pattern.base': 'Must be a valid Bangladeshi mobile number (e.g. 01712345678)',
                'any.required': 'Phone/Mobile number is required'
            }),
            // Accepts EITHER a free-text address line (legacy / bulk import) OR the
            // structured BD address the manual-order form sends. The order entity
            // JSON-stringifies an object on save and parses it back on read, so both
            // shapes persist correctly — the validator must allow both or the app's
            // structured payload is rejected with a 400 before it ever reaches the DB.
            delivery_address: Joi.alternatives().try(
                Joi.string().trim().min(10).max(500).allow(''),
                Joi.object({
                    division: Joi.string().trim().max(100).allow('').optional(),
                    district: Joi.string().trim().max(100).allow('').optional(),
                    upazila: Joi.string().trim().max(100).allow('').optional(),
                    area: Joi.string().trim().max(100).allow('').optional(),
                    street_address: Joi.string().trim().max(500).allow('').optional(),
                    zone: Joi.string().trim().max(50).allow('').optional()
                }).unknown(true)
            ).optional().messages({
                'alternatives.match': 'Delivery address must be a text address or a structured address object'
            }),
            delivery_district: Joi.string().trim().max(100).optional(),
            delivery_thana: Joi.string().trim().max(100).optional(),
            delivery_area: Joi.string().trim().max(100).optional(),
            channel: Joi.string().trim().optional(),
            items: Joi.array().min(1).items(orderItemSchema()).required().messages({
                'array.min': 'Order must contain at least one item',
                'any.required': 'Items are required'
            }),
            order_status: Joi.string().valid('draft', 'pending').optional().messages({
                'any.only': 'New orders must start as draft or pending'
            }),
            discount: Joi.number().min(0).optional().messages({
                'number.min': 'Discount must be a non-negative number'
            }),
            delivery_fee: Joi.number().min(0).optional().messages({
                'number.min': 'Delivery fee must be a non-negative number'
            }),
            tax: Joi.number().min(0).optional().messages({
                'number.min': 'Tax must be a non-negative number'
            }),
            payment_status: Joi.string().valid('pending', 'paid', 'unpaid', 'refunded', 'partially_paid').default('unpaid').messages({
                'any.only': 'Invalid payment status'
            }),
            // M08 ORD-13 (F-18): the evidence reference accompanies an initial
            // paid state; authority (owner/admin) is enforced by the service.
            payment_evidence: Joi.string().trim().max(200).allow('', null).optional(),
            fulfillment_status: Joi.string().valid('unfulfilled').optional().messages({
                'any.only': 'Invalid fulfillment status'
            }),
            note: Joi.string().trim().allow('').optional(),
            paymentMethodId: Joi.string().uuid().optional().messages({
                'string.uuid': 'Payment method ID must be a valid UUID'
            }),
            payment_method_id: Joi.string().uuid().optional().messages({
                'string.uuid': 'Payment method ID must be a valid UUID'
            }),
            payment_method: Joi.string().trim().max(30).optional()
        });

class OrderValidator {
    createOrder = {
        body: createOrderBodySchema()
    };

    // M08 ORD-12 (F-12/D10): the bulk endpoint previously bound NO validator
    // and stamped 500 concurrent unvalidated, non-idempotent creates. One
    // canonical row schema, a hard 500 cap, and a required batch id that
    // becomes the per-row idempotency identity (bulk:<batchId>:<rowIndex>).
    bulkCreateOrders = {
        body: Joi.object({
            batch_id: Joi.string().trim().min(8).max(48).required().messages({
                'any.required': 'A batch_id is required so a retried import never duplicates orders',
                'string.max': 'batch_id must not exceed 48 characters (it is the idempotency identity prefix)'
            }),
            orders: Joi.array().min(1).max(500).items(createOrderBodySchema()).required().messages({
                'array.min': 'Provide at least one order row',
                'array.max': 'Bulk import is capped at 500 rows per request'
            })
        })
    };

    // M08 ORD-17 (F-25): amendment payload — exactly the fields the service
    // reconciles; unknown keys rejected.
    amendOrder = {
        params: Joi.object({
            id: Joi.string().uuid().required()
        }),
        body: Joi.object({
            items: Joi.array().min(1).items(orderItemSchema()).optional(),
            discount: Joi.number().min(0).optional(),
            tax: Joi.number().min(0).optional(),
            delivery_fee: Joi.number().min(0).optional(),
            payment_method: Joi.string().trim().min(1).max(30).optional(),
            delivery_address: Joi.alternatives().try(
                Joi.string().trim().min(10).max(500).allow(''),
                Joi.object({
                    division: Joi.string().trim().max(100).allow('').optional(),
                    district: Joi.string().trim().max(100).allow('').optional(),
                    upazila: Joi.string().trim().max(100).allow('').optional(),
                    area: Joi.string().trim().max(100).allow('').optional(),
                    street_address: Joi.string().trim().max(500).allow('').optional(),
                    zone: Joi.string().trim().max(50).allow('').optional(),
                }).unknown(true),
            ).optional(),
            delivery_area: Joi.string().trim().max(100).allow('').optional(),
            customer_phone: Joi.string().trim().pattern(/^01[3-9]\d{8}$/).optional(),
            customer_name: Joi.string().trim().min(1).max(100).optional(),
            note: Joi.string().trim().allow('').optional(),
        }).min(1).unknown(false).messages({
            'object.min': 'Provide at least one field to amend',
            'object.unknown': 'Unknown amendment field'
        })
    };

    exportOrders = {
        query: Joi.object({
            search: Joi.string().trim().optional(),
            customer_id: Joi.string().uuid().optional(),
            start_date: Joi.date().iso().optional(),
            end_date: Joi.date().iso().optional(),
            order_status: Joi.string().valid('draft', 'pending', 'confirmed', 'processing', 'completed', 'cancelled', 'delivered').optional(),
            payment_status: Joi.string().valid('pending', 'paid', 'unpaid', 'refunded', 'partially_paid').optional(),
            fulfillment_status: Joi.string().valid('unfulfilled', 'fulfilled', 'cancelled', 'partially_fulfilled').optional(),
            delivery_bucket: Joi.string().valid(...BUCKET_KEYS).optional()
        })
    };

    updateReturnStatus = {
        params: Joi.object({
            orderId: Joi.string().uuid().required()
        }),
        body: Joi.object({
            status: Joi.string().valid('approved', 'rejected', 'received', 'refunded').required().messages({
                'any.only': 'Return status must be approved, rejected, or received'
            })
        })
    };

    updateOrder = {
        params: Joi.object({
            id: Joi.string().uuid().required().messages({
                'string.uuid': 'Order ID must be a valid UUID',
                'any.required': 'Order ID is required'
            })
        }),
        body: Joi.object({
            order_status: Joi.string().valid('draft', 'confirmed', 'processing', 'completed', 'cancelled').optional().messages({
                'any.only': 'Invalid order status'
            }),
            payment_status: Joi.string().valid('pending', 'paid', 'unpaid', 'refunded', 'partially_paid').optional().messages({
                'any.only': 'Invalid payment status'
            }),
            fulfillment_status: Joi.string().valid('unfulfilled', 'fulfilled').optional().messages({
                'any.only': 'Invalid fulfillment status'
            }),
            payment_method: Joi.string().trim().min(1).max(30).optional(),
            delivery_address: Joi.alternatives().try(
                Joi.string().trim().min(10).max(500).allow(''),
                Joi.object({
                    division: Joi.string().trim().max(100).allow('').optional(),
                    district: Joi.string().trim().max(100).allow('').optional(),
                    upazila: Joi.string().trim().max(100).allow('').optional(),
                    area: Joi.string().trim().max(100).allow('').optional(),
                    street_address: Joi.string().trim().max(500).allow('').optional(),
                    zone: Joi.string().trim().max(50).allow('').optional(),
                }).unknown(true),
            ).optional().messages({
                'alternatives.match': 'Delivery address must be a text address or a structured address object',
            }),
            delivery_area: Joi.string().trim().max(100).allow('').optional(),
            note: Joi.string().trim().allow('').optional()
        }).min(1).messages({
            'object.min': 'At least one field to update is required'
        })
    };

    getOrders = {
        query: Joi.object({
            search: Joi.string().trim().optional(),
            // MW-V1: verified association for the customer-context panel.
            customer_id: Joi.string().uuid().optional(),
            start_date: Joi.date().iso().optional().messages({
                'date.format': 'Start date must be a valid ISO 8601 date'
            }),
            end_date: Joi.date().iso().optional().messages({
                'date.format': 'End date must be a valid ISO 8601 date'
            }),
            order_status: Joi.string().valid('draft', 'confirmed', 'processing', 'completed', 'cancelled', 'delivered').optional().messages({
                'any.only': 'Invalid order status'
            }),
            payment_status: Joi.string().valid('pending', 'paid', 'unpaid', 'refunded', 'partially_paid').optional(),
            fulfillment_status: Joi.string().valid('unfulfilled', 'fulfilled', 'cancelled', 'partially_fulfilled').optional(),
            // Worklist chip filter; the bucket set is owned by
            // order-worklist.buckets.js so the API and the counters cannot drift.
            delivery_bucket: Joi.string().valid(...BUCKET_KEYS).optional().messages({
                'any.only': 'Invalid worklist bucket'
            }),
            page: Joi.number().integer().min(1).default(1),
            limit: Joi.number().integer().min(1).max(100).default(20)
        })
    };

    getOrderById = {
        params: Joi.object({
            id: Joi.string().uuid().required().messages({
                'string.uuid': 'Order ID must be a valid UUID',
                'any.required': 'Order ID is required'
            })
        })
    };

    confirmOrder = {
        body: Joi.object({
            orderId: Joi.string().uuid().required().messages({
                'string.uuid': 'Order ID must be a valid UUID',
                'any.required': 'Order ID is required'
            })
        })
    };

    // The merchant names the courier and the directory entry it confirmed.
    // Ids are re-read from the courier's own directory before anything is
    // stored, so these are lookups, not trusted values.
    confirmCourierDestination = {
        params: Joi.object({
            orderId: Joi.string().uuid().required().messages({
                'string.uuid': 'Order ID must be a valid UUID',
                'any.required': 'Order ID is required'
            })
        }),
        body: Joi.object({
            provider: Joi.string().trim().lowercase()
                .valid('redx', 'pathao').required(),
            area_id: Joi.alternatives().try(Joi.string().trim().max(64), Joi.number().integer()).required(),
            area_name: Joi.string().trim().max(160).allow('', null).optional(),
            zone_id: Joi.alternatives().try(Joi.string().trim().max(64), Joi.number().integer()).allow(null).optional(),
            zone_name: Joi.string().trim().max(160).allow('', null).optional(),
            city_id: Joi.alternatives().try(Joi.string().trim().max(64), Joi.number().integer()).allow(null).optional(),
            city_name: Joi.string().trim().max(160).allow('', null).optional(),
            district: Joi.string().trim().max(160).allow('', null).optional(),
            postcode: Joi.string().trim().max(20).allow('', null).optional(),
        }).unknown(false),
    };

    deleteOrder = {
        params: Joi.object({
            id: Joi.string().uuid().required().messages({
                'string.uuid': 'Order ID must be a valid UUID',
                'any.required': 'Order ID is required'
            })
        })
    };

    // Legacy route validators (for backward compatibility)
    // POST /order/update - expects order_id in body or query
    legacyUpdate = {
        body: Joi.object({
            order_id: Joi.string().uuid().optional(),
            id: Joi.string().uuid().optional(),
            order_status: Joi.string().valid('draft', 'confirmed', 'processing', 'completed', 'cancelled').optional(),
            payment_status: Joi.string().valid('pending', 'paid', 'unpaid', 'refunded', 'partially_paid').optional(),
            fulfillment_status: Joi.string().valid('unfulfilled', 'fulfilled', 'cancelled', 'partially_fulfilled').optional(),
            payment_method: Joi.string().trim().min(1).max(30).optional(),
            note: Joi.string().trim().optional()
        }).min(1).messages({
            'object.min': 'At least one field to update is required'
        }).unknown(),
        query: Joi.object({
            order_id: Joi.string().uuid().optional(),
            id: Joi.string().uuid().optional()
        })
    };

    // POST /order/delete - expects order_id in body or query
    legacyDelete = {
        body: Joi.object({
            order_id: Joi.string().uuid().optional(),
            id: Joi.string().uuid().optional()
        }).or('order_id', 'id'),
        query: Joi.object({
            order_id: Joi.string().uuid().optional(),
            id: Joi.string().uuid().optional()
        }).or('order_id', 'id')
    };

    // GET /order/get - expects id in query
    legacyGet = {
        query: Joi.object({
            order_id: Joi.string().uuid().optional(),
            id: Joi.string().uuid().optional()
        }).or('order_id', 'id')
    };
}

module.exports = new OrderValidator();
