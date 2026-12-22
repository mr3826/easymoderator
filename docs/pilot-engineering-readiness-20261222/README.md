# EasyModerator — Pilot engineering readiness receipt (Mission 02-R)

Checked at: 2026-12-22 20:10 UTC / 2026-12-23 02:10 Asia-Dhaka
Mission start `origin/main`: `f6c2df59ad244ccca9ce67840d35a5d0ec3f585a`
Main after authorized PRs: `87ea1d11275d21787fd2c6b9a0de130a066024a2` (then this docs PR)

## Verdict

| Field | Value |
|---|---|
| Overall engineering verdict | **COMPLETE** for authorized engineering scope (A/B/D done; C offline/local done with live TestApp work explicitly NOT RUN and outside default scope) |
| Production | **UNCHANGED** — `/api/version` and `/health/ready` still report `456faeb6bd4adbcfd99556749548e7416d849391`, 92 migrations, PostgreSQL/Redis connected; no server deployment performed |
| Mobile Release Gate | **PASS** — run `51149097119` attempt 2 (run conclusion success) |
| Preview proof | **PASS** on attempt 2, source `3a6e5588b2418ae9f699f6ef7b1353c86a21f133`; `tech.easymod.merchant.preview` v1.0.0 (1786), install/cold launch/force-stop/relaunch, login visible, live pid, 0 crash; **"recovered on rerun, original cause undetermined"** |
| Production proof | **PASS** on attempt 1 and retained in attempt 2, same source `3a6e5588…`; `tech.easymod.merchant` v1.0.0 (1786), install/cold launch/relaunch, login visible, live pid, 0 crash |
| Backend quarantine | Before: 2 suites / ceiling 2 (25 failed + 5 passed chatbot; payment import failure with 8 unexercised) → After: **0 suites / ceiling 0**; replaced coverage in required unit + integration lanes |
| Meta synthetic | **PASSED** — offline preflight positive/negative fixtures + 17 suites / 376 tests in `test:security:meta-pages`; stale/replayed state, tenant mismatch, wrong callback/origin, missing evidence all fail closed before provider call |
| Meta live | **NOT RUN** — no TestApp registered/provisioned, no credentials copied, no production origins registered, no live Graph calls |
| Production gates | **Documented OFF** in `09-deployment-receipt-m02r.md`; repo-level Actions variables absent (404); effective private runtime flags **UNKNOWN** (public endpoints cannot verify) |
| Founder UAT | **DEFERRED** |
| Pilot decision | **RESERVED FOR FOUNDER** — no `PILOT_GO` declared |

## 1. What changed for merchants and what stayed unchanged

- **Merchants:** no production runtime behavior changed by this mission. No deployment, no flag flip, no permission change, no merchant onboarding, no payment/order/billing/settlement/AUTO policy change, no Play/App Store publication.
- **Unchanged:** production deployment `456faeb6`, both M02 gates off/empty portfolio config (documented), baseline Meta permissions (`pages_show_list`, `pages_messaging`, `pages_manage_metadata`), `business_management` opt-in only, `pages_read_engagement` HOLD, mobile package IDs/signing identity/all-ABI builds/candidate verification.
- **Changed in repository (merged):**
  - #435: Android runtime-proof harness bounded + instrumented + fake-ADB tests.
  - #436: quarantined chatbot/payment coverage migrated to required unit/integration lanes; quarantine emptied; discovery self-tests.
  - #437: offline Meta TestApp isolation preflight + placeholder-only fixtures + synthetic OAuth fail-closed tests.
  - Docs PR (this branch): receipt reconciliation, raw provider ID redaction in 09 (no history rewrite), isolation checklist/T-01–T-11 matrix, proposed feature-register delta.

## 2. Branches, SHAs, PRs, runs

| PR | Branch | Head SHA tested | Merge SHA | Key hosted evidence |
|---|---|---|---|---|
| #435 | `fix/pilot-android-runtime-proof-20261222` | `a8f29991f7351c6146cd91bd579d979cb724dcd3` | `3a6e5588b2418ae9f699f6ef7b1353c86a21f133` | Mobile CI pass, PR Merge Gate pass, Security Scan pass, isolation/protected paths/audit pass |
| #436 | `fix/pilot-backend-quarantine-20261222` | `38ee1212bf656aa41059d26b738d31a3e4e0ef69` (after updating with #435) | `96bed2be32103fd916e1fcd5a5fe6050ed9b0316` | Quality fast pass (4m35s), Backend integration pass (6m26s), Meta-shaped E2E pass (2m50s), Security Scan pass, PR Merge Gate pass |
| #437 | `fix/pilot-meta-isolation-20261222` | `c9b4168925d6f616da80007306df2cf5dc4e4260` (after updating with #435/#436) | `87ea1d11275d21787fd2c6b9a0de130a066024a2` | Quality fast pass (4m54s), Backend integration pass (4m58s), Meta-shaped E2E pass (2m17s), Deployment config dry run pass, Security Scan pass, PR Merge Gate pass |
| Docs | `docs/pilot-readiness-receipt-20261222` | this branch | post-review merge SHA recorded by GitHub | PR Merge Gate / Security Scan expected on docs-only change |

- Mobile Release run `51149097119` (push on `3a6e5588`, event `push`): attempt 1 failure; **attempt 2 success**; run URL https://github.com/mr3826/easymoderator/actions/runs/51149097119.
- Main push verification run for `87ea1d11`: `Release / Production` run `51156919829` (verification jobs only; no deploy inputs/approval; production unchanged). No runtime promotion was authorized or attempted.
- `#431` and other dependabot PRs were left untouched/not taken over. No dependency remediation reopened.

## 3. Android stage evidence, confidence, provenance

See [02-android-runtime-proof.md](02-android-runtime-proof.md). Summary:

- Historical run `50928441009` (source `d1c323e6`): both builds passed; production proof passed; preview proof cancelled at 35-minute job timeout with no stage output. Cause could not be identified because the old script used unbounded synchronous `execFileSync` with no markers.
- #435 added explicit serial targeting, per-command timeouts + SIGKILL, 12-minute overall budget, 60s bounded diagnostics, stale-UI rejection, PNG preservation, failure taxonomy, synchronous timing markers, and 6 fake-ADB tests (stalled subprocess termination, failed install, stale XML, missing process, crash, successful relaunch).
- New run `51149097119` attempt 1 on corrected merged source `3a6e5588` (fresh signed candidates, version 1786): production proof passed; preview proof **failed** precisely at `ADB_TIMEOUT stage=install` after 180s (emulator responsive to all diagnostics; launcher visible; no crash; PackageManager shell response broke only when adb was killed). Failure diagnostics artifact uploaded.
- Attempt 2 (authorized rerun of failed jobs on retained verified candidates): preview proof **passed** in +7.935s; production proof retained success; Mobile Release Gate **passed**. Both proofs show `INSTALL=PASS`, `COLD_LAUNCH=PASS`, `RELAUNCH=PASS`, `LOGIN_SCREEN=VISIBLE`, `CRASHES=0`, live pid, serial `emulator-5554`, API 24 x86, version 1.0.0 (1786).
- **Label:** observed (logs/artifacts), independently reproduced locally via fake-ADB tests; diagnosis confidence high for stage (`install` timeout), **undetermined** for root cause (recovered on rerun). Not generalized to iOS, physical devices, or Maestro (separate unverified/opt-in surfaces; opt-in Android lanes skipped on these PRs).

## 4. Backend test map, discovery reconciliation, residual debt

See [01-backend-quarantine-reconciliation.md](01-backend-quarantine-reconciliation.md) for full 30-case chatbot + 8-case payment map.

- Quarantine: `2 entries / ceiling 2` → `0 entries / ceiling 0`; `npm run test:quarantine` prints `0 quarantined` exit 0 without invoking Jest; nonempty path still runs exact files and propagates failure (unit-tested); discovery script handles empty quarantine, tests zero/nonzero paths, orphan, duplicate home, untracked, accidental exclusion, ceiling/undocumented/stale entries.
- Discovery on committed backend head: 606 tracked test files, 606 homes, 606 coverage-counted, 0 quarantined; staged new files/removals verified and clean-checkout rerun performed from commit.
- New unit tests: 22 across 4 new files (processNewIntent signature/scope 5; FAQ/RAG/cache 10; Bangla/Banglish variant regression 4; knowledge auth boundary 3); updated discovery suite 37 tests (11 new).
- New integration tests: 5 scenarios in `merchant-payment-scenarios.integration.test.js`, real JWT/routes/Postgres/Redis, synthetic fixtures only; old destructive `sequelize.sync({force:true})` file deleted and never executed.
- Verification: local full backend unit `540/540 suites passed; 7955 passed, 2 pre-existing skipped, 7957 total` (316.9s); local integration 5/5 on disposable Docker PostgreSQL/Redis (torn down); hosted #436 lanes all passed. Local standalone `test:security` on Windows was abandoned due open-handle/log noise; hosted Security Scan + full Quality fast cover the same tests (disclosed).
- Residual debt: legacy HTTP validation cases (missing shop_id/invalid platform/>4000/empty message) from unmounted `/api/ai-chatbot/process` are retired with no replacement endpoint; root `/health` handler lacks a dedicated unit test; explicit Bangla-script `শার্টটার দাম কত?` does not replace a jeans context (`EXPLICIT_PRODUCT_REFERENCE` lacks `শার্ট`; Banglish/English switch works) — not changed to avoid ungated product behavior change. Hosted backend integration log for "0 quarantined" line to be attached from run 51148608564 attempt 2/main run (see evidence archive).

## 5. Meta isolation matrix, T-01–T-11, cleanup

See [10-testapp-isolation-checklist.md](../meta-portfolio-onboarding-20261221/10-testapp-isolation-checklist.md) for the 20-item checklist (actual statuses verified/absent/conflicting/unknown with closing evidence) and full T-01–T-11 table (synthetic + live verdicts, Graph version, call/duration bounds, evidence, cleanup).

- Local synthetic: PASS (preflight positive exit 0, shared-production/missing-evidence/wrong-callback exit 1; no network; no secrets/IDs echoed; 17 suites/376 tests).
- Live: NOT RUN; all checklist live items absent/unknown; no test event reached production worker/merchant because no live TestApp exists; M2-06 runtime negative control identified as missing.
- Known gaps recorded: T-04 transient `/me/businesses` status mismatch (PARTIAL vs UNAVAILABLE), history local-Customer requirement, malformed-200 empty-shape risk, no M2-06 static/runtime side-effect proof, OAuth callback raw IDs vs sign-off wording, Redis DB-mapping/session/queue audit findings.
- Cleanup: local disposable Docker project `easymod-pilot-it` removed (`down -v`: containers/network removed); no TestApp assets created; no credentials revoked (none used/created).

## 6. Review type, findings, fixes, scanners, unavailable checks

- Review type: **self-review** (no independent reviewer available; no GitHub review submitted). Whole diffs, lockfiles/generated files/staged paths, whitespace (`git diff --check`), secret/token scans, isolation guard, protected paths, dependency audit, verify-claims and Meta security lanes were checked locally and by required hosted workflows.
- Findings fixed pre-merge: Android missing `-i` stale XML risk (delete-before-dump), unbounded adb calls/timeouts/markers, pidof non-zero misclassification, fake-ADB stall test; backend check-discovery empty-quarantine false positive, quarantine runner non-empty failure propagation, knowledge auth boundary; Meta forbidden-key false positive on checklist `credentials`, callback classification, missing-evidence code precision.
- Unavailable/not run: live Meta provider/TestApp credentials, real device APK install, iOS build/runtime, Maestro E2E, paid infrastructure, founder UAT. No unavailable tool claimed.

## 7. Deployment decision, rollback/cleanup

- **No server deployment**; production stayed `456faeb6` (observed before and after). No production lease acquired, no flags armed, no temporary credentials created, no rollback needed.
- Merged test/tooling/mobile-harness changes trigger build/verification workflows but not promotion (deploy job requires explicit dispatch inputs, `DEPLOY-<sha>`, `PRODUCTION_DEPLOY_ENABLED=true` and production environment approval; none used).
- Worktrees preserved original dirty checkout untouched; disposable test containers removed.

## 8. Remaining blockers / handoffs (ranked)

1. **Live Meta TestApp isolation + T-01–T-11 (owner: founder/operator).** Provision dedicated non-prod DNS/TLS, web/API hosts, PostgreSQL/Redis/queues/workers/storage, TestApp identity/Login Configurations/credentials via secret manager, then run `meta-testapp-isolation-preflight.js --mode live` and T-01–T-11; close M2-06 negative control and recorded gaps. Consequence of waiting: provider/portfolio/history features remain unverified for live use.
2. **Founder UAT + pilot decision (owner: founder).** Deferred/reserved; no `PILOT_GO`.
3. **Residual product/coverage decisions (owner: product/engineering):** T-04 status mapping, history local-customer fallback/malformed-200 handling, Bangla-script explicit product switch, root `/health` unit test, legacy HTTP validator retirement documentation. Smallest next action: confirm whether these are intended contracts before changing behavior.
4. **Mobile surfaces outside Android emulator proof (owner: QA/mobile):** real-device APK, iOS, Maestro opt-in evidence; smallest next action: run opt-in Android Maestro/release lanes when funded/needed.

## 9. Actions not performed / founder-only decisions

Not performed: production deploy/rollback/lease/flag arming; Play/App Store upload; Meta TestApp registration/DNS/TLS changes/App Review/permission dashboard changes/live messages/real merchant onboarding; credential copy or injection; dependency upgrades (#431 and dependabot untouched); Growth OS work; Expo migration; founder UAT; `PILOT_GO` declaration; global settings changes; force-push/reset/stash of others' work.
