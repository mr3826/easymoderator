# 05 — Reviewer steps (Main App production review path, allowlisted test shop)

**Status:** prepared 2026-12-24; **rehearsal NOT RUN** and reviewer-accessible production allowlist not yet enabled. This replaces the earlier isolated TestApp plan.

**App and environment:** Main App `saas-easymod` (`2040799330176198`), production `https://app.easymod.tech` / `https://api.easymod.tech`. The Main App webhook callback points to production `https://api.easymod.tech/webhooks/meta` and **must not be redirected or changed**. Review is proposed on production with **the new features limited to one allowlisted test shop ID** (`shop_pilot_features.meta_portfolio_discovery` and `meta_history_import`, default false; see `16-reviewer-environment.md`). Existing shops keep the current Login Configuration, see no change and are not asked to reconnect. The former read-only Page post reference and history preview are removed.

**Reviewer access:** provide an **EasyModerator test merchant login** for the allowlisted production review shop. Put the merchant email in the Meta form; enter the password **privately in the Meta form**. Never put the password in the repo, PR, chat, screenshots or recordings. **Do not include Facebook login credentials** or founder credentials. Do not use a TestApp login or TestApp assets.

**Preconditions (human handoff steps 1–8 in `14-founder-handoff.md`):** Tester added to Main App; Test Page under Tester control; Test Portfolio created with Tester admin and owning Test Page; the Test Page has a real synthetic past Messenger conversation thread with the second role account (created before the Page is connected through EasyModerator, so the import has history to fetch) and the second role account is ready to send test messages; new Main App Login Configuration granting `pages_show_list`, `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`, `business_management` stored as `META_LOGIN_CONFIG_ID_PORTFOLIO`; production review shop/merchant login created with synthetic data only; deployment approved; `META_PORTFOLIO_DISCOVERY_ENABLED=true` and `META_HISTORY_IMPORT_ENABLED=true` and **only the review shop** allowlisted for `meta_portfolio_discovery` and `meta_history_import`; privacy policy update approved/merged/deployed.

**Truthfulness:** captured flow must match real Meta consent and real Test Page data. Do not fake permission dialogs, Page lists, posts, messages or data; never put tokens, real customer data, unrelated Pages or private numeric IDs on screen. Use `06-recordings.md` for the single continuous recording.

## A. Standard connection path remains unchanged for existing shops

1. Open a clean browser session on `https://app.easymod.tech` and sign in with the EasyModerator test merchant login (the test shop is allowlisted; the control non-allowlisted shop is only for isolation checks, not the recording).
2. Open the Inbox/Channels connection surface. The ordinary **Connect Facebook Page / Add another Facebook Page** button is present. For an **unlisted** control shop, there is **no** “Find Pages in a Business Portfolio” button, no Past chats import panel, and the screen does **not** ask the user to reconnect an existing Page; `GET /api/channels/meta/oauth/capabilities` returns `portfolioDiscoveryEnabled:false`, `historyImportEnabled:false`, and `portfolioReason: null`. Do not record other shops.
3. Ordinary login keeps using the existing `META_LOGIN_CONFIG_ID` (existing production configuration). Existing shops keep the current configuration. No runtime `scope` parameter is ever sent; the consent dialog is driven by the server-side `config_id`.

## B. Opt-in Business Portfolio flow (allowlisted shop only; `business_management`)

1. On the review shop's connection surface, click **Find Pages in a Business Portfolio**. This calls initiate with `connectionPath: 'portfolio'` and the server uses `META_LOGIN_CONFIG_ID_PORTFOLIO` (the new five-permission Main App Login Configuration, not the standard configuration). The Meta permission dialog must be the real dialog showing the configured permissions; capture it as it appears. Never add or edit scopes at runtime.
2. Continue/allow as the Tester. The production callback verifies the token with `debug_token` (Main App identity + `business_management` provenance), then performs bounded `GET /me/businesses?fields=id,name` and `GET /{business-id}/owned_pages?fields=id,name` discovery. Only the Test Portfolio/Test Page from the Test Portfolio should be selected/connected; ignore or reject unrelated Pages.
3. Select the **Test Portfolio** and **Test Page**, then connect. The connected Page's existing verification/task checks and webhook subscription apply. Capture the real result state.
4. Negative/fallback checks (not necessarily in the recording): denying the permission shows the friendly permission-denied message with no selectable Pages; unavailable config shows the existing fallback without the portfolio control; a failed/empty discovery shows the honest empty/partial state. Unlisted shops never see this control and their existing connections are unaffected.
5. Stop: if Facebook does not offer the unapproved permission to the Tester, stop and check the app's mode and roles. Do not switch app mode without assessing the effect on live merchants.

## C. `business_management` outcome shown in the recording

The recording shows the Tester explicitly choosing the Test Portfolio/Test Page from real discovery and connecting it for messaging. It must not claim or show ads management, ad accounts, ads performance/insights, catalog writes or Business Manager writes; EasyModerator does not expose those. If Meta requires an ads-performance screencast, that remains the unresolved support-ticket question in `04-submission-copy.md`; do not fabricate an ads screen.

## D. Past-chat history import

`pages_read_engagement` — allowlisted shop only, Pages connected through Business Portfolio only.

1. With the review shop allowlisted (`meta_history_import=true`) and the env master switch `META_HISTORY_IMPORT_ENABLED=true`, connect the **Test Page** through the Business Portfolio flow above (pages_read_engagement is granted by the same portfolio Login Configuration; the import only runs for Pages connected through that configuration). The Inbox shows the **Past chats** panel with an **Import past chats** button; importing also starts automatically after a portfolio connection when both switches are on.
2. Click **Import past chats** if it has not already completed. The server job walks the Page's conversations updated in the last 90 days (at most 200 per Page) and reads the latest 20 messages per conversation with the server-held Page token and `appsecret_proof`; the panel shows queued/running progress (chats and messages imported) and then **Past chats imported**.
3. Open an imported conversation in the normal Inbox. Show the **"Past chats · partial history — latest 20 messages per chat from the last 90 days"** label, the imported messages in the thread, and any attachment placeholders (`not downloaded`); no files are downloaded. Show that imported chats create no unread/needs-reply/notifications, are view-only context for AI and orders, and a new message from the customer joins the imported thread under normal 24-hour rules.
4. Show the same real past Messenger thread on the second device / Facebook Page inbox so the reviewer can match the imported messages and timestamps. Do not show unrelated Pages or personal profiles, other shops' chats, tokens or private numeric IDs.
5. Truthful alternate states to check during rehearsal: gate off (unlisted shop sees no panel; `GET/POST /api/channels/meta/:channelId/history-import` returns 409 `FEATURE_DISABLED`); non-portfolio/legacy channel shows Business Portfolio reconnect guidance instead of a button; permission/token failure (Graph 10/200/294/403/190/463) shows the clear "Reconnect this Page through Business Portfolio to keep past-chat access, then try again" message; temporary Facebook error shows a retryable message. Imported history is partial by design (90 days, up to 200 chats, latest 20 messages). History import has only synthetic/local test coverage until this rehearsal; nothing is live-verified yet.

## Rehearsal record (fill before recording/submission)

| Check | Required observed result | Observed (UTC/operator) | Evidence |
|---|---|---|---|
| Environment | Main App `2040799330176198`; production app/API origins; webhook still `https://api.easymod.tech/webhooks/meta` (not redirected) | PENDING | planned |
| Allowlist | review shop capabilities portfolio/historyImport true; control shop false/null; no reconnect prompt | PENDING | planned |
| Reviewer login | EasyModerator test merchant login works; password delivered privately in Meta form only; no Facebook credentials included | PENDING | planned |
| Standard path | ordinary connect unchanged; existing production `META_LOGIN_CONFIG_ID` still used | PENDING | planned |
| Portfolio flow | real five-permission dialog; Test Portfolio/Test Page selected and connected; granted/denied/partial/no-business checks | PENDING | planned |
| Messaging | send from second role account; reply from EasyModerator Inbox; delivered in Messenger | PENDING | planned |
| Past-chat import | Import past chats imports Test Page's past Messenger thread into the Inbox, labelled partial, attachment placeholders, view-only; matching thread on second device; non-allowlisted hidden; permission error shows portfolio reconnect guidance | PENDING | planned |
| Recording | one continuous flow per `06-recordings.md`; no tokens/real customer data/unrelated Pages/private IDs | PENDING | planned |

**Current status:** NOT RUN — no reviewer-accessible production allowlist/flags/deployment or screencast exists yet.
