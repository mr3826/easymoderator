# M09 — Customer Intelligence (mission record)

Mission: `M09_CUSTOMER_INTELLIGENCE`. Branch: `feat/customer-intelligence-m09-20261213`,
base `03e902a5` (main incl. ADR-0017). Authority: founder standing directive
([ADR-0017](../adr/0017-standing-autonomous-deployment-authority.md)) — this mission
executes autonomously through deploy + runtime verification; business acceptance and
`PILOT_GO` remain founder-owned.

## What M09 IS (and is not)

Exploration verdict (2026-12-13, source-verified): Customer Intelligence is **largely
already shipped** under the `docs/pilot-intelligence/` scope (ADR-0005 identity,
ADR-0006 sweep, ADR-0008 manual-only follow-ups, ADR-0009 flags). The merchant-ops ledger
rows marked OPEN were reconciled in [02-findings.md](02-findings.md): 3 of 4 are fixed in
code (landed PR #233 `af48a7ee`, deployed 2026-11-02 — the ledger was simply never
reconciled), 1 is an ADR-0011 commercial defer. **One genuine capability gap remained**:
the approved `GET /opportunities/summary` read model stops at ORDER_CREATED and had zero
direct test coverage. M09 = close exactly that gap, additively.

## Six-area scope map (capability → authority)

| Area | Status | Authority / where |
|---|---|---|
| Customer 360 | SHIPPED | `customer-intelligence/customer-360.service.js` (+ `buildTimeline`) ↔ `EasyMod-frontend` Customer360Page |
| Identity | SHIPPED, merge NOT in scope | `customer` module partial unique indexes; ADR-0005 read-time phone association — never joins two customer rows |
| Opportunities | SHIPPED + M09 delta | `opportunity.service.js` detection/conversion + `opportunity-signals.js` + 10-minute sweep (`jobs/opportunity-detector.job.js`, ADR-0006) |
| Storefront continuity | SHIPPED | `order.service.js:489-506` storefront-customer adoption; M12 integration pins (`storefront-capability`, commerce continuity) |
| Follow-ups | SHIPPED (manual-only) | ADR-0008: `recommendedAction` is a suggestion + contactability rules + Inbox deep-link; **never automatic sends** |
| Lead-to-delivery | M09 NEW aggregate | per-customer chain already in `buildTimeline`; aggregate chain added to `summary()` via the shared classifier — [02-findings.md](02-findings.md) §gap |

## M09 delta (the only change)

Additive `converted_outcomes` block on `GET /opportunities/summary`:
CONVERTED → `converted_order_id` → ONE shop-scoped `Order.findAll` → shared
`classifyOrderOutcome` (order-outcome.js — same authority as Customer 360 and Order
Confidence; **no classifier/detector/delivery-tracking semantics change**; blast radius
respected) → `{delivered, returned, cancelled, in_progress, orders_scanned, complete}`
with honest `complete:false` at the 20000-row scan cap, at missing order refs, or at
deleted referenced orders. Existing response fields byte-identical; no new routes, flags,
writes, migrations, or frontend changes. Funnel UI = net-new surface → deferred
(out-of-scope list below).

## Out of scope (explicit, unchanged posture)

Identity merging, automatic follow-up sends, funnel UI, RTO consent semantics (ADR-0007/
order-confidence), erasure cascade (A4-G2-41), partial-return commercial value (A4-G2-43 →
ADR-0011 owner note), products-side FU-PC-01…04 / Option-A, SF-19 pool sizing, mobile
first-paint, new flags/migrations/secrets, classifier behavior changes. Pilot flags stay
OFF per shop — activation posture unchanged; `docs/pilot-intelligence/` remains the API
authority.

## Files

- `02-findings.md` — ledger reconciliation + the gap
- `03-evidence.md` — validation battery receipts
- `04-deployment-pack.md` — window plan under ADR-0017
- `05-uat-script.md` — founder-only authenticated journeys
- `06-register-update.md` — feature register entry
- `07-receipt.md` — post-deployment receipt (committed after the window)
