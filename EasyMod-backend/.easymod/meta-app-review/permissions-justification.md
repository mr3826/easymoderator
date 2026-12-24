# Permissions Justification

**App:** EasyModerator
**Last updated:** 2026-12-24 (repo-side addendum; five-permission target and original baseline copy preserved)
**Active copy:** the authoritative per-permission justification text is `docs/meta-review-readiness-20261223/04-submission-copy.md` (updated 2026-12-24). The sections below are the repository-side reference; they do not claim approval, live grant, credited calls or recordings.

> **2026-12-24 repo-side addendum:** under the founder's limited M03 suspension lift (`docs/meta-review-readiness-20261223/00-decision.md`), the read-only Page post reference for `pages_read_engagement` was implemented **behind the default-off `META_PAGE_POST_REFERENCE_ENABLED` flag** (no production activation, no live Meta call, local/mocked tests only; see `15-conditional-product-opportunity.md`). It shows a bounded read-only list of the merchant's own connected Page's recent published posts in the Inbox (`GET /{page-id}/posts?fields=id,message,created_time&limit≤10`, server-held Page token, tenant/Page isolation, no writes, no storage, no comments/followers/insights, no catalog/price/stock auto-fill) with Bangla/English loading/empty/permission-denied/revoked/error states. The grant reaches the feature through the server-side Login Configuration's Page token without forcing existing merchants to reconnect (flag off by default; missing grant degrades to permission-denied guidance). The portfolio flow (`business_management`) was re-verified in repo tests including the frontend control and granted/denied/partial/no-business outcomes. Privacy-policy draft changes for both permissions are in a separate commit marked founder/legal approval and are **not published**. Readiness remains **META_REVIEW_BLOCKED**; Meta decisions/tokens/recordings remaining in `14-founder-handoff.md`.

> **Current status (2026-12-23):** The founder approved pursuing the five-permission Messenger baseline: preserve `pages_show_list`, `pages_messaging`, `pages_manage_metadata` (Advanced Access approved on the parent) and pursue `pages_read_engagement` + `business_management`. This is a target, **not confirmation of requestability, approval, token grant or implemented standalone usage**. Meta administrative state is blocked (`can_submit:false` "previous submission is in review"); the Meta support ticket is already submitted (`SUBMITTED_AWAITING_META_RESPONSE`). See `docs/meta-review-readiness-20261223/01-permissions.md`, `04-submission-copy.md` and `08-evidence-register.md`. Do not paste old statements that EasyModerator never requests the two new permissions into a new review request. The ordinary production Login Configuration remains baseline; new permissions must never be added at runtime as `scope`.

## Baseline permissions (existing approved launch)

EasyModerator's original launch requested three Facebook Page permissions:

- `pages_show_list`
- `pages_messaging`
- `pages_manage_metadata`

The app does not request `pages_manage_engagement` or any `instagram_*` permission.

## 1. `pages_show_list`

**Use case:** List the Facebook Pages the merchant administers so they can select which Page(s) to connect.

**User-facing screen:** Chat Settings → Facebook Pages (`/manage-shop/channels`), after OAuth consent.

**Graph API call:** `GET /me/accounts`.

**Data retention:** Only selected connected Pages are stored in `meta_channels`. Pages displayed but not selected are not persisted.

## 2. `pages_messaging`

**Use case:** Receive direct Messenger DMs and send AI/manual replies on behalf of the connected Facebook Page.

**User-facing screen:** Shared Inbox and Chat Settings → Facebook Pages (`/manage-shop/channels`).

**Graph API calls and webhook fields:**

- Webhook field `messages` for direct customer DMs.
- `POST /me/messages` for AI-assisted and human replies.

**Data retention:** Message content is stored in shop-scoped `conversations` and `messages` tables until the merchant deletes it or closes the account. Meta data deletion callbacks hard-delete affected customer records within 30 days.

## 3. `pages_manage_metadata`

**Use case:** Subscribe, verify, and unsubscribe the connected Page's Messenger webhook.

**User-facing screen:** Chat Settings → Facebook Pages (`/manage-shop/channels`) channel health card.

**Graph API calls:**

- `POST /{page-id}/subscribed_apps` with `subscribed_fields=messages`.
- `GET /{page-id}/subscribed_apps` to verify subscription.
- `DELETE /{page-id}/subscribed_apps` on disconnect.

**Data retention:** Only webhook status metadata is stored: subscribed fields and last verified timestamp in `meta_channels`.

## 4. `business_management` — PURSUE (founder-approved; request eligibility blocked)

**Status:** Not yet approved/requestable in the supplied diagnostics (`standard_access:true`, `advanced_access:false`, tier BASIC, `requirements:["ACCESS_VERIFICATION"]`, `eligible_actions:[]`, `supporting_use_cases:[]`, `api_testing:NOT_STARTED`, 0/1 successful calls). Historical Dec 10 parent privileges did not list it. Do not claim approval or credit.

**Official basis:** Messenger Platform overview lists `business_management` as a dependency of core Messenger permissions (`pages_messaging`, `pages_show_list`) and instructs apps to call this out in App Review; Messenger use case marks it Required (cannot remove); Permissions reference lists prerequisites `pages_read_engagement`/`pages_show_list` and permits a dependency use case when a main permission (e.g. `pages_messaging`/`pages_show_list`) is specified. Its generic screencast wording references ads performance data; the submitted support ticket asks Meta to reconcile dependency framing vs screencast requirement. **No advertising feature exists or will be fabricated.**

**Use case (implemented opt-in portfolio path):** A merchant who administers a Facebook Page inside a Meta Business Portfolio clicks **“Find Pages in a Business Portfolio”** on the existing connection screen, consents through the server-selected portfolio Login Configuration, and sees businesses the merchant administers and their owned Pages grouped under **Business Portfolio** so they may explicitly select one to connect.

**User-facing screen:** Chat Settings → Facebook Pages (`/manage-shop/channels`) — portfolio opt-in/discovery surface (gated; not enabled in production).

**Graph API calls (server-side, bounded):** `GET /me/businesses?fields=id,name`, then `GET /{business-id}/owned_pages?fields=id,name` with authorized user token; ownership-filtered; explicit Page selection; standard Page access/task/granular/token verification and webhook read-back before connection. No ad accounts, ads insights, catalogs, Page posts, followers or profile fields.

**Data retention:** Discovery results exist only in the short-lived single-use OAuth callback/state (15-minute Redis TTL), not persisted to merchant records; connected Page metadata follows existing model; disconnect clears credential; data deletion follows existing mechanism.

**Fallback:** If permission denied or discovery unavailable, standard Page listing/connection remains available unchanged.

## 5. `pages_read_engagement` — PURSUE (founder-approved; eligibility and evidence disposition pending Meta)

**Status:** Supplied diagnostics report Standard Access true, Advanced absent, tier BASIC, `requirements:["ACCESS_VERIFICATION"]`, `eligible_actions:[]`, `supporting_use_cases:[]`, `api_testing:NOT_STARTED`, 0/1 successful calls, prerequisites `api_testing_required` + `pages_show_list`. Historical Dec 10 parent privileges did not list it. No token grant/approval/credit is claimed.

**Official basis:** Listed in Messenger Platform overview's five-permission baseline; prerequisite of `business_management` in the Permissions reference; Messenger use-case page marks it optional. EasyModerator currently has **no standalone Page-content feature**; the permission is pursued because of the five-permission Messenger baseline/dependency, not dismissed for feature absence. Support ticket asks whether dependency-only justification is accepted or standalone Page-post evidence is required.

**Graph API call:** Qualifying response-test script `EasyMod-backend/scripts/meta-review-api-test.js` runs (GET only, operator-supplied env tokens, `debug_token` first, `appsecret_proof`, sanitized four-field output, `--dry-run`) `GET /{page-id}/posts?fields=id,message&limit=1` with a Page token on a dedicated test Page — **not yet run against Meta**. Product reference endpoint (flag off by default): `GET /api/channels/meta/:channelId/page-posts` → `GET /{page-id}/posts?fields=id,message,created_time` (limit ≤10, server-held Page token).

**Read-only product reference (repo-side, default-off flag):** the merchant reference of their own connected Page's recent published posts is implemented behind `META_PAGE_POST_REFERENCE_ENABLED` (`docs/meta-review-readiness-20261223/15-conditional-product-opportunity.md`). Not active in production; no live provider behavior verified; no writes or storage; product catalog remains the commercial source of truth and no catalog record is created or changed from captions.

**Data retention:** No additional data currently used or stored beyond dependency consent/state. Any future standalone workflow requires its own retention/deletion design and privacy disclosure.

## Data Minimization Statement (updated)

EasyModerator stores only the data necessary to operate Facebook Messenger DM conversations, AI replies, order creation, customer records, and billing usage metering.

The app does not:

- Read Page post comments.
- Subscribe to the `feed` webhook field.
- Send public comment replies.
- Trigger workflows from comments.
- Request ads, catalog, commerce, Instagram or `pages_manage_engagement` permissions.
- Request Page post content, followers or insights for `pages_read_engagement` in current production code (conditional workflow unimplemented).
- Activate customer-profile enrichment in this mission (Business Asset User Profile Access remains a separate future workstream; flag OFF).
