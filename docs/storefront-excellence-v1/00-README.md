# M12 Storefront Excellence — Mission Record

Branch: `feat/storefront-excellence-m12-20261212` · Worktree: `D:\easymod\_wt-storefront-m12-20261212`
Baseline: `origin/main` = `a8193e21ad8c9156b8af87e89b7acbed5b0ca497` (fetched + verified; local ref was stale at `355176a5`).

## Documents
- `02-findings-register.md` — **Deliverable B**: SF-01…SF-17 dispositions + controlled-integration log + Auth non-interference.
- `03-verification-evidence.md` — **Deliverable C/D**: test receipts, gates, performance baseline.
- `04-founder-deployment-pack.md` — **Deliverable E/F**: deployment status, founder approval request, rollback.
- `05-uat-script.md` — founder/live UAT walkthrough (synthetic review shop).
- `artifacts/m12-test.env` — isolated test-stack ports (PG 55442 / Redis 56389, DB `easymod_m12_test`, compose project `m12test`).

## What changed (engineering summary)

### Commerce integrity (backend)
- **D1 / SF-01 / SF-13** — Receipt tokens are now random 256-bit per-committed-order capabilities. Additive `token_encrypted` column (AES-256-GCM, `storefront-receipt-cipher`, AAD `storefront-receipt-token`, `CHANNEL_ENCRYPTION_KEY` + `_PREVIOUS` rotation) lets a replay return the ORIGINAL token even after rotation. Issuance returns a token only when a row is committed; a failed write yields a null receipt (order stays committed; retry recovers). Legacy rows resolve forever via hash lookup; legacy replay re-derives + verifies the old HMAC. No `SESSION_SECRET` dependency for new receipts.
- **D2 / SF-02 / SF-06** — Additive `assertCommercialTerms({transaction,totals,orderData})` hook in `_createOrderCore` (after live totals, before `Order.create`). Storefront closure re-resolves delivery in-transaction (locked settings + zones) and compares subtotal+fee to the buyer-confirmed `expected_total` (±0.005) → 409 `CHECKOUT_TOTAL_CHANGED`. `expected_total` required for NEW checkouts (enforced after replay resolution so pre-upgrade retries never 400). Success summary built from the COMMITTED order, never the stale quote.
- **D3 / SF-03** — Server: committed-order replay resolves BEFORE gate/quote (`findOrderByIdempotencyKey`), so a lost-response retry succeeds after catalog/price/publication changes. New `GET /public/:slug/checkout-status/:key` (rate-limited, tenant-bound, survives unpublish). Client: pending-checkout marker (key+slug only) + recovery effect resolves the committed order on reload, never auto-resubmits.
- **D4 / SF-04** — `Shop.is_active` SHARE-locked inside `validateSelectionWithinOrder` → 409 `SHOP_SUSPENDED` at the commit boundary.
- **D5 / SF-10** — Shared `normalizePhone` additively transliterates Bangla digits + strips separators; checkout validator/service use `extractMobile`; handoff phone-match normalized; storage canonical `01XXXXXXXXX`. FE `normalizeBuyerPhone` on blur + submit.
- **SF-17** — Additive `name_bn`/`option_name`/`option_value` in order `itemsSnapshot`; `getReceipt` projects them (legacy `variant_name` mapped best-effort) so the receipt renders Bangla + variant labels.
- **D12 / SF-14** — `getMerchantStats` reports the actual clamped window + per-campaign breakdown from committed order metadata; delivered revenue only from `delivered`.

### Merchant workspace (frontend)
- **D8 / SF-15** — Storefront promoted to the workspace rail via `useStorefrontEntitlement` (pilot+addon, `useOptionalAuth`-safe) + `/storefront` route; `/manage-shop/storefront` kept; mobile grid adapts 5→6. Manager restructured: readiness strip, live-sale action bar, logo upload (reuses `uploadProductImage`), picker search/select-all/ordering, draft preview, analytics window selector + campaign table.
- **D6 / SF-08** — Copy/share/open use the PERSISTED slug; slug-change confirmation while published.

### Buyer (frontend)
- **D9 / SF-07** — Messenger copy tracked only on real success; explicit manual-copy fallback on failure.
- **D10 / SF-11** — Stale cart rows shown honestly + excluded from payload; `addToCart` capped at 99.
- **SF-06** — Submit fetches the quote synchronously if the debounce hasn't landed, so `expected_total` is always present.

### Inbox
- **D9 / SF-16** — `StorefrontHandoffButton` issues a Journey-C ctx link from the thread header (entitlement-gated, expiry shown, honest copy).

## Controlled shared-authority edits (additive, backward-compatible)
`order.service.js` (hook + snapshot keys), `delivery-zones.service.js` (optional transaction), `phone.validator.js` (input tolerance), `storefront.entity.js`/`validator.js`/`routes.js`/`controller.js`, `DashboardLayout.tsx`/`routes.ts`, shell e2e mocks. See the integration log in `02-findings-register.md`. **Zero Auth-owned files modified.**

## Known pre-existing baseline items (not introduced here)
- `OrderRow.tsx` unused `orderChannelLabel` import (tsc TS6133) — orders file, outside storefront scope; does not block `vite build`.
- `index` JS chunk > 500 kB — pre-existing app bundle, not storefront (storefront chunks are lean).