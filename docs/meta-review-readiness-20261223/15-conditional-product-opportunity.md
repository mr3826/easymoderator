# 15 — Conditional product opportunity: read-only merchant Page post reference

> **Superseded 2026-12-25:** the founder's past-chat history-import decision removed the read-only Page post reference (endpoint, provider method, service, panel, tests) and the history preview. The same `pages_read_engagement` capability is now **past Messenger chat import into the normal inbox** (read-only partial history, last 90 days / max 200 conversations / latest 20 messages, attachment placeholders only, env `META_HISTORY_IMPORT_ENABLED` + per-shop `shop_pilot_features.meta_history_import`, portfolio-connected Pages only). See `01-permissions.md`, `04-submission-copy.md`, `05-reviewer-steps.md`, `06-recordings.md`, `16-reviewer-environment.md`, `readiness.json`. Everything below is preserved as the historical 2026-12-24 record of the superseded Page-post approach.

**Status (2026-12-24):** **IMPLEMENTED REPO-SIDE BEHIND A DEFAULT-OFF FLAG** under the founder's limited M03 suspension lift (authorization recorded in `00-decision.md` and below). No permission request, production flag, Login Configuration, Meta dashboard, App Review submission or deployment was changed. Live provider behavior remains **NOT VERIFIED**; all tests are local/mocked.

**Earlier status (2026-12-23):** CONDITIONAL CANDIDATE — NOT IMPLEMENTED; awaiting Meta's answer and a separate founder decision under mission §17.

## 2026-12-24 authorization and implementation record

- **Founder authorization:** the founder lifted the M03 suspension for the bounded repo-side work items listed in the 2026-12-24 task brief only. This explicitly includes building the read-only Page post reference without waiting for Meta's answer. The suspension remains in effect for all other speculative M03 work; Meta-dependent steps remain PROVIDER_RESPONSE_WAITING.
- **Backend:** `GET /api/channels/meta/:channelId/page-posts` (authenticated + shop-scoped) behind `META_PAGE_POST_REFERENCE_ENABLED` (default `false`; also rendered false in `.env.example`, `render-production-env.js`, both CI default blocks). Flag off returns `409 FEATURE_DISABLED` before any channel read and before any Graph call; capabilities reports `pagePostReferenceEnabled: false`. Cross-tenant channel selection is `404` and never reaches the service/provider; a non-connected channel or absent server-held token is `409 CHANNEL_NOT_CONNECTED`.
- **Graph adapter:** `MetaMessengerProvider.listPagePosts` performs one read-only `GET /{page-id}/posts?fields=id,message,created_time&limit<=10` with the server-held Page token and `appsecret_proof`; no paging URL is followed; no comments, followers, insights, reactions or writes are requested. Missing `pages_read_engagement` maps to `409 PAGE_POSTS_PERMISSION_DENIED`; a revoked/expired Page token maps to `409 PAGE_POSTS_TOKEN_INVALID`; all other failures/malformed 200s map to `502 PAGE_POSTS_UNAVAILABLE` with no Graph message or token in the response.
- **Service/DTO:** `meta-page-posts.service.js` returns only opaque per-response post keys, the post text (capped at 2000 chars) and an ISO creation time. Provider IDs and tokens never leave the module; malformed or text-less rows are dropped with an honest `partial: true` / `PAGE_POSTS_PARTIAL`. **Nothing is persisted** — there is no model, migration, catalog/price/stock mutation, or copy action.
- **Frontend:** `PagePostReferencePanel` in the Inbox renders only when the server capability is true; it offers loading, empty, permission-denied, reconnect (revoked token), unavailable and partial states with Bangla and English copy, an explicit read-only notice, and the note that the product catalog remains the source of truth. It is not auto-filling anything.
- **Tests:** backend provider/service/controller tests plus gate-default pins cover flag off, cross-tenant denial, missing grant, revoked token, malformed responses and no-provider-id leakage; frontend panel tests cover all states and Bangla copy.
- **Privacy policy:** draft updates for both permissions are in a separate commit marked **pending founder/legal approval**; nothing was published by this work.

### How the Login Configuration grant reaches this feature without forcing existing merchants to reconnect

- Permissions are owned by the server-side Meta Login Configuration (`config_id`); no runtime `scope` parameter was added anywhere.
- A merchant's stored Page token carries whatever scopes were granted when that Page was connected. When the portfolio Login Configuration configured for the reviewer environment includes `pages_read_engagement` (and `business_management`), the existing portfolio connection path exchanges the code server-side and `connectPage` stores the resulting Page credential — that stored token reaches this feature with no client-side change.
- Existing merchants connected under the three-permission baseline are **not forced to reconnect**: the flag defaults off, so nothing changes for them; if the flag is enabled later, a Page whose token lacks `pages_read_engagement` simply receives `PAGE_POSTS_PERMISSION_DENIED` and the panel shows the localized reconnect/permission-denied guidance while all messaging features continue unchanged. Reconnecting through the configuration that includes the grant refreshes the stored credential.
- No production Login Configuration was modified; adding `pages_read_engagement` to the ordinary/portfolio configurations is a founder/operator action recorded in `14-founder-handoff.md`.

## Why this exists

`pages_read_engagement` is in the founder-approved five-permission target, but EasyModerator currently has no standalone feature that displays Page-post content. Official Messenger use-case documentation lists `pages_read_engagement` as optional, while the permissions reference allowed-usage text and screencast wording expect Page content visibility. The Meta support ticket asks whether dependency-only justification is accepted. If Meta requires an independently demonstrable use case, a merchant-controlled read-only reference workflow is the narrowest legitimate candidate; we must not invent advertising functionality or unrelated content scraping.

## Proposed workflow (if separately approved)

- An authorized merchant, while handling customer inquiries in the Inbox, can view a read-only list of **their own connected Page's published posts** (or selected post references) to reference current offers.
- Use only the explicitly authorized connected Page; read only that Page's published content with the approved Page token and permission.
- Display the reference beside the existing product picker; the merchant manually decides whether to quote/copy anything into a reply or create a product.
- Preserve the existing product catalog as the commercial source of truth. Facebook captions are unstructured reference text, not verified prices, stock, variants or availability.
- No write operations, no automatic order/catalog creation, no scraping of other Pages, no follower/comment/insights collection, no engagement automation.

## Guardrails if later implemented

- **Authorization:** only connected/authorized Page content; server-side config-driven login remains unchanged; no new runtime `scope`; tenant and Page isolation enforced on every read/write.
- **Data handling:** respect provider retention/deletion and token lifecycle; no raw metadata exposure; sanitize rendered content; avoid storing post content beyond what the feature needs; define deletion handling.
- **Catalog integrity:** require explicit merchant review/confirmation before creating or updating catalog records; label Facebook text as unverified customer-facing reference; never auto-populate price/stock/variants from captions.
- **UX/UI guardrails:** accessible, minimal, bilingual (Bangla/English) copy, honest empty/denied/loading/error states, no dark patterns, no hidden authorization bypass; graceful degradation if permission revoked or Page unavailable.
- **Evidence:** any implementation must add focused tests, a reviewer flow, and record the permitted Page-content use in privacy policy and App Review copy.

## Evaluation for Bangladeshi merchants

Potential value is real for Facebook-native live-commerce sellers who publish offers and price posts and answer Messenger inquiries manually. It reduces tab-switching and copy errors while keeping the merchant in control. The value is only realized if Meta confirms `pages_read_engagement` is needed as standalone evidence or if merchants later need this reference workflow; it should not be built merely to "manufacture" permission eligibility.

## Decisions status

1. **Meta's authoritative answer** on dependency-only justification for `pages_read_engagement` and screencast requirements — still pending (`SUBMITTED_AWAITING_META_RESPONSE`). The founder authorized building the read-only feature without waiting for this answer; submission still waits for it.
2. **Founder approval of the scoped workstream** — GRANTED 2026-12-24 for the bounded repo-side implementation described above (flag default off). Product activation remains a separate decision in step 11 of `14-founder-handoff.md`.
3. **Legal approval of retention/deletion and privacy wording** — PENDING: the draft privacy policy changes are in a separate commit marked for founder/legal approval and are not published.

Keep **Business Asset User Profile Access** as a separate future permission workstream. Exclude unrelated Instagram, WhatsApp, Ads, public Page scraping and engagement automation from this mission.
