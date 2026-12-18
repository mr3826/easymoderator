# M05 — Implementation Summary & Rendered UI Evidence

## Workstreams A–D Summary

### Workstream A — Messaging Integrity, SSE & Voice Perimeter
- `EasyMod-backend/src/modules/conversation/conversation.controller.js`: `createMessage` captures `deliverViaMetaIfApplicable` result, reloads `loadProjectedMessage`, and returns truthful post-delivery `delivery_state` (`SENT`+`provider_message_id` or `FAILED`+`delivery_error`+`provider_send_attempted: false` on policy block).
- `EasyMod-backend/src/utils/sse-manager.js`: `attachToRequest` accepts positive safe integer from `req.headers['last-event-id'] ?? req.query?.last_event_id`.
- `EasyMod-backend/src/modules/integration/meta-webhook-events.handler.js`: preserves `media_kind`, `audio_url`, `mime_type` and maintains monotonic `last_inbound_at`.
- `EasyMod-backend/src/modules/ai/voice-processing.{routes,controller,service}.js`: `verifyShopAccess`, fail-closed `claimGate` (`409 FEATURE_DISABLED`), tenant-scoped `Message` ownership (`404`), model env override defaulting to `gemini-2.5-flash`.
- `EasyMod-frontend/src/app/lib/useInboxSSE.ts`: reactive `authService.subscribe` shop-switch reconnect + per-shop `lastEventId` via `?last_event_id=<id>`.

### Workstream B — Draft Lifecycle, HITL Ownership, Action Queue & Bangla Rules
- `EasyMod-backend/src/modules/conversation/conversation.service.js`:
  - `approveAiDraft`: row-locked `hasNewerCustomerMessage || !isCurrentTurnSuggestion` → persists `DISMISSED` (`held_reason: 'newer_customer_message'`), emits `message_delivery_updated`, throws `409 DRAFT_SUPERSEDED`.
  - `holdPendingAiCandidates`: holds `[SEND_PENDING, DRAFT_READY, GENERATING]`, emits SSE per updated row, returns actual `totalUpdated`.
  - `regenerateAiDraft`: wired as `POST /api/conversation/:conversationId/drafts/regenerate`.
  - `deriveWorkflowProjection`: applies channel-effective ADR-0013 mode across `getConversations`, `getConversationById`, and `updateConversation`; cancels burst timer on `hitl: true`; projects `last_inbound_at`, `customer_opted_out`, and `active_checkout_session`.
- `EasyMod-backend/src/modules/inbox/inbox-needs-reply.service.js`: resolves `getEffectiveAiReplyMode(shopId)` + per-Page ADR-0013 overrides + emergency stop + `billingAiActive`.
- `EasyMod-backend/src/modules/inbox/inbox-actions.service.js`: scopes Bucket 4 to `activeConvIds`, suppresses HITL duplicates on `HELD`, max 1 draft/thread, includes failed manual `business` sends in Bucket 2 without duplicating outbox rows.
- `EasyMod-backend/src/modules/ai/intent/stage2-rules.js`: Bangla positive loanword cancel (`ক্যান(?:স|্স)েল`), Banglish multi-word opt-out (`message bondho`, `msg bondho`, `ar message diben na`, `ar msg diben na`) and human handoff (`agent er sathe`, `agent chai`, `agent lagbe`, `admin er sathe`).

### Workstream C — Search, Customer/Opportunity, Product Variants, Storefront & Assisted Order
- `EasyMod-backend/src/modules/conversation/conversation.{service,validator}.js`: `meta_channel_id`, `needs_reply`, `search` query params; `normalizeSearchDigits` (`০-৯`→`0-9`), `buildSearchPhonePatterns` (`01`/`+880`/`880`), `Op.iLike` over `Conversation.title`, `Customer.name`, `Customer.phone`, and bounded (`LIMIT 200`) transcript-only `Message.content`.
- `EasyMod-backend/src/modules/conversation/conversation.controller.js`: `sendProductCard` supports optional `variant_id` (ownership/active/stock/backorder validation, variant price/label/image) + `product_id` for Storefront CTA.
- `EasyMod-backend/src/modules/storefront/storefront.{controller,service}.js` + `storefront.ts` + `StorefrontBuyer.tsx`: `?ctx=` on `GET /api/storefront/public/:slug/messaging-handoff` routes returning buyers to the originating Page in multi-Page shops.
- `EasyMod-frontend/src/app/components/inbox/AssistedOrderDrawer.tsx` + `api/domains/inbox.ts`: inline drawer consuming M08 `POST /api/order` with `Idempotency-Key` and Bengali-digit phone normalization.

### Workstream D — UI/UX Polish & EN/BN Localization
- Added 60+ EN/BN keys exclusively in the `"inbox"` namespace (`en.json`, `bn.json`) and cleaned `bn.json:2211` to `"মার্চেন্টের উত্তর দরকার"`.
- Preserved pinned draft keyboard tab order (`Send this → Edit & send → Dismiss → Regenerate`) in `InboxThreadDetail.tsx`.
- Defensive guards on `activeCheckoutSession.lines`, `opportunity.reasons`, and `opportunity.product_refs`.
- Mobile `390×844` layout fixes: `min-w-0` on `InboxThreadDetail.tsx:899` and `InboxComposer.tsx:796`, `max-w-full break-words` on `OpportunityCard.tsx:145`, and `grid-cols-1` inside `AssistedOrderDrawer.tsx:412` so `"Cash on Delivery (COD)"` never truncates.

## Rendered UI Captures & Accessibility Metrics

All 5 captures live under `docs/inbox-excellence-m05-v1/captures/` (metrics from `captures/axe-and-overflow-report.json`, Vite isolated port `5187`, `axe-core` excluding `color-contrast` on mocked theme tokens):

| Capture | Viewport | Overflow | Header | Workbench Top | Axe Critical/Serious | Total Axe | Notes |
|---|---|---|---|---|---|---|---|
| `01-desktop-en-inbox-workbench.png` | `1440×900` | `0px` | `56px` | `56px` | `0` | `1` (minor) | Multi-Page filter, search snippet, paused checkout banner, M09 opportunity card, composer. |
| `02-desktop-en-quick-order-drawer.png` | `1440×900` | `0px` | `56px` | `56px` | `0` | `0` | Inline `AssistedOrderDrawer` beside transcript; `Cotton Eid Panjabi` + untruncated `Cash on Delivery (COD)`. |
| `03-desktop-bn-inbox-workbench.png` | `1440×900` | `0px` | `56px` | `56px` | `0` | `0` | Full Bangla chrome, `মার্চেন্টের উত্তর দরকার`, localized reason chips (`অর্ডার করতে চেয়েছেন`, `সাইজ, রং বা ধরন জিজ্ঞেস করেছেন`). |
| `04-mobile-en-inbox-list.png` | `390×844` | `0px` | `56px` | `56px` | `0` | `1` (minor) | Clean thread cards, Page badge, needs-reply count, bottom nav `>= 44px` targets. |
| `05-mobile-bn-thread-detail.png` | `390×844` | `0px` | `56px` | `56px` | `0` | `0` | Post-fix verified: Opportunity pills wrap inside `390px`; quick-reply, attach, Bangla input, and Send button all visible and unclipped. |

*(Screenshot note: the amber `"Connection lost"` banner appears only because the static capture mocks an immediate one-shot `/api/conversation/events` stream that closes immediately after `event: connected`.)*
