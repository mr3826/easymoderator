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
| Rail title fallback | `DashboardLayout.tsx` L131 | any `/manage-shop*` path renders `nav.settings` as sticky title |

i18n keys (verified line numbers, `src/i18n/locales/`):

| Key | en.json | bn.json | Text |
|---|---|---|---|
| `nav.chat` | 3802 | 3802 | "Chat" / "চ্যাট" |
| `manageShop.hub.storefront.name/desc` | 3484-3487 | 3484-3487 | "Shopping page" / "কেনার পেজ" |
| `dashboard.setup.noteBody` | 1741 | 1741 | mentions **"Business Settings"** as where Draft/Auto are chosen — the setup card never links there (see stale href below) |

## 2. Route map (before column complete; after filled by Tasks 2-7)

Route table authority: `EasyMod-frontend/src/app/routes.ts`. Server authority:
`EasyMod-backend/src/modules/*` (frontend guards are UX only — server middleware is the real gate).

### 2.1 `/manage-shop` (hub)

| Aspect | Before (this baseline) | After (template — Tasks 2-7) |
|---|---|---|
| Mounted component | `SettingsHub.tsx` via `ManageShop.tsx` Outlet (routes.ts L216-219: index → SettingsHub) | |
| API + react-query key | none — static `<Link>` tiles only | |
| Server auth | n/a (no fetch) | |
| Runtime consumers | rail `nav.settings` title fallback (DashboardLayout L131); hub tiles are the settings IA | |
| Tests pinning it | no dedicated unit test found for SettingsHub; tile paths exercised indirectly via per-destination specs (see 2.2-2.5) | |

### 2.2 `/manage-shop/business-info`

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | `business-faq/BusinessFaqWorkspace.tsx` (routes.ts L220), 3 tabs Profile/FAQs/Policies; **Profile is the default tab**; `ProfileTab.tsx` holds the bot link L627-644 → `/manage-shop/automation` | |
| API + react-query key | `GET/PUT /api/shop/business-info` (`src/api/domains/shop.ts` L28-36) via `apiClient.getShopBusinessInfo/updateShopBusinessInfo`; direct await + local state — **no react-query key** (ProfileTab L182, L295) | |
| Server auth | `modules/shop/shop.routes.js` L71 GET: blanket `authenticate`; L74 PUT: `verifyShopAccess`, `requireOwner`, `shopBusinessInfoValidator` | |
| Runtime consumers | rail `nav.businessInfo` (DashboardLayout L86); hub tile1 (SettingsHub L10-15); setup-status task `connect_meta`/business-info `href` (`modules/setup/setup-status.service.js`) | |
| Tests pinning it | `business-faq/__tests__/ProfileTab.test.tsx` (+ FaqTab/PoliciesTab); e2e `tests/e2e/business-info-guardrails.spec.ts`; legacy unit pins: `BusinessInfoSettings.test.tsx`, `BusinessInfoGuardrails.test.tsx` (see §4) | |

### 2.3 `/manage-shop/channels`

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | `channels/ChannelsOverview.tsx` (routes.ts L221); `channels/ChannelDetail.tsx` at L222 | |
| API + react-query key | `GET /api/channels/meta` (`src/api/domains/meta-channels.ts` L166-169 `listMetaChannels`); react-query key `["channels"]` (ChannelsOverview L83-85); SSE `useChannelSettingsSSE` on `/api/conversation/events` invalidates `["channels"]`, `["channel-settings", id]`, `["conversations"]` | |
| Server auth | `modules/channel-providers/meta-channel.routes.js` L122 `authenticate`, L127 `verifyShopAccess` (router mounted at `/api/channels/meta`; `GET /` = list, header doc L10) | |
| Runtime consumers | rail `nav.chat` L87 points HERE (label "Chat"); hub tile2 (SettingsHub L16-21); `dashboard/ConnectionHealth.tsx`, `shell/AiStatusChip.tsx` also reference the path | |
| Tests pinning it | `channels/__tests__/ChannelsGuardrails.test.tsx`, `ChannelsOverview.test.tsx`, `oauth-same-tab-return.route.test.tsx`; e2e `channels-guardrails.spec.ts`, `channel-automation.spec.ts`, `meta-oauth-contract.spec.ts`, `ai-reply-mode.spec.ts` | |

### 2.4 `/manage-shop/automation`

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | `BusinessAutomationDefaults.tsx` (routes.ts L223) | |
| API + react-query key | `GET/PUT /api/shop/ai-settings` (`shop.ts` L82-90) + `GET /api/notifications/telegram` (`src/api/domains/notification.ts` L5-9); Promise.all direct await (component L84-85), save via `updateShopAISettings` (L117) — **no react-query key** | |
| Server auth | `shop.routes.js` L101 GET: `authenticate`; L104 PUT: `verifyShopAccess`, `requireOwner` (intent-thresholds variants L113/L116 same pattern) | |
| Runtime consumers | rail `nav.chat` `groupPaths` shadow-active (L87); hub tile3 (SettingsHub L22-27); ProfileTab bot link L627-644; **stale server pointer**: `setup-status.service.js` L97 `ai_settings` task `href: '/manage-shop/business-info'` (AI/automation settings live at `/manage-shop/automation`) | |
| Tests pinning it | `BusinessAutomationDefaults.test.tsx`; `automation/__tests__/AutomationGuardrails.test.tsx`; e2e `automation-guardrails.spec.ts`, `ai-reply-mode.spec.ts` | |

### 2.5 `/storefront` (and `/manage-shop/storefront`)

| Aspect | Before | After (template) |
|---|---|---|
| Mounted component | `storefront/StorefrontManager.tsx` — mounted TWICE: `/manage-shop/storefront` (routes.ts L229) and first-class `/storefront` (L247, M12 D8/SF-15; L229 kept for bookmarks + hub tile) | |
| API + react-query key | `src/api/domains/storefront.ts` L179+: `GET/POST/PATCH /api/storefront/manage`, `PUT /manage/settings`, `PUT /manage/products`, `POST /manage/publish`, `POST /manage/unpublish`, `POST /manage/handoff-refs`, `GET /manage/stats`, `GET /api/storefront/messaging-handoff` (public buyer/receipt paths separate); + `GET /api/product` (`product.ts` L32-33) + entitlement `GET /api/addons`; component local state — **no react-query key** | |
| Server auth | `modules/storefront/storefront.routes.js` L155-184: `/manage` subtree = `authenticate`, `verifyShopAccess`, `requireOwner` (all merchant writes owner-only; public `/store/:slug` surfaces gated server-side separately) | |
| Runtime consumers | rail `nav.storefront` (entitlement-gated, DashboardLayout L79-81); hub tile6 (SettingsHub L40-45); `inbox/StorefrontHandoffButton.tsx`; public `StorefrontBuyer` at `/store/:slug` (routes.ts L178) | |
| Tests pinning it | `storefront/StorefrontManager.test.tsx` (+ StorefrontBuyer/Receipt tests); e2e `storefront-m12-evidence.spec.ts`, `commerce-os-storefront.spec.ts` | |

## 3. Setup-status service (state-truth lane input)

`EasyMod-backend/src/modules/setup/setup-status.service.js` — task CTA map; `GET /api/setup/status`
is `authenticate`-only (`setup.routes.js` L9, L11). Known defect for this mission: `TASK_KEYS.AI_SETTINGS`
`href: '/manage-shop/business-info'` (L97) — stale; the automation surface is `/manage-shop/automation`.

## 4. Legacy-flagged files (unrouted / dead pointers — do NOT revive as live UI)

| File | Status | Tests still pinning it |
|---|---|---|
| `src/app/components/BusinessInfoSettings.tsx` | unrouted (absent from routes.ts) | `BusinessInfoSettings.test.tsx`, `BusinessInfoGuardrails.test.tsx` (both in `src/app/components/`) |
| `src/app/components/ChatSettings.tsx` | unrouted; `/manage-shop/chat-settings` now only a redirect (routes.ts L224 → `/manage-shop/channels`) | `ChatSettings.test.tsx`, `src/test/Channels.test.tsx` |
| `src/app/components/Reports.tsx` | `/reports` redirects to `/dashboard` (routes.ts L250-251); L334 still `navigate('/manage-shop/chat-settings')` — dead chat-settings link | route redirect itself |
| `src/app/components/LandingPageV6Sections.tsx` | L137 `route: "/manage-shop/chat-settings"` — dead chat-settings link (redirects to channels) | landing e2e (public lane) |
| `src/app/components/PaymentSettings.tsx` | retired pattern: `PaymentWorkspace` replaced it at the SAME URL (routes.ts L32-36 comment); legacy file kept for its own unit pins only, nothing mounts it | `__tests__/PaymentSettings.test.tsx`, `__tests__/PaymentGuardrails.test.tsx` |

## 5. Baseline screenshot inventory

Mock-only dev server (`playwright.config.ts`, port 4273, VITE_API_BASE_URL=/api), fixtures adapted
from `tests/e2e/shell-guardrails.spec.ts` (allowlist+abort discipline; auth stub via `/api/auth/*` mocks;
STOREFRONT addon **enabled** in `/api/addons` so the promoted rail entry is visible).
Language forced per-capture with `localStorage.easymod_lang` init script.

Naming: `<route-slug>-<locale>-<viewport>.png` under `artifacts/baseline/`.

| Shot | Route | Viewport | Locale |
|---|---|---|---|
| manage-shop-hub-{en,bn}-desktop | /manage-shop | 1440x900 | en, bn |
| manage-shop-business-info-{en,bn}-desktop | /manage-shop/business-info (Profile tab, bot link in frame) | 1440x900 | en, bn |
| manage-shop-channels-{en,bn}-desktop | /manage-shop/channels | 1440x900 | en, bn |
| manage-shop-automation-{en,bn}-desktop | /manage-shop/automation | 1440x900 | en, bn |
| storefront-{en,bn}-desktop | /storefront | 1440x900 | en, bn |
| manage-shop-channels-{en,bn}-mobile | /manage-shop/channels | 390x844 | en, bn |
| manage-shop-automation-{en,bn}-mobile | /manage-shop/automation | 390x844 | en, bn |
| manage-shop-account-menu-{en,bn}-mobile | /manage-shop, `#merchant-account-menu` dialog opened | 390x844 | en, bn |

16 captures total.

## 6. After column — task ownership (template)

- Task 2: nav consolidation (`nav.chat` label/target truth) — fills §2.3/§2.4 After rows.
- Task 3: SettingsHub tile consolidation — fills §2.1 After row.
- Task 4: business-info bot-link + ProfileTab wiring — fills §2.2 After row.
- Task 5: storefront card (setup/empty/published states) — fills §2.5 After row.
- Task 6: backend state-truth (setup-status stale href §3) — fills §3 After notes.
- Task 7: test-lane updates + guardrail re-pins — fills "Tests pinning it" rows.

(Each task appends its After rows and links its receipt here; do not rewrite the Before column.)
