'use strict';

/**
 * CI-06 server-side customer segments — pure predicates over the same facts
 * the Customer 360 list already computes (ADR-0005: derived at read time,
 * never stored, no AI score). Membership here is what the merchant sees;
 * there is no second client-side definition to drift from.
 *
 * Every definition is exposed alongside results so UI and API can never
 * disagree on what a chip means.
 */

const { INACTIVE_AFTER_DAYS } = require('./customer-state');

const SEGMENT_DEFINITIONS_VERSION = 'customer-segments/1.0.0';
const DAY_MS = 24 * 60 * 60 * 1000;
const NEW_BUYER_WINDOW_DAYS = 30;

const SEGMENTS = Object.freeze({
    REPEAT_BUYER: 'repeat_buyer',
    NEW_BUYER: 'new_buyer',
    INTERESTED: 'interested',
    INACTIVE: 'inactive',
    FOLLOW_UP_DUE: 'follow_up_due',
    RETURNED_HISTORY: 'returned_history',
});

const SEGMENT_NAMES = Object.freeze(Object.values(SEGMENTS));

// CI-06 non-join segments scan at most this many candidate customers per
// request; when more match, results and totals are explicit lower bounds
// (segment_coverage.complete=false).
const SEGMENT_SCAN_CAP = 2000;

const SEGMENT_DEFINITIONS = Object.freeze({
    [SEGMENTS.REPEAT_BUYER]: 'At least two orders classified DELIVERED by the shared order-outcome classifier.',
    [SEGMENTS.NEW_BUYER]: 'First DELIVERED order within the last 30 days. Customers whose delivered orders carry no recorded delivered time are never counted (null, not guessed).',
    [SEGMENTS.INTERESTED]: 'Has a live sales opportunity (OPEN or ACTIONED) — the same join the opportunities view uses.',
    [SEGMENTS.INACTIVE]: `No recorded activity (conversation, order, inbound message or first-seen) for more than ${INACTIVE_AFTER_DAYS} days — the same inputs and threshold as the customer lifecycle state.`,
    [SEGMENTS.FOLLOW_UP_DUE]: 'Has a live sales opportunity AND the messaging contactability window (24h after the last inbound message) is open.',
    [SEGMENTS.RETURNED_HISTORY]: 'At least one order classified RETURNED by the shared classifier — independent of every other segment.',
});

const daysSince = (at, now) => (at ? (now.getTime() - new Date(at).getTime()) / DAY_MS : null);

/**
 * @param {string} segment one of SEGMENT_NAMES
 * @param {object} facts {
 *   summary: summarizeOrders() output (delivered_orders, returned_orders,
 *            first_delivered_at),
 *   lastActivityAt: string|null,
 *   hasLiveOpportunity: boolean,
 *   contactWindowOpen: boolean,
 * }
 * @param {Date} now
 * @returns {boolean}
 */
function matchesSegment(segment, facts, now = new Date()) {
    const summary = facts.summary || {};
    const delivered = summary.delivered_orders || 0;
    switch (segment) {
        case SEGMENTS.REPEAT_BUYER:
            return delivered >= 2;
        case SEGMENTS.NEW_BUYER: {
            if (!summary.first_delivered_at) return false;
            const age = daysSince(summary.first_delivered_at, now);
            return age !== null && age >= 0 && age <= NEW_BUYER_WINDOW_DAYS;
        }
        case SEGMENTS.INTERESTED:
            return Boolean(facts.hasLiveOpportunity);
        case SEGMENTS.INACTIVE: {
            const age = daysSince(facts.lastActivityAt, now);
            return age !== null && age > INACTIVE_AFTER_DAYS;
        }
        case SEGMENTS.FOLLOW_UP_DUE:
            return Boolean(facts.hasLiveOpportunity) && facts.contactWindowOpen === true;
        case SEGMENTS.RETURNED_HISTORY:
            return (summary.returned_orders || 0) >= 1;
        default:
            return false;
    }
}

module.exports = {
    SEGMENT_DEFINITIONS_VERSION,
    SEGMENTS,
    SEGMENT_NAMES,
    SEGMENT_DEFINITIONS,
    SEGMENT_SCAN_CAP,
    NEW_BUYER_WINDOW_DAYS,
    matchesSegment,
};
