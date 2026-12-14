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
