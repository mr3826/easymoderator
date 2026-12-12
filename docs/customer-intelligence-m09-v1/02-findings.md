# M09 — Findings & Dispositions

Full evidence table for the ledger reconciliation + the one genuine gap. Source anchors
verified 2026-12-13 on main `03e902a5`.

## MI-01 · Ledger drift (documentation defect, not product defect) — CLOSED
3 of 4 `docs/merchant-ops-workspaces/findings.md` rows marked OPEN for the Customer
Intelligence surface (A4-G2-10 / A4-G2-12 / A4-G2-16) were fixed in code on 2026-11-02
(PR #233 → `af48a7eed3fd0eb7fda7ee129b85994b908a3a74`, deployed in the `91c0558e` release
run 41537253598) but never reconciled in the ledger.
- Fix evidence: `order-outcome.js:25` `RETURN_STATUSES={'returned','partial_returned'}`
  ≡ `delivery-tracking.service.js:33` `isReturnedStatus`; `order-outcome.js:43-52`
  dispatched-cancel → CANCELLED; `order-outcome.js:48` + `delivery-tracking.service.js:232-243`
  partial delivery never finalizes/delivered_at; `rto-shield.service.js` `getNetworkStats`
  trustedContext gate.
- Test evidence: `order-outcome.test.js` (dispatched-cancel, partial-delivery cases);
  `rto-shield.network.test.js` ("does not aggregate an arbitrary phone without a verified
  server context").
- Closure: dated reconciliation section appended to the ledger (never rewriting the
  2026-11-02 rows).

## MI-02 · Summary funnel stops at ORDER_CREATED + zero direct coverage — FIXED (this mission)
`opportunity.service.js summary()` counted CONVERTED but never followed
`converted_order_id` to the delivery outcome, and no unit file exercised it at all.
Per-customer chain already existed (`customer-360.service.js buildTimeline`); the aggregate
was the missing half.

Fix (additive, this branch):
- `converted_order_id` added to the scan attributes; CONVERTED ids collected; **one**
  shop-scoped `Order.findAll`; outcomes tallied through the **shared** `classifyOrderOutcome`;
  additive `converted_outcomes: {delivered, returned, cancelled, in_progress, orders_scanned, complete}`.
- Honesty contract: `complete:false` iff scan cap (20000) hit, a CONVERTED row lacks its
  order ref, or a referenced order no longer exists. Existing fields byte-identical.
- No new routes/flags/writes/migrations; no classifier change (blast radius: Customer 360,
  Order Confidence, RTO, billing — untouched).

Tests added: `opportunity-summary.test.js` (9 cases: cap honesty, shared-classifier
agreement, dispatched-cancel pin, partial pin, refs, dedupe, shape stability, empty shop)
+ real-PG integration block (lead→delivery chain, dispatched-cancel on real rows,
cross-shop isolation, flag-off 409 + `/status` answers + 401 wall).

## MI-03 · A4-G2-43 residual — DEFER (owner: ADR-0011 commercial)
Partial-return full-value billing line is delivered-order commercial semantics
(ADR-0011), not a classification divergence — classification is now shared and consistent
(MI-01). Recorded with owner note; no code here.

## MI-04 · A4-G2-41 shop-deletion cascade — DEFER (posture unchanged)
Account-erasure policy remains a separate decision track; M09 touched nothing adjacent.

## MI-05 · Funnel UI — DEFERRED capability (explicit)
Visualizing lead→order→delivery aggregate is net-new frontend surface with its own design
questions; out of M09 scope (read-model delta only). Register note in
`06-register-update.md`.
