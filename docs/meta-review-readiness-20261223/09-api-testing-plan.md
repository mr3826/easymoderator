# 09 — Qualifying API-testing plan (parent app)

**Status:** mapped and blocked — **NOT EXECUTED** (0 of 1 successful calls reported for both new permissions; `api_testing: NOT_STARTED`, prerequisite reason `api_testing_required`).
**Scope:** planning only. No Meta token, Graph call, dashboard change or App Review action was performed in this mission.

## 1. Verified requirement

Official App Review submission guide (retrieved 2026-12-23 UTC, `https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review/submission-guide`):

- Requesting Advanced Access requires **at least one successful API call using each requested permission**.
- Calls must be made **within 30 days of submission**.
- Meta may take **up to 2 days** to log/attribute the call, and the dashboard "Request Advanced Access" control remains greyed out until a successful call is logged.
- Calls can be made using the app or Graph API Explorer.
- TestApp calls do **not** count for the parent app submission (`saas-easymod`, app ID 2040799330176198).

The supplied permission diagnostics add: `standard_access: true`, `advanced_access: false`, `tier: BASIC`, `requirements: ["ACCESS_VERIFICATION"]`, `eligible_actions: []`, `supporting_use_cases: []`, `api_testing: NOT_STARTED`, `0 of 1 successful calls`, prerequisite `api_testing_required`; `pages_read_engagement` also lists `pages_show_list` as a prerequisite. These are supplied observations, not independently reproduced.

**Attribution rule:** HTTP 200 is not proof of App Review attribution. A call counts only when the parent app's permission checklist shows it as successful (allow up to 2 days), with no unrelated data access and correct token class.

## 2. Pre-execution verification checklist

Before any call, the authorized operator must record:

1. Parent app identity confirmed in Dashboard (`saas-easymod` / 2040799330176198) and app mode/version.
2. Current permission requestability and diagnostics reproduced through an authoritative interface; reconcile `ACCESS_VERIFICATION` with the retirement announcement.
3. Actual token class and grants verified with `GET /debug_token` using the app access token; capture `scopes`, `granular_scopes`, `app_id`, `is_valid`, `expires_at` in sanitized form (never copy tokens/secrets).
4. `appsecret_proof` present on every call when app secret proof is enforced.
5. Explicit Graph API version pinned (do not rely on default `v22.0`; see `08-evidence-register.md` R18). Historical provider evidence shows `latest_platform_version: v27.0`, `deprecations: []` as of 2026-12-10.
6. Confirmed test assets are isolated from real merchants/customers: controlled test Business Portfolio, dedicated test Page(s), test user with required app/Page roles, no production conversations.
7. Endpoint-level documentation and required permission verified (the Graph reference URLs returned HTTP 400 in this environment; do not treat them as verified until retrieved through an authorized browser/searchable official route).
8. Execution window is within 30 days of the intended submission; schedule the call so the 2-day logging window does not invalidate it.
9. A sanitized evidence record template is ready (Section 5).

## 3. Candidate operations

These are candidate operations, not preverified qualifying calls.

### `business_management` (user access token)

| Step | Operation | Token class | Why it is relevant | Preconditions still to verify |
|---|---|---|---|---|
| 1 | `GET /{version}/me/businesses?fields=id,name` | Authorized long-lived **user access token** with `business_management` (and `pages_show_list`) granted | Existing portfolio discovery reads businesses the merchant administers (source: `meta-portfolio-discovery.service.js`) | Actual grant on parent app token; endpoint permission docs; test Business Portfolio membership; app identity |
| 2 | `GET /{version}/{business-id}/owned_pages?fields=id,name` | Same user token | Existing portfolio discovery reads Pages owned by that business so the merchant can explicitly select one | Business ID from step 1; owned Page existence; scope dependency chain (`pages_read_engagement`, `pages_show_list`); no ad accounts/catalogs; per-call attribution |

- The official Permissions reference supports `business_management` for managing business assets and explicitly allows a dependency use case when a main permission such as `pages_messaging` or `pages_show_list` is specified. Its screencast wording still asks for ads performance data — unresolved (see `01-permissions.md`).
- Do not call ad-account, ads-insights, catalog or write endpoints. No `POST`, no claiming, no Page content reads.
- If the token cannot legitimately be granted `business_management` (requestability/eligibility block), stop: report the exact provider response code/message and do not substitute another app or fake grant.

### `pages_read_engagement` (Page access token)

| Step | Operation | Token class | Why it is relevant | Preconditions still to verify |
|---|---|---|---|---|
| 1 | `GET /{version}/{page-id}/posts?fields=id,message&limit=1` | Authorized **Page access token** for a dedicated test Page the test user administers | Candidate read of Page-published content; aligns with permission allowed usage and screencast requirement if Meta requires standalone evidence | Endpoint docs; Page token derived from parent app user token; `pages_read_engagement` grant; access to public Page content; test Page only |

- This call is not implemented in EasyModerator production code; if executed for attribution it must use a dedicated test Page and be recorded as a test operation, not a new product feature.
- Do not scrape public Pages, read follower identities, insights, or unrelated comments; keep `limit=1` and fields `id,message`.
- If Meta accepts dependency-only justification (support ticket question), this standalone call may not be needed for `pages_read_engagement`; wait for Meta's answer before burning the 30-day window or building the conditional product workflow.

## 4. Execution procedure (only after prerequisites pass)

1. Record UTC timestamp, operator, parent app ID, Graph version, token type/class (never token value), endpoint, fields, permission under test, test asset IDs (synthetic/controlled) and sanitized `debug_token` grant summary.
2. Run the call once; capture HTTP status, response shape summary (counts/IDs only, no customer PII), and any Graph error code/subcode/message.
3. Confirm the call used the parent app and did not touch production merchant records.
4. Check the parent app's App Review dashboard daily for up to 2 days for logged/credited successful call; record date/time and screenshot reference in approved private storage (no secrets).
5. Update `readiness.json` permission fields (`lastSuccessfulCallAt`, `callCredited`, `callAttribution`) only after dashboard attribution is observed; then update the evidence register.

## 5. Sanitized evidence record template

```
permission: business_management | pages_read_engagement
app: saas-easymod (2040799330176198)  [parent only]
environment: parent-app test call (not TestApp)
operator / UTC timestamp:
graph_version:
token_class: user | page
grant_check: scopes=[...]; granular_pages=[count/ids omitted]; is_valid=true; app_id matches
endpoint: GET /{version}/...
fields/params: (tokens/appsecret_proof redacted)
http_status:
response_summary: {counts, top-level keys only; no PII}
expected_business_outcome:
dashboard_attribution: NOT_OBSERVED | OBSERVED (date/time, screenshot ref)
notes/blocker:
```

## 6. Current blockers

- No authorized Meta token/test assets in this environment; no Meta connector available.
- Request eligibility/diagnostics contradictory (`eligible_actions: []`, `requirements: ["ACCESS_VERIFICATION"]`, `api_testing_required`); support ticket awaiting response.
- App Review submission is currently blocked by the provider's previous-submission-in-review message.
- Production app is Live with existing approved permissions; do not alter production configuration or user grants to force testing.
- Endpoint reference pages returned HTTP 400 here; re-verify before execution.

**Do not mark this workstream complete from implementation, documentation or HTTP 200 alone.** Completion requires parent-app dashboard attribution for each requested permission.
