# 10 — Controlled A/B/C permission comparison plan

**Status:** NOT RUN. Plan prepared; no Meta configuration was created or changed. **No production Login Configuration may be replaced or edited to run this comparison.**

## Purpose

Determine how the server-side Login Configuration permission set affects:
authorization completion, actual granted scopes/granular permissions, eligible Page discovery, Business Portfolio-owned Page discovery, asset tasks, connection eligibility, webhook subscription, Messenger operations and denial/fallback behavior.

A successful Configuration A run does **not** waive the founder-approved five-permission target or Meta's dependency/Advanced Access requirements; it only records runtime behavior.

## Configurations (same environment and build)

| Config | Permissions | Intended use | Current state |
|---|---|---|---|
| A (baseline) | `pages_show_list`, `pages_manage_metadata`, `pages_messaging` | Existing standard onboarding/reconnect; preserved production configuration 1685388446490514 (supplied inventory; not re-verified) | Existing code/tests retained; live comparison NOT RUN |
| B | A + `pages_read_engagement` | Test whether adding the dependency candidate changes consent, grants, discovery or assets | **Not created/tested.** Requestability blocked by supplied `pages_read_engagement` diagnostics/API testing/App Review state |
| C | B + `business_management` | Test the five-permission Messenger baseline and portfolio-owned Page discovery | Existing portfolio path supports a distinct server-resolved config when gate enabled; a test config ID is NOT supplied and must not be guessed |

Rules:
- Login Configurations are selected server-side (`config_id`); **never add runtime `scope` parameters** or merge test permissions into the ordinary production config.
- The production Login Configurations (1685388446490514; preserved 35885387384409543) and production flags remain untouched.
- Creating Config B/C may require Meta permission requestability/eligibility; if Meta will not permit it now, the comparison stays blocked and Configuration A behavior is recorded as baseline only.
- Note official Login for Business guidance: all permissions in the selected configuration must be granted or the login grants none; granular permissions may still vary by asset. Do not assume partial consent yields a usable connection without checking the actual token.

## Controlled variables

Use the same:
- Existing TestApp `saas-easymod - TestApp` (4064125980563451) and a **separate** non-production isolated stack (see `02-isolation.md`).
- Application build SHA (the reviewed candidate; not a mixed build), server-owned config IDs A/B/C, Graph API version (explicit; not the default blindly), web/API origins, callback route and webhook route.
- Tester identities/roles and dedicated assets:
  1. Test merchant without a Business Portfolio (baseline user).
  2. Test merchant with a Business Portfolio containing owned Page(s).
  3. Test merchant with different legitimate Page-access roles/tasks (e.g. MESSAGING-only vs MESSAGING+MODERATE vs MESSAGING+MANAGE).
  4. Test merchant managing multiple Pages.
- Fresh consent state for each run: use a fresh browser profile/incognito, clear app-grant state for the test user (do not revoke real merchant grants), or revoke only the dedicated test user's app authorization before re-consent. Record consent cache handling.
- Controlled approved/non-approved states: remember the historical observation that app mode/mode changes affect availability; do not flip production mode. Record actual TestApp/parent state used.

## Metrics to compare (per configuration and identity)

| Metric | Recording rule |
|---|---|
| Authorization completion | Completed/cancelled/denied, redirect callback outcome, elapsed time, configuration ID source (server-resolved) |
| Actual granted permissions | `debug_token` scopes + granular permissions summary; distinguish requested vs granted; do not log raw tokens |
| Eligible Page discovery | Standard `/me/accounts`-equivalent result count/IDs (test assets only), task list per Page |
| Portfolio-owned Page discovery | `/me/businesses` and owned-Page results, status/reason codes (`COMPLETE`, `PARTIAL`, `DENIED`, `UNAVAILABLE`) |
| Granular asset access | Which test Pages are grantable; denied asset reason |
| Required Page tasks | Tasks observed per test Page and whether connect eligibility matches Meta's documented `MESSAGING` + `MODERATE` requirement |
| Connection eligibility | Server decision and reason; resulting MetaChannel row state (no tokens in logs) |
| Webhook subscription | `subscribed_apps` read-back fields; verification boolean |
| Messenger operations | Bounded send/receive test on the dedicated test Page only; inbound/outbound result and 24h-window guard behavior |
| Error and fallback behavior | Denial/unavailable/partial mapped to honest UI state; fallback to Configuration A preserved; no cross-tenant or phantom connection |

## Execution summary capture template

```
run_id:
date_utc / operator:
config: A | B | C (server config ID redacted/aliased)
build_sha / graph_version / env:
identity_key: (test merchant #; no PII)
consent_cache_state: fresh | existing grant | revoked-then-fresh
permissions_requested / granted (debug_token):
pages_discovered: standard=[count/alias]; portfolio=[business count/alias, page count/alias, status]
page_tasks: [synthetic alias -> task list]
connect_result / webhook_fields / messenger_result:
fallback/error_code:
raw_evidence_ref: (private approved storage; no secrets)
```

## Interpretation and stop conditions

- Record runtime behavior only. Do not treat observed grants as Meta Advanced Access approval or policy exemption.
- If a configuration cannot be created because Meta does not allow requesting the permission, record the exact provider blocker and keep the comparison NOT RUN for that configuration.
- Stop a run on any token leakage, real customer data exposure, cross-tenant access, or production side effect; record as incident.
- Do not compensate for a Config A-only pass by dropping mandatory permissions from the five-permission target.

## Current blockers

- No isolated live TestApp environment/credentials/test assets or operator authorization.
- Config B/C eligibility and IDs unknown; `pages_read_engagement`/`business_management` diagnostics show `eligible_actions: []` and API-testing prerequisite.
- Support ticket awaiting Meta response on dependency/requestability/verification state.
- Production configuration must remain unchanged.
