# M08 — 07 Founder URLs, UAT, Register Update, Limitations, Verdict

## Founder URLs

- PR-1 backend: https://github.com/mr3826/easymoderator/pull/401
- PR-2 surfaces: https://github.com/mr3826/easymoderator/pull/402
- Test-only e2e stabilization: https://github.com/mr3826/easymoderator/pull/403
- Final main: https://github.com/mr3826/easymoderator/commit/b56b418ecc2f1ff8ee99d227aef559da610fd40a
- Final paired promotion: https://github.com/mr3826/easymoderator/actions/runs/50382711113
- Authenticated runtime proof: https://github.com/mr3826/easymoderator/actions/runs/50389040584
- Deployment gate state: `PRODUCTION_DEPLOY_ENABLED=false`

## UAT Checklist

### Merchant web

- [x] Orders list shows server page and honest total; no stale "API has no total" claim.
- [x] Bengali language shows Bangla labels, Bengali digits, and localized row quantities.
- [x] Server export downloads CSV; owner/admin gate and truncation disclosure are wired.
- [x] Returns panel distinguishes approval from physical receipt; actions are role-gated.
- [x] Order detail shows purchase-time variant snapshot and durable activity.
- [x] Amendment editor is offered only for pre-dispatch unpaid orders; server remains authoritative.

### Mobile

- [x] Manual and draft order flows select catalog products and variants.
- [x] Out-of-stock products/variants are inert; picker failure and empty catalog are distinct.
- [x] Mobile payload includes product_id, variant_id, and delivery_address.
- [x] Per-form-session idempotency key survives retries.
- [x] Mobile unit suite and TypeScript pass.

### Authenticated runtime

- [x] Exact SHA and readiness are verified in production.
- [x] Anonymous, forged-token, CSRF, native-write, and native-route walls pass.
- [ ] Designated merchant sign-in for mutation UAT: blocked by HTTP 401 from the configured proof identity. Repair `META_REVIEW_MERCHANT_PASSWORD` or the designated merchant account, then rerun `mobile-production-proof.yml` with the same SHA before treating authenticated order mutation as production-proven.

## Register Update Proposal

| Register | Final disposition |
|---|---|
| `order.fromchat` | Keep `implemented; production order has never occurred` until the designated proof identity is repaired and a controlled chat-originated order is created/verified. |
| ORD-01…ORD-23 | Implemented and evidence-backed by unit/integration/FE/MOB/E2E receipts. |
| ORD-24 | Production SHA deployed and readiness-backed; authenticated mutation UAT is partial pending credential repair. |
| D11 | PIN / closed by M12 in-tree assertion. |
| D19 handoff race | LIMIT: M12 atomic increment; soft-cap overshoot remains bounded. |
| D7 partial_returned per-line restock | LIMIT: courier webhook lacks line-level returned quantities; initiation is reachable for delivered-then-cancelled orders, but per-line quantity evidence remains a follow-up. |
| Minor-3 mobile direct-confirm invoice parity | LIMIT: mobile direct `confirmed` creation remains a pre-existing path divergence; use the canonical confirm endpoint for invoice creation. |
| Minor-11 audit-log cap | LIMIT: reads cap at 200; metadata audit-log compaction is a follow-up. |
| Minor-18 server error localization | LIMIT: server-authored AppError messages remain English under Bangla; API-wide error-code localization is a separate contract. |

## Final Verdict

**SHIP / PROTECTED DEPLOY COMPLETE — WITH ONE EXPLICIT RUNTIME LIMITATION.**

The order core, inventory truth, lifecycle, returns, mobile contract, merchant
workspace, migrations, exact-SHA promotion, readiness, and negative authorization
boundaries are implemented and independently reviewed. The production runtime
reports the exact final SHA and connected PostgreSQL/Redis dependencies. The only
unfinished evidence is authenticated synthetic mutation UAT because the designated
production proof identity returned 401; no claim is made that this receipt proves
those mutations until that credential/account issue is repaired and the proof is
rerun.
