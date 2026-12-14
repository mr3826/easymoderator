# M09 Continuation — Findings and Design Records (2026-12-13)

All claims were validated against `origin/main` `8b121fef` at implementation
time; line numbers refer to that tree unless noted.

## CI-01 — customer association ambiguity (issue ADR-0005 reconciliation)

**Reproduced.** Two independent silent misattribution paths existed:

1. **Hook** `opportunity.service.js` `convertForOrder` (:341-371 pre-PR): an
   unlinked order's phone went through `findCustomersByPhone` and converted
   **every** matching customer's live row — one order could convert several
   leads for one phone.
2. **Sweep** `convertLiveOpportunities` (:289-316): `loadOrdersForCustomers`
   fans unlinked orders to ALL normalized-phone owners (`customer-orders.js:90-94`,
   which only counted `customer.phone_match_ambiguous` and continued).

**Fix (PR1):** the hook returns without converting when >1 customer matches,
counting `opportunity.conversion_ambiguous` and logging ids only. The sweep
does ONE shop-wide owner-count read over the union of candidate normalized
phones and skips ambiguous `PHONE_MATCH` candidates (newest unambiguous
candidate still converts; `CUSTOMER`-linked conversion is untouched).
`findCustomersByPhone`, `loadOrdersForCustomers` display fan-out (ADR-0005
read-time PHONE_MATCH) and `markConverted` CAS are **unchanged** — merchants
still see the association, it simply cannot fabricate a conversion. No
identity merge, no cross-tenant path, no receipt/replay contract touched
(`order-customer-integrity.test.js` pins stay green).

## CI-03 — mid-flight opt-out

`evaluateCustomer` previously SKIPPED creating new opportunities for opted-out
customers (:196, :209-210) but never resolved already-live rows: a merchant
kept seeing a follow-up the policy engine would refuse (ADR-0008). PR1
CAS-dismisses the live row `LIVE→DISMISSED` with system reasons `OPTED_OUT` /
`CUSTOMER_DECLINED`, `resolved_by=null`, reusing the merchant-dismiss enum
semantics but NOT the merchant endpoint. A bounded sweep-wide pass
(`suppressOptedOutLive`, capped by `MAX_LIVE_FOR_CONVERSION=500`, reusing the
window's already-loaded customers and excluding them from the second pass)
catches rows outside the rotated conversation window. No-resurrect holds: a
suppressed row is TERMINAL, the existing anti-resurrection count
(:239-248 pre-PR) blocks same-run recreation.

**Documented divergences (classifiers + consent untouched):**

- Consent STOP set (`consent.service.js:37-49`): 11 phrases incl. `ar na`,
  `বন্ধ করো`, `থামুন`, `স্টপ` (exact-phrase match).
- Detector suppression set (`stage2-rules.js:114-118`): `STOP_OPT_OUT_PHRASES`
  = 6 English + `বন্ধ করুন`, `আর মেসেজ চাই না`, `মেসেজ বন্ধ`.
  A phrase like `আর না` records a consent opt-out but is NOT a detector
  suppression signal. Consequence: the consent path (CI-03 contactability
  branch) is the authority for OPTED_OUT suppression; the detector only adds
  `CUSTOMER_DECLINED` for in-window declines the classifier sees. The sets
  intentionally stay separate (policy vs. intent UX); no unification without
  a founder/product decision.
- **Conversion remains fact-recording**: an order placed after a decline still
  converts the (possibly re-created, post-re-inbound) live row — the customer
  acted. Suppression governs recommendations, not orders.

## CI-04 — detection measurement

No thresholds, rules or `DETECTOR_VERSION` were touched (evidence-first).
`detector_shop_complete`/`detector_run_complete` now carry `durationMs`,
`conversations_total/scanned`, `slice_offset`, `rotation_slices`,
`messages_truncated`, `conversion_ambiguous_skipped`, `suppressed`. Strong-
intent latency = `median_minutes_to_action` /
`median_minutes_to_order` (`/opportunities/summary`) — unchanged semantics.
False-positive rate needs merchant feedback data: **deferred to founder UAT**
(05), measured from `dismissed_by_reason` + suppression mix at PILOT_GO time.

## CI-05 — capped scan fairness

The 200-conversation window was newest-first with no rotation: on a >200-
conversation shop the tail could starve indefinitely. PR1 adds deterministic
wall-clock slot rotation (no Redis state, no migration): `slices = ceil(total/200)`,
`slot = floor(now/600000) % slices`, offset `slot*200`; total ≤ 200 → offset 0
**byte-identical** to the previous query (invariance pinned). Coverage and
slice position are logged per run (CI-04 fields) so pilot-scale starvation is
visible.

## CI-06 — server-side segments

New pure module `customer-segments.js` (`customer-segments/1.0.0`): six
deterministic predicates over already-computed 360 facts — `repeat_buyer`,
`new_buyer` (null-honest: undated deliveries never counted), `interested`
(exact required-join reusing the `view=opportunities` SQL path — `segment`
and `view=opportunities` are mutually exclusive, 400), `inactive` (same
inputs as `deriveCustomerState`), `follow_up_due` (live row AND contact
window open), `returned_history` (independent of the others). `segment` param
on `GET /customers`; non-join segments use a capped candidate scan (2000) →
shared enrichment → in-memory filter → pagination, with `segment_coverage`
(scanned/total/cap/complete + order_coverage_complete) and lower-bound
honesty. ADR-0005 holds: membership is derived at read time, never stored,
no AI score. Badge↔segment consistency is guaranteed by reusing the single
PHONE_MATCH-inclusive order loader.

## CI-13 — product/variant demand

New `product-demand.service.js` + gated `GET /product-demand?days` (1-180).
Three separate denominators with per-column definitions: opportunity
`product_refs` → inquiry counts; recorded funnel events (views/add-to-cart,
variant only from recorded `metadata.variant_id`); orders⋈order_items →
ordered/delivered units (delivered via the SHARED classifier; variant only
from recorded `order_items.variant_id`). Message signals carry no product id
→ `variant_questions` is a shop-level count with `linked_to_products:false` —
never attributed to a product. Caps 5000/10000/5000 with honest coverage;
deleted products keep recorded name + `product_missing:true`; top 50
deterministic order. No fabricated linkage, no revenue claim.

## CI-10 / CI-14 — provenance and value facts

`summarizeOrders` gains additive `first_delivered_at` +
`last_delivered_at_approximate`; detail orders/timeline events carry
`phone_match_ambiguous` (one bounded shop-wide phone-owner read; the shipped
`order-outcome.js` classification semantics are UNTOUCHED — only the
association label is surfaced); timeline `approximate_time` extended to the
ORDER_DELIVERED updated_at fallback. Delivered VALUE/dates are order facts —
never payment collected.

## CI-11 — storefront continuity

`getMerchantStats` (:1253, :1261) compared raw `order_status==='delivered'`.
PR1 reads the classifier's recorded inputs (`ORDER_FACT_ATTRIBUTES` subset:
delivery_status, delivered_at, consignment/tracking/dispatched) and applies
`classifyOrderOutcome`, adding `classification:'order-outcome/1'` provenance;
response field names unchanged (billing already used the classifier;
ADR-0011 untouched). Divergence tests: courier-delivered-but-`processing`,
`partial_delivered`, `partial_returned` — numbers CAN shift for edge orders;
disclosed here as the intended single-authority effect.

## CI-12 — voluntary contact requests (DESIGN + FOUNDER-OWNED DECISION)

**Deferred by founder decision 2026-12-13.** Design on record:

- Today checkout collects name/phone/address only when the buyer submits an
  order; abandoned checkouts produce `order_sessions` rows but NO consent.
  "Don't silently capture partially entered checkout details" = the current
  guarantee (quote path never persists as customer identity without a submit).
- A voluntary contact request would need: explicit purpose-specific checkbox
  (distinct from order consent), minimal fields (phone + purpose tag), a
  durable `contact_request` event on the consent ledger, abuse limits (rate +
  per-phone dedupe), and withdrawal via the same STOP path. Consent
  vocabulary divergence (CI-03 section) means the **policy engine remains the
  only send authority** regardless.
- Commercial/privacy policy (BD data-collection norms, Meta off-platform
  messaging) makes this consequential → founder decision; implementing
  without that decision was refused. `05-uat-script.md` carries the decision
  prompt.

## CI-15/16 — boundaries

- New security pins (`pilot-intelligence-boundary.security.test.js`): no
  `ai/` or `jobs/` source imports CustomerNote or the notes service; notes
  stay merchant-REST-only; coverage floor raised.
- `customer.routes.js` authenticate-only gap DOCUMENTED in-code (legacy
  Deprecation contract + external-v2 API-key flow forbid a global
  `verifyShopAccess`; tenant enforced per-service).
- Dead `CustomerPreference.total_orders/total_spent` → `@deprecated` JSDoc,
  NOT revived (single money authority stays the order model + classifier).
- **Export absence recorded as a bounded follow-up gap** (no data-export
  endpoint exists; policy decision founder-owned). Storefront public-path
  openapi gaps remain a bounded follow-up (only `/storefront/manage/stats`
  documented in PR1).

## CI-20 — ops scripts

- `scripts/pilot-review-shop-activation.js` (container-exec): preflight |
  enable | disable | verify through the **audited admin pilot-features route**
  (ADR-0009) — signin (Origin header), GET /api/csrf, PATCH+read-back,
  signout on every exit; prints statuses/counts only; refuses non-review
  shops without `--allow-any-shop`; asserts `action_queue` stays false.
- `src/scripts/pilot-review-shop-verification.js`: runs automatically after
  `seed-meta-review-merchant.js` succeeds (`PILOT_REVIEW_VERIFY=false` skips)
  — native-signin as the review merchant, full feature-ON battery when the
  flag is true (segments, RESOLVED+sort echo, contract additions, summary,
  product-demand, tenant 404s, 401 walls) or the documented 409 wall battery
  when false; counts-only; any FAIL exits non-zero so the workflow fails
  honestly. Seed idempotency untouched; existing seed tests call only the
  exported runner.


---

## PR2 (frontend) — UI design records, 2026-12-14

* **One authority everywhere.** The full `segment_definitions` map
  (`customer-segments/1.0.0`) now travels on EVERY `GET /customers` response
  (PR1 follow-up commit `2d3544f`), so chip tooltips render server text — the
  UI never redefines a segment. `segment_definition` + `segment_coverage`
  echo on segment queries; `sort_definition` echoes on opportunity lists;
  demand `definitions` sit next to every column (header tooltips + inline
  notes). Coverage truncation renders `N+` plus an explicit sentence — never
  a bare count.

* **Tabs.** A third tab `Insights` joined `All customers | Sales
  opportunities` (existing labels unchanged — the "Leads workspace" is the
  opportunities tab's purpose, not a rename); `?tab=` gained `insights` and the
  list gained a deep-linkable `?segment=`. Both are replace-state URL-synced so
  back/forward and shared links behave. The tablist keeps `aria-selected` +
  honest count badges; the opportunities badge only refreshes from the
  unfiltered LIVE query.

* **InsightsTab.tsx + OpportunitySummaryPanel + ProductDemandTable**
  (CI-02/13/14): one shared 7/30/90/180 window selector drives both panels.
  Conversion rate renders **Unavailable** when the server says null (never 0);
  funnel outcomes carry the deduped-scope note ("over N unique orders") and,
  when `complete:false`, an amber truncation warning plus `+` bounds. Demand
  keeps the three denominators as separate column groups — no summing anywhere
  — with the deleted-product chip, the explicit
  `variant_questions.linked_to_products:false` statement, the coverage
  sentence, and a standing no-revenue note.

* **Cards + detail.** Opportunity cards show the derived `expires_at`
  (relative text, absolute in the tooltip) and the contactability chip using
  the server reason vocabulary verbatim; terminal history rows get the
  resolved-reason line and NO action affordances. Customer detail adds the
  amber **shared number** chip (order rows + timeline events) and the
  approximate-time suffix on the last-delivery stat — association vs
  observation stays visible exactly where CI-10 put it in the payload.

* **Dashboard (CI-17).** `useDashboardData` gained ONE gated source: pilot
  status first; `getCustomerOverview` fires only when the flag is ON (and
  never while the pulse is disabled — J9 stays zero-gated-reads, instrumented
  additionally on `/overview` in `mwv1-journeys.spec.ts`). `BusinessHealth`
  renders the fifth leads tile ONLY when a pilot-ON context is present;
  flag-off or status-fail means no tile and no opportunities text anywhere
  (the D8/J9 pin split in `BusinessHealth.test.tsx`: absence without
  context; tile + Unavailable-without-zero with it). The nav badge
  deliberately stays omitted — leads already have a dashboard home; a rail
  badge would claim per-view shop state the badge poll does not carry.

* **i18n + a11y.** 118 en + 118 bn keys added in lockstep (real-locale unit
  rendering + `productsCustomersI18nCompleteness` registration of the three
  new components). Segments render as a `role=group` of toggle buttons with
  `aria-pressed`; the tablist pattern is unchanged (single-select, one
  tabpanel); axe guardrail run stays clean with reduced motion.

* **Captures (CI-18).** `tests/e2e/customers-m09c-captures.spec.ts` writes
  en/bn × 390/1440 full-page stills for list, segment-selected list, Leads
  (opportunities), Insights, detail, and dashboard into `captures/` — fixture
  states are honest: `+` lower bounds, Unavailable conversion, deleted
  product, ambiguous chip all visible in-frame. Production best-effort
  captures of the same matrix run inside the deployment window.
