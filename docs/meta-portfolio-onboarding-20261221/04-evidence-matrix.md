# Meta Portfolio Onboarding Evidence Matrix

This matrix records executable evidence for Mission 02. A passing mock or unit
test proves code behavior only; it does not prove Meta production behavior.

| Evidence ID | Contract | Automated proof | Result | Residual |
| --- | --- | --- | --- | --- |
| E-01 | Ordinary OAuth initiation remains byte-identical and reconnect remains ordinary | `meta-oauth.service` regression lane and existing popup/replay tests | PASS | None in local code; live consent still requires A1 |
| E-02 | Portfolio initiation is opt-in, server-gated, and fail-closed | `meta-oauth.controller`, portfolio gate, and OAuth portfolio suites | PASS | No raw login configuration is exposed |
| E-03 | Callback discovery is bounded to 5 businesses, 50 Pages/business, 100 total, concurrency 2, one retry, and 10 seconds | `meta-portfolio-discovery.service.test.js`, `meta-oauth.service.portfolio.test.js` | PASS | The live Graph `owned_pages` contract is not verified here |
| E-04 | Missing `business_management` maps to `DENIED/PORTFOLIO_PERMISSION_MISSING`; technical reads map to `UNAVAILABLE/PORTFOLIO_READ_FAILED` | `meta-portfolio-gates.test.js`, discovery matrix pins | PASS | Meta's current response taxonomy still needs A1 capture |
| E-05 | Portfolio membership never mints Page credentials; hydration failures remain non-connectable | portfolio hydration tests and callback merge tests | PASS | Provider-specific grant behavior is mock-verified only |
| E-06 | Grant probe and discovery share the 10-second budget | timeout pins in `MetaPortfolioMessengerProvider.test.js` and `meta-oauth.service.portfolio.test.js` | PASS | Wall-clock proof against Meta requires TestApp |
| E-07 | Capabilities endpoint exposes only effective flags and sanitized reason | `meta-oauth.controller.test.js` | PASS | Endpoint is local-code verified |
| E-08 | History preview is read-only, token-free in the DTO, tenant-scoped, opaque-keyed, and bounded | `MetaMessengerProvider.history.test.js`, `meta-history-preview.service.test.js`, controller tests | PASS | Live `/conversations` and `/messages` support remains UNVERIFIED |
| E-09 | History preview gate-off path makes no provider call | controller gate-off test | PASS | No Graph call is possible through the guarded route |
| E-10 | Portfolio and history controls are capability-driven; history UI has no send/reply affordance | 184 frontend files / 2,249 tests, including feature tests | PASS | Browser/device visual proof is not included |
| E-11 | Test registration and claims remain complete | `npm run test:discovery`; root `npm run verify:claims` | PASS | Claims verifier reports 8/8 checks passed |
| E-12 | Production Graph contract for `business_management` + `owned_pages` and history edges | Authorized Meta TestApp run with fixed Graph version | UNVERIFIED | No authorized Meta credentials, TestApp, or `meta_devtools` session was available |
| E-13 | Mock browser journey covers gate-off, portfolio path/body, partial/non-connectable rendering, and read-only history at 390px Bangla | `npm run test:e2e -- tests/e2e/meta-oauth-contract.spec.ts tests/e2e/meta-portfolio-connect.spec.ts --workers=1` | PASS, 4 tests | This is a synthetic browser proof, not live Meta proof |
| E-14 | Meta-shaped backend E2E through the real queue/provider boundary | `npm run test:meta:e2e` with explicit disposable `DATABASE_URL` / `REDIS_URL` | PASS, 7 suites / 115 tests | Synthetic provider boundary only; live Graph remains UNVERIFIED |

## Local Receipts

- Backend Meta security lane: 15 suites, 361 tests passed.
- Test discovery: 603 tests assigned to explicit execution homes.
- Frontend unit lane: 184 files, 2,249 tests passed.
- Frontend mock browser lane: ordinary OAuth plus Mission 02 proof, 4 tests passed.
- Claims verification: 8 checks passed, including forbidden-token scan and evidence resolvability.
- Frontend TypeScript check: existing baseline errors remain in unrelated test/customer/order files; no new error was reported in the changed feature files.
- Backend syntax check: `npm run build` passed.
- Backend integration suite: PASS, 58 suites / 539 tests against disposable PostgreSQL 16 at `127.0.0.1:55432` and Redis 7 at `127.0.0.1:56379`. An initial run exposed inherited `REDIS_URL`/`REDIS_PORT` drift; the rerun used explicit per-suite endpoints and a clean database.
- Dedicated Meta-shaped E2E suite: PASS, 7 suites / 115 tests against separate disposable PostgreSQL 16 at `127.0.0.1:55433` and Redis 7 at `127.0.0.1:56380`.
- The broader backend `test:security` command did not finish within the 20-minute local window because the suite includes external-service retry paths; its timeout is not counted as a pass.
- Deployment preflight: not executable without operator-supplied candidate/floor/window arguments; `06-deployment-receipt.md` records the unchanged production state.

## Evidence Rules

- `PASS` means the named local command or test passed.
- `UNVERIFIED` means no local substitute is accepted for the required external proof.
- No live Meta result, permission approval, Graph-version claim, or merchant outcome is inferred from a mock.
