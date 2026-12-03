# Agent C — Commerce OS — Phase 2/3 implementation report

Branch `feat/commerce-os-storefront-20261203`, base origin/main `6dd04d57` (post Agent-B window; pre-rebase base `f9a08564`). All changes are additive or storefront-scoped; shared order authority untouched (`order.service.js` has ZERO diff — verified handoff linkage flows through the existing `(shop_id, phone)` customer-adopt path).

## Merchant (Stage C)

- **Management surface revived** (dormant since the add-ons hub was hidden 2026-11-17): `/manage-shop/storefront` route (`routes.ts`), SettingsHub tile, `StorefrontManager` rebuilt to guardrails v2 (§29 header-removal: PageHeader `compact`, no signal band; `--em-*` tokens; 44px targets), full i18n en+bn.
- **Shopping link**: absolute URL `https://<app-origin>/store/<slug>` copy button; optional live-session campaign reference appended as `?c=` (link-safe pattern `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` enforced by validator; manager input strips unsafe chars).
- **Publish/stop** = existing publish/unpublish endpoints (in-transaction publishability re-validation retained).
- **Messenger readiness** line from the shop's CONNECTED Meta Page (read-only MetaChannel reuse — no provider config change).

## Customer (Stages D/E/F)

- One-page Bangla-first journey kept and hardened: search when catalog > 8, sticky mobile cart bar (safe-area), quantity steppers, honest availability: tracked-out variants render struck-through "শেষ/sold out" and cannot be added; unknown stock shows "stock confirmed by the shop" — never invented (COS-04/05/06).
- **Cart persistence** per slug in localStorage (7-day TTL, corrupt-safe) — survives Facebook in-app browser reloads; committed orders clear it.
- **Server quote authority**: `POST /public/:slug/quote` prices every cart change (live catalog prices + merchant zone delivery math). Client may send an `expected_total` only as a drift check.
- **Drift reconfirm**: stale total ⇒ 409 `CHECKOUT_TOTAL_CHANGED`, page re-quotes and demands an explicit second confirm with the new total (COS-06, Stage F).
- Checkout contract unchanged in authority: consent required, BD phone, area/thana, idempotency key, `shop_id`/`customer_id` forbidden, prices/line-totals stripped.
- Success screen shows the server-confirmed receipt (items, subtotal, delivery charge+zone, total, statuses, COD honesty note) and a durable receipt link.

## Delivery pricing unified (Stage B/F, COS-08)

- New shared `delivery/delivery-zones.service.js`: reads `shop.settings.delivery.area_pricing` (written only by delivery settings controller), BD zone vocabulary + Bangla/English address detection mirroring the Messenger session's rules; resolution precedence flat-store-override → detected zone → shop default → documented outside-Dhaka fallback (never silent zero).
- `storefront.settings.delivery_fee` redefined: `null`/absent = merchant zone pricing (new default for created stores); a number = explicit flat override. Same shop + same address now prices identically across Messenger and Storefront.
- Zone label stored on the order (`delivery_zone`), fee source in metadata (`fee_source: zone|flat|default|fallback_*`).

## Messenger handoff (Stage G)

- **Journey A** (first-time): "Send selection to seller" panel builds the copy text from the actual priced cart rows, copies via Clipboard API with execCommand fallback, opens the shop's m.me; UI states in both languages that the message is NOT sent automatically; copying fires only `storefront_handoff_copied`, never checkout (COS-12/14).
- **Journey B** (returning): merchant-minted `POST /manage/handoff-refs {conversation_id}` (owner-scoped, conversation must belong to the shop) → opaque 24-char base64url code, 48h TTL, ≤10 uses, hash-only storage (`storefront_handoff_refs`). Buyer page reads `?ctx=`, shows a restored-context banner, and checkout links the order to the existing customer ONLY when the buyer's own phone matches (`handoff: 'verified_conversation_ref'`); mismatch = silent first-time fallback. Code is not authentication; no raw PSID/PII in URLs (COS-13). Referral-webhook/`m.me ?ref` inbound qualification remains Agent A's lane — the journey works without it.

## Receipt & tracking (Stage I, COS-16)

- `storefront_receipts` table (migration `20261203_001`): HMAC-derived unguessable token (server secret, deterministic per checkout payload so idempotent replays keep the same receipt), SHA-256 hash stored, order cascade.
- Public `GET /public/receipt/:token` (IP+token rate-limited): projects only order reference, localized item names, quantity, subtotal, delivery charge, total, order/payment/fulfillment state, merchant assistance link. No phone/name/address/RTO/notes/credentials. `/store/:slug/receipt/:token` page (Bangla-first, status labels, messenger help).
- Order numbers are sequential per shop, so they are deliberately never a lookup key.

## Merchant workspace & attribution (Stages H/J)

- Orders UI: `storefront` channel labeled **Shopping link / কেনার লিংক** (list row, mobile card, detail modal); storefront orders show "Created by: Customer (web order)" instead of the AI/manual fork — a web order can no longer masquerade as an AI action (COS-15/19). No separate storefront order dashboard — existing workspace untouched otherwise.
- Five allowlisted funnel events (`storefront_view|product_view|add_to_cart|checkout_started|handoff_copied`) recorded via `POST /public/:slug/events` with **server-bound shop_id** (slug→storefront resolution; client cannot forge shop or order milestones — new events are INTERNAL_FUNNEL_EVENTS at the public analytics wall), session-scoped, scrubbed by the existing funnel sanitizer.
- `GET /manage/stats` (owner): 7-day visits (distinct sessions), add-to-carts, handoff copies, orders, unique customers, delivered orders + delivered revenue (from the authoritative order lifecycle), seen campaign refs — one compact line on the manager page, explicitly worded that Messenger clicks ≠ sent messages and created orders ≠ completed revenue (Stage J honesty; no new analytics product).

## Security posture (Stage K)

- Entitlements untouched and re-asserted on every new public read (gate + published + active shop). Checkout limiter unchanged (10/15min per slug+IP); quote 60, events 240, browse unchanged; all Redis-backed fail-closed (`passOnStoreError:false`).
- CSRF: all new public writes stay behind the double-submit token (no exemptions added; unlike `/api/analytics/funnel`, storefront events never bypass CSRF).
- New tables store only hashes/capabilities, never PII; events metadata allowlist contains ids and a random session id only.
- Migration tests pin idempotent up + artifact-scoped down; route-perimeter + security suites pass unmodified.
