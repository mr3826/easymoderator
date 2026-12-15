# M09 Continuation — Evidence (PR1 + PR2 validation, 2026-12-13/14)

Baseline: PR1 branch off main `8b121fef`; PR2 rebased onto the PR1 merge
`f5b660f9`. PR1 CI authority: **all lanes SUCCESS on exact head `2d3544f`**
(PR Merge Gate, Quality fast, Backend integration PostgreSQL+Redis, Meta-shaped
E2E, Security Scan, Docker build validation, Deployment config dry run,
Isolation/Protected paths, dependency audit) → squash-merged as `f5b660f9`.

## PR1 local lanes
| Lane | Result |
| --- | --- |
| Targeted unit (customer-intelligence + security + storefront) | **362/362 PASS** (29 suites), incl. 8 new/extended files |
| `opportunity-summary.test.js` (#387 pins) | all preserved + dismissed_by_reason additions — PASS |
| New unit files | conversion-guard (10), rotation (5), contract (9), segments (8), product-demand (7), validator (7), 360-segments wiring (6), order-outcome +4, stats divergence +2, verification battery (4) |
| Real-PG integration (disposable PG16/Redis7, 88 migrations fresh) | CI lane green on head; locally: CI-01 ambiguity (hook+sweep), CI-03 opt-out+decline live, CI-05 rotation fairness, hook/sweep race, CI-06 segments API, CI-13 demand chain, CI-08 over HTTP — all PASS after two fixes (suppressed-count overwrite `=`→`+=`; variant FK cleanup order in shared fixtures) |
| `tests/__tests__/test-discovery.test.js` | 26/26 PASS (post-commit; untracked files flagged during the pre-commit run) |
| Full backend suite | lab-server/lab-process timed out under parallel load (191s/293s) — **PASS in isolation** (21 suites, 315/317, 81s); pre-existing contention flakes, untouched by this diff; CI lanes authoritative |
| `npm run test:security` | PASS (curated list incl. extended boundary pins) |

## PR2 (frontend) lanes
| Lane | Result |
| --- | --- |
| Full `vitest run` | **174 files / 2084 tests PASS** (0 failures) — incl. new: domain params (segment/strength/sort/summary/demand), segment chips + deep links + lower-bound notice, insights null-honesty (`Unavailable` ≠ 0, `+` bounds), card expiry/contactability/history chips, BusinessHealth split pins (no-context = zero opportunities text; pilot-ON = tile; failed read = Unavailable) |
| `productsCustomersI18nCompleteness` | PASS with `InsightsTab`/`OpportunitySummaryPanel`/`ProductDemandTable` registered; en/bn 118+118 keys in lockstep (script-verified leaf parity) |
| Playwright `customers-guardrails.spec.ts` | **14/14 PASS** — 6 new journeys (CI-10 chips, CI-06 segment flow, CI-02/13/14 insights, `?tab=insights` deep link, CI-08 filters+history, detail ambiguous) + all pre-existing pins + axe (reduced-motion) green |
| Playwright `customer-intelligence.spec.ts` | all PASS (first two cold-start timeouts on a shared dev server — re-run green in 10s each; no assertion changes) |
| Playwright `mwv1-journeys.spec.ts` | all PASS incl. **J9 extended**: `/customer-intelligence/overview` now counted as a gated read — flag-off dashboard still issues zero gated reads |
| Visual captures (CI-18) | `customers-m09c-captures.spec.ts` → 24 PNGs in `captures/` (6 surfaces × en/bn × 390/1440). Per-image review of 10 frames across every surface/language/width: zero raw i18n keys, zero horizontal overflow, Bengali numerals throughout, `+` lower bounds + amber truncation warnings + `Unavailable` states visible, deleted-product chip + shared-number chip + approximate-time labels rendering, dashboard leads tile present (pilot-ON). Two fixture bugs caught and fixed during review (nonexistent `NEW_BUYER` state → `BUYER`; list bodies must be flat `ListBody`, not `ApiResponse`-wrapped) |

## New files
- `src/modules/customer-intelligence/customer-segments.js` (+tests)
- `src/modules/customer-intelligence/product-demand.service.js` (+tests)
- `src/scripts/pilot-review-shop-verification.js` (+tests) — auto-runs after seed
- `scripts/pilot-review-shop-activation.js` — container-exec admin ops
- Mission docs `docs/customer-intelligence-m09-continuation-v1/`

## Modified behavior surface (all read-model / additive unless noted)
- `opportunity.service.js`: rotation, guard, suppression, contract additions, summary `dismissed_by_reason`; `convertLiveOpportunities` return is now `{converted, ambiguousSkipped}` (internal callers + tests updated; no external callers)
- `customer-360.service.js`: shared enrichment, segment paths, provenance flags
- `order-outcome.js`: `summarizeOrders` additive fields only
- `storefront.service.js getMerchantStats`: classifier-aligned delivered figures + provenance field (intentional semantics change, CI-11)
- `pilot-metrics.js`: 3 new counter names
- `opportunity-detector.job.js`: metric aggregation + `durationMs`
- openapi +0 paths removed, +2 paths, additive params/fields; `04-api.md`, runbook §3, ADR-0006 note
- `customer-preference.entity.js`: `@deprecated` JSDoc only
- `customer.routes.js`: documentation comment only
- security pins: 2 new tests, coverage floor 18→same
- PR1 follow-up commit `2d3544f`: full `segment_definitions` map on every list response (+ unit/openapi/04-api pins)
- PR2 (frontend): API layer params/echoes, `InsightsTab`/`OpportunitySummaryPanel`/`ProductDemandTable`, segment chips + `?segment=`, opportunity filter bar + sort echo, card expiry/contactability/history chips, detail ambiguous + approximate chips, gated dashboard leads source + tile, i18n 118+118, captures spec. No backend behavior changes ride on PR2.

## Explicit non-changes
No migrations (88), no new flags, no writes to orders/customers/identity, no classifier
semantics, no workflow edits, no ai/consent changes, no automatic sends, no threshold tuning.
PR2 adds no nav badge (documented in `useNavBadges`), no tab renames, no route-level
permission changes — every new read stays behind the existing pilot gate + JWT shop binding.

## Independent review round (security + adversarial, 2026-12-14)

Two read-only reviewer subagents ran against the merged+PR2 diff.

**Security review:** no HIGH. All 3 MEDIUM remediated in commit 4a5ac29d — (M1)
activation now enforces the documented NODE_ENV=production refusal; (M2) session
logout moved into a single try/finally covering EVERY authenticated exit path
(flag tracks real signin success); (M3) the verification battery off-mode
cross-tenant probe now expects the router-gate 409 (middleware order: feature
gate precedes controller 404) — as written it could never pass flag-off, and the
unit mock was aligned to the same order. NIT: findAmbiguousPhoneOwners got a
defensive 2000-row cap. Tenant scoping, include double-binding, PII-free
logs/metrics, ADR-0005/0008/0009 posture, openapi/validator parity and script
secret hygiene were explicitly checked and passed.

**Adversarial review:** 1 HIGH + 4 MEDIUM, all remediated on this branch:

- **H1 (double-conversion via non-canonical co-owner spelling):** the fan-out in
  loadOrdersForCustomers is normalization-complete (phones keyed by
  normalizeBdMobile) while the variant IN-queries are not. Fix: fan-out rows now
  carry phone_match_ambiguous when owners>1, convertLiveOpportunities treats the
  flag OR owners>1 as ambiguous, and phoneVariants() gained the zero-stripped
  form 1XXXXXXXXX (the exact spelling phoneSearchConditions already treats as the
  same number) so hook + owner-count + order-scope all see it. New integration
  pin: co-owner stored as 1711111111 converts NOTHING (hook 0, sweep ambiguous).
  Residual (documented): stored phones with internal punctuation beyond the
  variant set need a normalized generated column — deferred (migration-free
  mission).
- **M2 (summary cap only bounded outcomes):** scan ordered detected_at DESC + id
  (deterministic newest-N), top-level truncated flag, summary() takes a now clock
  (controller forwards only validated days), FE bounds detected/funnel chips too
  and renders a scan-truncated note; openapi + 04-api document it.
- **M3 (segment membership silently bounded by order-scan truncation):** FE
  lowerBound now ORs segment_coverage.complete and order_coverage_complete.
- **M4 (sweep conversion read silently capped):** convertLiveOpportunities uses
  the coverage variant; scanTruncated flows into detector result +
  conversion_scan_truncated_shops aggregate.
- **M5 (raw enum codes on history rows):** ORDER_CREATED / NO_ACTIVITY /
  NO_ORDER_AFTER_FOLLOW_UP / UNKNOWN labels added en+bn.
- Correctness LOW/NIT: POST-merge keeps contactability/expires/customer (L5);
  ?segment= deep link no longer flashes the unfiltered first page (L6);
  clearFilters resets the segment and counts it as a filter (L7); item quantity
  guard finite/>0 (L8); rotationWindow non-finite clock guard (L4); suppression
  sweep ordered oldest-live-first + capped log (L3); runStartedAt uses real wall
  clock for the no-resurrection window (L2); deterministic (non-ICU) tiebreakers
  (N1); raw-count plural convention + {{n}} interpolation so Bengali numerals
  keep formatting (N4); plus() never renders a vacuous 0+ (N6); unused param
  removed from findAmbiguousPhoneOwners (N2).

Recorded follow-ups (not fixed here, both honest and bounded):
L9 — dashboard leads source re-reads status+overview at the 60s pulse cadence;
the overview read is the heaviest dashboard source — a slower dedicated cadence
(~300s, courier-style) is worth a scoped follow-up once pilot traffic exists.
L10 — join-path order_coverage_complete is per-page while scan-path is per-scan;
the same field covers different populations. Now surfaced identically (M3) but
worth unifying if segments ever page server-side.

Validation after remediation: backend 62 suites / 844 tests PASS; full vitest
2086/2086 PASS; Playwright customers-guardrails + customer-intelligence +
dashboard-commerce-signals 39/39 PASS (workers=1); locale parity re-verified.

## Deployment windows (2026-12-14/15) — see 07-receipt.md for the full record

Two-stage paired promotions executed under ADR-0017 (arm -> dispatch -> approve
-> verify -> disarm + read-back):

| Stage | Run | Deployment | Result |
| --- | --- | --- | --- |
| Promotion A stage 1 restore-floor | 49387488735 | 8548208590 | success — host proven on floor pair |
| Promotion A stage 2 paired -> a3663098 | 49389938093 | 8548740110 | success; full battery green |
| Promotion B stage 1 restore-floor | 49412999565 | 8551308187 | success |
| Promotion B stage 2 paired -> 78b0ebb4 | 49417411396 | 8552066207 | success; final runtime verified |
| Fail-closed (no host change) | 49401547679, 49404888123 a1-a3, 49413991074 | — | invalid two-stage inputs / flaky lane / RepoDigests incident — every class root-caused in 07-receipt.md |
| Seed re-dispatch | 49420479211 | 8552137854 | `META_REVIEW_SEED=PASS`, `PRODUCT_GROUNDING=PASS` (PR #392 idempotency proved live) |
| Activation | enable 21:13:47 / disable 00:03:07 UTC | — | both audited `admin:pilot_features_update`; read-backs true/false |

Post-window runtime: `78b0ebb4`, migrations 88, BE+worker @113a6c9a / FE @00ff65fe
(== qualified digests), WEB_SESSIONS=true, AUTH-20=0, 0 ERROR log lines, all
gated walls 401, M12 continuity (catalog 200 / unknown slug 404), sweep ticks
10-min aligned (shops:1 with flag -> suppressed:1 at the opt-out tick ->
shops:0 after disable). Synthetic chain: 3 fixtures, 2 conversions via real
checkout (delivered + cancelled), 1 system suppression; zero non-review rows.
Gate restored false + read-back; host lease released.

Release tooling proven: `release-window-plan.js` (13 tests) — live run correctly
collapsed to stage-2-only after the floor restore and flagged the incident;
failure-class + retry table added to `docs/deployment/MONOREPO_CUTOVER_RUNBOOK.md`;
architecture decision (keep two-stage) recorded there with evidence.
