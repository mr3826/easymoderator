# 16 — Isolated reviewer environment: setup steps and synthetic seed

**Status (2026-12-24):** **PREPARED, NOT DEPLOYED, NOT RUN.** These are repository-side setup instructions for an authorized operator. No live host, credential, Meta setting or production flag was changed by the repo-side PR. Live readiness remains **NOT_VERIFIED** and `META_REVIEW_BLOCKED`.

**Boundary:** this environment is for the existing **TestApp** `saas-easymod - TestApp` (`4064125980563451`) only. Never point it at production hosts, credentials, PostgreSQL/Redis, storage, merchant records or customer conversations. The parent app (`2040799330176198`) is used only for the qualifying API-testing calls in founder handoff step 3, not for this reviewer stack.

## 1. Prerequisites (owner: operator/founder)

- **Origins and routing** per `02-isolation.md`: dedicated non-production HTTPS web + API origins (for example `review-app.<isolated-domain>` and `review-api.<isolated-domain>` — do not use `app.easymod.tech` / `api.easymod.tech`), exact callback path `/channels/oauth-callback`, API webhook path `/webhooks/meta` → internal `/api/webhooks/meta` and GDPR paths `/webhooks/meta/data-deletion` and `/webhooks/meta/deauthorize`; `CORS_ORIGINS` and redirect allowlist exact; `COOKIE_DOMAIN` unset.
- **Stores:** isolated PostgreSQL database (example name `easymod_review`, **never** `easymod_prod`, `easymod_production` or `easymod`); dedicated Redis with six distinct logical DBs (e.g. session 10, cache 11, rate limit 12, legacy 14, queue 13, SSE 15) or a dedicated instance; dedicated object storage and worker namespace.
- **Secrets:** injected privately through the isolated secret store — `META_APP_ID`/`META_APP_SECRET` of the TestApp, `META_WEBHOOK_VERIFY_TOKEN`, `SESSION_SECRET`, `JWT_*`, database/Redis URLs, AI/embedding providers for the synthetic seed, and `META_REVIEW_MERCHANT_PASSWORD` (new random value; never in Git/chat/recordings). Do not reuse any credential from the September review PDF.
- **Test assets (founder handoff step 2):** dedicated test Business Portfolio, one eligible test Page (tasks `MESSAGING` + `MANAGE`) and optionally a second owned Page without direct tasks; app-role test user with business/Page roles.
- **Login Configurations (founder handoff step 4):** standard configuration ID in `META_LOGIN_CONFIG_ID`; a **distinct** portfolio configuration ID in `META_LOGIN_CONFIG_ID_PORTFOLIO` granting `pages_show_list`, `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`, `business_management`. Permissions come only from the server-side `config_id`; never add a runtime `scope` parameter.
- **Graph version:** pin an explicit `META_GRAPH_API_VERSION` (proposed `v27.0` after verifying current Meta docs; production default remains unchanged).

## 2. Reviewer environment variables

Set these in the isolated deployment (and nowhere else):

| Variable | Value for the reviewer environment |
|---|---|
| `NODE_ENV` | `production` (isolated deployment) or the stack's normal mode; never use production DB/Redis |
| `META_APP_ID` / `META_APP_SECRET` | TestApp `4064125980563451` credentials (injected privately) |
| `META_LOGIN_CONFIG_ID` | standard Login Configuration id |
| `META_LOGIN_CONFIG_ID_PORTFOLIO` | distinct portfolio Login Configuration id |
| `META_PORTFOLIO_DISCOVERY_ENABLED` | `true` |
| `META_PAGE_POST_REFERENCE_ENABLED` | `true` **only** if the isolated flow must show the read-only Page posts panel for `pages_read_engagement` evidence; otherwise `false` |
| `META_HISTORY_PREVIEW_ENABLED` | `false` |
| `META_USER_PROFILE_ENABLED` | `false` |
| `META_GRAPH_API_VERSION` | explicit pinned version, e.g. `v27.0` |
| `DATABASE_URL` | isolated database named as `META_REVIEW_EXPECTED_DB_NAME` (e.g. `easymod_review`) |
| `REDIS_*` | six distinct DBs as in `02-isolation.md` |
| `COOKIE_DOMAIN` | unset (host-only cookies) |

Production remains unchanged: `META_PORTFOLIO_DISCOVERY_ENABLED=false`, `META_PAGE_POST_REFERENCE_ENABLED=false`, `META_HISTORY_PREVIEW_ENABLED=false`, production portfolio config id empty (documented defaults; effective production values are operator-owned).

## 3. Deploy and migrate (owner: operator)

1. After the review PR is merged, build images from that merge SHA (or the reviewed head if the operator's pipeline supports it) — record the build SHA.
2. Deploy the isolated stack (containers or a dedicated namespace) with the variables above; terminate TLS on the isolated hosts.
3. Run the backend migrations against the isolated database only: `npm run migrate --workspace=easymod-backend` (or the deployment's migration entrypoint).
4. Verify `GET <review-api-origin>/api/version` returns 200 and `GET <review-web-origin>/channels/oauth-callback` is reachable; confirm `/webhooks/meta` rejects an invalid verify token and an unsigned POST.

## 4. Synthetic seed (no production data, no auth bypass)

The seed reuses the deterministic `runMetaReviewMerchantSeed` fixture with explicit isolation guards in `EasyMod-backend/scripts/seed-review-environment.js`:

- Refuses to run unless `META_REVIEW_ENVIRONMENT=isolated`;
- Requires `META_REVIEW_SEED_CONFIRMATION=ISOLATED-REVIEW-SEED`;
- Requires `META_REVIEW_EXPECTED_DB_NAME` (rejects `easymod_prod`, `easymod_production`, `easymod`) and verifies `SELECT current_database()` matches it before seeding;
- Requires `META_REVIEW_MERCHANT_PASSWORD` (no default; never printed).

Run inside the isolated backend container/namespace (with the isolated env loaded) from the repo root:

```bash
META_REVIEW_ENVIRONMENT=isolated \
META_REVIEW_SEED_CONFIRMATION=ISOLATED-REVIEW-SEED \
META_REVIEW_EXPECTED_DB_NAME=easymod_review \
META_REVIEW_MERCHANT_PASSWORD='<private value from secret store>' \
node EasyMod-backend/scripts/seed-review-environment.js
```

What it creates (synthetic only): one review merchant account (synthetic email, password hashed with the normal bcrypt flow), one tenant/business, one shop with deterministic settings, an active subscription fixture, and five deterministic application-owned products with generated images, indexed for mock AI grounding. It creates **no** Meta channel, **no** Meta tokens, **no** customer conversations, **no** external customer data and **no** auth bypass or special login route. Sign in through the normal browser login with the seeded email and the private password.

Expected output:

```
REVIEW_ENV_SEED=PASS
REVIEW_ENV_DATABASE=easymod_review
ACCOUNT_CREATED=YES|RECONCILED
BUSINESS_CREATED=YES|RECONCILED
PRODUCT_COUNT=5
META_PAGE_CONNECTED=NO
META_DATA_SEEDED=NO
AUTH_BYPASS=NO
```

Seed failure guard examples: wrong `META_REVIEW_ENVIRONMENT`, wrong confirmation, missing password or a production database name exits non-zero before any database write; a different current database name fails with `REVIEW_SEED_DB_MISMATCH`.

## 5. Capability and flow verification (before recording)

1. Sign in as the synthetic review merchant in a clean browser profile at the isolated web origin.
2. Confirm `GET <review-api-origin>/api/channels/meta/oauth/capabilities` returns `portfolioDiscoveryEnabled: true`, `portfolioReason: null`, and the intended `pagePostReferenceEnabled` boolean.
3. Confirm the ordinary connection screen shows the standard three-permission flow and the opt-in **“Find Pages in a Business Portfolio”** control (server gate on).
4. Rehearse `05-reviewer-steps.md` sections A, B (granted, denied, partial, no-business), and D (if the posts flag is on), then record per `06-recordings.md`. Never record tokens, app secrets, reviewer passwords, raw Login Configuration IDs or customer data.
5. Fill the rehearsal record in `05-reviewer-steps.md`; keep the environment and test assets alive through the review window with a named cleanup/expiry owner.

## 6. Teardown / cleanup (owner: operator, before expiry)

- Stop the isolated stack; delete its volumes/database/Redis/storage; remove test webhook subscriptions on the test Page/TestApp; revoke TestApp tokens issued for the review; retain only sanitized evidence records in the approved private store; never touch production resources or existing merchant connections.
