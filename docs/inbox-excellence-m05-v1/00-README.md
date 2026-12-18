# M05 — Inbox & Conversational Commerce Excellence · Mission Record

**Mission ID:** `M05_INBOX_CONVERSATIONAL_COMMERCE_EXCELLENCE`
**Branch:** `feat/inbox-excellence-m05-20261218`
**Worktree:** `D:\easymod\_wt-inbox-excellence-m05-20261218`
**Baseline:** `16f223b1ab9fea298b90134fa9db8b873a47e3cb` (reconciled against latest `origin/main` before merge — see `07-deployment-receipt.md`)
**Terminal target:** `M05_INBOX_DEPLOYED_RUNTIME_VERIFIED_FOUNDER_REVIEW_READY` (not founder-accepted; no `PILOT_GO`)

## Documents

- [`01-findings-register.md`](./01-findings-register.md) — complete `INB-01`–`INB-20` audit, root causes, dispositions, and evidence links.
- [`02-acceptance-matrix.md`](./02-acceptance-matrix.md) — Section 9 acceptance criteria & 8 Phase C merchant journeys mapped to automated and runtime proofs.
- [`03-implementation-and-ui-evidence.md`](./03-implementation-and-ui-evidence.md) — Workstreams A–D summary, additive contracts, EN/BN desktop (`1440×900`) & mobile (`390×844`) captures, and `axe-core`/overflow metrics.
- [`04-independent-review.md`](./04-independent-review.md) — independent engineering, security/isolation, Meta-policy, and UI/UX Guardrails v2.0 review + M05-vs-M06 boundary.
- [`05-verification-and-ci.md`](./05-verification-and-ci.md) — exact test commands, counts, discovery check, and PR/main CI evidence.
- [`06-feature-register-update.md`](./06-feature-register-update.md) — M05 feature activation and capability truth-register update.
- [`07-deployment-receipt.md`](./07-deployment-receipt.md) — release-window contract and post-deploy runtime verification receipt (finalized in the post-deploy receipt PR).

## Phase A — End-to-End Message & Conversational Commerce Lifecycle

```
Customer message
  → Meta Webhook (signature check, shop/Page attribution, dedup)
  → meta-webhook-events.handler.js (monotonic last_inbound_at, media_kind/audio_url/mime_type)
  → Message persistence (PostgreSQL, zero new M05 migrations)
  → Worker processing & burst timer (ADR-0013 channel-effective automation mode, HITL cancellation)
  → Conversation state & AI draft / human response
      • DRAFT mode: DRAFT_READY (superseded on newer customer turn → DISMISSED / 409 DRAFT_SUPERSEDED)
      • Manual send: deliverViaMetaIfApplicable → authoritative reload (SENT + provider_message_id | FAILED + error)
      • Product card: variant-aware stock/price + Storefront "View details" CTA
  → Delivery outbox / echo reconciliation (ADR-0004 preserved)
  → SSE event bus + Redis stream (Last-Event-ID / ?last_event_id= cursor replay + shop-switch reconnect)
  → Inbox merchant workbench (UnifiedInbox, CustomerContextPanel, OpportunityCard, StorefrontHandoffButton, AssistedOrderDrawer)
  → Commercial action (M08 POST /api/order w/ Idempotency-Key; M09 Opportunities; M12 ?ctx= handoff)
```

## ADR Alignment

| ADR | How M05 Preserves It |
|---|---|
| **ADR-0004** (Outbound Delivery Truth) | `createMessage` returns post-delivery authoritative state (`SENT`+`provider_message_id` or `FAILED`+`delivery_error`+`provider_send_attempted`), never stale `SEND_PENDING`. |
| **ADR-0005** (Customer Identity & State) | `CustomerContextPanel` & `OpportunityCard` consume M09's existing authority; shared-phone/inferred matches are never promoted to verified identity. |
| **ADR-0008** (Manual Follow-Up Only) | No autonomous outbound promotional blasts or automated follow-ups; `contacted` and reply actions remain explicit merchant actions. |
| **ADR-0009** (Pilot Feature Flags) | Voice endpoint enforces fail-closed `claimGate` (`409 FEATURE_DISABLED`); Storefront handoff remains entitlement-gated; zero unapproved flag flips in prod. |
| **ADR-0013** (Channel Automation Ownership) | `workflowEffectiveMode` applied consistently in `getConversations`, `getConversationById`, `updateConversation`, and `inbox-needs-reply.service.js`; HITL takeover cancels burst timer and holds `SEND_PENDING`/`DRAFT_READY`/`GENERATING`. |
| **ADR-0017** (Standing Deployment Authority) | Two-stage reader-floor → paired-promotion deploy via `release-window-plan.js`, exclusive lease `/opt/easymod/.deploy-lease.json`, `PRODUCTION_DEPLOY_ENABLED` re-armed to `false` with read-back. |

## Capability Truth Matrix (pre-deployment snapshot; production columns updated in `07-deployment-receipt.md`)

| Capability | Source | Config-Enabled | Test-Verified | Deployed | Runtime-Verified | Merchant-Accessible |
|---|---|---|---|---|---|---|
| Post-delivery send truth (`createMessage`) | Yes | Yes | Yes (unit + PG/Redis) | Pending Step 8b | Pending Step 8b | Pending Step 8b |
| SSE reconnect replay (`?last_event_id=`) & shop-switch reconnect | Yes | Yes | Yes (unit + PG/Redis) | Pending Step 8b | Pending Step 8b | Pending Step 8b |
| Row-locked draft supersession (`409 DRAFT_SUPERSEDED`) & regenerate | Yes | Yes | Yes (unit + PG/Redis + E2E) | Pending Step 8b | Pending Step 8b | Pending Step 8b |
| HITL takeover holds `SEND_PENDING`/`DRAFT_READY`/`GENERATING` & cancels burst timer | Yes | Yes | Yes (unit + PG/Redis) | Pending Step 8b | Pending Step 8b | Pending Step 8b |
| Channel-effective ADR-0013 projection & needs-reply parity | Yes | Yes | Yes (unit + E2E) | Pending Step 8b | Pending Step 8b | Pending Step 8b |
| Action Queue dedup (active threads, max 1 draft, manual failed sends) | Yes | Yes | Yes (unit) | Pending Step 8b | Pending Step 8b | Pending Step 8b |
| Bengali-digit & BD phone search (`০-৯`, `01`/`+880`/`880`) + Page filter | Yes | Yes | Yes (unit + PG/Redis) | Pending Step 8b | Pending Step 8b | Pending Step 8b |
| Bangla/Banglish cancel, opt-out & handoff intent rules (`stage2-rules.js`) | Yes | Yes | Yes (158 rule tests) | Pending Step 8b | Pending Step 8b | Pending Step 8b |
| Variant-accurate product card + Storefront "View details" CTA | Yes | Yes | Yes (unit + PG/Redis) | Pending Step 8b | Pending Step 8b | Pending Step 8b |
| Multi-Page Storefront return handoff (`?ctx=`) | Yes | Entitlement-gated | Yes (unit + PG/Redis + E2E) | Pending Step 8b | Pending Step 8b | Pending Step 8b |
| Inline `AssistedOrderDrawer` (M08 `POST /api/order` + `Idempotency-Key`) | Yes | Yes | Yes (Vitest + screenshot) | Pending Step 8b | Pending Step 8b | Pending Step 8b |
| Voice endpoint perimeter (`verifyShopAccess` + `claimGate` + tenant check) | Yes | Off by default (`409`) | Yes (security suites) | Pending Step 8b | Pending Step 8b | Gate-controlled |
| Full EN/BN localization & mobile `390×844` composer layout | Yes | Yes | Yes (AST parity + 5 PNGs) | Pending Step 8b | Pending Step 8b | Pending Step 8b |

## Authenticated Merchant Review URLs

- Shared Inbox: `https://app.easymod.tech/inbox`
- Customers & Sales Opportunities (M09): `https://app.easymod.tech/customers`
- Orders (M08): `https://app.easymod.tech/orders`
- Storefront (M12 review shop): `https://app.easymod.tech/s/easystyle`

## Parallel-Agent Isolation Confirmation

- M08 Orders & Checkout (`PR #401`, `PR #402`, `PR #403`) operated in separate worktrees (`_wt-m08-pr1-20261215`, `_wt-order-excellence-m08-20261215`) and Docker stack (`m08it-postgres-1:54331`, `m08it-redis-1:56381`).
- M05 operated exclusively in `D:\easymod\_wt-inbox-excellence-m05-20261218` on `feat/inbox-excellence-m05-20261218`, used separate integration containers (`m05it-postgres-1:54335`, `m05it-redis-1:56385`, torn down after tests) and separate Vite/Playwright ports (`5186`, `5187`).
- **Zero** M08-owned files (`Orders.tsx`, `OrderRow.tsx`, `api/domains/order.ts`, `api/types/order.ts`, `api/index.ts`, `EasyMod-mobile/*`) were modified. **Zero** database migrations were added in M05, eliminating migration sequence collision and preserving reader-floor rollback compatibility.
- Dirty root workspace `D:\easymod\easy-moderator` was untouched.
