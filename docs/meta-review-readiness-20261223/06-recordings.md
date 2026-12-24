# 06 — Screencast storyboard: one continuous Main App review flow

**Status:** script only — **NOT RECORDED**. No screencast file exists yet. Do not claim recordings exist until captured on the allowlisted Main App production review shop.

## Recording rules

- **One continuous flow, no cuts or stitched segments.** Record the whole flow in a single take from the merchant sign-in to the matching Facebook Test Page posts. If the Meta Dashboard asks for a clip per permission, derive timestamped chapters from this same continuous recording; do not fabricate a separate edit or fake screens.
- **Environment:** Main App `saas-easymod` (`2040799330176198`), production `https://app.easymod.tech` / `https://api.easymod.tech`. Main App webhook callback stays production `https://api.easymod.tech/webhooks/meta`; never redirect it. Both new features are enabled only for the allowlisted review shop (`16-reviewer-environment.md`).
- **Assets:** Tester role on Main App; Test Page with full control for Tester; Test Portfolio owned by Test Portfolio with Tester as admin and owning Test Page; a few text-only published posts on Test Page; a second role account to send a test message. Use synthetic/test data only; labels **Tester**, **Test Page**, **Test Portfolio**.
- **On-screen hygiene:** no access tokens, app secrets, passwords (merchant password typed only in fields masked/off-screen), raw test asset IDs, real customer names/messages/orders, unrelated Pages or personal profiles. Close unrelated tabs/notifications; use a clean browser profile; hide bookmark bars and URL query strings containing codes/state. English UI.
- **Truthfulness:** show the real Meta permission dialog, real discovery, real messaging, real Page posts fetched by the app and the same real posts on Facebook. Do not mock, fabricate, or claim ads-performance screens (unresolved support-ticket question; see `04-submission-copy.md`).
- **Duration target:** roughly 3–5 minutes, 1080p or higher, legible text; keep the test message/reply wait short (prepare the second role account before recording).

## Pre-recording checklist

- [ ] Human handoff steps 1–8 complete; PR #451 privacy policy approved/merged/deployed before submission; review build deployed.
- [ ] Review shop allowlisted (`meta_portfolio_discovery=true`, `meta_page_post_reference=true`) with env master switches on; control shop flags off; capabilities verified true for review shop / false for control shop; existing shops not asked to reconnect.
- [ ] New Main App Login Configuration (five scopes) stored as `META_LOGIN_CONFIG_ID_PORTFOLIO`; existing `META_LOGIN_CONFIG_ID` unchanged; no runtime `scope`.
- [ ] Review merchant account has synthetic shop data only; EasyModerator test merchant login known; password handled privately (not on screen, not in repo/PR/chat).
- [ ] Test Page has a few text posts; second role account ready; Test Page not currently connected (or agree the starting state: clean start with no connected channel for the portfolio connect step).
- [ ] Recording tool set to capture one continuous take; clean browser session; notifications muted; any unrelated tabs closed.

## Continuous storyboard

| Time (target) | Screen / action (uninterrupted) | What it proves | Permission chapters |
|---|---|---|---|
| 0:00–0:20 | Open `https://app.easymod.tech` in the clean browser. Show the EasyModerator sign-in page. Sign in with the **EasyModerator test merchant** email; password is entered only in the masked field and never spoken/shown. Land on the review shop's Inbox/dashboard (synthetic data only). | Merchant sign-in; reviewer-accessible test merchant path exists. | Access/setup |
| 0:20–0:40 | Navigate to the Channels / Facebook connection surface for the review shop. Show the standard connection screen and the opt-in **Find Pages in a Business Portfolio** button. Point out the standard connect button remains the ordinary path. | Existing standard path unchanged; opt-in path visible only for the allowlisted shop. | `pages_show_list` context |
| 0:40–1:15 | Click **Find Pages in a Business Portfolio**. Meta's real permission dialog appears (driven by server-side `config_id` = `META_LOGIN_CONFIG_ID_PORTFOLIO`; no runtime `scope`). Hold briefly so the permission list is readable; continue/allow as Tester. Return to EasyModerator with the real callback result. | Actual five-permission consent dialog for the Main App Login Configuration; real OAuth flow. | `pages_show_list`, `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`, `business_management` |
| 1:15–1:50 | On the portfolio picker, show **Business Portfolio** discovery results. Open/select **Test Portfolio** and select **Test Page** (only those; do not show unrelated Pages). Click Connect. Wait for **Connected** confirmation / page card for the Test Page. | Merchant explicitly picks Test Portfolio and Test Page; bounded discovery and connection. | `business_management`, `pages_show_list` |
| 1:50–2:20 | Open the Inbox for the Test Page. From the prepared second role account, send a test message to the Test Page. Refresh/wait so the real webhook-delivered conversation appears in EasyModerator. Open the conversation; show the message. | Real messaging webhook path on production Main App for the allowlisted shop; no mock conversation. | `pages_messaging`, `pages_manage_metadata` |
| 2:20–2:50 | In the same conversation, type and send a short test reply from EasyModerator. Show the reply in the thread; then show it arriving on the second role account's device (prepared side-by-side or second device within the same take so the merchant session stays continuous). Keep customer/test-message content synthetic and non-sensitive. | Merchant can reply from EasyModerator; two-way messaging works. | `pages_messaging` |
| 2:50–3:30 | Return to the Inbox for the connected Test Page. Show the **Recent Page posts** panel and click **View Page posts**. Show loading, then the real post cards returned by the app (up to 10 recent Test Page posts with their text/time). Briefly show the read-only/truthfulness notices: reference only, catalog/prices/stock not auto-filled, no edit/publish controls. | Read-only Page post reference works behind allowlist + `META_PAGE_POST_REFERENCE_ENABLED`; data fetched live from Meta. | `pages_read_engagement` |
| 3:30–4:15 | Open a second browser tab/window to the public **Test Page** Facebook posts. Show the same text posts and timestamps that appeared in the Inbox panel. (Keep the EasyModerator merchant session visible or return to it; no unrelated Pages/profile content.) End on the matching posts or the Inbox panel. | Posts in EasyModerator are the same real posts shown on Facebook; no fabricated content. | `pages_read_engagement` |
| 4:15–4:30 | Optional brief end card: identify the Main App/shop as the test merchant workspace and state no other merchants/customers are shown. Stop recording (single take). | Clean ending; no secrets/IDs/real customer data on screen. | — |

## Permission-to-segment map (for Meta Dashboard fields)

- **`business_management`:** 0:40–1:50 — real consent dialog via `META_LOGIN_CONFIG_ID_PORTFOLIO`, then Test Portfolio and Test Page selected from real business/owned-Page discovery and connected. No ads screens claimed.
- **`pages_read_engagement`:** 2:50–4:15 — real View Page posts panel showing the connected Test Page's posts, then the same posts on the public Facebook Test Page.
- **`pages_show_list`:** 0:40–1:50 (and standard connection context 0:20–0:40) — Test Portfolio/Test Page selection and connection.
- **`pages_messaging`:** 1:50–2:50 — inbound test message appears and merchant sends a reply.
- **`pages_manage_metadata`:** 1:15–1:50 and 1:50–2:20 — Page connected and subscribed so the webhook delivers the test conversation; do not claim or show unrelated metadata writes.

## Post-recording QA (before upload/submission)

- [ ] Single continuous take verified (no cuts/stitching); real Meta dialog and real data visible; matching Test Page posts on Facebook at the end.
- [ ] No tokens, app secret, passwords, raw test asset IDs, codes/state query strings, real customer data, unrelated Pages or personal profile details on screen; review audio/transcript for accidental secrets.
- [ ] File hash, duration, capture UTC time, operator, shop ID (private) and store location recorded in the private evidence store (not in Git).
- [ ] Re-watch against `05-reviewer-steps.md`; fill the rehearsal record; only then mark recording evidence as captured. If anything failed or Facebook did not show the real permission dialog, stop and fix; do not fabricate or edit around it.
- [ ] If Facebook will not grant an unapproved permission to the Tester, stop and check the app's mode and roles; do not switch app mode without assessing the effect on live merchants.
