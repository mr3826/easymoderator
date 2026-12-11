# Deliverable C — Implementation & Verification Evidence (M01)

Branch `auth-pilot-readiness-m01` from `6b4561ce`. Environment for all "real" runs: local Windows host, Docker disposable stack (`docker-compose.test.yml`: Postgres 16-alpine tmpfs @127.0.0.1:55432, Redis 7-alpine @56379, per-suite logical DBs 10–15), Node v25.6.1 local / CI Node 20 authoritative. Test tokens generated at runtime; no merchant data touched; production never mutated.

## 1. Changed files by workstream

| Area | Files | Findings |
|---|---|---|
| Perimeter/middleware | `src/middleware/auth.middleware.js` | AUTH-01 (is_active parallel cache), AUTH-11 (subscription 402 gate + shared cached helper) |
| Web auth core | `src/modules/auth/auth.service.js` | AUTH-01/02/03/05/08/14/16/17 (enforcement, issueWebTokenPair, CAS+replay, signup honesty, reset consolidation, digest blacklist, consent persistence, lockout audit) |
| Web controller | `src/modules/auth/auth.controller.js` | AUTH-03 (conflict/reuse audits + alert), AUTH-17 (signin/signup/reset events, redaction) |
| JWT/util | `src/utils/jwt.util.js`, `src/utils/password.util.js`, `src/utils/auth-cookies.js` | AUTH-03 jti, AUTH-13 byte guard, AUTH-09 cookie derivation |
| Validators | `src/modules/auth/auth.validator.js`, `auth.constants.js` (new) | AUTH-13, AUTH-16 |
| Native | `src/modules/auth/native/native-auth.service.js` | AUTH-01 (signin shared resolver + refresh/2fa checks) — response SHAPES unchanged |
| TOTP | `src/modules/auth/totp.service.js`, `totp.controller.js` | AUTH-10 eng (claim+invalidation+password re-auth+audits), AUTH-20 (dedicated key chain + lazy migration), AUTH-01 (verify block), AUTH-04 (shop claim on 2FA refresh) |
| Sessions | `src/modules/auth/session.controller.js` | AUTH-02 (truthful revoke-all/others, honest list) |
| Admin | `src/modules/admin/{routes,controller,service}` | AUTH-01 user-status lever (superOnly, audited, fail-closed invalidation) |
| Webhooks | `src/middleware/webhook-signature.middleware.js` | AUTH-19 header-secret fallback removal |
| Frontend | `src/shared/lib/http/client.ts`, `features/auth/validation/{passwordPolicy,schemas}.ts`, `app/components/Signup.tsx`, `i18n/locales/public/{en,bn}.json` | AUTH-03 409-retry contract, AUTH-13 maxBytes parity (+BN), tests |
| Growth | `src/auth/GrowthAuthProvider.tsx` | AUTH-03 409-retry parity |
| Tests | new `auth-web-session.integration.test.js` (10 scenarios), `password.util.test.js`, `webhook-signature.middleware.test.js`, `refresh-conflict.test.ts`; extensions to auth.test/auth.security/totp suites/membership-lifecycle/auth-token-version/admin.authz | all |
| Scripts/docs | `scripts/auth-perf-baseline.js`, `docs/auth-pilot-readiness-v1/*` | AUTH-18, deliverables |

No database migrations. No new dependencies. No response-shape changes (native fixture guard green).

## 2. Acceptance matrix (mission §13)

| Scenario | Result | Environment | Evidence |
|---|---|---|---|
| Normal signup → consistent user/tenant/shop/membership/subscription | PASS | real PG/Redis | web-session integration (16/16) incl. consent row + audit |
| Interrupted/concurrent signup → recoverable, no duplicate provisioning, no false failure | PASS (unit repro of post-commit class) | jest units | AUTH-05 RED/GREEN |
| Valid and invalid signin | PASS | real stack + units | signin units, AUTH-17 tests |
| Suspended account: no signin/refresh/MFA-completion/continued access | PASS | real PG/Redis | AUTH-01 RED (defect) + GREEN 6/6 |
| Concurrent refresh — incl. A6-found stale-jar loser retry | PASS (one winner; ≤5 s grace keeps benign races revocation-free; out-of-grace theft replay ⇒ full revocation + audit) | real PG/Redis | AUTH-03 RED/GREEN + AUTH-25-26 RED/GREEN |
| Multi-device contract (Option B semantics incl. shop isolation) | PASS | real PG/Redis | AUTH-03/04 tests + logout-pinned semantics test |
| Logout and session revocation actually invalidate claimed credentials | PASS | real PG/Redis | AUTH-02 RED/GREEN (immediate kill, caller survival, 503 no-partial-claim) |
| Password reset: single use, prior creds invalid, fail-closed on store outage | PASS | units + lineage integration | AUTH-08 RED/GREEN |
| MFA challenge + replay; enable replay; disable password | PASS | jest units + native integration | AUTH-10 RED/GREEN, native-2fa suites unchanged |
| Cross-tenant request denial | PASS (existing suites re-run) | real stack | membership-lifecycle, tenant-scope security suites in gate logs |
| Membership/role revocation | PASS | real stack | membership-lifecycle 7/7 re-run at branch |
| Redis failure: no silent degradation of critical guarantees | PASS by matrix (below §3) | suites + reasoning | §3 |
| Cookie/CSRF/CORS boundaries intact | PASS | existing suites in gate (csrf, route-perimeter) | gate-security-full |
| Bangla/English + mobile journey (byte boundary, parity) | PASS | units, i18n coverage test | AUTH-13 suites |
| Shared native/Growth contracts no-regression | PASS | native integration 38/38+44/44; growth 157/157; fixture guard green | gate logs |
| Meta/storefront boundaries preserved | PASS (untouched paths + existing suites) | gate logs | route-perimeter, meta suites |
| Performance baseline exists | PASS | disposable stack | C-verification/perf-baseline.{json,md} |

## 2b. AUTH-18 performance baseline (disposable stack, branch head; `C-verification/perf-baseline.json`)

| Measurement | p50 | p95 | Notes |
|---|---|---|---|
| bcryptjs hash, 12 rounds (real signup cost) | 362 ms | 464 ms | pure-JS; dominates signup |
| bcryptjs compare, 12 rounds (real login cost) | 341 ms | 417 ms | per login, blocking |
| Signup end-to-end (real cost-12 hashing) | 418 ms | 679 ms | n=20 |
| Signin end-to-end (fixture hash cost 4 — see caveat) | 33 ms | 45 ms | n=50 |
| Refresh (CAS rotation + 2 sign) | 24 ms | 30 ms | n=50 |
| 10 concurrent signins | wall 165 ms; event-loop delay mean 14.6 ms / max 23.6 ms | | fixture-hash caveat |
| Auth middleware /api/auth/me warm cache | 18.7 ms | 23.7 ms | n=100; anonymous 401 baseline 7.3 ms → middleware delta ≈ 11 ms (blacklist get + 2 cache gets) |
| /api/auth/me cold cache | 25 ms | — | adds one User.findByPk |

**Caveat (honest):** signin/concurrency rows reuse a fixture hashed at cost 4; the representative CPU cost for production logins is the standalone compare row (≈341 ms at cost 12). Realistic worst case on the current single-process design: sustained logins serialize on bcrypt CPU at roughly 3/sec. For the controlled pilot (7 users, cohort signup bursts) this is ample; the ledger records "move bcrypt off the event loop (worker threads or native bcrypt)" as a scale trigger — NOT implemented now (no measured need; premature change). DB/pool showed no saturation at these rates; no Redis latency anomalies; no bottlenecks requiring action for pilot.

## 2c. Verification gate batteries at branch head

| Lane | Result |
|---|---|
| Backend full unit (`npm test`) | 495/495 suites, 7327 passed, 2 skipped, 0 failed (`gate-unit-full-r2.txt`) |
| Static security suite (`test:security`) | 61/61 suites, 1059/1059 (`gate-security-full.txt`) |
| Full integration (real PG16+Redis7, `*.integration.test.js`) | 52/52 suites, 442/442 (`gate-integration-full.txt`) |
| Frontend http+auth+i18n vitest | 47/47 http + 39/39 auth+i18n (A6 independently reproduced; initial 48 included one extra file) |
| Growth vitest | 157/157 |
| gitleaks-hygiene manual scan | No new JWT-shaped committed material; pre-rewrite evidence JWTs removed via filter-branch BEFORE any push |

## 3. AUTH-07 Redis-failure verification matrix

| Control | Failure mode | Behavior | Pinned by |
|---|---|---|---|
| token_version revocation | Redis down/evict | fail-CLOSED correctness: cache miss → DB read; strict invalidation refuses commit without read-back | middleware units + AUTH-08 503-rollback test |
| Web CAS refresh | Redis down | rotation unaffected (DB CAS); replay DETECTION degrades (no marker) — never blocks legit refresh | AUTH-03 integration (supersession path) |
| TOTP replay claim | Redis absent/error | fail-CLOSED 503 prod/staging (`TOTP_REPLAY_PROTECTION_UNAVAILABLE`) | totp.service.test |
| TOTP challenge consume | Redis down | challenge unusable (Lua GETDEL store absent) → 2FA step fails closed | totp units |
| Native 2FA counter | Redis down | fail-CLOSED 503 | native-2fa-account-limit integration |
| Login lockout | client absent (dev) | fail-open documented; prod boot REQUIRES Redis (`redis-client.js:67` throw) | code + boot validator |
| express-session (CSRF) | Redis down at boot | boot throws in production (`session.middleware.js:36-38`) | validator test in security suite |
| Rate limiters runtime | store command errors | express-rate-limit v7 default fail-CLOSED | documented in auth.routes comments; suite green |
| Rate limiter INIT failure | fp/refresh | pass-through (fail-open) — reachable only when Redis absent at boot, which prod boot forbids; dev/test acceptable | reasoning + code map (this row is the accepted gap, P3) |
| Redis RESTART (TTL loss) | blacklist keys gone | logout-blacklisted access tokens revive ≤ access TTL (15m prod); version-based revocations survive in DB | BOUNDED accepted limitation (AUTH-07 row in B) |
| invalidateUserSessions | cache unconfirmable | 503 + rollback everywhere used (membership removal, reset, revoke-all/others, TOTP enable/disable, admin suspend) | integration + unit tests |

## 3b. Evidence-log note
`WS-A-gate-security.txt` ends in `npm ERR!` although all 61 suites passed — the repo's `test:security` script omits `--forceExit` and jest hangs on open Redis handles after a full pass (documented Windows/locality trap); the summary above the error is authoritative.

## 4. Command record (branch, unless noted)

```
# units (+security static)          npx jest src/modules/auth src/middleware/__tests__ src/utils/__tests__ --forceExit   → 310+315+green (per-task logs)
# full backend unit lane             npm test -- --coverage=false                                → see gate-unit-full.txt
# static security suite              npm run test:security                                     → see gate-security-full.txt
# integration (real stores)          npx jest --config jest.integration.config.js <paths> --runInBand --forceExit → per-finding logs in evidence/
# frontend unit lane                 npx vitest run --pool=threads <paths>                       → 48/48 http, 39/39 auth+i18n
# growth lane                        npx vitest run (EasyMod-growth)                             → 157/157
# perf baseline                      node scripts/auth-perf-baseline.js                          → C-verification/perf-baseline.*
```

## 4b. WS-A2 (ADR-0016) verification — branch feat/independent-web-sessions-20261211
| Scenario | Result | Where |
|---|---|---|
| Two independent browsers refresh/logout independently | PASS | web-sessions.integration.test.js |
| Same-session concurrent refresh + stale-jar retry (409, no revocation) | PASS | web-sessions.integration.test.js |
| Out-of-grace replay revokes ONLY its session (epoch intact, other browser survives, session-scoped audit) | PASS | web-sessions.integration.test.js |
| Session-scoped logout + revoke-others; revoke-all stays account-wide | PASS | web-sessions.integration.test.js |
| Web-sid refresh ignores legacy slot; reset/suspend epoch kill all sessions | PASS | web-sessions.integration.test.js |
| Cross-tenant shop switch (rebind + immediate old-token refusal + per-browser isolation + legacy path) | PASS | web-sessions.integration.test.js |
| Growth operator web-sid session end-to-end (shopless, /session + refresh) | PASS | web-sessions.integration.test.js |
| Native: fixtures unchanged, web rows refused by native ops, native integration 38/38 | PASS | run-native-integration.sh + verify-native-auth-fixture-shape |
| Legacy slot path (flag off): M01 AUTH-02/03/25/26 semantics unchanged | PASS | auth-web-session.integration.test.js |
| Channel migration DDL (default native, partial index, idempotent, reversible; real-DB verified) | PASS | migration unit + web-sessions integration |

## 5b. A7 independent review (independent web sessions, D-AUTH-04 Option A)
```
Reviewer: fresh general-purpose agent, model opus, zero implementer context
Diff reviewed: 355176a5..844eff6b (11 commits) + fix pass a58fa6cc; full src diff read hunk-by-hunk
Date: 2026-12-12
Methods: 9-claim verify-or-break charter, cross-channel forged-token probes, cutover
signing probes, revocation-scope attacks, caps/eviction + concurrent-signin race,
15 suites re-run (373 unit + 108 integration tests green) + full test:security
(61/1059) + native fixture-shape guard, PR#380 guard-by-guard non-weakening diff audit.
Verdicts: claims 1,3,4,6,7,8,9 CONFIRMED; claim 2 CONFIRMED with minors; claim 5
(switch/escape) BROKEN on two sub-claims -> WS-01/WS-03 (+ WS-02 legacy revert).
New findings: WS-01/02/03 (Important) fixed RED->GREEN in a58fa6cc; WS-04/05/06/07/08/10
(minors) fixed same commit; WS-09 deferred (bounded cap-overshoot race, self-correcting,
advisory lock not warranted at pilot scale); WS-11 honesty/coverage nits fixed.
No Critical. No PR#380 weakening found (blacklist/jwt.util/session-invalidation zero-diff,
TOTP service zero-diff, legacy slot CAS + user-keyed grace byte-identical, native shapes
guard-clean).
Overall: no unresolved pilot-blocking issue after the fix pass.
```

## 5. Independent review + A6 findings
Appended after Phase 4 (attestation block below placeholder).

## 6. Rollback & migration compatibility
- Zero migrations; all behavioral changes backward-compatible at the wire: legacy no-claim refresh cookies fall back to last-selected shop; raw blacklist keys dual-read ≥30 days post-deploy; pre-M01 TOTP blobs decrypt via legacy key chain and lazily re-encrypt.
- Rollback = redeploy prior digest pair (standard two-stage window). Rolling back AFTER this deploy: revocations already applied remain valid (epoch/slot state is in DB); new digest keys simply go unread by old code which reads raw keys — old logout semantics resume; no data repair needed.
- Deployment remains founder-gated (`PRODUCTION_DEPLOY_ENABLED=false` untouched); this branch is a merge+deploy CANDIDATE only.

## 7. Persona-execution disclosure (mission §5)
A0 (lead) executed A1–A5 responsibilities sequentially INLINE because every finding converges on the same files (`auth.service.js`, `auth.middleware.js`) — one writer per overlapping area was mandatory. A6 independence preserved: Phase 4 dispatches a FRESH reviewer agent against pinned baseline; its findings extend the B ledger as AUTH-25+.

## 8. A6 attestation (independent adversarial review)
```
Reviewer: fresh general-purpose agent, model opus, zero implementer context
Diff reviewed: 6b4561ce..07f7f9b2 (fix pass included), full src diff read hunk-by-hunk
Date: 2026-12-11
Methods: baseline RED re-run in separate temp worktree (15/16 new-scenario tests fail at
6b4561ce), branch GREEN re-runs (web-session 18/18; auth/middleware/utils units 315;
membership 7/7; frontend 47+16; growth 157/157), 8 bespoke break-probes on real PG/Redis,
non-weakening guard-by-guard diff audit, evidence-honesty sampling, hygiene scan.
Verdicts: AUTH-01..24 CONFIRMED_CLOSED after fix pass (AUTH-03 was REOPENED via AUTH-25).
New findings: AUTH-25 (fixed), AUTH-26 (fixed), AUTH-27/28 (accepted minors),
AUTH-29..32 (fixed/minor docs).
Overall: no unresolved Critical; no fail-closed weakening; one Important found by the
reviewer, reproduced, fixed RED→GREEN, and re-verified in this same pass.
```
