# Agent C — Commerce OS — Stage A: Storefront Capability Matrix & Reuse Map

Base revision: `f9a08564767ec371e279ab755cbd56170a275f52` (origin/main, deployed production).
Evidence: code traced in this worktree at the base revision; every row cites file:line.
No claims about runtime behavior are made here — runtime qualification is Phase 4.

## 1. Capability matrix

| Capability | Existing implementation | Reachability | Functional completeness | Security | Remaining gap |
|---|---|---|---|---|---|
| Storefront identity & slug | `storefront.entity.js:6-54` (Storefront: unique shop_id, unique slug, settings JSONB, is_published); migration `20261101_004_storefront_cod.js` | DB + code live in prod image | One storefront per shop, non-guessable default slug `storefront.service.js:85` | Slug pattern-validated both layers | Merchant surface unreachable (see row 2) |
| Merchant management (profile/settings/products/publish) | `storefront.routes.js:132-138` (7 auth routes); `storefront.controller.js:21-48`; `StorefrontManager.tsx` (470 lines, tested `StorefrontManager.test.tsx`) | **BACKEND REACHABLE / FRONTEND DORMANT** — component has no route registration anywhere (grep repo-wide: only its own tests). `/addons/storefront` is a pinned redirect to `/dashboard` (`routes.ts:241`, shell-guardrails spec) | Manager covers profile, delivery settings, product+variant selection, publish/unpublish | Auth + verifyShopAccess + requireOwner + storefront gate (`storefront.routes.js:111-118`) | No route, no nav entry, no SettingsHub tile; pre-redesign markup (no em-*/PageHeader); stale "Review Add-ons" link to hidden route |
| Shopping link | slug-only; preview link `/store/<slug>` relative (`StorefrontManager.tsx:301,352`) | Buyer page routed `routes.ts:173-176` | Partial | n/a | No absolute-domain copy-to-clipboard; no campaign reference anywhere (`storefront.validator.js` checkout `unknown(false)` rejects extras) |
| Public catalog | `GET /public/:slug` + `/products` (`storefront.routes.js:140-141`), allowlisted serializer `storefront.service.js:12-13,225-313` | Reachable | Publishes product+variant rows only, price-inherited variants dropped if null | IP+browse rate limiters (`:79-95`), unpublished/inactive-shop 404 (`:43-50`), entitlement re-assert (`controller:51,57`) | No availability signal (stock never serialized publicly — variant availability is invisible until checkout 409s) |
| Variant model | `product-variant.entity.js:42-72`: one row = one `(option_name, option_value)` pair + own price/quantity | shared with Messenger/manual | Rows are the ONLY sellable-combination authority (`product.service.js:516-518`); legacy JSON blob is descriptive only | Checkout binds variant→product→shop (`order.service.js:244-254`) | Size×color exists ONLY if merchant encodes one row per combination; UI must not fabricate a Cartesian product (PE-03 rule `order-session-standalone.service.js:3355-3356`) |
| Cart | Client state in `StorefrontBuyer.tsx:79` (in-memory, non-persistent) | page-only | Add/change/remove/review works | n/a | Lost on reload (fatal in FB in-app browser); no sticky access; no search |
| Checkout | `POST /public/:slug/checkout` (`storefront.routes.js:142`); `storefront.service.js:347-405`; order authority `order.service.js:893-923` `_createOrderCore:531-810` | Reachable | COD-only, consent-gated, Idempotency-Key + payload-hash replay (`:341-345,477-487`), server price/stock authority + atomic decrement (`order.service.js:256-284,318-340`), RTO/usage/COD-cap guards (`:614-629,667-670`) | 10/15min checkout limiter keyed slug+IP; phone/BD address validation; shop_id/customer_id forbidden | **Delivery fee is a parallel authority**: flat `storefront.settings.delivery_fee` (default 0) vs merchant `shop.settings.delivery.area_pricing` used by Messenger sessions (`delivery.controller.js:14-27,426-459`, `order-session-standalone.service.js:1945-1963`). No expected-total reconfirm on price change. No cart persistence → retry after disconnect re-types everything |
| Messenger handoff | Copy-and-open: **absent**. m.me helper exists only in `ChannelDetail.tsx:991-1006` (merchant-side, gated by interaction_choices). Inbound webhook referral intake is live & hardened (`meta-webhook-events.handler.js:1637-1802`) but `messaging_referrals` subscription is per-Page, not enabled in prod (docs/pilot-plus-v1/03:107-108) | n/a | Journey A not implemented; Journey B has no storefront-side ref issuance/validation | — | Handoff summary generator, copy/open+fallback, no-premature-order rule; ctx-ref service (bounded, opaque) — never a public identity |
| Merchant order workspace | Orders UI renders `order.channel` raw (`OrderRow.tsx:73,169`; `Orders.tsx:1446,1600`); storefront orders land confirmed/unpaid/COD with items snapshot (`order.service.js:683-698`) — fully actionable (dispatch, status) | Reachable | Partial | — | `'storefront'` not in any label map → renders raw string; mission wants "Shopping link" label. No web↔conversation dedup linkage |
| Customer receipt/tracking | Inline confirmation block `StorefrontBuyer.tsx:393-401` | page-only, lost on reload | Shows number/status/total | `order_number` is per-shop SEQUENTIAL (`order.service.js:78-97`) → predictable | No durable customer-authorized view; no unguessable token; no status projection |
| Attribution/analytics | Funnel infra writes `audit_logs` rows (`funnel-events.service.js:129-205`); public `POST /api/analytics/funnel` with allowlist+scrub+60/min limiter (`analytics.routes.js:46-75`); `first_order_captured` carries `order.channel` (`order.service.js:756-768`) | live | **Zero storefront instrumentation**; no read model (all funnel rows write-only); no campaign field on orders | Endpoint CSRF-exempt by design, PII-key scrubbed | Server-side-bound storefront events (shopId from resolved storefront, never client claims), minimal merchant-visible counts, honest "visit≠sent≠revenue" semantics |
| Entitlement | `storefront.gates.js` = pilot-features.storefront AND STOREFRONT add-on (both fail-closed; gate-unavailable → 503) | live, default OFF everywhere | Correct per founder-pilot-v1 decision | Strict read; no bypass | None — DO NOT change (§17 founder decision). Pilot needs admin per-shop opt-in only |
| Payment | COD only, `payment_method:'COD'` forced server-side | live | Matches founder decision | COD-settlement path enforced elsewhere | None — mission forbids payment-model change |

## 2. Reuse map (authorities kept shared)

- Product identity/templates/variants: `Product`, `ProductVariant` (`product-variant.entity.js`) — storefront reads, never writes.
- Price/stock authority + deduction: `_createOrderCore` → `validateItemsAndCalculateTotals` (`order.service.js:184-288`) + `createOrderItemsAndDeductStock` (:318-340). Storefront entry = `createStorefrontCodOrder` (:893-923) — no parallel ledger.
- Delivery charge authority (to be restored): `shop.settings.delivery.area_pricing` written by `delivery.controller.js updateSettings:426-459`; zone vocabulary `inside_dhaka|sub_dhaka|outside_dhaka` shared with Messenger sessions.
- Idempotency: order `idempotency_key` unique + advisory locks (:603-640) + payload-hash replay (:477-487).
- Customer: unique `(shop_id, phone)` index (`customer.entity.js:84-86`); storefront find-or-create `order.service.js:489-506`.
- Event spine: `funnel-events.service.js` (extend allowlist; bind shopId server-side).
- Handoff identity rule: Messenger and storefront identities NEVER merged (`interaction.entity.js:21` comment; spec §5.3) — Journey B links only via merchant-minted opaque ctx, else first-time fallback.

## 3. Authorization boundaries (Stage B)

1. Merchant-authorized: `POST /api/order` (createOrder, user auth) — unchanged.
2. AI-authorized: `createOrderInternal` + Action Gate authorization (`order.service.js:825-837`) — unchanged; storefront never routes through it.
3. Customer-authorized web checkout: `createStorefrontCodOrder` — explicit consent + payload hash + buyer rate limit; requires NO AI mutation flags (proven: it calls `_createOrderCore` directly, `order.service.js:907`, not `createOrderInternal`), and cannot be used to have an AI act "on behalf" of a customer (public endpoint needs only a browser). Boundary is: a human pressed "Place order".

## 4. Dormant / conflicting paths found

- **Dormant**: entire merchant management surface (component + 7 backend routes are functional but the page was never routed when `/addons` was hidden 2026-11-17; memory: Add-ons redesign superseded — the STOREFRONT management page predates and is separate from the hidden add-on *hub*).
- **Conflicting**: storefront flat `settings.delivery_fee` vs merchant zone `area_pricing` (two delivery authorities) — Stage B requires one.
- **Conflicting**: `StorefrontManager.tsx:331` links to `/addons` which now redirects to `/dashboard`.
- **Incomplete**: checkout response omits line items/fee breakdown; no receipt durability; buyer page has no handoff, no cart persistence, no availability signals.

## 5. Prioritized gap register (Phase 2/3 work)

| # | Gap | Severity | Phase |
|---|---|---|---|
| G1 | Route + surface StorefrontManager (guardrails-compliant), fix stale add-ons link | P0 blocks COS-01/02 | 2 |
| G2 | Server-authoritative zone-based delivery fee from merchant settings; storefront fee becomes explicit nullable override | P0 (COS-08, Stage B) | 2 |
| G3 | Availability serialization (tracked→in/low/out per variant row; untracked→unknown) + no-Cartesian variant UI | P0 (COS-04/05) | 2 |
| G4 | Expected-total reconfirm flow (quote on cart/checkout, 409+updated summary on drift) + localStorage cart per slug | P0 (COS-06, FB in-app reality) | 2 |
| G5 | Receipt: richer checkout response + unguessable revocable token + public tracking view | P1 (COS-16) | 3 |
| G6 | Journey A copy-summary + m.me open with manual fallback; never imply send | P1 (COS-12/14) | 3 |
| G7 | Journey B ctx-ref service (opaque, TTL, merchant-minted, bound to shop) + order linkage; safe fallback otherwise | P1 (COS-13) | 3 |
| G8 | Storefront funnel events (server-bound shopId) + campaign ref capture end-to-end + minimal merchant-visible counters | P1 (COS-19, Stage J) | 3 |
| G9 | "Shopping link" source label in Orders UI + i18n (bn/en) | P2 (COS-15/19) | 3 |
| G10 | Tests: targeted integration (real DB) inventory/idempotency/concurrency + public-boundary security pins + buyer/manager unit pins | P0 gate (COS-09/10/11/18/20) | 4 |

## 6. Consequential decisions surfaced for founder visibility (not blockers)

- D-A: Delivery-fee unification changes checkout economics default (flat fee → merchant zone fee unless store sets override). Zero production storefronts exist today (flags off), so realized blast radius is zero; but it alters the 2026-11-01 pilot shape — executed under this mission's explicit Stage B/F/COS-08 requirement, flagged here for the record.
- D-B: Manager surfaces under `/storefront` route + SettingsHub tile (NOT re-opening hidden `/addons` hub, whose redirect pins stay untouched).
- D-C: Journey B full UX (merchant sends personalized link from inbox) deferred to the inbox surface (Agent A/B files); storefront provides the ctx-ref contract + validation + linkage now, first-time fallback active. Refs are NOT authentication.
