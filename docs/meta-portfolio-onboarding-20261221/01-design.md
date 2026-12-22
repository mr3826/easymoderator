# Mission 02 — 01 · Design (smallest viable, both workstreams)

Mission §5 design for **Workstream A** (portfolio-aware Page connection) and
**Workstream B** (separately gated earlier-conversations preview). Written 2026-12-21
at base `085a6773f061d432995fa7875fe8843a921c27bd`; every file:line below was re-verified
against this checkout (not copied blind from the appendix). Authority: mission spec
§§2–8, ADR-0013, ADR-0017, CONTRIBUTING-AI.md. Security lens: `fullstack-guardian`
(invoked; §13). Reconciliation inputs: `02-evidence-reconciliation.md`.

**Design rule:** reuse the existing machinery named in the 2026-12-21 appendix
(EXPLICIT/ALL/NONE/UNKNOWN grant semantics, strict fallback, rich/minimal hydration,
task provenance, tenant advisory lock, reconnect binding) and add **only the two
default-off gates**. No parallel authorization path, no new permission beyond the two
candidates, no schema migration, no durable User-token storage.

---

## 1. Binding constraints (recap)

1. Both capabilities default OFF, server-controlled. Gate off ⇒ no new controls, no new
   data, no new provider calls, no extra requested permissions; ordinary connect,
   post-login redirects and reconnect byte-identical (M2-01).
2. Login for Business stays `config_id`-driven; **no inline `scope`**; the browser never
   specifies a config ID, tenant, token, provider URL or Graph version.
3. Portfolio membership is **discovery evidence only** — never authorizes a connection.
4. Workstream B is **preview-only**: zero persistence, zero ingestion side effects,
   zero sends/AI/billing; caps 10 threads × 20 text messages.
5. No raw tokens or provider paging URLs to the client; no durable User-token storage;
   discovery only during the authorized callback.
6. No fabricated Page-token expiry (incident 2026-12-01 §4; `meta-oauth.service.js:345-359`).
7. Out of scope: M06/FU-M06-02, M08, billing policy, ad reporting, comments, Instagram,
   gender/profile enrichment, native apps, unrelated UI debt.

## 2. Verified integration map (CODE at `085a6773`)

### 2.1 OAuth / discovery / connect (Workstream A surface)

| Stage | Anchor (re-verified) |
|---|---|
| Mount | `modules/routes.js:48` → `/api/channels/meta`; blanket `authenticate` (`meta-channel.routes.js:122`) + `verifyShopAccess` (`:127`); shop from verified JWT only. OAuth sub-routes declared first (`:129-132`). |
| Initiate | `POST /oauth/initiate` → `meta-oauth.service.initiateOAuth` (`meta-oauth.service.js:114-142`): state `platform:shopId:userId:nonce`, 15-min TTL (`oauth-state.store.js:11`), exact `redirectUri` bound (`:120`), reconnect target bound (`:131-132`), canary attempt bound (`:121-134`). Validator: `meta-oauth.validator.js:18-25` (body = `{platform:'facebook'}` only). |
| Dialog | `MetaMessengerProvider.buildAuthUrl` (`MetaMessengerProvider.js:484-524`): `client_id, redirect_uri, config_id, response_type=code, state`; **no scope** (`:494-496`); `config_id` must match `/^[0-9]{6,32}$/` (`:66`, enforced `:497-506`, fail-closed `META_LOGIN_CONFIG_ID_INVALID`); no `override_default_response_type` (`:513-515`). Config key `config.js:83`; production boot gate `production-config.validator.js:29,201-202`. |
| Callback | `POST /oauth/callback` → `handleCallback` (`meta-oauth.service.js:155-267`): `stateStore.take` single-use (`:157`; Lua GET+DEL `oauth-state.store.js:43-60`), user+shop binding (`:164-166`), exchange short→long (`MetaMessengerProvider.js:526-558`), discovery ∥ identity (`:196-199`), server-only `pageCredentials` sink (`:190`), opaque `tempToken` (`:211`), callback payload stores pages + credentials + identity + **user-token expiry informational only** (`:219-226`) — **no raw user token stored**. Sanitized `discoveryReason` enum (`:49-64,251`) + UUID-gated `supportRef` (`:255`). |
| Grant semantics | `meta-page-grants.js`: EXPLICIT/ALL/NONE/UNKNOWN (`:10-15`); omitted `target_ids` = ALL, empty array = UNKNOWN (`:100-111`); intersection never widens (`:140-158`). Base gating: `/me/accounts` only when `pages_show_list` verifiably ALL/EXPLICIT (`MetaMessengerProvider.js:613-635`); three-grant intersection (`:593-608,637-661`). |
| Discovery + hydration | Rich `PAGE_FIELDS` (`:72-75`) → minimal retry on tasks-field code 100 (`:684-701`); direct hydration rich→minimal (`:411-478`, `:362-409`); pagination never follows `paging.next` URLs, stops on repeated cursor (`paginateGraphCollection :305-343`); hydration concurrency 5 (`:79`). Reason taxonomy incl. `GRANTED_PAGE_NOT_PERSONALLY_ACCESSIBLE` (`:831-846`, PR #351). |
| Strict fallback | `MetaPortfolioMessengerProvider.listManagedAssets` (`:222-315`): second `debug_token` strict probe (`:92-161`); UNKNOWN+token-invalid → `[]` (`:235-246`); UNKNOWN+technical → preserve base (`:247-259`, FU-MD-02); NONE → `[]` (`:261-273`); EXPLICIT → minimal hydration of granted-but-missing IDs, **explicit task evidence (PRESENT, even empty) never overwritten** (`:275-292`); minimal triplet + `GRANULAR_PERMISSIONS`/`UNAVAILABLE` provenance (`:163-220`). Registered sole provider: `provider.registry.js:17-23`. |
| Connect | `POST /oauth/connect-asset` → `connectPage` (`meta-oauth.service.js:282-506`): asset ∈ callback authorized set (`:298-301`, 403), reconnect target match (`:303-317`, 409 `META_RECONNECT_TARGET_MISMATCH`), eligibility tasks-or-verified-granular (`:319-329`), server-side credential required (`:331-341`, 502), **no fabricated expiry** (`:345-359`), upsert under **tenant advisory lock** (`meta-channel.service.js:127-140` `pg_advisory_xact_lock(hashtext('easymod:meta-channel:'+assetId))`) + cross-shop claim guard (`:195-216`, 409 `META_ASSET_ALREADY_CONNECTED`; only DISCONNECTED claims releasable `:142-148`), identity mapping (`:370-428`), subscribe + **app-scoped hard-verify** (`:430-502`; `MetaMessengerProvider.js:1029-1101`, other apps never satisfy `:1077-1091`), echo coexistence flag default false (`:447`), `debug_token`-evidenced lifecycle stamp (`:472-490`, provider `:994-1023`). |
| Reconnect | `POST /:channelId/reconnect` (`meta-channel.controller.js:154-183`): `assertChannelBelongsToShop` (`:35`) → initiate with `{targetChannelId, targetAssetId}`; actual reconnect through connect-asset. Test button: `meta-channel.routes.js:146-150` → controller `:447`. |
| Canary | `meta-discovery-canary.js`: env-gated (`META_DISCOVERY_CANARY_ENABLED` + shop/page/expiry, ≤1h window, `:64-108`); numeric-only diagnostics; `safeRequestId` UUID gate. |
| Frontend | `channels/ChannelsOverview.tsx` (connector auto-open on pending return `:48-54,84`); `channels/ChannelConnectionManager.tsx` (connect card `:157-199`, permissions disclosure `:188-197`); `channels/ChannelOAuthFlowCard.tsx` (page-select picker `:195-291`, `NoMetaAssetsFound` `:53`); `channels/useMetaChannelConnection.ts` (synchronous popup `:315,571`, blocked-popup same-tab marker `:329-337,584-589`, nonce check `:356-371`, BroadcastChannel `:348,598`, resume-on-mount `:220-285`, connect loop `:460-513`); `channels/oauthKeys.ts:12-31` (keys + 600×700 popup). Routes: `/manage-shop/channels` canonical, `/channels/oauth-callback` outside shell (`routes.ts:202-206,214,221-224` — per appendix, unchanged by this mission). API client/types: `api/domains/meta-channels.ts:69-115` (`MetaOAuthAsset`, `MetaDiscoveryReason`, callback result). |
| Tests pinning | `__tests__/MetaMessengerProvider.test.js:169-202` (declared-permission surface + no-scope-leak), `meta-oauth.service.test.js:88-93`, `meta-activation-evidence.test.js:122-146` (code-100 shape), `MetaPortfolioMessengerProvider.test.js`, `meta-page-grants.test.js`; frontend `ChannelsGuardrails.test.tsx`, `oauth-same-tab-return.route.test.tsx`; e2e `meta-oauth-contract.spec.ts`, `channels-guardrails.spec.ts`. |

### 2.2 Ingestion / Inbox (Workstream B side-effect inventory)

Every side effect a historical read must NEVER trigger (all CODE):

| Side effect | Anchor |
|---|---|
| Durable webhook receipt | `meta-webhook-events.handler.js:1894-1903` (`receiptService.recordReceipt`), reconciler `jobs/webhook-receipt-reconciler.job.js` |
| Customer find/adopt + profile enrichment | `:61,189,220` (`findOrAdoptCustomer`, `triggerCustomerProfileEnrichment` → Graph PSID read `customer-profile.service.js:115-125`) |
| Conversation row create/adopt/lock | `:1133-1190` (`lockInboundConversationKey`, 24h window, legacy adoption) |
| Message row + **unread increment** | `:1320-1404` (`metadata.unreadCount`, SSE `unread_count`) |
| Consent events | `:459-554` (`processInboundConsent`, `handleMessagingOptin`) |
| Queue dispatch → worker | `:368-433` (`dispatchMessageJob` → BullMQ `message-processing`, `jobs/message-queue.js:37`); worker `jobs/message-worker.js` (AUTO send `:1517,:4518`; DRAFT hold `:3957-4188`) |
| Echo reconciliation / external echo store | `:646,863` |
| AI context / drafts / billing / orders | worker + resolver chain (ADR-0013 §4–5); billing Guard 4c; Action Gate mutations |
| Inbox reads (local-DB only) | `conversation.service.js:1046,1093-1095` (list/detail), sorting `:267,352,380` (`last_activity_at`/`updated_at` DESC); **no Graph conversations edge exists anywhere in `EasyMod-backend/src`** (appendix §C.2 row 5, re-confirmed by grep this session) |
| Deletion / deauth contract | `meta-webhook-gdpr.handler.js:20-44` (signed_request HMAC, 24h age cap), `:108-139` (deletion), `:141-162` (deauth → `metaAuthorizationRecovery.processDeauthorization`); disconnect drains queue jobs (`message-queue.js:67-108`) |
| Logout cache clear | `EasyMod-frontend/src/app/lib/auth.ts:333-337` (`queryClient.clear()`) |

**Conclusion:** the preview adapter must be a pure read that imports none of the above
write paths. A static boundary test + runtime negative control enforce it (§11, M2-06).

## 3. Owner / role matrix

| Surface | Owner (write authority) | Read | Server enforcement |
|---|---|---|---|
| Gate flags (`META_PORTFOLIO_DISCOVERY_ENABLED`, `META_HISTORY_PREVIEW_ENABLED`) | Platform operator (env/config; production values founder-controlled) | server only | `config.js` `=== 'true'` convention (`config.js:34-54` pattern); default false everywhere incl. `.env.example`, `render-production-env.js`, CI |
| Portfolio Login Configuration (`META_LOGIN_CONFIG_ID_PORTFOLIO` → `config.metaLoginConfigIdPortfolio`) | Founder (Meta dashboard) + operator (env) | server only | same 6–32-digit fail-closed pattern as `META_LOGIN_CONFIG_ID`, must be distinct from it (§4 effective availability); **not** added to production-required set (no new secret needed on baseline) |
| Connect / reconnect / disconnect | Shop **OWNER** (existing UX; server: any authenticated shop member for OAuth connect today — unchanged) | shop members | `authenticate` + `verifyShopAccess` (JWT shop only); connect-asset authorized-set + credential + eligibility checks; advisory lock |
| Portfolio selector UI | Shop member (OWNER for the actual connect, matching existing connect UX) | shop members | capabilities endpoint tells UI whether to render; server re-checks gate at initiate/callback/connect regardless of UI |
| History preview | Shop member (read-class, consistent with Inbox reads — decision D3 below) | shop members | gate + `assertChannelBelongsToShop` + CONNECTED + token presence; server caps; per-shop rate limit |
| Channel settings PATCH | OWNER (`requireOwner`, `meta-channel.routes.js:162-168`) | shop members | unchanged |
| Meta dashboard / Live enablement / submission | **Founder only** (mission §2) | — | not reachable by any code path in this mission |

Decisions (recorded for controller review):
- **D1 — reconnect stays ordinary.** Reconnect always initiates with the ordinary
  configuration. `business_management` is a connect-time discovery aid, not a stored
  dependency; Page credentials re-mint through the existing three-permission path.
  This keeps "reconnect flow unchanged" literally true and avoids a new channel column.
  **Accepted limitation (controller ruling):** a Page whose visibility depended on the
  portfolio path — absent from `/me/accounts` under the three ordinary permissions —
  may not be rediscovered by ordinary reconnect; reconnect for such portfolio-only
  Pages is **deferred to a follow-up**, and recovery copy must NOT promise
  portfolio-path reconnect (assumption/limitation row A5, §12).
- **D2 — path selection is a server-validated enum, not a config ID.** The browser sends
  `connectionPath: 'portfolio'` at most; the server resolves the allowlisted config ID
  from its own env. No tenant/token/URL/version is ever client-supplied.
- **D3 — preview is shop-member read.** It exposes the same class of data the Inbox
  already shows for the same Page; OWNER-only would block staff from a read-only view
  without a security gain. The gate, channel ownership and CONNECTED checks are the
  authorization boundary. (Controller may tighten to OWNER; the design localizes this
  to one middleware line.)

## 4. Gates (the only two new switches)

| Flag | Default | Off behavior | On behavior |
|---|---|---|---|
| `META_PORTFOLIO_DISCOVERY_ENABLED` | `false` | `connectionPath:'portfolio'` rejected 409 `FEATURE_DISABLED`; capabilities reports false; callback never runs portfolio reads; zero new Graph calls | portfolio path available **iff** the portfolio config is also valid (effective-availability contract below); gate ON + config missing/invalid/identical ⇒ capabilities reports false + `PORTFOLIO_CONFIG_UNAVAILABLE`, initiate rejects, **no new control rendered** — ordinary-only, fail-closed |
| `META_HISTORY_PREVIEW_ENABLED` | `false` | preview endpoint 409 `FEATURE_DISABLED` (pattern: `inbox.routes.js:24-31`); no UI section; zero Graph reads | preview endpoint live for CONNECTED owned channels, server caps |

Convention: `config.js` booleans via `process.env.X === 'true'` (existing pattern
`config.js:34-54`); echo-coexistence precedent reads env at the use site
(`meta-oauth.service.js:447`) — either is acceptable, pick one per flag and pin it in
tests. Render sites: `.env.example`, `scripts/render-production-env.js`, CI defaults —
all false. **No addition to `CORE_REQUIRED`** (`production-config.validator.js:5-29`):
the production baseline boots with zero new secrets (mission §9.2).

New read endpoint (exists regardless of gates, exposes nothing when off):
`GET /api/channels/meta/oauth/capabilities` (authenticate + verifyShopAccess; pure
server-config read; no provider call). Declared in the OAuth-first block so
`/:channelId` never captures it (`meta-channel.routes.js:129` order rule).

**Capabilities contract — EFFECTIVE availability, not the raw flag (mission §6.1:
"missing configuration … must expose no new controls or data"):**

```text
portfolioDiscoveryEnabled =
    META_PORTFOLIO_DISCOVERY_ENABLED === 'true'
  AND META_LOGIN_CONFIG_ID_PORTFOLIO is present
  AND META_LOGIN_CONFIG_ID_PORTFOLIO matches /^[0-9]{6,32}$/
  AND META_LOGIN_CONFIG_ID_PORTFOLIO !== META_LOGIN_CONFIG_ID   (distinct configuration)
```

- Response: `{ portfolioDiscoveryEnabled: boolean, portfolioReason: string|null,
  historyPreviewEnabled: boolean }`. When the gate is ON but the config is
  missing/invalid/identical to the standard config, the endpoint returns
  `portfolioDiscoveryEnabled: false` + `portfolioReason: 'PORTFOLIO_CONFIG_UNAVAILABLE'`
  (sanitized enum; never the raw config value). When the gate is OFF,
  `portfolioReason: null`. `historyPreviewEnabled` is the raw history gate (no config
  dependency).
- Task 2 implements this exact predicate as `isPortfolioDiscoveryAvailable()`; the
  capabilities endpoint, the initiate guard (§5.1) and the callback guard (§5.2) all
  call the same helper — one predicate, three enforcement points, UI never trusted.
- The UI renders the portfolio selector **only** when `portfolioDiscoveryEnabled === true`
  (§5.4); gate-ON/config-missing therefore exposes no new control, fail-closed.

## 5. Workstream A — portfolio-aware Page connection

### 5.1 Consent (intentional, configuration-driven)

- `meta-oauth.validator.js` initiate body gains optional
  `connectionPath: Joi.string().valid('ordinary','portfolio').default('ordinary')`.
  Old clients (no field) → ordinary, byte-identical URL.
- `initiateOAuth` resolves the config ID **server-side**: ordinary → `config.metaLoginConfigId`;
  portfolio → `config.metaLoginConfigIdPortfolio` (env `META_LOGIN_CONFIG_ID_PORTFOLIO`).
  Initiate re-checks `isPortfolioDiscoveryAvailable()` (§4) independently of the UI:
  gate off → 409 `FEATURE_DISABLED`; gate on but config missing/invalid/identical →
  409 `PORTFOLIO_CONFIG_UNAVAILABLE` — fail-closed, never a silent downgrade to a
  different consent.
- State payload gains `connectionPath` + the resolved `loginConfigId` (server-only audit
  binding). Existing bindings (user, shop, platform, exact redirectUri, reconnect target,
  canary) unchanged. Single-use 15-min TTL unchanged.
- `buildAuthUrl({state, scopes, redirectUri, configId})` — optional server-resolved
  `configId` override; `scopes` still ignored; same fail-closed pattern; still no
  `override_default_response_type`. The portfolio configuration is a **distinct,
  allowlisted** Login-for-Business configuration (founder-created; assumption A2).
- Popup / blocked-popup / same-tab / cancellation / replay safeguards: **untouched**
  (`useMetaChannelConnection.ts` machinery). The path rides in the server state, so the
  frontend resume flow needs no new storage key.
- Missing grant at callback (no `business_management` in `debug_token` scopes): return
  ordinary pages + `portfolioDiscovery: { status:'DENIED', reason:'PORTFOLIO_PERMISSION_MISSING' }`
  (§5.2 whitelists); UI offers ordinary connection **without an automatic consent loop**
  (mission §6.2).

### 5.2 Callback-time discovery (bounded, server-side, no durable user token)

Runs inside `handleCallback` after the ordinary discovery, only when
`stored.connectionPath==='portfolio'` and `isPortfolioDiscoveryAvailable()` (§4) is
still true (server re-check; configuration may have changed since initiate). The
exchanged `userToken` is in scope here and nowhere else; it is never persisted
(existing contract `meta-oauth.service.js:207-229`).

Candidate reads (mission §6.4; token/task contract = assumption A1):

1. `GET /me/businesses?fields=id,name`
2. `GET /{authorized-business-id}/owned_pages?fields=id,name` — per business,
   concurrency ≤ 2, only businesses returned by step 1 (authorized set), **owned only**;
   shared/client assets explicitly out of first release (kept distinct, mission §6.4).

**Bounded traversal contract (Task 4 codes against this):** the existing
`paginateGraphCollection` (`MetaMessengerProvider.js:305-343`) is **UNBOUNDED** — it
loops until cursors exhaust with no traversal/elapsed cap (it does stop on a repeated
cursor and never follows `paging.next` URLs). Portfolio discovery therefore uses a
**bounded variant** (or a limit + early-stop wrapper around the helper) that enforces
the budget below, stops on a repeated cursor, and never follows a returned URL. Do
NOT assume the existing helper is already bounded. If the helper is reused, the
wrapper adds the early-stop and records its own diagnostics stage names (e.g.
`portfolio_businesses`, `portfolio_owned_pages`) — the existing `diagnostics.meAccounts`
stages are `/me/accounts`-specific and must not be overloaded.

Bounds (server constants, pinned in tests): ≤ 5 businesses traversed, ≤ 50 pages per
business, ≤ 100 portfolio Pages total, ≤ 1 retry per transient failure (429/5xx/network
only), ≤ 10 s elapsed budget for the portfolio pass. Cap hit or transient failure after
retry ⇒ `status:'PARTIAL'` with the matching reason (§5.2.1) — **a partial response
must never become "no Pages"**; ordinary results are always preserved (FU-MD-02 doctrine).

#### 5.2.1 Portfolio status + reason whitelists (single contract for server and UI)

Two explicit enums; Task 4's `discoverPortfolioPages` returns exactly this shape and
the frontend whitelist mirrors it. Reasons match the existing sanitized-reason pattern
`/^[A-Z][A-Z0-9_]{3,63}$/` (`meta-oauth.service.js:49`); anything unexpected collapses
to `PORTFOLIO_READ_FAILED` server-side, never a raw Graph string.

**STATUS enum** (`portfolioDiscovery.status`): `COMPLETE | PARTIAL | UNAVAILABLE | DENIED`

**REASON enum** (`portfolioDiscovery.reason`, nullable only on a successful COMPLETE):
`PORTFOLIO_PERMISSION_MISSING | PORTFOLIO_DISCOVERY_PARTIAL | PORTFOLIO_NO_BUSINESSES |
PORTFOLIO_NO_OWNED_PAGES | PORTFOLIO_READ_FAILED | PORTFOLIO_CONFIG_UNAVAILABLE`

| Status | Reason(s) | Meaning |
|---|---|---|
| `COMPLETE` | `null` | pass finished, ≥ 1 portfolio Page discovered |
| `COMPLETE` | `PORTFOLIO_NO_BUSINESSES` / `PORTFOLIO_NO_OWNED_PAGES` | pass finished, honestly empty (distinct from partial) |
| `PARTIAL` | `PORTFOLIO_DISCOVERY_PARTIAL` (cap hit) / `PORTFOLIO_READ_FAILED` (a business read failed after retry while others completed) | incomplete result; what completed is shown |
| `UNAVAILABLE` | `PORTFOLIO_CONFIG_UNAVAILABLE` (gate on, config missing/invalid/identical) / `PORTFOLIO_READ_FAILED` (technical failure before any read) | pass could not run |
| `DENIED` | `PORTFOLIO_PERMISSION_MISSING` | consented path but `business_management` absent from `debug_token` scopes |

Every status maps to at least one reason row and every reason to a defined status
(`PORTFOLIO_READ_FAILED` is the one dual-mapping reason: `PARTIAL` when other reads
completed, `UNAVAILABLE` when nothing could be read); §9's error table is the
merchant-facing projection of this same whitelist.

Credential minting for portfolio-discovered IDs (reuse, don't reinvent): a portfolio
Page enters the connectable set **only** through the existing machinery — the strict
three-grant intersection must allow it (`grantAllowsPage`), then minimal-triplet
hydration (`hydratePageByIdMinimal` / `hydrateStrictGrantedPage` pattern) must return a
matching ID + non-empty token. Success ⇒ asset with `eligibilitySource:
'GRANULAR_PERMISSIONS'`, `taskAvailability:'UNAVAILABLE'`, `source:'PORTFOLIO_DISCOVERY'`;
failure ⇒ visible in the portfolio mapping as **not connectable** with an honest reason
(e.g. the `GRANTED_PAGE_NOT_PERSONALLY_ACCESSIBLE` class when the person lacks the task).
Explicit task evidence already present is never overwritten (`preservePageTaskEvidence`).

Retention: the callback payload (existing Redis entry, same 15-min TTL, shop+actor
bound) gains a sanitized `portfolios` mapping `{businessId, businessName, pages:[{id,name}]}[]`
plus the discovery status. **This payload is the short-lived protected continuation**
(mission §6.3) — no new store, no cleanup job beyond existing TTL. The callback response
gains additive `portfolios` + `portfolioDiscovery` fields (id/name only; never tokens,
never paging URLs). The raw user token dies with the callback scope.

### 5.3 Connect authorization (unchanged chain)

`connect-asset` keeps every existing check (§2.1). Portfolio Pages are connectable
because they are in `callbackPayload.pages` **with a server-side credential and verified
eligibility provenance** — not because a business row listed them. A user-supplied
assetId outside the server set → 403 (existing `:298-301`). Tenant advisory lock,
cross-shop 409, reconnect 409, identity rollback, subscribe + app-scoped hard-verify:
all unchanged. No side effects from listing assets (discovery writes only the
server-side callback payload).

### 5.4 UI (Chat Settings → Facebook Pages)

- `ChannelOAuthFlowCard` page-select step: when `portfolios` is non-empty, an optional
  business selector (dropdown) filters the Page list; **direct selection stays
  available** (no forced business step). Pages deduplicated by Page ID across ordinary +
  portfolio sources; strongest eligibility evidence wins (explicit rejection preserved).
- Capabilities-driven: the portfolio option renders **only** when capabilities returns
  `portfolioDiscoveryEnabled === true` — the EFFECTIVE availability of §4 (gate ON AND
  valid, distinct portfolio config). Gate ON + config missing/invalid/identical renders
  **no new control** (fail-closed, mission §6.1); gate off ⇒ pixel-identical baseline
  (M2-01/M2-07). The UI whitelist for `portfolioDiscovery.status`/`reason` mirrors
  §5.2.1 exactly; unknown values collapse to the honest generic state.
- States covered (EN + BN, evidence-bounded, no foreign shop details, no role diagnosis
  from code 100 alone): no portfolio, no owned Page, incomplete access (PARTIAL),
  missing Page tasks, unsupported token, provider timeout, revoked access, another
  shop's claim (existing 409 copy), safe retry (existing retry affordance).
- Locale keys added to **both** en.json and bn.json line-aligned; translation-coverage
  and `verify:claims` green; no forbidden capability tokens (ADR-0011/0013 copy rules).

### 5.5 Subscription verification (independent, unchanged)

Connect marks CONNECTED only after the app-scoped `subscribed_apps` read confirms our
app + `messages` (existing hard-verify). The design keeps the evidence ladder distinct:
app-level `messages` vs `message_echoes` vs coexistence flag (default false, never
toggled to pass a test) vs individual Page subscription vs real inbound receipt vs
actual reply delivery. The comparison harness (§11) measures each separately; the
current field policy (`WEBHOOK_FIELDS=['messages']`) is unchanged.

## 6. Workstream B — earlier conversations (preview-only, separately gated)

### 6.1 Shape

Merchant-initiated **View earlier conversations** for one selected connected Page, in a
distinct read-only Inbox section. First release = **preview only, zero persistence**.
Persistent import is explicitly deferred: it requires approved storage/data-use/deletion
contracts + a protected idempotent write path (mission §7); the gap is recorded, import
stays disabled. If the API/allowed-purpose question is unresolved at implementation
time, ship the isolated adapter + contract tests + fixture-backed UI with external
reads off and live behavior UNVERIFIED (mission §7 fallback) — which is also the
default shipping posture: gate OFF in production until a founder-authorized rehearsal.

### 6.2 Server path

`GET /api/channels/meta/:channelId/history-preview` (declared in the OAuth-first block
order rules; `validate(v.channelIdParam)`):

1. Blanket `authenticate` + `verifyShopAccess` (JWT shop only).
2. Gate off → 409 `FEATURE_DISABLED` (inbox pattern).
3. `assertChannelBelongsToShop` (controller `:35` pattern) → 404 cross-tenant.
4. Channel must be `platform='facebook'`, `status='CONNECTED'`, token present →
   409 `CHANNEL_NOT_CONNECTED` otherwise.
5. Per-shop rate limit (express-rate-limit Redis store, `app.js:90` pattern) + server
   constants: **10 threads × 20 text messages**, ≤ 11 Graph calls per request
   (1 conversations edge + ≤ 10 message edges), ≤ 10 s budget, ≤ 1 transient retry,
   repeated-cursor stop, never follow returned paging URLs.
6. Provider read (new isolated method, Page token + `appsecret_proof`, `GRAPH_BASE`
   v22.0 default): `GET /{page-id}/conversations?fields=id,updated_time&limit=10` →
   per thread `GET /{conversation-id}/messages?fields=id,from,to,message,created_time&limit=20`.
   Exact field/permission support at v22.0 = assumption B1 (UNVERIFIED; the adapter
   degrades to an honest `HISTORY_PREVIEW_UNAVAILABLE` on refusal, never a fake empty).
7. Ownership validation: the edge is Page-scoped by construction; additionally validate
   returned message `from`/`to` reference the exact Page or a page-scoped user, and ID
   shapes. Anything off-Page is dropped, not displayed.
8. DTO shaping (pure function): direction from `from.id === pageId`; text-only messages
   (non-text counted into an honest `partial` indicator); participant display names
   resolved **only** from existing local customers of this shop (read-only lookup),
   else a generic label. **Opaque client keys:** Meta thread IDs can embed participant
   IDs, so the client never receives raw provider conversation/message IDs — the DTO
   carries per-response opaque `threadKey`/`messageKey` (random, server-generated).
   Provider-ID dedup (stable provider message ID within the correct shop+Page scope)
   stays **server/internal**; no raw PSIDs, no credentials, no paging links in the
   response.

### 6.3 Zero-side-effect invariant (the core safety property)

The adapter (`meta-history-preview.service.js` + provider method) imports **only** the
provider, the channel read service and the local customer read lookup. It must never
import or call: `storeIncomingMessage`, `dispatchMessageJob`, `messageQueue`,
receipt service, consent service, conversation/message writes, SSE emitters, AI
context/draft paths, billing, analytics, orders. Enforcement:

- **Static boundary test** (pattern: ADR-0013 §5 boundary test) forbidding those imports
  in the adapter module graph.
- **Runtime negative control (M2-06):** real isolated Postgres + Redis; snapshot
  `message-processing` queue depth + Conversation/Message/receipt/consent row counts +
  unread metadata; run preview twice + a concurrent live webhook fixture; assert counts
  unchanged by preview, the genuine inbound event still ingests exactly once, and no
  duplicate appears (ingestion's `external_id` dedup `:1068-1131` remains the sole
  dedup authority — preview writes nothing, so it cannot duplicate or suppress).
- Refresh / pagination overlap / out-of-order delivery: preview is stateless; ordering
  is by provider `created_time` within the response only. No conversation reopen, no
  assignment/takeover change, no unread, no consent reset, no messaging-window extension
  (nothing is written at all).

### 6.4 Invalidation & retention

- **Retention: zero.** Nothing persisted server-side; the client holds the preview in
  react-query memory only. Disconnect / revocation / tenant change / expired session /
  deletion ⇒ the next request fails closed (steps 3–4 + Graph 190 handling); there is no
  retained history to clear. Logout/shop-change clears the cache (`auth.ts:337`
  `queryClient.clear()` — pinned by M2-08).
- Deletion/deauth contracts stay as-is (`meta-webhook-gdpr.handler.js`); because preview
  stores nothing, it adds no erasure surface. The privacy/retention text reconciliation
  (mission §8) must state preview-only behavior **before** any real data access.
- UI: distinct Inbox section, read-only historical label per thread, timestamps,
  direction, source label, partial indicator; **no reply affordance, no unread badge,
  never merged into the live conversation list**; EN + BN; keyboard accessible; 390px.

## 7. API examples (ALL IDs FICTITIOUS — shape demonstrations only)

```http
POST /api/channels/meta/oauth/initiate
{ "platform": "facebook", "connectionPath": "portfolio" }        ← optional; default ordinary

200 → { "success": true, "data": {
  "redirectUrl": "https://www.facebook.com/v22.0/dialog/oauth?client_id=…&config_id=…&state=facebook:…",
  "state": "facebook:shop-uuid:00000000-0000-4000-8000-000000000001:…" } }
```
(The dialog URL is built server-side; the browser never sees or supplies `config_id`.)

```jsonc
// POST /oauth/callback response — additive fields only when path=portfolio
{ "pages": [ { "id": "100000000000001", "name": "Fictitious Page A", "connectable": true,
               "tasks": ["MESSAGING","MANAGE"], "eligibilitySource": "META_TASKS",
               "taskAvailability": "PRESENT" } ],
  "tempToken": "<opaque 64-hex — never a Meta token>",
  "reconnectChannelId": null, "reconnectAssetId": null,
  "discoveryReason": null, "supportRef": null,
  "portfolios": [ { "businessId": "900000000000001", "businessName": "Fictitious Portfolio",
                    "pages": [ { "id": "100000000000001", "name": "Fictitious Page A" },
                               { "id": "100000000000002", "name": "Fictitious Page B (no task)" } ] } ],
  "portfolioDiscovery": { "status": "COMPLETE", "reason": null } }
  // status ∈ COMPLETE | PARTIAL | UNAVAILABLE | DENIED; reason whitelist + mapping: §5.2.1
```

```http
POST /api/channels/meta/oauth/connect-asset
{ "assetId": "100000000000001", "displayName": "Fictitious Page A",
  "tempToken": "<opaque>", "platform": "facebook" }
→ existing connect chain; 403 if asset ∉ server authorized set; 409 cross-shop claim.
```

```jsonc
// GET /api/channels/meta/00000000-0000-4000-8000-0000000000aa/history-preview
{ "success": true, "data": {
  "threads": [ { "threadKey": "opaque-random-key-1",   // NOT the provider conversation ID
    "updatedTime": "2026-12-01T10:00:00Z", "participantLabel": "Known customer (local match)",
    "partial": false,
    "messages": [ { "messageKey": "opaque-random-key-2", "direction": "inbound",
                    "text": "<customer text — never logged, never committed>",
                    "createdTime": "2026-11-30T09:58:00Z" } ] } ],
  "partial": false, "reason": null } }
// Keys are opaque + per-response; provider conversation/message IDs stay server/internal
// (§6.2 step 8). Gate off → 409 { "error": { "code": "FEATURE_DISABLED" } }; cross-tenant → 404.
```

## 8. Grant & token lifecycle (binding)

- Grant semantics EXPLICIT/ALL/NONE/UNKNOWN and the strict fallback are reused verbatim
  (§2.1); portfolio discovery adds **no** new grant interpretation. `business_management`
  presence is read from `debug_token` `scopes` only to decide whether the portfolio pass
  may run; it never widens the three-grant Page intersection.
- User token: exchanged in callback, used in-scope for ordinary + portfolio discovery,
  never stored durably; its expiry stays informational-only in the callback payload
  (`meta-oauth.service.js:219-226`).
- Page tokens: minted by listing/hydration with the long-lived user token; stored
  encrypted (`page_access_token_ct` entity setter); **no scheduled expiry fabricated**
  (NULL = no scheduled expiration); expiry stamped only from `debug_token` evidence
  (`inspectPageTokenLifecycle`); invalidation detected at send time (existing
  `recoverInvalidToken` path). The refresh-job failure-taxonomy follow-up (FA-4) stays
  separately scoped — this mission does not touch it.
- `appsecret_proof` on every Graph call (existing helper); secret redaction lists
  extended to any new call site (FU-MD-01 doctrine).
- Discovery only during the authorized callback; the callback payload is the only
  continuation (15-min TTL, shop+actor bound, single-use state consumed).

## 9. Error states (sanitized enums → HTTP → recovery; EN+BN copy)

Portfolio rows are the merchant-facing projection of the §5.2.1 whitelists — the
status column there and the reason enum here are the SAME contract (server/UI agree).

| Enum (additive unless noted) | HTTP | Merchant meaning | Recovery |
|---|---|---|---|
| `FEATURE_DISABLED` (existing pattern) | 409 | capability not enabled | none offered; UI hidden |
| `PORTFOLIO_CONFIG_UNAVAILABLE` (status `UNAVAILABLE`) | 409 at initiate; capabilities returns `portfolioDiscoveryEnabled:false` + this reason (200) | gate on but portfolio config missing/invalid/identical | no portfolio control rendered; ordinary connection only |
| `PORTFOLIO_PERMISSION_MISSING` (status `DENIED`) | 200 (callback) | portfolio path consented but grant absent | ordinary connection offered; no consent loop |
| `PORTFOLIO_DISCOVERY_PARTIAL` (status `PARTIAL`) | 200 | cap hit; some business reads incomplete | show what completed + honest partial banner; retry affordance |
| `PORTFOLIO_READ_FAILED` (status `PARTIAL` when other reads completed, else `UNAVAILABLE`) | 200 | technical failure after bounded retry | ordinary results preserved; retry |
| `PORTFOLIO_NO_BUSINESSES` / `PORTFOLIO_NO_OWNED_PAGES` (status `COMPLETE`, honestly empty) | 200 | empty portfolio result (distinct from partial) | ordinary path; explain |
| `GRANTED_PAGE_NOT_PERSONALLY_ACCESSIBLE` (existing) | 200 | selected Page lacks personal task | existing evidence-bounded recovery steps; no role claim from code 100 |
| `META_ASSET_ALREADY_CONNECTED` (existing) | 409 | another shop's claim | existing copy; no foreign shop details |
| `META_RECONNECT_TARGET_MISMATCH` (existing) | 409 | reconnect drifted | reconnect from the Page card |
| `HISTORY_PREVIEW_UNAVAILABLE` | 502 | Graph refused/unsupported at this version | honest unavailable state; no fake empty; no auto-retry loop |
| `HISTORY_PREVIEW_PARTIAL` | 200 | caps/partial fields hit | partial indicator |
| `CHANNEL_NOT_CONNECTED` (existing class) | 409 | Page not connected/token absent | connect/reconnect first |
| Graph 190/463 class (existing) | 401/503 | authorization died | existing `META_AUTHORIZATION_REQUIRED` recovery |

All client-facing reasons are enum-whitelisted (existing `DISCOVERY_REASON_PATTERN`
discipline); raw Graph strings never reach the client; `supportRef` UUID-gated.

## 10. Rollback

- **No schema migration** (callback payload is Redis-additive; preview is stateless).
  Expand-only API fields; old clients ignore them.
- Flag rollback: set either flag false ⇒ that capability's endpoints fail closed and
  its UI disappears; ordinary flow provably unchanged (M2-01/M2-08 pins). No data
  cleanup needed (nothing new persisted).
- Image rollback: standard guarded floor restore (ADR-0017 two-stage); the baseline
  three-permission surface is identical with flags off, so rollback cannot strand a
  merchant mid-flow beyond the existing 15-min state TTL.
- Deploy qualification (mission §9): default-off code only; ordinary login unchanged;
  disabled features fail closed on direct access; no new permission requested; no new
  production secret; no new data flow starts.

## 11. Test plan (failing tests first; repeat on final head)

Lane commands verified in `package.json` this session. Real isolated Postgres + Redis
for race/tenant lanes; mocked Graph elsewhere; **no live scripts by default**.

| Matrix ID | Coverage | Lane / new pins |
|---|---|---|
| M2-01 | gates off: no new provider calls, no extra permissions; ordinary connect/redirect/reconnect pass; **gate ON + config missing/invalid/identical exposes no control** | backend `test:security:meta-pages` (URL no-scope pins extended to portfolio config path; gate-off initiate/callback pins; `isPortfolioDiscoveryAvailable()` truth table incl. gate-ON/config-missing, invalid-pattern, identical-to-standard ⇒ capabilities false + `PORTFOLIO_CONFIG_UNAVAILABLE`, initiate 409); frontend `test:unit` (capabilities false ⇒ no selector, both gate-off and gate-ON/config-missing); e2e existing `meta-oauth-contract.spec.ts` green unchanged |
| M2-02 | distinct truthful outcomes: missing scope / empty list / no tasks / EXPLICIT+code 100 / rich-fail+minimal-ok / portfolio-only discovery | new portfolio discovery unit suite (fixture matrix incl. PR #222/#351 shapes); `meta-activation-evidence.test.js` extended |
| M2-03 | wrong actor/shop, foreign asset, expired attempt, replay, duplicate selection, two shops racing one Page | `test:integration` on **real isolated Postgres+Redis**: advisory-lock race, state replay (`take` single-use), cross-shop 409, callback-payload shop/user binding |
| M2-04 | two Pages, pagination overlap, repeated cursors, 429, timeout, revoked token, failed subscription; other-app subscription never satisfies | paginator unit pins (repeat-cursor, never-follow-URL), transient-retry-once pins, app-scoped verify pins (existing + portfolio source) |
| M2-05 | webhook fixture → queue → worker → correct Inbox; replay/echo no duplicate; DRAFT never delivers; MANUAL/stop/opt-out/takeover/stale-approval preserved | `test:meta:e2e` (existing 115-test surface) + new preview-race fixture |
| M2-06 | history read twice, live race, cross-tenant denial, partial, deletion, disconnect; **negative control detects accidental enqueue** | new preview contract suite: static import-boundary test + queue-depth/DB-count assertions on real isolated deps (§6.3) |
| M2-07 | desktop + 390px, EN+BN, popup/same-tab recovery, denied grants, loading/error, keyboard, return nav; Mission 01 preserved | frontend `test:unit` (`--pool=threads`), `build`, affected Playwright specs + new portfolio-selector / history-preview specs registered in the CI lane list |
| M2-08 | redaction, callback validation, flag rollback, no stale data after logout/shop change, production config disabled by default; capabilities fail-closed on gate-ON/config-missing | redaction sentinel tests (new call sites; capabilities never echoes the raw config value), `render-production-env` defaults test, `workflow-deploy-guard.test.js`, logout `queryClient.clear()` pin, capabilities gate-ON/config-missing pin (no control exposure) |

Full battery (mission §8): backend `test:security:meta-pages`, `test:security`,
`test:integration`, `test:meta:e2e`; frontend `test:unit`, `build`, Playwright CI lanes;
root `verify:claims`; tsc delta 0; locale parity; tenant tests. Record before/after
failures, commands, counts, retries, skips, cleanliness, proof environment. Known
pre-existing local classes (container-parity integration failures, Node25/Win
grounding-boundary flakes) are recorded as pre-existing at base, not weakened.

Comparison harness (mission §8, synthetic by default): runs A (three permissions) /
B (+`pages_read_engagement`) / C (+`business_management`) against the same isolated
fixtures; any later live comparison holds app/tester/portfolio/Page/tasks/**Graph
version**/release/token-type/selection constant; consent carryover / denied consent /
version drift ⇒ INCONCLUSIVE. Never revoke production access for a cleaner comparison.

## 12. Assumptions requiring external confirmation (UNVERIFIED until checked)

| # | Assumption | Confirm by / owner |
|---|---|---|
| A1 | `GET /me/businesses` + `/{business-id}/owned_pages` accept the callback **user token** with `business_management` at v22.0; task requirements for owned_pages reads | Meta Page-asset docs re-read + founder-authorized TestApp rehearsal |
| A2 | A distinct portfolio Login-for-Business configuration can exist (founder-created) granting the three + `business_management` (+ dependency `pages_read_engagement` if bundled) | Founder dashboard action; config ID stays server-side |
| A3 | Meta may bundle `business_management` grants with its dependencies — the isolatable B-run may be impossible | Live comparison; document enforced dependency, keep INCONCLUSIVE honest |
| A4 | Portfolio discovery does not fix missing personal Page tasks (PR #351) — recovery copy stays gap-naming | Already CODE-grounded; live confirmation in rehearsal |
| A5 | **Recorded limitation (D1):** portfolio-only Pages (invisible to `/me/accounts` under the ordinary three permissions) may not be rediscovered by ordinary reconnect; their reconnect is deferred to a follow-up. Recovery copy must not promise portfolio-path reconnect | Controller-accepted limitation; follow-up scope decision owed before any portfolio-only Page is connected in production |
| B1 | `/{page-id}/conversations` + `/messages` fields supported at **v22.0** with Page token + MESSAGING task + `pages_messaging`/`pages_read_engagement` | Meta Page Conversations reference re-read at the deployed version; TestApp rehearsal |
| B2 | Allowed use + retention for a read-only preview fits existing privacy/deletion contracts | Founder + privacy-text reconciliation before any real history access |
| B3 | TestApp exact redirect/webhook/login configuration (R.3 unknowns) | Founder per setup sheet |
| B4 | Submitting app's actual review form / testing requirements / eligible evidence | Founder dashboard inspection; never claimed from memory |
| B5 | Dec-21 readback facts (R.2 rows) still current | Live dashboard re-read; all UNVERIFIED this session |

## 13. fullstack-guardian security pass (applied to this design)

Three perspectives, per the invoked skill + its security checklist:

**Backend** — every new endpoint sits behind the existing blanket `authenticate` +
`verifyShopAccess` (JWT shop only; body/header shop IDs never trusted); gate checks are
server-side and independent of UI visibility; connect authorization is the existing
server-set + credential + provenance chain (no client-supplied authorization input);
parameterized Sequelize queries only (advisory lock uses replacements, existing pattern);
bounded traversal/concurrency/retries/elapsed budgets on every new provider call;
transient-only retry; repeated-cursor stop; never follow provider URLs.

**Frontend** — capabilities-driven rendering (server truth, not local flags); React
escaping for all provider-derived strings (no `dangerouslySetInnerHTML`); preview text
rendered as text only; popup/nonce/replay machinery untouched; preview cache cleared on
logout/shop change (`queryClient.clear()`); EN/BN parity; keyboard + 390px covered.

**Security checklist mapping:**

| Check | Design answer |
|---|---|
| Auth | blanket middleware on all new routes; capabilities endpoint authenticated too |
| Authz | shop from JWT; `assertChannelBelongsToShop`; connect authorized-set 403; cross-shop advisory lock + 409; OWNER on settings PATCH unchanged; preview decision D3 recorded |
| Input | Joi on every body/param (enum path, UUID channelId, no client bounds/config/token/URL/version); server constants for caps |
| Output | explicit sanitized DTOs; enum-whitelisted reasons; no tokens/PSIDs/paging URLs/raw Graph strings; secret redaction lists on new call sites; no customer text in logs |
| Rate limit | global limiter (app.js:90) + per-shop limiter on preview; provider budgets bound outbound volume |
| Logging | security events via structured logger (initiate/callback/connect already logged); preview logs metadata only (counts, reason enums), never message text |
| IDOR | asset/channel IDs validated against server-side shop-scoped sets before any read/write |
| CSRF | single-use server state + nonce binding (existing); preview is a GET read with no mutation |
| XSS | text-only rendering; no HTML injection surface added |
| Secrets | no new production secret; config IDs server-side; `appsecret_proof` everywhere; nothing sensitive committed |

## 14. Implementation order (drives Tasks 2–9)

A-first, independently releasable: (1) gates + capabilities + validator/state path
binding + fail-closed tests; (2) portfolio discovery pass + credential reuse + callback
DTO; (3) UI selector + EN/BN + states; (4) comparison harness + M2-01..05/07/08 pins.
B separately: (5) isolated adapter + contract tests + negative control (M2-06);
(6) fixture-backed Inbox section + gate; (7) setup sheet + permission table + reviewer
package (mission §8). A blocked B never stalls A (mission §1). Each slice: failing tests
first, repo gates (`karpathy-guidelines`, `security-reviewer`, `test-master`,
`code-reviewer`), protected PR, qualified default-off deploy per ADR-0017 only when the
mission reaches its release task.
