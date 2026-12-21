# 04 — Deployment Receipt — chat-storefront consolidation window, 2026-12-21

Mission: **Consolidate Chat Settings + Storefront setup** (branch
`feat/chat-settings-storefront-setup-20261221`, worktree `_wt-chat-storefront-20261221`).
Release: squash commit `10701d4fa2b8ff3409d4c49a61851673551b8050` on `main` (PR #427).
Window executed under the founder's ADR-0017 standing deploy authority
(arm → dispatch → approve → verify → disarm + read-back).

> **Sanitized:** no tokens, no emails, no merchant/page identifiers, no OAuth query
> data anywhere in this document. Host access is referenced as "the production host".
> Every LIVE line below was re-read today (2026-12-21) via the public endpoints, the
> GitHub API, CI run logs, or a direct host inspection; anything not re-derivable is
> marked **OPERATOR-RECORDED** or **UNVERIFIED**.

## 1. App release (PR #427)

- **Merged 2026-12-21T06:57:16Z**, squash `10701d4fa2b8ff3409d4c49a61851673551b8050`,
  base `main`, head `49c5200713fff34a9d70c7e9548ff60f3927bb0c`, state MERGED —
  LIVE (PR API). Diff surface: **96 files, +5567/−275** — LIVE (`git show --stat`).
- **Protected paths touched** (locale JSONs, rail config, `manage-shop.tsx`, Profile
  tab, hub, backend `setup-status.service.js`, `ci-cd.yml`) → the `PR Merge Gate`
  required context applied — LIVE (Merge Gate check `success` on head 49c52007;
  `Protected paths untouched` ran as its own green check).
- **All required checks green on exact head 49c52007** — LIVE (check-runs API):
  `EasyModerator frontend Playwright (mock-only)`, `PR Merge Gate`, `Security Scan`,
  `Historical secret scan`, `Isolation guard`, `Backend integration`, `Meta-shaped
  E2E`, `Quality fast`, `Deployment configuration dry run`, `Docker build validation`,
  `Mobile CI`, Growth gates — all `success`; deploy/build jobs correctly `skipped` on
  the PR event.
- **Playwright lane detail (honest):** the mission lane block ran **293 tests → 0
  failures** (`291 passed` + `2 flaky`, both passing on retry:
  `customers-guardrails` phone/edit drawer and `products-guardrails` axe — the known
  load flakes of this suite; the prior head 4fb18c9e recorded a clean 293/293 in
  [./02-verification-evidence.md](./02-verification-evidence.md) §4). Job conclusion
  `success` either way. Three mission specs (`chat-settings-nav`,
  `storefront-setup-card`, `chat-shop-isolation`) were newly registered into the CI
  lane list — LIVE (workflow diff vs baseline `e1e079a5`).
- **Pre-merge local heads** (20 task commits, preserved on `refs/pull/427/head`;
  branch was deleted after merge) — LIVE (each SHA resolves):

  | sha | subject |
  |---|---|
  | `d9306df9` | docs: baseline map + EN/BN baseline captures (T1) |
  | `d7625010` | docs: baseline corrections + bot-link capture fix (T1 fix) |
  | `63504255` | feat(nav): standalone Chat Settings rail group (T2) |
  | `cf613f02` | feat(shop): hub tiles + Profile bot deep-link removal (T3) |
  | `9cfb3558` | feat(chat): Channels clarity + token-threshold unify (T4) |
  | `fa8058e1` | fix(automation): invalidation on save + re-read (T5) |
  | `fd77a18f` | test(automation): content-divergence pins + parallel invalidations (T5 fix) |
  | `1ac3c114` | fix(chat): stop-state single source, dirty guard, logout cache (T6) |
  | `a8dac7dc` | fix(chat): SSE reconcile + PATCH echo re-seed (T6 fix) |
  | `b3b05807` | feat(settings): stateful Storefront setup card + envelope (T7) |
  | `c8cf3795` | docs(meta): readiness appendix + reviewer-path corrections (T8) |
  | `a5fd2978` | test(storefront): stale-entitlement/publish-flip pins (T7 fix) |
  | `774ffa60` | test(e2e): tenant isolation, second-tab SSE, write-recorder (T8) |
  | `6a89eea9` | docs: verification evidence + after screenshots (T8) |
  | `b7a0ac0e` | fix(chat): placeholder strip + CI e2e registration (final-review fix) |
  | `e6792be5` | docs(review): reviewer-path refresh + supersession correction (final-review fix) |
  | `81d91444` | fix(chat): deterministic dirty release + zero-write back/forward pin (T12 wave) |
  | `4fe412c9` | fix(shell): breakpoint margin transition + CI-17 status read (T12 wave) |
  | `4fb18c9e` | style(e2e): EOF hygiene (T12 wave) |
  | `49c52007` | docs(review): drop retired usage-banner checklist item (final head) |

## 2. Publish + qualification (main push)

- **Run 50747122838** (`Release / Production`, push of `10701d4f`): overall `success`;
  `Record candidate qualification` job **success** — LIVE (run API).
- **Candidate digests, read from the run's buildx push lines (never assumed)** — LIVE:
  - backend `ghcr.io/…/easymoderator-backend:10701d4f…@sha256:bfaf43ced3bdfc322f64cf7ba449dd975dcafc46ce0d16da2f3ce8b991df3305`
  - frontend `ghcr.io/…/easymoderator-frontend:10701d4f…@sha256:bbf8dbe79df9bdc343868bcff69e7ed509afcf945ca1fdbe358dc3a8540cff89`

## 3. Release window (ADR-0017 two-stage)

- **Planner:** owner `chat-storefront-window`, window `10701d4fa2b8`, claim-lease ok,
  blockers `[]` — **OPERATOR-RECORDED** at window open (not echoed in CI logs);
  corroborated LIVE by both guarded runs completing and by the released
  `deploy.lock` (0-byte) on the host at receipt time.
- **Aborted first attempts:** `50718469630` (merge-lease collision),
  `50720290759` (Appleboy/ECDSA known_hosts ordering), `50732448623` (deploy-sha
  mismatch; `production`-environment PATCH silently no-ops → use integer
  `environment_ids` + `--input`) — per [./02-verification-evidence.md](./02-verification-evidence.md)
  §5; at receipt time all three run IDs return **404 from the Actions API**, so their
  per-run state is **UNVERIFIED from here** (no production container was ever reached
  by them; their failure surfaces are the recorded lesson set).
- **Stage 1 — restore-floor run 50757838594: `success`** — LIVE (run API);
  inputs read from the run log — LIVE:
  `existing_backend_digest=sha256:5a308ae6…` / `existing_frontend_digest=sha256:9f1262d5…`
  (the qualified floor pair) and
  `expected_rollback_backend_digest=sha256:5043897b…` /
  `expected_rollback_frontend_digest=sha256:def9e48b…` (the incumbent pair). The
  guarded `Restore qualified floor images` job succeeded; deploy job skipped as
  designed for this mode. Host verified on the floor pair during the window
  (operator) with public read-backs at receipt confirming continuity (§4).
- **Stage 2 — paired promotion run 50774858119: `success` at JOB LEVEL**
  (`Production deploy + verification` conclusion `success`, asserted per the standing
  lesson that run status alone can hide skips) — LIVE (run + job API);
  inputs read from the run log — LIVE:
  `existing_*=` candidate pair (`bfaf43ce`/`bbf8dbe7`),
  `expected_rollback_*=` floor pair (`5a308ae6`/`9f1262d5`),
  `reuse_qualification=true`,
  `deploy_confirmation=DEPLOY-10701d4fa2b8ff3409d4c49a61851673551b8050` (full SHA).
- **Environment approval** via the run-level pending-deployments approval path —
  **OPERATOR-RECORDED**; corroborated LIVE by the `production`-environment deployment
  record for `10701d4f` created `2026-12-21T10:12:55Z` and by the deploy job's
  success (approval is a hard precondition of that job completing).

## 4. Post-deploy runtime verification (all re-read live today)

| Check | Result |
|---|---|
| `https://api.easymod.tech/version` | LIVE — `gitSha=10701d4fa2b8…`, buildTime 2026-12-21T07:09:06Z, startedAt 10:22:09Z (post-cutover boot), migrations `count=92`, latest `20261216_001_invoice_subscription_nullable` |
| `https://api.easymod.tech/health/ready` | LIVE — HTTP 200, `database: connected`, `redis: connected` (all six redis facets `ready`), commit `10701d4f…` |
| Host containers | LIVE (`docker ps`) — backend `bfaf43ced3bd…`, **worker `bfaf43ced3bd…` (aligned)**, frontend `bbf8dbe79df9…`; growth carried `9c904dc2afe0…` |
| FE asset identity | LIVE — public `https://app.easymod.tech/` index references `assets/index-ZreFHtfJ.js`, identical to the reference inside the container's `/usr/share/nginx/html/index.html` |
| Candidate chunk copy | LIVE — `assets/index-CDa4H1Sg.js` publicly serves HTTP 200 (640 209 B) and contains EN `Chat Settings` and BN `চ্যাট সেটিংস` |

**Verdict: DEPLOYED_AND_RUNTIME_VERIFIED** for the navigation/copy surfaces shipped by
this release (rail group, account-menu row, hub, Profile, Storefront card reachable
state, EN+BN copy). **Authenticated route renders themselves are mock-only proven**
(locally and in the CI lane); live browser UAT of those routes is deferred to the
founder.

## 5. Window closure

- **Deploy gate:** closed out by delete-then-POST-false; LIVE read-back —
  `PRODUCTION_DEPLOY_ENABLED` = `false`, `updated_at 2026-12-21T10:24:38Z`. The gate
  is OFF (fail-closed); the guarded deploy path skips unless it is explicitly `true`.
- **Lease released:** host `deploy.lock` is 0-byte (no owner token) at receipt time — LIVE.
- **Rollback manifests:** `/opt/easymod/.cutover-rollback/50757838594-1` and
  `…/50774858119-1` both present on the host (the stage-2 dir carries the
  pre-cutover `.env.prod`/`Caddyfile` snapshot + `candidate/` set) — LIVE.
- **ghcr host logout:** the operator's user-token login was removed; LIVE-confirmed
  no `ghcr.io` auth entry remains in the host root docker config. CI mints its own
  per-run installation tokens — no standing credential is needed on the host.

## 6. Test totals (record + cross-checks)

From [./02-verification-evidence.md](./02-verification-evidence.md) (authoritative
local records at head `49c52007`), with CI cross-verification today:

| Lane | Count |
|---|---|
| Frontend unit | **2240 passed** (145 files) |
| Frontend e2e (CI lane) | **293** — CI at final head 291 + 2 retry-passed, 0 failed (LIVE); locally 275 + 18 mission additions = 293 |
| Backend security | **1067 passed** (98 files) |
| Backend integration | **58 suites** (22 full-suite failures are the proven pre-existing container-parity class, `e1e079a5`, + 4 Redis-URL config class — see doc 02 §1) |
| meta:e2e | **115 passed** (21 files) |
| verify:claims | **PASS** (313 surfaces; the 402/404/401 route matrix is the honest production posture) |
| tsc | **delta 0** vs baseline `e1e079a5` |
| eslint | **not run on host** at sign-off — CI lanes are authoritative |

## 7. Artifact update shipped by this receipt

The two business-info AFTER shots flagged stale in doc 02 §2 (they predated
`b7a0ac0e`'s placeholder-copy strip) were **re-shot on the current main-tip source**
using the retained capture recipe
([./artifacts/after-capture.spec.ts](./artifacts/after-capture.spec.ts),
dev-server lane, `PLAYWRIGHT_PORT=4287`, tall 1440×1700 viewport,
`unexpected: []` recorded for both locales):

- `manage-shop-business-info-en-desktop.png`: `18a84e64011e…` → `c13a1d5ffea6…`
- `manage-shop-business-info-bn-desktop.png`: `1d1dd5b71084…` → `4477f372a718…`

Both verified IHDR 1440×1700. These lines **supersede the byte records for these two
files** in doc 02 §2; every other artifact hash there still matches the tree.

## 8. Residual limitations and handoffs

- **M06 color-for-size stays PARTIAL** on `main` — an independent open mission;
  follow-up **FU-M06-02 remains open**. Nothing in this window touched it.
- **Mock/stub ceilings:** all route-render proof here is mock-only; **live Graph /
  real Meta connectivity is UNVERIFIED** by this mission (unchanged posture from the
  baseline docs).
- **Meta appendix ([./03-meta-readiness-appendix.md](./03-meta-readiness-appendix.md)):**
  `business_management` = **HOLD**; `pages_read_engagement` = **NOT JUSTIFIED**; the
  eight §C.3 dashboard rows are **UNVERIFIED**; the §C.3-baseline one-permission
  comparison design is **NOT YET RUN** (founder-side); **nothing was submitted** to
  Meta and submission remains a founder-owned act.
- **Founder UAT + PILOT_GO outstanding** (PILOT_GO is never claimed by this receipt).
- **Deferred final-review minors** (accepted, not blocking; carried forward):
  - the back/forward **zero-write pin is now ADDED** (`81d91444`) — closed here;
  - same-tab double-GET comment cleanup pending;
  - view-store raw `<a>` full-reload stays by design choice;
  - `text-amber-800` palette nuance;
  - raw-shape envelope tightening note;
  - `status:'unpublished'` shape nuance;
  - ≤14-day boundary + hard-coded "14 days" copy interpolation;
  - Task-1 doc minors;
  - parked `routes.ts:79-87` citation from review;
  - the two stale business-info after-shots — **resolved by §7 above**;
  - `docs/testing/META_E2E_TEST_SETUP.md:225` left unedited (reviewer-path doc still
    carries the pre-consolidation table row context).
- **Latent (unreachable):** SSE shop-scoping is non-reactive across in-session tenant
  switches; inert until a shop-switcher UI ships.

## 9. Supersession pointer and invariants

- Navigation supersessions (P11/A0 bot deep-link; hub tile split; rail placement) are
  recorded in [./01-supersession-and-navigation.md](./01-supersession-and-navigation.md)
  — that doc stays authoritative; this receipt adds no new supersessions.
- **Production automation is unchanged:** the merged diff touches no flag or mode
  configuration (AI mode flags untouched; `AUTO` not enabled) — LIVE (diff file
  inspection: the only backend source change is the `ai_settings` setup-CTA `href`
  rewrite in `setup-status.service.js`; the `ci-cd.yml` change adds the three mission
  e2e spec paths only).
- **Meta submission untouched. Founder testing deferred. Founder acceptance pending.
  Pilot launch undecided.**
