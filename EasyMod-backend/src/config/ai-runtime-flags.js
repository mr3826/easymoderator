'use strict';

// Every MUTATING action type must map to an explicit sub-flag. A mutating
// type with no mapping (including any type added later) is DENIED, not
// allowed by fall-through — adding a new mutating action to the contract
// without wiring its flag fails closed. Read types carry no side effect and
// are gated only by the parent runtime flag.
//
// b1 (founder decision 2026-12-01, audit packet 08B option b1): preorder-cart
// preparation is split from order creation. EDIT_PREORDER_CART gains its own
// AI_PREORDER_CART_EDITS_ENABLED switch; the fallback table below preserves
// the migration-of-meaning rule — an UNSET dedicated flag resolves to the
// EFFECTIVE value of AI_ORDER_MUTATIONS_ENABLED, so every existing deployment
// keeps exactly today's behavior with the new variable absent.
//
// Founder decision 2026-12-03 (contextual-commerce amendment §10): cancelling
// an UNCOMMITTED order session is preorder teardown, not order mutation — it
// destroys only the pending cart (order_sessions row), never a committed
// Order. CANCEL_ORDER_SESSION therefore rides the SAME cart-edits flag as
// add/remove/setqty/bindVariant. The unset fallback keeps legacy deployments
// byte-identical; committed-order cancellation remains outside the AI action
// set entirely (merchant-only), so no order-mutation authority is broadened.
const MUTATING_ACTION_FLAGS = Object.freeze({
    CREATE_ORDER: 'AI_ORDER_MUTATIONS_ENABLED',
    EDIT_PREORDER_CART: 'AI_PREORDER_CART_EDITS_ENABLED',
    CANCEL_ORDER_SESSION: 'AI_PREORDER_CART_EDITS_ENABLED',
    BOOK_COURIER: 'AI_COURIER_BOOKING_ENABLED',
    ACCEPT_PAYMENT: 'AI_PAYMENT_ACCEPTANCE_ENABLED',
    CREATE_SUPPORT_CASE: 'AI_SUPPORT_CASE_ENABLED',
});

// Dedicated flag -> fallback flag consulted only when the dedicated variable
// is neither 'true' nor 'false'. The fallback itself resolves through
// isRuntimeFlagEnabled, keeping the production/non-production default.
const FLAG_FALLBACKS = Object.freeze({
    AI_PREORDER_CART_EDITS_ENABLED: 'AI_ORDER_MUTATIONS_ENABLED',
});

const READ_ACTION_TYPES = Object.freeze([
    'READ_PRODUCT',
    'READ_FAQ',
    'READ_DELIVERY_POLICY',
    'READ_PAYMENT_POLICY',
    'READ_ORDER_STATUS',
    'READ_CUSTOMER_CONTEXT',
]);

const isRuntimeFlagEnabled = (name) => {
    const value = process.env[name];
    if (value === 'true') return true;
    if (value === 'false') return false;
    return process.env.NODE_ENV !== 'production';
};

const isDomainAgentActionEnabled = (actionType) => {
    if (!isRuntimeFlagEnabled('DOMAIN_AGENT_RUNTIME_ENABLED')) return false;
    if (READ_ACTION_TYPES.includes(actionType)) return true;
    const flag = MUTATING_ACTION_FLAGS[actionType];
    if (!flag) return false;
    return isMutatingFlagEnabled(flag);
};

// Founder §3 (activation-readiness 2026-12-01): resolve a mutating flag with a
// strict unset-vs-malformed distinction.
//   * UNSET (variable absent)  -> approved compatibility: dedicated split flags
//     fall back to their legacy flag's EFFECTIVE value (via isRuntimeFlagEnabled,
//     so the production/non-production default is preserved); non-split flags use
//     their own effective value. This is the b1 migration-of-meaning contract.
//   * Explicit 'true'/'false'  -> honored exactly.
//   * Explicit but MALFORMED   -> FAIL CLOSED. A typo like 'yes'/'1'/'TRUE' can
//     never enable a mutating path through the legacy fallback; it denies.
// (Previously any non-'true'/'false' value fell through, which in a
//  non-production NODE_ENV defaulted a malformed value to ENABLED.)
const isMutatingFlagEnabled = (flag) => {
    const raw = process.env[flag];
    if (raw === undefined) {
        const fallback = FLAG_FALLBACKS[flag];
        return isRuntimeFlagEnabled(fallback || flag);
    }
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return false;
};

module.exports = { isRuntimeFlagEnabled, isDomainAgentActionEnabled, MUTATING_ACTION_FLAGS, FLAG_FALLBACKS, READ_ACTION_TYPES };
