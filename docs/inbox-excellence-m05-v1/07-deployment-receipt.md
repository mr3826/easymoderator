# M05 — Production Deployment Receipt

**Mission:** `M05_INBOX_CONVERSATIONAL_COMMERCE_EXCELLENCE`
**Authority:** ADR-0017 Standing Autonomous Deployment Authority
**Verdict:** `M05_INBOX_DEPLOYED_RUNTIME_VERIFIED_FOUNDER_REVIEW_READY` (founder review pending; no `PILOT_GO`)
**Deployed at:** 2026-12-19T00:07:23Z → containers healthy 2026-12-19T00:14:24Z · receipt completed 2026-12-19T00:25Z

## Release Contract

- **PRs merged to `main`:**
  - `#404` `feat/inbox-excellence-m05-20261218` — head `2dfcb935`, merged 2026-12-18T22:09:42Z as `a4074e255dd0202d1420ee2594f02047b1b9eb83`
  - `#406` `fix/m05-regenerate-draft-grounding-20261218` — head `e805a658`, merged 2026-12-18T23:22:27Z as `a9cd02268a7edcc6f57126ddd7142f0fab7a89a8`
- **PR gates on exact PR heads:** `PR Merge Gate` + `Security Scan` — `success` on both `2dfcb935` and `e805a658`
- **Merged `main` SHA deployed:** `a9cd02268a7edcc6f57126ddd7142f0fab7a89a8` (`a9cd0226`)
- **Main qualification run (exact SHA):** [50411280735](https://github.com/mr3826/easymoderator/actions/runs/50411280735) — `success` (Quality fast, Backend integration PG+Redis, Meta-shaped E2E, Frontend Playwright mock-only, Deployment configuration dry run, Build & publish immutable images, Record candidate qualification)
- **Qualified Reader Floor (unchanged, restored in Stage 1):**
  - Backend: `sha256:5a308ae6597adbd6e2c68d2bd6c465055d34b167901993d208076cfbc66b5fbb`
  - Frontend: `sha256:9f1262d5c3dab6e40ab4a92fd0cce9bfca3ba141b5263e4966e2cf9c5ff61213`
- **Candidate Immutable Digests (arm64, running post-promotion, OCI revision label `a9cd02268a7edcc6f57126ddd7142f0fab7a89a8`):**
  - Backend + Worker: `sha256:829ff0e4688bb733c368f782ed33a8698852f236664f61d8b9854ac6d79141d2`
  - Frontend: `sha256:acf6dfd62731e1afbed6aa22a475073e160c7606eea8ac6a072a95581303791b`
- **Exclusive Lease Owner:** `m05-inbox-window` (`/opt/easymod/.deploy-lease.json`, claimed 2026-12-18T22:40:06Z against candidate, released — file absent at receipt time)
- **Stage 1 (`restore-floor`):** [Run 50413426230](https://github.com/mr3826/easymoderator/actions/runs/50413426230) → Deployment `8677809309` (2026-12-18T23:54:09Z) — `success`; host confirmed on floor digests before promotion
- **Stage 2 (`target=all`, `DEPLOY-a9cd02268a7edcc6f57126ddd7142f0fab7a89a8`):** [Run 50414201018](https://github.com/mr3826/easymoderator/actions/runs/50414201018) → Deployment `8678001110` (2026-12-19T00:07:23Z) — `success` incl. `Production deploy + verification`; cutover rollback snapshot `/opt/easymod/.cutover-rollback/50414201018-1`
- **Gate Read-Back (`PRODUCTION_DEPLOY_ENABLED`):** `false` (repo Actions variable, re-verified via API at receipt time)
- **Migrations:** zero new M05 migrations; production count preserved at `92`, latest `20261216_001_invoice_subscription_nullable`

## Runtime Verification Matrix (production, post-deploy)

| Check | Result | Evidence |
|---|---|---|
| `/api/version` `gitShortSha` & migrations count | **PASS** | `gitSha=a9cd0226…`, `buildTime=2026-12-18T23:31:09Z`, migrations `92` / `20261216_001_invoice_subscription_nullable` |
| Running container digests & OCI revision label | **PASS** | backend/worker `829ff0e4…`, frontend `acf6dfd6…`, all labelled `a9cd02268a…`, `running` since 2026-12-19T00:14:21Z |
| `/health/ready` & `https://app.easymod.tech/inbox` `200` | **PASS** | `status=ready`, database `connected`, all six Redis clients `ready`; app `/inbox` HTTP `200` |
| `WEB_SESSIONS_ENABLED=true` & `TOTP_ENCRYPTION_KEY` count=1 (never printed) | **PASS** | env line count `1` (value never echoed) |
| Post-deploy `ERROR`/`FATAL` logs & `AUTH-20` warnings == `0` | **PASS** | `ERROR=0 FATAL=0 AUTH-20=0` on backend, worker and frontend since 00:14Z; only WARN-level entries are the fail-closed probes below (401/404/409) plus one external crawler `/api/` 404 |
| Unauthenticated `401` walls & M12 `easystyle` continuity (`200`/`404`) | **PASS** | `/api/conversation`, `/api/auth/me`, `/api/order/counts`, `/api/inbox/actions` all `401`; `/api/storefront/public/easystyle` `200`, `…/easystyle/handoff` `200`, unknown slug `404`, SPA `/s/easystyle` `200` |
| Authenticated review-shop synthetic journey (`m05-*`, shop `ea7f0b95`, real ADR-0016 web session, token never printed) | **PASS** | Core reads `200` incl. `?needs_reply=true` and Bengali-digit search; `search=০১৭৯৯৯৯০৫০৫` hit `true`; superseded-draft approve rejected `409` with persisted `DISMISSED` + `held_reason=newer_customer_message`; `POST /drafts/regenerate` `201` → `DRAFT_READY` (draft-only, never sent); HITL takeover `200` → pending candidate `HELD`; voice transcribe `409 FEATURE_DISABLED` (config: model `gemini-2.5-flash`, claim `available=false`, enabled `false`); storefront handoff-ref `201` → `?ctx=` `200`, invalid `ctx` fallback `200`; CSRF cookie session `200` |
| Live headless Chromium check on `https://app.easymod.tech/inbox` | **PASS** | HTTP `200`, unauthenticated redirect to `/signin`, Bangla page title (`EasyModerator অ্যাকাউন্টে প্রবেশ`), login form rendered, single console error = expected `401` auth wall |
| Fixture cleanup & baseline review-shop posture restored | **PASS** | `fixtureCleaned=true`, `sessionCleaned=true`, `leftoverConversations=0`; lease file absent; deploy gate `false` |

## Honest Boundaries

- `GET /api/inbox/actions` returns `409` on the review shop because the `action_queue` pilot flag is intentionally off there; bucket-dedup correctness is proven by unit/integration suites (`05-verification-and-ci.md`), not production.
- Provider-backed Meta sends were **not** exercised against production; the synthetic journey is non-Meta (`webchat`) by design. Echo/outbox behavior remains ADR-0004-authoritative and is proven by Meta-shaped CI (`run 50411280735`).
- Known polish item: the supersession `409` response body surfaces machine-readable `code=INTERNAL_ERROR` instead of `DRAFT_SUPERSEDED` because `globalErrorHandler` (`EasyMod-backend/src/utils/AppError.js:103`) wraps the plain `Error` thrown at `conversation.service.js:1629`. Status code, message, persisted state (`DISMISSED` + `newer_customer_message`) and UI behavior are all correct; recorded for M06 error-code cleanup.

## Authenticated Founder Review URLs

- Inbox workbench: `https://app.easymod.tech/inbox` (review shop `ea7f0b95-4e21-5c98-9c64-f850a47fcd84`, `merchant@easymod.tech`)
- Orders (M08): `https://app.easymod.tech/orders` · Customers/Opportunities (M09): `https://app.easymod.tech/customers` · Storefront: `https://app.easymod.tech/s/easystyle`
