# TestApp Readiness Package

> **2026-12-23 M03 note:** The existing TestApp `saas-easymod - TestApp` (`4064125980563451`) already exists — use it; **do not create another Meta application**. Its latest supplied status is `NO_SUBMISSION`, empty privileges and Business Verification not passed (historical evidence 2026-12-10 showed dev_mode with empty redirect/deauth/webhooks). This packet's offline gap notes are preserved; current reuse status, synthetic preflight PASS (2026-12-23) and live blockers are in `docs/meta-review-readiness-20261223/02-isolation.md` and `08-evidence-register.md`. Live TestApp readiness remains NOT_VERIFIED; do not copy production credentials/data.

This is the execution packet for the first authorized live Meta validation. It
is intentionally a readiness package, not a claim that a Meta TestApp run has
already happened.

## Required Setup

- Use a dedicated Meta TestApp, not the production app.
- Fix one Graph API version for the complete run and record it in every row.
- Use a test Business Portfolio with at least two owned Pages and one Page that
  is not directly task-authorized for the test user.
- Enable the server-side portfolio and history gates only in the TestApp
  environment.
- Capture request counts, elapsed time, sanitized response bodies, and server
  diagnostics. Never capture access tokens, `appsecret_proof`, raw Graph URLs
  containing credentials, or provider IDs in the report.
- Run with a test merchant tenant and delete test artifacts after the run.

## Scenario Matrix

| ID | Scenario | Expected result | Required capture |
| --- | --- | --- | --- |
| T-01 | Gate off, ordinary OAuth | Existing ordinary URL and callback behavior; zero portfolio Graph calls | Feature flags, route logs, Graph call count |
| T-02 | Gate on, valid portfolio grant | `portfolioDiscovery.status=COMPLETE` or honest `PARTIAL`; bounded mappings | Graph version, elapsed time, stage diagnostics, sanitized payload |
| T-03 | Missing `business_management` | `DENIED/PORTFOLIO_PERMISSION_MISSING`; zero business/owned-pages calls | Debug-token grant snapshot with IDs redacted, call count |
| T-04 | Portfolio API refusal or timeout | `UNAVAILABLE/PORTFOLIO_READ_FAILED`; no success-shaped empty state | HTTP class, retry count, elapsed time |
| T-05 | Portfolio-only Page without direct tasks | Page is visible only as non-connectable with honest recovery copy; connect is rejected | Page eligibility, no credential mutation, response reason |
| T-06 | One business has >50 Pages | At most 50 Pages for that business; response is partial, not silently complete | Per-business count, truncation diagnostic |
| T-07 | More than 5 businesses or >100 total Pages | Hard caps hold and response is partial | Counts before/after cap, elapsed time |
| T-08 | History gate off | Capabilities says disabled; history route makes no provider call | Capability response, route call count |
| T-09 | Connected Page with conversations | At most 10 threads and 20 messages/thread; text-only, opaque keys | Counts, response schema, no raw IDs/token scan |
| T-10 | History refusal or unsupported edge | Honest unavailable error; never fabricated empty history | Error code, retry count, sanitized logs |
| T-11 | Cross-tenant history request | 404 before provider call | Tenant IDs in server-only test log, provider call count |

## Sign-Off Gates

The live evidence packet is complete only when every scenario has:

1. Fixed Graph version and timestamp.
2. Sanitized request/response evidence.
3. Provider call count and elapsed-time evidence.
4. Explicit PASS, FAIL, or INCONCLUSIVE verdict.
5. Confirmation that no durable User token or raw provider ID entered the response or browser storage.

Current status: **NOT RUN / UNVERIFIED**. The local implementation and mock
contract tests are complete, but no authorized TestApp credentials were
available in this environment.
