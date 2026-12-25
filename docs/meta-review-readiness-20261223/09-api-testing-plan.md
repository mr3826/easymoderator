# 09 — Qualifying API-testing plan (parent app)

**Status:** mapped and blocked — **NOT EXECUTED** (0 of 1 successful calls reported for both new permissions; `api_testing: NOT_STARTED`, prerequisite reason `api_testing_required`).
**Scope:** planning only. No Meta token, Graph call, dashboard change or App Review action was performed in this mission.
**Updated 2026-12-24 (Main App review path):** use the Main App `saas-easymod` (`2040799330176198`) only, not TestApp. Run `EasyMod-backend/scripts/meta-review-api-test.js` (GET only) with operator-supplied env tokens and test asset IDs. Its sanitized output confirms the token belongs to the Main App (`META_REVIEW_APP_ID=2040799330176198`; TestApp IDs rejected), the user token carries all five review scopes (page-scoped granular grants for the Test Page accepted), the Page token carries `pages_read_engagement`, and both tokens can access the **Test Portfolio** (`GET /{business-id}?fields=id,name`) and **Test Page** (`GET /{page-id}?fields=id,name`). It also performs the three mapped read calls below. Output never contains tokens, secrets or test asset IDs. `--dry-run` validates config with zero network calls. Test calls use controlled Test Portfolio/Test Page assets on the Main App; production review shop flags/allowlist are a separate deployment step (`16-reviewer-environment.md`).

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
3. Actual token class and grants verified with `GET /debug_token` using the app access token; confirm `app_id` is the Main App `2040799330176198`, `is_valid`/`expires_at` are current, the user token has all five scopes (`pages_show_list`, `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`, `business_management`) and the Page token has `pages_read_engagement`; capture `scopes`, `granular_scopes` (counts/target pages only, no raw IDs in sanitized output), `app_id`, `is_valid`, `expires_at` in sanitized form (never copy tokens/secrets).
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
| 1 | `GET /{version}/{page-id}/conversations?fields=id,updated_time&limit=1` | Authorized **Page access token** for the dedicated test Page the test user administers (Page `MESSAGING` task) | First read of the past-chat history import (`meta-history-import.service.js`); aligns with the implemented standalone capability if Meta requires standalone evidence | Endpoint docs (reference URLs returned HTTP 400 here); Page token derived from the portfolio Login configuration; `pages_read_engagement` grant; test Page only; NOT YET LIVE-VERIFIED |
| 2 | `GET /{version}/{conversation-id}/messages?fields=id,from,to,message,created_time&limit=1` | Same **Page access token** | Second read of the implemented import; returns message text/from/created_time; attachments metadata only in the product adapter | Conversation id from step 1; test Page conversation with synthetic past messages only |

- These calls are implemented in EasyModerator behind the default-off `META_HISTORY_IMPORT_ENABLED` master switch + per-shop `meta_history_import` flag (+ portfolio-connected Page eligibility); the Inbox Past chats panel/import job run only for allowlisted review shops. For API attribution, use only the dedicated Test Page with synthetic past messages; do not use real customer Pages or Easy Style Fashion.
- Do not scrape public Pages, read follower identities, insights, comments or unrelated conversations; keep limits minimal (`limit=1` for the API-test call; product import scope is conversations updated in last 90 days, max 200, latest 20 messages each) and discard attachment URLs/never download files.
- Page post reference and history preview are removed; do not run `/posts` as product evidence.
- If Meta accepts dependency-only justification (support ticket question), this standalone call may not be needed for `pages_read_engagement`; wait for Meta's answer before burning the 30-day window or enabling the feature beyond the allowlisted review shop.

## 4. Execution procedure (only after prerequisites pass)

1. Run `node EasyMod-backend/scripts/meta-review-api-test.js --dry-run` first (config validation, zero network calls), then without `--dry-run`. Record UTC timestamp, operator, Main App ID (`2040799330176198`), Graph version, token type/class (never token value), endpoint template, fields, permission under test and sanitized `debug_token` grant summary. Keep test asset IDs in the private evidence store (script output redacts them).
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
