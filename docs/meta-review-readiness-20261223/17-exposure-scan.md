# 17 — Repository exposure scan (tree and git history)

**Date:** 2026-12-24. **Scope:** tracked working tree at branch head (`a4e10784` baseline plus this PR's docs/commits) and **all history reachable from all refs** (2,361 commits, ~4,040 tracked files at baseline). **Mode:** read-only; no git history was rewritten. **No secret, credential or personal-data value is reproduced in this file or in the PR** — only file and line references and categories, as required.

## Method

- Scanned every tracked text file in the tree and every added line in `git log --all -p -U0 --no-renames --text` for: private keys, AWS access keys, GitHub tokens, Slack tokens, Stripe live keys, OpenAI-style keys, Google API keys, Meta long-lived access tokens, JWTs, credentialed database/HTTP URLs, hardcoded password/secret assignments, email addresses and Bangladesh phone-number patterns.
- Scanned committed binary/artifact files by extension and by history blob (including a historical SQLite file).
- Output was restricted by the scanner to `source, file, line, rule`; matched values were never printed. Historical line numbers are the line in the version where the line was added.
- Triage: matches in test files/scripts with obvious synthetic values and scanner-pattern source files were reviewed by surrounding context (with values masked) and classified below.

## Result summary

- **No live production secret was found in the current tree or history**: no real private key, AWS key, GitHub/Slack/Stripe/OpenAI/Google key, Meta access token, production JWT or production database credential was matched.
- High-signal rule hits for `private_key` and `aws_access_key` were **scanner pattern definitions** in `.windsurf/skills/senior-security/scripts/secret_scanner.py:165,174,183` and `.windsurf/skills/terraform-patterns/scripts/tf_security_scanner.py:28` (history): false positives.
- Most email/phone/credential-rule hits are **synthetic values in unit/e2e tests, fixtures and docs examples** (thousands of test phone numbers and hundreds of test emails). They were reviewed as synthetic and are not listed individually.
- The actionable findings below are **historical personal data**, **synthetic lab/default credentials committed in the public repo**, and **corporate email references**. They are mapped to founder handoff step 8 (repo visibility decision) and step 7 (credential rotation).

## Actionable findings (file and line only; values omitted)

### Historical personal data / possible customer or account data

| Source | File:line | Category | Note |
|---|---|---|---|
| history (commits `6b3679397a4d`, `ac2a07718db4`) | `Caddyfile:9` | personal email address (free-mail domain) | Removed from current tree; current `Caddyfile:16` uses `{$ACME_EMAIL}` from environment. Remains in git history. |
| history (e.g. commit `b9adb3fd1cfe`; file existed in 6 commits through `2fbfe2a5`) | `database.sqlite:29` (binary artifact; line is approximate from text patch) | emails + phone numbers in a committed SQLite database | Blob contains ~9 email-shaped strings and ~5 Bangladesh phone-shaped strings. Removed from current tree; remains in history. Do not treat as production data without review, but treat as potentially personal data exposure. |
| tree | `EasyMod-backend/src/database/seed.js:12,31` | default founder email on a free-mail domain | Hardcoded development seed default. |
| tree | `docs/growth-os/EXECUTION_STATE.md:1016,1057` | corporate email addresses (`easymod.tech`) | Internal account references in execution notes. |
| tree | `EasyMod-backend/monitoring/dashboard-config.json:265` | corporate email address (`easymod.tech`) | Monitoring contact. |
| tree | `EasyMod-backend/src/modules/product/PRODUCT_MODULE_DOCUMENTATION.md:483,484,485` | example email addresses (`easymod.com`) | Documentation examples; verify they are not real mailboxes. |

### Committed credentials (synthetic/lab/dev; rotate or replace with environment secrets)

| Source | File:line | Category | Note |
|---|---|---|---|
| tree | `EasyMod-backend/src/database/seed.js:13,32` | default seed password | Hardcoded fallback for the development seed account; must never be relied on outside local dev. |
| tree | `docs/pilot-plus-v1/10-founder-handoff.md:30,31` | lab account password in docs | Synthetic localhost lab credential; rotate/replace if the lab account still exists. |
| tree | `docs/merchant-workspace-v1/increment-2/11-founder-handoff.md:67,68` | same lab account password in docs | Same synthetic lab credential. |
| tree | `EasyMod-backend/scripts/pilotplus-seed-lab.js:22` | hardcoded lab password constant | Same lab credential used by the seed script. |
| tree | `scripts/pilotplus-lab.ps1:82,85` | hardcoded lab password in harness script | Same lab credential. |
| tree | `EasyMod-frontend/tests/e2e/mwv1-live.spec.ts:27` | test account password | Synthetic lab/e2e credential. |
| tree | `EasyMod-frontend/tests/e2e/pilot-plus-walkthrough.spec.ts:19` | test account password | Synthetic lab/e2e credential. |
| tree | `EasyMod-backend/src/scripts/seed-admin.js:29` | default admin password fallback | Verify non-test environments always supply an explicit password. |
| tree | `EasyMod-backend/src/scripts/reset-admin-password.js:27` | default admin password fallback | Same. |
| tree | `EasyMod-backend/scripts/auth-perf-baseline.js:27,160` | perf-test password / credentials | Test-only script. |
| tree | `EasyMod-backend/scripts/validate-meta-compliance-postgres.js:811` | inline test app secret | Test-only compliance script; not a live app secret. |
| tree | `EasyMod-mobile/e2e/run-maestro.js:34,86,87,89,91,92,94,96,107` | e2e account credentials | Test-only flows. |
| tree | `scripts/run-growth-e2e.js:101,105,106,107,110` | e2e credentials | Test-only. |
| tree | `EasyMod-backend/scripts/product-experience/run-integration.js:216,217,218,219` | integration script credentials | Test-only. |
| tree | `EasyMod-backend/scripts/bd-eval/run-eval.js:99` | eval script credential | Test-only. |
| tree | `EasyMod-backend/src/scripts/seed-growth-e2e.js:30,31,32` | synthetic seed markers/password | Test-only. |
| tree | `docs/storefront-excellence-v1/artifacts/m12-test.env:5` | test Postgres password | Local disposable test DB only (3-character value). |
| tree | `EasyMod-frontend/API_REFERENCE.md:21,38`; `EasyMod-frontend/src/api/domains/auth.ts:25` | documentation example passwords | Example snippets; verify no real credential. |
| tree | `EASYMODERATOR_PLATFORM_AUDIT.md:473` | leaky test mock narrative | Mentions a historical test password in prose; no value reproduced here. |
| tree | `.github/workflows/mobile-ci.yml:232` | generated keystore password | Generated at runtime (`openssl rand`), not a committed secret. |
| history | `run-auth-tests.js:33,34,35` | test env placeholder secrets | Placeholder-like values in test script. |
| history | `test-manual-connect.ps1:1,13,25` | test script credentials | Placeholder-like test values. |
| history | `docs/superpowers/plans/2026-06-04-meta-oauth-app-review-hardening.md:404,417` | test snippet secret/token | Placeholder-like test snippet. |
| history | `.easymod/meta-app-review/test-user-credentials.md:17,36,47` | credential references only | Values stored in 1Password (not exposed in the file); no secret value present. |

## Triage / false positives

- **Test fixtures**: `bd_phone` (3,002 hits) and `email` (768 hits) are overwhelmingly synthetic test numbers/addresses in `__tests__`, `tests/`, `*.spec.ts`, seed/fixture scripts and accessibility artifacts; reviewed as non-real. Example top fixture locations: `EasyMod-backend/src/utils/validators/__tests__/phone.validator.test.js`, `EasyMod-backend/src/modules/storefront/__tests__/storefront-capability.integration.test.js`, `EasyMod-backend/src/modules/auth/__tests__/auth.test.js`, `EasyMod-backend/src/modules/channel-providers/__tests__/MetaMessengerProvider.test.js`.
- **Basic-auth URLs** (12 hits) are local test URLs with fixture credentials (`EasyMod-backend/scripts/__tests__/meta-readiness-preflight.test.js:52,60`; `EasyMod-backend/src/modules/growth-os/__tests__/growth-os.audit-sanitizer.test.js:32`; `EasyMod-extension/test/capture.test.js:168`; `EasyMod-growth/src/pages/CapturePage.test.tsx:124,246`).
- **JWT** (5 hits) is a fixture token in `EasyMod-backend/tests/features/voice-processing.test.js:126`.
- **Credentialed DB URLs** in `ci-cd.yml`, docs and tests are local/dev/example connection strings (`127.0.0.1`, `localhost`, placeholders) except the historical `database.sqlite` finding above.
- **Evidence docs** `docs/release-gate-validation-v1/p0b-live-readonly-evidence.md:131/132` and `docs/release-gate-validation-v1/p0b-steadfast-live-readonly.md:139` (history versions) use explicit ellipsis placeholders for `STEADFAST_API_KEY` — no value exposed.
- `EasyMod-backend/.easymod/meta-app-review/test-user-credentials.md` (history, commit `ec382e31b89c`) points to 1Password entries and explicitly says no live passwords/tokens are committed; the September review PDF itself is **not** in this repository (founder handoff step 7 still applies to it).

## Disposition

- No history rewrite was performed (per the task rules).
- No production secret or live credential is confirmed exposed by this scan. The synthetic lab password in docs/scripts and the seed/admin defaults should still be rotated/replaced or confirmed unused; the historical free-mail address and the historical SQLite blob are personal-data exposure candidates for the founder's visibility decision (`14-founder-handoff.md` steps 7–8).
- Re-run this scan after any repository visibility change or large history operation; the scan script was kept as a temporary local tool and is not committed with this report.
