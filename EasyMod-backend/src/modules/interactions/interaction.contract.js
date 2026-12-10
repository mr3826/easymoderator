'use strict';

/**
 * Interaction contract v1 (Pilot+ P+02)
 * ─────────────────────────────────────
 * Channel-neutral registry of structured customer choices. Mirrors the
 * discipline of ai/contracts/intent.contract.js: closed sets, versioned,
 * validated — the LLM NEVER authors options or operations. Titles come only
 * from this table (Meta limits: <= 13 quick replies, title <= 20 chars,
 * payload <= 1000 chars — enforced here so no caller can violate policy).
 *
 * A quick-reply payload is an OPAQUE REFERENCE:
 *     p1:<interaction-uuid>:<option-id>
 * It carries zero authority; interactions.service re-loads the row and checks
 * shop/customer/channel/conversation scope, expiry, status and the bound
 * business-context version before doing anything.
 */

// interaction/1.1.0 (mission 2026-12-10): additive — new checkout.add_more op
// and two amended Bangla labels. Compatibility: persisted rows keep their
// authoring-time options[] snapshots and the resolver validates membership
// against row.options (not the live registry), op keys are stable, so deployed
// SENT rows from 1.0.0 stay fully resolvable. No migration needed; the new op
// appears only on newly authored proposals.
const CONTRACT_VERSION = 'interaction/1.1.0';

const MAX_QUICK_REPLIES = 13;
const MAX_TITLE_CHARS = 20;
const MAX_PAYLOAD_CHARS = 1000;

const KINDS = Object.freeze({
    CLARIFY_NEEDS: 'CLARIFY_NEEDS',
    CHECKOUT_DECISION: 'CHECKOUT_DECISION',
    HUMAN_SUPPORT: 'HUMAN_SUPPORT',
    CHECKOUT_RESUME: 'CHECKOUT_RESUME',
    // Batch 1b (PE-06/07/10): one kind for product/variant/quantity selection —
    // the concrete catalog entity rides in row.options[] as DATA behind each
    // positional select:N slot (contract 03 §2.1.1). Selection is NOT purchase
    // confirmation: no select:* path may ever create or alter an order.
    PRODUCT_SELECTION: 'PRODUCT_SELECTION',
});

const TTL_MS = Object.freeze({
    CLARIFY_NEEDS: 30 * 60 * 1000,
    CHECKOUT_DECISION: 24 * 60 * 60 * 1000, // bounded anyway by session expiry + version
    HUMAN_SUPPORT: 24 * 60 * 60 * 1000,
    CHECKOUT_RESUME: 24 * 60 * 60 * 1000,
    // Catalog facts go stale fastest → shortest TTL (contract 03 §2.2).
    PRODUCT_SELECTION: 30 * 60 * 1000,
});

// Bangla numerals for the positional fallback titles (founder rule: keep Bangla
// numerals in Bangla copy). These are registry FALLBACKS only — a PRODUCT_SELECTION
// row renders dynamic titles from its options[] catalog data.
const BN_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];
const bnNumber = (n) => String(n).split('').map((d) => BN_DIGITS[Number(d)] ?? d).join('');

/**
 * Operations: the ONLY things a tap can express. Each maps to a canonical
 * customer-typed equivalent executed by the EXISTING authoritative code path
 * (bridge / step machine / handoff). None invents business facts: a confirm
 * tap re-enters the same gate + material revalidation as a typed "yes".
 */
const OPERATIONS = Object.freeze({
    'delivery.info': { kind: KINDS.CLARIFY_NEEDS, titles: { bn: 'ডেলিভারি তথ্য', en: 'Delivery info' } },
    'support.human': { kind: KINDS.CLARIFY_NEEDS, titles: { bn: 'মানুষকে দিন', en: 'Talk to a person' } },
    // Contextual-commerce §9: Continue is the INCOMPLETE-checkout decision
    // (advance the preserved cart), distinct from Confirm (commit the verified
    // summary). Rendered only when the bound session is not at ORDER_SUMMARY;
    // dispatch feeds the canonical typed equivalent ("done") to the machine.
    'checkout.continue': { kind: KINDS.CHECKOUT_DECISION, titles: { bn: 'চেকআউট করুন', en: 'Checkout' } },
    // interaction/1.1.0: the "add another product" decision at an incomplete
    // checkout. Dispatch feeds the canonical typed bare-add ("add") to the
    // EXISTING machine — retains the cart, enters product selection. Never an
    // order-bearing op.
    'checkout.add_more': { kind: KINDS.CHECKOUT_DECISION, titles: { bn: 'আরও পণ্য যোগ করুন', en: 'Add another product' } },
    'checkout.review': { kind: KINDS.CHECKOUT_DECISION, titles: { bn: 'আবার দেখুন', en: 'Review order' } },
    'checkout.change': { kind: KINDS.CHECKOUT_DECISION, titles: { bn: 'পরিবর্তন', en: 'Change something' } },
    'checkout.cancel': { kind: KINDS.CHECKOUT_DECISION, titles: { bn: 'বাতিল করুন', en: 'Cancel checkout' } },
    'checkout.confirm': { kind: KINDS.CHECKOUT_DECISION, titles: { bn: 'অর্ডার নিশ্চিত করুন', en: 'Confirm order' }, requiresBound: 'order_session' },
    'support.wait': { kind: KINDS.HUMAN_SUPPORT, titles: { bn: 'অপেক্ষা করব', en: 'Wait for a person' } },
    'support.continue': { kind: KINDS.HUMAN_SUPPORT, titles: { bn: 'AI-এর সাথেই', en: 'Continue now' } },
    'checkout.resume': { kind: KINDS.CHECKOUT_RESUME, titles: { bn: 'অর্ডার চালান', en: 'Continue order' } },
    'checkout.later': { kind: KINDS.CHECKOUT_RESUME, titles: { bn: 'পরে করব', en: 'Later' } },
    // ── Batch 1b PRODUCT_SELECTION ──────────────────────────────────────────
    // Fixed positional family: option slot i of a PRODUCT_SELECTION row is
    // select:i (i ≤ 13 = Meta quick-reply cap, aligned to the existing
    // positional numbered fallback in findNumberedLivePayload). The ids are
    // STATIC registry keys — the dynamic catalog reference (product/variant/
    // quantity + display title) lives in the row's options[] as data, so the
    // payload stays zero-authority `p1:<row-uuid>:<op>` and the resolver can
    // re-load + re-validate the row (contract 03 §2.1.1). Selecting is NOT
    // confirming: these ops never create or alter an order.
    ...Object.fromEntries(Array.from({ length: MAX_QUICK_REPLIES }, (_unused, i) => [
        `select:${i + 1}`,
        { kind: KINDS.PRODUCT_SELECTION, titles: { bn: `পণ্য ${bnNumber(i + 1)}`, en: `Product ${i + 1}` } },
    ])),
    'product.info': { kind: KINDS.PRODUCT_SELECTION, titles: { bn: 'তথ্য দেখুন', en: 'Product info' } },
    'variant.info': { kind: KINDS.PRODUCT_SELECTION, titles: { bn: 'ভ্যারিয়েন্ট', en: 'Variants' } },
});

const KIND_OPERATIONS = Object.freeze({
    [KINDS.CLARIFY_NEEDS]: ['delivery.info', 'support.human'],
    [KINDS.CHECKOUT_DECISION]: ['checkout.continue', 'checkout.add_more', 'checkout.review', 'checkout.change', 'checkout.cancel', 'checkout.confirm'],
    [KINDS.HUMAN_SUPPORT]: ['support.wait', 'support.continue'],
    [KINDS.CHECKOUT_RESUME]: ['checkout.resume', 'checkout.later'],
    // Full allowed set for the kind; the concrete live slots of a row are the
    // select:1..select:N entries its options[] actually carries (+ read ops
    // when the offer includes them).
    [KINDS.PRODUCT_SELECTION]: Object.freeze([
        ...Array.from({ length: MAX_QUICK_REPLIES }, (_unused, i) => `select:${i + 1}`),
        'product.info', 'variant.info',
    ]),
});

const STATUSES = Object.freeze(['GENERATED', 'SENT', 'EXECUTING', 'CONSUMED', 'SUPERSEDED', 'EXPIRED', 'VOID']);
const LIVE_STATUSES = Object.freeze(['GENERATED', 'SENT', 'EXECUTING']);

const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildPayload(interactionId, optionId) {
    const payload = `p1:${interactionId}:${optionId}`;
    if (payload.length > MAX_PAYLOAD_CHARS) throw new Error('interaction payload exceeds Meta limit');
    return payload;
}

/**
 * Strict parse — unknown shape is NOT an interaction (free text).
 *
 * Batch 1b: PRODUCT_SELECTION option ids legitimately contain a colon
 * (`select:13`), so the id/option split is on the FIRST colon after `p1:`
 * instead of a fixed three-way split. The security invariants are unchanged:
 * still `p1:`-prefixed only, the interaction id must still be UUID-shaped,
 * and the ENTIRE remainder must still be an exact registered OPERATIONS key —
 * anything unregistered (forged, nested, `select:14`, empty) stays free text.
 */
function parsePayload(payload) {
    if (typeof payload !== 'string' || !payload.startsWith('p1:')) return null;
    const rest = payload.slice(3);
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep === rest.length - 1) return null;
    const id = rest.slice(0, sep);
    const optionId = rest.slice(sep + 1);
    if (!uuidShape.test(id)) return null;
    if (!OPERATIONS[optionId]) return null;
    return { interactionId: id, optionId };
}

function titleFor(operationId, language) {
    const op = OPERATIONS[operationId];
    if (!op) return null;
    const title = (language === 'en' ? op.titles.en : op.titles.bn) || op.titles.en;
    return title.length <= MAX_TITLE_CHARS ? title : title.slice(0, MAX_TITLE_CHARS);
}

/**
 * Options snapshot for a kind in a language (bounded, registry-only).
 *
 * `rows` is only consulted for KINDS.PRODUCT_SELECTION (§2.1.1 escape hatch):
 * caller-supplied CATALOG DATA slots [{product_id?, variant_id?, quantity?,
 * title, option_id?}] rendered positionally — the i-th catalog slot becomes
 * operation `select:i` (ids stay closed-registry keys), titles are the dynamic
 * catalog names truncated to MAX_TITLE_CHARS, and at most MAX_QUICK_REPLIES
 * options are produced. A row entry carrying a registered PRODUCT_SELECTION
 * static id (product.info/variant.info) and no binding ids passes through at
 * its position. ALL other kinds ignore `rows` entirely and render byte-
 * identically to the pre-Batch-1b table above. The binding ids are kept on the
 * option object as row DATA (never authority — dispatch re-validates them).
 */
function optionsForKind(kind, language, { boundSession = false, rows = null, confirmEligible = true } = {}) {
    if (kind === KINDS.PRODUCT_SELECTION) {
        const options = [];
        const used = new Set();
        let selectIndex = 0;
        for (const item of Array.isArray(rows) ? rows : []) {
            if (options.length >= MAX_QUICK_REPLIES) break;
            if (!item || typeof item !== 'object') continue;
            const hasBinding = Boolean(item.product_id || item.variant_id
                || (Number.isInteger(item.quantity) && item.quantity > 0));
            if (hasBinding) {
                selectIndex += 1;
                const operationId = `select:${selectIndex}`;
                const rawTitle = typeof item.title === 'string' ? item.title.trim() : '';
                if (!rawTitle) continue;
                used.add(operationId);
                options.push({
                    option_id: operationId,
                    operation_id: operationId,
                    title: rawTitle.slice(0, MAX_TITLE_CHARS),
                    product_id: item.product_id || null,
                    variant_id: item.variant_id || null,
                    quantity: Number.isInteger(item.quantity) && item.quantity > 0 ? item.quantity : null,
                });
                continue;
            }
            // Static read-op pass-through (closed registry only — never a
            // caller-invented operation id).
            const operationId = item.option_id;
            const op = OPERATIONS[operationId];
            if (!op || op.kind !== kind || used.has(operationId)) continue;
            const title = (typeof item.title === 'string' && item.title.trim())
                ? item.title.trim().slice(0, MAX_TITLE_CHARS)
                : titleFor(operationId, language);
            if (!title) continue;
            used.add(operationId);
            options.push({ option_id: operationId, operation_id: operationId, title });
        }
        return options;
    }

    const ids = KIND_OPERATIONS[kind] || [];
    const options = [];
    for (const operationId of ids) {
        const op = OPERATIONS[operationId];
        if (op.requiresBound === 'order_session' && !boundSession) continue;
        // §9 state-appropriate semantics: an INCOMPLETE checkout offers
        // Continue/Edit/Cancel (never Confirm — there is no verified summary to
        // bind); the complete ORDER_SUMMARY keeps its exact legacy four
        // (Review/Change/Cancel/Confirm). Default confirmEligible=true preserves
        // every pre-amendment caller byte-for-byte.
        if (kind === KINDS.CHECKOUT_DECISION) {
            if ((operationId === 'checkout.continue' || operationId === 'checkout.add_more') && confirmEligible) continue;
            if ((operationId === 'checkout.confirm' || operationId === 'checkout.review') && !confirmEligible) continue;
        }
        const title = titleFor(operationId, language);
        if (!title) continue;
        options.push({ option_id: operationId, operation_id: operationId, title });
        if (options.length >= MAX_QUICK_REPLIES) break;
    }
    return options;
}

/** True for the positional selection family (select:1..select:MAX_QUICK_REPLIES). */
function isSelectOperation(optionId) {
    return typeof optionId === 'string'
        && OPERATIONS[optionId] !== undefined
        && OPERATIONS[optionId].kind === KINDS.PRODUCT_SELECTION
        && /^select:([1-9]|1[0-3])$/.test(optionId);
}

function validateOptions(options) {
    if (!Array.isArray(options) || options.length === 0 || options.length > MAX_QUICK_REPLIES) return false;
    return options.every((o) => o
        && typeof o.option_id === 'string'
        && OPERATIONS[o.option_id]
        && typeof o.title === 'string'
        && o.title.length > 0
        && o.title.length <= MAX_TITLE_CHARS);
}

module.exports = {
    CONTRACT_VERSION,
    KINDS,
    OPERATIONS,
    KIND_OPERATIONS,
    STATUSES,
    LIVE_STATUSES,
    TTL_MS,
    MAX_QUICK_REPLIES,
    MAX_TITLE_CHARS,
    MAX_PAYLOAD_CHARS,
    buildPayload,
    parsePayload,
    titleFor,
    optionsForKind,
    validateOptions,
    isSelectOperation,
};
