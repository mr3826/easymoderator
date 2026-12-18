# M05 — INB-01–20 Findings & Disposition Register

Disposition legend:
- **FIX** — confirmed defect/gap resolved in this mission.
- **VERIFIED** — existing implementation verified compliant; regression coverage pinned.
- **ENHANCE** — justified merchant-value improvement implemented cleanly on existing contracts.
- **BOUNDARY** — intentionally scoped out (M06 AI architecture, new Meta permissions, or founder policy).

Severity legend: **S1** = correctness/truth/security boundary defect · **S2** = workflow/UX/edge-path defect · **S3** = polish/localization/defensive hardening.

## Summary Table

| ID | Area | Severity | Disposition | Primary Source | Evidence |
|---|---|---|---|---|---|
| **INB-01** | Inbound message integrity | S2 | FIX + VERIFIED | `meta-webhook-events.handler.js:1363-1378` | Monotonic `last_inbound_at` + attachment metadata preserved; webhook auth/dedup verified. |
| **INB-02** | Outbound delivery truth | S1 | FIX | `conversation.controller.js:1266-1305` | `createMessage` returns post-delivery authoritative state (`SENT`/`FAILED`), never stale `SEND_PENDING`. |
| **INB-03** | Real-time synchronization | S2 | FIX | `sse-manager.js:248-257`, `useInboxSSE.ts` | SSE `?last_event_id=` cursor replay + reactive `authService.subscribe` shop-switch reconnect. |
| **INB-04** | AI draft & approval workflow | S1 | FIX + ENHANCE | `conversation.service.js`, `conversation.routes.js:92-97` | Row-locked `hasNewerCustomerMessage` check (`409 DRAFT_SUPERSEDED` + `DISMISSED`), plus `POST /drafts/regenerate`. |
| **INB-05** | Human takeover & automation ownership | S1 | FIX | `conversation.service.js`, `inbox-needs-reply.service.js` | `holdPendingAiCandidates` holds `SEND_PENDING`/`DRAFT_READY`/`GENERATING`, cancels burst timer on HITL, projects channel-effective ADR-0013 mode. |
| **INB-06** | Meta messaging policy | S2 | VERIFIED + BOUNDARY | `conversation.controller.js`, `meta-webhook-events.handler.js` | 24h window & opt-out enforced at send boundary; no new Meta permissions, retired tags, or comment-to-DM added. |
| **INB-07** | Conversation organization & search | S2 | FIX + ENHANCE | `conversation.service.js`, `conversation.validator.js:13` | Added `meta_channel_id`/`needs_reply`/`search` filters, Bengali-digit `০-৯` normalization, BD phone variants (`01`/`+880`/`880`), bounded transcript-only search. |
| **INB-08** | Sales opportunity integration | S2 | FIX + ENHANCE | `OpportunityCard.tsx:100-113,145`, `InboxThreadDetail.tsx:1101-1109` | Renders authoritative M09 opportunity (reasons, variant signals, contactability, expiry); defensive `(opportunity.reasons ?? [])` / `(product_refs ?? [])` + wrap on mobile. |
| **INB-09** | Customer context | S2 | VERIFIED + ENHANCE | `CustomerContextPanel.tsx`, `conversation.service.js` | Displays M09 Customer 360 context & order history while keeping private `CustomerNote` outside AI prompts and preserving association safeguards. |
| **INB-10** | Product & variant sharing | S2 | ENHANCE | `conversation.controller.js:1895-1975`, `InboxComposer.tsx:176-241` | `sendProductCard` accepts `variant_id`, validates ownership/active/stock/backorder, uses variant price/label/image, attaches `product_id` for Storefront `"View details"` CTA. |
| **INB-11** | Storefront continuity | S2 | FIX + ENHANCE | `storefront.controller.js:64-67`, `storefront.service.js:756-788`, `StorefrontBuyer.tsx` | `getMessagingHandoff` accepts `?ctx=` to route returning buyers back to the exact connected `MetaChannel` in multi-Page shops. |
| **INB-12** | Assisted order creation | S2 | ENHANCE | `AssistedOrderDrawer.tsx`, `api/domains/inbox.ts` | Inline drawer consumes M08 `POST /api/order` with `Idempotency-Key`, Bengali-digit phone normalization, variant stock/pricing, zero M08-owned file edits. |
| **INB-13** | Context-preserving checkout | S2 | FIX + VERIFIED | `InboxThreadDetail.tsx:1060-1097`, `stage2-rules.js:77-80` | Projects `active_checkout_session`, guards missing `.lines`, and adds Bangla loanword cancel intent (`ক্যানসেল`). |
| **INB-14** | Merchant Action Queue | S2 | FIX | `inbox-actions.service.js:44-110` | Scopes Bucket 4 to active conversations, deduplicates HITL-held & superseded drafts (max 1 draft/thread), surfaces failed manual `business` sends without duplicating outbox rows. |
| **INB-15** | Media, images & voice | S1 | FIX + BOUNDARY | `voice-processing.{routes,controller,service}.js`, `meta-webhook-events.handler.js` | Added `verifyShopAccess`, fail-closed `claimGate` (`409 FEATURE_DISABLED`), tenant-scoped `Message` ownership (`404`), upgraded retired `gemini-1.5-flash` → `process.env.GEMINI_VOICE_MODEL \|\| 'gemini-2.5-flash'`, preserved audio metadata. No voice-agent expansion. |
| **INB-16** | Bangla, Banglish & English | S2 | FIX | `stage2-rules.js:79-127`, `bn.json:2211`, `en.json`/`bn.json` | Fixed missing Bangla positive cancel (`ক্যান(?:স\|্স)েল`), Banglish opt-out (`message bondho`, `ar message diben na`) & handoff (`agent er sathe`, `agent chai`), 60+ EN/BN keys, mixed-English `bn.json:2211`. |
| **INB-17** | Inbox UI/UX excellence | S2 | FIX + ENHANCE | `InboxThreadDetail.tsx:899`, `InboxComposer.tsx:796`, `AssistedOrderDrawer.tsx:412` | Fixed mobile `390×844` right-edge clipping (missing `min-w-0` on thread column + composer `<input>`), pinned draft tab order (`Send this → Edit & send → Dismiss → Regenerate`), `grid-cols-1` payment selector in drawer. |
| **INB-18** | Performance, security & isolation | S1 | VERIFIED + FIX | `conversation.service.js`, `voice-processing.routes.js`, security suite | Bounded `LIMIT 200` transcript search, tenant/Page isolation, 8/8 security suites (181/181 tests), zero unapproved prod load tests. |
| **INB-19** | Integrated runtime verification | S2 | VERIFIED (local) / Step 8b (prod) | `m05-inbox-integration.integration.test.js`, `captures/*.png` | Real PG+Redis 5/5 (33/33), Playwright CI specs 6/6, Mobile 3/3 (16/16), 5 EN/BN screenshots; prod synthetic verification recorded in `07-deployment-receipt.md`. |
| **INB-20** | Autonomous deployment | S2 | IN PROGRESS | `release-window-plan.js`, `release.yml`, ADR-0017 | Tracked through `07-deployment-receipt.md` (two-stage reader-floor → paired promotion, exclusive lease, gate disarm read-back). |

## Confirmed Defects Fixed — Detailed Entries

### INB-02-F1 — `createMessage` returned stale `SEND_PENDING` after synchronous Meta send (S1, FIX)
- **Location:** `EasyMod-backend/src/modules/conversation/conversation.controller.js:1266-1305`
- **Observed:** `deliverViaMetaIfApplicable` ran synchronously, but the handler ignored its return value and returned the pre-send `message` object showing `SEND_PENDING` even when Meta confirmed (`SENT` + `provider_message_id`) or rejected (`FAILED`).
- **Merchant impact:** Merchants saw ambiguous pending state immediately after sending and risked duplicate retries.
- **Fix:** Capture `delivery`, reload authoritative `loadProjectedMessage`, and fall back to truthful `SENT`/`FAILED` projection (`provider_send_attempted: false` on policy blocks).
- **Dependency:** Preserves ADR-0004 outbox/echo contract.
- **Evidence:** `m05-inbox-excellence.test.js`, `m05-inbox-integration.integration.test.js`.

### INB-03-F1 — SSE reconnect dropped cursor on query-param EventSource & shop switch (S2, FIX)
- **Location:** `EasyMod-backend/src/utils/sse-manager.js:248-257`, `EasyMod-frontend/src/app/lib/useInboxSSE.ts`
- **Observed:** `attachToRequest` only read `req.headers['last-event-id']` (native browser `EventSource` cannot send custom headers on initial reconnect after shop switch), and `useInboxSSE.ts` lacked reactive `authService.subscribe` reconnection with per-shop cursor state.
- **Merchant impact:** Missed messages/delivery updates after network blips or multi-shop switches.
- **Fix:** Parse safe positive integer from `req.headers['last-event-id'] ?? req.query?.last_event_id`; track per-shop `lastEventId` in `useInboxSSE.ts` and reconnect on shop change.
- **Evidence:** `useInboxSSE.test.ts`, `m05-inbox-integration.integration.test.js`, `conversation-sse.security.test.js`.

### INB-04-F1 — `approveAiDraft` allowed approving superseded draft within the same unanswered turn (S1, FIX)
- **Location:** `EasyMod-backend/src/modules/conversation/conversation.service.js` (`approveAiDraft`)
- **Observed (caught via real PostgreSQL integration test):** `isCurrentTurnSuggestion` only compared `candidateAt >= current.firstCustomerAt`. When a customer sent a *second* unanswered message (`t1 < draft_t2 < customer_t3`), `approveAiDraft` permitted sending the obsolete draft (`draft_t2`).
- **Merchant impact:** Sending stale price/variant answers after a customer changed their mind (e.g., Size M → Size L).
- **Fix:** Inside the row-locked transaction, check `hasNewerCustomerMessage || !isCurrentTurnSuggestion`; persist `DISMISSED` (`held_reason: 'newer_customer_message'`), emit `message_delivery_updated` SSE, and throw `409 DRAFT_SUPERSEDED`. Added `POST /api/conversation/:conversationId/drafts/regenerate`.
- **Evidence:** `m05-inbox-integration.integration.test.js` (real PG+Redis), `conversation.draft-approve-surface.test.js`, `inbox-guardrails.spec.ts` (12/12).

### INB-05-F1 — Human takeover missed `DRAFT_READY`/`GENERATING` candidates and burst timer (S1, FIX)
- **Location:** `EasyMod-backend/src/modules/conversation/conversation.service.js` (`holdPendingAiCandidates`, `updateConversation`, `deriveWorkflowProjection`), `EasyMod-backend/src/modules/inbox/inbox-needs-reply.service.js`
- **Observed:** `holdPendingAiCandidates` SQL `WHERE` didn't hold `DRAFT_READY`/`GENERATING`, didn't emit SSE per updated row, and didn't cancel active burst timers on `hitl: true`. Channel-effective ADR-0013 mode wasn't consistently projected across conversation reads and needs-reply counts.
- **Merchant impact:** Risk of automated reply/draft leaking after human takeover and mismatched Page automation badges.
- **Fix:** Hold `[SEND_PENDING, DRAFT_READY, GENERATING]`, emit `message_delivery_updated`, return actual `totalUpdated`, cancel burst timer on `hitl: true`, and wire `workflowEffectiveMode` across reads and `inbox-needs-reply.service.js`.
- **Evidence:** `m05-inbox-workflows.test.js`, `inbox-needs-reply.service.test.js`, `ai-reply-mode.spec.ts` (11/11).

### INB-11-F1 — Multi-Page Storefront return handoff always picked oldest Page (S2, FIX)
- **Location:** `EasyMod-backend/src/modules/storefront/storefront.controller.js:64-67`, `storefront.service.js:756-788`, `EasyMod-frontend/src/api/domains/storefront.ts`, `StorefrontBuyer.tsx`
- **Observed:** `getMessagingHandoff` ignored `?ctx=`, always falling back to the oldest connected `MetaChannel` (`order: [['created_at', 'ASC']]`).
- **Merchant impact:** Returning buyers from a secondary Page were routed back to the wrong Messenger Page.
- **Fix:** Resolve `ref.conversation_id → originConversation.meta_channel_id` within `shop_id` when `?ctx=` is valid and connected; fall back safely to primary connected Page otherwise.
- **Evidence:** `storefront.service.test.js`, `storefront-commerce.integration.test.js`, `commerce-os-storefront.spec.ts` (5/5).

### INB-14-F1 — Action Queue surfaced closed-thread drafts, HITL duplicates, and hid failed manual sends (S2, FIX)
- **Location:** `EasyMod-backend/src/modules/inbox/inbox-actions.service.js:44-110`
- **Observed:** Bucket 4 did not exclude `closed`/`archived` threads or superseded/HITL-duplicated `HELD` items and could emit multiple drafts per thread. Bucket 2 queried `sender: 'ai'` only, missing failed manual `business` sends.
- **Merchant impact:** Noisy duplicate queue entries and silent failed manual replies.
- **Fix:** Scope Bucket 4 to `activeConvIds`, skip `hitlConvIds` on `HELD`, cap to max 1 draft/thread, include `sender: ['ai', 'business']` in Bucket 2 without duplicating outbox rows.
- **Evidence:** `inbox-actions.service.test.js`, `ActionQueuePanel.test.tsx`.

### INB-15-F1 — Voice processing lacked shop-membership guard, fail-closed claim gate, tenant check, and used retired model (S1, FIX)
- **Location:** `EasyMod-backend/src/modules/ai/voice-processing.{routes,controller,service}.js`
- **Observed:** Router mounted `authenticate` without `verifyShopAccess`, did not enforce fail-closed `claimGate`, lacked tenant-scoped `Message` ownership check on `messageId`, and hardcoded retired `gemini-1.5-flash`.
- **Merchant impact:** Cross-tenant probing risk and broken runtime model when voice is enabled.
- **Fix:** Added `verifyShopAccess`, fail-closed `claimGate` returning `409 FEATURE_DISABLED`, tenant-scoped `Message.findOne` (`404` on mismatch), and `process.env.GEMINI_VOICE_MODEL || 'gemini-2.5-flash'`.
- **Evidence:** `voice-processing.limits.test.js`, `route-perimeter.test.js`.

### INB-16-F1 — Missing Bangla loanword cancel & Banglish opt-out/handoff rules + mixed-English UI string (S2, FIX)
- **Location:** `EasyMod-backend/src/modules/ai/intent/stage2-rules.js:77-127`, `EasyMod-frontend/src/i18n/locales/bn.json:2211`
- **Observed:** `stage2-rules.js` handled negated Bangla loanword cancel (`ক্যানসেল করবেন না`) without matching positive `ক্যানসেল`, and missed Banglish phrases (`message bondho`, `agent er sathe`, etc.). `bn.json:2211` rendered mixed `"Merchant reply দরকার"`.
- **Fix:** Added conservative Bangla loanword cancel regex, Banglish multi-word opt-out/handoff phrases, and changed `bn.json:2211` to `"মার্চেন্টের উত্তর দরকার"`.
- **Evidence:** `intent-stage2-rules.test.js` (158 tests), `translation-coverage.test.ts` (100% AST parity), `03-desktop-bn-inbox-workbench.png`.

### INB-17-F1 — Mobile `390×844` thread detail & composer clipping + drawer payment truncation (S2, FIX)
- **Location:** `InboxThreadDetail.tsx:899`, `InboxComposer.tsx:796`, `OpportunityCard.tsx:100-113,145`, `AssistedOrderDrawer.tsx:412`
- **Observed (caught via pixel inspection of initial screenshots):** Missing `min-w-0` on `InboxThreadDetail`'s root flex-1 container and `InboxComposer`'s `<input>` clipped the Opportunity strength/window pills and Send button off the right edge at `390×844`. Inside `AssistedOrderDrawer`'s `xl:w-96` rail, `grid-cols-2` truncated `"Cash on Delivery (COD)"`. Partial `Opportunity` payloads missing `.reasons` crashed `OpportunityCard.tsx:101`.
- **Fix:** Added `min-w-0` to both flex items, defensive `(opportunity.reasons ?? [])`/`(product_refs ?? [])` + `max-w-full break-words` on contactability pill, and `grid-cols-1` for delivery fee / payment method inside the drawer.
- **Evidence:** Re-captured `02-desktop-en-quick-order-drawer.png` and `05-mobile-bn-thread-detail.png` (`overflowPx: 0`, `axeCriticalOrSerious: []`, full Send button & untruncated COD label visible).

## Explicit Boundaries (Not Expanded in M05)
- **INB-06 (Meta policy):** No new Meta permissions, no retired message tags, no comment-to-DM automation.
- **INB-15 (Voice/Media):** No standalone voice-agent or media-generation workflow.
- **M06 AI architecture:** Prompt/RAG architecture redesign remains in the separate M06 mission; M05 only hardens conversational workflows and rules.
