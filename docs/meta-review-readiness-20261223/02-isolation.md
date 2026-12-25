# 02 — TestApp isolation: checklist, bindings, verifier and rollback

## 2026-12-23 revised-mission addendum

- **Existing TestApp (do not create another):** `saas-easymod - TestApp`, app ID `4064125980563451`; latest supplied review status `NO_SUBMISSION`, privilege inventory empty, Business Verification not passed (historical evidence 2026-12-10: dev_mode, no redirect/deauth/webhooks). It is an existing asset; no new Meta application is authorized.
- **Re-run validation:** `node EasyMod-backend/scripts/meta-testapp-isolation-preflight.js --manifest docs/meta-portfolio-onboarding-20261221/fixtures/testapp-isolation.synthetic.json --mode synthetic` → PASS (0 failed checks) on 2026-12-23. This remains **synthetic fixture validation only**; live environment readiness is **NOT_VERIFIED** and no live verifier was executed (no isolated stack/credentials/authorized manifest).
- **Prerequisites to provision:** dedicated non-production HTTPS web/API origins, separate TestApp credentials, separate Login Configurations (A/B/C server-side config IDs; never runtime scopes), isolated PostgreSQL and Redis (six distinct DBs or dedicated instance), isolated storage and job execution, dedicated synthetic merchant data, authorized test Business Portfolio and Pages, secure credential injection, exact OAuth/webhook callback routes, explicit Graph API version, and test roles/asset assignments. Never copy production credentials, merchant records or customer conversations into TestApp.
- **Graph version:** source default remains `v22.0`; historical provider evidence reports `latest_platform_version: v27.0`, `deprecations: []` (2026-12-10). The versioning/changelog page returned HTTP 400 here; no current deprecation schedule is invented. Pin an explicit supported version in the isolated TestApp manifest (proposed `v27.0`) after verifying current docs; changing the production default requires approval and a separate validated change.
- **Live execution rule:** run the bounded verifier only after isolation and execution authorization are established; do not manufacture live results using mocks. The synthetic PASS and unit tests in this packet are labelled separately from provider-observed results.
- The full 20-item checklist below remains the working checklist, with checklist counts updated only from real isolated-environment evidence; see `08-evidence-register.md` R37 and `14-founder-handoff.md`.

**Checked (original):** 2026-12-22 23:45 UTC / 2026-12-23 05:45 Asia/Dhaka
**Branch:** fix work is merged in PR [#442](https://github.com/mr3826/easymoderator/pull/442) (merge commit `a66fa1cc284c5bb59f67251c9b82a8df08ef040f`; final merged main `b443c058`). **No live isolation was deployed or verified.**

## Offline preflight (synthetic manifest only)

- Command: `node EasyMod-backend/scripts/meta-testapp-isolation-preflight.js --manifest docs/meta-portfolio-onboarding-20261221/fixtures/testapp-isolation.synthetic.json --mode synthetic`
- Result: local readiness **PASS** (0 failed checks), live environment readiness **NOT_VERIFIED**. All 20 checklist rows are marked `verified` **in the synthetic manifest only**; this proves the fixture is internally complete and redacted, not that any host exists.
- **#437 review finding r5022736067 (trailing DNS dot):** reproduced red→green. On `origin/main` the preflight accepted a manifest with `https://app.easymod.tech.`, `https://api.easymod.tech.`, trailing-dot callback/webhook/allowlists (result `safe: true`). PR #442's fixed preflight rejects it (`safe: false`) and returns `WEB_ORIGIN_INVALID`, `API_ORIGIN_INVALID`, `MARKETING_ORIGIN_INVALID`, `CALLBACK_ORIGIN_INVALID`, `WEBHOOK_ROUTE_MISMATCH`, `REDIRECT_ALLOWLIST_NOT_EXACT`, `CORS_ALLOWLIST_NOT_EXACT`.
- Additional hardening in #442: trailing-dot/mixed-case/ambiguous synthetic hosts rejected; invalid `--mode` exits 2 instead of silently using synthetic; non-`isolated-testapp` `environment` rejected; conflicting identity/boundary claims rejected; live mode rejects synthetic evidence references.
- Redaction: formatted failures contain field paths/codes only — no hostnames, secrets or identifiers. `--mode live` still validates evidence references offline and cannot prove live infrastructure.

## Separate bounded live verifier (PR #442)

`EasyMod-backend/scripts/meta-testapp-live-verifier.js` is the separate, explicitly-confirmed, read-only check for the 20 items:

- Requires `--confirm-live`; without it exits 2 and performs no network call. It first runs the live preflight; any manifest failure (production/trailing-dot host, shared resources, synthetic evidence, missing live refs) returns `INVALID_MANIFEST` before any probe.
- Network probes use exact isolated hosts from the validated manifest only, no redirects, 5s timeouts: DNS+TLS SAN/trust check for web/API hosts; `GET /` on web; `GET /api/version` on API; `GET /channels/oauth-callback` expecting 200; `GET /webhooks/meta` with an invalid verify token expecting 400/401/403; unsigned `POST /webhooks/meta` expecting 400/401/403. Failures are sanitized codes (no URLs/error text).
- Runtime bindings derive from an explicit env object and output only DB numbers, presence booleans and host classes — no hosts, passwords, tokens, app IDs or login config IDs.
- Items that cannot be proven by a local probe stay `manual-review` (`oauthStateStore`, `sessionSigning`, `appIdentity`, `credentials`, `workers`, `storage`, `outboundDestinations`, `testEventIsolation`); **`liveEnvironmentReadiness` is always `NOT_VERIFIED`** because T-01..T-11 live and private evidence review are still required. A bounded pass is never a GO.

### Checklist coverage map

| # | Item | Offline/synthetic state | Live verifier check | Live state |
|---|---|---|---|---|
| 1 | `dnsTlsOwnership` | verified (fixture) | DNS lookup + TLS cert trust/SAN on exact web & API hosts | NOT VERIFIED |
| 2 | `webHostOwnership` | verified (fixture) | TLS + `GET /` 200 on exact isolated web origin | NOT VERIFIED |
| 3 | `apiHostOwnership` | verified (fixture) | TLS + `GET /api/version` 200 on exact isolated API origin | NOT VERIFIED |
| 4 | `routing` | verified (fixture) | Callback 200 + webhook invalid-token/unsigned POST rejection | NOT VERIFIED |
| 5 | `callbackRouteOwnership` | verified (fixture) | Exact `GET /channels/oauth-callback` 200 | NOT VERIFIED |
| 6 | `webhookRouteOwnership` | verified (fixture) | Exact `/webhooks/meta` rejects invalid token + unsigned POST | NOT VERIFIED |
| 7 | `oauthStateStore` | verified (fixture) | Redis configured + state-store evidence reviewed privately | NOT VERIFIED |
| 8 | `cookieDomain` | verified (fixture) | `COOKIE_DOMAIN` must be unset (host-only cookie) | NOT VERIFIED |
| 9 | `sessionSigning` | verified (fixture) | `SESSION_SECRET` present + key isolation evidence reviewed privately | NOT VERIFIED |
| 10 | `appIdentity` | verified (fixture) | `META_APP_ID`/secret present + distinct TestApp identity reviewed privately | NOT VERIFIED |
| 11 | `graphVersion` | verified (fixture) | Fixed `META_GRAPH_API_VERSION` equals manifest version | NOT VERIFIED |
| 12 | `loginConfiguration` | verified (fixture) | Standard + portfolio configs numeric, present, distinct | NOT VERIFIED |
| 13 | `credentials` | verified (fixture) | Secret presence + injection-path evidence reviewed privately | NOT VERIFIED |
| 14 | `postgresql` | verified (fixture) | `DATABASE_URL` disposable name equals manifest DB + ownership review | NOT VERIFIED |
| 15 | `redis` | verified (fixture) | Six distinct DB bindings, no queue/SSE overlap, manifest DB mapping true | NOT VERIFIED |
| 16 | `queues` | verified (fixture) | Queue DB separate from SSE + dedicated/namespaced queue manifest claim | NOT VERIFIED |
| 17 | `workers` | verified (fixture) | Manual private evidence review required | NOT VERIFIED |
| 18 | `storage` | verified (fixture) | Manual private evidence review required | NOT VERIFIED |
| 19 | `outboundDestinations` | verified (fixture) | Manual private evidence review required | NOT VERIFIED |
| 20 | `testEventIsolation` | verified (fixture) | Manual private evidence review required | NOT VERIFIED |

## Runtime binding analysis (reported DB3 overlap)

**Before PR #442 (current `main`):**

- `EasyMod-backend/src/config/redis.js`: session `REDIS_SESSION_DB` (default 0), cache 1, rate limit 2, **legacy hardcoded DB 0**, **SSE pub/sub hardcoded DB 3** (ignored `REDIS_SSE_DB` and `REDIS_LEGACY_DB`).
- `EasyMod-backend/src/jobs/message-queue.js`: `Number(process.env.REDIS_QUEUE_DB || 3)` — default **DB 3**, and `REDIS_QUEUE_DB=0` collapsed back to 3.
- `EasyMod-backend/src/middleware/session.middleware.js`: used a separate `getRedisClient()` on raw `REDIS_URL` (DB from URL, default **DB 0**) — ignored `REDIS_SESSION_DB`.
- Therefore **queue and SSE overlapped on DB 3** by default even though the integration wrapper claimed DB 13/15; the worker/session/SSE bindings could not be independently configured as claimed. Redis key namespaces differ (`bull:*` vs SSE keys), but a shared logical DB blocks clean per-subsystem teardown/flush isolation and contradicts the checklist claim. **This was a real configuration gap, not just a documentation issue.**

**After PR #442:**

- Reads `REDIS_LEGACY_DB` (default 0) and `REDIS_SSE_DB` (default 3) in `config/redis.js`; honors `REDIS_QUEUE_DB=0`; session middleware uses the `REDIS_SESSION_DB` client when real, falling back only for memory fallback. **Defaults are unchanged** (session 0, cache 1, rateLimit 2, legacy 0, queue 3, SSE 3), so production behavior is preserved until an isolated environment sets distinct DBs.
- `deriveRuntimeBindings()` (live verifier) reports per-binding DB, invalid values, overlap pairs and `queueSseOverlap`; unit tests assert default overlap detection and that an isolated env with DBs 10–15 yields zero overlaps. The verifier flags `redis`/`queues` conflicting when env overlaps or the manifest claims `dbMappingVerified` while env overlaps.
- Required for the TestApp environment: **six distinct DBs** (e.g. session 10, cache 11, rate limit 12, queue 13, legacy 14, SSE 15) on a dedicated Redis instance, or a separately provisioned Redis for each subsystem; never a different DB number on production Redis. Verify `REDIS_URL` ownership by redacted derivation; no production key/queue consumption.

## Other isolation prerequisites (NOT VERIFIED LIVE)

- Exact dedicated non-production web/API/marketing origins with TLS ownership, callback `/channels/oauth-callback`, API webhook `/webhooks/meta` → internal `/api/webhooks/meta`; `META_OAUTH_REDIRECT_URI` and allowlist exact; `CORS_ORIGINS` exact; callback route path exact; public webhook route canonical.
- TestApp roles/testers, scoped business assignment, one eligible Page plus where possible a second owned Page without direct tasks; dedicated consented test assets. Never copy production credentials/settings.
- Separate app identity and distinct standard/portfolio Login Configurations; fixed Graph version `v22.0` (per brief; effective runtime values **UNKNOWN**).
- Isolated PostgreSQL database, queues/workers, dedicated storage, outbound destination fencing (no production sends/webhooks/AI), secret injection (secret manager; not args/logs), host-only cookies (`COOKIE_DOMAIN` unset), session signing secret, OAuth state single-use Redis, webhook signature rejection before side effects.
- Production flags `META_PORTFOLIO_DISCOVERY_ENABLED=false`, `META_HISTORY_IMPORT_ENABLED=false` in normal production (Page post reference and history preview removed; `META_HISTORY_PREVIEW_ENABLED`/`META_PAGE_POST_REFERENCE_ENABLED` removed from code/renderer). Effective production runtime booleans are **UNKNOWN**; public health/defaults cannot prove them. No public diagnostics endpoint was added.

## Synthetic/offline verification commands (no production traffic)

- `node EasyMod-backend/scripts/meta-testapp-isolation-preflight.js --manifest docs/meta-portfolio-onboarding-20261221/fixtures/testapp-isolation.synthetic.json --mode synthetic` → PASS (synthetic); live NOT_VERIFIED.
- `node EasyMod-backend/scripts/meta-testapp-live-verifier.js --manifest docs/meta-portfolio-onboarding-20261221/fixtures/testapp-isolation.synthetic.json` → exit 2 refusal without `--confirm-live`.
- `node EasyMod-backend/scripts/meta-testapp-live-verifier.js --manifest docs/meta-portfolio-onboarding-20261221/fixtures/testapp-isolation.synthetic.json --confirm-live` → `INVALID_MANIFEST`, exit 1; zero network probes.
- Jest suites (PR #442): preflight + live verifier + Redis binding tests — 3 suites / 37 tests; Meta lane 19 suites / 405 tests locally; CI PR #442 backend integration passed. (See `07-verification.md` for current CI status.)

## Rollback / cleanup

- Revert PR #442 for code rollback; defaults keep production Redis bindings unchanged (session 0, cache 1, rate limit 2, legacy 0, queue 3, SSE 3) and session uses the same URL/DB0 when `REDIS_SESSION_DB` is unset.
- No live resources, DNS records, credentials, Dashboard settings or production gates were changed in this mission; nothing to tear down live. Any later TestApp stack must be torn down per its runbook (containers, volumes, test assets, roles, webhook subscriptions) with an owner and expiry before submission.
- Local disposable Docker stacks started for targeted integration testing were removed with `docker compose down -v --remove-orphans`; the main worktree `D:\easymod\easy-moderator` (pre-existing dirty state) was preserved untouched.
