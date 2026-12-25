# 01 — Five-permission requirement and dependency matrix

**Checked:** 2026-12-23 UTC · **Baseline:** `d971aab6d26e29f5b9d1a601241b0401dd1794a0` · **Candidate:** `91d5e9a7` (includes `045b1101`, `b20a0f43`; PR #448)
**Official docs were retrieved first (2026-12-23 UTC); product scope did not define the permission baseline.** Mandatory platform requirements and dependencies are established below before optional product capabilities.

**Scope update (2026-12-25):** the standalone `pages_read_engagement` product capability is now **past Messenger chat import into the normal inbox**. The read-only Page post reference and the earlier history preview are removed (their features/panels/endpoints are deleted; existing migrations/columns stay). The import reads `GET /{page-id}/conversations` and `GET /{conversation-id}/messages` for conversations updated in the last 90 days (at most 200 per Page, latest 20 messages each), stores them as read-only partial history (`is_history_import` rows, attachment placeholders only, no downloads) and is gated by `META_HISTORY_IMPORT_ENABLED` plus per-shop `shop_pilot_features.meta_history_import` (both default off, server-enforced; only Pages connected through the portfolio Login configuration are eligible). Imported rows are excluded from AI/order context, unread/needs-reply, usage billing, analytics, notifications and live events, and follow existing disconnect/deletion/deauthorization behavior. The dated requirement/eligibility analysis below is otherwise unchanged.

## 1. Official findings (verified documentation)

Sources: Messenger Platform overview, Permissions reference, Facebook Login for Business, Messenger use case, App Review submission guide, Access Verification legacy page, Business Verification, Messenger policy, Data Deletion Callback (URLs and access status in section 8).

1. **Messenger Platform overview** lists the five permissions: `pages_show_list`, `pages_read_engagement`, `pages_messaging`, `pages_manage_metadata`, `business_management`.
   - It identifies **`business_management` as a dependency** for `pages_messaging`, `pages_show_list` (and `instagram_manage_messages`) and instructs apps to **call this out in the App Review submission**.
   - The app user requesting the Page access token must be able to perform the **`MESSAGING` and `MODERATE` Page tasks**.
   - **Advanced Access** extends to all app users and requires App Review; **Standard Access** is limited to app-role users/Pages; Business Verification is required for apps used by people without an app role.
   - Page-scoped IDs (PSIDs) are unique to each Page (isolation implication).
   - Standard messaging permission expires after **24 hours** of user inactivity; up to 7 days applies in specific user-initiated ad/origin cases documented in the policy.
2. **Messenger use case** marks `business_management` as **Required** (cannot be removed) for the Messenger use case and `pages_read_engagement` as **Optional**. It still contains a "Become a Tech Provider" step that conflicts with the retirement notice (section 5).
3. **Permissions reference** lists:
   - `pages_show_list` → no prerequisites; allowed usage: see Pages the user manages.
   - `pages_manage_metadata` → prerequisite `pages_show_list`; allowed usage: subscribe/read Page metadata and webhooks.
   - `pages_messaging` → prerequisites `pages_show_list`, `pages_manage_metadata`; allowed usage: manage Messenger conversations.
   - `pages_read_engagement` → prerequisite `pages_show_list`; allowed usage: read content posted by the Page, followers and Page metadata/insights; token class: user access token or Page access token; Screencast requires showing Page post content.
   - `business_management` → prerequisites `pages_read_engagement`, `pages_show_list`; token class: user access token; allowed usage mentions business asset/ad-account management; use-case description explicitly allows a **dependency** on another main permission, including `pages_messaging` or `pages_show_list`; screencast description still references advertising performance data.
   - The reference also says: "If you request advanced access to certain permissions for a Tech Provider app, you may need to verify your identity before you can submit your App Review request" — stale/conflicting with the retirement notice (section 5).
4. **Facebook Login for Business** uses server-side **configurations** (`config_id` selects permissions); Login for Business guidance states `config_id` replaces `scope` for configuration-driven flows. All permissions in the selected configuration must be granted or none are granted (granular permissions may still restrict assets). Advanced Access for serving businesses you do not own/manage requires App Review.
5. **App Review submission guide** requires at least one successful API call per requested permission within 30 days, may take up to 2 days to log, leaves "Request Advanced Access" greyed until logged, and says the call can use the app or Graph API Explorer. It also still mentions access verification for some permissions and warns against switching app modes prematurely. It states missing screen recordings will cause rejection and requires permission-specific recordings.
6. **Access Verification legacy page** (retrieved 2026-12-23) states **"Access Verification is no longer required"** and links to the October 9, 2026 retirement announcement; it lists legacy verification permissions including `business_management` and `pages_read_engagement`. The blog URL itself returned HTTP 400 in this environment; the retirement is corroborated by this accessible official page, while several other official pages remain stale.
7. **Business Verification** doc: required for Advanced Access; apps used only by app-role users may not need it. Parent historical state: passed (2026-12-10 `business_verification_passes:true`; brief latest passed). TestApp: not passed (supplied/historical).
8. **Messenger policy** and **Data Deletion Callback** docs: 24h standard window / 7-day exceptions; human agent/tag rules; data deletion callback returns `{url, confirmation_code}` or an instructions URL must be offered.

## 2. Five-permission matrix (mission §23.B)

Legend: `App level` = latest reported; `Grant evidence` = actual observed token grant; `API attribution` = dashboard-credited qualifying call; `Recording` = current recording status for this submission. Nothing below claims current live proof unless labelled historical.

| Permission | Access level (latest reported) | Dependency status | Request eligibility | Actual token-grant evidence | API testing attribution | Screencast status | Remaining requirement |
|---|---|---|---|---|---|---|---|
| `pages_show_list` | Advanced approved (historical 2026-12-10 parent privileges: live, advanced, in current submission) | None; prerequisite for `pages_manage_metadata`, `pages_messaging`, `pages_read_engagement`, `business_management` | Not re-checked live; preserve existing approval | Historical parent grant approved; no current debug_token/grant run this session | N/A (already approved); historical Dec 10 call volume 0 | Not recorded for a new five-permission submission; historical requirement showed screencast incomplete even though prior submission approved — do not assume reusable | Preserve approval; verify current dashboard/token state; include in five-permission use case only if required by Meta |
| `pages_manage_metadata` | Advanced approved (historical parent privileges) | Requires `pages_show_list` | Not re-checked live; preserve | Historical approved; no current token run | N/A (approved) | Same as above; prior storyboard exists | Preserve; webhook subscribe/read-back already source-verified; verify after activation |
| `pages_messaging` | Advanced approved (historical parent privileges) | Requires `pages_show_list`, `pages_manage_metadata`; `business_management` is documented dependency of core messaging | Not re-checked live; preserve | Historical approved; no current token run | N/A (approved); historical API precheck step completed in 2026-12-10 requirements | Same as above | Preserve; verify `MESSAGING`+`MODERATE` Page tasks and current token grant |
| `pages_read_engagement` | **Standard Access reported true; Advanced Access absent**; tier `BASIC` (supplied diagnostics) | Prerequisite `pages_show_list`; listed as dependency of `business_management` | **BLOCKED / contradictory**: `eligible_actions:[]`, `supporting_use_cases:[]`, `requirements:["ACCESS_VERIFICATION"]`, `api_testing:NOT_STARTED`, 0 of 1, prerequisite `api_testing_required`; historically not listed in Dec 10 `review_privileges` | **None observed.** No token grant evidence; no debug_token run; historical inventory absent | **None** (0 of 1; `NOT_STARTED`) | **NOT RECORDED.** Dependency-only disposition unresolved; standalone workflow now implemented (past-chat history import, gated and portfolio-Pages only); permissions reference screencast examples still describe Page content | Meta response on dependency-only vs standalone evidence; requestability/ACCESS_VERIFICATION conflict; live rehearsal of history import (unverified live); qualifying call; recording; reviewer env; App Review |
| `business_management` | **Standard Access reported true; Advanced Access absent**; tier `BASIC` (supplied diagnostics) | Documented dependency of `pages_messaging`, `pages_show_list`; **required for Messenger use case**; prerequisites `pages_read_engagement`, `pages_show_list` | **BLOCKED / contradictory**: same supplied diagnostic fields (`eligible_actions:[]`, `requirements:["ACCESS_VERIFICATION"]`, `api_testing:NOT_STARTED`, 0/1, `api_testing_required`); historically absent from Dec 10 privileges list | **None observed.** No token grant evidence; no debug_token run | **None** (0 of 1; `NOT_STARTED`) | **NOT RECORDED.** Dependency-based justification exists in use-case text, but screencast guidance references ads performance data; support ticket asks for clarification. No advertising feature exists or will be fabricated | Meta answer on screencast/dependency acceptance; requestability; qualifying call; recording; reviewer env; App Review |

Additional supplied diagnostic prerequisite: `pages_read_engagement` additionally reports `pages_show_list` as prerequisite (consistent with official reference). `business_management` prerequisites in the reference include both `pages_read_engagement` and `pages_show_list`.

## 3. Requirement, eligibility, approval, grant and runtime are distinct

- **Founder-approved strategy** = pursue all five. It does not prove Meta eligibility, requestability or approval.
- **Documented requirement** = official docs say business_management is a dependency/required for Messenger; pages_read_engagement is in the five-permission overview and is prerequisite to business_management; pages_read_engagement remains optional in the Messenger use-case catalog.
- **Request eligibility** = currently blocked/contradictory per supplied diagnostics and App Review submission state. `eligible_actions: []` and `requirements:["ACCESS_VERIFICATION"]` may reflect stale provider state or an active gate; cause is **not proven**.
- **Actual token grants** = not observed for either new permission. No `debug_token` evidence in this session; historical Dec 10 privileges did not list either.
- **Runtime authorization/behavior** = not verified live. Existing unit/synthetic evidence only covers baseline and portfolio code paths with synthetic tokens.

## 4. Permission-specific decisions and required evidence

### Preserve baseline (`pages_show_list`, `pages_manage_metadata`, `pages_messaging`)

- Existing approved permissions stay; never replace production configuration with an unverified five-permission config; maintain safe fallback to existing authorized workflows.
- Source-verified authorization architecture: server-owned `config_id`, no runtime `scope`, single-use bounded OAuth state bound to user/shop/platform/redirect, callback validation, reconnect binding, granular grant checking, webhook subscribe/read-back. Tests pass (22 suites/466 tests in meta/compliance/readiness lane + 4 auth suites/75 tests).
- Discrepancy to validate (not changed silently): code requires `MESSAGING` + one of `CREATE_CONTENT`/`MANAGE`/`MODERATE`; overview says token requester must be able to perform `MESSAGING` and `MODERATE`. Verify with real task combinations in isolated TestApp; whether to tighten eligibility is a founder/architecture decision.

### Pursue `pages_read_engagement`

- **Why in five-permission target:** listed in Messenger Platform overview; prerequisite of `business_management` per Permissions reference; official use-case page marks it optional but the founder approved pursuing the full Messenger baseline.
- **Implemented product usage (2026-12-25):** past Messenger chat import into the normal Inbox (`meta-history-import.service.js`, `HistoryImportPanel.tsx`). Conversations updated in the last 90 days, at most 200 per Page, latest 20 messages each are read from `GET /{page-id}/conversations` and `GET /{conversation-id}/messages`, stored as read-only partial history in the normal inbox, and labelled partial. Gated server-side by `META_HISTORY_IMPORT_ENABLED` **and** per-shop `shop_pilot_features.meta_history_import` (both default off); only Pages connected through the portfolio Login configuration (`meta_channels.connection_path='portfolio'`) are eligible. The import never calls the live webhook ingest path, never sends/automates messages or orders, and does not download attachment files (placeholder metadata only). Synthetic/local tests only; **live unverified**.
- **Screencast/dependency question:** the permissions reference's use case description has no dependency-only clause for `pages_read_engagement` (unlike `business_management`) and its screencast examples expect Page content. Support ticket asks whether dependency-only evidence is accepted or a legitimate standalone operation is required. Do not record final video until Meta answers and reviewer environment exists; the recording script now shows past-chat import, not Page posts (`06-recordings.md`).
- **API testing candidate:** `GET /{version}/{page-id}/conversations?fields=id,updated_time&limit=1` then `GET /{version}/{conversation-id}/messages?fields=id,from,to,message,created_time&limit=1` with the authorized Page token (Page `MESSAGING` task) on the dedicated test Page. Endpoint reference URLs returned HTTP 400 in this environment, so verify endpoint docs/grant before executing (`09-api-testing-plan.md`); not yet live-verified.

### Pursue `business_management`

- **Why mandatory:** overview documents it as dependency of core Messenger permissions and says to call it out in App Review; Messenger use case marks it Required (cannot be removed); Permissions reference lists it as prerequisite of `pages_read_engagement`/`pages_show_list` and allowed use case permits dependency on main permissions including `pages_messaging`/`pages_show_list`.
- **Implemented product usage:** Business Portfolio ownership discovery in the opt-in portfolio OAuth callback path (`meta-portfolio-discovery.service.js`): `GET /me/businesses?fields=id,name`, then `GET /{business-id}/owned_pages?fields=id,name`, bounded pagination, ownership filtered, explicit merchant Page selection, then standard task/granular/token/read-back verification. Business membership is not treated as permission to connect/message; no ads/insights/catalog data requested.
- **Screencast mismatch:** generic guidance describes advertising performance data, while use-case allowed-usage text permits dependency framing. Support ticket requests clarification. **Do not invent advertising functionality or claim an exemption.**
- **API testing candidate:** both `/me/businesses` and `/{business-id}/owned_pages` with authorized long-lived user token and controlled test Business Portfolio; verify token class/grant/app identity and attribution (`09-api-testing-plan.md`).

### Other permissions / out of scope

`public_profile`, `openid`, `email` historical entries are not part of this five-permission target; **Business Asset User Profile Access** is a separate future permission workstream (customer-profile enrichment remains opt-in/OFF; fixes do not activate it). Exclude unrelated Instagram, WhatsApp, Ads, public Page scraping, engagement automation and any new production app.

## 5. Access Verification retirement and the `ACCESS_VERIFICATION` diagnostic

- Meta announced retirement of the separate Tech Provider Access Verification process on 2026-10-09. Direct retrieval of the retirement blog URL failed (HTTP 400) in this environment; the accessible official Access Verification legacy page (retrieved 2026-12-23) displays "Access Verification is no longer required" and links to the retirement post.
- Contradictory official pages retrieved the same day: Permissions reference still refers to advanced-access identity verification for Tech Provider apps; App Review submission guide still has a note/link that some permissions require access verification; Messenger use-case page still includes a Tech Provider upgrade step. These stale references cannot override the accessible retirement notice, but they prevent treating the matter as fully settled.
- Supplied permission diagnostics still show `requirements: ["ACCESS_VERIFICATION"]`, `eligible_actions: []`, `supporting_use_cases: []` for both new permissions. This could be legacy/stale state, an active eligibility gate, or another inconsistent provider state. **It is not claimed as the proven root cause.** The support ticket asks Meta to reconcile it.
- Remove active instructions telling the founder to initiate or await Access Verification; historical records (e.g. `business-verification.md`) preserve the warning. Do not change Tech Provider classification without understanding effects and explicit founder authorization.
- Do **not** assume the October retirement caused the current App Review submission blocker (section 6).

## 6. App Review administrative state

- Historical 2026-12-10 evidence (`evidence.json`): submission `2046630626259735` `ACTIONED`/approved; `can_submit:true`; `cannot_submit_reason:null`; privacy policy true; Business Verification true; compliance `compliant`; profile of requested privileges would show 3 baseline permissions (screencast step reported incomplete in requirements snapshot despite approval — record as-is, not reinterpreted).
- Latest supplied provider response (2026-12-23): current submission `2254673688788760` `UNSUBMITTED`; `pending:false`; submitted time null; requested privileges none/empty; `can_submit:false`; blocking reason "Cannot submit to App Review while a previous submission is in review."
- If both snapshots are accurate, the blocker appeared after 2026-12-10. Cause unknown; do not cancel drafts/delete submissions/change classification/work around. Escalated through the already-submitted support ticket.

## 7. Screencast and recording position

- No final recordings exist for the five-permission target; baseline historical submission approval does not prove new five-permission recordings are complete (historical requirements showed screencast steps incomplete in the snapshot).
- Storyboards for `business_management` and `pages_read_engagement` prepared in `06-recordings.md` and `.easymod/meta-app-review/screencast-storyboards.md`; recordings blocked on Meta clarification and reviewer environment.
- Never label an unrecorded screencast as complete; never show fabricated functionality, real merchant/customer data, tokens or credentials.

## 8. Source register (retrieved 2026-12-23 UTC)

| Source | URL | Result |
|---|---|---|
| Messenger Platform overview | `https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview` | Accessed; five permissions, dependencies, access levels, 24h/7d window, MESSAGING+MODERATE tasks |
| Permissions reference | `https://developers.facebook.com/documentation/development/permissions` | Accessed; prerequisites, token classes, allowed usage, screencast descriptions, stale identity-verification sentence |
| Facebook Login for Business | `https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business` | Accessed; configuration IDs, permissions, all-or-none grant warning |
| Messenger use case | `https://developers.facebook.com/documentation/development/create-an-app/messenger-use-case` | Accessed; business_management required, pages_read_engagement optional, stale Tech Provider step |
| App Review submission guide | `https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review/submission-guide` | Accessed; 30-day/2-day API testing rule, single-permission recordings, mode warning, stale access-verification note |
| Access Verification legacy page | `https://developers.facebook.com/documentation/development/release/access-verification` | Accessed; "Access Verification is no longer required"; legacy permission list; links retirement notice |
| Access Verification retirement blog | `https://developers.facebook.com/blog/post/2026/10/09/retiring-access-verification-for-tech-provider-apps/` | HTTP 400 in this environment — **not** claimed as directly retrieved |
| Business Verification | `https://developers.facebook.com/documentation/development/release/business-verification` | Accessed; Advanced Access requirement and app-role exception |
| Messenger policy | `https://developers.facebook.com/documentation/business-messaging/messenger-platform/policy` | Accessed; 24h standard window, 7-day ad/human-agent exceptions, automated-experience disclosure |
| Data Deletion Callback | `https://developers.facebook.com/documentation/development/create-an-app/app-dashboard/data-deletion-callback` | Accessed; callback/instructions URL requirement and JSON response contract |
| Graph API reference endpoint pages (`/user/businesses`, `/business/owned_pages`, `/page/conversations`, `/conversation/messages`, changelog versions) | Meta Graph reference URLs | HTTP 400 in this environment — endpoint-specific details remain **UNVERIFIED**; do not cite as verified evidence |
| Historical provider evidence | `EasyModerator-Meta-Review-Kit.zip` `evidence.json` (as_of 2026-12-10) | Historical snapshot only; labelled by date |

Where sources conflict (Access Verification retirement vs stale identity-verification/Tech Provider text; business_management screencast ads wording vs dependency use-case clause; diagnostics `ACCESS_VERIFICATION` vs retirement), the exact blocked decisions are: whether the two permissions are requestable now, whether dependency-only justification/screencasts are accepted, and whether classification action is required. These are escalated in the submitted support ticket; no fabricated resolution is recorded.
