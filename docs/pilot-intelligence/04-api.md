# Pilot Intelligence — API

All routes are under `/api` and require `Authorization: Bearer <access token>`.

- The tenant is **always** the token's `shopId`. No route reads a shop id from
  the path, query, body or headers.
- Every merchant route runs `authenticate` and then `verifyShopAccess` (active
  `user_shops` membership, which sets the role to `owner`, `admin` or `staff`).
- Bodies and queries are validated with Joi. **Unknown keys are rejected
  (400).** IDs must be UUIDs.
- The machine-readable contract is `EasyMod-backend/openapi.yaml` (tags
  `CustomerIntelligence`, `OrderConfidence`, `Admin`).

Nothing existing changed shape. The only change to an existing route is that
`POST /api/order/:orderId/book-courier` (and its alias `/courier`) can answer
**409 `ORDER_CONFIDENCE_HOLD`**, and only for shops in `enforce` mode.

## Customer intelligence

These answer `409 { code: 'FEATURE_DISABLED' }` unless the shop has the
`customer_intelligence` pilot flag. The exception is `/status`, which always
answers.

### `GET /customer-intelligence/status`

```json
{ "success": true, "data": { "customer_intelligence": true, "order_confidence_mode": "shadow" } }
```

### `GET /customer-intelligence/customers`

| Query | Type | Default |
| --- | --- | --- |
| `page` | int ≥ 1 | 1 |
| `pageSize` | 1–50 | 20 |
| `search` | ≤ 100 chars; name or phone (a full BD mobile matches any stored spelling) | — |
| `phone` | ≤ 40 chars; spelling-tolerant phone substring filter | — |
| `channel_type` | one of the customer channel types | — |
| `view` | `all` \| `opportunities` (customers with a live opportunity) | `all` |
| `segment` | CI-06 server-side segment: `repeat_buyer`, `new_buyer`, `interested`, `inactive`, `follow_up_due`, `returned_history`. Mutually exclusive with `view=opportunities` (400). | — |

The body is flat, like the existing `/customer` list:
`{ success, data: Customer360ListItem[], total, page, pageSize,
segment_definitions, segment_definitions_version }`.
The FULL segment→definition map (`customer-segments/1.0.0`) travels on every
list response so chip tooltips have one authority — the UI never redefines a
segment. When `segment` is used the response additionally carries `segment`,
`segment_definition` and `segment_coverage`. Non-`interested` segments scan at
most **2000** candidate customers per request: when `segment_coverage.complete=false`,
`total` is a LOWER BOUND and per-row N+ counts stay honest (ADR-0005: segments
are derived at read time, never stored, no AI score).

```json
{
  "id": "…", "name": "Rahim Uddin", "phone": "01711111111", "email": null, "channel_type": "messenger",
  "profile_pic": null, "first_seen_at": "…",
  "state": "REPEAT_BUYER", "state_reasons": [{ "code": "MULTIPLE_DELIVERIES", "params": { "delivered": 3 } }],
  "total_orders": 4, "delivered_orders": 3, "returned_orders": 0, "delivered_value": 4500,
  "first_delivered_at": "…", "last_delivered_at": "…", "last_delivered_at_approximate": false,
  "contact_window_open": true,
  "order_coverage": { "scanned": 4, "total": 4, "cap": 5000, "complete": true },
  "last_order_at": "…", "last_activity_at": "…",
  "open_opportunity": { "id": "…", "status": "OPEN", "strength": "HIGH", "reasons": ["PURCHASE_INTENT"] }
}
```

### `GET /customer-intelligence/customers/:customerId`

Returns 404 when the customer does not exist in **this** shop; another shop's
id is indistinguishable from a missing one. The `data` object contains:

| Field | Content |
| --- | --- |
| `customer` | Identity, `page`, `last_activity_at`, `last_inbound_at` |
| `contactability` | `{ platform, window_open, window_closes_at, reason }`. Advisory only: sends are still decided by the policy engine. `reason` ∈ `WITHIN_24H_WINDOW`, `OUTSIDE_24H_WINDOW`, `OPTED_OUT`, `NO_INBOUND_MESSAGE`, `NOT_A_MESSAGING_CHANNEL`. |
| `state`, `state_reasons`, `state_rules_version` | e.g. `customer-state/1.0.0` |
| `summary` | `total_orders`, `delivered_orders`, `returned_orders`, `cancelled_orders`, `in_progress_orders`, `ordered_value`, `delivered_value`, `first_order_at`, `last_order_at`, `last_delivered_at`, `first_delivered_at`, `last_delivered_at_approximate` (CI-10: `true` when the last delivered time came from `updated_at`, not a recorded `delivered_at`) |
| `rto_signal` | `{ available, tier: clear\|verify\|block, risk_score, list: SHOP_LIST\|NETWORK_LIST\|null, network: { shops_reported, total_attempts, rto_rate } }`, or `{ available:false, reason }` |
| `orders[]` | Up to 50: `id, order_number, created_at, total, order_status, payment_status, delivery_status, delivery_provider, outcome, link: CUSTOMER\|PHONE_MATCH, phone_match_ambiguous (CI-10: the PHONE_MATCH number is shared by >1 customer in this shop — association evidence, not identity), confidence` |
| `conversations[]` | Up to 20, with `customer_messages` counts |
| `opportunities[]` | Up to 10, serialized like the opportunity list |
| `timeline[]` | Up to 60 events, newest first: `CUSTOMER_FIRST_SEEN`, `CONVERSATION`, `ORDER_PLACED`, `COURIER_BOOKED`, `ORDER_DELIVERED`, `ORDER_RETURNED`, `ORDER_CANCELLED`, `OPPORTUNITY_DETECTED`, `OPPORTUNITY_CONVERTED`, `OPPORTUNITY_DISMISSED`, `OPPORTUNITY_EXPIRED`. `approximate_time: true` marks a time taken from `updated_at`. Order events carry `link` and `phone_match_ambiguous` (CI-10) so the merchant can tell an observed fact from a phone-based association. |

### `GET /customer-intelligence/opportunities`

Query parameters:

- `status`: `LIVE` (OPEN and ACTIONED, the default), one of `OPEN`,
  `ACTIONED`, `CONVERTED`, `DISMISSED`, `EXPIRED`, or `RESOLVED`
  (CI-08 alias = CONVERTED+DISMISSED+EXPIRED — the history view);
- `strength` (CI-08): `HIGH` | `MEDIUM`;
- `sort` (CI-08): `priority` (default, unchanged behavior) = strength then
  newest signal; `recent` = newest signal first. The response echoes `sort`
  and `sort_definition` so the UI labels the order it actually received;
- `page`;
- `pageSize` (≤ 50).

The body is flat: `{ success, data: Opportunity[], total, page, pageSize, sort, sort_definition }`.

```json
{
  "id": "…", "status": "OPEN", "strength": "HIGH",
  "reasons": ["PURCHASE_INTENT", "ASKED_DELIVERY_CHARGE"],
  "signals": [{ "code": "PURCHASE_INTENT", "source": "MESSAGE", "intent_id": "PURCHASE_INTENT_START",
                "attribute": null, "checkout_step": null, "message_id": "…", "at": "…" }],
  "product_refs": [{ "product_id": "…", "name": "Black Panjabi", "quantity": 2 }],
  "customer_id": "…", "conversation_id": "…",
  "first_signal_at": "…", "last_signal_at": "…", "detected_at": "…",
  "actioned_at": null, "actioned_by": null, "converted_order_id": null, "resolved_at": null,
  "resolved_by": null, "resolution_reason": null,
  "expires_at": "…", "contactability": { "platform": "facebook", "window_open": true, "window_closes_at": "…", "reason": "WITHIN_24H_WINDOW" },
  "detector_version": "opportunity-detector/1.0.0",
  "recommended_action": { "code": "REPLY_IN_INBOX", "window_closes_at": "…" },
  "customer": { "id": "…", "name": "Karim", "channel_type": "messenger" }
}
```

`recommended_action.code` is one of `REPLY_IN_INBOX`,
`WAIT_FOR_CUSTOMER_MESSAGE`, `DO_NOT_CONTACT` or `CONTACT_BY_PHONE`. It is
`null` for a resolved opportunity. Signals never contain message text.

CI-08 additive fields: `expires_at` is the deadline the next sweep will use
(OPEN: `last_signal_at + 7d`, ACTIONED: `actioned_at + 14d`, terminal rows:
`null` — derived from the expiry constants, never stored); `contactability`
is the same advisory object the detail exposes (`null` when no customer row
is attached); `actioned_by` / `resolved_by` are user UUIDs (no name resolution
server-side). Opportunity notes were rejected as a second notes authority —
`/customer/:id/notes` is the single notes surface.

### `GET /customer-intelligence/opportunities/summary?days=30`

```json
{ "window_days": 30, "detected": 41, "truncated": false,
  "by_status": { "OPEN": 9, "ACTIONED": 4, "CONVERTED": 12, "DISMISSED": 6, "EXPIRED": 10 },
  "by_strength": { "HIGH": 30, "MEDIUM": 11 }, "conversion_rate": 0.429,
  "median_minutes_to_action": 35, "median_minutes_to_order": 180,
  "converted_outcomes": { "delivered": 8, "returned": 2, "cancelled": 1, "in_progress": 1,
    "orders_scanned": 12, "complete": true } }
```

`truncated` (M09 continuation) is true when the scan hit its 20 000-row cap.
The scan is ordered `detected_at DESC`, so truncation always drops the OLDEST
detections: every figure then describes the newest 20 000 and consumers render
them as lower bounds (the UI appends `+`).

`conversion_rate` is converted ÷ (converted + dismissed + expired), and `null`
when nothing is resolved yet. No revenue is claimed.

`converted_outcomes` (additive, M09) extends the funnel past ORDER_CREATED to
the real delivery result of each converted order, classified by the SAME shared
classifier as Customer 360 and Order Confidence (`order-outcome.js`) — so a
dispatched cancellation reads `cancelled`, never `returned`, and a
`partial_delivered` order stays `in_progress`. `complete:false` is honest
incompleteness: the opportunity scan hit its 20000-row cap, a CONVERTED row has
no order reference, or a referenced order no longer exists. One shop-scoped
order read, no new writes, no new flags.

`dismissed_by_reason` (additive, CI-08) groups DISMISSED rows by
`resolution_reason` — merchant reasons AND the system suppression reasons
`OPTED_OUT` / `CUSTOMER_DECLINED` from CI-03, which merchants never set
themselves. A shop's opt-outs therefore become visible in the funnel.

### `GET /customer-intelligence/overview`

Pilot overview cards (already implemented; now documented). Definitions and
coverage flags travel in the payload; the `order_linkage` definition states
that phone-only matches are EXCLUDED from these counts while the customers
list documents them per row — the UI must show both definitions side by side.

### `GET /customer-intelligence/product-demand?days=30`

CI-13. Three SEPARATE denominators, never blended; no fabricated linkage; no
revenue claim:

```json
{ "window_days": 30, "since": "…", "basis_version": "product-demand/1.0.0",
  "top": [{ "product_id": "…", "product_name": "Black Panjabi", "product_missing": false,
    "inquiry_opportunities": 7, "inquiry_units": 11,
    "view_events": 140, "cart_events": 22,
    "ordered_units": 18, "delivered_units": 15,
    "variants": [{ "variant_id": "…", "cart_events": 4, "ordered_units": 6, "delivered_units": 5 }] }],
  "variant_questions": { "opportunities": 9, "linked_to_products": false },
  "coverage": { "opportunities": { "scanned": 41, "cap": 5000, "complete": true },
    "funnel_events": { "scanned": 800, "cap": 10000, "complete": true },
    "orders": { "scanned": 60, "total": 60, "cap": 5000, "complete": true },
    "order_items_scanned": 96, "complete": true },
  "definitions": { "…": "one honest sentence per metric" } }
```

- Inquiries come from opportunity `product_refs` (recorded signals); message
  signals carry no product id, so variant QUESTIONS stay a shop-level count
  with `linked_to_products:false` — never pinned to a product.
- Funnel counts are recorded public `storefront_product_view` /
  `storefront_add_to_cart` events (per event, not unique visitors); variant
  split only where `metadata.variant_id` was recorded.
- Order counts join orders⋈`order_items`; `delivered_units` uses the shared
  classifier. Variant split only from recorded `order_items.variant_id`.
- A deleted product keeps its recorded name and reports
  `product_missing:true`; scans are capped (5000 opportunities, 10000 events,
  5000 orders) and truncation lands in `coverage` — an incomplete scan makes
  every figure a lower bound. Top 50 products by ordered, then inquiry,
  then id (deterministic).

## Storefront merchant stats (CI-11 alignment)

`GET /storefront/manage/stats?days=7` — the response's `delivered_orders` /
`delivered_revenue_bdt` (and the per-campaign delivered lines) now follow the
shared `order-outcome.js` classifier instead of a raw `order_status ===
'delivered'` string, and carry `classification: "order-outcome/1"`. Field
names are unchanged; consumers get provenance, so this view, Customer 360 and
Order Confidence can never disagree about what a delivered order means.

### `POST /customer-intelligence/opportunities/:id/contacted`

The body is `{}`. It moves OPEN to ACTIONED. It returns 404 when the
opportunity is not in this shop, and 409 `OPPORTUNITY_STATE_CONFLICT` when it
is not OPEN. The action is audited (`OPPORTUNITY_CONTACTED`).

### `POST /customer-intelligence/opportunities/:id/dismiss`

The body is `{ "reason": "NOT_INTERESTED" | "ALREADY_HANDLED" | "NOT_A_REAL_REQUEST" | "OTHER" }`.
It moves a live opportunity to DISMISSED. The action is audited
(`OPPORTUNITY_DISMISSED`, with the reason).

## Order confidence (RTO Shield v2)

### `GET /order-confidence/orders/:orderId`

The decision is re-evaluated from current facts. It is idempotent, and only
writes when something changed. When the shop's mode is `off` it returns
`{ order_id, mode: 'off', decision: null }`.

```json
{
  "order_id": "…", "mode": "enforce",
  "decision": "VERIFY", "effective_state": "VERIFY", "bookable": true, "required_action": "VERIFY",
  "reasons": [
    { "code": "ADDRESS_TOO_SHORT", "severity": "VERIFY", "source": "ORDER", "evidence": { "length": 9, "minimum": 15 } },
    { "code": "NEW_CUSTOMER", "severity": "INFO", "source": "ORDER_HISTORY", "evidence": { "previous_orders": 0 } }
  ],
  "rules_version": "order-confidence/1.0.0", "evaluated_at": "…", "decision_version": 4,
  "resolution": null,
  "gate": { "last_result": "HELD", "last_at": "…", "held_count": 1 },
  "released_at": null, "outcome": null, "outcome_at": null,
  "history": [{ "at": "…", "event": "HELD", "decision": "VERIFY", "resolution": null, "actor": null }]
}
```

The enumerated fields take these values:

| Field | Values |
| --- | --- |
| `required_action` | `NONE`, `VERIFY`, `APPROVE`, `NOT_BOOKABLE` |
| `resolution` | `{ type: VERIFIED\|APPROVED, level, method, note, resolved_by, resolved_at, applies, stale }` |
| `history[].event` | `EVALUATED`, `CHANGED`, `RESOLUTION_STALE`, `HELD`, `RELEASED`, `SHADOW_WOULD_HOLD`, `VERIFIED`, `APPROVED` |

### `POST /order-confidence/orders/:orderId/verify`

Any shop role may call this.

```json
{ "decision_version": 4, "method": "PHONE_CALL | CHAT | IN_PERSON | OTHER", "note": "optional ≤ 500" }
```

### `POST /order-confidence/orders/:orderId/approve`

**Owner or admin only.** The route answers 403 for staff, and the service
re-checks the role.

```json
{ "decision_version": 2, "note": "5–500 chars, required" }
```

Both resolution calls return the updated decision. Each writes an `audit_logs`
row in the **same transaction** as the change:

- `ORDER_CONFIDENCE_VERIFIED` or `ORDER_CONFIDENCE_APPROVED`;
- actor, the old decision and version;
- the new resolution, method, note, fingerprint and version.

Resolution conflicts answer 409, with the current decision in
`error.details.decision`:

| `code` | When |
| --- | --- |
| `DECISION_CHANGED` | `decision_version` is not the current version, or the CAS lost to a concurrent write |
| `APPROVAL_REQUIRED` | Verify was called on a MANUAL_REVIEW decision |
| `NO_RESOLUTION_REQUIRED` | The decision is READY |
| `ORDER_NOT_BOOKABLE` | The order is cancelled or refunded |
| `FEATURE_DISABLED` | The shop's mode is `off` (response body carries no decision) |

### `GET /order-confidence/summary?days=30`

Owner or admin only.

```json
{ "window_days": 30, "evaluated_orders": 120,
  "by_decision": { "READY": 96, "VERIFY": 20, "MANUAL_REVIEW": 4 },
  "held_orders": 18, "shadow_would_hold": 0, "verified": 15, "approved": 3,
  "outcomes_by_released_decision": { "READY": { "DELIVERED": 70, "RETURNED": 4 }, "VERIFY+VERIFIED": { "DELIVERED": 12, "RETURNED": 1 } } }
```

### Changed: `POST /order/:orderId/book-courier` (alias `/order/:orderId/courier`)

In `enforce` mode, a held order returns:

```json
{ "success": false, "error": { "code": "ORDER_CONFIDENCE_HOLD", "message": "…",
  "decision": "VERIFY", "reasons": ["ADDRESS_TOO_SHORT"], "decision_version": 4 } }
```

The code is `ORDER_CONFIDENCE_UNAVAILABLE` when the engine could not evaluate
the order. No courier claim is created and the provider is not called. Every
other response is unchanged.

## Admin (platform operators)

These are mounted under `/api/admin`, which runs `authenticate` and then
`requirePlatformAdmin()`. Writes require `SUPER_ADMIN` and are audited in the
same transaction.

| Method | Path | Body | Audit action |
| --- | --- | --- | --- |
| GET | `/admin/shops/:shopId/pilot-features` | — | — |
| PATCH | `/admin/shops/:shopId/pilot-features` | `{ customer_intelligence?: bool, order_confidence_mode?: 'off'\|'shadow'\|'enforce', order_confidence_config?: { high_value_cod_threshold?: 0–1,000,000, address_min_length?: 0–100 } }` (at least one key) | `admin:pilot_features_update` (old and new) |
| POST | `/admin/pilot-features/disable-all` | — | `admin:pilot_features_disable_all` |

## Health

`GET /health/detailed` includes a `pilotIntelligence` block:
`{ counters: {…}, lastEventAt }`. It carries counts only, never identifiers.
See [07-operations-runbook.md](07-operations-runbook.md).
