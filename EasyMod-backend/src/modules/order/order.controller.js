const orderService = require('./order.service');
const returnService = require('./return.service');
const crypto = require('crypto');
const { validationResult } = require('express-validator');
const { AppError } = require('../../utils/AppError');
const {
    normalizeCourierProvider,
    normalizeTrackingId,
    resolveCourierTrackingIdentity,
    trackingUnavailableMessage,
} = require('../delivery/tracking-identity');

/**
 * Phase 1 D4 (doc 05 §4): bounded ADDITIVE audit instrumentation for the web
 * order confirm/cancel paths, using the mobile-matched vocabulary
 * (ORDER_CONFIRMED / ORDER_CANCELLED on resource_type 'order') so the
 * dashboard RecentActivity feed is populated for web merchants too.
 *
 * This is OBSERVABILITY ONLY — no new endpoint, no new scope, no new write
 * authority over business entities. `required: false` plus the defensive
 * try/catch/.catch() below guarantee that an audit failure — module load,
 * DB connection, insert — NEVER changes the operation outcome or response.
 */
const recordWebOrderAudit = (req, order, action, extraMetadata = null) => {
    try {
        const AuditService = require('../audit/audit.service');
        const metadata = { source: 'WEB', order_number: order?.order_number ?? null };
        if (extraMetadata) Object.assign(metadata, extraMetadata);
        return AuditService.logOperation({
            userId: req.user?.userId ?? null,
            shopId: req.user?.shopId ?? null,
            action,
            resourceType: 'order',
            resourceId: order?.id ?? null,
            metadata,
        }, { required: false }).catch(() => {});
    } catch (_) {
        return Promise.resolve();
    }
};

const getIdempotencyKey = (req) => {
    const value = req.get?.('Idempotency-Key') ?? req.headers?.['idempotency-key'];
    if (value === undefined) return null;
    if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
        throw new AppError('Idempotency-Key must contain 1-128 safe characters', 400);
    }
    return value;
};

/**
 * Create a new order (legacy)
 */
const createOrder = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const idempotencyKey = getIdempotencyKey(req);
        const order = idempotencyKey
            ? await orderService.createOrder(req.user.userId, shopId, req.body, idempotencyKey)
            : await orderService.createOrder(req.user.userId, shopId, req.body);

        res.status(201).json({
            success: true,
            data: order
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Update an order (legacy)
 */
const updateOrder = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const order_id = req.body.order_id || req.body.id || req.query.order_id || req.query.id;
        if (!order_id) {
            throw new AppError('Order ID is required', 400);
        }
        const updateData = { ...req.body };
        delete updateData.order_id;
        delete updateData.id;
        const order = await orderService.updateOrder(
            order_id,
            req.user.userId,
            shopId,
            updateData
        );

        res.status(200).json({
            success: true,
            data: order
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get a single order (legacy)
 */
const getOrder = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const orderId = req.query.order_id || req.query.id;
        if (!orderId) {
            throw new AppError('Order ID is required', 400);
        }
        const order = await orderService.getOrderById(
            orderId,
            req.user.userId,
            shopId
        );

        res.status(200).json({
            success: true,
            data: order
        });
    } catch (error) {
        next(error);
    }
};

/**
 * List orders with filters (legacy)
 */
const listOrders = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        // M08 ORD-18 (F-27): the paged authority — `data` stays the array for
        // existing clients, and the new `meta` carries the HONEST total so the
        // workspace can paginate instead of silently truncating at 100.
        const filters = req.query; // Already validated
        const page = await orderService.listOrdersPage(
            req.user.userId,
            shopId,
            filters
        );

        res.status(200).json({
            success: true,
            data: page.rows,
            meta: { total: page.total, page: page.page, limit: page.limit, pages: page.pages },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * M08 ORD-16 (F-26/D13): authoritative filtered CSV export.
 * GET /orders/export — same filter authority as the list, 5000-row cap,
 * spreadsheet-formula injection escaped, scope echoed in header comment.
 */
const EXPORT_COLUMNS = [
    ['order_number', 'Order'],
    ['created_at', 'Date'],
    ['order_status', 'Order Status'],
    ['payment_status', 'Payment'],
    ['payment_method', 'Payment Method'],
    ['fulfillment_status', 'Fulfillment'],
    ['delivery_status', 'Delivery'],
    ['channel', 'Channel'],
    ['customer_name', 'Customer'],
    ['customer_phone', 'Phone'],
    ['items_summary', 'Items'],
    ['subtotal', 'Subtotal'],
    ['discount', 'Discount'],
    ['tax', 'Tax'],
    ['delivery_fee', 'Delivery Fee'],
    ['total', 'Total'],
];

const escapeCsvCell = (value) => {
    let text = value === null || value === undefined ? '' : String(value);
    // Formula injection: a leading =,+,-,@,tab,CR or LF turns the cell into an
    // executable formula in Excel/Sheets. Prefix neutralizes it.
    if (/^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
};

const exportOrders = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'No shop selected. Please login again.' }
            });
        }

        const { rows, truncated } = await orderService.getOrdersForExport(
            req.user.userId,
            shopId,
            req.query,
        );

        const lines = [EXPORT_COLUMNS.map(([, label]) => escapeCsvCell(label)).join(',')];
        for (const row of rows) {
            const plain = typeof row.toJSON === 'function' ? row.toJSON() : row;
            const items = Array.isArray(plain.order_items) && plain.order_items.length
                ? plain.order_items
                    .map((item) => `${item.quantity}x${item.price}`)
                    .join(' + ')
                : (Array.isArray(plain.items)
                    ? plain.items.map((item) => `${item.quantity}x${item.price ?? item.total ?? ''}`).join(' + ')
                    : '');
            const values = { ...plain, items_summary: items };
            lines.push(EXPORT_COLUMNS.map(([key]) => {
                const value = values[key];
                return escapeCsvCell(value instanceof Date ? value.toISOString() : value);
            }).join(','));
        }

        res.status(200);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="orders-${new Date().toISOString().slice(0, 10)}${truncated ? '-truncated' : ''}.csv"`);
        res.setHeader('X-Export-Truncated', truncated ? 'true' : 'false');
        res.send(lines.join('\r\n'));
    } catch (error) {
        next(error);
    }
};

/**
 * M08 ORD-19: order activity history. GET /orders/:id/activity
 */
const getOrderActivity = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'No shop selected. Please login again.' }
            });
        }
        const activity = await orderService.getOrderActivity(
            req.params.id,
            req.user.userId,
            shopId,
        );
        res.status(200).json({ success: true, data: activity });
    } catch (error) {
        next(error);
    }
};

/**
 * M08 ORD-17: controlled amendment. PATCH /orders/:id/amend
 */
const amendOrder = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'No shop selected. Please login again.' }
            });
        }
        const order = await orderService.amendOrder(
            req.params.id,
            req.user.userId,
            shopId,
            req.body,
        );
        res.status(200).json({ success: true, data: order });
    } catch (error) {
        next(error);
    }
};

/**
 * Delete an order (legacy)
 */
const deleteOrder = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const orderId = req.body.order_id || req.body.id || req.query.order_id || req.query.id;
        if (!orderId) {
            throw new AppError('Order ID is required', 400);
        }
        const result = await orderService.deleteOrder(
            orderId,
            req.user.userId,
            shopId
        );

        res.status(200).json({
            success: true,
            ...result
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Create a draft order
 */
const createDraftOrder = async (req, res, next) => {
    // Same as createOrder for now, since createOrder creates drafts
    return createOrder(req, res, next);
};

/**
 * Confirm a draft order
 */
const confirmOrder = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const orderId = req.params.orderId || req.params.id || req.body.orderId;
        if (!orderId) {
            throw new AppError('Order ID is required', 400);
        }

        const order = await orderService.confirmOrder(
            orderId,
            req.user.userId,
            shopId
        );

        // Additive observability only (see recordWebOrderAudit) — never fails the confirm.
        await recordWebOrderAudit(req, order, 'ORDER_CONFIRMED');

        res.status(200).json({
            success: true,
            data: order
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Worklist chip counts for the Orders page.
 */
const getOrderCounts = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const counts = await orderService.getOrderWorklistCounts(req.user.userId, shopId);

        res.status(200).json({
            success: true,
            data: counts
        });
    } catch (error) {
        next(error);
    }
};

/**
 * RESTful: Get orders with pagination and filters
 */
const getOrders = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const options = req.query; // Already validated
        // M08 ORD-18 (F-27): paged authority — `data` stays the array for
        // existing clients; `meta` carries the honest server total so the
        // workspace can paginate instead of silently truncating at 100.
        const result = await orderService.listOrdersPage(req.user.userId, shopId, options);

        res.status(200).json({
            success: true,
            data: result.rows,
            meta: { total: result.total, page: result.page, limit: result.limit, pages: result.pages },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * RESTful: Get order by ID
 */
const getOrderById = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const { id } = req.params; // Already validated
        const order = await orderService.getOrderById(id, req.user.userId, shopId);

        res.status(200).json({
            success: true,
            data: order
        });
    } catch (error) {
        next(error);
    }
};

/**
 * V2: Get orders by customer
 */
const getOrdersByCustomer = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const { customerId } = req.params;
        const orders = await orderService.getOrdersByCustomer(
            req.user.userId,
            shopId,
            customerId,
            req.query
        );

        res.status(200).json({
            orders: orders.map(order => ({
                order_id: order.id,
                status: order.order_status,
                total: order.total,
                created_at: order.created_at
            })),
            total: orders.length
        });
    } catch (error) {
        next(error);
    }
};

/**
 * V2: Cancel order
 */
const cancelOrder = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const { orderId } = req.params;
        const { reason, customer_id } = req.body;

        const order = await orderService.cancelOrder(
            req.user.userId,
            shopId,
            orderId,
            reason,
            customer_id
        );

        // Additive observability only (see recordWebOrderAudit) — never fails the cancel.
        await recordWebOrderAudit(req, order, 'ORDER_CANCELLED', { reason: reason ?? null });

        res.status(200).json({
            success: true,
            data: order,
            order_id: order.id,
            status: order.order_status,
            refund_status: 'pending',
            updated_at: order.updated_at
        });
    } catch (error) {
        next(error);
    }
};

/**
 * V2: Create return request
 */
const createReturnRequest = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const { orderId } = req.params;
        const request = await orderService.createReturnRequest(
            req.user.userId,
            shopId,
            orderId,
            req.body
        );

        res.status(201).json({
            return_request_id: request.id,
            status: request.status,
            created_at: request.created_at
        });
    } catch (error) {
        next(error);
    }
};

/**
 * RESTful: Create order
 */
const createOrderRest = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const idempotencyKey = getIdempotencyKey(req);
        const order = idempotencyKey
            ? await orderService.createOrder(req.user.userId, shopId, req.body, idempotencyKey)
            : await orderService.createOrder(req.user.userId, shopId, req.body);

        res.status(201).json({
            success: true,
            data: order
        });
    } catch (error) {
        next(error);
    }
};

/**
 * RESTful: Update order by ID
 * Only orders in 'pending' or 'draft' status can be edited.
 * Edits to 'processing', 'shipped', or 'delivered' orders are rejected with 409.
 * All changes are recorded in the order metadata audit_log.
 */
const updateOrderById = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const { id } = req.params; // Already validated
        const order = await orderService.updateOrder(
            id,
            req.user.userId,
            shopId,
            req.body // Already validated
        );

        res.status(200).json({
            success: true,
            data: order
        });
    } catch (error) {
        next(error);
    }
};

/**
 * RESTful: Delete order by ID
 */
const deleteOrderById = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const { id } = req.params; // Already validated
        const result = await orderService.deleteOrder(
            id,
            req.user.userId,
            shopId
        );

        res.status(200).json({
            success: true,
            ...result
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Feature: Send tracking notification to customer
 * POST /orders/:id/send-tracking
 */
const sendTrackingNotification = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'No shop selected. Please login again.'
                }
            });
        }

        const { id } = req.params;
        const { trackingNumber, courier, estimatedDelivery } = req.body;

        if (!trackingNumber || !courier) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: 'trackingNumber and courier are required'
                }
            });
        }

        const orderTrackingService = require('./order-tracking.service');
        const result = await orderTrackingService.sendTrackingNotification(id, shopId, {
            trackingNumber,
            courier,
            estimatedDelivery: estimatedDelivery || null
        });

        res.status(200).json({
            success: true,
            data: result
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Bug #7: Bulk order import.
 * POST /orders/bulk
 * Body: { orders: [ { customer_name, customer_phone, delivery_address, items: [...], ... } ] }
 * Returns per-row results so the frontend can show which rows succeeded and which failed.
 */
const bulkCreateOrders = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'No shop selected. Please login again.' }
            });
        }

        // M08 ORD-12 (F-12): shape validation now lives on the route
        // (orderValidator.bulkCreateOrders). Execution is bounded (5 concurrent
        // creates, not 500 stampeded) and every row carries a deterministic
        // idempotency identity — re-running a failed import replays rows
        // instead of duplicating orders.
        const { orders, batch_id: batchId } = req.body;
        if (!Array.isArray(orders) || orders.length === 0) {
            return res.status(400).json({
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'orders must be a non-empty array' }
            });
        }

        if (orders.length > 500) {
            return res.status(400).json({
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'Maximum 500 orders per bulk import' }
            });
        }

        const settled = [];
        const workerCount = Math.min(5, orders.length);
        let cursor = 0;
        // M08 review M-4: a canonical hash of the row binds the per-row
        // idempotency identity to its CONTENT. Re-running a corrected row under
        // the same batch identity yields an honest 409, never a silent replay
        // of the old wrong order. Keys sorted so field order can't change it.
        const canonicalRowHash = (row) => {
            const normalize = (value) => {
                if (Array.isArray(value)) return value.map(normalize);
                if (value && typeof value === 'object') {
                    return Object.keys(value).sort().reduce((acc, key) => {
                        acc[key] = normalize(value[key]);
                        return acc;
                    }, {});
                }
                return value;
            };
            return crypto.createHash('sha256').update(JSON.stringify(normalize(row))).digest('hex');
        };
        const workers = Array.from({ length: workerCount }, async () => {
            while (cursor < orders.length) {
                const index = cursor++;
                const orderData = orders[index];
                try {
                    const order = await orderService.createOrder(
                        req.user.userId,
                        shopId,
                        orderData,
                        `bulk:${String(batchId).slice(0, 48)}:${index + 1}`,
                        { payloadHash: canonicalRowHash(orderData) },
                    );
                    settled[index] = { index: index + 1, success: true, order_id: order.id, order_number: order.order_number };
                } catch (err) {
                    settled[index] = { index: index + 1, success: false, error: err.message, code: err.code || null };
                }
            }
        });
        await Promise.all(workers);

        const succeeded = settled.filter(r => r.success).length;
        const failed    = settled.filter(r => !r.success).length;

        res.status(207).json({
            success: true,
            summary: { total: orders.length, succeeded, failed },
            results: settled
        });
    } catch (error) {
        next(error);
    }
};

/**
 * D3: Initiate a return request for a delivered order
 * POST /orders/:orderId/return
 * Body: { customerId?, reason }
 */
const initiateReturn = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'No shop selected. Please login again.' }
            });
        }

        const { orderId } = req.params;
        const { customerId, reason } = req.body;

        const result = await returnService.initiateReturn(shopId, orderId, customerId, reason);
        res.status(201).json({ success: true, data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * D3: Update return status for an order
 * PATCH /orders/:orderId/return/status
 * Body: { status }
 */
const updateReturnStatus = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'No shop selected. Please login again.' }
            });
        }

        const { orderId } = req.params;
        const { status } = req.body;

        if (!status) {
            return res.status(400).json({
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'status is required' }
            });
        }

        // M08 ORD-14: the decision is attributed to the authenticated member;
        // owner/admin authority is verified by the service against UserShop.
        const result = await returnService.updateReturnStatus(shopId, orderId, status, {
            userId: req.user.userId || req.user.id,
        });
        res.status(200).json({ success: true, data: result });
    } catch (error) {
        next(error);
    }
};

/**
 * D3: List all return requests for the shop
 * GET /orders/returns
 */
const getReturnRequests = async (req, res, next) => {
    try {
        const { shopId } = req.user;
        if (!shopId) {
            return res.status(400).json({
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'No shop selected. Please login again.' }
            });
        }

        const filters = req.query;
        const result = await returnService.getReturnRequests(shopId, filters, {
            page: req.query.page,
            limit: req.query.limit,
        });
        res.status(200).json({ success: true, data: result.rows, meta: result.meta });
    } catch (error) {
        next(error);
    }
};

/**
 * Read-only pre-flight for the booking modal.
 *
 * Answers "can this courier reach this order's address?" without booking
 * anything. UNCERTAIN and CHECK_UNAVAILABLE are valid answers: the UI shows
 * them honestly instead of pretending the destination is verified.
 */
const getCourierEligibility = async (req, res, next) => {
    try {
        const { orderId } = req.params;
        const shopId = req.user?.shopId;
        if (!shopId) {
            return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Shop ID required' } });
        }

        const { Order } = require('../entities');
        const order = await Order.findOne({ where: { id: orderId, shop_id: shopId } });
        if (!order) {
            return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
        }

        const eligibility = await orderService.getCourierDestinationEligibility(order, {
            shopId,
            provider: req.query.provider || null,
        });

        res.status(200).json({ success: true, data: eligibility });
    } catch (error) {
        next(error);
    }
};

/**
 * Record the delivery area the merchant confirmed for one courier.
 *
 * The body names directory ids; the server re-reads the courier's directory and
 * stores only what it confirmed. This is the correction path for an order whose
 * address text the courier's directory could not match.
 */
const confirmCourierDestination = async (req, res, next) => {
    try {
        const { orderId } = req.params;
        const shopId = req.user?.shopId;
        const userId = req.user?.userId || req.user?.id || req.userId || null;
        if (!shopId) {
            return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Shop ID required' } });
        }
        const result = await orderService.confirmCourierDestination(orderId, userId, shopId, req.body || {});
        res.status(200).json({ success: true, data: result });
    } catch (error) {
        next(error);
    }
};

const bookCourier = async (req, res, next) => {
    try {
        const { orderId } = req.params;
        const shopId = req.user?.shopId;
        const {
            provider,
            recipient_name,
            recipient_phone,
            recipient_address,
            weight_kg,
            item_weight,
            item_description,
            delivery_type,
            item_type,
            note,
        } = req.body;

        if (!shopId) {
            return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Shop ID required' } });
        }

        const { Order } = require('../entities');
        const order = await Order.findOne({ where: { id: orderId, shop_id: shopId } });
        if (!order) {
            return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
        }

        const result = await orderService.bookForOrder(order, {
            shopId,
            provider: provider || null,
            requireAiDefault: !provider,
            trigger: 'MANUAL',
            mutationAuthority: { kind: 'human', userId: req.user?.userId || req.user?.id },
            overrides: {
                // These fields remain accepted for the legacy endpoint, but the
                // canonical helper prefers persisted order values over them.
                recipient_name,
                recipient_phone,
                recipient_address,
                item_weight: item_weight ?? weight_kg,
                item_description,
                delivery_type,
                item_type,
                note,
            },
        });

        if (result?.blocked && result.status === 'courier_setup_required') {
            return res.status(409).json({
                success: false,
                error: {
                    code: 'COURIER_SETUP_REQUIRED',
                    message: 'Courier setup is required before booking this order',
                    missing: result.missing || [],
                    provider: result.provider || null,
                },
            });
        }

        // RTO Shield v2: the order must be verified (or approved by an
        // owner/admin) before a parcel is booked. Enforced server-side in
        // bookForOrder; this only reports it.
        if (result?.blocked && result.status === 'confidence_hold') {
            return res.status(409).json({
                success: false,
                error: {
                    code: result.engine_failure ? 'ORDER_CONFIDENCE_UNAVAILABLE' : 'ORDER_CONFIDENCE_HOLD',
                    message: result.engine_failure
                        ? 'Order checks are temporarily unavailable. Try again shortly.'
                        : 'This order needs verification before a courier can be booked',
                    decision: result.decision,
                    reasons: result.reasons || [],
                    decision_version: result.decision_version,
                },
            });
        }

        if (result?.blocked && result.status === 'tracking_unavailable') {
            const code = result.code === 'COURIER_DISPATCH_PROVIDER_UNAVAILABLE'
                ? result.code
                : 'COURIER_TRACKING_UNAVAILABLE';
            return res.status(409).json({
                success: false,
                error: {
                    code,
                    message: trackingUnavailableMessage(code),
                    provider: normalizeCourierProvider(result.provider),
                },
            });
        }

        if (result?.blocked) {
            return res.status(409).json({
                success: false,
                error: {
                    code: 'COURIER_DISPATCH_INDETERMINATE',
                    message: 'Do not book again until the existing courier dispatch has been reconciled.',
                    provider: normalizeCourierProvider(result.provider),
                },
            });
        }

        if (result?.failed) {
            return res.status(502).json({
                success: false,
                error: {
                    code: 'COURIER_BOOKING_FAILED',
                    message: result.reason || 'Courier booking failed',
                },
            });
        }

        const trackingIdentity = resolveCourierTrackingIdentity(
            result?.provider,
            result?.tracking_code,
            result?.consignment_id,
        );
        if (!trackingIdentity) {
            const code = normalizeCourierProvider(result?.provider)
                ? 'COURIER_TRACKING_UNAVAILABLE'
                : 'COURIER_DISPATCH_PROVIDER_UNAVAILABLE';
            return res.status(409).json({
                success: false,
                error: { code, message: trackingUnavailableMessage(code) },
            });
        }

        res.json({
            success: true,
            data: {
                tracking_id: trackingIdentity.trackingNumber,
                consignment_id: normalizeTrackingId(result.consignment_id),
                provider: trackingIdentity.provider,
                booked_at: new Date().toISOString(),
            }
        });
    } catch (error) {
        // IC-V1 (review F2): the service throws structured AppErrors (409
        // DRAFT_ORDER_NOT_BOOKABLE, 403 TENANT_MISMATCH, 400 VALIDATION_ERROR)
        // that must reach merchants with their declared code/status; unstructured
        // failures keep the historical COURIER_BOOKING_FAILED wrap untouched.
        const declared = Number(error.statusCode || error.status);
        if (Number.isInteger(declared) && declared >= 400 && declared < 500) {
            return res.status(declared).json({
                success: false,
                error: {
                    code: error.code || 'COURIER_BOOKING_REJECTED',
                    message: error.message,
                    ...(Array.isArray(error.details?.reasons) ? { reasons: error.details.reasons } : {}),
                },
            });
        }
        const statusCode = error.message?.includes('No active delivery') ? 400 : 500;
        res.status(statusCode).json({
            success: false,
            error: { code: 'COURIER_BOOKING_FAILED', message: error.message }
        });
    }
};

module.exports = {
    // RESTful methods
    getOrders,
    getOrderCounts,
    getOrderById,
    getOrdersByCustomer,
    cancelOrder,
    createReturnRequest,
    createOrderRest,
    updateOrderById,
    deleteOrderById,
    bulkCreateOrders,
    // M08 ORD-16/17/19
    exportOrders,
    amendOrder,
    getOrderActivity,
    // Return automation (D3)
    initiateReturn,
    updateReturnStatus,
    getReturnRequests,
    // Legacy methods (for backward compatibility)
    createOrder,
    updateOrder,
    getOrder,
    listOrders,
    deleteOrder,
    createDraftOrder,
    confirmOrder,
    getCourierEligibility,
    confirmCourierDestination,
    bookCourier
};
