# 05 — Reviewer steps (Main App production review path, allowlisted test shop)

**Status:** prepared 2026-12-24; **rehearsal NOT RUN** and reviewer-accessible production allowlist not yet enabled. This replaces the earlier isolated TestApp plan.

**App and environment:** Main App `saas-easymod` (`2040799330176198`), production `https://app.easymod.tech` / `https://api.easymod.tech`. The Main App webhook callback points to production `https://api.easymod.tech/webhooks/meta` and **must not be redirected or changed**. Review is proposed on production with **both new features limited to one allowlisted test shop ID** (`shop_pilot_features.meta_portfolio_discovery` and `meta_page_post_reference`, default false; see `16-reviewer-environment.md`). Existing shops keep the current Login Configuration, see no change and are not asked to reconnect.

**Reviewer access:** provide an **EasyModerator test merchant login** for the allowlisted production review shop. Put the merchant email in the Meta form; enter the password **privately in the Meta form**. Never put the password in the repo, PR, chat, screenshots or recordings. **Do not include Facebook login credentials** or founder credentials. Do not use a TestApp login or TestApp assets.

**Preconditions (human handoff steps 1–8 in `14-founder-handoff.md`):** Tester added to Main App; Test Page under Tester control; Test Portfolio created with Tester admin and owning Test Page; a few text posts on Test Page; second role account ready to send test messages; new Main App Login Configuration granting `pages_show_list`, `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`, `business_management` stored as `META_LOGIN_CONFIG_ID_PORTFOLIO`; production review shop/merchant login created with synthetic data only; deployment approved; both env master switches on and **only the review shop** allowlisted; privacy draft PR #451 approved/merged/deployed.

**Truthfulness:** captured flow must match real Meta consent and real Test Page data. Do not fake permission dialogs, Page lists, posts, messages or data; never put tokens, real customer data, unrelated Pages or private numeric IDs on screen. Use `06-recordings.md` for the single continuous recording.

## A. Standard connection path remains unchanged for existing shops

1. Open a clean browser session on `https://app.easymod.tech` and sign in with the EasyModerator test merchant login (the test shop is allowlisted; the control non-allowlisted shop is only for isolation checks, not the recording).
2. Open the Inbox/Channels connection surface. The ordinary **Connect Facebook Page / Add another Facebook Page** button is present. For an **unlisted** control shop, there is **no** “Find Pages in a Business Portfolio” button and the screen does **not** ask the user to reconnect an existing Page; `GET /api/channels/meta/oauth/capabilities` returns portfolio/page-posts flags false and `portfolioReason: null`. Do not record other shops.
3. Ordinary login keeps using the existing `META_LOGIN_CONFIG_ID` (existing production configuration). Existing shops keep the current configuration. No runtime `scope` parameter is ever sent; the consent dialog is driven by the server-side `config_id`.

## B. Opt-in Business Portfolio flow (allowlisted shop only; `business_management`)

1. On the review shop's connection surface, click **Find Pages in a Business Portfolio**. This calls initiate with `connectionPath: 'portfolio'` and the server uses `META_LOGIN_CONFIG_ID_PORTFOLIO` (the new five-permission Main App Login Configuration, not the standard configuration). The Meta permission dialog must be the real dialog showing the configured permissions; capture it as it appears. Never add or edit scopes at runtime.
2. Continue/allow as the Tester. The production callback verifies the token with `debug_token` (Main App identity + `business_management` provenance), then performs bounded `GET /me/businesses?fields=id,name` and `GET /{business-id}/owned_pages?fields=id,name` discovery. Only the Test Portfolio/Test Page from the Test Portfolio should be selected/connected; ignore or reject unrelated Pages.
3. Select the **Test Portfolio** and **Test Page**, then connect. The connected Page's existing verification/task checks and webhook subscription apply. Capture the real result state.
4. Negative/fallback checks (not necessarily in the recording): denying the permission shows the friendly permission-denied message with no selectable Pages; unavailable config shows the existing fallback without the portfolio control; a failed/empty discovery shows the honest empty/partial state. Unlisted shops never see this control and their existing connections are unaffected.
5. Stop: if Facebook does not offer the unapproved permission to the Tester, stop and check the app's mode and roles. Do not switch app mode without assessing the effect on live merchants.

## C. `business_management` outcome shown in the recording

The recording shows the Tester explicitly choosing the Test Portfolio/Test Page from real discovery and connecting it for messaging. It must not claim or show ads management, ad accounts, ads performance/insights, catalog writes or Business Manager writes; EasyModerator does not expose those. If Meta requires an ads-performance screencast, that remains the unresolved support-ticket question in `04-submission-copy.md`; do not fabricate an ads screen.

## D. Read-only Page post reference (`pages_read_engagement`) — allowlisted shop only

1. With the review shop allowlisted (`meta_page_post_reference=true`) and the env master switch `META_PAGE_POST_REFERENCE_ENABLED=true`, open the Inbox for the connected **Test Page**.
2. The **Recent Page posts** panel appears with a **View Page posts** button. Click it; the server calls `GET /{page-id}/posts?fields=id,message,created_time&limit=10` with the server-held Page token and `appsecret_proof`. Show the loaded cards; verify they match the text posts previously published on the Test Page.
3. Show the read-only/truthfulness notices: posts are unverified reference text; the catalog/prices/stock are not auto-filled; there are no edit, publish, reply-with-post, catalog-write or comment controls. Content is fetched live and not stored.
4. Show the same posts on the public Facebook **Test Page** (same browser/second tab) so the reviewer can match text and timestamps. Do not show unrelated Pages or personal profiles.
5. Truthful alternate states to check during rehearsal: loading; empty; permission-denied guidance if the connected Page token lacks the grant (existing connections still work; no forced reconnect); revoked-token/reconnect guidance; temporary error. Non-allowlisted shops see no panel and no reconnect prompt. Page posts data is live-verified only after this rehearsal; until then it is locally/mock-tested only.

## Rehearsal record (fill before recording/submission)

| Check | Required observed result | Observed (UTC/operator) | Evidence |
|---|---|---|---|
| Environment | Main App `2040799330176198`; production app/API origins; webhook still `https://api.easymod.tech/webhooks/meta` (not redirected) | PENDING | planned |
| Allowlist | review shop capabilities true/true; control shop false/null; no reconnect prompt | PENDING | planned |
| Reviewer login | EasyModerator test merchant login works; password delivered privately in Meta form only; no Facebook credentials included | PENDING | planned |
| Standard path | ordinary connect unchanged; existing production `META_LOGIN_CONFIG_ID` still used | PENDING | planned |
| Portfolio flow | real five-permission dialog; Test Portfolio/Test Page selected and connected; granted/denied/partial/no-business checks | PENDING | planned |
| Messaging | send from second role account; reply from EasyModerator Inbox; delivered in Messenger | PENDING | planned |
| Page posts | View Page posts shows Test Page posts matching Facebook; read-only; non-allowlisted hidden | PENDING | planned |
| Recording | one continuous flow per `06-recordings.md`; no tokens/real customer data/unrelated Pages/private IDs | PENDING | planned |

**Current status:** NOT RUN — no reviewer-accessible production allowlist/flags/deployment or screencast exists yet.
