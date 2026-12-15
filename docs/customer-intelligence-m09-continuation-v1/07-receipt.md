# M09 Continuation — Production Deployment Receipt (windows 2026-12-14/15 UTC)

Verdict: **M09_CONTINUATION_DEPLOYED_RUNTIME_VERIFIED_FOUNDER_REVIEW_READY**.
Not founder-accepted; no `PILOT_GO`. Founder UAT: `05-uat-script.md`.

## Release chain
- PRs merged to main: #390 backend (`f5b660f9`), #391 frontend (`a3663098`),
  #392 seed/activation fixes (`78b0ebb4`), #393 FE test de-flake, #394 battery
  API fix + `release-window-plan` preflight (`d945d0fe`).
- **Deployed runtime: `78b0ebb48560f47af925bd24378daa5600f45657`** — BE+worker
  `sha256:113a6c9a8a5505db…`, FE `sha256:00ff65fea80aee10…` (host inspect ==
  qualified candidate digests; Growth carried `9c904dc2…`). Migrations **88**
  unchanged (no migration in scope). `main` is two test/script-only commits
  ahead (`d945d0fe`), zero runtime delta to the deployed pair.
- Promotion A (→ `a3663098`): stage 1 restore-floor run **49387488735** +
  stage 2 paired promotion **49389938093** (deployment 854?; approval
  recorded), environment-approval + job-level assertions, deployed ~21:21.
- Promotion B (→ `78b0ebb4`): floor restore run **49412999565** (deployment
  8551308187, host proven ON floor `5a308ae6`/`9f1262d5`, version `ad79cd9c`),
  paired promotion run **49417411396** (deployment 8552066207), deploy job
  success ~23:31. Reuse qualification honoured (`Qualify candidate
  verification record` success; verification lanes re-ran as the contract
  dictates on dispatch reuse).
- Fail-closed attempts disclosed (each stopped BEFORE host mutation):
  49401547679 (stage-2 inputs used floor pair while writer ran → rehearsed-
  rollback mismatch guard), 49404888123 a1 (same class), a2 (flaky
  `Customer360` unit pin → fixed by #393), a3 (candidate image lane re-run
  collision — superseded by fresh dispatch), 49413991074 (pre-deploy guard
  rejected after the RepoDigests incident below). Zero partial deploys.
- Rollback manifests: `/opt/easymod/.cutover-rollback/49417411396-1` (+
  49412999565-1, 49413991074-1). Qualified floor pair unchanged:
  BE `sha256:5a308ae6597a…` / FE `sha256:9f1262d5c3da…` (ad79cd9c lineage).

## Gate discipline (ADR-0017)
arm (true, read back) → dispatch → environment approvals WITH comments
(8551308187, 8552066207 + promotion-A pair) → job-level assertions →
**disarm + read-back `false`** ✓. Exclusive ownership: host lease
`/opt/easymod/.deploy-lease.json` (owner `claude-m09c-window`) — released at
receipt close.

## Runtime verification battery (production, 00:04–00:16 UTC)
| Check | Result |
|---|---|
| Revision | `/api/version` → `78b0ebb4`, startedAt 23:31:43Z, **88** migrations ✓ |
| Images | BE/worker `@113a6c9a`, FE `@00ff65fe` == qualified candidates ✓ |
| Health/edges | `/health/ready` 200; app 200; growth 200; all containers healthy ✓ |
| Gated walls | **401** unauthenticated on status/customers/summary/product-demand/order-confidence ✓ |
| M01 pins | `WEB_SESSIONS_ENABLED=true`; `AUTH-20` boot warnings **0** ✓ |
| M12 continuity | `easystyle/products` 200 (3 560 B); unknown slug **404** ✓ |
| Errors | 0 ERROR-level backend lines post-deploy (8 matches were 401 WARN from my own wall probes) ✓ |
| Activation | admin-API enable (audit `admin:pilot_features_update` 21:13:47) + PATCH→read-back true; survived both promotions; **disable + read-back false** (audit 00:03:07); `action_queue=false` throughout ✓ |
| Sweeps | 21:20 tick `shops:1` (flag-on, new metrics live: `conversion_scan_truncated_shops`, `max_duration_ms`); 23:50 tick `created:3`; 00:00 tick **`suppressed:1`** + `opportunity.suppressed reason=OPTED_OUT`; 00:10 tick `shops:0` (flag-off) ✓ |

## Synthetic chain (marked `ci20-49417411396`, review shop only)
3 customers + 3 conversations + 6 backdated intent messages → sweep detected
**3 OPEN HIGH** opportunities with `expires_at` + contactability ✓ → owner
session `POST contacted` ×2 (409 on re-apply = idempotent guard) ✓ → public
quote+checkout (zone-fee-correct expected_total, CSRF, Idempotency-Key) ×2 →
**both converted via the single-owner path** (`converted_order_id` set,
reason `ORDER_CREATED`) ✓ → order 1 delivered-transition, order 2
`PATCH /api/order/:id/cancel` 200 ✓ → C3 consent opted-out → next sweep
resolved it `DISMISSED/OPTED_OUT`, `resolved_by=null` ✓ →
`opportunities/summary`: `detected:3, conversion_rate:0.667,
converted_outcomes {delivered:1, cancelled:1, orders_scanned:2, complete:true},
dismissed_by_reason {OPTED_OUT:1}` ✓ → `?segment=follow_up_due` total 0 with
complete:true after resolution ✓ → `product-demand` separated denominators
(carts 2 / ordered 2 / delivered 1 / inquiry 0 / variant_questions unlinked) ✓
→ `?status=RESOLVED&sort=recent` echo + reason labels ✓.

**Isolation:** orders 5→7 (both new rows carry `ORD-…-000006/000007`, phones
`0179999900x`, names `ci20-49417411396 *`); customers 6→9; opportunities 0→3 —
all three `ci20` fixtures. Zero rows touched for any other shop (single
pilot-flag shop exists); flags back `f|f`.

## Seed + battery
Seed workflow run **49420479211**: `META_REVIEW_SEED=PASS`,
`PRODUCT_GROUNDING=PASS` — **PR #392's invoice upsert proved live** (legacy
seed-owned `monthly_subscription` rows converted in place; real invoices
untouched — none exist in this shop, verified 2 rows both `META-REVIEW-*`).
The post-seed battery failed inside the workflow's fresh container
(`fetch failed` — no API on 127.0.0.1 there; fixed for future windows in
#394). The identical battery was executed in the server container instead:
owner signin/CSRF/status ON/3 live opps/HIGH+expiry+contactability/contacted
409-idempotent — results are the synthetic-chain table rows above (captured
from the server-container transcript). Merchant
credential was rotated to the current secret value via the
seed-equivalent bcrypt update (`verify: true`) after discovering the stored
hash predated the secret rotation.

## Incident disclosures (honest)
1. **RepoDigests detach (operator-induced):** the preflight planner's probe
   pulls used `docker rmi -f`; force-remove detached `RepoDigests` from the
   RUNNING floor backend image, making promotion 49413991074 fail closed
   ("running services are not backed by content-addressed images"). No
   containers restarted or changed; repaired by re-pulling the same digests;
   planner hardened (plain `rmi`, regression test pinned).
2. **Reader-floor exposure ≈ 36 min** (22:55→23:31): host ran the qualified
   reader floor while the pilot flag was ON. Floor predates M09 endpoints, so
   gated reads 404'd and no sweep/creates occurred during it (first
   `created:3` tick is 23:50, post-promotion). Zero real-merchant impact
   (single synthetic-flag-off shop, fixtures only).
3. **PS pipeline CRLF corruption** initially poisoned the host env-file
   (signin 401 ×2); fixed by normalizing to LF; no secrets printed anywhere
   (hash-prefix verification only).

## Acceptance-criteria map
CI/CD failure classes: A floor-input contract → documented + preflight +
guard test; B async pin → #393 merged; C mock contracts + diff hygiene →
#391 merged (already) + `diff --check` in gates; D qemu SIGILL → classed
transient infra (superseded candidate, bounded targeted retry per §7); E seed
idempotency → #392 proved live above. Deterministic preflight →
`release-window-plan.js` (13 tests). Promotion job SUCCEEDED on the deployed
SHA. Gate restored false + read-back. Receipt + runbook committed (this PR).
