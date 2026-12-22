#!/usr/bin/env node
'use strict';

/**
 * Install + cold launch + relaunch proof for a release APK on a connected
 * emulator/device (no backend needed: a fresh install must reach the login
 * screen without crashing).
 *
 *   node scripts/android-install-launch-check.js <apk> <package> <artifact-dir>
 *
 * Every adb invocation is bounded, the whole check has a deadline that leaves
 * time for evidence capture, and each stage emits a begin/end timing marker.
 * When a command stalls the marker still shows which stage was running.
 */

const fs = require('fs');
const path = require('path');
const { Buffer } = require('buffer');
const { spawnSync } = require('child_process');

const [apk, packageName, outDir] = process.argv.slice(2);
if (!apk || !packageName || !outDir) {
  console.error('usage: android-install-launch-check.js <apk> <package> <artifact-dir>');
  process.exit(2);
}

const adb = process.env.ADB_BIN || 'adb';
const adbIsJs = /\.(c|m)?js$/i.test(adb);
const adbCommand = adbIsJs ? process.execPath : adb;
const adbPrefix = adbIsJs ? [adb] : [];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const parseMs = (raw, fallback) => {
  const value = Number(raw);
  return raw && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
};

// The job timeout is 35 minutes; this budget leaves time for boot and for the
// bounded diagnostic capture below to finish and still upload a failure.
const OVERALL_BUDGET_MS = parseMs(process.env.ANDROID_CHECK_BUDGET_MS, 12 * 60 * 1000);
const DIAGNOSTIC_BUDGET_MS = parseMs(process.env.ANDROID_CHECK_DIAGNOSTIC_BUDGET_MS, 60 * 1000);
const LOGIN_DEADLINE_MS = 120 * 1000;
const POLL_INTERVAL_MS = 1000;

const TIMEOUTS = {
  devices: 15000,
  logcatClear: 30000,
  install: 180000,
  packageInfo: 30000,
  launch: 60000,
  dismissDialogs: 10000,
  uiClean: 10000,
  uiDump: 20000,
  uiRead: 15000,
  crashBuffer: 30000,
  pidof: 15000,
  screenshot: 60000,
  forceStop: 30000,
  properties: 15000,
  diagnosticsPerCall: 15000,
};

const scriptStartedAt = Date.now();
const overallDeadline = scriptStartedAt + OVERALL_BUDGET_MS;
let currentStage = 'startup';
let serial = null;
let traceFile = null;

class Failure extends Error {
  constructor(code, message, stage = currentStage) {
    super(message);
    this.name = 'Failure';
    this.code = code;
    this.stage = stage;
  }
}

function writeStdout(line) {
  try {
    fs.writeSync(1, `${line}\n`);
  } catch {
    console.log(line);
  }
}

function trace(message) {
  const elapsed = ((Date.now() - scriptStartedAt) / 1000).toFixed(3);
  const line = `[android-check] +${elapsed}s ${message}`;
  writeStdout(line);
  if (traceFile) {
    try {
      fs.appendFileSync(traceFile, `${line}\n`);
    } catch {
      // tracing must never hide the real verdict
    }
  }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function remainingOverallMs() {
  return overallDeadline - Date.now();
}

function spawnAdbRaw(args, { stage, timeoutMs, encoding = 'utf8', allowNonZero = false }) {
  const fullArgs = [...adbPrefix, ...(serial ? ['-s', serial] : []), ...args];
  trace(`stage=${stage} event=begin serial=${serial || 'unresolved'} timeoutMs=${timeoutMs}`);
  const startedAt = Date.now();
  const result = spawnSync(adbCommand, fullArgs, {
    encoding,
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  const durationMs = Date.now() - startedAt;
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') {
      trace(`stage=${stage} event=timeout durationMs=${durationMs} timeoutMs=${timeoutMs}`);
      throw new Failure('ADB_TIMEOUT', `${stage}: adb command timed out after ${timeoutMs}ms and was terminated`, stage);
    }
    trace(`stage=${stage} event=error durationMs=${durationMs}`);
    throw new Failure('ADB_ERROR', `${stage}: failed to run adb: ${result.error.message}`, stage);
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  trace(`stage=${stage} event=end status=${result.status} durationMs=${durationMs}`);
  if (result.status !== 0 && !allowNonZero) {
    const component = stage.split(':')[0].replace(/[^a-z]/gi, '').toUpperCase() || 'ADB';
    const detail = (stderr || stdout || '').trim().slice(-2000);
    throw new Failure(
      `${component}_FAILED`,
      `${stage}: adb exited ${result.status}${detail ? `: ${detail}` : ''}`,
      stage,
    );
  }
  return { stdout: result.stdout, stderr: result.stderr, status: result.status, durationMs };
}

function runAdb(args, { stage, timeoutMs, encoding = 'utf8', allowNonZero = false }) {
  currentStage = stage;
  const remaining = remainingOverallMs();
  if (remaining <= 0) {
    throw new Failure(
      'OVERALL_DEADLINE',
      `${stage}: overall check budget (${OVERALL_BUDGET_MS}ms) exhausted`,
      stage,
    );
  }
  const effectiveTimeout = Math.max(1, Math.min(timeoutMs, remaining));
  return spawnAdbRaw(args, { stage, timeoutMs: effectiveTimeout, encoding, allowNonZero });
}

function resolveSerial() {
  currentStage = 'serial';
  const devices = spawnAdbRaw(['devices'], { stage: 'serial:devices', timeoutMs: Math.min(TIMEOUTS.devices, Math.max(1, remainingOverallMs())) });
  const online = String(devices.stdout || '')
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split(/\s+/))
    .filter((parts) => parts.length >= 2 && parts[1] === 'device')
    .map((parts) => parts[0]);
  const wanted = String(process.env.ANDROID_SERIAL || '').trim();
  if (wanted) {
    if (!online.includes(wanted)) {
      throw new Failure(
        'SERIAL_UNRESOLVED',
        `ANDROID_SERIAL=${wanted} is not an online adb device (online: ${online.join(', ') || 'none'})`,
        'serial',
      );
    }
    return wanted;
  }
  if (online.length === 1) return online[0];
  throw new Failure(
    'SERIAL_UNRESOLVED',
    online.length === 0
      ? 'no online adb device found'
      : `multiple online adb devices (${online.join(', ')}); set ANDROID_SERIAL`,
    'serial',
  );
}

let lastUiObservation = { kind: 'not_attempted', detail: 'no UI dump attempted yet' };

function observeLoginScreen() {
  try {
    runAdb(['shell', 'am', 'broadcast', '-a', 'android.intent.action.CLOSE_SYSTEM_DIALOGS'], {
      stage: 'dismiss-dialogs',
      timeoutMs: TIMEOUTS.dismissDialogs,
      allowNonZero: true,
    });
    // Remove the previous dump first so a failed or partial dump can never be
    // mistaken for the current screen ("stale window.xml").
    runAdb(['shell', 'rm', '-f', '/sdcard/window.xml'], {
      stage: 'ui-clean',
      timeoutMs: TIMEOUTS.uiClean,
      allowNonZero: true,
    });
    const dump = runAdb(['shell', 'uiautomator', 'dump', '/sdcard/window.xml'], {
      stage: 'ui-dump',
      timeoutMs: TIMEOUTS.uiDump,
      allowNonZero: true,
    });
    const dumpText = `${typeof dump.stdout === 'string' ? dump.stdout : ''}\n${typeof dump.stderr === 'string' ? dump.stderr : ''}`;
    if (dump.status !== 0 || !/dumped to/i.test(dumpText)) {
      lastUiObservation = { kind: 'dump_failed', detail: `uiautomator dump exit ${dump.status}` };
      trace('stage=login-detect event=observation kind=dump_failed');
      return false;
    }
    const read = runAdb(['shell', 'cat', '/sdcard/window.xml'], {
      stage: 'ui-read',
      timeoutMs: TIMEOUTS.uiRead,
      allowNonZero: true,
    });
    if (read.status !== 0 || typeof read.stdout !== 'string' || !/<hierarchy/.test(read.stdout)) {
      lastUiObservation = { kind: 'empty_dump', detail: `window.xml unreadable or not a UI hierarchy (exit ${read.status})` };
      trace('stage=login-detect event=observation kind=empty_dump');
      return false;
    }
    if (/login-email-input/.test(read.stdout)) {
      lastUiObservation = { kind: 'login_visible', detail: 'login-email-input present' };
      trace('stage=login-detect event=observation kind=login_visible');
      return true;
    }
    lastUiObservation = { kind: 'login_not_present', detail: 'UI hierarchy captured but login-email-input absent' };
    trace('stage=login-detect event=observation kind=login_not_present');
    return false;
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    if (error.code === 'OVERALL_DEADLINE') return false;
    lastUiObservation = {
      kind: error.code === 'ADB_TIMEOUT' ? 'timeout' : 'command_error',
      detail: error.message,
    };
    trace(`stage=login-detect event=observation kind=${lastUiObservation.kind}`);
    return false;
  }
}

function waitForLogin(stage) {
  const loginDeadline = Date.now() + LOGIN_DEADLINE_MS;
  trace(`stage=login-detect event=begin attempt=${stage}`);
  for (;;) {
    const now = Date.now();
    if (now >= loginDeadline || now >= overallDeadline) {
      const code = lastUiObservation.kind === 'timeout'
        ? 'DEVICE_STALLED'
        : (lastUiObservation.kind === 'login_not_present' ? 'LOGIN_SCREEN_NOT_VISIBLE' : 'LOGIN_EVIDENCE_MISSING');
      trace(`stage=login-detect event=failed observation=${lastUiObservation.kind}`);
      throw new Failure(
        code,
        `${stage}: login screen not verified within deadline (${lastUiObservation.kind}: ${lastUiObservation.detail})`,
        'login-detect',
      );
    }
    if (observeLoginScreen()) {
      trace(`stage=login-detect event=end attempt=${stage} visible=true`);
      return;
    }
    const remaining = Math.min(loginDeadline, overallDeadline) - Date.now();
    if (remaining > 0) sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }
}

function assertNoCrash(stage) {
  currentStage = `${stage}:crash-check`;
  const crash = runAdb(['logcat', '-d', '-b', 'crash'], {
    stage: `${stage}:crash-buffer`,
    timeoutMs: TIMEOUTS.crashBuffer,
  });
  const crashText = String(crash.stdout || '');
  if (crashText.includes(packageName)) {
    throw new Failure('APP_CRASH', `${stage}: the app crashed:\n${crashText.slice(-4000)}`, `${stage}:crash-check`);
  }
  const pid = runAdb(['shell', 'pidof', packageName], {
    stage: `${stage}:pidof`,
    timeoutMs: TIMEOUTS.pidof,
    allowNonZero: true,
  });
  const pidText = String(pid.stdout || '').trim();
  if (!pidText) {
    throw new Failure(
      'APP_PROCESS_MISSING',
      `${stage}: the app process is not running (pidof returned empty; no crash buffer entry)`,
      `${stage}:crash-check`,
    );
  }
  trace(`stage=crash-check event=end attempt=${stage} crashMatches=0 pid=${pidText}`);
}

function coldLaunch(stage) {
  currentStage = `${stage}:launch`;
  const started = runAdb(['shell', 'am', 'start', '-W', '-n', `${packageName}/.MainActivity`], {
    stage: `${stage}:launch`,
    timeoutMs: TIMEOUTS.launch,
  });
  const startedText = String(started.stdout || '');
  if (!/Status: ok/.test(startedText)) {
    throw new Failure('LAUNCH_FAILED', `${stage}: am start failed:\n${startedText}`, `${stage}:launch`);
  }
  const totalTime = (startedText.match(/TotalTime: (\d+)/) || [])[1] || 'unknown';
  trace(`stage=launch event=end attempt=${stage} totalTimeMs=${totalTime}`);
  waitForLogin(stage);
  assertNoCrash(stage);
  return totalTime;
}

function readDeviceField(prop) {
  const result = runAdb(['shell', 'getprop', prop], {
    stage: `device:${prop}`,
    timeoutMs: TIMEOUTS.properties,
    allowNonZero: true,
  });
  return String(result.stdout || '').trim();
}

function captureScreenshot(filePath) {
  currentStage = 'screenshot';
  const shot = runAdb(['exec-out', 'screencap', '-p'], {
    stage: 'screenshot',
    timeoutMs: TIMEOUTS.screenshot,
    encoding: 'buffer',
  });
  const bytes = Buffer.isBuffer(shot.stdout) ? shot.stdout : Buffer.alloc(0);
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Failure('SCREENSHOT_FAILED', 'screencap did not return a PNG image', 'screenshot');
  }
  fs.writeFileSync(filePath, bytes);
}

function writeFailureDiagnostics(error) {
  const code = error instanceof Failure ? error.code : 'UNEXPECTED_ERROR';
  const stage = (error instanceof Failure && error.stage) || currentStage;
  const resultPath = path.join(outDir, 'install-launch.txt');
  try {
    fs.writeFileSync(resultPath, `RESULT=FAIL code=${code} stage=${stage} ${error.message}\n`);
  } catch {
    // continue collecting what diagnostics we can
  }

  const diagStartedAt = Date.now();
  const diagDeadline = diagStartedAt + DIAGNOSTIC_BUDGET_MS;
  const diagStatus = [];

  const diagRun = (label, args, options = {}) => {
    const left = diagDeadline - Date.now();
    if (left <= 0) {
      diagStatus.push(`${label}: SKIPPED (diagnostic budget exhausted)`);
      return null;
    }
    const timeoutMs = Math.max(1, Math.min(options.timeoutMs || TIMEOUTS.diagnosticsPerCall, left));
    try {
      const result = spawnAdbRaw(args, {
        stage: `diagnostics:${label}`,
        timeoutMs,
        encoding: options.encoding || 'utf8',
        allowNonZero: true,
      });
      diagStatus.push(`${label}: status=${result.status} durationMs=${result.durationMs}`);
      return result;
    } catch (diagError) {
      diagStatus.push(`${label}: FAILED ${diagError.code || 'ERROR'} ${diagError.message}`);
      return null;
    }
  };

  try {
    const crash = diagRun('crash-buffer', ['logcat', '-d', '-b', 'crash']);
    if (crash && typeof crash.stdout === 'string') {
      fs.writeFileSync(path.join(outDir, 'install-launch-crash.txt'), crash.stdout.slice(-2_000_000));
    }

    const logcat = diagRun('logcat', ['logcat', '-d', '-v', 'threadtime']);
    if (logcat && typeof logcat.stdout === 'string') {
      fs.writeFileSync(path.join(outDir, 'install-launch-logcat.txt'), logcat.stdout.slice(-2_000_000));
    }

    if (diagRun('ui-clean', ['shell', 'rm', '-f', '/sdcard/window.xml'], { timeoutMs: TIMEOUTS.uiClean })) {
      const dump = diagRun('ui-dump', ['shell', 'uiautomator', 'dump', '/sdcard/window.xml'], { timeoutMs: TIMEOUTS.uiDump });
      const dumpText = dump ? `${dump.stdout || ''}\n${dump.stderr || ''}` : '';
      if (dump && dump.status === 0 && /dumped to/i.test(dumpText)) {
        const read = diagRun('ui-read', ['shell', 'cat', '/sdcard/window.xml'], { timeoutMs: TIMEOUTS.uiRead });
        if (read && read.status === 0 && typeof read.stdout === 'string' && /<hierarchy/.test(read.stdout)) {
          fs.writeFileSync(path.join(outDir, 'install-launch-window.xml'), read.stdout);
        }
      }
    }

    const shot = diagRun('screenshot', ['exec-out', 'screencap', '-p'], {
      timeoutMs: TIMEOUTS.screenshot,
      encoding: 'buffer',
    });
    if (shot && Buffer.isBuffer(shot.stdout) && shot.stdout.length >= PNG_SIGNATURE.length
      && shot.stdout.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      fs.writeFileSync(path.join(outDir, 'install-launch-failure.png'), shot.stdout);
    }
  } catch {
    // Diagnostics are best-effort and must never replace the original failure.
  }

  try {
    fs.writeFileSync(
      path.join(outDir, 'diagnostics-status.txt'),
      `${diagStatus.join('\n')}\ndiagnosticBudgetMs=${DIAGNOSTIC_BUDGET_MS} elapsedMs=${Date.now() - diagStartedAt}\n`,
    );
  } catch {
    // ignore
  }
  return { code, stage };
}

function main() {
  fs.mkdirSync(outDir, { recursive: true });
  traceFile = path.join(outDir, 'runtime-trace.log');
  trace(`stage=start budgetMs=${OVERALL_BUDGET_MS} diagnosticBudgetMs=${DIAGNOSTIC_BUDGET_MS} package=${packageName}`);

  serial = resolveSerial();
  trace(`stage=serial event=resolved serial=${serial}`);

  currentStage = 'logcat-clear';
  runAdb(['logcat', '-c'], { stage: 'logcat-clear', timeoutMs: TIMEOUTS.logcatClear });

  currentStage = 'install';
  const installed = runAdb(['install', '-r', apk], { stage: 'install', timeoutMs: TIMEOUTS.install });
  if (!/Success/.test(String(installed.stdout || ''))) {
    throw new Failure('INSTALL_FAILED', `install failed:\n${installed.stdout || ''}`, 'install');
  }

  currentStage = 'package-info';
  const packageInfo = runAdb(['shell', 'dumpsys', 'package', packageName], {
    stage: 'package-info',
    timeoutMs: TIMEOUTS.packageInfo,
  });
  const packageInfoText = String(packageInfo.stdout || '');
  const field = (name) => (packageInfoText.match(new RegExp(`${name}=(\\S+)`)) || [])[1] || 'unknown';

  const coldStartMs = coldLaunch('cold launch');
  captureScreenshot(path.join(outDir, 'launch-login.png'));

  currentStage = 'force-stop';
  runAdb(['shell', 'am', 'force-stop', packageName], { stage: 'force-stop', timeoutMs: TIMEOUTS.forceStop });
  const relaunchMs = coldLaunch('relaunch');

  const model = readDeviceField('ro.product.model');
  const sdk = readDeviceField('ro.build.version.sdk');
  const abi = readDeviceField('ro.product.cpu.abi');

  const lines = [
    `PACKAGE=${packageName} VERSION=${field('versionName')} (${field('versionCode')})`,
    `DEVICE=${model} SDK=${sdk} ABI=${abi} SERIAL=${serial}`,
    `INSTALL=PASS COLD_LAUNCH=PASS (TotalTime ${coldStartMs} ms) RELAUNCH=PASS (TotalTime ${relaunchMs} ms) LOGIN_SCREEN=VISIBLE CRASHES=0`,
  ];
  fs.writeFileSync(path.join(outDir, 'install-launch.txt'), `${lines.join('\n')}\n`);
  trace('stage=done event=success');
  writeStdout(lines.join('\n'));
}

try {
  main();
} catch (error) {
  const { code } = writeFailureDiagnostics(error);
  const message = error && error.message ? error.message : String(error);
  trace(`stage=failure event=end code=${code}`);
  writeStdout(`ANDROID_INSTALL_LAUNCH=FAILED [${code}] ${message}`);
  process.exit(1);
}
