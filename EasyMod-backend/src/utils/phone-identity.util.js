'use strict';

/**
 * M08 ORD-09 — shared Bangladeshi phone identity.
 *
 * Extracted from customer-intelligence/order-outcome.js (CI-01 lineage) so the
 * order search authority (listOrders) and customer intelligence resolve the
 * same stored spellings of one number. A phone is only an identity when it is
 * a valid BD mobile; invalid input never associates two records.
 */

const { normalizePhone, validatePhone } = require('./validators/phone.validator');

/** Normalized BD mobile (01XXXXXXXXX) or null when not a valid BD mobile. */
function normalizeBdMobile(phone) {
    if (phone === null || phone === undefined) return null;
    const normalized = normalizePhone(String(phone).replace(/[\s-]/g, ''));
    return normalized && validatePhone(normalized, 'BD_MOBILE_STRICT') ? normalized : null;
}

/**
 * The stored spellings of one normalized BD mobile. Orders keep the phone as
 * entered, so an exact-match lookup must cover each spelling the checkout and
 * dashboard forms produce. Empty for anything that is not a valid BD mobile —
 * an invalid number never associates two records.
 */
function phoneVariants(phone) {
    const normalized = normalizeBdMobile(phone);
    if (!normalized) return [];
    // The zero-stripped form joins the canonical spellings: phones are stored
    // verbatim (checkout/webhook paths), and phoneSearchConditions already
    // treats `1XXXXXXXXX` as the same number.
    return [normalized, `+88${normalized}`, `88${normalized}`, normalized.slice(1)];
}

module.exports = { normalizeBdMobile, phoneVariants };
