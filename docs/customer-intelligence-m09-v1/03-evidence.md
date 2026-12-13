# M09 — Validation Evidence (local lanes, 2026-12-13 session, branch `c6423c84`)

Host: Windows / Node v25.6.1 (pre-existing grounding-boundary caveats apply; CI on Node 20 /
Linux is authoritative for the exact head). Backend suites via jest; integration on a
disposable docker PG16 + Redis7 stack with unique loopback ports (ephemeral pair chosen at
start; teardown after the run — M12 env pattern).

## Unit lanes (targeted)
- `jest src/modules/customer-intelligence src/modules/customer src/modules/rto-shield
  src/modules/order-confidence src/modules/delivery/__tests__ --coverage=false --runInBand`
  → **36 suites / 378 tests PASS** (72 s). Includes the new `opportunity-summary.test.js`
  9/9 and existing shared-classifier/network/rto pins.

## Real-PostgreSQL integration (targeted, disposable stack)
- All migrations applied to empty DB (`20261212_001_storefront_receipt_capability` = latest,
  count 88) before the run (schema-compatibility proof).
- **6 suites / 97 tests PASS**: `customer-intelligence` (incl. the new M09 block: real-PG
  lead→delivery chain, dispatched-cancel on real rows, cross-shop isolation, flag-off 409 +
  `/status` + 401 wall), `mwv1-increment2`, `order-confidence`, `storefront-capability`,
  `storefront-commerce` (continuity pins), `delivered-order-billing`.
- `storefront-burst` deliberately NOT re-run locally (M12 disclosure pattern — heavy burst;
  CI runs the full integration lane on the exact head).
- Teardown `down --volumes --remove-orphans` clean (exit 0).

## Full backend unit gate
- `npm test --workspace=easymod-backend` → **502 suites: 500 PASS / 2 FAIL, 7408 tests:
  7403 PASS / 2 skipped / 3 FAIL**. All 3 failures classified, each green in isolated
  re-run:
  1. `test-discovery` (2 cases) — raced the author's own commit: the lane started while
     `opportunity-summary.test.js` was untracked; isolated re-run post-commit **26/26 PASS**,
     `check-test-discovery.js` "every tracked test has exactly one execution home".
  2. `order-session-standalone.steps` › "appends the invoice to the confirmation message" —
     timing-sensitive under three concurrent lanes; isolated **162/162 PASS** (6.2 s).
     No order-session code in this diff.

## Frontend
- `tsc --noEmit` → only `OrderRow.tsx` TS6133 (`orderChannelLabel`) — **pre-existing on the
  base**, recorded in M12 (`06-feature-register-update.md` known deferrals); untouched here.
- `vitest run --pool=threads src/app/components/customers src/api/domains` →
  **22 files / 239 tests PASS** (Customer360, CustomersGuardrails, numerals,
  customer-intelligence domain).
- Build/Playwright: **receipt reuse (proportionality, no repeats)** — `git diff
  169527c0..HEAD -- EasyMod-frontend` is EMPTY: the FE tree is byte-identical to the tree
  M12 fully certified (full `test:unit` + production build + 245-spec CI-equivalent lane +
  4/4 storefront + 22/22 shell e2e, receipts in `docs/storefront-excellence-v1/03`). CI
  `Quality fast` + frontend Playwright still run on the exact M09 head (required lanes under
  `PR Merge Gate`).
- Same rationale for `test:meta:e2e`: no Meta/AI-send surface in this diff; the CI lane runs
  on the exact SHA; M09 adds zero send paths (ADR-0008 posture untouched).

## Gates
- `git diff --check` clean; `pr-docs-check.js` OK on all 7 changed .md files;
  `verify-claims` PASSED (8/8); `check-test-discovery.js` clean.
- No workflow/guard/source files touched outside `customer-intelligence/opportunity.service.js`
  + its two test files + contract/doc records.

## CI (to complete on the exact head)
- Required contexts on exact SHA: `PR Merge Gate` + `Security Scan` green before merge.
