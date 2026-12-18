# M08 — 03 UI Evidence

Fresh Playwright mock-only evidence for the Orders workspace and mobile catalog
picker. These artifacts are visual receipts, not production screenshots; all
production state is verified by the authenticated runtime receipt in 06.

## Artifacts

| File | Surface | Verified |
|---|---|---|
| `artifacts/01-orders-list-pagination-en.png` | English Orders workspace: filters, chips, truthful pagination footer | Page 1 of 3 · 47 results; Previous disabled; Next enabled |
| `artifacts/02-orders-export-toast-en.png` | Server export completion | Export downloaded toast; button exposes busy state |
| `artifacts/03-returns-panel-en.png` | Returns lifecycle panel | Pending approval shows Approve/Reject; Approved shows Mark received only |
| `artifacts/04-detail-amend-activity-en.png` | Detail | Purchase-time Size: L snapshot; amendment editor; activity section |
| `artifacts/05-orders-list-pagination-bn.png` | Bangla workspace | ৪৭ in chips/footer/currency and Bangla labels; stale pre-review capture was replaced after B-1/m-15 fixes |
| `artifacts/06-returns-panel-bn.png` | Bangla returns lifecycle | অনুমোদন / প্রত্যাখ্যান / পণ্য ফেরত পেয়েছি labels and lifecycle chips |
| `artifacts/07-returns-after-decision-en.png` | Post-decision return state | Received state removes action buttons |

## E2E pins

`tests/e2e/order-excellence-workspace.spec.ts` covers:

- Server `meta.total` is rendered rather than page length.
- `/api/order/export` is called and a download is produced.
- Returns panel approval/receive affordances and PATCH payload.
- Variant snapshot, amendment payload, activity feed.
- Bangla numerals after the real language toggle.

The existing `orders-guardrails.spec.ts` and `order-management.spec.ts` were
updated for the new activity/export contracts. Final verification: 30/30 order
workspace tests pass serially; a parallel cold-Vite run had one timeout-only
flake, so CI uses the existing warm server/project behavior and the workspace
login wait is 45 seconds.

## Mobile UI evidence

`ProductVariantPicker.tsx` is catalog-backed: search → product → variant,
with disabled out-of-stock rows, explicit retry on load failure, empty-catalog
copy, Bangla localization, and per-session idempotency. Mobile order suites
pass 35/35 files and 301/301 tests; mobile TypeScript reports zero errors.
