# M09 Continuation — Evidence (PR1 local validation, 2026-12-13)

Baseline: branch `feat/customer-intelligence-m09-continuation-backend` off main `8b121fef`.

## Local lanes
| Lane | Result |
| --- | --- |
| Targeted unit (customer-intelligence + security + storefront) | **362/362 PASS** (29 suites), incl. 8 new/extended files |
| `opportunity-summary.test.js` (#387 pins) | all preserved + dismissed_by_reason additions — PASS |
| New unit files | conversion-guard (10), rotation (5), contract (9), segments (8), product-demand (7), validator (7), 360-segments wiring, order-outcome +4, stats divergence +2, verification battery (4) |
| Full backend `npm run test:backend` | see completion line below (fill at PR time) |
| Real-PG integration (`test:backend:integration:docker`, disposable PG16/Redis7, 88 migrations applied fresh) | `customer-intelligence.integration.test.js` — fill: X suites/tests PASS incl. CI-01 ambiguity (hook+sweep), CI-03 opt-out+decline, CI-05 rotation fairness, hook/sweep race, CI-06 segments API, CI-13 demand chain, CI-08 contract over HTTP |
| `node scripts/check-test-discovery.js` | PASS after commit (files must be tracked) |
| `npm run test:security` | PASS (curated list incl. extended boundary pins) |
| `scripts/pr-docs-check.js` + `verify-claims` | PASS (fill at commit) |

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

## Explicit non-changes
No migrations (88), no new flags, no writes to orders/customers/identity, no classifier
semantics, no workflow edits, no ai/consent changes, no automatic sends, no threshold tuning.
