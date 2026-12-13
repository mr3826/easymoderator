# M09 — Feature Register Update (exact entry)

Status ceiling: **`M09_CUSTOMER_INTELLIGENCE_DEPLOYED_RUNTIME_VERIFIED_FOUNDER_REVIEW_READY`**
after the window + battery in `04-deployment-pack.md` §procedure completes (recorded in
`07-receipt.md`). Not founder-accepted; no `PILOT_GO`; founder UAT (05) PENDING.

Baseline: main `03e902a5` (includes ADR-0017 + M12 closure). Production incumbent: `169527c0`.

## Register entries (customer intelligence)

| Field | Value |
|---|---|
| Capability | Sales Opportunities aggregate — lead→order→**delivery outcome** funnel read model |
| Mission / PR | M09_CUSTOMER_INTELLIGENCE / this branch (`feat/customer-intelligence-m09-20261213`) |
| Surface | Existing `GET /customer-intelligence/opportunities/summary` — **strictly additive** block `converted_outcomes`; all existing fields byte-identical |
| Feature flags | None new. Existing pilot gate unchanged (`customer_intelligence` per shop; flag-off → 409 FEATURE_DISABLED, `/status` answers). Activation posture: OFF per shop — unchanged |
| Writes/migrations | None. Migration count stays **88**. No schema, queue, cron, or secret change |
| Semantics | Outcomes via the SHARED classifier (`order-outcome.js`) — same authority as Customer 360 + Order Confidence; no classifier/detector/delivery-tracking behavior change (blast radius respected). Honest completeness contract: `complete:false` at scan cap / missing refs / deleted orders — never a silently truncated claim |
| Contracts | `openapi.yaml` summary 200 schema extended; `docs/pilot-intelligence/04-api.md` §summary documents the block |
| Ledger | A4-G2-10/12/16 reconciled CLOSED with commit/test/deploy evidence (appended dated section in `docs/merchant-ops-workspaces/findings.md`); A4-G2-43 + A4-G2-41 DEFER with owner notes; FU-PC-01…04 / Option-A NOT absorbed |
| Verification | (numbers land in `03-evidence.md`) targeted unit lanes; real-PG integration incl. new lead→delivery chain + cross-shop isolation; full backend gate incl. security lane; frontend untouched → CI full lanes on exact head authoritative |
| Rollback | Read-model-only: redeploy prior paired digests; both directions safe (nothing persisted to interpret); no migration step either way. Floor `169527c0` pair |
| Evidence | `docs/customer-intelligence-m09-v1/` + `07-receipt.md` post-window |

## Deliberate non-goals (record so they are not silently dropped)
Funnel UI (net-new frontend surface), identity merging, automatic follow-up sends
(ADR-0008), RTO consent semantics changes, erasure cascade, partial-return commercial value
(ADR-0011), SF-19 pool sizing, mobile first-paint.
