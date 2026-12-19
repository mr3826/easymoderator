# M05 — Merchant Journeys & Section 9 Acceptance Matrix

## Section 9 Acceptance Criteria

| Acceptance Criterion | Status | Evidence |
|---|---|---|
| Duplicate inbound events cannot generate duplicate replies | PASS (local) | `meta-webhook-events.handler.js` dedup + `m05-inbox-integration.integration.test.js` + `ai-reply-mode.spec.ts` |
| Failed or indeterminate outbound sends represented truthfully | PASS (local) | `conversation.controller.js:1266-1305` + `m05-inbox-excellence.test.js` + `m05-inbox-integration.integration.test.js` |
| Outbound retry cannot silently produce a second provider message | PASS (local) | `Idempotency-Key` middleware + ADR-0004 outbox contract + `MetaMessengerProvider.test.js` |
| Real-time reconnect restores correct conversation state | PASS (local) | `sse-manager.js:248-257` + `useInboxSSE.ts` + `useInboxSSE.test.ts` + `m05-inbox-integration.integration.test.js` |
| Cross-tenant and cross-Page data access rejected | PASS (local) | 8/8 security suites (181/181) incl. `conversation-sse.security.test.js`, `voice-processing.limits.test.js`, `route-perimeter.test.js` |
| Human takeover prevents inappropriate automated responses | PASS (local) | `holdPendingAiCandidates` holds `[SEND_PENDING, DRAFT_READY, GENERATING]` + burst timer cancel (`m05-inbox-workflows.test.js`) |
| Superseded drafts cannot be accidentally approved | PASS (local) | Real PG row-locked `approveAiDraft` (`409 DRAFT_SUPERSEDED` + `DISMISSED`) in `m05-inbox-integration.integration.test.js` |
| Message-window and opt-out restrictions enforced | PASS (local) | `meta-compliance.service.test.js`, `stage2-rules.js` Banglish opt-out, composer disable states (`UnifiedInboxGuardrails.test.tsx`) |
| Customer Intelligence uses existing M09 authority | PASS (local) | `OpportunityCard.tsx` + `CustomerContextPanel.tsx` + `customer-intelligence.spec.ts` (13/13) |
| Product sharing preserves correct variant & price | PASS (local) | `sendProductCard` `variant_id` check + `conversation.product-card.integration.test.js` + `M05InboxExcellence.test.tsx` |
| Storefront handoff preserves permitted context | PASS (local) | `?ctx=` multi-Page resolution in `storefront.service.js:756-788` + `storefront-commerce.integration.test.js` + `commerce-os-storefront.spec.ts` (5/5) |
| Interrupted checkout retains valid state | PASS (local) | `active_checkout_session` projection + defensive `.lines` guard + `inbox-order-continuity.spec.ts` (5/5) |
| Assisted order creation respects M08 commerce invariants | PASS (local) | `AssistedOrderDrawer.tsx` calls M08 `POST /api/order` with `Idempotency-Key`; zero M08-owned file edits |
| Action Queue does not duplicate work or invent counts | PASS (local) | `inbox-actions.service.js` + `inbox-actions.service.test.js` + `ActionQueuePanel.test.tsx` |
| Merchant notes remain protected | PASS (local) | Private `CustomerNote` isolated from AI prompt/worker paths; verified in `ai-read-action-tenant.security.test.js` |
| Media failures have understandable recovery states | PASS (local) | `conversation.attachment-durability.integration.test.js` + voice fail-closed `409`/`404` |
| Bangla and English layouts usable and accessible | PASS (local) | 100% EN/BN AST parity + 5 screenshots (`overflowPx: 0`, `axeCriticalOrSerious: []`, `0` violations on BN desktop/mobile) |
| Existing native mobile contracts remain compatible | PASS (local) | `EasyMod-mobile`: 3/3 suites (16/16 tests) passed; zero edits under `EasyMod-mobile/` |
| Required CI and security gates pass on exact candidate | PASS (deployed `a9cd0226`) | PR Merge Gate + Security Scan `success` on `2dfcb935`/`e805a658`; main qual run `50411280735` + Stage1 `50413426230` + Stage2 `50414201018` all `success`; see `07-deployment-receipt.md` |
| No interference with active M08 agent | PASS | Separate worktree/branch/ports/Docker stack; zero M08 file edits; zero DB migrations |

## Phase C — 8 Desired Merchant Journeys

| # | Merchant Journey | How M05 Delivers It |
|---|---|---|
| 1 | Identify conversations needing attention | Channel-effective `needs_reply` filter & badge, Page dropdown, Action Queue dedup, `m05` EN/BN triage pills. |
| 2 | Understand customer intent & purchase history | Authoritative M09 `OpportunityCard` (reasons, variant signals, contactability, expiry) + `CustomerContextPanel`. |
| 3 | Respond manually or via authorized AI assistance | Post-delivery truthful manual send, `DRAFT_READY` review (`Send this → Edit & send → Dismiss → Regenerate`), `409 DRAFT_SUPERSEDED`, HITL hold. |
| 4 | Share accurate products and variants | Variant picker in `InboxComposer` calling `sendProductCard` with validated `variant_id`, live stock/price, and Storefront CTA. |
| 5 | Identify & recover qualified sales opportunities | Live opportunity evidence right inside the thread + manual `Mark contacted` / `Dismiss` (ADR-0008). |
| 6 | Prepare orders without losing conversation context | Inline `AssistedOrderDrawer` beside the live transcript calling M08 `POST /api/order` with `Idempotency-Key` + `active_checkout_session` banner. |
| 7 | Move customers between Messenger & Storefront | `StorefrontHandoffButton` issuing `?ctx=` link + `getMessagingHandoff(?ctx=)` routing returning buyers back to the originating Page. |
| 8 | Understand whether messages & commercial actions succeeded | Truthful `SENT`/`FAILED`/`HELD`/`DISMISSED` badges, `provider_message_id` evidence rail, `Idempotency-Key` protection, and honest error/retry UI. |
