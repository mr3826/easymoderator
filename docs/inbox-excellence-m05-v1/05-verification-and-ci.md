# M05 — Verification & CI Evidence

## Automated Verification Suites (Pre-PR Baseline on `feat/inbox-excellence-m05-20261218`)

| Suite | Scope / Highlights | Result |
|---|---|---|
| **Backend Jest Unit Suites** | `m05-inbox-excellence.test.js`, `m05-inbox-workflows.test.js`, `intent-stage2-rules.test.js` (158 tests), `conversation.routes.test.js`, `inbox-needs-reply.service.test.js`, `inbox-actions.service.test.js`, `conversation.draft-approve-surface.test.js`, `conversation.draft-send.controller.test.js`, `storefront.service.test.js`, `mobile-inbox.controller.test.js`, et al. | **43/43 suites PASSED** |
| **Backend Security Suites** | `conversation-sse.security.test.js`, `voice-processing.limits.test.js`, `route-perimeter.test.js`, `ai-mutation-boundary.security.test.js`, `ai-read-action-tenant.security.test.js`, `pilot-intelligence-boundary.security.test.js`, `MetaMessengerProvider.test.js`, `meta-compliance.service.test.js` | **8/8 suites (181/181 tests) PASSED** |
| **Real PostgreSQL + Redis Integration** | Isolated `m05it-postgres-1:54335` & `m05it-redis-1:56385` (torn down after run; `m08it-*` untouched): `m05-inbox-integration.integration.test.js` (4/4), `storefront-commerce.integration.test.js`, `conversation.product-card.integration.test.js`, `mobile-inbox-contract.integration.test.js`, `conversation.attachment-durability.integration.test.js` | **5/5 suites (33/33 tests) PASSED** |
| **Backend Test Discovery** | `node scripts/check-test-discovery.js` (`unit` 519, `integration` 57, `meta-e2e` 6, `quarantine` 2, `curated security` 61/61 covered; 3 new M05 test files flagged only as `UNTRACKED` prior to commit, re-verified post-commit) | **PASS post-commit** |
| **Frontend Vitest Suites** | `UnifiedInbox.test.tsx` (76/76), `UnifiedInboxGuardrails.test.tsx` (7/7), `translation-coverage.test.ts` (100% EN/BN AST parity), `M05InboxExcellence.test.tsx` (3/3), `StorefrontBuyer.test.tsx`, `useInboxSSE.test.ts`, `ActionQueuePanel.test.tsx`, et al. | **14/14 files (185/185 tests) PASSED** |
| **Frontend Production Bundle** | `npm run build --workspace=easymod-frontend` (`UnifiedInbox` chunk `152.03 kB` / `39.82 kB` gzip) | **PASS (exit 0)** |
| **Playwright Browser E2E (CI-gated specs)** | Isolated port `5186`: `ai-reply-mode.spec.ts` (11/11), `inbox-guardrails.spec.ts` (12/12), `inbox-order-continuity.spec.ts` (5/5), `shared-inbox.spec.ts`, `commerce-os-storefront.spec.ts` (5/5), `customer-intelligence.spec.ts` (13/13) | **6/6 specs PASSED** |
| **Native Mobile Contract Suites** | `EasyMod-mobile`: `schemas.test.ts`, `ConversationScreen.test.tsx`, `InboxScreen.test.tsx` | **3/3 suites (16/16 tests) PASSED** |
| **UI Capture & Axe-Core Audit** | Isolated port `5187` (`captures/01..05*.png`, `axe-and-overflow-report.json`) | **5/5 views, `0px` overflow, `0` critical/serious axe** |

*(Note: `pilot-plus.spec.ts` is not part of the CI-gated Playwright list in `.github/workflows/ci-cd.yml` and carries pre-existing stale locators on `/orders`, outside M05 scope.)*

## Post-Rebase Compatibility & PR CI Qualification

- Post-rebase verification against latest `origin/main` (including M08 PR `#402`/`#403`), PR number, exact PR head SHA, and GitHub Actions check runs are recorded in [`07-deployment-receipt.md`](./07-deployment-receipt.md) upon completion of Step 8a/8b.
