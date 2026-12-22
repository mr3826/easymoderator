# 09 — Deployment Receipt — Mission 02-R remediation and M02 default-off release

Sanitized receipt for the Mission 02 dependency-security recovery and the
subsequent controlled release of Mission 02 under ADR-0017. No credentials,
tokens, customer data, or provider identifiers are recorded here.

## 1. Remediation (PR #430)

- **Branch:** `fix/mobile-dependency-security-20261221`
- **Merged:** 2026-12-21T23:46:28Z, squash commit
  `d1c323e6e8029c1c1404c065d7198adac0e60617`
- **Diff:** `EasyMod-mobile/package.json`, `EasyMod-mobile/package-lock.json`,
  `EasyMod-mobile/jest.config.js` only. No app code, native config, auth,
  signing, Meta onboarding, or audit-policy changes.
- **Root cause:** newly published advisories against the unchanged mobile
  lockfile, including overrides pinned at `node-forge@1.4.3` and
  `minimatch@11.0.8`. `origin/main` and PR #429 failed audit identically.
- **Remediation:** `cross-spawn@7.1.2`, `css-what@8.1.0` (override),
  `minimatch@11.0.21`, `node-forge@1.4.5`, `parse5@8.1.1`, `plist@5.2.2`,
  `semver@6.3.2`/`7.8.6`, `terser@5.51.4`, `ws@7.5.16`/`8.23.4`.
- **Hosted checks on exact head `6e108a5b`:** Mobile CI success (install,
  typecheck, lint, unit tests, backend contract, isolation, protected paths,
  Android export with source maps, mobile audit policy), Security Scan success,
  CI/CD success. Local clean `npm ci` also passed audit 0 findings, typecheck,
  lint, and 35 suites / 301 tests.
- **Native mobile validation (run `50928441009`, source `d1c323e6`):** signed
  Android production and preview builds passed; production fresh-runner runtime
  proof passed; preview fresh-runner runtime proof was cancelled at its timeout
  and remains unverified; the aggregate Mobile Release gate failed because of
  that cancelled preview proof.

## 2. Mission 02 recovery (PR #429)

- **PR head after main merge:** `1f3feeff0213e2c27405ea79be2e8652e93b38eb`
  (merged `d1c323e6` into the Mission 02 branch, preserving all 68 Mission 02
  files and the remediation).
- **Checks on exact head:** Mobile CI success (including fresh mobile dependency
  audit), Security Scan, Meta-shaped E2E, Backend integration, frontend
  Playwright, Quality fast, Docker build validation, Deployment configuration dry
  run, Growth OS gates, and PR Merge Gate all succeeded; opt-in native/E2E lanes
  remained skipped.
- **Protected merge:** 2026-12-22T00:04:57Z, squash commit
  `456faeb6bd4adbcfd99556749548e7416d849391`.

## 3. Publish and qualification (main push)

- **Run:** `50931441192` (`Release / Production`, push of `456faeb6`): overall
  success; all verification lanes, `Build & publish immutable images`, and
  `Record candidate qualification` succeeded.
- **Candidate digests (from build log):**
  - backend: `sha256:5f7d446063c461b089822d838e9eb23a80933b1531aa808e14d995d62e1ff3df`
  - frontend: `sha256:6ea97fbe8c40db20e7688d0214db162b9d2113089c6d5c491282c8e3620f2aff`
- **Security Scan run** `50931441094` for `456faeb6`: success.

## 4. Release window (ADR-0017 two-stage)

- **Owner / window:** `meta-m02-window` / `456faeb6bd4a`.
- **Planner:** `release-window-plan.js --claim-lease` emitted zero blockers;
  candidate arm64/revision labels matched, floor reader-only and ancestor,
  incumbent readable/aligned, lease claimed and re-read. Lease released and
  absence re-verified after the window.
- **Gate:** `PRODUCTION_DEPLOY_ENABLED` armed true only for the window; disarmed
  to `false` with effective-state read-back at 2026-12-22T00:52:07Z.
- **Stage 1 restore-floor run** `50934931189`: success; production restored to
  the qualified reader floor pair
  `sha256:5a308ae6597adbd6e2c68d2bd6c465055d34b167901993d208076cfbc66b5fbb` /
  `sha256:9f1262d5c3dab6e40ab4a92fd0cce9bfca3ba141b5263e4966e2cf9c5ff61213`;
  host verified on floor and `/health/ready` 200.
- **Stage 2 paired promotion run** `50936206363`: success; `Production deploy +
  verification` job success; production now runs candidate digests above.
- **Rollback anchor:** the qualified floor pair above, restored successfully in
  Stage 1 of this window.

## 5. Post-deploy verification (non-mutating)

- `/version`: `gitSha=456faeb6bd4adbcfd99556749548e7416d849391`, migrations
  `count=92`, latest unchanged.
- `/health/ready`: HTTP 200, database and Redis connected, commit `456faeb6`.
- Host containers: backend and worker both
  `sha256:5f7d4460…` revision `456faeb6`; frontend `sha256:6ea97fbe…` revision
  `456faeb6`.
- **Effective capability gates (backend container env and rendered `.env.prod`):**
  `META_PORTFOLIO_DISCOVERY_ENABLED=false`,
  `META_HISTORY_PREVIEW_ENABLED=false`, `META_LOGIN_CONFIG_ID_PORTFOLIO` empty.
  Standard `META_LOGIN_CONFIG_ID` preserved (raw provider config ID redacted in this 2026-12-22 correction; not repeated here);
  `META_ECHO_COEXISTENCE_ENABLED=true`, `MOBILE_API_ENABLED=true` preserved.
- Ordinary app root HTTP 200; capabilities endpoint remains behind auth (401
  unauthenticated).

## 6. Status ceiling

`M02_DEPLOYED_GATES_OFF`

- Both new M02 capabilities remain OFF in production.
- Ordinary Page connection remains on the existing three-permission baseline;
  live Meta consent/provider behavior remains UNVERIFIED.
- `pages_read_engagement` remains on HOLD; no permissions were activated, no
  AUTO mode enabled, no merchants connected, no App Review submitted, no TestApp
  registered against production origins, and no founder UAT performed.
- The M02 TestApp scenario matrix in `05-testapp-readiness.md` remains NOT RUN.

---

## 2026-12-22 reconciliation note (historical receipt preserved)

- This file and [06-deployment-receipt.md](06-deployment-receipt.md) and [08-feature-register-update.md](08-feature-register-update.md) are historical dated records. 06 (NOT DEPLOYED) is superseded by this deployed receipt (456faeb6); 08's M02_DRAFT_BLOCKED status ceiling is superseded by M02_DEPLOYED_GATES_OFF here and by the status vocabulary in [pilot engineering readiness](../pilot-engineering-readiness-20261222/README.md).
- Raw provider login-config identifier was redacted in this current working copy without rewriting Git history; the value is intentionally not repeated.
- PR #430's backend contract job was skipped on #430 itself and passed on the updated #429; #429/#430 merged as recorded above. The #430 mobile preview runtime proof was cancelled at its 35-minute timeout (run 50928441009; artifact candidate retained until 2026-12-25T00:06:49Z). A bounded/instrumented harness fix merged as #435 (`3a6e5588`), triggering Mobile Release run `51149097119`: attempt 1 preview runtime proof failed with `ADB_TIMEOUT stage=install` (bounded at 180s; emulator responsive); attempt 2 rerun of failed jobs passed preview + production + Mobile Release Gate (run conclusion success). This is recorded as "recovered on rerun, original cause undetermined" in [Android runtime proof](../pilot-engineering-readiness-20261222/02-android-runtime-proof.md).
- Status terms separated: code deployment (456faeb6, verified by public version/ready probes: 92 migrations, PostgreSQL/Redis connected); effective production gates (documented OFF above; public endpoints cannot verify private flags; repo-level Actions variables absent; live effective values UNKNOWN from this session); provider verification (live Meta T-01–T-11 NOT RUN/UNVERIFIED — see [TestApp isolation checklist](10-testapp-isolation-checklist.md)); mobile artifact readiness (see Android runtime proof); commercial acceptance (founder UAT DEFERRED, no PILOT_GO).
