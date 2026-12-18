'use strict';

/**
 * M08 ORD-03 — one lifecycle vocabulary authority.
 *
 * `order_status` values split into two recognized layers:
 *  - CLIENT_ORDER_STATES: values an order may legitimately hold across reads
 *    and what creation endpoints may request (server-authoritative rules in
 *    order.service still reject forged terminal/client values at create).
 *  - SERVER_LIFECYCLE_EXTRA: terminal/provider states written ONLY by trusted
 *    server paths (courier webhooks, payment callbacks). They are legal order
 *    states post-creation but must never arrive through a client payload.
 *
 * enforceStateConsistency and every vocabulary validation consume this module;
 * the previous private ORDER_STATES list omitted webhook-written `delivered`,
 * which made the consistency guard rewrite a delivered order back to draft.
 */

const CLIENT_ORDER_STATES = Object.freeze([
    'draft', 'pending', 'confirmed', 'processing', 'completed', 'placed', 'paid', 'fulfilled', 'cancelled', 'refunded',
]);

const SERVER_LIFECYCLE_EXTRA = Object.freeze(['delivered', 'shipped', 'returned', 'partial_returned']);

const ALL_ORDER_STATES = Object.freeze([...CLIENT_ORDER_STATES, ...SERVER_LIFECYCLE_EXTRA]);

const ORDER_STATES_SET = new Set(ALL_ORDER_STATES);
const CLIENT_STATES_SET = new Set(CLIENT_ORDER_STATES);

const isKnownOrderState = (value) => ORDER_STATES_SET.has(String(value));
const isClientSettableState = (value) => CLIENT_STATES_SET.has(String(value));

const PAYMENT_STATES = Object.freeze(['pending', 'paid', 'unpaid', 'refunded', 'partially_paid']);
// Production writes include fulfilled (manual) and partially_fulfilled
// (partial delivery webhook) — the mobile/web filter vocab must accept what
// the server actually stores (M08 ORD-11/D16 alignment).
const FULFILLMENT_STATES = Object.freeze([
    'unfulfilled', 'pending', 'processing', 'shipped', 'delivered',
    'fulfilled', 'partially_fulfilled', 'returned', 'cancelled',
]);

module.exports = {
    CLIENT_ORDER_STATES,
    SERVER_LIFECYCLE_EXTRA,
    ALL_ORDER_STATES,
    PAYMENT_STATES,
    FULFILLMENT_STATES,
    isKnownOrderState,
    isClientSettableState,
};
