# M09 Continuation — Customer Intelligence, Leads & Commerce Tracking (v1)

Issue: **#389**. Authority: ADR-0017 standing autonomous deployment (routine
release; founder acceptance and `PILOT_GO` remain founder-owned).
PR1 (backend) merged as main `f5b660f9` (PR #390, all CI lanes green on head
`2d3544f` incl. real-PG integration). PR2 (frontend) rebased onto it.
Baseline was main `8b121fef` (M09 first increment `35621fd9` preserved, not redone).
Production baseline during the mission: `35621fd9`, migrations 88 — **stay 88**
(no migration in scope; `resolution_reason` is STRING(40) and absorbs the new
system reasons).

## Files

| File | Content |
| --- | --- |
| `00-README.md` | this map |
| `02-findings.md` | 20-item dispositions, design records, documented divergences |
| `03-evidence.md` | PR1 + PR2 validation receipts (fills at merge time) |
| `04-deployment-pack.md` | window procedure (complete: PR2 adds no procedure change) |
| `05-uat-script.md` | founder flag-ON journeys |
| `06-register-update.md` | register entry |
| `07-receipt.md` | deployment receipt — ACHIEVED 2026-12-15 (deployed `78b0ebb4`, full battery + synthetic chain + incidents disclosed) |
| `captures/` | CI-18 visual captures (en/bn × 390/1440) |

## The 20-item map (CI-01 … CI-20)

| Item | Disposition at PR1 | Where |
| --- | --- | --- |
| CI-01 association ambiguity | **FIXED (conversion path + checkout association, PR #396, deployed eda3ef4c)**: hook refuses multi-match unlinked conversions; sweep shop-wide phone-owner guard; display association (ADR-0005 PHONE_MATCH) unchanged | `opportunity.service.js`, tests |
| CI-02 lead→delivery view | verified existing (#387 `converted_outcomes`) | summary API |
| CI-03 opt-out suppression | **IMPROVED**: mid-flight OPTED_OUT/declined resolve live rows (system CAS, `resolved_by=null`) + bounded sweep-wide pass | `opportunity.service.js` |
| CI-04 latency/false-positive measurement | **MEASURED** (additive metrics on shop+run complete events; tuning without evidence stays forbidden) | runbook §3 |
| CI-05 coverage fairness | **IMPROVED**: deterministic 10-min rotation slice; ≤200 byte-identical pin | `rotationWindow`, ADR-0006 note |
| CI-06 server-side segments | **NEW**: 6 segments, definitions in payload, coverage honesty | `customer-segments.js` |
| CI-07 aggregation honesty | verified existing (shared classifier, coverage objects) + extended to demand | all read models |
| CI-08 lead workspace contract | **IMPROVED**: expires_at, contactability, actor ids, strength/sort/RESOLVED, sort echo | `serializeOpportunity`, validator |
| CI-09 follow-up reminders | verified existing (Action Queue reused when flag on; no second task authority) — no change | action queue |
| CI-10 provenance flags | **IMPROVED**: `phone_match_ambiguous`, `approximate_time` on delivered, `last_delivered_at_approximate` | `customer-360.service.js`, `order-outcome.js` |
| CI-11 storefront continuity | **IMPROVED**: `getMerchantStats` delivered facts via shared classifier + `classification` provenance | `storefront.service.js` |
| CI-12 voluntary contact requests | **DOCUMENTED + DEFERRED (founder decision 2026-12-13)**: consent design in 02-findings §CI-12; no implementation | findings |
| CI-13 product/variant demand | **NEW**: three-denominator read model | `product-demand.service.js` |
| CI-14 repeat/value insights | **SHIPPED**: `first_delivered_at` in the shared summary (backend); Insights panel + detail approximate labels (PR2) | `order-outcome.js`, `OpportunitySummaryPanel` |
| CI-15 privacy/retention | verified existing + **PINNED** (notes invisible to ai/jobs) + authz posture documented on `customer.routes.js` | security pins |
| CI-16 notes/tags/preferences | verified existing single authorities; dead counters `@deprecated`; no revival | entity docs |
| CI-17 dashboard lead tile | **SHIPPED (PR2)**: BusinessHealth fifth tile from the gated `overview.open_opportunities`; flag-off/status-fail → NO tile and no overview read (J9 pin split in `BusinessHealth.test.tsx`); nav badge deliberately stays absent | `useDashboardData.ts`, `BusinessHealth.tsx` |
| CI-18 premium Customers UX | **SHIPPED (PR2)**: Insights tab + segment chips w/ server tooltips + `?segment=` deep link, filter bar + sort echo, expiry/window/reason chips on cards, ambiguous + approximate chips on detail, en/bn lockstep + captures | `Customer360Page.tsx`, `OpportunityCard.tsx`, `InsightsTab.tsx` |
| CI-19 verification | PR1 unit+integration+CI lanes green; PR2 FE unit suite + 3 guardrails specs (37 journeys incl. 6 new) + captures; CI full lanes on exact head authoritative | tests |
| CI-20 deploy + activation + authenticated verify | **DONE** — two paired promotions (a3663098 → 78b0ebb4), audited enable/disable, seed `META_REVIEW_SEED=PASS`, live battery + synthetic chain verified, gate restored false → `07-receipt.md` | `scripts/` |

Out of scope (plan §Out of scope, verbatim): no migrations, flags, providers,
Meta permissions, order-outcome semantics change, automatic sends, identity
merging, billing changes, CI-12 implementation, custom-segment builder,
export endpoint, counter revival, global customer.routes middleware change,
Growth OS surface, workflow edits, threshold tuning without evidence,
`PILOT_GO`.
