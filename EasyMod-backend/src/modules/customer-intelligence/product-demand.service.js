'use strict';

/**
 * CI-13 product/variant demand read model (GET /customer-intelligence/product-demand).
 *
 * THREE SEPARATE DENOMINATORS, never blended:
 *   1. inquiries   — opportunities whose recorded signals referenced a product
 *                    (message signals carry no product id, so variant QUESTIONS
 *                    are a shop-level count explicitly not linked to products);
 *   2. funnel      — recorded public storefront view/add-to-cart events;
 *                    variant breakdown only from a recorded metadata.variant_id;
 *   3. orders      — units from order_items on orders created in the window;
 *                    delivered_units through the SHARED classifier
 *                    (order-outcome.js), variant only from recorded
 *                    order_items.variant_id.
 *
 * No fabricated linkage anywhere; no revenue claim. Every scan is capped and
 * reports honest coverage; an incomplete scan means every figure below it is a
 * lower bound, not a total.
 */

const { Op } = require('sequelize');
const { classifyOrderOutcome, OUTCOMES } = require('./order-outcome');

const entities = () => require('../entities');
const plain = (row) => (row && typeof row.get === 'function' ? row.get({ plain: true }) : row);

const DEMAND_BASIS_VERSION = 'product-demand/1.0.0';
const OPPORTUNITY_SCAN_CAP = 5000;
const FUNNEL_SCAN_CAP = 10000;
const ORDER_SCAN_CAP = 5000;
const ITEM_CHUNK = 500;
const TOP_LIMIT = 50;

const FUNNEL_ACTIONS = Object.freeze({
    'funnel:storefront_product_view': 'view_events',
    'funnel:storefront_add_to_cart': 'cart_events',
});

const DEFINITIONS = Object.freeze({
    inquiry_opportunities: 'Opportunities detected in the window whose recorded signals referenced this product.',
    inquiry_units: 'Recorded quantities on those product references, summed per opportunity. Association, not causation: an inquiry does not prove a purchase.',
    view_events: 'Recorded public storefront product-view events for this product_id in the window. Events, not unique customers.',
    cart_events: 'Recorded public storefront add-to-cart events for this product_id in the window. Events, not unique customers.',
    ordered_units: 'Units from this product\'s order items on orders CREATED in the window.',
    delivered_units: 'Of ordered_units, those on orders the shared order-outcome classifier reports DELIVERED. Not revenue and not payment collected.',
    variant_breakdown: 'Split by a variant id RECORDED on the event or order item. Items and events without a recorded variant stay on the product line only — variants are never guessed.',
    variant_questions: 'Opportunities whose signals recorded a product-attribute (variant) question. Shop-level: message signals carry no product id, so these are NOT linked to any product.',
});

const coverage = (scanned, cap, total = null) => ({
    scanned,
    ...(Number.isFinite(total) ? { total } : {}),
    cap,
    complete: Number.isFinite(total) ? scanned >= total : scanned < cap,
});

function emptyFacts() {
    return {
        inquiry_opportunities: 0,
        inquiry_units: 0,
        view_events: 0,
        cart_events: 0,
        ordered_units: 0,
        delivered_units: 0,
        variants: new Map(),
    };
}

function bumpVariant(facts, variantId, field, by = 1) {
    if (!variantId) return;
    const key = String(variantId);
    const entry = facts.variants.get(key) || { variant_id: key, cart_events: 0, ordered_units: 0, delivered_units: 0 };
    entry[field] += by;
    facts.variants.set(key, entry);
}

/**
 * @param {string} shopId
 * @param {{days?: number}} options validated upstream (1-180)
 * @param {Date} [now]
 */
async function getProductDemand(shopId, { days = 30 } = {}, now = new Date()) {
    const safeDays = Math.min(Math.max(Number(days) || 30, 1), 180);
    const since = new Date(now.getTime() - safeDays * 24 * 60 * 60 * 1000);
    const { CustomerOpportunity, AuditLog, Order, OrderItem, Product } = entities();

    const [opportunityRows, funnelRows, orderRows, ordersTotal] = await Promise.all([
        CustomerOpportunity.findAll({
            where: { shop_id: shopId, detected_at: { [Op.gte]: since } },
            attributes: ['id', 'reasons', 'product_refs'],
            order: [['detected_at', 'DESC']],
            limit: OPPORTUNITY_SCAN_CAP,
        }),
        AuditLog.findAll({
            where: {
                shop_id: shopId,
                resource_type: 'funnel_event',
                action: { [Op.in]: Object.keys(FUNNEL_ACTIONS) },
                created_at: { [Op.gte]: since },
            },
            attributes: ['action', 'metadata'],
            order: [['created_at', 'DESC']],
            limit: FUNNEL_SCAN_CAP,
        }),
        Order.findAll({
            where: { shop_id: shopId, created_at: { [Op.gte]: since } },
            attributes: ['id', 'order_status', 'delivery_status', 'delivered_at',
                'delivery_consignment_id', 'delivery_tracking_code', 'delivery_dispatched_at'],
            order: [['created_at', 'DESC']],
            limit: ORDER_SCAN_CAP,
        }),
        Order.count({ where: { shop_id: shopId, created_at: { [Op.gte]: since } } }),
    ]);

    const facts = new Map();
    const touch = (productId) => {
        const key = String(productId);
        if (!facts.has(key)) facts.set(key, emptyFacts());
        return facts.get(key);
    };
    const variantQuestions = { opportunities: 0 };

    for (const row of opportunityRows) {
        const data = plain(row);
        const reasons = Array.isArray(data.reasons) ? data.reasons : [];
        if (reasons.includes('ASKED_VARIANT')) variantQuestions.opportunities += 1;
        const refs = Array.isArray(data.product_refs) ? data.product_refs : [];
        const seen = new Set();
        for (const ref of refs) {
            if (!ref || !ref.product_id) continue;
            const line = touch(ref.product_id);
            if (!seen.has(String(ref.product_id))) {
                line.inquiry_opportunities += 1;
                seen.add(String(ref.product_id));
            }
            const quantity = Number(ref.quantity);
            if (Number.isFinite(quantity) && quantity > 0) line.inquiry_units += quantity;
        }
    }

    for (const row of funnelRows) {
        const data = plain(row);
        const field = FUNNEL_ACTIONS[data.action];
        const metadata = data.metadata || {};
        if (!field || !metadata.product_id) continue;
        const line = touch(metadata.product_id);
        line[field] += 1;
        if (field === 'cart_events') bumpVariant(line, metadata.variant_id, 'cart_events');
    }

    const orderList = orderRows.map(plain);
    const deliveredOrderIds = new Set(
        orderList
            .filter((order) => classifyOrderOutcome(order) === OUTCOMES.DELIVERED)
            .map((order) => String(order.id)),
    );
    const orderIds = orderList.map((order) => order.id);
    let itemsScanned = 0;
    for (let i = 0; i < orderIds.length; i += ITEM_CHUNK) {
        const chunk = orderIds.slice(i, i + ITEM_CHUNK);
        // Tenant boundary: order ids already come from a shop-scoped read, so
        // item rows cannot cross shops even though order_items has no shop_id.
        const items = await OrderItem.findAll({
            where: { order_id: { [Op.in]: chunk } },
            attributes: ['order_id', 'product_id', 'variant_id', 'quantity'],
            raw: true,
        });
        itemsScanned += items.length;
        for (const item of items) {
            if (!item.product_id) continue;
            // L8: only positive finite quantities enter the totals — parity
            // with the inquiry path, so adjustment/negative lines can never
            // make ordered/delivered units negative.
            const quantity = Number(item.quantity);
            if (!Number.isFinite(quantity) || quantity <= 0) continue;
            const line = touch(item.product_id);
            line.ordered_units += quantity;
            bumpVariant(line, item.variant_id, 'ordered_units', quantity);
            if (deliveredOrderIds.has(String(item.order_id))) {
                line.delivered_units += quantity;
                bumpVariant(line, item.variant_id, 'delivered_units', quantity);
            }
        }
    }

    // Names (including soft-deleted products, whose recorded name survives):
    // shop-scoped, paranoid:false so a deleted product keeps its name and is
    // flagged instead of vanishing from demand.
    const productIds = [...facts.keys()];
    const productRows = productIds.length
        ? await Product.findAll({
            where: { id: { [Op.in]: productIds }, shop_id: shopId },
            attributes: ['id', 'name', 'deletedAt'],
            paranoid: false,
            raw: true,
        })
        : [];
    const productById = new Map(productRows.map((row) => [String(row.id), row]));

    const top = [...facts.entries()]
        .map(([productId, line]) => {
            const product = productById.get(productId) || null;
            return {
                product_id: productId,
                product_name: product ? product.name : null,
                product_missing: !product || Boolean(product.deletedAt),
                inquiry_opportunities: line.inquiry_opportunities,
                inquiry_units: line.inquiry_units,
                view_events: line.view_events,
                cart_events: line.cart_events,
                ordered_units: line.ordered_units,
                delivered_units: line.delivered_units,
                variants: [...line.variants.values()]
                    .sort((a, b) => b.ordered_units - a.ordered_units || (a.variant_id < b.variant_id ? -1 : a.variant_id > b.variant_id ? 1 : 0))
                    .slice(0, 20),
            };
        })
        .sort((a, b) => (b.ordered_units - a.ordered_units)
            || (b.inquiry_opportunities - a.inquiry_opportunities)
            || (a.product_id < b.product_id ? -1 : a.product_id > b.product_id ? 1 : 0))
        .slice(0, TOP_LIMIT);

    return {
        window_days: safeDays,
        since: since.toISOString(),
        basis_version: DEMAND_BASIS_VERSION,
        top,
        variant_questions: {
            opportunities: variantQuestions.opportunities,
            linked_to_products: false,
        },
        coverage: {
            opportunities: coverage(opportunityRows.length, OPPORTUNITY_SCAN_CAP),
            funnel_events: coverage(funnelRows.length, FUNNEL_SCAN_CAP),
            orders: coverage(orderRows.length, ORDER_SCAN_CAP, ordersTotal),
            order_items_scanned: itemsScanned,
            complete: opportunityRows.length < OPPORTUNITY_SCAN_CAP
                && funnelRows.length < FUNNEL_SCAN_CAP
                && orderRows.length >= ordersTotal,
        },
        definitions: DEFINITIONS,
    };
}

module.exports = {
    getProductDemand,
    DEMAND_BASIS_VERSION,
    OPPORTUNITY_SCAN_CAP,
    FUNNEL_SCAN_CAP,
    ORDER_SCAN_CAP,
    TOP_LIMIT,
    DEFINITIONS,
};
