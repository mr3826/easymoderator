# Supersession + Navigation — chat out of the Business hub and Profile

Mission: **Consolidate Chat Settings + Storefront setup**, branch
`feat/chat-settings-storefront-setup-20261221` (worktree `_wt-chat-storefront-20261221`).
Written by Task 3 of the execution brief (`task-3-brief.md`, A5 / S02 / S07 / S11).
Receipt: `.superpowers/sdd/execute-easymoderator-business-and-chat-adaptive-kurzweil/task-3-report.md`.

## 1. Decisions this mission supersedes

| Prior decision | Where it came from | Supersession |
|---|---|---|
| **P11 — keep the Profile-tab bot deep-link** to `/manage-shop/automation` inside `business-info` | Business & FAQ redesign matrix (`PR #269` era guardrails work; recorded again as A0 "keep deep-link" in the storefront/payment ADR discussions) | **Superseded.** Chat setup affordances (rail entry, hub tiles, Profile deep-link) now live exclusively under the standalone **Chat Settings** rail group. The deep-link was the redesign's compromise for moving AI reply mode out of Business Info (ADR-0013 §1); with the nav group it is redundant duplication that kept a chat affordance buried in the business hub. |
| **A0 — "keep deep-link"** for automation from business surfaces | FAQ-redesign A0 contract | **Superseded** for Profile and the hub. URLs stay (see §3); only the entry points move. |
| Task-ownership split (Task 3 = hub tiles, Task 4 = bot link, Task 6 = backend href) | `00-baseline-and-map.md` §6 template | **Merged.** The execution brief assigned hub tile removal, Profile/legacy bot-link removal, locale copy and the backend `ai_settings` href rewrite to Task 3 in one coherent de-chat change. |

## 2. Before → after navigation table

| Surface | Before (baseline `e1e079a5`) | After (this task) |
|---|---|---|
| Rail groups | 3 groups: Workspace / **Business settings** (6 entries incl. `nav.chat`→Channels) / Account & ops | 4 groups (Task 2): Workspace / **Chat Settings** (1 item → `/manage-shop/channels`, lights for `/manage-shop/automation`) / Business settings (5 entries) / Account & ops |
| Settings hub (`/manage-shop` index) | **9 tiles**, incl. tile2 *Facebook Pages* (`/manage-shop/channels`) and tile3 *Automation defaults* (`/manage-shop/automation`) | **7 tiles** — channels + automation tiles deleted; storefront tile untouched (Task 7 owns it) |
| Profile tab (`/manage-shop/business-info`) | Bot deep-link card `business-info-automation-link` → `/manage-shop/automation` below the save row | **Removed** — Profile is business facts only; no chat setup action, no `/manage-shop/automation` link in the tab |
| Legacy `BusinessInfoSettings.tsx` (unrouted) | Same bot deep-link | Same block removed (file kept for unit pins) |
| Onboarding note (`dashboard.setup.noteBody`) | Directed Draft/Auto choice to **"Business Settings"** (stale — nothing there held it) | EN points to **Chat Settings**; BN rewritten in natural Bengali word order: "…চ্যাট সেটিংস থেকে Draft বা Auto বেছে নিন।" Rest of sentence preserved |
| Backend setup CTA (`ai_settings`) | `href: '/manage-shop/business-info'` (stale pointer) | `href: '/manage-shop/automation'` |
| Backend setup CTA (`connect_channel`) | `href: '/manage-shop/chat-settings'` | **Unchanged** — legacy path still resolves via the working redirect (routes.ts `/manage-shop/chat-settings` → `/manage-shop/channels`); flagged in the map, not silently rewritten |
| Account menu | Shop settings only | Chat Settings row immediately after Shop settings (Task 2) |
| Mobile bottom bar | 5 workspace destinations | **Unchanged** (never 7) |
| Locale keys | `manageShop.businessInfo.automationLink.{cta,desc,title}` present en+bn | **Removed from both locales** (line-aligned; zero consumers verified) |

## 3. Invariants (what did NOT move)

- **Zero route changes**: `/manage-shop/channels`, `/manage-shop/automation`,
  `/manage-shop/business-info`, `/manage-shop/storefront` and the redirects
  (`/channels`, `/manage-shop/chat-settings`) all behave exactly as before.
  Old bookmarks and the onboarding `connect_channel` href keep working.
- No API/query/behavior changes in channels components; `BusinessDefaultsSummaryCard`,
  `ChannelDetail`, `AiStatusChip`, `ConnectionHealth`, inbox empty-state links keep
  their existing chat paths — those are the *destination* surfaces, not hub clutter.
- "Meta Business Settings" OAuth-recovery copy (`manageShop` openSettings, en/bn ~450)
  untouched.
- Correction (final review, Minor-4): `manageShop.hub.channels.*` / `hub.automation.*`
  locale entries are **not** left in place — they were deleted together with their
  zero hub-tile consumers during Task 7; the `hub` blocks in en.json/bn.json now
  carry only the surviving tile entries.

## 4. Test-lane consequence (obsolete pins → absence pins)

- Unit: `__tests__/SettingsHub.test.tsx` (**new** — 7 tiles, zero chat hrefs, storefront kept),
  `__tests__/BusinessInfoGuardrails.test.tsx`, `business-faq/__tests__/ProfileTab.test.tsx`,
  `BusinessInfoSettings.test.tsx` — deep-link presence pins became absence pins.
- E2E: `tests/e2e/business-info-guardrails.spec.ts` (all three tabs: no link, no
  `/manage-shop/automation` href; radiogroup/range/AI-control pins preserved),
  `tests/e2e/channel-automation.spec.ts` (profile shows no bot link),
  `tests/e2e/chat-settings-nav.spec.ts` (Task-3 deferred pins carried: hub + Profile
  zero chat setup actions, onboarding note points at Chat Settings).
- Backend: `src/modules/setup/__tests__/setup-status.service.test.js` now pins
  `ai_settings.href === '/manage-shop/automation'`.

## 5. Legacy files flagged, not fixed

- `src/app/components/ChatSettings.tsx` — unrouted legacy component, still on disk.
- `src/app/components/Reports.tsx` L334 — dead `/manage-shop/chat-settings` navigate()
  (works only via redirect). Flagged.
- `src/app/components/LandingPageV6Sections.tsx` L137 — dead `/manage-shop/chat-settings`
  marketing route. Flagged.
- `src/app/components/BusinessInfoSettings.tsx` — unrouted, kept test-compilable;
  bot-link copy stripped, nothing else touched.
