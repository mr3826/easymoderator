# Agent C — Commerce OS — production deploy verification receipt

Date: 2026-12-03 (UTC). Production target: **`b2d3cb8b85a29ff91d22a9d729cc9ecc4d0e47bb`** — contains `66325e71` (PR #360, Commerce OS) plus founder-approved follow-ups #361/#362.

## Window provenance

Founder ordered `deploy 66325e71` while main was `01d5b183`. I armed the gate, verified/pinned the `:01d5b183` digests (BE `sha256:60b62af3a620…`, FE `sha256:21d988f91e90…`), and dispatched stage-1 restore-floor — then main advanced (#361, #362) and the Agent B session announced its `b2d3cb8b` window (tip-pinned deploy guard makes a stale-SHA dispatch silently self-skip; concurrent windows on one floor pair are unsafe). I **yielded**: rejected my run's pending production deployment (run cancel alone does NOT clear an environment-waiting job — recorded trap; my stale pending had briefly queued their release runs) and left all deploy/gate touches to their closure. Their window: Stage 1 `47084573449`, Stage 2 `47085594131`, both first-attempt success; receipt `prod-evidence/meta-activation-20261201/26_deploy-receipt-b2b3cb8b.md`.

## Independent read-backs (my own, post-closure, from the prod host + APIs)

| Check | Result |
|---|---|
| `/version` | `gitSha=b2d3cb8b…`, migrations **86**, latest `20261203_001_storefront_receipts_and_refs` |
| Storefront schema | `storefronts`, `storefront_products`, **`storefront_receipts`**, **`storefront_handoff_refs`** all present |
| Public fail-closed | `GET /storefront/public/<unknown>` → 404 · `GET /storefront/public/receipt/<bogus>` → 404 · `GET /storefront/manage` (unauth) → 401 |
| Rate-limit contract | `ratelimit-limit: 120` present on public browse |
| Health | app 200 · api/health 200 · growth 200 |
| Logs | backend + worker: 0 error/fatal lines since boot (10:38Z) |
| Gate | `PRODUCTION_DEPLOY_ENABLED=false` (independent variable read + watcher) |
| Pilot flags | all default-off — Commerce OS surfaces are LIVE-CAPABLE, INERT until per-shop enablement |
| Orders | 0 (no merchant has used the surface yet — as expected) |

## Verdicts (production-qualified now)

- `LIVE_SHOPPING_LINK_VERIFIED` → upgraded from automated-only: link plumbing, public catalog 404 semantics, tenant gating live; per-shop publish + real link resolution still needs the founder UAT (doc 04 steps 1–2).
- `WEB_CHECKOUT_VERIFIED` → runtime-deployed; end-to-end order creation in production awaits the pilot-shop UAT (step 3) — no live order exists yet.
- `MESSENGER_HANDOFF_VERIFIED` → unchanged (needs UAT step 6 + FD-3 device pass; Agent B parse coordination).
- `COMMERCE_OS_READY_FOR_FOUNDER_UAT` → **CONFIRMED IN PRODUCTION** (flags off by design; enable one pilot shop per doc 04 activation to begin UAT).

---

## Live UAT results (2026-12-03, founder-executed, prod b2d3cb8b→6c5886a8)

Journey (all steps after the initial mis-navigation at 11:23Z, operator-typo, product-unaffected):

| Step | Evidence (stable IDs) | Result |
|---|---|---|
| Create storefront | `6d26f15a` slug `easystyle`, shop `ea7f0b95` | PASS |
| Select products/variants | 5 active products; 5 concrete variant IDs on Denim Jeans; settings `{}` | PASS |
| Publish | published_at 12:26:26Z | PASS |
| Open public link | `GET /storefront/public/easystyle[/products]` 200 (title "Easy Style Fashion") | PASS |
| Customer checkout #1 | order `81dca9d9` / `ORD-EA7F0B95-000001` / channel storefront / subtotal 1490 (=live catalog price) / fee 60 zone inside_dhaka / idempotency `925b840b` / consent v2 / payload hash `e0c11a57` | PASS |
| Receipt #1 | token hash `58052b8148…` bound to `81dca9d9`, 37 ms post-commit | PASS |
| Funnel attribution | session `51e4441f` across view→product_view→add_to_cart→checkout_started→**handoff_copied**, all shop-bound | PASS |
| Messenger handoff | `funnel:storefront_handoff_copied` 16:45:57Z; no order caused by copy (order came later from separate checkout) | PASS (server-side leg) |
| Customer checkout #2 | order `aafb63ff` / `ORD-EA7F0B95-000002` 16:46:23Z total 1250 + its own receipt | PASS |
| Shared order authority | sequence `…-000001`/`…-000002`, one customer row `dede1c24` (webchat/storefront), courier=0 & payment rows=0 auto-side-effects | PASS |
| Duplicate/replay behavior | total storefront orders = 2 = 2 distinct intentional checkouts; multiple add-to-carts → single orders | PASS |
| Cross-tenant | every queried row scoped `ea7f0b95` | PASS |
| Errors | 0 backend + 0 worker error lines across 12:25–16:46Z (excluding deploy gap) | PASS |
| Unpublish/stop | Founder-ordered spot-check 18:11:27Z: published→unpublished → GET 404 + checkout POST (valid anonymous CSRF) → 404 STOREFRONT_NOT_FOUND (requestId 1e0d47f4) → republished ≤1s, catalog 200, order count unchanged at 2, 0 errors | PASS |
| Campaign `?c=` ref | both live orders camp=NULL | NOT_RUN (unit+integration proven) |

Deploy-gap attribution: floor window measured **13:36:27Z–13:54Z** (prod `/version`=`ad79cd9c`; SPA shell still 200 — routes absent in floor bundle; floor backend predates `/api/storefront`). Commerce OS failures inside that window = deploy, not product.

### Final capability verdicts (live-observed basis)
STOREFRONT_CREATE_VERIFIED ✅ · PRODUCT_SELECTION_VERIFIED ✅ · PUBLISH_VERIFIED ✅ · PUBLIC_CATALOG_VERIFIED ✅ · WEB_CHECKOUT_VERIFIED ✅ (two independent committed orders, sequences, no dupes) · SHARED_ORDER_AUTHORITY_VERIFIED ✅ · RECEIPT_VERIFIED ✅ · FUNNEL_ATTRIBUTION_VERIFIED ✅ · MESSENGER_HANDOFF_VERIFIED ✅ (copy-event leg; device-side paste/send remains human-observed) · UNPUBLISH_STOP_VERIFIED ✅ (live spot-check 2026-12-03 18:11Z) · COMMERCE_OS_READY_FOR_FOUNDER_ACCEPTANCE: **PASS** (live unpublish spot-check complete; remaining optional: campaign-ref leg, FD-3 real FB in-app device pass recommended before marketing claims). Bonus: the spot-check also live-proved anonymous CSRF handshake + publication-gate ordering in production.

---

## Campaign-ref leg — live production execution (2026-12-04 19:17Z, founder-ordered)

Executed server-side against prod 6c5886a8 with a proper anonymous CSRF handshake (no browser):

- Checkout POST with campaign_ref="live-night-1203" (Uttara address) → 201: order 7a9111f5 / ORD-EA7F0B95-000003, total 1650 (subtotal 1590 = live hoodie price), fee 60 zone/inside_dhaka (merchant-zone fallback default; fee_source=zone stored), receipt issued (41pMfYtN…)
- Live double-submit replay (same Idempotency-Key + payload) → SAME order id returned, order count unchanged — duplicate protection proven in production, not just integration
- Events POST → 202; storefront_view + storefront_add_to_cart landed at 19:17:37Z tagged campaign_ref=live-night-1203, session-bound and shop-bound server-side
- Zero backend error lines
- Campaign verdict: CAMPAIGN_ATTRIBUTION_VERIFIED (live) — closes the last optional evidence leg; only FD-3 (real FB in-app browser device pass) remains recommended
- Housekeeping: ORD-…-000003 is a synthetic test order ("Campaign Probe", 01799999997) in the Review Store workspace — cancel via the normal merchant flow or keep as the attribution demo row

Final: COMMERCE_OS_READY_FOR_FOUNDER_ACCEPTANCE: PASS (all legs live-observed)
