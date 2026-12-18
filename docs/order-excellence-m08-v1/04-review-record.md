# M08 — 04 Independent Review Record

Two independent reviewers (fresh contexts, diff + live files, not this session's
narrative). All findings resolved or explicitly registered.

## Engineering/security review (staff-engineer persona)

Verdict: "the pass is substantively real — atomic confirm, variant invariant,
poisha core, restore-once-in-locked-lanes, and migration discipline hold under
scrutiny" — with 1 CRITICAL + 10 MAJOR + 12 MINOR findings.

| ID | Finding | Resolution | Proof |
|---|---|---|---|
| C-1 | Returned webhook restored against the stale eager-loaded order (no row lock) — double-restore vs concurrent returns-receive | FIXED: order re-acquired `FOR UPDATE` inside applyStatus before any order write | New unit pin (locked re-read asserted; restore receives locked row); delivery suite 156/156 |
| M-1 | `partial_returned` cancelled the order while restoring nothing → returned units unreachable by any path | FIXED: initiateReturn accepts `delivered` OR `cancelled+delivered_at` (mirrors the billing classifier's own "was delivered then returned"); restore-once marker keeps full-returned safe | IT pin 'review M-1' |
| M-2 | Returns list timestamps always undefined (underscored:true model → `row.created_at` is undefined) | FIXED: `createdAt ?? created_at` in list + activity | Code; suite green |
| M-3 | Backfill: SQLite boolean predicate wrong, LIMIT window could strand the legacy tail, concurrent first-reads could duplicate rows, `[Op.and]` key collision dropped a predicate, generated alias is `"Order"` not `orders` | FIXED: predicate `IN ('true',1)`, NOT-EXISTS exclusion via `"Order".id` (verified empirically), single combined Op.and array, created_at ASC paging loop, order row FOR UPDATE per candidate, failure logged not swallowed | IT returns suite passes on PG with backfill active |
| M-4 | Bulk replay returned the OLD order for a CORRECTED row (no payload binding) | FIXED: canonical sorted-key sha256 per row passed as `payloadHash`; core binds `metadata.idempotency_payload_hash`; mismatch → 409 IDEMPOTENCY_KEY_REUSED | IT pin 'review M-4' (conflict replay 409) |
| M-5 | Returns list capped at 50 with no meta/params — same silent-truncation class the mission kills | FIXED: service returns {rows, meta}, controller forwards page/limit + meta, panel renders honest pagination | FE suites; code |
| M-6 | `X-Export-Truncated` invisible cross-origin (no `exposedHeaders`) → truncation toast never fires in production | FIXED: `exposedHeaders: ['X-Export-Truncated','Content-Disposition']` | Code; cors suite green |
| M-7 | amendOrder wrote structured addresses un-sanitized (courier-directory id injection the updateOrder guard exists for) | FIXED: shared `stripCourierDestinationFields` helper now used by amend (single implementation), stripped fields audited | Code; order suite green |
| M-8 | initiateReturn still accepted unvalidated body customer_id (only createReturnRequest was fixed) | FIXED: shop-scoped Customer validation inside the locked tx | IT pin 'review M-8' |
| M-9 | Billing catch-up classified `received` mirror as DELIVERED → Partner billed for returned orders | FIXED: 'received' added to the RETURNED set; all other returnStatus consumers audited (none) | Code; commercial suite green |
| M-10 | Amending a confirmed order left the pending invoice at the old amount | FIXED: in-tx reconciliation of the pending Order invoice (settled invoices untouched — payment path owns those) | IT pin 'review M-10' (1000→500 invoice) |
| minor-1 | batch_id 64→48 slice non-injective | FIXED: validator max 48 | |
| minor-2 | mobile notes key never persisted | FIXED: `note` mapping (both spellings) | mobile suite |
| minor-3 | mobile direct-`confirmed` skips invoicing | REGISTERED (pre-existing; ORD-04 fix covers the confirm endpoint; mobile draft→confirm flow recommended) — 07 limitations | |
| minor-4 | mobile app still renders 'finalized' tab client-side | FIXED scope: server drops it; app tab cleanup listed as follow-up (screen not in this PR's touched set beyond payload) — 07 | |
| minor-5 | trackOrderUsage dead code | REMOVED | |
| minor-6 | export not role-gated | FIXED: owner/admin gate (403 EXPORT_OWNER_ONLY) + UI disabled state | |
| minor-7 | negative totals mislabeled DISCOUNT_EXCEEDS_TOTAL | FIXED: M08_NEGATIVE sentinel → INVALID_ORDER_AMOUNTS | |
| minor-8 | toPisha(-0.001) → -0 silent | FIXED: raw-sign guard in toPisha | money.util suite |
| minor-9 | amend item schema/service field-set drift; requireVariantSelection unused param | ACCEPTED (validator is the outer contract; service re-validates; 400 either way) — noted | |
| minor-10 | RET-<timestamp> collisions | FIXED: RET-<uuid> both writers | |
| minor-11 | metadata.audit_log unbounded growth | FOLLOW-UP (activity API caps reads at 200; row growth slow) — 07 | |
| minor-12 | CSV leading-LF not escaped | FIXED | |

Verified-correct highlights (reviewer): last-unit FOR UPDATE ordering, confirm
replay zero-effects, cancel/receive marker lanes, post-commit invalidation
(no fire on rollback), order_sequences + advisory lock replay, distinct count
math, poisha boundaries, E-4 lane unreachability from HTTP, tenant scoping of
every new query, migration transactional-replay safety.

## Product/visual review

BLOCKERS/MAJORS: B-1 stale "does not provide a total" scope line (FIXED —
truthful line), B-2 picker no error/empty states (FIXED — Unavailable+retry,
empty-catalog copy), M-3 activity hang-on-failure (FIXED — activityFailed),
M-4 fabricated page meta (FIXED — null contract), M-5 count zero-fill (FIXED —
undefined propagates, chip '—'), M-6 legacy `refunded` chip key + dead-end
(FIXED — keys + receive path), M-7 machine-translated Bangla receive label +
generic toast (FIXED — "পণ্য ফেরত পেয়েছি", per-decision copy), M-8 mobile
English-only strings (FIXED — picker + screens through t() with bn), M-9 mobile
per-attempt idempotency key (FIXED — per-form-session key).
MINORS m-10..m-19: export-failure copy, dialog focus trap, touch sizes +
FOCUS_RING, staff button gating, activity refetch after amend, bn row digits,
e2e cold-cache timeout, out-of-stock picker rows inert, record-failure copy —
all FIXED; m-18 (server-authored English error strings under bn) REGISTERED as
platform-wide i18n follow-up (every AppError message shares this trait; fixing
it is an API-contract project, not this mission's surface).

Artifacts: 7 fresh screenshots (en+bn) under `artifacts/` captured by the
reviewer via repo Playwright; verdict per surface recorded in its report
(05-orders-list-pagination-bn.png shows ৪৭/৳২,৮২০.০০ end-to-end).

## Post-review regression status

- BE full unit: (see 05 — rerun after review pass)
- IT battery: 16/16 docker PostgreSQL (incl. 4 new review pins)
- Delivery: 156/156 · Order: 675/675 · Commercial: green · Mobile suites: green
- FE targeted: 97/97; full sweep in progress (05)
