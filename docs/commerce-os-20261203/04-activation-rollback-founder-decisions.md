# Agent C — Commerce OS — activation, rollback, founder decisions, UAT

## Candidate

- Branch `feat/commerce-os-storefront-20261203` (base origin/main `6dd04d57`, Agent-B window closed; pre-rebase base `f9a08564`).
- New files: migration `20261203_001_storefront_receipts_and_refs`, `delivery-zones.service.js`, `StorefrontReceiptPage.tsx`, `orderChannelLabel.ts`, e2e spec `commerce-os-storefront.spec.ts`, docs `commerce-os-20261203/`.
- Migrations added: 1 (→ 86 on merge). Additive-only; down() removes only the two capability tables.

## Activation prerequisites (founder-authorized, no code)

1. Merge + deploy window (founder). Deploy order is plain paired promotion — no new services, env vars, or providers required.
2. Per pilot shop: enable pilot flag `storefront` (admin shop detail) + shop owner opts into STOREFRONT add-on (both already fail-closed today). This preserves the founder-pilot-v1 commercial decision; nothing was widened in code.
3. Merchant must have active catalog products with concrete `product_variants` rows for variant selling.
4. Messenger Journey A requires the shop's CONNECTED Facebook Page (existing channel); without it the buyer page degrades to "message via FB page" copy — verified in tests.
5. Optional (Agent A): `messaging_referrals` webhook qualification unlocks inbound m.me ref richness; not needed for any shipped step.

## Rollback

- Revert the merge commit; run `20261203_001` down() (drops only `storefront_receipts`, `storefront_handoff_refs`). No other schema touched, no seeds, no config. Existing live behavior unaffected at every step because pilot flags are OFF by default — merged ≠ enabled.
- Receipt links stop resolving after rollback (expected; orders remain in the merchant workspace).

## Founder decisions requested (not made here)

| # | Decision | My recommendation |
|---|---|---|
| FD-1 | Approve the delivery-fee unification semantics (null flat fee ⇒ merchant zone pricing; existing flat numbers = override). Pilot-era stores had flat defaults; production storefront count is 0, so no live drift. | Approve (mandate of Stage B/F/COS-08) |
| FD-2 | Register `tests/e2e/commerce-os-storefront.spec.ts` in the CI mock-browser lane (adds one file argument to ci-cd.yml — workflow edit needs your go-ahead since it touches release gates; currently NOT modified) | Register after first PR CI proves the spec |
| FD-3 | Real-device FB in-app browser qualification (Android + iOS) before LIVE_SHOPPING claims | You + one test customer; steps below |
| FD-4 | Manager visibility: Settings-hub entry today; promote to a main-nav workspace entry when storefront becomes a flagship surface? | Keep Settings-hub for pilot |
| FD-5 | Campaign link format: today `?c=` first-party only (no Meta pixels per scope). | Keep |

## Minimal real-world founder UAT script (~15 min, one pilot shop)

1. Admin: enable storefront flag for the pilot shop; merchant turns STOREFRONT add-on ON in their app.
2. Merchant: Settings → Shopping page → create store → pick 3 real products (+variants) → publish → **Copy link**.
3. Phone (Android, Facebook app): open the link from a chat/notepad → add item to cart → kill & reopen browser tab → cart intact → fill details → place COD order → note order number + receipt link.
4. Same phone: try an out-of-stock variant (should be struck-through) → change one product's price in the merchant app → reload store → new price shows → submit → if you stale-quote first, expect the **updated-total reconfirm** path.
5. Merchant: Orders → the order shows source **Shopping link**, correct items/variants/quantities, server total incl. zone delivery charge → confirm → (existing) courier booking flow works unchanged.
6. Second phone or same: copy-and-open handoff — paste summary into the shop's Messenger from Facebook; **Agent B's session should parse product/variant/qty without re-asking** (their acceptance, coordinate receipt).
7. Buyer: open receipt link in a fresh browser (logged out, no Messenger) — status view works; edit order_status → receipt shows the real progression. Tamper: change one character of the token → not found.
8. Merchant: unpublish → buyer checkout attempts fail with the honest unavailable copy; previously issued receipt still readable (capability retained) — decide if you want revoke-on-unpublish later.
9. Merchant: stats row increments consistently with the above (visits ≠ orders ≠ delivered wording respected).

## Verdicts at this revision (evidence-bounded)

- STOREFRONT_ENGINEERING_READY — **yes** (unit + real-DB integration + build + e2e green locally; full lanes recorded in 05-final-receipt).
- LIVE_SHOPPING_LINK_VERIFIED — **automated PASS; production link resolution pending UAT** (easymod.tech/app origin + DNS renewal context).
- WEB_CHECKOUT_VERIFIED — **automated PASS on real PostgreSQL; production runtime pending UAT**.
- MESSENGER_HANDOFF_VERIFIED — **Journey A automated PASS (browser); device + Agent B parse confirmation = UAT. Journey B contract PASS (fallback always safe).**
- UNIFIED_ORDER_PIPELINE_VERIFIED — **PASS (integration proves single order authority/sequences/stock/idempotency; no parallel ledger).**
- COMMERCE_OS_READY_FOR_FOUNDER_UAT — **yes, on merge + flag enablement.**
- BLOCKED_* — none asserted: entitlements untouched (no BLOCKED_COMMERCIAL_ENTITLEMENT), integrity proven, no new provider capability required, evidence is code+DB+browser-level (production LIVE claims deliberately withheld).
