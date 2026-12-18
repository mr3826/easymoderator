# M08 — Orders & Checkout Excellence · 01 Findings & ORD Disposition Register

All evidence re-validated at branch base `dff31f3e` (post-#379). Severity: S1 = wrong
stock/money/authority possible in production today; S2 = correctness/honesty gap on
edge paths; S3 = hygiene/limitation. Disposition: FIX (this mission), PIN (closed —
regression pin only), REGISTER (founder-policy decision recorded, code posture unchanged),
LIMIT (documented limitation, no speculative refactor).

## Findings

### F-01 · D1 mobile create 409 — PIN (closed by #379, co-deployed in this window)
Source: PR #379 `d9c3f943`. Reproduction (old): mobile manual create always 409. Now
pinned in `order-create-idempotency.integration.test.js` (201+unfulfilled, replay, draft,
forged-400, web-409 unchanged). ORD-11. Severity: was S1.

### F-02 · D2 mobile manual address dropped — FIX
Evidence: `mobile-order.controller.js:334` builds payload key `shipping_address`;
`order.service.js:788` reads `orderData.delivery_address`. Every mobile manual order
loses its address silently (S1). Channels: mobile. Impact: undeliverable orders, courier
booking blocked, merchant re-entry. Fix: map `delivery_address` (accept both inbound
client keys; single outbound contract). Test: mobile controller unit + integration
assert persisted `delivery_address` equals what the app sent. ORD-11.

### F-03 · D3 variant contract broken on manual paths — FIX
Evidence: `mobile-order.controller.js:339-343` items map drops `variant_id`;
`order.validator.js:41-59` web items have no `variant_id` and `unknown(true)`. Product
with variants can be sold at product level via web/mobile create → SUM-coherence rewrite
later resurrects those units (F-14). S1. Fix: accept+validate `variant_id` in both
validators (service parity: variant belongs to product+shop); require it when concrete
active variants exist (mission-authorized ORD-01). Tests: validator unit + integration
last-unit variant oversell + product-level reject when variants exist. ORD-01/11.

### F-04 · D4 confirmOrder not atomic, rejects pending — FIX
Evidence: `order.service.js:1516-1529`: `findOne` without tx/lock, status must be
`draft` (:1527) though transitions/buckets allow `pending→confirmed`; concurrent
confirm+cancel can interleave; double-confirm window (read stale draft → both update).
S1 (duplicated downstream effects possible, state machine violated). Fix: tx +
`lock UPDATE` re-read, idempotent replay (already confirmed → success), accept
draft+pending, post-commit side effects guarded (F-05). Tests: concurrent
confirm×confirm exactly-one invoice, confirm×cancel consistent terminal state
(new integration). ORD-03/04.

### F-05 · D19-confirm swallowed confirmation effects — FIX
Evidence: `order.service.js:1566-1571` (invoice), `:1588-1593` (email) `console.error`
only; no audit row, no catch-up; courier `throwOnError:false` intentional (keep MANUAL
authority). S2. Fix: failure audit entries (durable) + invoice-in-tx with order state,
email post-commit; no silent loss. Test: fault-inject email/invoice failure → audit
record exists, order stays confirmed. ORD-04.

### F-06 · D5 finalizeOrder invalid state — FIX (remove)
Evidence: `order.service.js:1628-1644` writes `'finalized'` ∉ ORDER_STATES(:28); no
route; tests already document it as vestigial. S2 (vocab corruption source for mobile
status set F-16). Fix: delete function + export; mobile status vocab aligned (F-16).
Test: absence pin + ORDER_STATES-only guard for lifecycle writes. ORD-03.

### F-07 · D6 stock-cache invalidation pre-commit — FIX
Evidence: `order.service.js:337` (inside deduct loop, tx), `:442`, `:454` (inside
restore, tx); `return.service.js:398` `setImmediate` fires before commit resolves.
Race: concurrent reader repopulates cache with pre-commit stock between invalidation
and COMMIT → stale available counts sold (S1 oversell path). Fix: collect invalidation
keys in-tx, fire post-commit (afterCommit hook); same for return path. Test: integration
with spied cache invalidation ordering (invalidate strictly after commit). ORD-08.

### F-08 · D7 RTO/returned webhook never restores stock — FIX
Evidence: `delivery-tracking.service.js:232-253` delivered/returned branches update
order + RTO facts; no `restoreOrderInventory` on `returned`/`partial_returned`. S1
(returned goods invisible in stock). Fix: in-tx restore of RECORDED deductions only,
idempotent (restore-once flag in metadata.provenance); partial_returned restores per
returned qty if line info exists, else full-order policy = merchant-visible decision
(restore only what is provably returned; record limitation). Tests: returned webhook
restores exactly deducted stock once; repeat webhook no double-restore. ORD-02/21.

### F-09 · D8 return approval restores wrong table for variant items — FIX
Evidence: `return.service.js:391-399` `Product.increment` for ALL items incl.
variant-bound (deduction was on `ProductVariant.quantity`, order.service.js:330-335).
Approval double-counts product-level stock for variant SKUs (S1). Fix: route restore
through provenance-aware `restoreOrderInventory` (F-10) — variant→variant, product→
product, exactly once, on RECEIVED not APPROVED (F-11). Test: variant return restores
variant row, not product. ORD-14/02.

### F-10 · ORD-02/07 deduction/restore provenance — FIX
No record of what creation actually deducted (product vs variant, qty, track flag);
every restore path re-derives from order_items and can disagree with what happened
(backorder/track-quantity changes, S-1). Fix: `metadata.inventory_deductions` snapshot
at creation (minimal facts: product_id/variant_id/qty/tracked), consumed by
`restoreOrderInventory`, cancel, return, RTO — restore only recorded deductions,
idempotent via `metadata.inventory_restored` marker. Test: last-unit + restore-once
pins. ORD-02/07.

### F-11 · D9 two disjoint return systems — FIX
Evidence: `order_returns` entity (order-return.entity.js:6-35: order_id, customer_id,
reason, items, description, status enum; NO shop_id) written by
`order.service.js:1742-1762` (`createReturnRequest` — unvalidated `payload.customer_id`,
cross-tenant reference possible) and invisible to `/orders/returns`
(`return.service.js:416-452` reads only order.metadata; initiateReturn RMW unlocked
:216-249; full-shop scan). S2 (inconsistent merchant view, orphan rows, integrity).
Fix: ONE authoritative lifecycle on `OrderReturn`: migration adds shop_id (+index),
received-state (`pending_approval|approved|rejected|received` — approval ≠ physical
receipt; restock only on received via F-10), validate customer belongs to shop;
metadata workflow migrates onto the row (billing reversal ADR-0011 logic preserved),
tx+lock on initiate, scoped query replaces scan; owner/admin approve gate. Test:
returns suite: initiate→approve→receive restores once; approval alone does not restock;
cross-tenant customer_id rejected. ORD-14.

### F-12 · D10 bulk create unvalidated/non-idempotent stampede — FIX
Evidence: `order.routes.js:37` no validator; controller `bulkCreateOrders`
(:617+) loops up to 500 unbounded concurrent `createOrder` calls, no per-row identity →
retry double-creates. S1 (bulk stock/usage integrity). Fix: canonical row validation
(reuse createOrder shape), bounded concurrency (5), per-row payload-bound
`Idempotency-Key = bulk:<batchId>:<rowIndex>` (stable retry identity), honest per-row
207 outcome list. Tests: bulk row invalid rejected without partial create, replay same
batch → no duplicates. ORD-12/06.

### F-13 · D12 search misses unlinked/snapshot orders — FIX (narrowed)
Evidence: `order.service.js:1419-1452` order_number + linked-customer semijoin only.
Manual/inbox orders store snapshot `customer_name`/`customer_phone` with no Customer
link → unsearchable; BD phone variants (+8801…, 01…, spaces) miss. S2 (operations
trust). Fix: OR snapshot columns + normalized phone variants (extract
`normalizeBdMobile`/`phoneVariants` from `customer-intelligence/order-outcome.js:60-81`
into shared util, reuse in CI); no forced linking. Test: order-search-list.integration
— unlinked shared-phone order found by typed variants. ORD-09.

### F-14 · S-1 variant-save SUM-coherence resurrection — FIX (design)
Evidence: `product.service.js:762-776` rewrites `products.quantity := SUM(active
variants)` on every stock-relevant variant save (doctrine :512-531). Today chat/manual
product-level deductions on variant-bearing products are erased by the next merchant
variant save → sold units resurrect (S1 double-sell). Fix: close the input side —
F-03 makes variant-bearing products ALWAYS deduct on the variant (all creation paths),
so product-level stock on variant-bearing products is pure SUM by invariant; add guard:
creation of product-level line for a variant-bearing product rejected (409
VARIANT_REQUIRED); coherence rewrite test: concurrent chat sale + variant-save never
over-sells. ORD-01/07.

### F-15 · S-2 chat product-level legal with variants — REGISTER + FIX enforcement
Founder-policy residual from Dec-3 amendment. ORD-01 authorizes enforcement: session
mutations create variant-bound lines only when concrete active variants exist
(order-session-standalone gate-clamped path); variant-free products stay product-level.
Register records the deliberate semantics change; no AI-posture flip. Tests: session
commit path binds variant when offered; product-level rejected when variants exist.
ORD-01.

### F-16 · D16 mobile idempotency replay lie + status vocab — FIX
Evidence: `mobile-order.controller.js:93-100/148-155` NX lock-miss → success
`idempotencyReplay:true` though first attempt may have failed (lock never released);
:27-29 vocab `finalized/returned/failed/partial` ≠ server
`ORDER_STATES/PAYMENT_STATES/FULFILLMENT_*`. S2 (client believes a mutation happened).
Fix: drop the pre-emptive NX gate for confirm/cancel — server authority is
idempotent-by-state after F-04/F-24 (cancel already tx-guarded); legacy replay handled
by service (already-confirmed success). Align status sets to server vocab. Tests:
controller unit pins (lock-miss without committed change → NOT replay-success),
vocab parity assertion against server constants. ORD-06/11.

### F-17 · D17 state-vocab drift + phantom quantity update — FIX
Evidence: webhook `order_status:'delivered'` `delivery-tracking.service.js:235` while
`'delivered'` ∉ ORDER_STATES `order.service.js:28` (ORDER_STATES comment says
"stay recognized for server-authoritative lifecycle writes" — but the list does not
include delivered → enforceStateConsistency :372-374 would silently rewrite 'delivered'
to 'draft' if it ever runs post-delivery!). `updateOrder` allowedUpdates includes
`quantity` (order.service.js:1163) — no such column on order.entity.js; edits claiming
qty change don't re-touch stock. Fix: single shared lifecycle-vocabulary module (add
server-lifecycle states to one authority), drop phantom field from allowedUpdates;
quantity edits go through ORD-17 amendment with stock reconciliation. Tests:
update-with-quantity ignored/400; delivered survives consistency enforcement.
ORD-03/17.

### F-18 · D18 any-member `paid` at create — FIX
Evidence: `order.validator.js:72` `payment_status` defaults unpaid but accepts 'paid'
for any caller with create right; owner-only gate exists only on later payment-method
correction. S1 (member can forge "paid" on a fresh order, skewing billing/CI). Fix:
initial non-COD `paid` requires owner/admin role + `payment_evidence` reference
(evidence text/ref id required, audited); storefront/chat paths keep server-set paid
only through payment callbacks (unchanged). Tests: member create paid → 403
PAYMENT_AUTHORITY; owner+evidence → allowed and audited. ORD-13.

### F-19 · D15 float money math — FIX
Evidence: `calculateOrderTotals` order.service.js:293-298 parseFloat, `subtotal +=`
:274 float accumulation; no poisha rounding, no negative/NaN guards; discount can
exceed subtotal → negative total. Fix: poisha-integer core (round at entry, integer
math, round Money half-up at persist) shared helper also used by storefront
`roundMoney`; reject non-finite/negative qty/price, discount>subtotal → 400. Tests:
unit: 0.1+0.2-class drift, poisha boundaries; integration: negative total rejected.
ORD-05.

### F-20 · D14 usage tracking races — FIX
Evidence: `trackOrderUsage` order.service.js:385-398 post-commit `order.save()`
(no tx — lost update vs F-25 amendment; usage_transaction_id can clobber);
`checkOrderLimit` subscription.service.js:727-735 check-then-act unlocked (concurrent
orders under-limit both pass). Fix: mirror storefront in-tx reservation
(order.service.js:805-818 pattern) for manual/internal paths; remove post-commit save.
Tests: concurrent creates don't exceed limit more than the bounded race (reserve in-tx
after check inside one tx). ORD-15.

### F-21 · E-4 NODE_ENV test authorization escape — FIX
Evidence: `createOrderInternal` order.service.js:897-909 — absent authorizationContext
passes when `process.env.NODE_ENV==='test'`. If that env ever leaks to a deployable
surface, AI-path order creation is auth-free. Explicit `kind:'test'` authority already
exists (:3001 resolver). Fix: require authorizationContext always; tests pass
`{authorization: test-signed}` or authority kind test. Grep-remove test-env branches
in order module authorization. Test: unit pin — createOrderInternal without auth in
test env → 403. ORD-13/security.

### F-22 · PE-09/14 max_auto_order_value never enforced — FIX (code only)
Evidence: stored/validated (`shop.controller.js:528-543`, shop-defaults.js:24;
plan feature) — zero enforcement hits in Action Gate/order paths. AI order-creation
activation stays founder-gated (register decision). Fix: Action Gate CREATE_ORDER
evaluation rejects above-cap values when the cap is set (409
AUTO_ORDER_VALUE_LIMITED); unit + gate battery. ORD-13.

### F-23 · PE-16 orders.conversation_id FK missing — FIX
Evidence: order.entity.js has no conversation_id (provenance via order_sessions +
opportunity bridge joins only). Fix: nullable column migration + write at chat create
(session already carries conversation id) + backfill from order_sessions (best-effort,
audited count); surfaced in ORD-19 detail/activity endpoints. Test: chat-created order
reads back conversation_id; unlinked orders null. ORD-19/22.

### F-24 · P2-3 hardcoded fallbacks — FIX (narrowed)
Evidence: courier `delivery_status || 'booked'` order.service.js:2895/:2909 fabricates
a status the provider never reported; receipt fallback line cited in plan (:1814) was
on the stale tree — M12 receipt capability + order-truth pass rewrote that surface
(re-derive at fix time, expected closed). Chatbot create hardcodes `confirmed`
(order-session-standalone.service.js:2418) — DOCUMENTED semantics (customer-confirmed
chat order is confirmed by design) → REGISTER, not defect. Fix: authoritative courier
status only ('unknown' when provider silent), never invent 'booked'. Tests: courier
response without status → delivery_status null/unknown, honest UI string. ORD-03/04.

### F-25 · ORD-17 amendments absent — FIX (new capability, service)
Manual item/qty/variant/address/discount/payment-method changes today via
`updateOrder` freeform with phantom fields (F-17) and no stock reconciliation. Fix:
`amendOrder(orderId, actor, changes)`: pre-dispatch only — reject when courier claim
PENDING/INDETERMINATE/COMMITTED or verified payment exists; tx + lock; item deltas
reconcile stock through F-10 provenance (restore-then-deduct exact deltas), totals
recomputed by F-19 poisha core, audit evidence row (`metadata.audit_log` + AuditLog);
remove quantity from plain allowedUpdates. Tests: amendment reconciles variant stock;
post-claim amendment 409. ORD-17.

### F-26 · ORD-16 backend filtered export — FIX (new capability)
No export endpoint (routes.js); FE CSV = current loaded page (Orders.tsx:530-563,
D13/F-27). Fix: `GET /api/order/export` — same filter/bucket/search authority as list
(buckets module), bounded ≤5000 rows, CSV with formula-injection escaping (`=`,`+`,
`-`,`@`, tab/CR prefixes), tenant scope, role-gated (owner/admin; PII columns gated by
role), explicit scope echo in header row. Tests: escaping pin, cap pin, filter parity
pin. ORD-16.

### F-27 · ORD-18/19 workspace truths — FIX (PR-2)
Orders.tsx: hardcoded `page:1, limit:100` + no server total (:383-384) → lists silently
truncate past 100 (S2); no server pagination UI; chip counts not bn-localized (:758
region); no returns/amendment UI; dead legacy product-selector modal; no variant
snapshot in items panel. Server: listOrders lacks count. Fix (with F-26/F-25
endpoints): server pagination + honest total; eligibility-aware bulk confirm/dispatch
endpoint reusing orderRules + per-row outcomes; channel provenance column (only where
data exists); Bangla numerals via Intl bn-BD; detail: variant snapshots, independent
state columns, blockers, courier evidence, activity history (new endpoint from
audit_logs/metadata.audit_log). ORD-18/19.

### F-28 · S-3 bare-price claims escape grounding gate — FIX
Evidence: `outbound-grounding.gate.js:54-55` currency-adjacent only; bare amounts
enter claims only under POLICY_FEE_LABEL (:326-333, :331) → “Jacket 60” ships
ungrounded (S2, ORD-10 adjacent). Fix: extend bare-amount detection to product-price
predicates (reuse hasProductPricePredicate/claimIdentityTerms context) with
false-positive guard battery (bd-eval must not regress). Test: gate unit matrix +
battery re-run artifact. ORD-10.

### F-29 · S-4 allow_backorder dead — FIX
Evidence: validator accepts (`product.validator.js:205/276`), no column
(product.entity.js), core reads undefined ⇒ fail-closed (order.service.js:258). Fix:
migration adds `products.allow_backorder BOOLEAN DEFAULT false` + entity + read path
unchanged. Test: backorder flag honored in create gate. ORD-01.

### F-30 · E-3 session TTL/hygiene — FIX (bounded) + LIMIT (models)
TTL: `expires_at` fixed 24h at create (:606/:663), never extended on activity →
mid-conversation expiry loses checkout state (S2). Fix: extend expires_at on each
customer/merchant mutation activity (bounded). Dual OrderSession models: record as
LIMITATION, no refactor. Test: activity extends window. ORD-03 hygiene.

### F-31 · E-1/E-2 copy — REVERIFY (likely closed)
Plan evidence stale (file 564 lines vs cited :1482). Order-truth pass fixed the
false-incident/duplicate-confirm copy; residual scan during ORD-03/04 work. If a
misleading string reproduces, fix copy + pin; else close as FIXED-by-past-pass.

### F-32 · D11 storefront quote/commit TOCTOU — PIN (closed by M12 #382)
Evidence: `storefront.service.js:533-553` in-tx commercial-terms assertion wired at
:1116 via core seam (`order.service.js:576/711-712`); drift >0.005 → 409
CHECKOUT_TOTAL_CHANGED. Keep existing storefront-commerce.integration pins; add
concurrent price-change-at-commit test (drift now, commit fails, no order). ORD-10.

### F-33 · D19 handoff-ref overshoot — LIMIT
Post-M12 `uses + 1` is atomic (storefront.service.js:1120); check-then-act overshoot
≤1 on a soft 10-cap is benign. Document; no change. ORD-04.

## ORD-01…24 disposition skeleton (updated during PR-1/PR-2; final in 07 receipt)

| ORD | Surface | Disposition | Findings | Acceptance |
|---|---|---|---|---|
| ORD-01 | Variant integrity across every creation path | FIX | F-03,F-14,F-15,F-29 | validator+integration last-unit/variant-required pins |
| ORD-02 | Restoration correctness (cancel/return/RTO) | FIX | F-08,F-09,F-10 | restore-exactly-once pins |
| ORD-03 | State machine truth | FIX | F-04,F-06,F-17,F-24,F-30,F-31 | concurrency + vocab pins |
| ORD-04 | Confirmation effects durable | FIX | F-05,F-24,F-33 | fault-injection audit pins |
| ORD-05 | Money integrity | FIX | F-19 | poisha unit+integration |
| ORD-06 | Idempotency honestly | FIX | F-12,F-16 | replay/no-lie pins |
| ORD-07 | Deduction provenance | FIX | F-10,F-14 | provenance snapshot pins |
| ORD-08 | Cache coherence | FIX | F-07 | post-commit ordering pin |
| ORD-09 | Search truth | FIX | F-13 | unlinked shared-phone pin |
| ORD-10 | Price confirmation / grounding | FIX+PIN | F-28,F-32 | gate battery + commit-drift pin |
| ORD-11 | Mobile order excellence | FIX | F-01(PIN),F-02,F-03,F-16 | mobile contract+integration |
| ORD-12 | Bulk integrity | FIX | F-12 | 207/bounded/retry pins |
| ORD-13 | Payment & authority | FIX | F-18,F-21,F-22 | 403/authority/gate pins |
| ORD-14 | Returns lifecycle | FIX | F-09,F-11 | returns suite |
| ORD-15 | Usage limits | FIX | F-20 | in-tx reservation pins |
| ORD-16 | Export truth | FIX | F-26,F-27 | endpoint+escaping pins |
| ORD-17 | Amendments | FIX | F-25,F-17 | reconciliation+pre-dispatch pins |
| ORD-18 | Orders workspace truth | FIX (PR-2) | F-27 | server pagination/counts/e2e |
| ORD-19 | Detail & provenance | FIX | F-23,F-27 | conversation_id+activity |
| ORD-20 | Customer-intelligence truth | VERIFY | F-24,F-06 | CI outcome classification unchanged pins |
| ORD-21 | Delivery-exception visibility | FIX | F-08,F-24 | bucket+RTO pins |
| ORD-22 | Order confidence | FIX | F-23,F-10 | provenance-backed confidence |
| ORD-23 | Acceptance battery + UI evidence | FIX (both PRs) | all | integration docker + visual artifacts |
| ORD-24 | Deploy + runtime verification | FIX (Phase D/E) | — | exact-SHA two-stage + authenticated UAT |
