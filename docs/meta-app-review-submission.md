# Meta App Review — Submission Sheet

> **Supersession note — 2026-12-23 (M03 revised mission).** The founder approved pursuing the five-permission Messenger baseline (`pages_show_list`, `pages_manage_metadata`, `pages_messaging` preserved + `pages_read_engagement`, `business_management` pursued). Checklist/permission statements below saying the two new permissions are not in the review request (including item 3 "Keep it that way") are superseded as target guidance; they remain the deployed baseline until approval and controlled activation. Existing production Login Configuration `1685388446490514` remains unchanged; use separate server-selected configurations (never runtime `scope`). The Meta support ticket is already submitted — do not duplicate. App Review submission is currently blocked (`can_submit:false`, "Cannot submit to App Review while a previous submission is in review"); both new permissions report `eligible_actions:[]`, `requirements:["ACCESS_VERIFICATION"]`, API testing `NOT_STARTED` 0/1. Current packets/plans: `docs/meta-review-readiness-20261223/` (`01-permissions.md`, `04-submission-copy.md`, `08-evidence-register.md`, `09-api-testing-plan.md`, `14-founder-handoff.md`). Access Verification is retired; do not start/await it.

**App:** EasyModerator · **App ID:** `2040799330176198` (Dashboard display name still reads `saas-easymod`; rename before recording)
**Graph API:** v22.0 · **Login product:** Facebook Login for Business
**Business Verification:** ✅ Verified
**Last updated:** 2026-08-20 (Messenger-only launch; Facebook only)
**Dashboard audit:** every value below verified against the live dashboard on 2026-08-20.

> **Status note, 2026-09-22 (updated).** The app is **Live**; `public_profile` and all three `pages_*` permissions are at **Advanced Access**; compliance is clean and App Review was approved on 2026-09-20. Statements below that the app is still in Development are superseded.
>
> The login product is confirmed as **Facebook Login for Business**, driven by the **User access token** Login Configuration `1685388446490514`. The configuration — not the runtime `scope` parameter — owns the Page permissions, and the login dialog now carries `config_id`. The system-user configuration `35885387384409543` is preserved but **not** the production login path. This resolved the "Feature unavailable" login outage.
>
> **Historical only:** Tech Provider Access Verification was previously described as submitted/in review. Meta retired that separate process on 2026-10-09; do not start or await it. External-merchant access remains UNVERIFIED until current App Review/Advanced Access and token-grant evidence proves it.
>
> **Supersession note — 2026-12-21 (Mission 02).** Meta's
> [October 9, 2026 announcement](https://developers.facebook.com/blog/post/2026/10/09/retiring-access-verification-for-tech-provider-apps/)
> **retired the separate Tech Provider Access Verification process**. The in-review
> status above and pre-submit checklist item 12 (NOT STARTED / deadline 2026-10-19) are
> **superseded** and preserved as history. Business Verification, App Review, privacy
> obligations, Data Use Checkup and all internal safety gates remain binding; this
> retirement does **not** enable AUTO or any automation mode. External-merchant access
> remains UNVERIFIED. Reconciliation:
> [meta-portfolio-onboarding-20261221/02-evidence-reconciliation.md](meta-portfolio-onboarding-20261221/02-evidence-reconciliation.md) §R.1.

Paste-ready values for the Meta App Dashboard. Process and video script live in
[META_APP_REVIEW_MASTER_GUIDE.md](META_APP_REVIEW_MASTER_GUIDE.md).

## Dashboard Values

| Dashboard field | Value |
|---|---|
| App Domains | `easymod.tech` |
| App Icon | upload `EasyMod-frontend/public/icon-1024.png` (1024×1024) |
| Privacy Policy URL | `https://easymod.tech/privacy-policy` |
| Terms of Service URL | `https://easymod.tech/terms` — **not** `/terms-of-service`, which 404s |
| Support / contact email | `support@easymod.tech` (privacy enquiries: `privacy@easymod.tech`) |
| Category | Business / Messaging |
| Webhook Callback URL | `https://api.easymod.tech/webhooks/meta` |
| Webhook Verify Token | value of production `META_WEBHOOK_VERIFY_TOKEN` |
| Data Deletion Request Callback URL | `https://api.easymod.tech/webhooks/meta/data-deletion` |
| Deauthorize Callback URL | `https://api.easymod.tech/webhooks/meta/deauthorize` |
| Valid OAuth Redirect URI | `https://app.easymod.tech/channels/oauth-callback` — must match production `META_OAUTH_REDIRECT_URI` exactly |

Use the **apex domain** everywhere. `www.easymod.tech` 301-redirects to the apex,
and Meta treats a 301 in an OAuth redirect URI as a mismatch.

Webhook subscription field: **`messages` on the `page` object only.**

After saving the webhook config, confirm the verify-token handshake with the
self-check in
`EasyMod-backend/.easymod/meta-app-review/compliance-checklist.md` (item 5) — a
mismatch between the pasted token and `META_WEBHOOK_VERIFY_TOKEN` makes "Verify
and Save" fail with no useful error.

## Permission Use Text

**1. `pages_show_list`**

> EasyModerator uses this permission after Facebook Login to call `GET /me/accounts`, then intersects the returned Pages with Meta `debug_token` granular permission target IDs. The merchant sees and can connect only the Facebook Page(s) they selected/authorized in Facebook. Pages not selected in Facebook are not shown and are rejected by the connect endpoint.

**2. `pages_messaging`**

> EasyModerator uses this permission to operate a shared Facebook Messenger inbox for the connected Page. We receive direct customer DMs through the `messages` webhook and send AI-assisted or human replies through `POST /me/messages` with the Page token. We do not use this permission for comments or public-comment automation.

**3. `pages_manage_metadata`**

> EasyModerator uses this permission to subscribe, verify, and unsubscribe the connected Page's webhook subscription through `/{page-id}/subscribed_apps`. The app subscribes only to the `messages` field so direct Messenger DMs can arrive in real time.

## Notes To Reviewer

> EasyModerator is a Facebook Page Messenger inbox with AI-assisted customer replies and order support, built for small retailers in Bangladesh. Sign in to the test instance at `https://app.easymod.tech/signin` with the supplied credentials. You will land on the dashboard. In the left sidebar (or the mobile account menu), click **Chat Settings** (direct URL: `https://app.easymod.tech/manage-shop/channels`). Before connecting, you can expand **"What permissions are needed?"** to see the same three permissions listed in-app. Click **Connect Facebook Page**, authorize the supplied Facebook Page, and select it in the picker. The connected channel card shows connection, webhook, and token health, and a **Test** button that re-verifies the webhook subscription on demand.
>
> Then send a direct Messenger DM to that Page from the supplied tester customer account. The message appears in **Messages** (the shared inbox) and can be answered either by the AI-assisted reply or by typing a manual reply — both are delivered to the customer through Messenger. Comment-to-DM, Page post keyword automation, public comment replies, and comment-triggered DMs are not part of this launch, are not implemented in the product, and are not requested in App Review.
>
> While the app is in Development mode, Meta only delivers webhook events from users with an app role. Please use the provided customer tester account to send the inbound message.
>
> Three behaviours are intentional and are not defects: Messenger postbacks (for example a "Get Started" button) are not subscribed, because this release subscribes only to the `messages` field; out-of-window AI/system order-support follow-ups use the `POST_PURCHASE_UPDATE` Send API tag (live Meta delivery for that path is still a verification item, so it is not part of the screencast claim); and out-of-window manual/agent replies are blocked outright rather than tagged, since the correct tag for that case (`HUMAN_AGENT`) requires a separate Meta permission this app has not requested.

## Pre-Submit Checklist

1. ⚠️ **SUPERSEDED 2026-12-23 for the five-permission target** (historical 2026-08-20 record preserved): the prior App Review request contained only `pages_show_list`, `pages_messaging`, `pages_manage_metadata`. The founder now approved pursuing `pages_read_engagement` + `business_management` as additional target permissions via separate server-selected configurations; current submission is blocked (`can_submit:false`) and the support ticket is already submitted. See top note and `docs/meta-review-readiness-20261223/`.
2. ✅ Webhook subscription uses only the `messages` field on the `page` object. Verified 2026-08-20.
3. ⚠️ **SUPERSEDED 2026-12-23 (target update; historical 2026-08-20 fact preserved):** `pages_read_engagement`, `pages_manage_engagement`, `business_management`, `ads_management` and `instagram_*` were not absent from the dashboard — Business apps carry them at Standard access (historical traffic figures above). For the founder-approved five-permission target, `pages_read_engagement` and `business_management` are now **intended review permissions** via a separate server-selected configuration once Meta clarifies requestability; do not add them at runtime or to the ordinary production configuration. `pages_manage_engagement`, `ads_management`, `instagram_*` remain out of scope. Existing production login config stays baseline (three permissions).
4. Screencast demonstrates direct Messenger DM only, in one take, with the Facebook consent dialog visible.
5. Test Page and tester customer account are added to App Roles, **and the invites are accepted from those accounts** — a pending invite does not enable webhook delivery.
6. Privacy policy and Terms URLs resolve without authentication.
7. ✅ Data deletion and deauthorize callback URLs are configured. Verified 2026-08-20: Settings → Basic → User data deletion is set to **Data deletion callback URL** = `https://api.easymod.tech/webhooks/meta/data-deletion`, and both endpoints answer a bare POST with `400 {"error":"Missing signed_request"}`.
8. App icon uploaded.
9. Reviewer credentials entered in the Dashboard's test-credentials fields, not just in the notes box — and **2FA is disabled** on that account.
10. Reviewer account has an active subscription, conversation usage under 75%, and populated products/business info, so no setup checklist or upgrade banner greets the reviewer.
11. ✅ Business Verification complete — **HexaByte Technologies**, ID `1268762121859445`, Verified (confirmed 2026-08-20).
12. ⛔ ~~**Access Verification (Tech Provider) — NOT STARTED. Deadline 2026-10-19.** Separate gate from App Review and not satisfied by it. `pages_show_list` sits in the dashboard's Tech-Provider-gated section, so without it every merchant who lacks a role on the app fails with error 100 once the app goes Live. Only a Business admin can complete it; ~5-day decision. Procedure: `.easymod/meta-app-review/business-verification.md` §6.~~
    **SUPERSEDED 2026-12-21 (Mission 02):** Meta retired the separate Tech Provider Access Verification process on 2026-10-09 (supersession note at top of this sheet). Item preserved as history; it is no longer a gate. Business Verification, App Review, privacy obligations and internal safety gates remain binding; this retirement does not enable AUTO. External-merchant access remains UNVERIFIED.
13. ⬜ App Mode is still **Development**. Advanced Access to `pages_messaging` goes live for non-testers only after App Review approves *and* the app is switched to Live.

### Known drift from this sheet (2026-08-20)

| Field | This sheet says | Dashboard has |
|---|---|---|
| Display name | rename before recording | still `saas-easymod` |
| Support / contact email | `support@easymod.tech` | `info@easymod.tech`, unverified |
| Category | Business / **Messaging** | `Business and pages`, no sub-category |

API-call prerequisite is satisfied for all three requested permissions —
`pages_messaging` 172, `pages_show_list` 114, `pages_manage_metadata` 112 calls
logged as of 2026-08-20, well past the "at least 1 within 30 days" bar.
