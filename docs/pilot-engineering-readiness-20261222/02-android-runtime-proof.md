# Android runtime proof — Mission Pilot Readiness (2026-12-22)

## Source identity

- Repo: `mr3826/easymoderator` (`origin` verified; no credentials in remote URL).
- Original `origin/main` at mission start: `f6c2df59ad244ccca9ce67840d35a5d0ec3f585a` (#432 docs/receipt).
- Production deployed SHA (public `/api/version` + `/health/ready` at 18:30 UTC): `456faeb6bd4adbcfd99556749548e7416d849391` — 92 migrations, PostgreSQL/Redis connected. No deployment performed in this mission.
- Android harness fix PR #435 (`fix/pilot-android-runtime-proof-20261222`, head `a8f29991f7351c6146cd91bd579d979cb724dcd3`) merged to main as `3a6e5588b2418ae9f699f6ef7b1353c86a21f133`.

## Historical failure — run 50928441009 (source `d1c323e6e8029c1c1404c065d7198adac0e60617`, attempt 1)

Observed from job logs/API:
- Both signed builds (`preview`, `production`) **passed**.
- Production runtime proof job `157225860912` **passed**: script ran 00:09:39.28 → 00:09:49.50 UTC (~10.2 s) on API 24 x86 emulator; install/cold-launch/login/force-stop/relaunch all passed with no crash.
- Preview runtime proof job `157225860959` was **cancelled** at job timeout 00:42:33 UTC (job started 00:07:33; 35-minute limit). The install/launch script started at 00:10:19.97 and produced **zero output** until cancellation (32m13s). Outer login polling deadline was 120 s, so the stall was inside an unbounded synchronous `execFileSync` adb call and could not be attributed to a specific stage from the log; no runtime artifact was uploaded because the job was cancelled before `if: failure()` step.
- Aggregate Mobile Release Gate failed because preview runtime proof was cancelled.
- Preview candidate artifact `mobile-release-candidate-preview-d1c323e6…` remained at 18:30 UTC on 2026-12-22, expiring 2026-12-25T00:06:49Z; production candidate artifact expiry 2027-03-21. (Retention noted; new run below rebuilds fresh signed candidates from corrected merged source.)

## Harness fix (#435)

`EasyMod-mobile/scripts/android-install-launch-check.js` now:
- resolves target adb serial via `ANDROID_SERIAL` / single online `adb devices` entry and passes `-s <serial>` to every command;
- uses `spawnSync` with per-command timeout and `killSignal: 'SIGKILL'`; 12-minute overall check budget; 60-second bounded diagnostics budget; old 35-minute job limit unchanged;
- emits synchronous begin/end timing markers for install, package-info, launch, login detection, UI clean/dump/read, crash checks, screenshot, force-stop, relaunch, plus `runtime-trace.log` artifact;
- deletes `/sdcard/window.xml` before each dump and only reads it after successful `dumped to`; stale XML is rejected;
- classifies `ADB_TIMEOUT`/`DEVICE_STALLED`, `APP_CRASH`, `APP_PROCESS_MISSING`, `LOGIN_SCREEN_NOT_VISIBLE`, `LOGIN_EVIDENCE_MISSING`, `INSTALL_FAILED`, `LAUNCH_FAILED`, `SCREENSHOT_FAILED`; diagnostics preserve binary PNG, bounded logcat/crash, and fresh window XML when available; failures remain failures;
- no change to workflow, package IDs, signing identity, all-ABI build, candidate verification, or publish path.

Fake `ADB_BIN` tests (`EasyMod-mobile/scripts/__tests__/android-install-launch-check.test.js`, 6 tests, no signing key) passed: stalled subprocess terminated + bounded evidence, failed install, stale XML rejection, missing process vs visible login, crash-buffer crash, successful cold-launch/screenshot/force-stop/relaunch. Mobile local checks: typecheck pass, lint 0 errors, 36 suites / 307 tests pass, isolation guard pass, Expo doctor 20/21 (patch mismatches only), fresh Android export/source-map audit pass with 0 audit findings and deepmerge source-map matches = 0.

## Corrected merged-source run — 51149097119 (source `3a6e5588b2418ae9f699f6ef7b1353c86a21f133`, event `push`)

**FINAL RESULT: PASS on attempt 2 — "recovered on rerun, original cause undetermined".**

### Attempt 1 (2026-12-22T19:27:56Z → 19:55:21Z)

- `Signed Android build, preview (all ABIs)` — success (candidate `mobile-release-candidate-preview-3a6e5588…`, APK 103,955,155 bytes, SHA256 `e383462c0e415d904e1025da1cbb44801e753387bf6648edca95ac696947516f`, version 1.0.0 (1786), package `tech.easymod.merchant.preview`, ABIs arm64-v8a/armeabi-v7a/x86/x86_64, signer `CN=EasyModerator Android Upload Key` SHA256 `9d8e323c…`, verified PASS).
- `Signed Android build, production (all ABIs)` — success (candidate production artifact; signed verification passed; same source SHA).
- `Android runtime proof, production (fresh runner)` — **success**: script +10.886s; `PACKAGE=tech.easymod.merchant VERSION=1.0.0 (1786)`, `DEVICE=Android SDK built for x86 SDK=24 ABI=x86 SERIAL=emulator-5554`, `INSTALL=PASS COLD_LAUNCH=PASS (TotalTime 927 ms) RELAUNCH=PASS (TotalTime 874 ms) LOGIN_SCREEN=VISIBLE CRASHES=0`.
- `Android runtime proof, preview (fresh runner)` — **failure**, now precisely localized by the new trace: `RESULT=FAIL code=ADB_TIMEOUT stage=install install: adb command timed out after 180000ms and was terminated` (trace: install began at +0.050s, timeout at +180.131s). Emulator was healthy after kill: diagnostics `crash-buffer status=0 (6ms)`, `logcat status=0 (9ms)`, `ui-dump status=0 (1185ms)`, `ui-read status=0 (20ms)`, `screenshot status=0 (153ms)`; window XML showed `com.android.launcher3`; logcat showed no app crash and only the `FastPrintWriter EIO` from killing the still-open PackageManager shell command. Failure diagnostics artifact `mobile-release-runtime-logs-preview-3a6e5588…` uploaded (236,323,075 bytes, sha256 `645727c7…`), including `install-launch-failure.png`, logcat, window XML and trace.
- `Mobile Release Gate` — failure (preview proof missing).

### Attempt 2 (rerun failed jobs only, retained verified candidates; 20:03:07Z → 20:06:05Z)

- `Android runtime proof, preview (fresh runner)` — **success** (job https://github.com/mr3826/easymoderator/actions/runs/51149097119/job/157990231597): script +7.935s; `PACKAGE=tech.easymod.merchant.preview VERSION=1.0.0 (1786)`, `DEVICE=Android SDK built for x86 SDK=24 ABI=x86 SERIAL=emulator-5554`, `INSTALL=PASS COLD_LAUNCH=PASS (TotalTime 912 ms) RELAUNCH=PASS (TotalTime 886 ms) LOGIN_SCREEN=VISIBLE CRASHES=0`; markers/trace show install begin/end, package-info, cold launch, login-detect visible, crash checks pid live, screenshot, force-stop, relaunch, final crash check pid live.
- `Android runtime proof, production (fresh runner)` — success retained from attempt 1 (no rebuild; candidate/checksum provenance unchanged).
- Signed build jobs — success retained from attempt 1 (fresh candidates rebuilt from corrected merged source, not reused from run 50928441009).
- `Mobile Release Gate` — **success** (https://github.com/mr3826/easymoderator/actions/runs/51149097119/job/157992342862), run conclusion **success** attempt 2, source `3a6e5588b2418ae9f699f6ef7b1353c86a21f133`.

### Verified artifacts (provenance)

- Preview candidate: `mobile-release-candidate-preview-3a6e5588…` (236,166,367 bytes, expires 2026-12-25T19:47:57Z, digest `sha256:9b5402ac…`).
- Production candidate: `mobile-release-candidate-production-3a6e5588…` (236,165,649 bytes, digest `sha256:58f4ba5b…`).
- Verified preview release artifact: `mobile-release-3a6e5588…` (236,181,560 bytes, digest `sha256:2fcbf142…`, uploaded by preview runtime proof after success).
- Verified production release artifact: `mobile-release-production-3a6e5588…` (236,179,938 bytes, digest `sha256:2f430ec3…`).
- Both runtime proofs report version 1.0.0 (1786) and source SHA `3a6e5588…`; both signed builds verified upload-key signer/embedded config; no Play/App Store publication occurred.

### Diagnosis confidence

- Stage confidence: **high** — the instrumented script proved the attempt-1 preview stall was the `adb install -r` command exceeding its 180s bound; emulator itself remained responsive.
- Root cause confidence: **undetermined** — the same signed preview candidate/source installed and passed on the fresh-runner rerun in ~7.9s total; no crash or device unresponsiveness reproduced. Per protocol this is recorded as **"recovered on rerun, original cause undetermined"**.
- Coverage note: Android emulator API 24 x86 harness only. iOS build/runtime, physical-device APK install, and Maestro E2E remain separate unverified/opt-in surfaces (opt-in Android lanes were skipped on these PRs; not claimed as passing).
