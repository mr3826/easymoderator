# M05 — Feature Register Update

| Feature / Capability | Module | Authority / Flag | Pre-M05 State | Post-M05 State |
|---|---|---|---|---|
| Outbound manual send delivery truth (`SENT`/`FAILED` + `provider_message_id`) | Inbox / Conversation | ADR-0004 (always on) | Returned stale `SEND_PENDING` | Returns authoritative post-delivery state (reloaded projection + fallback). |
| SSE reconnect cursor replay & shop-switch reconnect | Inbox / Real-time | Always on | Header-only `Last-Event-ID`; stale cursor across shop switches | Supports header + `?last_event_id=` + reactive `authService.subscribe` reconnect. |
| AI draft supersession guard (`409 DRAFT_SUPERSEDED`) | Inbox / AI Drafts | Always on (DRAFT mode) | Allowed approving stale draft inside same unanswered turn | Row-locked check persists `DISMISSED` (`newer_customer_message`), emits SSE, rejects `409`. |
| AI draft regeneration (`POST /api/conversation/:id/drafts/regenerate`) | Inbox / AI Drafts | Always on | Missing | Live endpoint + UI `Regenerate` action after `Dismiss` (tab order preserved). |
| HITL pending-candidate hold & burst-timer cancel | Inbox / Automation | ADR-0013 (always on) | Missed `DRAFT_READY`/`GENERATING` and burst timer | Holds `[SEND_PENDING, DRAFT_READY, GENERATING]`, emits SSE, cancels burst timer. |
| Channel-effective ADR-0013 mode & needs-reply parity | Inbox / Needs Reply | ADR-0013 (always on) | Inconsistent across endpoints | Consistent `workflowEffectiveMode` across reads and `inbox-needs-reply.service.js`. |
| Action Queue active-thread dedup & failed manual sends | Inbox / Action Queue | Pilot flag (`action_queue`) | Closed-thread/HITL duplicates; hid manual failed sends | Scoped to active threads, max 1 draft/thread, includes failed `business` sends. |
| Multi-Page filter + Bengali-digit/BD-phone search | Inbox / Search | Always on | Limited phone/digit handling | `meta_channel_id`, `needs_reply`, `search` (`০-৯`→`0-9`, `01`/`+880`/`880`, bounded `LIMIT 200`). |
| Bangla positive cancel & Banglish opt-out/handoff rules | AI Intent (`stage2-rules.js`) | Always on | Negated cancel only; missing Banglish phrases | Added `ক্যান(?:স\|্স)েল`, Banglish opt-out & handoff phrases. |
| Variant-accurate product card + Storefront CTA | Inbox / Catalog | Always on | Product-level only | Optional `variant_id`, active/stock/backorder validation, variant price/image, `product_id` CTA. |
| Multi-Page Storefront return handoff (`?ctx=`) | Storefront / Inbox | Storefront entitlement | Always selected oldest Page | Resolves originating conversation's connected `MetaChannel` within `shop_id`. |
| Inline `AssistedOrderDrawer` | Inbox / Orders (M08 consumer) | Always on | Separate `/orders` navigation | Slide-over beside live chat consuming M08 `POST /api/order` + `Idempotency-Key`. |
| Voice transcription endpoint perimeter | AI / Voice | Fail-closed `claimGate` (OFF by default) | Missing `verifyShopAccess`, `claimGate`, tenant check; `gemini-1.5-flash` | Hardened perimeter (`409 FEATURE_DISABLED` / `404`), env-configurable `gemini-2.5-flash`. |
| EN/BN localization & mobile `390×844` composer | Inbox UI | Always on | Mixed-English `bn.json:2211`; mobile right-edge clip | 100% EN/BN AST parity, pure Bangla string, `min-w-0` responsive layout verified. |
