# M05 — Independent Engineering, Security & UI Review

## 1. Security & Tenant-Isolation Review

| Trust Boundary | Assessment | Evidence |
|---|---|---|
| Tenant & Page isolation (`GET /api/conversation`, `search`, `needs-reply-count`, `POST /drafts/regenerate`) | `authenticate` + `verifyShopAccess` router-level chain; `shopId` derived exclusively from verified JWT; `meta_channel_id` and `conversationId` scoped by `shop_id`. | `route-perimeter.test.js`, `conversation.routes.test.js`, `m05-inbox-integration.integration.test.js` |
| Voice endpoint perimeter (`/api/voice/*`) | Remediated in M05: added `verifyShopAccess`, fail-closed `claimGate` (`409 FEATURE_DISABLED`), and tenant-scoped `Message` ownership check (`404` on cross-tenant `messageId`). | `voice-processing.limits.test.js`, `route-perimeter.test.js` |
| Private `CustomerNote` isolation | Private merchant notes remain strictly in merchant-facing `CustomerContextPanel` APIs and outside unauthorized AI prompt / worker paths. | `ai-read-action-tenant.security.test.js`, `pilot-intelligence-boundary.security.test.js` |
| SSE cross-tenant replay | `sse-manager.js` scopes Redis event replay by `shopId`; invalid/negative/non-integer `?last_event_id=` values safely coerce to `0`. | `conversation-sse.security.test.js` |
| Meta messaging policy (24h window & opt-out) | Enforced at send boundary and composer UI; zero new Meta permissions, retired message tags, or comment-to-DM automation introduced. | `meta-compliance.service.test.js`, `MetaMessengerProvider.test.js` |
| Storefront `?ctx=` return handoff | `findUsableHandoffRef` and `Conversation.findOne` both filter by `shop_id: storefront.shop_id`; expired/invalid/cross-shop `?ctx=` safely falls back to the shop's primary connected Page without leaking metadata. | `storefront.service.test.js`, `storefront-commerce.integration.test.js` |
| Product & variant authority | `sendProductCard` validates `variant_id` belongs to `product.id` (`is_active: true`), checks shop ownership & authoritative `stockStatusGuard` / `allow_backorder`; `AssistedOrderDrawer` delegates order pricing/stock/inventory mutations solely to M08 `POST /api/order` with `Idempotency-Key`. | `conversation.product-card.integration.test.js`, `ai-mutation-boundary.security.test.js` |

## 2. Engineering & Concurrency Review

- **Zero DB migrations:** Eliminates schema drift risk, migration sequence conflicts with M08, and keeps the qualified reader rollback floor (`ad79cd9c` lineage) 100% compatible.
- **Real PG row-lock verification:** Caught the subtle same-turn `hasNewerCustomerMessage` bug in `approveAiDraft` that unit mocks would not have surfaced — fixed inside the `FOR UPDATE` row-locked transaction and verified on real PostgreSQL + Redis.
- **SSE resilience:** Handles both `Last-Event-ID` header and `last_event_id` query param for native `EventSource` compatibility across network reconnects and shop switches.
- **Bounded search:** Transcript search enforces `LIMIT 200` and excludes unsent/dismissed AI drafts so internal suggestions never masquerade as customer transcript matches.
- **Backward compatibility:** All new API parameters (`meta_channel_id`, `needs_reply`, `search`, `variant_id`, `?ctx=`, `?last_event_id=`) are optional and additive. `EasyMod-mobile` contract suites remain 3/3 (16/16) green with zero mobile edits.

## 3. UI/UX Guardrails v2.0 & Header-Removal Addendum Review

- **Header height & fold:** `56px` compact header (`< 80px`); Inbox workbench starts at `56px` (`< 220px` fold); zero signal band.
- **Visual tokens & motion:** Midnight/Violet/Sunlight tokens preserved; `>= 44px` touch targets on mobile actions and composer controls.
- **Draft review keyboard ergonomics:** Pinned tab order `Send this → Edit & send → Dismiss → Regenerate` preserved (`inbox-guardrails.spec.ts` 12/12).
- **Pixel-level defect closure:** Visual inspection caught missing `min-w-0` clipping on `390×844` mobile, truncated `"Cash on Delivery (COD)"` in `AssistedOrderDrawer`, and mixed-English `bn.json:2211`; all resolved and re-verified via fresh screenshots.
- **Minor residual noted:** On `01-desktop-en-inbox-workbench.png` and `04-mobile-en-inbox-list.png`, `axe-core` reported 1 non-blocking minor violation (`0` critical/serious across all 5 views; `0` total on BN desktop, BN mobile, and Quick Order drawer).

## 4. Remaining Limitations & Explicit M05-vs-M06 Boundary

- **No M06 AI prompt/RAG redesign:** Prompt engineering, retrieval ranking, and reply-confidence model calibration stay in the dedicated M06 mission.
- **No autonomous outbound follow-up or new Meta permissions:** Preserves ADR-0008 and existing Meta app-review scope.
- **Voice transcription feature flag:** Hardened and upgraded to `gemini-2.5-flash` (env-overridable via `GEMINI_VOICE_MODEL`), but remains disabled by default behind fail-closed `claimGate` (`409 FEATURE_DISABLED`) until separately authorized.
- **Rendered screenshot opportunity card button:** Inside `InboxThreadDetail`, `OpportunityCard` still renders its secondary `Open conversation` CTA alongside `Mark contacted`/`Dismiss` because `OpportunityCard` is shared with `/customers`; harmless functionally, noted as a small future UX refinement candidate.
- **Production Meta Graph sends:** Bounded synthetic runtime verification on production validates real API/DB/lifecycle flows without dispatching unauthorized outbound Meta Graph messages to real customers (live provider-backed evidence remains scoped to approved Meta test assets).
