# Agent C — Commerce OS — journeys, acceptance matrix, evidence

## Merchant journey

```
Settings hub → Shopping page (/manage-shop/storefront)
  ├─ entitlement gate (pilot flag + STOREFRONT add-on) ── denied → calm blocked card
  ├─ 1. store profile (title/slug/logo/description) ─ POST/PATCH /manage
  ├─ 2. delivery: [My delivery settings] (default) | [flat override] ─ PUT /manage/settings
  ├─ 3. pick active products + concrete variant rows ─ PUT /manage/products
  ├─ 4. publish / stop ─ POST /manage/publish|unpublish (in-tx revalidation)
  ├─ 5. copy shopping link  https://app…/store/<slug>[?c=<live-ref>]
  ├─ 6. share manually in FB Live / post (no auto-publish — out of scope)
  └─ 7. 7-day stats row: visits · add-to-carts · orders/customers · delivered revenue
```

## Customer journeys

```
A. Web order (no Facebook login):
/store/<slug> → search/variant chips (sold-out struck, unknown honest) → cart
(persisted per shop) → area entry → server QUOTE (live prices + zone fee)
→ delivery details + consent → checkout (Idempotency-Key + expected_total)
   ├─ drift → 409 CHECKOUT_TOTAL_CHANGED → re-quote → explicit reconfirm
   ├─ stock race → 409 INSUFFICIENT_STOCK (no order, no deduction)
   └─ committed → server receipt card + durable link /store/<slug>/receipt/<token>
                   → tracking view (status, totals, messenger help)

B. Copy-and-open handoff (first-time Messenger customer):
cart → “Send selection to seller” → summary built from ACTUAL priced rows
→ clipboard copy (execCommand fallback) → open m.me/<page> → buyer pastes+sends
UI states: nothing was sent automatically. No order is created by this path.
Agent B's conversational engine parses product/color/size/quantity from the
pasted text (their lane; format mirrors their cart row vocabulary).

C. Returning conversation context (bounded):
merchant mints POST /manage/handoff-refs {conversation_id} → link with ?ctx=code
→ buyer opens store (banner: restored context) → checkout links to the EXISTING
customer only if the buyer's own phone matches; else silent first-time fallback.
Ref: hash-only, 48 h TTL, ≤10 uses. Inbound m.me referral webhook remains
Agent A qualification; the journey does not depend on it.
```

## Shared-authority map (Stage B contract)

| Domain | Single authority | Storefront usage |
|---|---|---|
| Product/variant identity | products, product_variants rows | read-only membership via storefront_products (selection only) |
| Price | live variant→product price at quote & order tx | never client values; quote reuses same rules as order core |
| Stock | product_variants.quantity (tracked) / products.quantity (untracked parent) | per-row availability; deduction only in _createOrderCore tx |
| Delivery charge | shop.settings.delivery.area_pricing via delivery-zones.service | storefront flat fee = explicit override, else zone math |
| Order creation | order.service._createOrderCore (via createStorefrontCodOrder) | unchanged shared path: locks, sequences, limits, RTO, audit |
| Customers | customers unique (shop_id, phone) | find-or-create webchat row; verified handoff adopts Messenger row |
| Order lifecycle/fulfilment | existing order APIs/Orders workspace | no parallel dashboard; only label + source provenance added |

## Acceptance matrix (COS)

Status legend: PASS = automated evidence at this revision; LIVE = requires founder-assisted production session.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| COS-01 | publish selected products → correct public catalog | PASS | storefront.service.test publish/browse/empty-catalog cases; integration quote reads published rows |
| COS-02 | copy link → resolves to intended shop | PASS (unit) / LIVE (domain) | StorefrontManager.test link+campaign; e2e /store/:slug loads shop-scoped mock; production easymod.tech resolution in UAT step 2 |
| COS-03 | mobile catalog usable, no FB login | PASS | e2e 390×844 anonymous journey incl. reload; no auth calls in route contract |
| COS-04 | only actual compatible variants selectable | PASS | serializer exposes only merchant-selected active variant rows; e2e variant chips |
| COS-05 | required variant missing → no invented sellable item | PASS | unit PRODUCT_VARIANT_REQUIRED / INVALID_PRODUCT_VARIANT; integration foreign-product reject |
| COS-06 | price/stock change → current facts, honest recovery | PASS | CHECKOUT_TOTAL_CHANGED unit+integration; INSUFFICIENT_STOCK integration; sold-out chip e2e |
| COS-07 | multi-product cart correctness | PASS | quote unit 2-product subtotal 275; buyer unit + e2e cart flows |
| COS-08 | merchant-configured delivery charge | PASS | delivery-zones unit; integration Mirpur→inside_dhaka ৳50 from shop settings; zone stored on order |
| COS-09 | valid web checkout → exactly one committed order | PASS | real-DB integration (order + order_items counts, stock −1) |
| COS-10 | duplicate request → no duplicate order/inventory hit | PASS | replay same-key same-hash returns same order; changed payload 409; DB counts asserted |
| COS-11 | concurrent web×stock race | PASS | real-DB parallel last-unit: 1 fulfilled, 1 INSUFFICIENT_STOCK, 1 order_item, stock 0 |
| COS-12 | first-time handoff copy+open | PASS | e2e clipboard content + m.me popup + “not sent automatically” copy |
| COS-13 | returning customer: verified restore or fallback | PASS | integration both branches (phone match links customer; mismatch = first-time) |
| COS-14 | handoff ⇒ no premature order / unauthorized message | PASS | e2e checkoutAttempts=0 after copy; no send path exists client-side; backend has no auto-send in storefront module |
| COS-15 | order visible & actionable in merchant workspace | PASS (labels) / LIVE (ops) | orderChannelLabel tests; Orders suites green; integration order row confirmed/unpaid/COD w/ items snapshot; live actionability in UAT step 5 |
| COS-16 | receipt + tracking customer-authorized | PASS | integration receipt projection + no-PII + cascade revoke; e2e receipt page; predictable order number not a key |
| COS-17 | unpublished/disabled ⇒ checkout unavailable | PASS | unpublished record null (unit), in-tx STOREFRONT_UNAVAILABLE (integration), e2e degraded card |
| COS-18 | cross-tenant / tampered payload rejected safely | PASS | foreign shop product + unlisted variant + shop_id/customer_id forbidden + price-strip unit tests; route-perimeter/security suites unmodified-green |
| COS-19 | source attribution accurate | PASS | channel 'storefront' + campaign_ref + fee_source + handoff provenance asserted in integration; stats endpoint unit; label map |
| COS-20 | no regressions to existing commerce | PASS* | order/interactions/delivery/analytics/security suites green locally; full backend unit + full integration lanes running — results recorded in 04-final-receipt before PR |

## Mobile-first design evidence

- Main e2e journey runs at **390×844** (not desktop): single-column catalog, sticky bottom cart bar with safe-area inset, 44px controls (min-h-11), steppers instead of free number input for quantity.
- Clipboard + m.me both exercised through the browser; execCommand fallback unit-tested (FB in-app browsers restrict the async clipboard).
- Cart reload persistence exercised with a real page.reload().
- **Not yet claimed:** real Android/iOS Facebook in-app browser sessions (no device proof in this lane — desktop-viewport automation only). Flagged for founder UAT script steps 3–4; iOS FB browser untested.
- Images: lazy loading, capped at 6 public URLs, http(s)-allowlisted server-side.
