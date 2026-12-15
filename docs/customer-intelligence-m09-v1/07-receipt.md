# M09 — Production Deployment Receipt (window 2026-12-13 UTC)

Verdict: **M09_CUSTOMER_INTELLIGENCE_DEPLOYED_RUNTIME_VERIFIED_FOUNDER_REVIEW_READY**. Not founder-accepted; no PILOT_GO. Founder UAT open (`05-uat-script.md` + items below).

## Release chain
- PR #387 branch head `467e90f5765829f703c51ae6bc349f811e81fd24` — **all 16 CI lanes green on that exact SHA** (PR Merge Gate, Security Scan, Quality fast, Backend integration, Playwright, Meta-shaped E2E, Historical secret scan, Deploy-config dry run, Docker build validation, Growth gates, Isolation/Protected paths, dependency audit).
- Squash-merged to `main` as **`35621fd987846c1a5d476ba76e99ba11e731ce26`** (2026-12-13T00:07:13Z).
- Main-push build run 49043877826 published backend `:35621fd9` `sha256:64d9ca87079fe6e9…`; frontend tree byte-identical → FE image skipped by push → **forced `target=all` build-only run 49044886403 at gate=false** published FE `:35621fd9` `sha256:ee108f26f82173e6…` and recorded the candidate qualification ("Record candidate qualification" success).
- Two-stage window (ADR-0017 duty: arm → dispatch → approve → verify → disarm + read-back):
  - Gate armed `PRODUCTION_DEPLOY_ENABLED=true` BEFORE dispatch (vars freeze at run start), read back true.
  - Stage 1 `target=restore-floor` — run **49047469169** → floor pair BE `sha256:5a308ae6597a…` / FE `sha256:9f1262d5c3da…` (qualified reader floor); incumbent/writer pair `sha256:98978df063d2…`/`sha256:97766ecc4b49…` pinned as expected-rollback; environment approval deployment `8504748510`; host confirmed ON FLOOR + healthy.
  - Stage 2 paired promotion `target=all` — run **49049355993**, `reuse_qualification=true` (qualification job green), full exact input set, environment approval deployment `8505071863`; deploy job `01:19:23→01:21:20Z` success; job-level conclusions asserted on both runs (10/10 non-skipped green), never run-status-only.
- Rollback manifest dir: `/opt/easymod/.cutover-rollback/49049355993-1/` (transaction + candidate + pre-window config preserved); rollback floor pair = `5a308ae6`/`9f1262d5`.
- **Fail-closed attempts disclosed honestly:** three dispatch attempts stopped BEFORE any host action and left production untouched — 49046503853 (restored-to = running pair instead of the qualified reader floor → floor qualification rejected), 49047002914 (empty `expected_rollback_*` pair → four-digest contract), 49047951361 (missing `existing_candidate_sha` → "Set image tags" guard). Each is the guard doing its job; re-dispatched with the corrected exact input set. New trap learned: stage-1 paired dispatch needs ALL FOUR digests (floor + running-writer rollback pair) — recorded in memory.

## Runtime verification (production host + public edges, 2026-12-13 01:21–01:36 UTC)
| Check | Result |
|---|---|
| Revision | `/api/version` → `35621fd987846c1a…`, startedAt 01:21:08Z, migrations count **88**, latest `20261212_001_storefront_receipt_capability` (unchanged — no migration in M09) |
| Running images | BE+worker `@sha256:64d9ca87079f…`, FE `@sha256:ee108f26f821…` — EQUAL to the approved candidate digests (host inspect, read never assumed); Growth carried `@sha256:9c904dc2afe0…` |
| Health | `/health/ready` 200 (database+redis); app edge 200; growth edge 200; 5 containers healthy; backend log scan since deploy: 0 error-level |
| New-surface walls | **401** unauthenticated on ALL `/api/customer-intelligence/*` routes (status, customers, customer/:id, opportunities, **opportunities/summary**) and `/api/order-confidence/*` |
| Pilot posture | `shop_pilot_features`: `customer_intelligence=false` ×1 — **true-count unchanged (0)**; `customer_opportunities` 0 → 0; `orders` 5 → 5 (read-only mission proved end-to-end) |
| Sweep cadence | `opportunity.detector_run_complete` ticks at 10-min grid post-deploy (01:30:00.123Z observed), failed:0, shops:0 (correct: no flag-ON shops) |
| Settings (M01 pins) | `WEB_SESSIONS_ENABLED=true` survived `.env.prod` re-render; `TOTP_ENCRYPTION_KEY` count 1 (never printed); no `M01 AUTH-20` boot warning |
| M12 continuity | public catalog `easystyle/products` → 200 (3 560 B); unknown slug → 404 `STOREFRONT_NOT_FOUND` boundary intact |
| Deployment protection | `PRODUCTION_DEPLOY_ENABLED` disarmed → **false**, effective state re-read = false (API) |

## Window disclosures (honest)
- **Reader-floor exposure ≈ 30 min** (00:51→01:21Z): during stage-1→stage-2 the host ran the qualified reader floor (pre-M12-lineage recovery pair) with `WEB_SESSIONS_ENABLED=true` inert on that older software (legacy fallback accepted until the 2027-01-01 cutover). Zero real-merchant impact possible: 1 pilot-flag-off shop, 0 opportunities, orders unchanged (5 synthetic fixtures), public edges healthy throughout.
- Flag-ON authenticated merchant journeys (05-uat-script U1) = **founder UAT**, engineering-verified only via integration lanes; `converted_outcomes` observed under a real flag stays founder-owned.
- No synthetic customer data created in production during this window (read-model mission — the 401/409 walls + invariant counts are the synthetic verification).
- A4-G2-43 / A4-G2-41, funnel UI, FU-PC-01…04 / Option-A: unchanged deferral posture per `02-findings.md`.

## Not claimed
No founder acceptance. No `PILOT_GO`. No revenue claim anywhere in the read model.
