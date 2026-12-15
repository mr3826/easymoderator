# M09 Continuation — Feature Register Update (issue #389)

Status ceiling: **`M09_CONTINUATION_DEPLOYED_RUNTIME_VERIFIED_FOUNDER_REVIEW_READY`**
— **ACHIEVED 2026-12-15**; full evidence in [07-receipt.md](07-receipt.md)
(three paired promotions ending at `eda3ef4c` incl. the CI-01 checkout-association closure (PR #396), audited activation round-trip, live
battery + synthetic chain, incidents disclosed). Not founder-accepted; no
`PILOT_GO`; founder UAT (`05-uat-script.md`) PENDING.

PR1 (backend) merged as main `f5b660f9` (PR #390); PR2 merged as `a3663098`
(PR #391); follow-ups #392–#394; deployed `78b0ebb4`. Production baseline was
the `35621fd9` pair.

## Register entries (customer intelligence, continuation)

| Field | Value |
|---|---|
| Capability | Merchant-facing Customer Intelligence: conversion-integrity guards (CI-01/03), detector fairness + metrics (CI-04/05), server-side segments (CI-06), opportunity workspace contract (CI-08), provenance flags (CI-10), classifier-aligned storefront stats (CI-11), product/variant demand (CI-13), insights UI + lead tile (CI-02/14/17/18), ops scripts + authenticated verification (CI-20) |
| Missions / PRs | #389 → PR1 #390 (backend, merged `f5b660f9`); PR2 (frontend, this branch) |
| Surface | Backend: existing `/customer-intelligence/*` endpoints + additive fields + 2 NEW gated GETs (`/opportunities/summary` pre-existing, `/product-demand` new, `/customers?segment=` param). Frontend: Customers tabs (All/Leads/Insights), segment chips, detail chips, BusinessHealth leads tile. **No new routes outside the pilot gate; no new flags** |
| Feature flags | None new. Existing per-shop `customer_intelligence` gate governs every new read (flag-off → 409 walls; dashboard tile renders zero opportunities text) |
| Writes/migrations | **None.** Migration count stays 88 (STRING(40) `resolution_reason` absorbs system reasons). Detection/sweep/suppression are reads + the existing opportunity row lifecycle; ops scripts touch production ONLY through the audited admin pilot-features route during the window |
| Semantics | One intentional shift (CI-11): storefront merchant-stats `delivered_orders`/`delivered_revenue_bdt` now follow the SHARED `order-outcome.js` classifier (field names unchanged, `classification:'order-outcome/1'` provenance). CI-01: ambiguous unlinked-order phone matches convert NOTHING (display fan-out per ADR-0005 unchanged). CI-03: opt-out/decline resolve live rows system-way (`resolved_by=null`). CI-05: rotation slice — flag-on shops beyond the 200-window are covered across ≤ceil(n/200) slots instead of starved |
| Contracts | `openapi.yaml`: +`/customer-intelligence/product-demand`, `/overview` documented, `segment`/`strength`/`sort`/`RESOLVED` params, `dismissed_by_reason`, Storefront stats + `classification`; segment definition map on every list. FE types mirror all |
| CI-12 | **DEFERRED by founder decision 2026-12-13** — design recorded in `02-findings.md` §CI-12; no implementation |
| Ledger | Dated reconciliation appended 2026-12-13 in `docs/merchant-ops-workspaces/findings.md`; `02-findings.md` §CI-15/16 records export absence + authz posture (bounded follow-ups, founder-owned) |
| Verification | PR1: 23 unit suites incl. rotation invariance + demand denominators + suppression CAS; CI lane "Backend integration (PostgreSQL + Redis)" SUCCESS on head `2d3544f` (incl. CI-01 ambiguity, CI-03 opt-out/decline live, CI-05 fairness, hook/sweep race, CI-06 API segments, CI-13 chain, CI-08 over HTTP); Docker build + security + meta E2E green. PR2: FE unit subset 588/588 (mock t + real i18n completeness + BusinessHealth split pins); Playwright customers-guardrails/customer-intelligence/mwv1-journeys (J9 extension); CI full frontend lanes on exact head authoritative |
| Window | ONE production window after both merges (ADR-0017): two-stage paired deploy → activation via ops script (flag ON, audited) → synthetic chain → seed re-dispatch with NEW post-seed verification battery → restore posture (flag OFF, gate false) — procedure in `04-deployment-pack.md` |
| Rollback | Read-model + UI only (plus CI-03 suppression writes to `customer_opportunities` rows, reversible by row CAS; CI-01 guards remove capability, never mutate existing rows). Floor pair `5a308ae6…`/`9f1262d5…` (unchanged); `.cutover-rollback/<run>-1` manifest per window |
| Evidence | `docs/customer-intelligence-m09-continuation-v1/` (`07-receipt.md` post-window) |

## Deliberate non-goals
Identity merging / customer dedupe engine (design-only), CI-12 implementation, automatic
sends (ADR-0008), RTO consent semantics, erasure cascade, partial-return commercial value
(ADR-0011), custom segment builder, CSV export, threshold tuning without evidence, counter
revival, global middleware on legacy customer routes, `PILOT_GO`.
