# Appendix C — Meta Readiness (code-grounded, read-only)

Chat & Storefront consolidation mission · 2026-12-21 · to be committed as
`docs/chat-storefront-consolidation-20261221/03-meta-readiness-appendix.md`

> **Read-only code-trace appendix.** Branch context: main `e1e079a5`, mission
> chat-storefront consolidation (`feat/chat-settings-storefront-setup-20261221`).
> Produced entirely by tracing this checkout's code and repo docs — **no Meta
> dashboard, no Meta API call and no Meta auth was touched producing it**.
> Evidence-boundary sanitized: no access tokens, app/secret values, page IDs, user
> emails or merchant identifiers appear in this document; every identifier is
> referenced by shape description or by file:line citation only.

**Scope discipline.** This appendix is a read-only assessment for the founder, who
alone decides whether to submit anything to Meta. Nothing here was submitted, no
permission was requested, no dashboard was modified, no live call was made, and no
Meta credential or page identifier is reproduced in this document. Every statement is
labelled:

- **CODE** — traced in this checkout; file:line given.
- **DOC-CLAIM(dated)** — a repo document asserts it, at the stated check date; not
  re-verified here.
- **UNVERIFIED** — cannot be answered from code in this session; the row states exactly
  what the founder must look at.

All paths are relative to the checkout root
`D:/easymod/_wt-chat-storefront-20261221/`.

---

## C.1 Current Meta surface, from code

### C.1.1 Login for Business flow (configuration-owned permissions, fail-closed)

- The dialog is built only by `MetaMessengerProvider.buildAuthUrl`
  (`EasyMod-backend/src/modules/channel-providers/providers/MetaMessengerProvider.js:484-524`).
  It sends `client_id`, `redirect_uri`, `config_id`, `response_type=code`, `state`
  (`:516-522`) and **no `scope` parameter** — the caller's `scopes` argument is
  deliberately ignored (`:494-496`, `:510`). The comment block (`:485-492`) records the
  contract: the Meta Login Configuration owns the permission set; the classic
  scope-on-URL contract is what caused the 2026-09-22 "Feature unavailable" outage
  (`docs/incidents/2026-09-22-meta-login-unavailable.md`, contract restated `:70-93`).
- **Fail-closed on missing/malformed config:** `config_id` must match
  `/^[0-9]{6,32}$/` (numeric ID, 6–32 digits; `MetaMessengerProvider.js:66`,
  enforced `:497-506` by throwing `META_LOGIN_CONFIG_ID_INVALID` before any URL is
  emitted — in every environment, no fallback). Config key:
  `EasyMod-backend/src/config/config.js:83` (`metaLoginConfigId ← META_LOGIN_CONFIG_ID`).
- **Boot gate:** `META_LOGIN_CONFIG_ID` is in the production-required variable set
  (`EasyMod-backend/src/config/production-config.validator.js:29`, with the rationale
  comment `:23-28`) and is re-validated as numeric `:201-202`. A deploy without it
  fails the boot, not the merchant.
- `override_default_response_type` is deliberately absent (`:513-515`): it is only
  documented for Business-Integration System User configurations, which this product
  does not use for merchant login. The BISU login configuration exists in the app but
  is future-architecture only — **DOC-CLAIM(2026-09-22)**
  (`docs/incidents/2026-09-22-meta-login-unavailable.md:95-99`).
- Declared (not requested) permission set in code: `CONFIGURATION_OWNED_PERMISSIONS =
  [pages_show_list, pages_messaging, pages_manage_metadata]`
  (`MetaMessengerProvider.js:57-61`); exported for the App-Review surface tests
  (`:1509-1518`). Tests pin that no `business_management`, `pages_read_engagement`,
  engagement or ads permission is declared and none can leak into the URL
  (`EasyMod-backend/src/modules/channel-providers/__tests__/MetaMessengerProvider.test.js:169-202`;
  hostile-state parameter-injection pins `:314`, `:371`, `:466`;
  `meta-oauth.service.test.js:88-93`).
  - Stale-name note: `docs/meta-app-review.md:31` and `docs/testing/META_E2E_TEST_SETUP.md:225`
    still call this constant `DEFAULT_SCOPES`; the runtime name is
    `CONFIGURATION_OWNED_PERMISSIONS` (see §C.4).

### C.1.2 OAuth server-side flow and Page selection

Routes (all behind `authenticate` + `verifyShopAccess`, the shop coming from the
verified JWT only): mount `modules/routes.js:48` (`/channels/meta` under `/api`),
guards `EasyMod-backend/src/modules/channel-providers/meta-channel.routes.js:122-127`,
`PATCH …/settings` additionally `requireOwner` (`:162-168`).

1. `POST /oauth/initiate` → `meta-oauth.service.initiateOAuth`
   (`meta-oauth.service.js:114-142`): builds a single-use state
   (`platform:shopId:userId:nonce`, `:115-116`) stored with a 15-min TTL
   (`oauth-state.store.js:11`; Redis-backed, dev-only in-memory fallback `:4,:16`);
   the exact `redirect_uri` is bound into the state (`:119-120`).
2. `POST /oauth/callback` → `handleCallback` (`meta-oauth.service.js:155-267`):
   state is **consumed once** (`stateStore.take`, `:157`) → replay impossible; bound to
   the initiating user+shop (`:164-166`); code exchange
   `GET /oauth/access_token` short-lived then `fb_exchange_token` long-lived
   (`MetaMessengerProvider.js:526-558`; same exchange util reused by the token-refresh
   job, `EasyMod-backend/src/utils/meta-oauth-exchange.js:21-22,56`); Page discovery and
   identity run in parallel (`meta-oauth.service.js:196-199`). The raw user token is
   kept server-side only; the browser receives an opaque `tempToken` (`:207-231`). An
   empty discovery returns a sanitized enum reason (`sanitizeDiscoveryReason`,
   `:49-64`) — never a raw Graph string.
3. `POST /oauth/connect-asset` → `connectPage` (`meta-oauth.service.js:282-506`):
   the chosen `assetId` must appear in the callback's authorized Pages (`:298-301`,
   403 otherwise) and a matching server-side Page credential must exist (`:331-341`);
   eligibility must come from Meta `tasks` **or** from verified granular permissions
   (`:319-329`, provenance constants
   `meta-oauth.service.js:94`, `MetaMessengerProvider.js:80-82`). Then
   subscribe-webhook + hard-verify (`:430-502`, detail §C.1.4). No fabricated Page-token
   expiry is ever written (`:345-359`), and token expiry is stamped only from
   `debug_token` evidence (`inspectPageTokenLifecycle`, `MetaMessengerProvider.js:994-1023`,
   called at `meta-oauth.service.js:472-490`).

Frontend connection surface (this checkout, post-consolidation): the OAuth popup spec
`width=600,height=700` lives in
`EasyMod-frontend/src/app/components/channels/oauthKeys.ts:31`, opened by
`channels/useMetaChannelConnection.ts:315,:571` with same-tab-return recovery
(`:217,:331-338`) and `BroadcastChannel("easymod_oauth")` result delivery (`:348,:598`).
The standalone callback route `/channels/oauth-callback` stays outside the app shell
(`EasyMod-frontend/src/app/routes.ts:202-206`). Canonical Chat Settings is
`/manage-shop/channels` (`routes.ts:214,:221-224`); the legacy
`/manage-shop/chat-settings` and `/channels` are redirects to it (`:214,:224`).

### C.1.3 Graph version constant

`v22.0` is the default, overridable by `META_GRAPH_API_VERSION`:
`MetaMessengerProvider.js:46-47`, `MetaPortfolioMessengerProvider.js:35-36`,
`EasyMod-backend/src/modules/customer/customer-profile.service.js:37-38`,
`EasyMod-backend/src/utils/meta-oauth-exchange.js:21-22`.
**Exception (CODE):** the voice-attachment downloader hard-codes `v22.0` twice
(`EasyMod-backend/src/modules/ai/voice-processing.service.js:110,118`) and will not
follow a version bump made via the env var. `docs/meta-app-review.md:5` records
v22.0 as the review-declared version.

### C.1.4 `MetaPortfolioMessengerProvider` exact-grant fallback (the "Portfolio" name, examined)

Registry: the **only** registered platform provider is
`MetaPortfolioMessengerProvider` (`provider.registry.js:17-23`; Instagram/WhatsApp
intentionally absent `:11-12`). It extends the base provider and overrides only
`listManagedAssets` (`MetaPortfolioMessengerProvider.js:222-315`). Its own header
(`:12-16`) states: it keeps the three-permission surface, falls back only for Page IDs
that `debug_token` proves granted to BOTH `pages_messaging` and
`pages_manage_metadata`, asks Meta for the minimal `id,name,access_token`, and uses
**no Business Portfolio edge and no `business_management`**. The grant machinery
(`meta-page-grants.js`) distinguishes `EXPLICIT / ALL / NONE / UNKNOWN` so an empty
target list is never misread as an all-assets grant (`:1-8,10-15,100-104`).

Exact runtime behavior, code paths:

- **Strict probe:** second `GET /debug_token` with the app access token
  (`MetaPortfolioMessengerProvider.js:92-134`); strict Page grant =
  `pages_messaging ∩ pages_manage_metadata ∩ pages_show_list` (`:119-127`).
- **HTTP 200 with `is_valid:false`** (expired/revoked token) is classified
  UNKNOWN/`STRICT_PROBE_TOKEN_INVALID` (`:106-118`).
- **UNKNOWN + token-invalid → fail closed to `[]`** (already-discovered Pages are
  hidden because the authorization itself died) (`:235-246`, reason set `:151-159`).
  Token-invalid recognition = Graph codes `{190,463}` / subcodes
  `{458,460,462,463,464,467}` (`:69-76`).
- **UNKNOWN + technical (transient 429/5xx, network, malformed-but-200) → preserve the
  base `/me/accounts` result** and record the ambiguity
  (`:247-259`; classifier `canPreserveBaseAfterStrictProbeFailure` `:44-60`). This is
  FU-MD-02: the pre-fix code wiped valid Pages on a Meta hiccup.
- **`ALL` → return base as-is** (`:234`); **`NONE` → fail closed `[]`** (`:261-273`).
- **`EXPLICIT` → minimal hydration of granted-but-missing IDs**, and explicit base
  evidence is never overwritten: a base asset whose task evidence is `PRESENT` — even
  an empty task list i.e. an explicit rejection — is never replaced by the
  permission-only fallback; only `taskAvailability === UNAVAILABLE` assets may be
  (`:275-292`, rule comment `:288-291`; minimal read
  `hydrateStrictGrantedPage` `:163-220` — ID-match and non-empty token enforced
  `:173-186`; provenance `eligibilitySource: 'GRANULAR_PERMISSIONS'`,
  `taskAvailability: 'UNAVAILABLE'` `:203-208`).

Base provider's own grant gating (the fallback is a second pass, not the whole story):
`getPageGrants` (`MetaMessengerProvider.js:560-583`) → intersection
(`:593-608`); `/me/accounts` is attempted **only** when `pages_show_list` is verifiably
ALL/EXPLICIT (`:610-635`), and no page survives unless it is in the three-grant
intersection (`:637-661`, `:727-747`).

### C.1.5 PAGE_FIELDS: rich vs minimal, where each is used

Constants: rich `PAGE_FIELDS = id,name,category,access_token,picture{data{url}},tasks`
(`MetaMessengerProvider.js:72-75`); `PAGE_HYDRATION_FIELDS` (same set, different order)
`:76-77`; minimal `PAGE_MINIMAL_FIELDS = id,name,access_token` `:78`.

- `GET /me/accounts?fields=PAGE_FIELDS` (rich) is the primary discovery edge
  (`:668-673`).
- On the specific "optional `tasks` field rejected" shape (Graph code 100 mentioning
  `tasks`; `isOptionalTasksFieldError` `:147-151`), retry `GET /me/accounts` with the
  minimal field set (`:684-701`).
- Listed pages lacking a token are hydrated directly: rich
  `GET /{page-id}?fields=PAGE_HYDRATION_FIELDS` (`hydratePageById` `:411-419`), which on
  missing-token falls to minimal `GET /{page-id}?fields=PAGE_MINIMAL_FIELDS`
  (`hydratePageByIdMinimal` `:362-370`; call sites `:442,:476`); a Graph-code-100-on-`tasks`
  rich failure also degrades to minimal (`:465-476`).
- Portfolio fallback always uses the minimal triplet
  (`MetaPortfolioMessengerProvider.js:165-171`).
- Task eligibility from the rich `tasks` field is evaluated by
  `meta-page-eligibility.js` (required tasks constant imported at
  `MetaMessengerProvider.js:33-38`; projection `pageEligibility` `:157-190` distinguishes
  `META_TASKS` provenance from `GRANULAR_PERMISSIONS` provenance when `tasks` was
  unavailable).

### C.1.6 Webhook `subscribed_fields` — verified expectation `['messages']`

- Core list: `WEBHOOK_FIELDS = ['messages']` (`MetaMessengerProvider.js:68-70`), exposed
  via `webhookFields()` (`:1025-1027`).
- `POST /{page-id}/subscribed_apps?subscribed_fields=messages` (`:1029-1047`);
  `DELETE …/subscribed_apps` unsubscribe (`:1049-1066`);
  `GET …/subscribed_apps` verify is **app-scoped**: only a row whose `id` equals
  `META_APP_ID` counts, other apps' `messages` subscriptions never satisfy it, absent
  our app fails closed (`:1068-1101`, D3 comment `:1077-1081`).
- Connect path hard-verifies after subscribe and only marks CONNECTED when `messages`
  is confirmed present, else `webhook_subscription_unverified` sentinel + ERROR status
  (`meta-oauth.service.js:430-502`); the merchant "Test" button re-runs the same
  verification (`meta-channel.routes.js:146-150` → `meta-channel.controller.js:447`).
- **Optional fields beyond `messages` exist only as gated probes, never as core:**
  `probeInteractionWebhookFields` appends `messaging_postbacks,
  messaging_referrals` (or caller-specified fields) while always re-including
  `this.webhookFields()` (`MetaMessengerProvider.js:1103-1194`, core-never-replaced
  comment `:1105-1108`); permission/product blocks fail closed as
  `EXTERNALLY_BLOCKED_PERMISSION_OR_PRODUCT_ACCESS` (`:1161-1193`).
  `message_echoes` coexistence subscribes only when `META_ECHO_COEXISTENCE_ENABLED=true`
  (`meta-oauth.service.js:441-466`, gate `:447`), which defaults **false** everywhere:
  `.env.example:132`, `scripts/render-production-env.js:221`, CI default
  `.github/workflows/ci-cd.yml:904,1896`. Whether the production repository *variable*
  overrides it: **UNVERIFIED** (founder check: repo Settings → Variables).

### C.1.7 Inbound routing: webhook → queue → worker → Inbox (all local, no Graph read)

1. Entry `GET /api/webhooks/meta?hub.challenge` handshake: constant-time compare of
   `hub.verify_token` against `META_WEBHOOK_VERIFY_TOKEN` (global) with a legacy
   per-channel token fallback (`meta-webhook.routes.js:122-160`; mount
   `app.js:117-118`, Caddy rewrites the public `/webhooks/meta` path).
2. `POST /api/webhooks/meta`: raw-body HMAC `X-Hub-Signature-256` verified against
   `META_APP_SECRET` before any parse, invalid → 403 (`meta-webhook.routes.js:164-176`,
   helper `:57-65`); envelope must be `page` with well-formed `entry.messaging` (or
   changes/standby arrays merely tolerated, `:67-118`); malformed payloads are
   metric-recorded and ack-200'd (`:178-198`).
3. `handlePageWebhook` consumes **only `entry.messaging`** — `entry.changes` (feed /
   comment objects) is never processed (`meta-webhook-events.handler.js:1888-1907`;
   channel resolution `:1907` via `meta-channel-resolver.js`).
4. Per event: durable webhook receipt (the only 503-retry case is receipt-persistence
   failure, `meta-webhook.routes.js:211-221`; receipt entity/service
   `meta-webhook-receipt.{entity,service}.js`, replayed by
   `jobs/webhook-receipt-reconciler.job.js:21-27` through the same
   `processMessagingEvent` path) → `storeIncomingMessage`
   (`meta-webhook-events.handler.js:1061,1825`) → BullMQ queue
   **`message-processing`** (`dispatchMessageJob` `:368-433`, queue defined
   `jobs/message-queue.js:37`).
5. Worker `jobs/message-worker.js` resolves the provider from the same registry
   (`:30`) and sends only under AUTO (`sendMessage` calls `:1517,:4518`); DRAFT holds
   with `heldReason: 'draft_mode'` and no provider delivery (`:3957-4188`). Outbound
   send is `POST /me/messages` with the stored **Page token** (`MetaMessengerProvider.js:1445-1451`).
6. Merchant Inbox reads are **local-DB only**: `Conversation.findAndCountAll` +
   `Message.findAll` in
   `EasyMod-backend/src/modules/conversation/conversation.service.js:1046,1093-1095`
   (plus search/list paths `:346-395`); no Graph `conversations` edge exists anywhere
   in `EasyMod-backend/src` (grep over all `graph.facebook.com`/`GRAPH_BASE` usages —
   the complete endpoint inventory is §C.2's evidence column). The extra action-queue
   route is flag-gated default-OFF and DB-backed
   (`modules/inbox/inbox.routes.js:4,24`).

Other real Graph touches found by exhaustive `GRAPH_BASE` grep:

- `GET /me?fields=id` (app-scoped identity, kept for deauthorization mapping) and
  `GET /{app-scoped-user-id}/ids_for_pages?fields=id,page` (page-scoped identities;
  tolerated as unavailable — never invented) (`MetaMessengerProvider.js:894-945`;
  identity required at connect `meta-oauth.service.js:370-380`).
- `GET /{psid}?fields=first_name,last_name,name,profile_pic` with the **Page token**
  for customer profile enrichment (optional, non-fatal on 403; failure never blocks
  chat) (`customer-profile.service.js:115-125`, catch `:159-164`).
- `GET /{media-id}?fields=media_type,media_product_type` (+binary download) for inbound
  voice attachments, Page token (hard-coded version, §C.1.3)
  (`voice-processing.service.js:100-131`).
- Deauthorization + data-deletion callbacks (signed_request HMAC, 24-h age cap, opaque
  confirmation codes; no Graph call): `modules/integration/meta-webhook-gdpr.handler.js`
  (`GET /data-deletion` instructions `:71-82`; `POST /data-deletion` `:108-139`;
  `POST /deauthorize` → `processDeauthorization` `:141-162`; signed_request parser
  `:20-44`). Callback URLs are the documented `…/webhooks/meta/data-deletion` and
  `…/deauthorize` (`docs/meta-app-review-submission.md:30-31`) — dashboard-side
  configuration: UNVERIFIED (§C.3).

### C.1.8 Permission set actually required at runtime vs what the app declares

| Dimension | Finding |
|---|---|
| Declared in repo | Exactly `pages_show_list, pages_messaging, pages_manage_metadata` (`MetaMessengerProvider.js:57-61`); nothing else, pinned by tests (`MetaMessengerProvider.test.js:169-202`). |
| Requested at runtime | Nothing — `config_id` replaces `scope`; the dialog carries no scope parameter (`:484-523`). The effective grant set is whatever the Meta Login Configuration (numeric ID pinned by the 6–32-digit pattern, `:66`) contains: **UNVERIFIED from code** (§C.3 row 3). |
| Actually exercised by code | Three permissions above, plus identity/profile/media reads that ride on the login + `pages_messaging` (§C.1.7, §C.2 rows). No Business API edge, no engagement/feed read, no conversations read — see §C.2. |

---

## C.2 Evidence rows — one per candidate permission

Legend for Recommendation: **JUSTIFIED** = a current runtime code path needs it and
the review story is consistent; **NOT JUSTIFIED** = no runtime path uses it, so it
must not enter a review request; **HOLD** = cannot be claimed without live evidence
the code does not provide.

### Row 1 — `business_management` — **HOLD** (not justified by current runtime)

| Column | Value |
|---|---|
| Merchant action | None. No user-facing feature in the app performs a Business-portfolio operation. |
| Endpoint + fields | **No Graph business endpoint exists in the runtime.** Exhaustive trace of every Graph call site (§C.1.7 list; only `MetaMessengerProvider`, `MetaPortfolioMessengerProvider`, `customer-profile.service`, `voice-processing.service`, `meta-oauth-exchange` reference `graph.facebook.com`) finds no `/businesses`, no `/{business-id}`, no portfolio asset edges. The base provider states `/me/accounts` is the only discovery edge and Business Portfolio edges must not be queried because they require this removed permission (`MetaMessengerProvider.js:663-665`); the subclass header repeats it (`MetaPortfolioMessengerProvider.js:12-16`). Tests pin the absence in declarations and on the URL (`MetaMessengerProvider.test.js:169-202`, injection pins `:314,:371,:466`; `meta-oauth.service.test.js:88-93`). |
| Required task | None today. The provider *name* "Portfolio" describes scope-safe fallback behavior, not an API dependency — **verified, the name alone proves nothing and the code confirms it.** |
| Minimum permission | n/a for the runtime path; discovery runs on `pages_show_list ∩ pages_messaging ∩ pages_manage_metadata` (`meta-page-grants.js` intersection at `MetaMessengerProvider.js:593-600`, `MetaPortfolioMessengerProvider.js:119-127`). |
| Visible result | Merchant connects a Page without any business-level grant being exercised. |
| Missing-grant behavior | n/a — nothing to miss. If the Login Configuration happens to *include* `business_management`, the app neither benefits nor breaks; an over-granted config is review noise (`docs/meta-app-review.md:100-105` minimization rationale). |
| Evidence source | CODE: rows in this cell; plus `docs/incidents/2026-09-22-meta-login-unavailable.md:89-93` and `docs/testing/META_E2E_TEST_SETUP.md:235-237` ("business_management was deliberately removed … must not be re-added"). |
| Unresolved assumption | The 2026-08-20 dashboard check recorded live **traffic** attributed to `business_management` (small call count) on the app despite no code path — `docs/meta-app-review-submission.md:73` DOC-CLAIM(2026-08-20). Code cannot explain dashboard-side counts (likely Meta-internal app-management/standard-access usage, not app runtime). Any claim about business_management — pro or con — needs the `devtools_api_usage` breakdown re-read from the current dashboard first. Also UNVERIFIED: whether the active Login Configuration's permission list contains it (§C.3 row 3). |
| Recommendation | **HOLD.** Not justified by current runtime; do not request. Before *any* future claim, run the live proof design in §C.3-baseline (isolated Test-Page baseline, one-permission-at-a-time) and read current `devtools_api_usage` — both founder-side actions. |

### Row 2 — `pages_messaging` — **JUSTIFIED**

| Column | Value |
|---|---|
| Merchant action | "Reply to the customer" (approve a draft, send manually, or AUTO send) and see inbound DMs in the Inbox. |
| Endpoint + fields | `POST /me/messages` with Page token (text/attachment/quick-replies; message-tag vs RESPONSE decision) `MetaMessengerProvider.js:1445-1451,1380-1403`; inbound `messages` webhook field (`:68-70`); granted-target intersection gates which Pages are connectable (`:234` of grants module via `MetaMessengerProvider.js:593-608`); page-scoped customer IDs via `GET /{app-scoped-user-id}/ids_for_pages?fields=id,page` (`:920-925`, tolerated-unavailable `:935-941`); PSID profile fields `GET /{psid}?fields=first_name,last_name,name,profile_pic` (`customer-profile.service.js:115-125`); attachment read `GET /{media-id}?fields=media_type,media_product_type` (`voice-processing.service.js:109-123`). |
| Required task | Receive and answer Page Messenger conversations — the product's core. |
| Minimum permission | `pages_messaging` (+ the Page token it yields; `pages_manage_metadata` is separately needed for the subscription itself, Row 4). |
| Visible result | Inbound DM appears in Shared Inbox with sender name/photo when available; approved/manual/AUTO reply appears in Messenger with provider `message_id` ack (`MetaMessengerProvider.js:1453-1462`; missing ack = unconfirmed-delivery retry-visible error `:1454-1458`, code pinned in `metaError` `:134-143`). |
| Missing-grant behavior | Discovery gate: without `pages_messaging` in the strict intersection the Page never lists (`MetaMessengerProvider.js:637-661`; portfolio second-snapshot NONE fails closed `MetaPortfolioMessengerProvider.js:261-273`); dead user token (codes 190/463 or `is_valid:false`) → `[]` (`:106-118,235-246`); at send time, invalid Page token (metaCode 102/190) routes through `recoverInvalidToken` and surfaces `META_AUTHORIZATION_REQUIRED` (401) / `META_AUTHORIZATION_RECOVERY_FAILED` (503) rather than a silent loss (`:1479-1501`). |
| Evidence source | file:lines in cells above; docs corroboration `docs/meta-app-review.md:26` (same edge map), `docs/meta-app-review-submission.md:51-57` (permitted use text), review-surface pin tests `MetaMessengerProvider.test.js:169-202`. |
| Unresolved assumption | (a) Whether `ids_for_pages` is granted by `pages_messaging` alone on v22.0 — code treats it as best-effort and the app functions without it (`:935-941`), so no review risk, but the docs make no claim either way. (b) The PSID profile read is documented Messenger-profile behavior; a 403 here is already non-fatal (`customer-profile.service.js:159-164`), so live behavior at Advanced Access is UNVERIFIED. (c) `POST_PURCHASE_UPDATE`-tagged out-of-window order-support sends are implemented (`:1391-1403`) but their live delivery remains an open verification item per `docs/meta-app-review-submission.md:67` DOC-CLAIM — never present it as proven. |
| Recommendation | **JUSTIFIED** — the only permission whose every edge is exercised end-to-end by runtime code. Keep it as the review centerpiece; proof video must show exact-text in / exact-text out (guide rules, `docs/META_APP_REVIEW_MASTER_GUIDE.md:226-229`). |

### Row 3 — `pages_show_list` — **JUSTIFIED**

| Column | Value |
|---|---|
| Merchant action | "Connect my Page" — see only the Pages they authorized and pick one. |
| Endpoint + fields | `GET /me/accounts?fields=id,name,category,access_token,picture{data{url}},tasks` (`MetaMessengerProvider.js:668-673`) with minimal-field retry (`:684-701`); result intersected with `debug_token` granular targets (all of §C.1.4). |
| Required task | Page selection during connect; without it the picker is empty by design (`:610-635`). |
| Minimum permission | `pages_show_list` (listing) — the *token* per Page additionally requires the messaging/metadata grants by intersection (`:593-608`). |
| Visible result | The Facebook Pages list on the Chat Settings overview shows exactly the authorized Pages; unselected Pages are neither shown nor connectable (`meta-oauth.service.js:298-301`). |
| Missing-grant behavior | `SHOW_LIST_PERMISSION_MISSING_OR_AMBIGUOUS` — discovery never even calls `/me/accounts` (`MetaMessengerProvider.js:613-635`) and the UI receives the sanitized reason (`meta-oauth.service.js:231-255`). |
| Evidence source | file:lines above; `docs/meta-app-review-submission.md:47-49`; Tech-Provider interlock on this permission is asserted in `docs/META_APP_REVIEW_MASTER_GUIDE.md:78-97` DOC-CLAIM(2026-08-20) — dashboard state UNVERIFIED (§C.3 row 3). |
| Unresolved assumption | None for the code side. Doc drift: `docs/meta-app-review.md:35-39` says the direct Page-node token lookup "is not supported" — the current code deliberately added task-less direct-Page hydration (`:411-419`, portfolio `:163-220`) after the 2026-11-28 incident. See §C.4 for corrected wording. |
| Recommendation | **JUSTIFIED** — keep; refresh the reviewer-facing notes so they match the hardened discovery story. |

### Row 4 — `pages_manage_metadata` — **JUSTIFIED**

| Column | Value |
|---|---|
| Merchant action | "Webhook: Active" health row / the **Test** button on the connected channel card. |
| Endpoint + fields | `POST /{page-id}/subscribed_apps` with `subscribed_fields=messages` (`MetaMessengerProvider.js:1029-1047`); `GET /{page-id}/subscribed_apps` app-scoped verify (`:1068-1101`); `DELETE` on disconnect (`:1049-1066`); optional-field probe keeping core intact (`:1103-1194`). |
| Required task | Subscribe/verify/unsubscribe the Page's Messenger webhook; this is what makes inbound delivery provable server-side. |
| Minimum permission | `pages_manage_metadata` (Page-token call). |
| Visible result | Connect flow confirms subscription from Meta's own read before marking CONNECTED (`meta-oauth.service.js:430-444`); otherwise the card shows the unverified sentinel (`:491-495`). |
| Missing-grant behavior | Subscribe/verify failure → channel `ERROR` + `webhook_subscription_unverified`/`webhook_subscription_failed` sentinels (`meta-oauth.service.js:433-502`); never a fake green. |
| Evidence source | file:lines above; disclosure copy `EasyMod-frontend/src/i18n/locales/en.json:463-465` rendered by `channels/ChannelConnectionManager.tsx:188-195`. |
| Unresolved assumption | Whether optional `message_echoes` coexistence is ON in production (§C.1.6) — code default OFF everywhere; live dashboard subscription state UNVERIFIED. If ON, the review notes should state the extra field honestly or the flag should be left OFF until the next submission cycle. |
| Recommendation | **JUSTIFIED** — keep. |

### Row 5 — `pages_read_engagement` — **NOT JUSTIFIED**

| Column | Value |
|---|---|
| Merchant action | None supported by current code. |
| Endpoint + fields | **No call site exists.** Grep over `EasyMod-backend/src` for `conversations` finds only local tables/Sequelize models (`conversation.service.js`, migrations) — the Graph `/{page-id}/conversations` edge is never requested anywhere; `read_page_mailboxes` never appears; the webhook handler ignores `entry.changes` (`meta-webhook-events.handler.js:1888-1891`), so no feed/comment/engagement read path exists. |
| Required task | Distinguish the three easily-confused Inbox paths (the mission's point): (a) **Page Conversations API** (thread list/messages via Graph) — would require `pages_read_engagement` per Meta's reference, **not used**; (b) **webhook-events-only inbound** — what the app actually uses (`messages` field, §C.1.6-7), needs `pages_messaging`+`pages_manage_metadata`, **not** engagement; (c) **local-DB Inbox reads** — pure SQL (`conversation.service.js:1046,1093-1095`), no Meta permission at all. The Inbox therefore works entirely off stored webhook data and never touches the conversations endpoint. |
| Minimum permission | n/a for current runtime. |
| Visible result | None attributable to this permission. |
| Missing-grant behavior | n/a — nothing depends on it; incident doc mandates connection/health must not require it (`docs/incidents/2026-09-22-meta-login-unavailable.md:89-93`). |
| Evidence source | file:lines above; minimization rationale `docs/meta-app-review.md:96-105` (Comment-to-DM removal); test pin `MetaMessengerProvider.test.js:169-173`. |
| Unresolved assumption | The 2026-08-20 dashboard snapshot claims Standard-access traffic counts attributed to it (`docs/meta-app-review-submission.md:73` DOC-CLAIM); every Business app carries these at Standard access automatically (`docs/META_APP_REVIEW_MASTER_GUIDE.md:288-293`). Current-version (v22.0) field-level requirements for `/{page-id}/conversations` could not be re-verified from code — do not assert them in a submission without a fresh docs check. |
| Recommendation | **NOT JUSTIFIED** — keep it out of the review request, as all three review docs already do. Do not "explain" the standard-access counts from memory; if asked, answer from the §C.2 code map. |

### Row 6 — `public_profile` / login-default identity reads — **HOLD (no action)**

| Column | Value |
|---|---|
| Merchant action | Identify which Facebook account is connected (deauth mapping; marketing copy calls it "identify the connected account" `EasyMod-frontend/src/i18n/locales/en.json:2658`). |
| Endpoint + fields | `GET /me?fields=id` (`MetaMessengerProvider.js:897-903`); result is mandatory for channel identity rows (`meta-oauth.service.js:370-380`, disconnects the channel on failure `:371-380`). |
| Required task | App-scoped identity for authorization lifecycle. |
| Minimum permission | Login-configuration-owned; under classic Login this is a default grant (`docs/testing/META_E2E_TEST_SETUP.md:230-232` DOC-CLAIM(2026-07) lists `openid, public_profile, email` as already approved at standard access). |
| Visible result | Reconnect/deauthorize map correctly to the connected account. |
| Missing-grant behavior | `META_IDENTITY_UNAVAILABLE` (502, `:909-916`) / mapping failure rolls the connect back (`meta-oauth.service.js:370-380`) — fails closed, never attaches a Page to the wrong identity. |
| Evidence source | file:lines above. |
| Unresolved assumption | Exact behavior of `/me` under the Login-for-Business user-token configuration on v22.0 is code-invisible. |
| Recommendation | **HOLD (no review action)** — do not add to a request; just ensure the Login Configuration list (§C.3 row 3) is reviewed against this table before submission. |

**Runtime-vs-declared summary:** declared set (3) == runtime-exercised set (3) plus
login-default identity reads; the app uses **zero** Business API edges and **zero**
engagement/conversation edges. `pages_messenger_messaging` does not exist as a scope —
the used name is `pages_messaging` (kept consistent in docs; if a reviewer sees
"pages_messenger_messaging" anywhere, that is a docs bug worth fixing).

---

## C.3 Dashboard unknowns — every row UNVERIFIED from this session

The Meta dashboard/API-insights tooling (meta_devtools) needs an interactive
founder-held sign-in that is unavailable in this non-interactive session, and the
mission boundary forbids any dashboard access or auth attempt here. Nothing below was
checked live. Each row states exactly what the founder must look at (app: EasyModerator,
numeric App ID is in `docs/META_APP_REVIEW_MASTER_GUIDE.md:3`; do not paste it into
public artifacts).

| # | Unknown | What it is | Exactly what the founder must look at | Current honest state |
|---|---|---|---|---|
| 1 | App mode | Development vs Live | App Dashboard → App settings → Basic → App Mode toggle | DOC-CLAIM(2026-09-22) "app is Live" (`META_APP_REVIEW_MASTER_GUIDE.md:14`) contradicts DOC-CLAIM(2026-08-20) "App Mode is still Development" (`meta-app-review-submission.md:83`); dashboard check date 2026-08-20. UNVERIFIED. |
| 2 | Request status / history | App Review permission requests, approvals, rejections | App Dashboard → App Review → Requests (per-permission status + submitted-requests history) | DOC-CLAIM(2026-09-22): three permissions at Advanced Access, approved 2026-09-20 (`META_APP_REVIEW_MASTER_GUIDE.md:14`); the same doc's checklist boxes for "Dashboard requests only the three permissions" (`:288`) remain unchecked. UNVERIFIED for current state. |
| 3 | Login Configuration / assets | Which permissions the active Login-for-Business configuration (numeric config ID, pattern 6–32 digits) owns; app/business asset + domain configuration | App Dashboard → Facebook Login for Business → the active User-access-token configuration → permissions list; Settings → Advanced → Domains; Business settings → the verified business (ID in `META_APP_REVIEW_MASTER_GUIDE.md:5`) → assets | Code only pins that `config_id` is sent (`MetaMessengerProvider.js:516-522`). **What the config actually grants is invisible to the repo** — this is the single row that decides whether `business_management`/engagement ride along on the consent dialog. UNVERIFIED. |
| 4 | Tech Provider / Access Verification status | Access-verification (Tech Provider) submission status + deadline history; business verification status | App Dashboard → App settings → Basic → Business portfolio → Access verification → status page (`META_APP_REVIEW_MASTER_GUIDE.md:88-97`; procedure `EasyMod-backend/.easymod/meta-app-review/business-verification.md` §6) | DOC-CLAIM(2026-09-22): submitted/in review, deadline 2026-11-21 (`META_APP_REVIEW_MASTER_GUIDE.md:18`) — the deadline has since **passed**; current outcome unknown. UNVERIFIED and now the most decision-relevant row. |
| 5 | Webhook callbacks | Verify-token handshake state, subscriptions list, `messages`-only field set per live Page | App Dashboard → Webhooks → page object (fields + "Test" receipt log); plus one production `GET …/subscribed_apps` read via the Test button on the review channel (`meta-channel.controller.js:447`) | Code fails closed on unverified subscription (`meta-oauth.service.js:430-502`); dashboard-side saved state and any third-party app subscriptions: UNVERIFIED. |
| 6 | Deauthorisation / data-deletion URL reachability | That Meta can reach the two callback endpoints (signed-request contract) | App Dashboard → App settings → Advanced → Deauthorize Callback URL + Data Deletion Request Callback URL, then the repo's own proof: `docs/meta-app-review-submission.md:77` recorded bare-POST `400 Missing signed_request` from both (2026-08-20) | Handlers exist and answer exactly that (`meta-webhook-gdpr.handler.js:108-110,141-143`); current dashboard values + reachability UNVERIFIED. |
| 7 | API usage / pre-check counts | `devtools_api_usage` per permission (needed for the pages_messaging pre-check `META_APP_REVIEW_MASTER_GUIDE.md:301-305`) | App Dashboard → App Review → dashboard panels (`devtools_app_review requirements`, `devtools_api_usage call_volume`) for the current period | 2026-08-20 counts in `meta-app-review-submission.md:73` are 4 months old; current values UNVERIFIED. Data Use Checkup completion (`META_APP_REVIEW_MASTER_GUIDE.md:299-300`) likewise. |
| 8 | Reviewer-facing legal/compliance surfaces | App info URLs (terms/privacy), icon, display name, category, contact; screenshot/recordings requirements | App Dashboard → App settings (Basic) and App Review submission fields; compare with `docs/META_APP_REVIEW_MASTER_GUIDE.md:103-131` and `meta-app-review-submission.md:20-32`; known drift table `meta-app-review-submission.md:85-89` (display name still stale at 2026-08-20) | Route-side facts are CODE-checkable (`/terms`, `/privacy-policy` public routes; redirect URI `/channels/oauth-callback` mounted outside shell `routes.ts:202-206`); dashboard-side values UNVERIFIED. |

### C.3-baseline Planned permission-comparison design — NOT YET RUN (founder-side, not performed here)

Recorded so the next authorized session can execute it without redesigning. **No step
was run against live accounts in this mission; nothing below is evidence yet.**

1. **Isolated baseline:** on the existing test Page under tester-only access, capture a
   clean state: connect with the current configuration, record which Pages list
   (debug_token grant modes), subscribe `messages`, send one text reply, capture one
   inbound DM. This is the reference run; every deviation must be attributable to a
   single change.
2. **One permission at a time:** vary the Login Configuration's granted set (founder
   action in the dashboard) with exactly one candidate removed at a time
   (`pages_show_list`, `pages_messaging`, `pages_manage_metadata`, then each
   suspect-over-grant like `business_management`), re-running only the pipeline stages
   that permission touches (discovery / send / subscribe-verify / consent dialog).
3. **Controls held constant:** same Page(s) and same task assignments (Page role), same
   business ownership shape, same Graph version (`v22.0`, §C.1.3), same tester accounts,
   same consent selections (EXPLICIT-tick vs not), so grant-interpretation differences
   (ALL/EXPLICIT/NONE) cannot masquerade as permission differences.
4. **Outputs:** per-run `debug_token` grant modes (already surfaced via the canary
   diagnostics, `meta-oauth.service.js:170-205` — snapshot logged, never raw-payload),
   discovery failure reason enums, and webhook verify results; no tokens, Page IDs or
   messages recorded in evidence.
5. **Decision gate:** only a permission whose removal breaks a *user-visible* task in
   this design becomes a candidate for a submission claim; everything else stays HOLD or
   NOT JUSTIFIED. The current §C.2 rows are the prediction; the run is the proof.

---

## C.4 Reviewer-path staleness check (docs found; **edited by no one in this draft** — the controller applies wording changes separately)

Location note: the mission pointed at `.easymod/meta-app-review/`; at this checkout that
directory lives at `EasyMod-backend/.easymod/meta-app-review/` (six docs), plus the
top-level review docs under `docs/`. Stale strings below are quoted for correction;
none were modified here. The nav change is already in this checkout: a standalone
**Chat Settings** destination outside the Business group
(`EasyMod-frontend/src/i18n/locales/en.json:3744,3798,3808`; `SettingsHub.tsx:16-17`
records the tiles' removal from the hub; canonical URL `/manage-shop/channels`,
`routes.ts:214,221-224`).

| File | Stale string (what it says today) | Why stale now | Proposed corrected wording (do not apply blindly — controller/reviewer call) |
|---|---|---|---|
| `docs/META_APP_REVIEW_MASTER_GUIDE.md:167-168` | reviewer path "left sidebar, under **SETTINGS**, click **Chat** → `…/manage-shop/chat-settings`" | Chat is no longer under a SETTINGS group and the old URL is now a redirect; canonical is `/manage-shop/channels` | "left sidebar (or mobile account menu), click **Chat Settings** → `https://app.easymod.tech/manage-shop/channels`" |
| `docs/META_APP_REVIEW_MASTER_GUIDE.md:44-46` | permission disclosure "Chat Settings → *What permissions are needed?* (`ChatSettings.tsx:602-613`)" | `ChatSettings.tsx` is now a 13-line legacy shell (`ChatSettings.tsx:1-13`, not routed — only tests import it); disclosure renders in `channels/ChannelConnectionManager.tsx:188-195` with copy at `i18n/locales/en.json:463-465` | "…expand **What permissions are needed?** on the Facebook Pages panel (`channels/ChannelConnectionManager.tsx:188-195`)" |
| `docs/META_APP_REVIEW_MASTER_GUIDE.md:182-186` | pre-flight step cites `ChatSettings.tsx:513-552` grey-out/badges + connect relabel | same dead citation; picker logic now lives in the channels components (`ChannelDetail.tsx`, `useMetaChannelConnection.ts`) | retarget the citation to `EasyMod-frontend/src/app/components/channels/` (exact current line of the grey-out behavior must be re-located at edit time) |
| `docs/META_APP_REVIEW_MASTER_GUIDE.md:195-201` | "Settings → **Business Info** → *Reply Settings* is where automation mode lives (`BusinessInfoSettings.tsx:81-85`)" | Reply controls are a Chat Settings destination now (`/manage-shop/automation` → `BusinessAutomationDefaults`, `routes.ts:223`); the Business hub no longer carries reply/automation entries (mission §1; `SettingsHub.tsx:16-17`); `BusinessInfoSettings.tsx` is an older file | "Reply defaults live at **Chat Settings → Reply defaults** (`/manage-shop/automation`)." Keep the substance of the AUTO-vs-draft disclosure warning unchanged. |
| `docs/META_APP_REVIEW_MASTER_GUIDE.md:220-221` | consent popup geometry cites `ChatSettings.tsx:177-181` | popup spec is `channels/oauthKeys.ts:31` (same 600×700) opened from `channels/useMetaChannelConnection.ts:315` | replace file:line; the "record the full desktop" rule stays valid |
| `docs/meta-app-review.md:31` | "requested scope list lives … as `DEFAULT_SCOPES`" | constant renamed `CONFIGURATION_OWNED_PERMISSIONS` (`MetaMessengerProvider.js:57`, exported `:1509-1518`); permissions are config-owned, not URL-requested (`:484-523`) | "the in-repo record of the configuration-owned permission set is `CONFIGURATION_OWNED_PERMISSIONS` (`MetaMessengerProvider.js:57`); the dialog carries `config_id` and no `scope`." |
| `docs/meta-app-review.md:35-39` | "The direct Page-node access-token lookup … [is] not supported production paths." | contradicted by shipped hardened discovery: direct-Page hydration rich→minimal (`MetaMessengerProvider.js:411-419,362-370`) and portfolio minimal fallback (`MetaPortfolioMessengerProvider.js:163-220`) were added after 2026-11-28 | rewrite to describe the current contract: `/me/accounts` is primary; a granted-but-omitted Page may be hydrated with the minimal triplet only behind debug_token-proven exact grants, and direct-node success is labeled `GRANULAR_PERMISSIONS` provenance |
| `docs/meta-app-review.md:52-53` | sidebar SETTINGS→Chat + `/manage-shop/chat-settings` | same nav/URL change | "chat-adjacent screenshot in the guide's canonical wording" replacement with `/manage-shop/channels` |
| `docs/meta-app-review.md:66` | "Reply mode is set at **Settings → Business Info → Reply Settings**" | reply mode moved to Chat Settings area | "Reply defaults are set at **Chat Settings → Reply defaults** (`/manage-shop/automation`)" |
| `docs/meta-app-review.md:88` | "refuses to show a Page you did not select" (empty-picker troubleshooting) | still directionally true but incomplete: portfolio fallback can recover granted Pages Meta omitted from `/me/accounts` | "…intersects `/me/accounts` with debug_token granular targets; a granted Page Meta omitted from the listing may still be recovered through the documented minimal Page-token lookup (v22.0)" |
| `docs/meta-app-review-submission.md:61` (Notes-to-Reviewer block, will be pasted verbatim into the dashboard) | "In the left sidebar under **SETTINGS**, click **Chat** (direct URL: `…/manage-shop/chat-settings`)" | this exact string reaches a Meta reviewer | re-dictate against the new nav: "click **Chat Settings** → `https://app.easymod.tech/manage-shop/channels`"; also re-verify the "What permissions are needed?" affordance wording still matches `ChannelConnectionManager` copy |
| `docs/testing/META_E2E_TEST_SETUP.md:225` | "`buildAuthUrl` DEFAULT_SCOPES" | renamed constant; scope not requested at runtime | "`buildAuthUrl` emits `config_id` only; declared record = `CONFIGURATION_OWNED_PERMISSIONS`" |
| `EasyMod-backend/.easymod/meta-app-review/dashboard-setup-walkthrough.md:40` | "Merchant opens **Settings → Chat** (`/app/manage-shop/chat-settings`)" | wrong group + legacy `/app/` prefix + old URL | "Merchant opens **Chat Settings** (`/manage-shop/channels`)" |
| `EasyMod-backend/.easymod/meta-app-review/permissions-justification.md:18,28,41` | three "User-facing screen: Settings → Chat (`/app/manage-shop/chat-settings`)" | as above; these strings are the justification text a reviewer reads | "User-facing screen: **Chat Settings → Facebook Pages** (`/manage-shop/channels`; reply defaults at `/manage-shop/automation`)" |
| `EasyMod-backend/.easymod/meta-app-review/screencast-storyboards.md:88-89` | Shot 2 "Left sidebar → under **SETTINGS**, click **Chat**. Lands on `/manage-shop/chat-settings`" | storyboard would film the redirect hop a reviewer can read as a stale path; the guide itself warns against redirect-on-first-click (`META_APP_REVIEW_MASTER_GUIDE.md:170-172`) | Shot 2 → "click **Chat Settings**. Lands on `/manage-shop/channels`." Also re-anchor `:17` (`ChatSettings.tsx` handleConnect popup) to `useMetaChannelConnection.ts:315`/`oauthKeys.ts:31`. |

Historical receipts left untouched per mission §2.3: `docs/incidents/2026-09-22-…md:90-93`
carries the same "direct Page-node lookup not part of approved path" sentence as the
guide; it is an incident record of *that date* — annotate at future edit time with a
supersession pointer to the portfolio fallback rather than rewriting history.

---

## C.5 Rehearsal script — LOCAL-ONLY, MOCKED, internal footage plan

**Label every frame "LOCAL REHEARSAL — MOCK PROVIDER — NOT LIVE META DELIVERY."**
Environment: the local Docker stack, isolated DB/queue, provider stubs with outbound
traffic disabled (same isolation rules as mission §4). This rehearses the §C.2
JUSTIFIED rows (`pages_show_list`, `pages_messaging`, `pages_manage_metadata`) on the
new navigation; it proves UI truth only. No claim of live delivery, external merchant
success or AUTO validation may be derived from it, and it is not screencast-substitute
footage (that needs a real consent dialog and real Messenger round-trip —
`META_APP_REVIEW_MASTER_GUIDE.md:211-249`).

1. Clean login → sign in as owner fixture (password-only local auth; `/signin`).
2. Desktop + 390px: open **Chat Settings** from the standalone rail group (NOT from
   Business Settings); assert active state, EN and BN labels (`en.json:3798`), and that
   `/manage-shop` hub shows no Pages/Automation tile (negative control S11).
3. Mock provider, blocked-popup path → same-tab return lands back on
   `/manage-shop/channels` with the connection manager mounted on the pending return
   (`useMetaChannelConnection.ts:217,331-338`); assert exactly one
   `/oauth/callback` exchange per state (replay rejected — `stateStore.take`
   single-use).
4. Mock `/me/accounts` → picker shows only the two fixture Pages; Page B carries an
   explicit task rejection → stays non-connectable and is **not** replaced by minimal
   hydration (assert `taskAvailability PRESENT` preservation,
   `MetaPortfolioMessengerProvider.js:284-292`); Page A connects → card shows
   Connection: Connected + Webhook: Active (mock verify returns our app id +
   `messages`, `MetaMessengerProvider.js:1068-1101`).
5. Inject one synthetic inbound `messages` webhook (HMAC-signed with the test secret) →
   appears in Inbox via local DB reads only; assert zero network egress during Inbox
   browsing.
6. Shop default DRAFT; approve the draft manually → mock `/me/messages` receives the
   exact reply text; then set Page-A override AUTO and prove DRAFT elsewhere is
   unaffected (per-page narrow-only semantics are Chat, not Meta, evidence).
7. Expand "What permissions are needed?" → the three permissions match this appendix
   (`ChannelConnectionManager.tsx:188-195`); emergency stop reachable from the same
   surface; disconnect → mock `DELETE …/subscribed_apps` and channel status retained
   DISCONNECTED (`docs/meta-app-review.md:91`).
8. Stop. Tag the recording manifest: internal-only; any external use requires the §5
   live prerequisites (real App-Role tester DM, consent dialog on screen).

---

## C.6 Verdict line for the appendix header

Highest level reachable for the Meta surface assessment itself: **code-traced only.**
Runtime permission surface == three declared permissions; business_management and
pages_read_engagement have **no runtime code dependency** (HOLD / NOT JUSTIFIED);
every dashboard-side status (mode, request history, config contents, Tech-Provider
outcome past its 2026-11-21 deadline, webhook callbacks, pre-check counts) is
**UNVERIFIED** and founder-owned. This mission submits nothing and needs no new scope —
the consolidation ships entirely inside the existing three-permission surface.
