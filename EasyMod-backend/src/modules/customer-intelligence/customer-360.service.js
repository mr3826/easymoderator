'use strict';

/**
 * Customer 360 Lite read models (ADR-0005): computed on read from recorded
 * orders, conversations, courier tracking and opportunities. Nothing here
 * writes. Every query is scoped by the caller's shop.
 *
 * Query cost: the list issues a fixed number of queries per page (customers,
 * their orders, conversation activity, live opportunities) — never one per
 * customer. The detail issues a fixed number for one customer.
 */

const { Op, fn, col } = require('sequelize');
const { AppError } = require('../../utils/AppError');
const { loadOrdersForCustomersWithCoverage } = require('./customer-orders');
const { classifyOrderOutcome, summarizeOrders, normalizeBdMobile, phoneVariants, OUTCOMES } = require('./order-outcome');
const { deriveCustomerState } = require('./customer-state');
const { contactability } = require('./contactability');
const {
    SEGMENTS, SEGMENT_SCAN_CAP, SEGMENT_DEFINITIONS, SEGMENT_DEFINITIONS_VERSION, matchesSegment,
} = require('./customer-segments');
const { LIVE_STATUSES, serializeOpportunity } = require('./opportunity.service');

const entities = () => require('../entities');
const plain = (row) => (row && typeof row.get === 'function' ? row.get({ plain: true }) : row);
const ms = (value) => (value ? new Date(value).getTime() : 0);
const latest = (...values) => {
    const best = Math.max(0, ...values.map(ms).filter(Number.isFinite));
    return best > 0 ? new Date(best).toISOString() : null;
};

const CUSTOMER_ATTRIBUTES = Object.freeze([
    'id', 'name', 'phone', 'email', 'channel_type', 'meta_channel_id',
    'messaging_consent', 'metadata', 'createdAt',
]);

const escapeLike = (value) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

function phoneSearchConditions(value) {
    const term = String(value || '').trim().slice(0, 40);
    if (!term) return [];
    const normalized = normalizeBdMobile(term);
    const spellings = normalized
        ? [term, ...phoneVariants(normalized), normalized.slice(1)]
        : [term];
    return [...new Set(spellings)].map((spelling) => ({
        phone: { [Op.iLike]: `%${escapeLike(spelling)}%` },
    }));
}

function lastInboundAt(customer) {
    const consent = customer?.messaging_consent || {};
    return latest(...Object.values(consent).map((entry) => entry?.last_inbound_at));
}

function identityOf(customer) {
    const metadata = customer.metadata || {};
    return {
        id: customer.id,
        name: customer.name,
        phone: customer.phone || null,
        email: customer.email || null,
        channel_type: customer.channel_type,
        profile_pic: typeof metadata.profile_pic === 'string' ? metadata.profile_pic : null,
        first_seen_at: customer.createdAt ? new Date(customer.createdAt).toISOString() : null,
    };
}

async function loadConversationActivity(shopId, customerIds) {
    if (!customerIds.length) return new Map();
    const rows = await entities().Conversation.findAll({
        where: { shop_id: shopId, customer_id: { [Op.in]: customerIds } },
        attributes: [
            'customer_id',
            [fn('MAX', col('updated_at')), 'last_at'],
            [fn('COUNT', col('id')), 'conversation_count'],
        ],
        group: ['customer_id'],
        raw: true,
    });
    return new Map(rows.map((row) => [row.customer_id, {
        last_at: row.last_at ? new Date(row.last_at).toISOString() : null,
        count: Number(row.conversation_count) || 0,
    }]));
}

function buildSummary(customer, orders, activity, liveOpportunity, now) {
    const summary = summarizeOrders(orders);
    const lastActivityAt = latest(
        activity?.last_at, summary.last_order_at, lastInboundAt(customer), customer.createdAt,
    );
    const state = deriveCustomerState({
        summary,
        lastActivityAt,
        hasLiveOpportunity: Boolean(liveOpportunity),
    }, now);
    return { summary, lastActivityAt, state };
}

/**
 * Shared per-row enrichment used by BOTH the paged list and the CI-06 segment
 * scan — one authority for the row shape, no second projection.
 */
async function enrichCustomerRows(shopId, customers, now) {
    const { CustomerOpportunity } = entities();
    const ids = customers.map((c) => c.id);
    const [ordersByCustomer, activityByCustomer, liveOpportunities] = await Promise.all([
        loadOrdersForCustomersWithCoverage(shopId, customers),
        loadConversationActivity(shopId, ids),
        ids.length ? CustomerOpportunity.findAll({
            where: { shop_id: shopId, customer_id: { [Op.in]: ids }, status: { [Op.in]: LIVE_STATUSES } },
            attributes: ['id', 'customer_id', 'status', 'strength', 'reasons', 'last_signal_at'],
        }) : [],
    ]);
    const liveByCustomer = new Map(liveOpportunities.map((o) => [o.customer_id, plain(o)]));

    return customers.map((customer) => {
        const live = liveByCustomer.get(customer.id) || null;
        const orderSummary = ordersByCustomer.get(String(customer.id)) || {
            orders: [],
            order_coverage: { scanned: 0, total: 0, cap: 5000, complete: true },
        };
        const { summary, lastActivityAt, state } = buildSummary(
            customer, orderSummary.orders, activityByCustomer.get(customer.id), live, now,
        );
        summary.total_orders = orderSummary.order_coverage.total;
        summary.order_coverage = orderSummary.order_coverage;
        return {
            ...identityOf(customer),
            state: state.state,
            state_reasons: state.reasons,
            total_orders: summary.total_orders,
            delivered_orders: summary.delivered_orders,
            returned_orders: summary.returned_orders,
            delivered_value: summary.delivered_value,
            first_delivered_at: summary.first_delivered_at,
            last_delivered_at: summary.last_delivered_at,
            last_delivered_at_approximate: summary.last_delivered_at_approximate,
            contact_window_open: contactability(customer, now).window_open,
            order_coverage: orderSummary.order_coverage,
            last_order_at: summary.last_order_at,
            last_activity_at: lastActivityAt,
            open_opportunity: live ? {
                id: live.id, status: live.status, strength: live.strength, reasons: live.reasons,
            } : null,
        };
    });
}

/**
 * GET /customer-intelligence/customers
 * @param {object} query { page, pageSize, search, view: 'all' | 'opportunities',
 *                         segment: one of SEGMENT_NAMES (mutually exclusive with view) }
 */
async function listCustomers(shopId, {
    page = 1,
    pageSize = 20,
    search = '',
    phone = '',
    channel_type: channelType,
    view = 'all',
    segment = '',
} = {}, now = new Date()) {
    const { Customer } = entities();
    const where = { shop_id: shopId };
    const and = [];
    const term = String(search || '').trim().slice(0, 100);
    if (term) {
        const pattern = `%${escapeLike(term)}%`;
        and.push({
            [Op.or]: [
                { name: { [Op.iLike]: pattern } },
                ...phoneSearchConditions(term),
            ],
        });
    }
    const phoneConditions = phoneSearchConditions(phone);
    if (phoneConditions.length) and.push({ [Op.or]: phoneConditions });
    if (and.length) where[Op.and] = and;
    if (channelType) where.channel_type = channelType;

    if (segment && segment !== SEGMENTS.INTERESTED) {
        return listCustomersBySegment(shopId, where, segment, { page, pageSize }, now);
    }

    const joined = view === 'opportunities' || segment === SEGMENTS.INTERESTED;
    const include = joined ? [{
        model: entities().CustomerOpportunity,
        as: 'opportunities',
        attributes: [],
        where: { shop_id: shopId, status: { [Op.in]: LIVE_STATUSES } },
        required: true,
    }] : [];

    const { count, rows } = await Customer.findAndCountAll({
        where,
        include,
        attributes: CUSTOMER_ATTRIBUTES,
        // Attribute name, so Sequelize qualifies it with the Customer alias
        // (the opportunities join also has a created_at column).
        order: [['createdAt', 'DESC'], ['id', 'ASC']],
        limit: pageSize,
        offset: (page - 1) * pageSize,
        distinct: true,
        subQuery: false,
    });
    const data = await enrichCustomerRows(shopId, rows.map(plain), now);
    // The full segment map travels on every list response so chip tooltips
    // have exactly one authority (no client-side definitions to drift from).
    const response = {
        data, total: count, page, pageSize,
        segment_definitions: SEGMENT_DEFINITIONS,
        segment_definitions_version: SEGMENT_DEFINITIONS_VERSION,
    };
    if (segment) {
        response.segment = segment;
        response.segment_definition = SEGMENT_DEFINITIONS[segment];
        // The interested segment is an exact SQL join — no scan cap, no lower bound.
        response.segment_coverage = {
            customers_scanned: count,
            customers_total: count,
            cap: null,
            complete: true,
            order_coverage_complete: data.every((r) => r.order_coverage.complete),
        };
    }
    return response;
}

/**
 * CI-06 non-join segments: bounded shop-scoped candidate scan → the shared
 * enrichment → in-memory predicate filter → in-memory pagination. Honest
 * coverage: when the scan cap truncates the candidates, `total` counts only
 * what was scanned and is a LOWER BOUND (segment_coverage.complete=false).
 */
async function listCustomersBySegment(shopId, where, segment, { page = 1, pageSize = 20 }, now) {
    const { Customer } = entities();
    const [customersTotal, scannedRows] = await Promise.all([
        Customer.count({ where }),
        Customer.findAll({
            where,
            attributes: CUSTOMER_ATTRIBUTES,
            order: [['createdAt', 'DESC'], ['id', 'ASC']],
            limit: SEGMENT_SCAN_CAP,
        }),
    ]);
    const customers = scannedRows.map(plain);
    const enriched = await enrichCustomerRows(shopId, customers, now);
    const matched = enriched.filter((row) => matchesSegment(segment, {
        summary: {
            delivered_orders: row.delivered_orders,
            returned_orders: row.returned_orders,
            first_delivered_at: row.first_delivered_at,
        },
        lastActivityAt: row.last_activity_at,
        hasLiveOpportunity: Boolean(row.open_opportunity),
        contactWindowOpen: row.contact_window_open,
    }, now));
    const scanComplete = customersTotal <= customers.length;
    return {
        data: matched.slice((page - 1) * pageSize, page * pageSize),
        total: matched.length,
        page,
        pageSize,
        segment,
        segment_definitions: SEGMENT_DEFINITIONS,
        segment_definitions_version: SEGMENT_DEFINITIONS_VERSION,
        segment_definition: SEGMENT_DEFINITIONS[segment],
        segment_coverage: {
            customers_scanned: customers.length,
            customers_total: customersTotal,
            cap: SEGMENT_SCAN_CAP,
            complete: scanComplete,
            order_coverage_complete: customers.every((_, i) => enriched[i].order_coverage.complete),
        },
    };
}

async function loadRtoSignal(shopId, phone) {
    const normalized = normalizeBdMobile(phone);
    if (!normalized) return { available: false, reason: 'NO_VALID_PHONE' };
    try {
        const RtoShieldService = require('../rto-shield/rto-shield.service');
        const { getNetworkSettings } = require('../rto-shield/rto-network-settings');
        const { enforce } = await getNetworkSettings(shopId);
        const result = await RtoShieldService.checkPhone(normalized, shopId, {
            trustedContext: true,
            enforceNetwork: enforce !== false,
        });
        return {
            available: true,
            tier: result.tier,
            risk_score: result.risk_score,
            list: result.entry ? (result.entry.is_global ? 'NETWORK_LIST' : 'SHOP_LIST') : null,
            network: result.network ? {
                shops_reported: result.network.shops_reported,
                total_attempts: result.network.total_attempts,
                rto_rate: Math.round((result.network.rto_rate || 0) * 100) / 100,
            } : null,
        };
    } catch (_) {
        return { available: false, reason: 'UNAVAILABLE' };
    }
}

function statusTimestamp(tracking, statuses) {
    const history = Array.isArray(tracking?.status_history) ? tracking.status_history : [];
    const hit = history.filter((h) => statuses.includes(String(h?.status || '').toLowerCase())).pop();
    return hit?.timestamp || null;
}

function buildTimeline({ customer, conversations, messageCounts, orders, trackingByOrder, opportunities }) {
    const events = [];
    const push = (type, at, data = {}) => { if (at) events.push({ type, at: new Date(at).toISOString(), ...data }); };

    push('CUSTOMER_FIRST_SEEN', customer.createdAt, { channel_type: customer.channel_type });
    for (const conversation of conversations) {
        push('CONVERSATION', conversation.created_at, {
            conversation_id: conversation.id,
            channel: conversation.channel,
            customer_messages: messageCounts.get(conversation.id) || 0,
            last_activity_at: conversation.updated_at ? new Date(conversation.updated_at).toISOString() : null,
        });
    }
    for (const order of orders) {
        const base = {
            order_id: order.id, order_number: order.order_number, link: order.link,
            // CI-10: a phone-associated order whose number is shared by several
            // customer rows is an ambiguous match — the event says so.
            ...(order.phone_match_ambiguous ? { phone_match_ambiguous: true } : {}),
        };
        push('ORDER_PLACED', order.created_at, { ...base, total: Number(order.total) || 0 });
        if (order.delivery_dispatched_at) {
            push('COURIER_BOOKED', order.delivery_dispatched_at, { ...base, provider: order.delivery_provider || null });
        }
        const outcome = classifyOrderOutcome(order);
        const tracking = trackingByOrder.get(order.id);
        if (outcome === OUTCOMES.DELIVERED) {
            const trackedAt = statusTimestamp(tracking, ['delivered', 'partial_delivered']);
            push('ORDER_DELIVERED', order.delivered_at || trackedAt || order.updated_at, {
                ...base,
                // CI-10: no recorded delivered_at and no tracked timestamp means
                // the event time is the row's last update — approximate.
                ...(order.delivered_at || trackedAt ? {} : { approximate_time: true }),
            });
        } else if (outcome === OUTCOMES.RETURNED) {
            const at = statusTimestamp(tracking, ['returned', 'partial_returned', 'cancelled']);
            push('ORDER_RETURNED', at || order.updated_at, { ...base, approximate_time: !at });
        } else if (outcome === OUTCOMES.CANCELLED) {
            push('ORDER_CANCELLED', order.updated_at, { ...base, approximate_time: true });
        }
    }
    for (const opportunity of opportunities) {
        push('OPPORTUNITY_DETECTED', opportunity.detected_at, {
            opportunity_id: opportunity.id, strength: opportunity.strength, reasons: opportunity.reasons,
        });
        if (opportunity.resolved_at) {
            push(`OPPORTUNITY_${opportunity.status}`, opportunity.resolved_at, {
                opportunity_id: opportunity.id,
                converted_order_id: opportunity.converted_order_id || null,
                reason: opportunity.resolution_reason || null,
            });
        }
    }
    return events.sort((a, b) => ms(b.at) - ms(a.at)).slice(0, 60);
}

/**
 * CI-10: normalized phones owned by MORE THAN ONE customer row in this shop.
 * One bounded shop-wide read (scoped to the phones that actually appear on
 * phone-linked orders) marks those orders and their timeline events as
 * ambiguous matches — association evidence, not identity proof (ADR-0005).
 */
async function findAmbiguousPhoneOwners(shopId, customers, orders, { transaction = null } = {}) {
    const linked = orders.filter((order) => order.link === 'PHONE_MATCH' && order.customer_phone);
    if (!linked.length) return { phones: new Set(), scanned: 0 };
    const variants = [...new Set(linked.flatMap((order) => phoneVariants(order.customer_phone)))];
    if (!variants.length) return { phones: new Set(), scanned: 0 };
    const { Customer } = entities();
    const rows = await Customer.findAll({
        where: { shop_id: shopId, phone: { [Op.in]: variants } },
        attributes: ['id', 'phone'],
        raw: true,
        // Defensive cap: callers bound the variant set (≤500 orders × 3
        // spellings), but this export must not become an unbounded read.
        limit: 2000,
        ...(transaction ? { transaction } : {}),
    });
    const owners = new Map();
    for (const row of rows) {
        const normalized = normalizeBdMobile(row.phone);
        if (!normalized) continue;
        if (!owners.has(normalized)) owners.set(normalized, new Set());
        owners.get(normalized).add(row.id);
    }
    const phones = new Set();
    for (const [normalized, ids] of owners) {
        if (ids.size > 1) phones.add(normalized);
    }
    return { phones, scanned: rows.length };
}

/** GET /customer-intelligence/customers/:customerId */
async function getCustomerDetail(shopId, customerId, now = new Date()) {
    const {
        Customer, Conversation, Message, CustomerOpportunity, OrderConfidence, DeliveryTracking, MetaChannel,
    } = entities();
    const row = await Customer.findOne({ where: { id: customerId, shop_id: shopId }, attributes: CUSTOMER_ATTRIBUTES });
    if (!row) throw new AppError('Customer not found', 404, 'NOT_FOUND');
    const customer = plain(row);

    const [ordersByCustomer, conversations, opportunities, page] = await Promise.all([
        loadOrdersForCustomersWithCoverage(shopId, [customer], { limit: 500 }),
        Conversation.findAll({
            where: { shop_id: shopId, customer_id: customer.id },
            attributes: ['id', 'channel', 'status', 'created_at', 'updated_at'],
            order: [['updated_at', 'DESC']],
            limit: 20,
        }),
        CustomerOpportunity.findAll({
            where: { shop_id: shopId, customer_id: customer.id },
            order: [['last_signal_at', 'DESC']],
            limit: 10,
        }),
        customer.meta_channel_id ? MetaChannel.findOne({
            where: { id: customer.meta_channel_id, shop_id: shopId },
            attributes: ['id', 'display_name', 'platform'],
        }) : null,
    ]);
    const orderSummary = ordersByCustomer.get(String(customer.id)) || {
        orders: [],
        order_coverage: { scanned: 0, total: 0, cap: 500, complete: true },
    };
    const orders = orderSummary.orders;
    const { phones: ambiguousPhones } = await findAmbiguousPhoneOwners(shopId, [customer], orders);
    for (const order of orders) {
        if (order.link === 'PHONE_MATCH') {
            order.phone_match_ambiguous = ambiguousPhones.has(normalizeBdMobile(order.customer_phone));
        }
    }
    const orderIds = orders.map((o) => o.id);
    const conversationRows = conversations.map(plain);
    const conversationIds = conversationRows.map((c) => c.id);

    const [countsRows, confidenceRows, trackingRows, rtoSignal] = await Promise.all([
        conversationIds.length ? Message.findAll({
            where: { conversation_id: { [Op.in]: conversationIds }, sender: 'customer' },
            attributes: ['conversation_id', [fn('COUNT', col('id')), 'count']],
            group: ['conversation_id'],
            raw: true,
        }) : [],
        orderIds.length ? OrderConfidence.findAll({
            where: { shop_id: shopId, order_id: { [Op.in]: orderIds } },
            attributes: ['order_id', 'decision', 'resolution', 'last_gate_result', 'outcome'],
        }) : [],
        orderIds.length ? DeliveryTracking.findAll({
            where: { order_id: { [Op.in]: orderIds } },
            attributes: ['order_id', 'current_status', 'status_history'],
        }) : [],
        loadRtoSignal(shopId, customer.phone),
    ]);
    const messageCounts = new Map(countsRows.map((r) => [r.conversation_id, Number(r.count) || 0]));
    const confidenceByOrder = new Map(confidenceRows.map((r) => [r.order_id, plain(r)]));
    const trackingByOrder = new Map(trackingRows.map((r) => [r.order_id, plain(r)]));
    const opportunityRows = opportunities.map(plain);
    const live = opportunityRows.find((o) => LIVE_STATUSES.includes(o.status)) || null;
    const activity = {
        last_at: latest(...conversationRows.map((c) => c.updated_at)),
    };
    const { summary, lastActivityAt, state } = buildSummary(customer, orders, activity, live, now);
    summary.total_orders = orderSummary.order_coverage.total;
    summary.order_coverage = orderSummary.order_coverage;

    return {
        customer: {
            ...identityOf(customer),
            page: page ? { id: page.id, name: page.display_name, platform: page.platform } : null,
            last_activity_at: lastActivityAt,
            last_inbound_at: lastInboundAt(customer),
        },
        contactability: contactability(customer, now),
        state: state.state,
        state_reasons: state.reasons,
        state_rules_version: state.rules_version,
        summary,
        rto_signal: rtoSignal,
        orders: orders.slice(0, 50).map((order) => {
            const confidence = confidenceByOrder.get(order.id);
            return {
                id: order.id,
                order_number: order.order_number,
                created_at: order.created_at,
                total: Number(order.total) || 0,
                order_status: order.order_status,
                payment_status: order.payment_status,
                delivery_status: order.delivery_status,
                delivery_provider: order.delivery_provider || null,
                outcome: classifyOrderOutcome(order),
                link: order.link,
                phone_match_ambiguous: order.link === 'PHONE_MATCH' ? Boolean(order.phone_match_ambiguous) : false,
                confidence: confidence ? {
                    decision: confidence.decision,
                    resolution: confidence.resolution,
                    last_gate_result: confidence.last_gate_result,
                    outcome: confidence.outcome,
                } : null,
            };
        }),
        conversations: conversationRows.map((c) => ({
            id: c.id,
            channel: c.channel,
            status: c.status,
            started_at: c.created_at,
            last_activity_at: c.updated_at,
            customer_messages: messageCounts.get(c.id) || 0,
        })),
        opportunities: opportunityRows.map((o) => serializeOpportunity({ ...o, customer }, now)),
        timeline: buildTimeline({
            customer, conversations: conversationRows, messageCounts, orders, trackingByOrder, opportunities: opportunityRows,
        }),
    };
}

module.exports = {
    listCustomers,
    getCustomerDetail,
    buildTimeline,
    findAmbiguousPhoneOwners,
    enrichCustomerRows,
    CUSTOMER_ATTRIBUTES,
};
