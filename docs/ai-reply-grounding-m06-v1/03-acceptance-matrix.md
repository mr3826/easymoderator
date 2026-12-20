# 03 · T01–T11 acceptance matrix → executable evidence

Canonical lane: `EasyMod-backend/tests/meta-e2e/m06-draft-grounding-parity.test.js`
(journey cases; harness = real webhook → BullMQ → worker → router → grounding →
presentation with only the provider transport stubbed at the boundary, real
merchant auth) plus `m06-regeneration-races.integration.test.js` (real PG).
Final run: meta-e2e 105/105 exit 0; races 9/9 exit 0 (lane + isolated rerun).

| Case | Journey requirement | Test(s) | Result |
|---|---|---|---|
| T01 | Known product → follow-up unnamed-attribute question stays on the SAME product across turns incl. regeneration | 3-turn denim continuity + 3 regenerates | PASS |
| T02 | Bangla/Banglish digit normalization (৩২ → 32), anaphora, quoted older card via stored provider id | digits/anaphora/quoted-card legs | PASS |
| T03 | Exclusion truth: "Jacket বাদ দিয়ে …" removes the decoy, never the requested row (F-10); ambiguous pair clarifies; explicit selection converges; search leg quotes full names | T03 context journey + search-lane leg | PASS |
| T04 | Fresh evidence wins: changed price reflected; unavailable combination answered honestly; backorder distinct copy (প্রি-অর্ডার) | T04 legs + `m06-variant-truth.test.js` | PASS |
| T05 | Shop policies only — no invented conditions; delivery fee framed per policy (F-11 gate refuses unframed price claims); bn + EN FAQ rows | T05 FAQ legs + `m06-exchange-policy.test.js` | PASS |
| T06 | Negation / handoff / durable opt-out block autonomous action; permitted handling + ack policy only | T06 legs + `m06-negated-inquiry.test.js`, `message-worker.r1-safety.test.js` | PASS |
| T07 | Cross-shop isolation: shop B catalog/policy never grounds shop A answers | A/B price-isolation leg | PASS |
| T08 | Failure boundaries: provider failure → QUEUED-drain receipt + held; low-confidence hold may ship only the documented escalation ack; threshold units pinned | T08 legs | PASS |
| T09 | Concurrency: regen×regen one winner (409 path), regen×approval, ×manual reply, ×takeover, ×close, ×emergency-stop — barrier-wrapped real generation on real PostgreSQL, zero duplicate sends, no events from rolled-back txns | races suite 9/9 | PASS |
| T10 | Stale approval → 409 machine code `DRAFT_SUPERSEDED` (M05 defect answered `INTERNAL_ERROR`) + persisted DISMISSED `newer_customer_message`; fresh approve positive control | T10 legs + guard suites | PASS |
| T11 | Checkout immutability: cart/checkout state survives drafts; webhook idempotency | T11 legs | PASS |

## Frontend acceptance (R7)

| Evidence | Result |
|---|---|
| `EasyMod-frontend/src/test/M06InboxIsolation.test.tsx` — 10 deferred-promise interleavings (A→B, shopA→shopB, A→B→A during pending regenerate/approval; 409 targets conv A; reject-after-switch toast scoping; approval-409 after switch does not reload innocent thread; busy-flag single-flight) | 10/10 (vitest `--pool=threads`, two-tree RED→GREEN) |
| `M06ProductCards.test.tsx` — legacy object shape, array ≤3, overflow cap, invalid metadata filter, null, draft preview, hide previews on edit | 7/7 |
| Playwright `inbox-guardrails.spec.ts` (+2 M06 cases) EN desktop draft preview + hide-on-edit; BN 390×844 preview + zero overflow | 46/46 quiet lane |

## Server (production) acceptance

Bounded synthetic proof on the deployed binary — see 05-production-proof.md.
