# Chat Settings + Storefront Setup — Baseline & Before/After Map

Mission: **Consolidate Chat Settings + Storefront setup** (nav + state-truth + storefront card).
Branch: `feat/chat-settings-storefront-setup-20261221` @ `e1e079a5822d2a42ec25cee6a9436dcfe1511549`
Baseline captured BEFORE any code change (origin/main tip re-verified 2026-12-21: still `e1e079a5`).
Production runtime reference: `c7a0aee3`, migrations 92, deploy gate false (read 2026-12-20/21).
Captures are mock-only (dev server, synthetic fixtures, no real backend, no real Meta).

All line refs below were spot-checked against this worktree at `e1e079a5`.

## 1. Nav + surface ownership (before)

| Surface | Where the pointer lives | Exact fact |
|---|---|---|
| Sidebar "Business settings" group | `EasyMod-frontend/src/app/components/DashboardLayout.tsx` L85-92 (`settingsNavigation`) | 6 entries: business-info, chat, delivery, payment, notifications, faqs |
| `nav.chat` rail entry | same file L87 | `{ name: t('nav.chat'), path: '/manage-shop/channels', icon: MessageSquare, groupPaths: ['/manage-shop/channels', '/manage-shop/automation'] }` — labelled "Chat"/"চ্যাট" but points at Channels; Automation is only active-state shadow (`groupPaths`) |
| Storefront rail entry | same file L79-81 | conditional on `useStorefrontEntitlement()` (L67) — same `/api/addons` STOREFRONT `enabled` state the manager uses (M12 D8 / SF-15); hidden on failed read |
| Settings hub (`/manage-shop` index) | `EasyMod-frontend/src/app/components/SettingsHub.tsx` L9-64 | 9 tiles; tile2 channels L16-21, tile3 automation L22-27, tile6 storefront L40-45 (`/manage-shop/storefront`) |
| Profile-tab bot link | `EasyMod-frontend/src/app/components/business-faq/ProfileTab.tsx` L627-644 | `<Link to="/manage-shop/automation" data-testid="business-info-automation-link">` — second entry point to Automation from inside business-info |
| Rail title fallback | `DashboardLayout.tsx` L131 | sticky title = matched nav item name when one matches (e.g. `/manage-shop/faqs` shows its own "FAQs"); only when NO nav item matches does `/manage-shop*` fall back to `nav.settings` (the hub `/manage-shop` itself renders "Settings") |

i18n keys (verified line numbers, `src/i18n/locales/`):

| Key | en.json | bn.json | Text |
|---|---|---|---|
| `nav.chat` | 3802 | 3802 | "Chat" / "চ্যাট" |
| `manageShop.hub.storefront.name/desc` | 3484-3487 | 3484-3487 | "Shopping page" / "কেনার পেজ" |
| `dashboard.setup.noteBody` | 1741 | 1741 | mentions **"Business Settings"** as where Draft/Auto are chosen — the setup card never links there (see stale href below) |

### 1a. Nav after — Task 2 (standalone Chat Settings destination)

| Surface | Fact (after, this branch) |
|---|---|
| Rail groups | `DashboardLayout.tsx` renders **four** labelled groups: Workspace / **Chat Settings** / Business settings / Account & ops. Chat Settings sits between Workspace and Business settings; Business settings now holds 5 entries (chat entry removed) |
| Chat Settings item | `chatSettingsNavigation` L88-90: `{ name: t('nav.chatSettings'), path: '/manage-shop/channels', icon: MessageSquare, groupPaths: ['/manage-shop/channels', '/manage-shop/automation'] }`; rail block L218-238 (`nav.groups.chatSettings` header L223). Active matcher / `allNavItems` (L136) / AppBar title unchanged in semantics |
| Account menu | new row → `navigate('/manage-shop/channels')` with MessageSquare icon, **immediately after** the `nav.shopSettings` row (L382-386), same row component/handler style |
| Mobile bottom bar | UNCHANGED — `mobileNavigation = navigation` (5 workspace destinations; never 7) |
| Routes/URLs | zero changes — `/manage-shop/channels` canonical, `/channels` + `/manage-shop/chat-settings` redirects untouched |
| i18n keys | `nav.chat` removed; replaced in place at **L3802** of en.json/bn.json by `nav.chatSettings` ("Chat Settings" / "চ্যাট সেটিংস"); `nav.groups.chatSettings` added at **L3812** inside `nav.groups` — both locales line-aligned; translation-coverage test green |

## 2. Route map (before column complete; after filled by Tasks 2-7)

Route table authority: `EasyMod-frontend/src/app/routes.ts`. Server authority:
`EasyMod-backend/src/modules/*` (frontend guards are UX only — server middleware is the real gate).

### 2.1 `/manage-shop` (hub)

| Aspect | Before (this baseline) | After (template — Tasks 2-7) |
|---|---|---|
| Mounted component | `SettingsHub.tsx` via `ManageShop.tsx` Outlet (routes.ts L216-219: index → SettingsHub) | **Task 3:** hub is **7 tiles** — tile2 channels + tile3 automation deleted (chat affordances moved to the Chat Settings rail group); tile6 storefront untouched (Task 7 owns it) |
| API + react-query key | none — static `<Link>` tiles only | unchanged |
| Server auth | n/a (no fetch) | unchanged |
| Runtime consumers | rail `nav.settings` title fallback (DashboardLayout L131); hub tiles are the settings IA | unchanged — URLs preserved; `manageShop.hub.{channels,automation}.*` locale entries left unused-but-in-place (surgical) |
| Tests pinning it | no dedicated unit test found for SettingsHub; tile paths exercised indirectly via per-destination specs (see 2.2-2.5) | **Task 3:** NEW `src/app/components/__tests__/SettingsHub.test.tsx` (7 tiles, no chat hrefs, storefront kept) + e2e `chat-settings-nav.spec.ts` A5 hub absence pin (scoped to `main`) |

### 2.2 `/manage-shop/business-info`

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | `business-faq/BusinessFaqWorkspace.tsx` (routes.ts L220), 3 tabs Profile/FAQs/Policies; **Profile is the default tab**; `ProfileTab.tsx` holds the bot link L627-644 → `/manage-shop/automation` | **Task 3:** bot link block DELETED from `ProfileTab.tsx` (supersedes FAQ-redesign P11); legacy `BusinessInfoSettings.tsx` copy deleted too; `manageShop.businessInfo.automationLink.{cta,desc,title}` removed from BOTH locales — Profile carries zero chat affordances |
| API + react-query key | `GET/PUT /api/shop/business-info` (`src/api/domains/shop.ts` L28-36) via `apiClient.getShopBusinessInfo/updateShopBusinessInfo`; direct await + local state — **no react-query key** (ProfileTab L182, L295) | |
| Server auth | `modules/shop/shop.routes.js` L71 GET: blanket `authenticate`; L74 PUT: `verifyShopAccess`, `requireOwner`, `shopBusinessInfoValidator` | |
| Runtime consumers | rail `nav.businessInfo` (DashboardLayout L86); hub tile1 (SettingsHub L10-15); setup-status task **`shop_profile`** `href: '/manage-shop/business-info'` (`modules/setup/setup-status.service.js` L18/L81-85) | |
| Tests pinning it | `business-faq/__tests__/ProfileTab.test.tsx` (+ FaqTab/PoliciesTab); e2e `tests/e2e/business-info-guardrails.spec.ts`; legacy unit pins: `BusinessInfoSettings.test.tsx`, `BusinessInfoGuardrails.test.tsx` (see §4) | |

### 2.3 `/manage-shop/channels`

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | `channels/ChannelsOverview.tsx` (routes.ts L221); `channels/ChannelDetail.tsx` at L222 | |
| API + react-query key | `GET /api/channels/meta` (`src/api/domains/meta-channels.ts` L166-169 `listMetaChannels`); react-query key `["channels"]` (ChannelsOverview L83-85); SSE `useChannelSettingsSSE` on `/api/conversation/events` invalidates `["channels"]`, `["channel-settings", id]`, `["conversations"]` | |
| Server auth | `modules/channel-providers/meta-channel.routes.js` L122 `authenticate`, L127 `verifyShopAccess` (router mounted at `/api/channels/meta`; `GET /` = list, header doc L10) | |
| Runtime consumers | rail `nav.chat` L87 points HERE (label "Chat"); hub tile2 (SettingsHub L16-21); `dashboard/ConnectionHealth.tsx`, `shell/AiStatusChip.tsx` also reference the path | **Task 2 (nav):** rail entry is now `nav.chatSettings` (DashboardLayout L88-90) inside the new standalone Chat Settings group rendered between Workspace and Business settings (L218-238), label "Chat Settings"/"চ্যাট সেটিংস"; account-menu row added immediately after Shop settings (L382-386). Hub tile2 untouched until Task 3; `ConnectionHealth`/`AiStatusChip` paths unchanged |
| Tests pinning it | `channels/__tests__/ChannelsGuardrails.test.tsx`, `ChannelsOverview.test.tsx`, `oauth-same-tab-return.route.test.tsx`; e2e `channels-guardrails.spec.ts`, `channel-automation.spec.ts`, `meta-oauth-contract.spec.ts`, `ai-reply-mode.spec.ts` | |

### 2.4 `/manage-shop/automation`

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | `BusinessAutomationDefaults.tsx` (routes.ts L223) | |
| API + react-query key | `GET/PUT /api/shop/ai-settings` (`shop.ts` L82-90) + `GET /api/notifications/telegram` (`src/api/domains/notification.ts` L5-9); Promise.all direct await (component L84-85), save via `updateShopAISettings` (L117) — **no react-query key** | |
| Server auth | `shop.routes.js` L101 GET: `authenticate`; L104 PUT: `verifyShopAccess`, `requireOwner` (intent-thresholds variants L113/L116 same pattern) | |
| Runtime consumers | rail `nav.chat` `groupPaths` shadow-active (L87); hub tile3 (SettingsHub L22-27); ProfileTab bot link L627-644; **stale server pointer**: `setup-status.service.js` L97 `ai_settings` task `href: '/manage-shop/business-info'` (AI/automation settings live at `/manage-shop/automation`) | **Task 2 (nav):** `/manage-shop/automation` still lights the rail item through `groupPaths` — the entry moved into the standalone Chat Settings group (`nav.chatSettings` L88-90, matcher/title semantics unchanged). Hub tile3 until Task 3; bot link until Task 4; stale server pointer until Task 6 |
| Tests pinning it | `BusinessAutomationDefaults.test.tsx`; `automation/__tests__/AutomationGuardrails.test.tsx`; e2e `automation-guardrails.spec.ts`, `ai-reply-mode.spec.ts` | |

### 2.5 `/storefront` (and `/manage-shop/storefront`)

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | `storefront/StorefrontManager.tsx` — mounted TWICE: `/manage-shop/storefront` (routes.ts L229) and first-class `/storefront` (L247, M12 D8/SF-15; L229 kept for bookmarks + hub tile) | |
| API + react-query key | `src/api/domains/storefront.ts` L179+: `GET/POST/PATCH /api/storefront/manage`, `PUT /manage/settings`, `PUT /manage/products`, `POST /manage/publish`, `POST /manage/unpublish`, `POST /manage/handoff-refs`, `GET /manage/stats`; merchant view also reads the public handoff `GET /api/storefront/public/:slug/handoff` (`getStorefrontMessagingHandoff` L268-274, routes L193); + `GET /api/product` (`product.ts` L32-33) + entitlement `GET /api/addons`; component local state — **no react-query key** | |
| Server auth | `modules/storefront/storefront.routes.js` L155-184: `/manage` subtree = `authenticate`, `verifyShopAccess`, `requireOwner` (all merchant writes owner-only); public `/store/:slug` surfaces incl. `GET /public/:slug/handoff` (L193) = no auth, `publicIpLimiter` + `publicBrowseLimiter` + `resolvePublishedStorefront` gate | |
| Runtime consumers | rail `nav.storefront` (entitlement-gated, DashboardLayout L79-81); hub tile6 (SettingsHub L40-45); `inbox/StorefrontHandoffButton.tsx`; public `StorefrontBuyer` at `/store/:slug` (routes.ts L178) | |
| Tests pinning it | `storefront/StorefrontManager.test.tsx` (+ StorefrontBuyer/Receipt tests); e2e `storefront-m12-evidence.spec.ts`, `commerce-os-storefront.spec.ts` | |

### 2.6 `/manage-shop/faqs`

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | `business-faq/BusinessFaqWorkspace.tsx` (routes.ts L228) — same shell as business-info; initial tab is route-driven: pathname ending `/faqs` → **faqs** tab, everything else profile (BusinessFaqWorkspace L34-45) | |
| API + react-query key | `GET/POST /api/knowledge/faqs`, `PATCH/DELETE /api/knowledge/faqs/:id`, `POST /api/knowledge/faqs/:id/{archive,restore,resync}`, `POST /api/knowledge/faq/search`, `GET /api/knowledge/gaps` + suggestions (`src/api/domains/knowledge.ts` L94-250 via `faqApi` aliases, api/index.ts L175-181); FaqTab direct await + local state — **no react-query key** | |
| Server auth | `modules/knowledge/knowledge.routes.js` L11 `authenticate` blanket; L23-30 list/create/update/archive/restore = shop-member; L31-32 resync + delete = `requireOwner` | |
| Runtime consumers | rail `nav.faqs` (DashboardLayout L91); hub tile8 (SettingsHub L52-57); `/knowledge` redirect (routes.ts L248) | |
| Tests pinning it | `business-faq/__tests__/FaqTab.test.tsx`; e2e `faq-guardrails.spec.ts`, `business-faq-workspace.spec.ts`, `faq-worklist-lifecycle.spec.ts`; no test pin found for the `/knowledge` redirect | |

### 2.7 `/channels` (redirect)

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | none — loader `redirect('/manage-shop/channels')` inside the protected shell (routes.ts L214); sibling legacy redirect `/settings/channels` outside the shell (L269-271) | |
| API + react-query key | none (redirect) | |
| Server auth | shell `protectedLoader` (routes.ts L209) = authenticated session; no backend call for the redirect | |
| Runtime consumers | old bookmarks; code that still links `/channels` (none found in routed app after W2 nav work) | |
| Tests pinning it | no direct test pin found (routes.ts-level) | |

### 2.8 `/channels/oauth-callback`

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | `OAuthCallbackPage.tsx` — STANDALONE top-level route, deliberately OUTSIDE DashboardLayout (routes.ts L202-206) so the popup loads only spinner + postMessage handler | |
| API + react-query key | completes the Meta exchange via `POST /api/channels/meta/oauth/callback` (`src/api/domains/meta-channels.ts` L185) + connect-asset L198 | |
| Server auth | `meta-channel.routes.js`: oauth routes declared AFTER blanket `authenticate` (absolute L122) + `verifyShopAccess` (L127) — comment L129 "declared first to avoid /:channelId collision" refers to route order, not to auth | |
| Runtime consumers | Messenger OAuth popup flow from ChannelsOverview/ChannelDetail connect buttons | |
| Tests pinning it | `channels/__tests__/oauth-same-tab-return.route.test.tsx`; e2e `meta-oauth-contract.spec.ts`, `integration-flows.spec.ts` | |

### 2.9 `/manage-shop/channels/:channelId` (ChannelDetail)

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | `channels/ChannelDetail.tsx` (routes.ts L222) | |
| API + react-query key | `GET/PATCH /api/channels/meta/:channelId/settings` (`meta-channels.ts` L337/L347), `PATCH /:channelId/purpose-label`, `GET /:channelId/consent-summary` (backend routes L157-178); react-query keys `channelQueryKeys`: `["channels"]` (L89-90) and `["channel-settings", channelId]` (L96), plus `["shop-ai-settings"]` (L103 via `getShopAISettings`); SSE invalidation in `useChannelSettingsSSE` | |
| Server auth | `meta-channel.routes.js`: blanket `authenticate` (L122) + `verifyShopAccess` (L127); PATCH settings adds `requireOwner` (L165) | |
| Runtime consumers | ChannelsOverview "Manage" link; per-page automation override UI (ADR-0013 §2) | |
| Tests pinning it | `channels/__tests__/ChannelsGuardrails.test.tsx`, `channels/__tests__/oauth-same-tab-return.route.test.tsx`; e2e `channels-guardrails.spec.ts`, `ai-reply-mode.spec.ts` | |

## 3. Setup-status service (state-truth lane input)

`EasyMod-backend/src/modules/setup/setup-status.service.js` — task CTA map (`TASK_KEYS` L16-21:
`connect_channel` L17, `shop_profile` L18, `first_product` L19, `ai_settings` L20); `GET /api/setup/status`
is `authenticate`-only (`setup.routes.js` L9, L11). **Stale server pointers (this mission's targets):**

- `connect_channel` → `href: '/manage-shop/chat-settings'` (L79) — legacy path that only works via the
  redirect at routes.ts L224; should point at the consolidated channel surface.
  **After (Task 3): UNCHANGED** — the redirect is preserved and working; rewriting this href is
  deferred (flagged, not silently touched).
- `ai_settings` → `href: '/manage-shop/business-info'` (L97) — stale; the automation surface is
  `/manage-shop/automation` (BusinessAutomationDefaults).
  **After (Task 3): REWRITTEN to `'/manage-shop/automation'`** (`setup-status.service.js` L99);
  pinned in `setup-status.service.test.js` (ai_settings `href` assertion).

`dashboard.setup.noteBody` (en/bn L1741): **After (Task 3)** — EN now says "…choose Draft or Auto
from **Chat Settings**…"; BN uses natural Bengali word order with the nav label "চ্যাট সেটিংস"
(transliterated "Business Settings" retired). Unit-visible via e2e `chat-settings-nav.spec.ts` A5 pin.

## 4. Legacy-flagged files (unrouted / dead pointers — do NOT revive as live UI)

| File | Status | Tests still pinning it |
|---|---|---|
| `src/app/components/BusinessInfoSettings.tsx` | unrouted (absent from routes.ts) | `BusinessInfoSettings.test.tsx` (in `src/app/components/`), `__tests__/BusinessInfoGuardrails.test.tsx` (in `src/app/components/__tests__/`) |
| `src/app/components/ChatSettings.tsx` | unrouted; `/manage-shop/chat-settings` now only a redirect (routes.ts L224 → `/manage-shop/channels`) | `ChatSettings.test.tsx`, `src/test/Channels.test.tsx` |
| `src/app/components/Reports.tsx` | `/reports` redirects to `/dashboard` (routes.ts L250-251); L334 still `navigate('/manage-shop/chat-settings')` — dead chat-settings link | route redirect itself |
| `src/app/components/LandingPageV6Sections.tsx` | L137 `route: "/manage-shop/chat-settings"` — dead chat-settings link (redirects to channels) | landing e2e (public lane) |
| `src/app/components/PaymentSettings.tsx` | retired pattern: `PaymentWorkspace` replaced it at the SAME URL (routes.ts L32-35 comment); legacy file kept for its own unit pins only, nothing mounts it | `__tests__/PaymentSettings.test.tsx`, `__tests__/PaymentGuardrails.test.tsx` |

## 5. Baseline screenshot inventory

Mock-only dev server (`playwright.config.ts`, port 4273, VITE_API_BASE_URL=/api), fixtures adapted
from `tests/e2e/shell-guardrails.spec.ts` (allowlist+abort discipline; auth stub via `/api/auth/*` mocks;
STOREFRONT addon **enabled** in `/api/addons` so the promoted rail entry is visible).
Language forced per-capture with `localStorage.easymod_lang` init script.

Naming: `<route-slug>-<locale>-<viewport>.png` under `artifacts/baseline/`.

Capture-viewport note (post-review correction, PNG IHDR-verified): the app shell scrolls INSIDE a `main`
container, so Playwright `fullPage:true` degenerates to a viewport shot — hub/channels/automation desktop
PNGs are exactly 1440x900 (honest first-viewport state a merchant sees). The business-info desktop pair
therefore uses a tall viewport (1440x1700) so the Profile form AND the `business-info-automation-link`
bot card are provably in one frame (re-captured 2026-12-21, bot-link card visible at page bottom in both
locales). `/storefront` scrolls at document level, so its pair genuinely renders full-page (1440x1929).

| Shot | Route | Viewport | Locale |
|---|---|---|---|
| manage-shop-hub-{en,bn}-desktop | /manage-shop | 1440x900 | en, bn |
| manage-shop-business-info-{en,bn}-desktop | /manage-shop/business-info (Profile tab; bot link card IN FRAME — verified by re-capture + IHDR height 1700) | 1440x1700 | en, bn |
| manage-shop-channels-{en,bn}-desktop | /manage-shop/channels | 1440x900 | en, bn |
| manage-shop-automation-{en,bn}-desktop | /manage-shop/automation | 1440x900 | en, bn |
| storefront-{en,bn}-desktop | /storefront | 1440x1929 | en, bn |
| manage-shop-channels-{en,bn}-mobile | /manage-shop/channels | 390x844 | en, bn |
| manage-shop-automation-{en,bn}-mobile | /manage-shop/automation | 390x844 | en, bn |
| manage-shop-account-menu-{en,bn}-mobile | /manage-shop, `#merchant-account-menu` dialog opened | 390x844 | en, bn |

16 captures total.

## 6. After column — task ownership (template)

- Task 2: nav consolidation — DONE this branch: `nav.chat` removed (rail + both locales), standalone `nav.groups.chatSettings`/`nav.chatSettings` added (§1a, §2.3/§2.4 After filled), account-menu row beside Shop settings, e2e `chat-settings-nav.spec.ts` + shell/unit pins. Receipt: `.superpowers/sdd/execute-easymoderator-business-and-chat-adaptive-kurzweil/task-2-report.md`. Hub-tile + Profile-tab absence assertions deliberately deferred to Task 3.
- Task 3: SettingsHub tile consolidation — **DONE this branch** (§2.1 After filled: 9→7 tiles, new SettingsHub unit test). The execution brief ALSO folded the former Task 4 + Task 6 items in here: Profile/legacy bot-link removal + `automationLink.*` locale strip + `noteBody` copy + backend `ai_settings` href (§2.2/§3 After filled). Receipt: `task-3-report.md`. Supersession note: `01-supersession-and-navigation.md` (retires FAQ-matrix P11 + A0 keep-deep-link).
- ~~Task 4: business-info bot-link + ProfileTab wiring~~ — closed by Task 3.
- Task 5: storefront card (setup/empty/published states) — fills §2.5 After row.
- Task 6: backend state-truth (setup-status stale href §3) — fills §3 After notes. (remaining: connect_channel href — deferred)
- Task 7: test-lane updates + guardrail re-pins — fills "Tests pinning it" rows.

(Each task appends its After rows and links its receipt here; do not rewrite the Before column.)
