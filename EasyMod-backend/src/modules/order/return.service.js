const {
    Order,
    UserShop,
    Invoice,
    Customer,
    OrderReturn,
    PartnerBillingAdjustment,
} = require('../entities');
const { AppError } = require('../../utils/AppError');
const { v4: uuidv4 } = require('uuid');
const { sequelize } = require('../../utils/database/database-setup');
const { Op, literal } = require('sequelize');
const deliveredOrderBilling = require('../commercial/delivered-order-billing.service');

/**
 * Verify user has access to the shop
 */
const verifyShopAccess = async (userId, shopId) => {
    const userShop = await UserShop.findOne({
        where: { user_id: userId, shop_id: shopId, is_active: true }
    });
    if (!userShop) {
        throw new AppError('You do not have access to this shop', 403);
    }
    return userShop;
};

const parseMetadata = (value) => {
    if (!value) return {};
    if (typeof value === 'string') {
        try { return JSON.parse(value); } catch (_) { return {}; }
    }
    return value;
};

const getInvoicePeriod = (invoice) => {
    let start = invoice.billing_period_start ? new Date(invoice.billing_period_start) : null;
    let end = invoice.billing_period_end ? new Date(invoice.billing_period_end) : null;
    if (!start || Number.isNaN(start.getTime())) {
        const label = String(invoice.billing_period || '');
        const numeric = label.match(/^(\d{4})-(\d{1,2})$/);
        const named = label.match(/^([A-Za-z]+)\s+(\d{4})$/);
        let year;
        let month;
        if (numeric) {
            year = Number(numeric[1]);
            month = Number(numeric[2]) - 1;
        } else if (named) {
            year = Number(named[2]);
            month = new Date(`${named[1]} 1, ${year}`).getMonth();
        }
        if (Number.isInteger(year) && month >= 0 && month <= 11) {
            start = new Date(Date.UTC(year, month, 1));
        }
    }
    if (!start || Number.isNaN(start.getTime())) {
        const createdAt = invoice.created_at || invoice.paid_at;
        if (createdAt) {
            const anchor = new Date(createdAt);
            if (!Number.isNaN(anchor.getTime())) {
                start = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), 1));
            }
        }
    }
    if (start && (!end || Number.isNaN(end.getTime()))) {
        end = new Date(start);
        end.setUTCMonth(end.getUTCMonth() + 1);
    }
    return start && end ? { start, end } : null;
};

const isPartnerInvoice = (invoice) => {
    if (invoice.invoice_type === 'partner_per_order' || invoice.invoice_type === 'delivered_order') return true;
    const metadata = parseMetadata(invoice.metadata);
    if (String(metadata.model || '').toUpperCase() === 'DELIVERED_ORDER') return true;
    return [metadata.plan_code, metadata.planCode, metadata.plan_name, metadata.planName, metadata.billing_model]
        .some(value => String(value || '').toUpperCase().includes('PARTNER')
            || String(value || '').toLowerCase() === 'per_order');
};

const calculateLegacyPartnerCharge = (deliveredOrders) => {
    let remaining = Math.max(0, Number(deliveredOrders) || 0);
    let total = 0;
    let previousMax = 0;
    for (const tier of [{ upTo: 500, rateBdt: 15 }, { upTo: 1000, rateBdt: 12 }, { upTo: null, rateBdt: 10 }]) {
        if (remaining <= 0) break;
        const bracketSize = tier.upTo === null ? remaining : tier.upTo - previousMax;
        const ordersInBracket = Math.min(remaining, bracketSize);
        total += ordersInBracket * tier.rateBdt;
        remaining -= ordersInBracket;
        if (tier.upTo !== null) previousMax = tier.upTo;
    }
    return total;
};

/**
 * Find the invoice that already charged this order's delivery.
 *
 * `invoiceIdHint` short-circuits the search when the billing line itself names
 * the invoice (ADR-0011): the line is the authoritative link, and re-deriving
 * it from dates could miss a boundary.
 */
const findPartnerInvoiceForOrder = async (shopId, order, transaction, invoiceIdHint = null) => {
    if (invoiceIdHint && typeof Invoice.findByPk === 'function') {
        const hinted = await Invoice.findByPk(invoiceIdHint, {
            transaction,
            ...(transaction?.LOCK?.UPDATE ? { lock: transaction.LOCK.UPDATE } : {}),
        });
        if (hinted && String(hinted.shop_id) === String(shopId)) return hinted;
    }

    const where = {
        shop_id: shopId,
        status: { [Op.in]: ['pending', 'overdue', 'paid'] },
        invoice_type: {
            [Op.in]: ['partner_per_order', 'delivered_order', 'monthly_subscription', 'yearly_subscription'],
        },
    };
    let invoices = [];
    if (typeof Invoice.findAll === 'function') {
        invoices = await Invoice.findAll({
            where,
            order: [['billing_period_end', 'DESC']],
            transaction,
            lock: transaction.LOCK?.UPDATE,
        });
    } else if (typeof Invoice.findOne === 'function') {
        const invoice = await Invoice.findOne({
            where: {
                ...where,
                invoice_type: 'partner_per_order',
                billing_period_start: { [Op.lte]: order.delivered_at || order.updated_at },
                billing_period_end: { [Op.gt]: order.delivered_at || order.updated_at },
            },
            order: [['paid_at', 'DESC']],
            transaction,
            lock: transaction.LOCK?.UPDATE,
        });
        if (invoice) invoices = [invoice];
    }

    const deliveryDate = new Date(order.delivered_at || order.updated_at);
    return invoices
        .filter(isPartnerInvoice)
        .find((invoice) => {
            const period = getInvoicePeriod(invoice);
            return !period || (deliveryDate >= period.start && deliveryDate < period.end);
        }) || null;
};

const getPartnerRate = async (invoice, shopId, transaction) => {
    const metadata = parseMetadata(invoice.metadata);

    // ADR-0011 invoices record the contract unit price in poisha. It is the
    // exact price charged, so it wins over any legacy derivation.
    const unitPriceMinor = Number(metadata.unit_price_minor ?? metadata.unitPriceMinor);
    if (Number.isFinite(unitPriceMinor) && unitPriceMinor > 0) {
        return unitPriceMinor / 100;
    }

    const explicitRate = Number(
        metadata.rate_bdt
        ?? metadata.rateBdt
        ?? metadata.rate_per_order
        ?? metadata.partner_rate_bdt
        ?? metadata.partnerRateBdt,
    ) || 0;

    let deliveredOrders = Number(
        metadata.delivered_orders
        ?? metadata.deliveredOrders
        ?? metadata.partner_orders
        ?? metadata.partnerOrders
        ?? metadata.orders_count
        ?? metadata.orderCount,
    ) || 0;
    const period = getInvoicePeriod(invoice);
    if (!deliveredOrders && period && typeof Order.count === 'function') {
        deliveredOrders = await Order.count({
            where: {
                shop_id: shopId,
                order_status: 'delivered',
                delivered_at: { [Op.gte]: period.start, [Op.lt]: period.end },
            },
            transaction,
        });
    }
    if (explicitRate > 0) return explicitRate;

    const historicalAggregate = Number(
        metadata.gross_partner_charge
        ?? metadata.grossPartnerCharge
        ?? metadata.partner_charge
        ?? metadata.partnerCharge
        ?? metadata.total_charge
        ?? metadata.charge_bdt
        ?? (invoice.invoice_type === 'partner_per_order' ? invoice.amount : 0),
    ) || 0;
    if (historicalAggregate > 0 && deliveredOrders > 0) {
        // Preserve the effective rate actually charged by legacy progressive
        // invoices instead of applying today's flat band to an old return.
        return historicalAggregate / deliveredOrders;
    }
    if (deliveredOrders > 0) {
        return calculateLegacyPartnerCharge(deliveredOrders) / deliveredOrders;
    }
    const { getPartnerOrderTier } = require('../subscription/subscription.legacy-plans');
    return getPartnerOrderTier(deliveredOrders)?.rateBdt || 0;
};


/**
 * M08 ORD-14 — ONE authoritative return lifecycle (F-09/F-11).
 *
 * Before this pass two disjoint systems existed: `order_returns` rows (no
 * shop_id, invisible to the merchant list, unvalidated customer refs) and an
 * order.metadata workflow (returnRequested/returnRef/returnStatus). The row is
 * now the single lifecycle authority; the metadata keys are maintained as a
 * COMPATIBILITY MIRROR for readers that have not switched yet (the buyer
 * receipt + old inbox links), never as the decision source:
 *
 *   • initiate/approve/reject/receive all run in ONE transaction holding the
 *     order row FOR UPDATE — no unlocked read-modify-write;
 *   • the ADR-0011 reversal rule is preserved VERBATIM for approvals
 *     (before-invoicing line conversion / credit ledger after invoicing);
 *   • APPROVAL ≠ RECEIPT: stock is restored only on `received`, exactly once,
 *     replayed through the recorded deduction provenance (ORD-02) — the old
 *     product-level `increment` for every item (including variant-bound
 *     lines) is gone (D8);
 *   • the merchant list reads the ROW table (indexed by shop), not a
 *     full-shop scan; pre-M08 metadata-only requests are backfilled into rows
 *     once per shop (idempotent, audit-marked).
 *
 * Legacy mapping note: pre-M08 `approved` ALREADY restored product-level
 * stock for every item. Backfilled approved/refunded rows are marked as
 * received with `inventory_restored` recorded on the order so the receive
 * step cannot double-restore. The known pre-M08 variant-vs-product
 * mis-restoration on those historical rows is a data-reconciliation
 * limitation (documented in the mission record), not silently re-derived.
 */

const RETURN_STATUS_ALIAS = {
    pending: 'pending_approval',
    approved: 'approved',
    rejected: 'rejected',
    received: 'received',
    refunded: 'approved', // legacy terminal alias: reversal recorded, receipt unknown
};
const DECISION_STATUSES = new Set(['approved', 'rejected', 'refunded']);
// M08 review M-6: legacy rows stored 'refunded' (the pre-M08 terminal alias).
// Goods for those decisions were never explicitly received, so the receive
// step must accept them — restock stays provenance-guarded and once-only.
const RECEIVABLE_STATUSES = new Set(['approved', 'refunded']);
// ADR-0011: financial reversal happens on the approval decision (unchanged).
const REVERSAL_STATUSES = new Set(['approved', 'refunded']);

const readMeta = (order) => {
    let meta = order?.metadata || {};
    if (typeof meta === 'string') {
        try { meta = JSON.parse(meta); } catch (_) { meta = {}; }
    }
    return meta;
};

const mirrorReturnMetadata = (meta, { returnRef, returnStatus, reason, requestedAt, updatedAt, receivedAt }) => {
    const mirrored = { ...meta };
    if (returnRef !== undefined) mirrored.returnRef = returnRef;
    if (returnStatus !== undefined) {
        mirrored.returnRequested = returnStatus !== 'cancelled';
        mirrored.returnStatus = returnStatus;
    }
    if (reason !== undefined) mirrored.returnReason = reason;
    if (requestedAt !== undefined) mirrored.returnRequestedAt = requestedAt;
    if (updatedAt !== undefined) mirrored.returnStatusUpdatedAt = updatedAt;
    if (receivedAt !== undefined) mirrored.returnReceivedAt = receivedAt;
    return mirrored;
};

/**
 * Idempotent metadata -> row backfill per shop (M08 review M-3 rewrite).
 *
 * - SQLite: json_extract returns 1 (not 'true') for JSON booleans — the
 *   predicate compares both spellings.
 * - Candidates EXCLUDE orders that already have a row (NOT EXISTS), ordered
 *   oldest-first, and page through in a loop — a flat LIMIT 500 could be
 *   consumed entirely by already-backfilled mirror rows and strand the true
 *   legacy tail forever.
 * - The shop is marked complete only after a pass that found nothing.
 * - The order row is FOR UPDATE-locked before insert, so two concurrent
 *   first-reads cannot create duplicate return rows.
 */
const backfilledShops = new Set();
const backfillLegacyReturns = async (shopId, transaction) => {
    if (backfilledShops.has(shopId)) return;
    if (typeof OrderReturn?.create !== 'function' || typeof OrderReturn.findOne !== 'function') return;

    const dialect = sequelize.getDialect();
    const jsonPredicate = dialect === 'postgres'
        ? literal("metadata->>'returnRequested' = 'true'")
        : dialect === 'sqlite'
            ? literal("json_extract(metadata, '$.returnRequested') IN ('true', 1)")
            : null;
    // Exclude orders that already have a row INSIDE the query — otherwise a
    // shop whose mirror-rows exceed the window strands the legacy tail.
    // NOTE: Sequelize emits `FROM "orders" AS "Order"` (verified), so the
    // correlated reference must use that exact quoted alias.
    const notBackfilled = dialect === 'postgres' || dialect === 'sqlite'
        ? literal('NOT EXISTS (SELECT 1 FROM order_returns r WHERE r.order_id = "Order".id)')
        : null;

    for (let pass = 0; pass < 20; pass += 1) {
        let candidates = [];
        try {
            candidates = await Order.findAll({
                where: {
                    shop_id: shopId,
                    [Op.and]: [jsonPredicate, notBackfilled].filter(Boolean),
                },
                limit: 200,
                order: [['created_at', 'ASC']],
                transaction,
            });
            if (!jsonPredicate) {
                candidates = candidates.filter((o) => readMeta(o).returnRequested === true);
            }
        } catch (err) {
            // The primary path failed (often a dialect quirk). Log it — a
            // swallowed error here previously surfaced only as a poisoned
            // transaction downstream. Retry with a plain scan; if the
            // transaction itself is aborted, propagate honestly.
            console.warn('Legacy returns backfill: JSON predicate path failed, scanning', {
                code: err && err.code ? String(err.code) : 'BACKFILL_SCAN_FALLBACK',
            });
            candidates = (await Order.findAll({
                where: { shop_id: shopId },
                limit: 500,
                order: [['created_at', 'ASC']],
                transaction,
            })).filter((o) => readMeta(o).returnRequested === true);
        }
        if (!candidates.length) {
            backfilledShops.add(shopId);
            return;
        }

        let createdAny = false;
        for (const order of candidates) {
            const meta = readMeta(order);
            if (meta.returnRequested !== true) continue;
            // Lock the order row so a concurrent backfill/decision cannot
            // race a duplicate insert.
            const lockedQuery = { where: { id: order.id }, transaction };
            if (transaction?.LOCK?.UPDATE) lockedQuery.lock = transaction.LOCK.UPDATE;
            const locked = await Order.findOne(lockedQuery);
            if (!locked) continue;
            const lockedMeta = readMeta(locked);
            if (lockedMeta.returnRequested !== true) continue;
            const existing = await OrderReturn.findOne({ where: { order_id: order.id }, transaction });
            if (existing) continue;
            const legacyStatus = RETURN_STATUS_ALIAS[String(lockedMeta.returnStatus || 'pending')] || 'pending_approval';
            const restockedBefore = DECISION_STATUSES.has(String(lockedMeta.returnStatus || '')) && legacyStatus === 'approved';
            await OrderReturn.create({
                shop_id: shopId,
                order_id: order.id,
                customer_id: lockedMeta.returnCustomerId || locked.customer_id || null,
                reference: lockedMeta.returnRef || `RET-LEGACY-${String(order.id).slice(0, 8)}`,
                reason: lockedMeta.returnReason || null,
                items: [],
                description: null,
                status: legacyStatus,
                received_at: restockedBefore ? (lockedMeta.returnStatusUpdatedAt || locked.updatedAt || new Date()) : null,
                processed_by: null,
            }, { transaction });
            createdAny = true;
            if (restockedBefore) {
                // The legacy approval already moved product-level stock. Record the
                // restore marker so the new receive step cannot double-restore.
                await locked.update({
                    metadata: {
                        ...lockedMeta,
                        inventory_restored: {
                            at: (lockedMeta.returnStatusUpdatedAt || locked.updatedAt || new Date()).toISOString(),
                            from_facts: false,
                            legacy: 'pre-m08-approval-restore',
                        },
                    },
                }, { transaction });
            }
        }
        // Progress is guaranteed (created rows drop out of the next window via
        // NOT EXISTS). A pass that fetched a full window but created nothing
        // means nothing matched the metadata test — stop, don't spin.
        if (!createdAny && candidates.length) break;
        if (candidates.length < 200) break;
    }
    backfilledShops.add(shopId);
};

/**
 * Initiate a return request on a delivered order (customer or merchant side).
 */
const initiateReturn = async (shopId, orderId, customerId, reason) => {
    const returnRow = await sequelize.transaction(async (transaction) => {
        const query = { where: { id: orderId, shop_id: shopId }, transaction };
        if (transaction?.LOCK?.UPDATE) query.lock = transaction.LOCK.UPDATE;
        const order = await Order.findOne(query);
        if (!order) throw new AppError('Order not found', 404);
        // M08 review M-1: a return is initiated on an order whose goods were
        // delivered and are now coming back. That is either a live `delivered`
        // order OR a `cancelled` order that carries delivered_at — the exact
        // shape a `partial_returned`/`returned` courier webhook leaves behind.
        // Without the second case, the units a PARTIAL return sends back are
        // stranded: the webhook restores nothing (unproven which items), the
        // order is cancelled, and this endpoint would refuse to open a return.
        // (A FULL `returned` already restored via the webhook; the restore-once
        // marker makes a later receive a no-op, so allowing it here is safe.)
        const wasDelivered = order.order_status === 'delivered'
            || (order.order_status === 'cancelled' && order.delivered_at);
        if (!wasDelivered) {
            throw new AppError(
                `Return can only be initiated for a delivered order. Current status: '${order.order_status}'`,
                400,
                'RETURN_ORDER_NOT_DELIVERED',
            );
        }

        await backfillLegacyReturns(shopId, transaction);
        const existing = await OrderReturn.findOne({ where: { order_id: orderId }, transaction });
        if (existing && existing.status !== 'rejected') {
            throw new AppError('A return request already exists for this order', 409);
        }

        const meta = readMeta(order);
        if (meta.returnRequested && meta.returnStatus !== 'rejected') {
            throw new AppError('A return request already exists for this order', 409);
        }

        // M08 review M-8: the request body's customer_id must belong to THIS
        // shop (or be absent) — never a cross-tenant reference. Mirrors
        // createReturnRequest's validation; the order's own customer is the
        // fallback.
        let resolvedCustomerId = order.customer_id || null;
        if (customerId) {
            const scoped = typeof Customer?.findOne === 'function'
                ? await Customer.findOne({ where: { id: customerId, shop_id: shopId }, attributes: ['id'], transaction })
                : null;
            if (!scoped) {
                throw new AppError('Customer does not belong to this shop', 400);
            }
            resolvedCustomerId = customerId;
        }

        // M08 review minor-10: a Date.now() reference collides across shops and
        // same-ms rows (and the FE keys on it). Use the row uuid for uniqueness.
        const returnRef = `RET-${uuidv4()}`;
        const now = new Date();
        const row = existing || (typeof OrderReturn.build === 'function'
            ? OrderReturn.build()
            : OrderReturn.create({ shop_id: shopId, order_id: orderId, status: 'pending_approval' }));
        Object.assign(row, {
            shop_id: shopId,
            order_id: orderId,
            customer_id: resolvedCustomerId,
            reference: returnRef,
            reason: reason || null,
            description: meta.returnDescription || null,
            items: [],
            status: 'pending_approval',
            received_at: null,
            processed_by: null,
        });
        await row.save({ transaction });

        await order.update({
            metadata: mirrorReturnMetadata(meta, {
                returnRef,
                returnStatus: 'pending',
                reason: reason || null,
                requestedAt: now,
                updatedAt: now,
            }),
        }, { transaction });
        return row;
    });

    return {
        returnRef: returnRow.reference,
        orderId: returnRow.order_id,
        orderNumber: returnRow.order?.order_number || null,
    };
};

/**
 * Move a return through its lifecycle.
 * status: 'approved' | 'rejected' | 'received' | 'refunded' (legacy alias of
 * approved — reversal recorded; receipt stays explicit).
 * actor: { userId, role } — decision moves (approve/reject/refund) require
 * owner/admin; receiving goods is a warehouse step (owner/admin too, kept
 * strict until the role model grows a staff surface).
 */
const updateReturnStatus = async (shopId, orderId, status, actor = {}) => {
    if (!RETURN_STATUS_ALIAS[status]) {
        throw new AppError('Invalid return status. Must be approved, rejected, or received', 400);
    }
    if (typeof actor.userId !== 'string' || !actor.userId) {
        throw new AppError('A shop member must record the return decision', 403, 'RETURN_ACTOR_REQUIRED');
    }
    const userShop = await verifyShopAccess(actor.userId, shopId);
    const role = String(actor.role || userShop?.role || '').trim().toLowerCase();
    if (!['owner', 'admin'].includes(role)) {
        throw new AppError(
            'Only the shop owner or an admin can decide a return',
            403,
            'RETURN_DECISION_OWNER_ONLY',
        );
    }

    const stockInvalidations = [];
    let result;
    result = await sequelize.transaction(async (transaction) => {
            const query = { where: { id: orderId, shop_id: shopId }, transaction };
            if (transaction?.LOCK?.UPDATE) query.lock = transaction.LOCK.UPDATE;
            let order = await Order.findOne(query);
            if (!order) throw new AppError('Order not found', 404);

            await backfillLegacyReturns(shopId, transaction);
            const rowQuery = { where: { order_id: orderId, shop_id: shopId }, transaction };
            if (transaction?.LOCK?.UPDATE) rowQuery.lock = transaction.LOCK.UPDATE;
            let row = typeof OrderReturn.findOne === 'function' ? await OrderReturn.findOne(rowQuery) : null;
            let meta = readMeta(order);

            if (!row) {
                if (!meta.returnRequested) {
                    throw new AppError('No return request found for this order', 404);
                }
                // legacy request that slipped past backfill (row table down?) —
                // create the row from metadata so the decision lands durably.
                row = await OrderReturn.create({
                    shop_id: shopId,
                    order_id: orderId,
                    customer_id: meta.returnCustomerId || order.customer_id || null,
                    reference: meta.returnRef || `RET-${Date.now()}`,
                    reason: meta.returnReason || null,
                    items: [],
                    description: null,
                    status: RETURN_STATUS_ALIAS[String(meta.returnStatus || 'pending')] || 'pending_approval',
                }, { transaction });
            }

            // Lifecycle legality (M08 ORD-14):
            //   pending_approval → approved | rejected | refunded(legacy decision)
            //   approved         → received | approved/refunded (idempotent no-op)
            //   received         → received | approved/refunded (no-op); else finalized
            //   rejected         → rejected (no-op); else finalized
            const nextEquivalent = RETURN_STATUS_ALIAS[status];
            if (row.status === 'approved') {
                if (status === 'received') {
                    // legal — the receive step below restores and marks
                } else if (nextEquivalent === 'approved') {
                    return { row, order, meta, noop: true };
                } else {
                    throw new AppError('Return status is already finalized', 409);
                }
            } else if (row.status === 'received') {
                if (nextEquivalent === 'approved' || nextEquivalent === 'received') {
                    return { row, order, meta, noop: true };
                }
                throw new AppError('Return status is already finalized', 409);
            } else if (row.status === 'rejected') {
                if (nextEquivalent === 'rejected') return { row, order, meta, noop: true };
                throw new AppError('Return status is already finalized', 409);
            }

            const now = new Date();
            const updates = { status: RETURN_STATUS_ALIAS[status], processed_by: actor.userId };

            // ADR-0011 reversal rule — VERBATIM semantics. The billing line is
            // the financial truth:
            //   - before invoicing: convert it in place to an explicit BDT 0 line;
            //   - after invoicing: leave the invoice alone and use the credit path
            //     below (unpaid -> reduce in place, paid -> pending credit).
            const isReversal = REVERSAL_STATUSES.has(status);
            let billingLine = null;
            if (isReversal && deliveredOrderBilling
                && typeof deliveredOrderBilling.findLineForOrder === 'function') {
                billingLine = await deliveredOrderBilling.findLineForOrder({ shopId, orderId }, transaction);
            }
            const hasBillableLine = Boolean(billingLine) && billingLine.line_kind === 'billable';

            if (isReversal && hasBillableLine && !billingLine.invoice_id) {
                const reversal = await deliveredOrderBilling.reverseLineForReturn({ shopId, orderId }, transaction);
                if (reversal.reversed) {
                    meta = { ...meta, partnerBillingReversalAt: now };
                }
            } else if (isReversal
                && (!billingLine || hasBillableLine)
                && (order.delivered_at || order.updated_at)
                && !meta.partnerBillingAdjustmentId
                && Invoice && typeof Invoice.findOne === 'function'
                && PartnerBillingAdjustment && typeof PartnerBillingAdjustment.create === 'function') {
                // A settled invoice is immutable. Record one credit ledger row
                // instead; the next delivered-order invoice nets it against new
                // deliveries.
                const settledInvoice = await findPartnerInvoiceForOrder(
                    shopId,
                    order,
                    transaction,
                    hasBillableLine ? billingLine.invoice_id : null,
                );
                const existingAdjustment = PartnerBillingAdjustment && typeof PartnerBillingAdjustment.findOne === 'function'
                    ? await PartnerBillingAdjustment.findOne({
                        where: { shop_id: shopId, order_id: orderId },
                        transaction,
                    })
                    : null;
                if (settledInvoice && !existingAdjustment) {
                    const metadata = parseMetadata(settledInvoice.metadata);
                    const rateBdt = await getPartnerRate(settledInvoice, shopId, transaction);
                    if (rateBdt > 0) {
                        const adjustment = await PartnerBillingAdjustment.create({
                            shop_id: shopId,
                            order_id: orderId,
                            amount_bdt: rateBdt,
                            reason: 'return_reversal'
                        }, { transaction });
                        meta = {
                            ...meta,
                            partnerBillingAdjustmentId: adjustment.id,
                            partnerBillingAdjustmentAmountBdt: rateBdt,
                        };

                        if (settledInvoice.status !== 'paid') {
                            const updatedInvoiceMetadata = {
                                ...metadata,
                                adjustment_credit: (Number(metadata.adjustment_credit) || 0) + rateBdt,
                                computed_total: Math.max(0, Number(settledInvoice.amount) - rateBdt),
                            };
                            const nextAmount = Math.max(0, Number(settledInvoice.amount) - rateBdt);
                            await settledInvoice.update({
                                amount: nextAmount,
                                extra_usage_amount: Math.max(0, Number(settledInvoice.extra_usage_amount || 0) - rateBdt),
                                metadata: updatedInvoiceMetadata,
                                ...(nextAmount === 0 ? {
                                    status: 'cancelled',
                                    payment_id: null,
                                    bkash_url: null,
                                    notes: 'Cancelled after Partner return reversal reduced the balance to zero',
                                } : {}),
                            }, { transaction });
                            await adjustment.update({
                                status: 'applied',
                                invoice_id: settledInvoice.id,
                                applied_at: now,
                            }, { transaction });
                        }
                    }
                }
            }
            if (isReversal) {
                meta = { ...meta, partnerBillingReversalAt: now };
            }

            if (status === 'received') {
                // ORD-02/14: physical receipt is the ONLY inventory moment —
                // replayed from the recorded deduction facts, once.
                if (!RECEIVABLE_STATUSES.has(row.status)) {
                    throw new AppError(
                        'Goods can only be marked received for an approved return',
                        409,
                        'RETURN_NOT_APPROVED',
                    );
                }
                const orderService = require('./order.service');
                await orderService.restoreOrderInventory(orderId, shopId, transaction, {
                    order,
                    deferInto: stockInvalidations,
                });
                // restoreOrderInventory wrote the restore-once marker onto the
                // row through order.update — re-read it, or the metadata mirror
                // below would clobber it and re-open double-restore.
                meta = readMeta(order);
                updates.received_at = now;
                updates.status = 'received';
            }

            await row.update(updates, { transaction });
            await order.update({
                metadata: mirrorReturnMetadata(meta, {
                    returnStatus: status === 'refunded' ? 'refunded' : updates.status || RETURN_STATUS_ALIAS[status],
                    updatedAt: now,
                    receivedAt: status === 'received' ? now : undefined,
                }),
            }, { transaction });

            return { row, order, meta, noop: false };
    });

    if (!result.noop) {
        for (const fire of stockInvalidations) {
            try { fire(); } catch (_) { /* retry helper logs */ }
        }
    }

    return {
        orderId,
        returnRef: result.row.reference,
        returnStatus: result.row.status,
    };
};

/**
 * List return requests — ROW authority, tenant scoped, indexed, paged.
 * M08 review M-5: honest pagination — returns { rows, meta } so the panel
 * cannot present a capped first-page as the whole set.
 */
const getReturnRequests = async (shopId, filters = {}, { page = 1, limit = 50 } = {}) => {
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    await sequelize.transaction(async (transaction) => backfillLegacyReturns(shopId, transaction));

    const where = { shop_id: shopId };
    if (filters.returnStatus && RETURN_STATUS_ALIAS[filters.returnStatus]) {
        where.status = RETURN_STATUS_ALIAS[filters.returnStatus];
    }
    const { rows, count } = await OrderReturn.findAndCountAll({
        where,
        order: [['created_at', 'DESC']],
        limit: safeLimit,
        offset: (safePage - 1) * safeLimit,
        include: typeof OrderReturn.associations?.order === 'object' ? [{
            model: Order,
            as: 'order',
            attributes: ['order_number', 'customer_name', 'customer_phone', 'order_status', 'total'],
            required: true,
            where: { shop_id: shopId },
        }] : [],
    });

    let enriched = rows;
    if (!rows.length || !rows[0].order) {
        // No model association (or rows without it) — batch-load the parent
        // order facts by id; still scoped, still bounded by the page.
        const orderIds = [...new Set(rows.map((row) => row.order_id))];
        const orders = orderIds.length
            ? await Order.findAll({
                where: { id: { [Op.in]: orderIds }, shop_id: shopId },
                attributes: ['id', 'order_number', 'customer_name', 'customer_phone', 'order_status', 'total'],
            })
            : [];
        const byId = new Map(orders.map((order) => [String(order.id), order]));
        enriched = rows.map((row) => ({ ...row.toJSON ? row.toJSON() : row, order: byId.get(String(row.order_id)) }));
    }

    const mapped = enriched.map((row) => {
        const order = row.order;
        // M08 review M-2: timestamps are camelCase accessors on the model
        // (underscored:true maps columns; instance.created_at is undefined).
        const requestedAt = row.createdAt ?? row.created_at ?? null;
        const decidedAt = row.updatedAt ?? row.updated_at ?? null;
        return {
            orderId: row.order_id,
            orderNumber: order?.order_number || null,
            customerName: order?.customer_name || null,
            customerPhone: order?.customer_phone || null,
            orderStatus: order?.order_status || null,
            total: order?.total ?? null,
            returnRef: row.reference,
            returnReason: row.reason,
            returnStatus: row.status,
            returnRequestedAt: requestedAt,
            returnDecidedAt: row.status !== 'pending_approval' ? decidedAt : null,
            returnReceivedAt: row.received_at || null,
        };
    });

    return {
        rows: mapped,
        meta: {
            total: count,
            page: safePage,
            limit: safeLimit,
            pages: Math.max(1, Math.ceil(count / safeLimit)),
        },
    };
};

module.exports = {
    initiateReturn,
    updateReturnStatus,
    getReturnRequests,
    backfillLegacyReturns,
};
