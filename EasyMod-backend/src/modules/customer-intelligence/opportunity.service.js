'use strict';

/**
 * Sales Opportunities — detection, conversion, expiry and merchant actions.
 *
 * Concurrency model (ADR-0006):
 *   - detection for one shop runs inside a transaction holding
 *     pg_try_advisory_xact_lock('opportunity-detector:<shop>'); a second
 *     detector for the same shop skips instead of racing;
 *   - the partial unique index idx_customer_opportunities_live is the backstop
 *     (at most one OPEN|ACTIONED row per customer);
 *   - every status change is a conditional UPDATE on the expected from-states,
 *     so a merchant action and a detector/conversion never overwrite each other.
 */

const { Op } = require('sequelize');
const { sequelize } = require('../../utils/database/database-setup');
const { AppError } = require('../../utils/AppError');
const { createLogger } = require('../../utils/structured-logger');
const metrics = require('../pilot-features/pilot-metrics');
const signalsLib = require('./opportunity-signals');
const { loadOrdersForCustomers, loadOrdersForCustomersWithCoverage, findCustomersByPhone, ORDER_FACT_ATTRIBUTES } = require('./customer-orders');
const { classifyOrderOutcome, OUTCOMES, normalizeBdMobile, phoneVariants } = require('./order-outcome');
const { contactability } = require('./contactability');

const logger = createLogger('SalesOpportunities');

const LIVE_STATUSES = Object.freeze(['OPEN', 'ACTIONED']);
const TERMINAL_STATUSES = Object.freeze(['CONVERTED', 'DISMISSED', 'EXPIRED']);
const DISMISS_REASONS = Object.freeze(['NOT_INTERESTED', 'ALREADY_HANDLED', 'NOT_A_REAL_REQUEST', 'OTHER']);

const CONFIG = Object.freeze({
    LOOKBACK_MS: 72 * 60 * 60 * 1000,
    QUIET_MS: 30 * 60 * 1000,
    OPEN_EXPIRY_MS: 7 * 24 * 60 * 60 * 1000,
    ACTIONED_EXPIRY_MS: 14 * 24 * 60 * 60 * 1000,
    MAX_CONVERSATIONS: 200,
    MAX_MESSAGES: 5000,
    MAX_LIVE_FOR_CONVERSION: 500,
    // CI-05: the capped conversation window rotates on fixed wall-clock slots
    // so a shop with more than MAX_CONVERSATIONS conversations still sees every
    // conversation inside ceil(total/cap) slots instead of starving a tail.
    ROTATION_MS: 10 * 60 * 1000,
});

// Row cap of the summary scan (was an inline literal); hitting it is reported
// as converted_outcomes.complete=false rather than silently truncating.
const SUMMARY_SCAN_CAP = 20000;

const entities = () => require('../entities');
const OrderSessionModel = () => require('../order/order-session.entity');
const isPostgres = () => sequelize?.getDialect?.() === 'postgres';
const plain = (row) => (row && typeof row.get === 'function' ? row.get({ plain: true }) : row);
const ms = (value) => (value ? new Date(value).getTime() : 0);
const maxDate = (...values) => {
    const best = Math.max(...values.map(ms).filter(Number.isFinite));
    return best > 0 ? new Date(best) : null;
};

async function acquireShopLock(shopId, transaction) {
    if (!isPostgres()) return true;
    const [rows] = await sequelize.query(
        'SELECT pg_try_advisory_xact_lock(hashtextextended(:lockKey, 0)) AS locked',
        { replacements: { lockKey: `opportunity-detector:${shopId}` }, transaction },
    );
    return rows?.[0]?.locked === true;
}

/**
 * CI-05 pure rotation math: which deterministic slice of the capped
 * conversation window this run scans. total ≤ MAX_CONVERSATIONS always
 * returns offset 0 (byte-identical to the pre-rotation behavior).
 */
function rotationWindow(total, nowMs) {
    const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
    const slices = Math.max(1, Math.ceil(safeTotal / CONFIG.MAX_CONVERSATIONS));
    if (slices <= 1) return { slices: 1, slot: 0, offset: 0 };
    const safeNow = Number.isFinite(nowMs) ? nowMs : 0;
    const slot = Math.floor(safeNow / CONFIG.ROTATION_MS) % slices;
    return { slices, slot, offset: slot * CONFIG.MAX_CONVERSATIONS };
}

/**
 * Detect, merge, convert and expire opportunities for one shop.
 * Idempotent: re-running with no new customer messages changes nothing.
 */
async function detectForShop(shopId, { now = new Date() } = {}) {
    const result = {
        shopId, candidates: 0, created: 0, updated: 0, converted: 0, expired: 0, lockSkipped: false,
        conversations_total: 0, conversations_scanned: 0, slice_offset: 0, rotation_slices: 0,
        messages_truncated: false, conversion_ambiguous_skipped: 0, conversion_scan_truncated: false, suppressed: 0,
    };
    const runStartedAt = new Date(); // REAL wall clock: the no-resurrection window must not move with an injected logical `now`.
    const startedAtMs = Date.now();

    await sequelize.transaction(async (transaction) => {
        if (!(await acquireShopLock(shopId, transaction))) {
            result.lockSkipped = true;
            metrics.increment('opportunity.detector_lock_skipped');
            return;
        }
        const { Conversation, Message, Customer, CustomerOpportunity } = entities();
        const lookbackStart = new Date(now.getTime() - CONFIG.LOOKBACK_MS);

        const conversationsWhere = {
            shop_id: shopId,
            customer_id: { [Op.ne]: null },
            updated_at: { [Op.gte]: lookbackStart },
        };
        result.conversations_total = await Conversation.count({ where: conversationsWhere, transaction });
        const rotation = rotationWindow(result.conversations_total, now.getTime());
        result.rotation_slices = rotation.slices;
        result.slice_offset = rotation.offset;

        const conversations = await Conversation.findAll({
            where: conversationsWhere,
            attributes: ['id', 'customer_id', 'updated_at'],
            order: [['updated_at', 'DESC']],
            offset: rotation.offset,
            limit: CONFIG.MAX_CONVERSATIONS,
            transaction,
        });
        result.conversations_scanned = conversations.length;
        const customerIds = [...new Set(conversations.map((c) => c.customer_id))];
        result.candidates = customerIds.length;

        if (customerIds.length) {
            const customers = await Customer.findAll({
                where: { shop_id: shopId, id: { [Op.in]: customerIds } },
                attributes: ['id', 'phone', 'channel_type', 'messaging_consent'],
                transaction,
            });
            const opportunities = await CustomerOpportunity.findAll({
                where: { shop_id: shopId, customer_id: { [Op.in]: customerIds } },
                order: [['last_signal_at', 'DESC']],
                transaction,
            });
            const ordersByCustomer = await loadOrdersForCustomers(shopId, customers, {
                since: lookbackStart,
                transaction,
            });
            const conversationIds = conversations.map((c) => c.id);
  const messages = await Message.findAll({
    where: {
      conversation_id: { [Op.in]: conversationIds },
      sender: 'customer',
      // Imported past messages are view-only context, never opportunity signals.
      is_history_import: false,
      created_at: { [Op.gte]: lookbackStart },
    },
                attributes: ['id', 'conversation_id', 'content', 'metadata', 'created_at'],
                order: [['created_at', 'DESC']],
                limit: CONFIG.MAX_MESSAGES,
                transaction,
            });
            result.messages_truncated = messages.length >= CONFIG.MAX_MESSAGES;
            const sessions = await OrderSessionModel().findAll({
                where: {
                    shop_id: shopId,
                    customer_id: { [Op.in]: customerIds },
                    created_order_id: null,
                    status: { [Op.in]: ['ACTIVE', 'ABANDONED'] },
                    last_activity_at: { [Op.gte]: lookbackStart },
                },
                transaction,
            });

            const conversationsByCustomer = new Map();
            for (const conversation of conversations) {
                if (!conversationsByCustomer.has(conversation.customer_id)) {
                    conversationsByCustomer.set(conversation.customer_id, []);
                }
                conversationsByCustomer.get(conversation.customer_id).push(conversation.id);
            }
            const customerByConversation = new Map(conversations.map((c) => [c.id, c.customer_id]));
            const messagesByCustomer = new Map();
            for (const message of [...messages].reverse()) {
                const customerId = customerByConversation.get(message.conversation_id);
                if (!messagesByCustomer.has(customerId)) messagesByCustomer.set(customerId, []);
                messagesByCustomer.get(customerId).push(plain(message));
            }
            const sessionsByCustomer = new Map();
            for (const session of sessions) {
                if (!sessionsByCustomer.has(session.customer_id)) sessionsByCustomer.set(session.customer_id, []);
                sessionsByCustomer.get(session.customer_id).push(plain(session));
            }
            const liveByCustomer = new Map();
            const lastSignalByCustomer = new Map();
            for (const opportunity of opportunities) {
                if (LIVE_STATUSES.includes(opportunity.status) && !liveByCustomer.has(opportunity.customer_id)) {
                    liveByCustomer.set(opportunity.customer_id, opportunity);
                }
                const prior = lastSignalByCustomer.get(opportunity.customer_id);
                if (!prior || ms(opportunity.last_signal_at) > ms(prior)) {
                    lastSignalByCustomer.set(opportunity.customer_id, opportunity.last_signal_at);
                }
            }

            const evaluateStats = { suppressed: 0 };
            for (const customer of customers) {
                const outcome = await evaluateCustomer({
                    shopId,
                    customer,
                    now,
                    runStartedAt,
                    transaction,
                    messages: messagesByCustomer.get(customer.id) || [],
                    sessions: sessionsByCustomer.get(customer.id) || [],
                    orders: ordersByCustomer.get(customer.id) || [],
                    live: liveByCustomer.get(customer.id) || null,
                    lastSignalAt: lastSignalByCustomer.get(customer.id) || null,
                    latestConversationId: (conversationsByCustomer.get(customer.id) || [])[0] || null,
                    lookbackStart,
                    stats: evaluateStats,
                });
                if (outcome === 'created') result.created += 1;
                if (outcome === 'updated') result.updated += 1;
            }
            result.suppressed += evaluateStats.suppressed;
        }

        const conversionOutcome = await convertLiveOpportunities(shopId, { now, transaction });
        result.converted = conversionOutcome.converted;
        result.conversion_ambiguous_skipped = conversionOutcome.ambiguousSkipped;
        result.conversion_scan_truncated = conversionOutcome.scanTruncated;
        result.suppressed += await suppressOptedOutLive(shopId, { now, transaction, excludeCustomerIds: customerIds });
        result.expired = await expireStale(shopId, { now, transaction });
    });

    metrics.increment('opportunity.detector_run');
    result.durationMs = Date.now() - startedAtMs;
    logger.info('opportunity.detector_shop_complete', result);
    return result;
}

async function evaluateCustomer({
    shopId, customer, now, runStartedAt, transaction, messages, sessions, orders,
    live, lastSignalAt, latestConversationId, lookbackStart, stats = null,
}) {
    const { CustomerOpportunity } = entities();
    if (contactability(customer, now).reason === 'OPTED_OUT') {
        // CI-03: a customer who opted out mid-flight resolves the live row now
        // instead of leaving a follow-up the policy engine would refuse.
        if (live && await suppressLiveRow(shopId, live, 'OPTED_OUT', 'opportunity.suppressed_opt_out', now, transaction) && stats) {
            stats.suppressed += 1;
        }
        return 'skipped';
    }

    // A conversation that is still going is not an abandoned one.
    const lastCustomerActivity = maxDate(
        ...messages.map((m) => m.created_at),
        ...sessions.map((s) => s.last_activity_at),
    );
    if (!lastCustomerActivity || now.getTime() - lastCustomerActivity.getTime() < CONFIG.QUIET_MS) {
        return 'skipped';
    }

    const lastOrderAt = maxDate(...orders.map((o) => o.created_at));
    const cursor = maxDate(lookbackStart, lastOrderAt, live ? live.last_signal_at : lastSignalAt);
    const { signals, declined } = signalsLib.collectSignals({ messages, sessions, cursor });
    if (declined) {
        if (live && await suppressLiveRow(shopId, live, 'CUSTOMER_DECLINED', 'opportunity.suppressed_declined', now, transaction) && stats) {
            stats.suppressed += 1;
        }
        return 'skipped';
    }
    if (!signals.length) return 'skipped';

    if (live) {
        const merged = signalsLib.mergeSignals(live.signals || [], signals);
        const assessment = signalsLib.assess(merged);
        const lastAt = maxDate(live.last_signal_at, ...signals.map((s) => s.at));
        const [updated] = await CustomerOpportunity.update({
            signals: merged,
            reasons: assessment.reasons,
            strength: assessment.strength || live.strength,
            product_refs: signalsLib.productRefsFrom(merged),
            last_signal_at: lastAt,
            conversation_id: latestConversationId || live.conversation_id,
        }, {
            where: { id: live.id, shop_id: shopId, status: { [Op.in]: LIVE_STATUSES } },
            transaction,
        });
        if (updated) {
            metrics.increment('opportunity.updated');
            return 'updated';
        }
        return 'skipped';
    }

    const assessment = signalsLib.assess(signals);
    if (!assessment.qualifies) return 'skipped';

    // A merchant may have resolved an opportunity for this customer while this
    // run was reading; do not resurrect it — the next run recomputes the cursor.
    const resolvedDuringRun = await CustomerOpportunity.count({
        where: {
            shop_id: shopId,
            customer_id: customer.id,
            status: { [Op.in]: TERMINAL_STATUSES },
            resolved_at: { [Op.gte]: runStartedAt },
        },
        transaction,
    });
    if (resolvedDuringRun) return 'skipped';

    const sessionSignal = signals.find((s) => s.source === 'ORDER_SESSION');
    try {
        await sequelize.transaction({ transaction }, async (savepoint) => {
            await CustomerOpportunity.create({
                shop_id: shopId,
                customer_id: customer.id,
                conversation_id: latestConversationId,
                order_session_id: sessionSignal?.order_session_id || null,
                status: 'OPEN',
                strength: assessment.strength,
                reasons: assessment.reasons,
                signals: signalsLib.mergeSignals([], signals),
                product_refs: signalsLib.productRefsFrom(signals),
                first_signal_at: signals[0].at,
                last_signal_at: signals[signals.length - 1].at,
                detected_at: now,
                detector_version: signalsLib.DETECTOR_VERSION,
            }, { transaction: savepoint });
        });
    } catch (error) {
        if (error?.name === 'SequelizeUniqueConstraintError') return 'skipped';
        throw error;
    }
    metrics.increment('opportunity.created');
    logger.info('opportunity.created', {
        shopId, customerId: customer.id, strength: assessment.strength, reasons: assessment.reasons,
    });
    return 'created';
}

/**
 * CI-03: CAS LIVE→DISMISSED for a system-detected suppression (opt-out or
 * decline). resolved_by stays null — the customer, not a merchant user,
 * resolved it; merchant dismiss reasons are a separate, unchanged enum.
 */
async function suppressLiveRow(shopId, liveRow, reason, metricName, now = new Date(), transaction = null) {
    const { CustomerOpportunity } = entities();
    const [updated] = await CustomerOpportunity.update({
        status: 'DISMISSED', resolved_at: now, resolved_by: null, resolution_reason: reason,
    }, {
        where: { id: liveRow.id, shop_id: shopId, status: { [Op.in]: LIVE_STATUSES } },
        ...(transaction ? { transaction } : {}),
    });
    if (updated) {
        metrics.increment(metricName);
        logger.info('opportunity.suppressed', { shopId, opportunityId: liveRow.id, reason });
    }
    return updated > 0;
}

/**
 * Sweep-wide opt-out pass: live rows whose customers are OUTSIDE this run's
 * rotated conversation window still get suppressed when the customer opted
 * out. Bounded by MAX_LIVE_FOR_CONVERSION like the conversion sweep.
 */
async function suppressOptedOutLive(shopId, { now = new Date(), transaction = null, excludeCustomerIds = [] } = {}) {
    const { CustomerOpportunity, Customer } = entities();
    const exclude = new Set(excludeCustomerIds);
    const rows = await CustomerOpportunity.findAll({
        where: { shop_id: shopId, status: { [Op.in]: LIVE_STATUSES } },
        attributes: ['id', 'customer_id'],
        include: [{
            model: Customer,
            as: 'customer',
            attributes: ['id', 'channel_type', 'messaging_consent'],
            where: { shop_id: shopId },
            required: true,
        }],
        // Oldest live rows first: under the 500-cap, long-stale opted-out rows
        // cannot be starved behind a churning head of the set.
        order: [['last_signal_at', 'ASC']],
        limit: CONFIG.MAX_LIVE_FOR_CONVERSION,
        ...(transaction ? { transaction } : {}),
    });
    if (rows.length >= CONFIG.MAX_LIVE_FOR_CONVERSION) {
        logger.info('opportunity.suppress_sweep_capped', { shopId, cap: CONFIG.MAX_LIVE_FOR_CONVERSION });
    }
    let suppressed = 0;
    for (const row of rows) {
        if (exclude.size && exclude.has(row.customer_id)) continue;
        const customer = row.customer ? plain(row.customer) : null;
        if (!customer) continue;
        if (contactability(customer, now).reason !== 'OPTED_OUT') continue;
        if (await suppressLiveRow(shopId, row, 'OPTED_OUT', 'opportunity.suppressed_opt_out', now, transaction)) {
            suppressed += 1;
        }
    }
    return suppressed;
}

/**
 * Convert live opportunities whose customer has since placed an order (linked
 * by customer_id, or an unlinked order with the same normalized phone).
 *
 * CI-01 sweep guard: an unlinked order may only convert when EXACTLY ONE
 * customer in the shop owns that normalized phone. A shared or mistyped
 * number would otherwise misattribute a conversion to several customers, so
 * the ambiguous candidate is skipped and counted; the next detector run rechecks.
 */
async function convertLiveOpportunities(shopId, { now = new Date(), transaction = null } = {}) {
    const { CustomerOpportunity, Customer } = entities();
    const live = await CustomerOpportunity.findAll({
        where: { shop_id: shopId, status: { [Op.in]: LIVE_STATUSES } },
        attributes: ['id', 'customer_id', 'first_signal_at'],
        order: [['first_signal_at', 'ASC']],
        limit: CONFIG.MAX_LIVE_FOR_CONVERSION,
        ...(transaction ? { transaction } : {}),
    });
    if (!live.length) return { converted: 0, ambiguousSkipped: 0, scanTruncated: false };
    const customers = await Customer.findAll({
        where: { shop_id: shopId, id: { [Op.in]: live.map((o) => o.customer_id) } },
        attributes: ['id', 'phone'],
        ...(transaction ? { transaction } : {}),
    });
    const earliest = new Date(Math.min(...live.map((o) => ms(o.first_signal_at))));
    // M4 honesty: the coverage variant tells us when the shared 5000-order
    // window truncated candidates for some customer — conversion is then a
    // lower bound, reported (not silently lost to expiry).
    const ordersWithCoverage = await loadOrdersForCustomersWithCoverage(shopId, customers, { since: earliest, transaction });
    const ordersByCustomer = new Map([...ordersWithCoverage.entries()].map(([id, v]) => [id, v.orders]));
    let scanTruncated = false;
    for (const { order_coverage: cov } of ordersWithCoverage.values()) {
        if (!cov.complete) { scanTruncated = true; break; }
    }

    // Shop-wide read over stored spellings. The fan-out flag (normalized,
    // authoritative) decides ambiguity; this count only catches spellings the
    // variant list happens to miss on the fan-out side — belt and braces.
    const variants = [...new Set(customers.flatMap((c) => phoneVariants(c.phone)))];
    const ownerCountByNormalized = new Map();
    if (variants.length) {
        const owners = await Customer.findAll({
            where: { shop_id: shopId, phone: { [Op.in]: variants } },
            attributes: ['id', 'phone'],
            limit: 2000,
            ...(transaction ? { transaction } : {}),
        });
        for (const owner of owners) {
            const normalized = normalizeBdMobile(owner.phone);
            if (!normalized) continue;
            ownerCountByNormalized.set(normalized, (ownerCountByNormalized.get(normalized) || 0) + 1);
        }
    }

    let converted = 0;
    let ambiguousSkipped = 0;
    for (const opportunity of live) {
        const candidates = (ordersByCustomer.get(opportunity.customer_id) || [])
            .filter((order) => ms(order.created_at) >= ms(opportunity.first_signal_at))
            .sort((a, b) => ms(a.created_at) - ms(b.created_at));
        let chosen = null;
        let sawAmbiguous = false;
        for (const order of candidates) {
            if (order.link === 'PHONE_MATCH') {
                const owners = ownerCountByNormalized.get(normalizeBdMobile(order.customer_phone)) || 0;
                if (order.phone_match_ambiguous || owners > 1) {
                    sawAmbiguous = true;
                    metrics.increment('opportunity.conversion_ambiguous');
                    logger.warn('opportunity.conversion_ambiguous', {
                        shopId, opportunityId: opportunity.id, orderId: order.id, owner_count: owners,
                    });
                    continue;
                }
            }
            chosen = order;
            break;
        }
        if (!chosen && sawAmbiguous) ambiguousSkipped += 1;
        if (chosen && await markConverted(shopId, opportunity.id, chosen.id, { now, transaction })) converted += 1;
    }
    return { converted, ambiguousSkipped, scanTruncated };
}

async function markConverted(shopId, opportunityId, orderId, { now = new Date(), transaction = null } = {}) {
    const { CustomerOpportunity } = entities();
    const [updated] = await CustomerOpportunity.update({
        status: 'CONVERTED',
        converted_order_id: orderId,
        resolved_at: now,
        resolution_reason: 'ORDER_CREATED',
    }, {
        where: { id: opportunityId, shop_id: shopId, status: { [Op.in]: LIVE_STATUSES } },
        ...(transaction ? { transaction } : {}),
    });
    if (updated) {
        metrics.increment('opportunity.converted');
        logger.info('opportunity.converted', { shopId, opportunityId, orderId });
    }
    return updated > 0;
}

/**
 * Post-commit hook from order creation: convert immediately instead of waiting
 * for the next sweep. Best effort — failures are counted and the sweep
 * converts later. Never throws into the order path.
 *
 * CI-01 hook guard: for an UNLINKED order (no customer_id), the phone is the
 * only identity evidence. If it normalizes to more than one customer in the
 * shop, the conversion is ambiguous — nothing converts and the fact is
 * counted + logged with ids only. A linked order always converts its own
 * customer's rows untouched.
 */
async function convertForOrder(order) {
    try {
        if (!order?.id || !order?.shop_id) return 0;
        const { isCustomerIntelligenceEnabled } = require('../pilot-features/pilot-features.service');
        if (!(await isCustomerIntelligenceEnabled(order.shop_id))) return 0;
        const { CustomerOpportunity } = entities();
        let customerIds;
        if (order.customer_id) {
            customerIds = [order.customer_id];
        } else {
            const matches = await findCustomersByPhone(order.shop_id, order.customer_phone);
            if (matches.length > 1) {
                metrics.increment('opportunity.conversion_ambiguous');
                logger.warn('opportunity.conversion_ambiguous', {
                    shopId: order.shop_id,
                    orderId: order.id,
                    customer_ids: matches.map((c) => c.id),
                });
                return 0;
            }
            customerIds = matches.map((c) => c.id);
        }
        if (!customerIds.length) return 0;
        const createdAt = order.created_at || order.createdAt || new Date();
        const live = await CustomerOpportunity.findAll({
            where: {
                shop_id: order.shop_id,
                customer_id: { [Op.in]: customerIds },
                status: { [Op.in]: LIVE_STATUSES },
                first_signal_at: { [Op.lte]: createdAt },
            },
            attributes: ['id'],
        });
        let converted = 0;
        for (const opportunity of live) {
            if (await markConverted(order.shop_id, opportunity.id, order.id)) converted += 1;
        }
        return converted;
    } catch (error) {
        metrics.increment('opportunity.conversion_hook_failed');
        logger.warn('opportunity.conversion_hook_failed', { orderId: order?.id, error: error.message });
        return 0;
    }
}

async function expireStale(shopId, { now = new Date(), transaction = null } = {}) {
    const { CustomerOpportunity } = entities();
    const options = transaction ? { transaction } : {};
    const [openExpired] = await CustomerOpportunity.update({
        status: 'EXPIRED', resolved_at: now, resolution_reason: 'NO_ACTIVITY',
    }, {
        where: {
            shop_id: shopId,
            status: 'OPEN',
            last_signal_at: { [Op.lt]: new Date(now.getTime() - CONFIG.OPEN_EXPIRY_MS) },
        },
        ...options,
    });
    const [actionedExpired] = await CustomerOpportunity.update({
        status: 'EXPIRED', resolved_at: now, resolution_reason: 'NO_ORDER_AFTER_FOLLOW_UP',
    }, {
        where: {
            shop_id: shopId,
            status: 'ACTIONED',
            actioned_at: { [Op.lt]: new Date(now.getTime() - CONFIG.ACTIONED_EXPIRY_MS) },
        },
        ...options,
    });
    const expired = (openExpired || 0) + (actionedExpired || 0);
    if (expired) metrics.increment('opportunity.expired', expired);
    return expired;
}

// ── Merchant actions ─────────────────────────────────────────────────────────

async function transitionForMerchant(shopId, opportunityId, fromStatuses, values) {
    const { CustomerOpportunity } = entities();
    const [updated] = await CustomerOpportunity.update(values, {
        where: { id: opportunityId, shop_id: shopId, status: { [Op.in]: fromStatuses } },
    });
    const current = await CustomerOpportunity.findOne({ where: { id: opportunityId, shop_id: shopId } });
    if (!current) throw new AppError('Opportunity not found', 404, 'NOT_FOUND');
    if (!updated) {
        throw new AppError(
            `Opportunity is already ${current.status.toLowerCase()}`,
            409,
            'OPPORTUNITY_STATE_CONFLICT',
        );
    }
    return current;
}

async function markContacted(shopId, opportunityId, userId) {
    const opportunity = await transitionForMerchant(shopId, opportunityId, ['OPEN'], {
        status: 'ACTIONED', actioned_at: new Date(), actioned_by: userId,
    });
    metrics.increment('opportunity.actioned');
    return opportunity;
}

async function dismiss(shopId, opportunityId, userId, reason) {
    if (!DISMISS_REASONS.includes(reason)) {
        throw new AppError('Invalid dismiss reason', 400, 'VALIDATION_ERROR');
    }
    const opportunity = await transitionForMerchant(shopId, opportunityId, LIVE_STATUSES, {
        status: 'DISMISSED', resolved_at: new Date(), resolved_by: userId, resolution_reason: reason,
    });
    metrics.increment('opportunity.dismissed');
    return opportunity;
}

// ── Read models ──────────────────────────────────────────────────────────────

/**
 * CI-08: the deadline the NEXT expiry pass will use, derived from the same
 * constants expireStale applies — OPEN ages out OPEN_EXPIRY_MS after its last
 * signal, ACTIONED ACTIONED_EXPIRY_MS after the merchant acted. Terminal rows
 * never expire again, so they carry no deadline. Pure; exported for tests.
 */
function expiresAtFor(data) {
    if (!LIVE_STATUSES.includes(data.status)) return null;
    if (data.status === 'ACTIONED') {
        return data.actioned_at ? new Date(ms(data.actioned_at) + CONFIG.ACTIONED_EXPIRY_MS).toISOString() : null;
    }
    return data.last_signal_at ? new Date(ms(data.last_signal_at) + CONFIG.OPEN_EXPIRY_MS).toISOString() : null;
}

function serializeOpportunity(row, now = new Date()) {
    const data = plain(row);
    const customer = data.customer || null;
    return {
        id: data.id,
        status: data.status,
        strength: data.strength,
        reasons: data.reasons || [],
        signals: (data.signals || []).map((s) => ({
            code: s.code,
            source: s.source,
            intent_id: s.intent_id || null,
            attribute: s.attribute || null,
            checkout_step: s.checkout_step || null,
            message_id: s.message_id || null,
            at: s.at,
        })),
        product_refs: data.product_refs || [],
        customer_id: data.customer_id,
        conversation_id: data.conversation_id,
        first_signal_at: data.first_signal_at,
        last_signal_at: data.last_signal_at,
        detected_at: data.detected_at,
        actioned_at: data.actioned_at,
        actioned_by: data.actioned_by || null,
        converted_order_id: data.converted_order_id,
        resolved_at: data.resolved_at,
        resolved_by: data.resolved_by || null,
        resolution_reason: data.resolution_reason,
        expires_at: expiresAtFor(data),
        contactability: customer ? contactability(customer, now) : null,
        detector_version: data.detector_version,
        recommended_action: recommendedAction(data, customer, now),
        customer: customer ? {
            id: customer.id,
            name: customer.name,
            channel_type: customer.channel_type,
        } : null,
    };
}

/** What the merchant should do next — always a manual, policy-gated step. */
function recommendedAction(opportunity, customer, now) {
    if (!LIVE_STATUSES.includes(opportunity.status)) return null;
    const contact = customer ? contactability(customer, now) : null;
    if (contact?.window_open) {
        return { code: 'REPLY_IN_INBOX', window_closes_at: contact.window_closes_at };
    }
    if (contact?.reason === 'OPTED_OUT') return { code: 'DO_NOT_CONTACT' };
    if (contact?.platform) return { code: 'WAIT_FOR_CUSTOMER_MESSAGE', reason: contact.reason };
    return { code: 'CONTACT_BY_PHONE' };
}

const SORT_DEFINITIONS = Object.freeze({
    priority: 'Strength first (HIGH before MEDIUM), newest signal within each strength.',
    recent: 'Newest signal first, any strength.',
});

/**
 * CI-08 list filters: strength HIGH|MEDIUM, sort priority (default, the
 * historical order) | recent, status RESOLVED alias = CONVERTED+DISMISSED+
 * EXPIRED. The response echoes the applied sort with its definition so the
 * merchant UI never has to guess what the order meant.
 */
async function listOpportunities(shopId, {
    status = 'LIVE', strength = '', sort = 'priority', page = 1, pageSize = 20,
} = {}, now = new Date()) {
    const { CustomerOpportunity, Customer } = entities();
    const statuses = status === 'LIVE' ? LIVE_STATUSES
        : status === 'RESOLVED' ? TERMINAL_STATUSES
            : [status];
    const where = { shop_id: shopId, status: { [Op.in]: statuses } };
    if (strength) where.strength = strength;
    const appliedSort = sort === 'recent' ? 'recent' : 'priority';
    const order = appliedSort === 'recent'
        ? [['last_signal_at', 'DESC'], ['id', 'ASC']]
        : [['strength', 'ASC'], ['last_signal_at', 'DESC']];
    const { count, rows } = await CustomerOpportunity.findAndCountAll({
        where,
        include: [{
            model: Customer,
            as: 'customer',
            attributes: ['id', 'name', 'channel_type', 'messaging_consent'],
            where: { shop_id: shopId },
            required: true,
        }],
        order,
        limit: pageSize,
        offset: (page - 1) * pageSize,
        distinct: true,
    });
    return {
        data: rows.map((row) => serializeOpportunity(row, now)),
        total: count,
        page,
        pageSize,
        sort: appliedSort,
        sort_definition: SORT_DEFINITIONS[appliedSort],
    };
}

/**
 * P+01: batch live-opportunity projection keyed by customer id, built with the
 * SAME serializer the opportunity API uses — the Inbox shows this exact
 * authoritative shape, never a second/competing projection. At most one live
 * row per customer exists (partial unique index), so the map is well-defined.
 * @param {string} shopId
 * @param {string[]} customerIds
 * @returns {Promise<Map<string, object>>}
 */
async function liveOpportunitiesForCustomers(shopId, customerIds, now = new Date()) {
    const ids = [...new Set((Array.isArray(customerIds) ? customerIds : []).filter(Boolean))];
    const out = new Map();
    if (!shopId || ids.length === 0) return out;
    const { CustomerOpportunity, Customer } = entities();
    const rows = await CustomerOpportunity.findAll({
        where: {
            shop_id: shopId,
            customer_id: { [Op.in]: ids },
            status: { [Op.in]: LIVE_STATUSES },
        },
        include: [{
            model: Customer,
            as: 'customer',
            attributes: ['id', 'name', 'channel_type', 'messaging_consent'],
            where: { shop_id: shopId },
            required: true,
        }],
    });
    for (const row of rows) {
        const data = plain(row);
        out.set(data.customer_id, serializeOpportunity(row, now));
    }
    return out;
}

const median = (values) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

/**
 * M09: delivery outcomes of converted opportunities, through the SAME shared
 * classifier Customer 360 and Order Confidence use (order-outcome.js) — one
 * shop-scoped order read, no second authority. `complete:false` is honest:
 * it means the opportunity scan hit its row cap, a CONVERTED row carried no
 * order reference, or a referenced order row no longer exists.
 */
async function convertedOrderOutcomes(shopId, orderIds, { missingRefs = 0, scanCapped = false } = {}) {
    const outcomes = {
        delivered: 0, returned: 0, cancelled: 0, in_progress: 0,
        orders_scanned: 0,
        complete: missingRefs === 0 && !scanCapped,
    };
    if (!orderIds.size) return outcomes;
    const { Order } = entities();
    const orders = await Order.findAll({
        where: { shop_id: shopId, id: { [Op.in]: [...orderIds] } },
        attributes: ORDER_FACT_ATTRIBUTES,
    });
    outcomes.orders_scanned = orders.length;
    if (orders.length < orderIds.size) outcomes.complete = false;
    for (const order of orders) {
        const outcome = classifyOrderOutcome(order);
        if (outcome === OUTCOMES.DELIVERED) outcomes.delivered += 1;
        else if (outcome === OUTCOMES.RETURNED) outcomes.returned += 1;
        else if (outcome === OUTCOMES.CANCELLED) outcomes.cancelled += 1;
        else outcomes.in_progress += 1;
    }
    return outcomes;
}

/**
 * Pilot measurement: how many opportunities were found and what happened to
 * them. Conversion rate is over resolved opportunities only, so still-open
 * ones do not dilute it. No revenue is claimed here.
 * The scan is deterministic (newest detections first): if it truncates at
 * SUMMARY_SCAN_CAP, `truncated:true` marks EVERY figure below as a scan of the
 * newest N, and the UI renders them as lower bounds.
 */
async function summary(shopId, { days = 30, now = new Date() } = {}) {
    const { CustomerOpportunity } = entities();
    const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const rows = await CustomerOpportunity.findAll({
        where: { shop_id: shopId, detected_at: { [Op.gte]: since } },
        attributes: ['status', 'strength', 'detected_at', 'actioned_at', 'resolved_at', 'converted_order_id', 'resolution_reason'],
        order: [['detected_at', 'DESC'], ['id', 'ASC']],
        limit: SUMMARY_SCAN_CAP,
    });
    const truncated = rows.length >= SUMMARY_SCAN_CAP;
    const byStatus = { OPEN: 0, ACTIONED: 0, CONVERTED: 0, DISMISSED: 0, EXPIRED: 0 };
    const byStrength = { HIGH: 0, MEDIUM: 0 };
    const dismissedByReason = {};
    const minutesToAction = [];
    const minutesToOrder = [];
    const convertedOrderIds = new Set();
    let convertedWithoutRef = 0;
    for (const row of rows) {
        byStatus[row.status] = (byStatus[row.status] || 0) + 1;
        byStrength[row.strength] = (byStrength[row.strength] || 0) + 1;
        if (row.status === 'DISMISSED') {
            const reason = row.resolution_reason || 'UNKNOWN';
            dismissedByReason[reason] = (dismissedByReason[reason] || 0) + 1;
        }
        if (row.actioned_at) minutesToAction.push(Math.round((ms(row.actioned_at) - ms(row.detected_at)) / 60000));
        if (row.status === 'CONVERTED') {
            if (row.resolved_at) {
                minutesToOrder.push(Math.round((ms(row.resolved_at) - ms(row.detected_at)) / 60000));
            }
            if (row.converted_order_id) convertedOrderIds.add(String(row.converted_order_id));
            else convertedWithoutRef += 1;
        }
    }
    const resolved = byStatus.CONVERTED + byStatus.DISMISSED + byStatus.EXPIRED;
    return {
        window_days: days,
        detected: rows.length,
        truncated,
        by_status: byStatus,
        by_strength: byStrength,
        dismissed_by_reason: dismissedByReason,
        conversion_rate: resolved ? Math.round((byStatus.CONVERTED / resolved) * 1000) / 1000 : null,
        median_minutes_to_action: median(minutesToAction.filter((m) => m >= 0)),
        median_minutes_to_order: median(minutesToOrder.filter((m) => m >= 0)),
        converted_outcomes: await convertedOrderOutcomes(shopId, convertedOrderIds, {
            missingRefs: convertedWithoutRef,
            scanCapped: truncated,
        }),
    };
}

module.exports = {
    CONFIG,
    LIVE_STATUSES,
    summary,
    TERMINAL_STATUSES,
    DISMISS_REASONS,
    detectForShop,
    evaluateCustomer,
    convertLiveOpportunities,
    convertForOrder,
    markConverted,
    expireStale,
    markContacted,
    dismiss,
    listOpportunities,
    liveOpportunitiesForCustomers,
    serializeOpportunity,
    recommendedAction,
    rotationWindow,
    suppressLiveRow,
    suppressOptedOutLive,
    expiresAtFor,
    SORT_DEFINITIONS,
};
