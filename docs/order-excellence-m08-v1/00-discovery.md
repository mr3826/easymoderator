# M08 — Orders & Checkout Excellence · 00 Discovery

Mission: `M08_UNIFIED_ORDER_COMMERCE_EXCELLENCE` (ORD-01…ORD-24).
Branch: `feat/order-excellence-m08-20261215` · Worktree: `d:/easymod/_wt-order-excellence-m08-20261215`.
Date: 2026-12-15/16. Author: Kilo (autonomous execution, ADR-0017 standing authority).

## Baseline

| Item | Value |
|---|---|
| Mission-spec baseline main | `75e28f3814cec1d6026c68e279fb0a03310926cb` |
| Step 0 PR merged | #379 (tenant-scoped billing standing + mobile 409 + option-line copy) |
| Post-#379 main (this branch base) | `dff31f3e260aa8fe634176a7e88d298c38ff5e77` |
| Production at discovery time | `eda3ef4c`, migrations 88 (last: `20261212_001_storefront_receipt_capability`), edge 200 |
| Deploy gate variable | `PRODUCTION_DEPLOY_ENABLED` (false; arm only inside the window) |
| Qualified rollback floor | BE `sha256:5a308ae6…` / FE `sha256:9f1262d5…` (reader ad79cd9c lineage) |

## Step 0 — PR #379 execution (user-authorized 2026-12-15)

Plan expected `MERGEABLE`; reality at execution time was `CONFLICTING`/`DIRTY` — main had
advanced 16 commits (#380/#381/#383/#385 M01, #382 M12, #387–#397 M09/M12 docs) since the
PR's merge base `6b4561ce` (#378). 35 files overlapped; git auto-merged 32, real conflicts in 3:

1. `EasyMod-frontend/src/app/components/dashboard/BusinessHealth.tsx` — doc comment +
   component signature. #379 moved billing-overdue into BusinessHealth (shell
   `BillingStandingBanner` retired); M09 CI-17 added the pilot-gated `leadOpportunities`
   leads tile. Resolution: component carries BOTH props; doctrine rewritten to reflect the
   merged truth (billing overdue owned here; leads tile pilot-gated; no banner).
2. `EasyMod-frontend/src/app/components/dashboard/__tests__/BusinessHealth.test.tsx` —
   merged the D8 billing-state matrix and CI-17 leads pins into one suite (5 billing +
   2 leads pins, combined no-pilot-context absence pin).
3. `EasyMod-frontend/tests/e2e/dashboard-commerce-signals.spec.ts` — request allowlist:
   kept #379's `/api/commercial/billing-standing` and main's `/api/customer-intelligence/status`.

Merge commit on PR branch: `bcccc1d0` (main → PR). Validation before merge:

- FE vitest (affected 7 suites incl. i18n en/bn translation-coverage): **70/70 pass**.
- BE jest (ai-settings, mobile-order.controller, commercial.controller, message-worker
  reply-mode): **144/144 pass**.
- `tsc --noEmit`: 4 errors — 3 files byte-identical to `origin/main` (M09 debt), 1
  (`CourierBookingModal.test.tsx:253`) byte-identical to PR head (pre-existing; CI does not
  gate tsc here). Not introduced by this merge.
- CI on `bcccc1d0`: every required check green (Backend integration, Quality fast,
  Frontend Playwright mock-only, PR Merge Gate, Mobile backend contract, Docker build,
  Deployment config dry run, Security/secret/isolation/protected-paths, Growth OS gates).
  Red only on non-required `Mobile CI` / `Mobile — typecheck, lint, unit, audit`
  (known dep-audit blocker).
- Merged via `gh pr merge 379 --squash` (repo convention: single commit per PR on main;
  no `--admin`, no bypass). Main → `dff31f3e`.

## #379 effect on M08 scope (verified against `dff31f3e` content)

| Plan finding | Status post-#379 | Evidence (post-#379 tree) |
|---|---|---|
| D1 mobile create 409 (`fulfillment_status:'pending'`) | **CLOSED by #379** | commit `d9c3f943`: field removed from `mobile-order.controller.js` payload; legacy-'pending' guard accepts-and-ignores; forged → 400. Integration lane pinned in `order-create-idempotency.integration.test.js` (201+unfulfilled, replay, draft, forged-400, web-409 unchanged). Do not re-touch. |
| D2 mobile address dropped | **STILL PRESENT** | `mobile-order.controller.js:334` sends payload key `shipping_address`; core reads `orderData.delivery_address` (`order.service.js:788`). Mobile manual address silently lost. ORD-11. |
| D3 mobile drops `variant_id` | **STILL PRESENT** | `mobile-order.controller.js:339-343` maps items to `{product_id, quantity, price}` only. ORD-01/11. |
| S-2 typed chat binding | already fixed (plan) | unchanged |

## Phase A — defect revalidation at `dff31f3e`

All historical FIXED dispositions (M-1, F-1/F-2/F-3, D-1…D-4, OT-14, PE-19, merchant
cancel-409, CI-01 #390/#396) were NOT reopened (plan rule). Candidate defect table
re-verified line-by-line; corrections vs the planning snapshot (which read a Dec-9 tree):

| # | Verdict | Key evidence at `dff31f3e` |
|---|---|---|
| D2 | CONFIRMED | mobile-order.controller.js:334 vs order.service.js:788 |
| D3 | CONFIRMED | mobile-order.controller.js:339-343 (no variant_id); order.validator.js:41-59 items lack variant_id + `unknown(true)` |
| D4 | CONFIRMED | `confirmOrder` order.service.js:1516-1622: no transaction, no FOR UPDATE, no idempotent replay; rejects `pending` at :1527 though `pending→confirmed` is a legal transition; invoice/email/courier wrapped in swallow-only try/catch |
| D5 | CONFIRMED | `finalizeOrder` :1628-1644 writes `order_status:'finalized'`, NOT in ORDER_STATES (:28); unrouted in controller (dead-but-reachable service export) |
| D6 | CONFIRMED | stock-cache invalidation runs INSIDE the tx at :337, :442, :454 despite the “after commit” comment at :336; return path `setImmediate` at return.service.js:398 fires before commit resolution |
| D7 | STILL PRESENT (verify at fix) | delivery-tracking.service.js returned-branch (:244-253 region) records outcome/RTO facts; no `restoreOrderInventory` call on returned/partial_returned |
| D8 | CONFIRMED | return.service.js:391-399 restores `product.increment` for ALL items incl. variant-bound ones (deduction was on the variant) — wrong-table double-count risk |
| D9 | CONFIRMED | TWO disjoint systems: `order_returns` entity (order-return.entity.js — no shop_id column; created by `createReturnRequest` order.service.js:1742-1762 with unvalidated `payload.customer_id`) vs metadata workflow (return.service.js:216-452: initiateReturn unlocked RMW :217-249, getReturnRequests full-shop scan :419-428). `/orders/returns` list reads only metadata — order_returns rows invisible |
| D10 | CONFIRMED | `router.post('/bulk', orderController.bulkCreateOrders)` order.routes.js:37 — no validator; controller loops 500 concurrent non-idempotent creates (order.controller.js:617+) |
| D11 | **CLOSED by M12 #382** | storefront.service.js:533-553 `assertCommercialTermsWithinOrder` wired into core seam at :1116 (`assertCommercialTerms` param order.service.js:576/:711-712); in-tx price/fee/total drift > 0.005 → 409 CHECKOUT_TOTAL_CHANGED. Quote/commit TOCTOU closed. Keep regression pin only |
| D12 | PARTIAL (narrowed) | listOrders search order.service.js:1419-1452 matches order_number + LINKED customer name/phone (semijoin); missing: order snapshot `customer_name`/`customer_phone` columns and BD phone-normalization variants (+88/01…) for unlinked shared-phone orders |
| D13 | CONFIRMED | No `/api/order/export` route (order.routes.js). Orders.tsx:383-384 `page:1, limit:100` hardcoded; export is client-side loaded rows only (:530-563) |
| D14 | CONFIRMED | `trackOrderUsage` order.service.js:385-398 post-commit `order.save()` outside tx (lost-update) + best-effort; `checkOrderLimit` subscription.service.js:727-735 plain read (no lock) |
| D15 | CONFIRMED | `calculateOrderTotals` order.service.js:293-298 float math via parseFloat, no poisha rounding, no negative/finite guards |
| D16 | CONFIRMED | mobile confirm/cancel Redis-NX replay lies: lock-miss returns `idempotencyReplay:true` with current (possibly unchanged) order :93-100/:148-155; lock never released on failure. Status vocab :27-29 (`finalized`,`returned`,`failed`,`partial`) ≠ server states |
| D17 | CONFIRMED | webhook writes `order_status:'delivered'` delivery-tracking.service.js:235 — outside ORDER_STATES (:28); `updateOrder` allowedUpdates includes phantom `quantity` column (order.service.js:1163; order.entity.js has no quantity field) with no stock re-adjust |
| D18 | CONFIRMED | order.validator.js:72 createOrder accepts `payment_status:'paid'` at any member role; owner-only gate exists only on payment-method correction |
| D19 | PARTIAL | invoice/email failures still swallowed with no audit/catch-up (order.service.js:1566-1571, 1588-1593); handoff-ref use increment NOW atomic (`uses: sequelize.literal('uses + 1')` storefront.service.js:1120) — residual check-then-act overshoot on soft cap ≤10 is benign; drop from scope, keep semantics test |
| S-1 | CONFIRMED (design fix) | variant-save coherence `products.quantity := SUM(active variants)` product.service.js:762-776 (doctrine :512-531). With ORD-01 variant-bind enforcement on ALL order paths, product-level deduction on variant-bearing products can no longer occur → coherence rewrite becomes safe. Concurrent test required |
| S-2 | POLICY (founder register) | chat product-level lines legal when variants exist — ORD-01 authorizes enforcement: bind variant when concrete variants exist; product-level stays legal for variant-free products. Register as deliberate semantics change from Dec-3 design |
| S-3 | CONFIRMED (narrowed) | outbound-grounding.gate.js:54-55 currency-adjacent PRICE_CLAIM_PATTERN; bare amounts :326-333 enter claims ONLY under POLICY_FEE_LABEL (:331). Bare product-price claims (“Jacket 60”) still escape; predicate-form (“is only 60”) partially caught by hasProductPricePredicate :303. Extend gate + bd-eval battery re-run |
| S-4 | CONFIRMED | product.validator.js:205/:276 accepts `allow_backorder`; no such column in product.entity.js; order.service.js:258 reads undefined ⇒ fail-closed today. Add column migration + entity |
| P2-3 | CONFIRMED | chatbot create hardcodes `order_status:'confirmed'` order-session-standalone.service.js:2418 (merchant-path default ‘draft’ correct at order.service.js:777); courier fallbacks `|| 'booked'` order.service.js:2895/:2909 |
| E-1/E-2 | STALE EVIDENCE | plan cites order-flow.service.js:152/288/1482-1489; file is 564 lines; :152 is honest `safeCancellationFailure` copy. Order-truth pass already remediated. Re-derive precise residuals during ORD-03/04 work; likely CLOSED — verify with focused reproduction, don't re-fix blind |
| E-3 | CONFIRMED (hygiene only) | standalone session TTL hard 24h `expires_at: now+24h` order-session-standalone.service.js:606/:663, never extended on activity; dual models (OrderSession entity vs order_sessions) — record limitation, no speculative refactor |
| E-4 | CONFIRMED | `createOrderInternal` order.service.js:907 `else if (process.env.NODE_ENV !== 'test')` — missing authorization PASSES when NODE_ENV==='test'. Explicit `kind:'test'` resolver exists (:3001) — require it, remove env escape |
| PE-09/14 | CONFIRMED | `max_auto_order_value` stored+validated (shop.controller.js:528-543, shop-settings.validator) and ZERO enforcement hits anywhere. Enforce in Action Gate CREATE_ORDER evaluation (code only — AI posture flags stay founder-gated) |
| PE-16 | CONFIRMED | order.entity.js has no `conversation_id` (grep: none); provenance joins via order_sessions/opportunity bridge. Add nullable column + backfill |

## Authority map (unchanged from plan, spot-verified at `dff31f3e`)

Core: `modules/order/order.service.js` `_createOrderCore` :566 (advisory idempotency lock
:458-467, payload-hash replay 409 :477-490, sorted FOR UPDATE :196/:211, in-tx deduct
:318-340, commercial-terms seam :571-577/:711-712). Storefront quote/checkout
(`storefront.service.js` :561 quote, in-tx asserts :533/:1116, receipt capability
tokens :555+ per M12 SF-01). Chat: `order-session-standalone.service.js`. Cancel: tx+lock
+ `restoreOrderInventory` :400-456 (variant-aware). Courier `bookForOrder` :3051+; webhooks
`delivery-tracking.service.js`. Payments CAS + COD settle `payment.service.js:142-221`.
Buckets single source `order-worklist.buckets.js:29-52` + `GET /api/order/counts`.
Integration harness `npm run test:backend:integration:docker` (PG16+Redis7).

## Environment notes

- Main worktree `d:/easymod/easy-moderator` dirty on merged meta branch — untouched (plan rule).
- Playwright MCP unavailable this session → all browser evidence via repo Playwright through Bash.
- #379 changes ride to production in the M08 window (co-deploy; disclosed in 07 receipt).
