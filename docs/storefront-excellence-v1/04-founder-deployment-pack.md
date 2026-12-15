# M12 — Founder Deployment Pack (Deliverable E/F)

## Status: DEPLOYED — production `169527c0` · RUNTIME-VERIFIED · FOUNDER UAT PENDING

> Closure addendum (2026-12-13 UTC-normalized to the 2026-12-12 window): the promotion
> executed under the founder's standing directive (2026-12-13, codified in
> [ADR-0017](../adr/0017-standing-autonomous-deployment-authority.md)) as the two-stage
> window runs 49030588606 (restore-floor) → 49031524319 (paired promotion, deployment
> 8502857575), gate disarmed with false read-back. Full evidence:
> [07-deployment-receipt.md](07-deployment-receipt.md). Everything below is retained as
> the pre-window pack exactly as authored.

This mission does **not** self-deploy. Production promotion requires explicit founder approval (the release workflow is dispatch-gated). This pack is the approval request + the runbook to execute once approved.

## What is being promoted
Paired backend + frontend promotion (the existing `release.yml` paired-promotion path covers the BE/FE deploy gap). The `expected_total` requirement is enforced server-side AFTER replay resolution, so in-flight retries from the currently-deployed FE bundle never 400 during the gap; the new FE always sends it.

**Shared-surface changes disclosed explicitly** (this branch folds in only what the mandate named):
1. `EasyMod-frontend/index.html` — one attribute: Google-Fonts `display=swap` → `display=optional` (mandated remote-font CLS root fix; verified catalog CLS 0.000 at 390 AND 1440, all trials, brand font preserved pre-paint). Affects every page's font loading; zero JS/behavior change.
2. 20 pre-existing e2e specs — test-side only: explicit `/api/addons` mock before each strict unexpected-request gate (pattern copied from `shell-guardrails`), required by M12's legitimate D8 entitlement hook. No app code.
3. New backend integration lane `storefront-burst.integration.test.js` (auto-registers into the blocking integration lane by filename convention) — adds real-PG burst/idempotency proofs; CI Backend-integration time grows ~1 min.
Nothing else outside storefront-owned files. Zero Auth-owned files in the diff.

### Additive migration (no destructive change)
`20261212_001_storefront_receipt_capability` adds `storefront_receipts.token_encrypted TEXT NULL`.
- **Up:** additive column only. Existing rows keep NULL; their issued links resolve forever via `token_hash`.
- **Down: deliberate NO-OP** (matches migration code `20261212_001…js` and `06-feature-register-update.md`). Reverting the app never drops the column — no destructive rollback step exists; old app code simply ignores the column and keeps resolving via `token_hash`. No data rewrite, no constraint change in either direction.
- **Compatibility fixture:** review shop `ea7f0b95` / slug `easystyle` already has 3 synthetic orders + issued receipts in production. Their legacy links MUST keep resolving (hash-lookup path) — verified by the legacy-row integration test. **Post-deploy: re-open one legacy `easystyle` receipt link and confirm it still resolves.**

## Founder review URLs (live ONLY after the authorized deploy)
- **Merchant workspace:** `https://easymod.tech/storefront` — sign in with the review-shop owner account (rail entry appears only for the entitled pilot shop; the `/manage-shop/storefront` route stays as fallback).
- **Published buyer storefront:** `https://easymod.tech/store/easystyle` — the compatibility fixture shop (3 legacy receipts must still resolve from this exact flow: order → receipt link → `/store/easystyle/receipt/<token>`).
- Local pre-deploy parity: `docs/storefront-excellence-v1/artifacts/storefront-m12-final-20261212/comparison.html` (all states, both viewports, sidecar results).

## Founder decisions required
1. **FD-2 (obsolete — no approval needed): CI-lane registration** — integration lane membership is the filename convention (`**/*.integration.test.js`), so both M12 storefront suites (`storefront-capability`, `storefront-commerce`) are already discovered into the blocking lane at this revision. No separate go-ahead.
2. **FD-4 (superseded by mandate): nav placement** — Storefront promoted to the workspace rail (entitlement-gated). The new mandate explicitly overrides the prior "Settings-hub-only" decision. Recorded, no further approval needed.
3. **Production deploy authorization** — approve dispatch of the paired BE/FE release for this branch once the PR is merged.

## Pre-deploy checklist (all green locally)
- [x] Backend storefront/order/delivery/phone units green (114 + 821 + 59).
- [x] Storefront integration lane green on isolated PG/Redis (20).
- [x] Curated security suite green (1059).
- [x] Frontend units + typecheck + production build green.
- [x] Storefront e2e (4) + shell e2e (22, incl. axe) green.
- [x] Gitleaks/history closure: synthetic token replaced + branch history rewritten (amend, force-with-lease); CI Historical-secret-scan + Security-Scan PASS on the rewritten head; gate config untouched.
- [x] Real-backend burst lane 2/2 green (integrity under 24-way burst + 12-way replay; SF-19 capacity data recorded).
- [x] Remote-font CLS fixed at root and re-verified (`live-sale-perf-final.{json,md}`, regenerated on the final tree).
- [x] CI-equivalent Playwright lane: addons cascade closed in 20 specs; 40/40 idle serial re-run of the previously contended specs (full CI receipt on the pushed head).
- [x] Zero Auth-owned file changes.
- [x] PR review + merge. — PR #382, squash-merged to `main` as `169527c0` (2026-12-12).
- [x] Founder approval of deploy dispatch. — standing directive 2026-12-13 (ADR-0017); window receipt [07-deployment-receipt.md](07-deployment-receipt.md).

## Deploy runbook (execute ONLY after approval)
1. Merge PR to `main` (paired BE/FE).
2. Dispatch `release.yml` with the paired-promotion inputs (founder-gated).
3. Run migrations (`migrate:up`) — additive column only.
4. Smoke: open the `easystyle` legacy receipt link (must resolve); place a synthetic COD order on the review shop (must commit with a distinct receipt); retry the same idempotency key (must return the SAME order + token).
5. Confirm nav entry appears only for an entitled pilot shop; hidden otherwise.
6. Verify the rendered config survived promotion — the deploy job re-renders `.env.prod` (the exact silent failure PR #385 fixed): on the host run `grep '^WEB_SESSIONS_ENABLED=' /opt/easymod/.env.prod` and `grep -c '^TOTP_ENCRYPTION_KEY=' /opt/easymod/.env.prod` (expect `1`; count only, never print the secret), and confirm `docker logs easymod-backend-1` shows no `M01 AUTH-20` boot warning. The preserved candidate.sha256 / rollback `.env.prod` (the deploy workflow's `/opt/easymod/.cutover-rollback/` state) is the integrity anchor for this check.

## Rollback
- **App:** redeploy the previous paired BE/FE artifact (release workflow rollback). The new FE tolerates the old BE (it sends `expected_total`, which the old BE ignores) and the old FE tolerates the new BE (replay exemption + optional Joi field). Rollback floor: the previous artifact must be `a8193e21` or newer (channel-aware auth image, ADR-0016) — rolling back past it after a `WEB_SESSIONS_ENABLED=true` activation forces web re-login (`docs/deployment/WEB_SESSIONS_ACTIVATION_RUNBOOK.md`).
- **Migration:** `migrate:down` is a **no-op by design** — it drops nothing. An app rollback alone is safe: new-BAU receipts keep resolving (delivered tokens are the capability; rows also carry `token_hash`). Never hand-drop `token_encrypted` in production — that would break ciphertext recovery for M12-window receipts. Forward-fix is always preferred; no destructive migration path is needed or offered.
- **Feature kill-switch:** unpublish the storefront / disable the STOREFRONT addon for the shop — public endpoints return **404 `STOREFRONT_UNAVAILABLE`** (entitlement denial is honestly "not available", not a server error), nav entry hides. **503 `STOREFRONT_GATE_UNAVAILABLE`** is reserved for gate-read *failure* (fails closed — unverified ≠ allowed). No data loss.

## Honest limitations / follow-ups (not blockers)
- SF-12 closed: mobile CLS root-caused to the app-wide Google-Fonts swap and **fixed here at the shared root** (`display=optional`, disclosed above); final-tree workload re-captured idle (`live-sale-perf-final.{json,md}`). Real-device field confirmation + founder device check remain open UAT items.
- **SF-19 — live-sale burst capacity (founder decision, NOT fixed in code):** production's default DB pool (Sequelize max 5, 60 s acquire) commits only ~4 concurrent checkouts on one hot product; beyond that buyers get honest timeouts, never corrupted state (all integrity invariants proven under both regimes; with pool 32 the full 16-unit stock sells in ≤7.6 s worst-case). If launch-time concurrency per shop could exceed single digits, raise the backend pool (and/or add replicas) as a runtime-config change — recorded for that decision, not speculative.
- Branch is rebased onto `8a6e7d14` (#385); the deploy-guard render sites for `WEB_SESSIONS_ENABLED`/`TOTP_ENCRYPTION_KEY` are untouched and pinned by `workflow-deploy-guard.test.js`.
- Buyer palette token migration (`em-*`) is a deliberate follow-up; not half-migrated.
- Pre-existing `OrderRow` unused import + >500 kB app index chunk are baseline items outside storefront scope.