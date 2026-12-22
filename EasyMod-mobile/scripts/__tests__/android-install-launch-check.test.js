/** @jest-environment node */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Buffer } = require('buffer');
const { spawnSync } = require('child_process');

const SCRIPT = require.resolve('../android-install-launch-check.js');
const PACKAGE = 'tech.easymod.merchant.preview';
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

const FAKE_ADB = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');

const rawArgs = process.argv.slice(2);
fs.appendFileSync(path.join(process.env.FAKE_ADB_STATE_DIR, 'calls.log'), rawArgs.join(' ') + '\\n');

let args = rawArgs;
if (args[0] === '-s') args = args.slice(2);

const scenario = process.env.FAKE_ADB_SCENARIO || 'success';
const pkg = process.env.FAKE_ADB_PACKAGE || 'tech.easymod.merchant.preview';
const stateDir = process.env.FAKE_ADB_STATE_DIR;
const xmlPath = path.join(stateDir, 'window.xml');
const staleXml = '<hierarchy><node resource-id="login-email-input" /></hierarchy>';

function writeXml() {
  fs.writeFileSync(xmlPath, '<hierarchy><node resource-id="login-email-input" /></hierarchy>');
}
function out(text) { process.stdout.write(text); }
function fail(text, code) { process.stderr.write(text + '\\n'); process.exit(code || 1); }
function stall() {
  fs.writeFileSync(path.join(stateDir, 'stalled.pid'), String(process.pid));
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
}

if (args[0] === 'devices') {
  out('List of devices attached\\nemulator-5554\\tdevice\\n');
  process.exit(0);
}
if (args[0] === 'install') {
  if (scenario === 'install-failed') fail('Failure [INSTALL_FAILED_INVALID_APK]', 1);
  out('Performing Streamed Install\\nSuccess\\n');
  process.exit(0);
}
if (args[0] === 'logcat') {
  if (args.includes('-c')) process.exit(0);
  if (args.includes('crash')) {
    if (scenario === 'crash') out('FATAL EXCEPTION: main\\nProcess: ' + pkg + '\\n');
    process.exit(0);
  }
  out('12-22 00:00:00.000 I ActivityManager: synthetic log\\n');
  process.exit(0);
}
if (args[0] === 'exec-out' && args[1] === 'screencap') {
  process.stdout.write(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0x00,0x00,0x0d]));
  process.exit(0);
}
if (args[0] === 'shell') {
  const shell = args.slice(1);
  if (shell[0] === 'am' && shell[1] === 'start') {
    out('Starting: Intent { cmp=' + pkg + '/.MainActivity }\\nStatus: ok\\nTotalTime: 782\\n');
    process.exit(0);
  }
  if (shell[0] === 'am' && shell[1] === 'force-stop') process.exit(0);
  if (shell[0] === 'am' && shell[1] === 'broadcast') process.exit(0);
  if (shell[0] === 'rm' && shell[2] === '/sdcard/window.xml') {
    try { fs.unlinkSync(xmlPath); } catch {}
    process.exit(0);
  }
  if (shell[0] === 'uiautomator' && shell[1] === 'dump') {
    if (scenario === 'stall-dump') stall();
    if (scenario === 'stale-xml') fail('ERROR: could not get idle state.', 1);
    writeXml();
    out('UI hierchary dumped to: /sdcard/window.xml\\n');
    process.exit(0);
  }
  if (shell[0] === 'cat' && shell[1] === '/sdcard/window.xml') {
    if (scenario === 'stale-xml') {
      // Simulate a stale file that would look like a successful login if read.
      out(staleXml);
      process.exit(0);
    }
    try { out(fs.readFileSync(xmlPath, 'utf8')); } catch { fail('No such file', 1); }
    process.exit(0);
  }
  if (shell[0] === 'pidof') {
    if (scenario === 'missing-process') process.exit(1);
    out('1234\\n');
    process.exit(0);
  }
  if (shell[0] === 'dumpsys' && shell[1] === 'package') {
    out('Package [' + pkg + ']\\n    versionName=1.0.0\\n    versionCode=1783\\n');
    process.exit(0);
  }
  if (shell[0] === 'getprop') {
    const props = { 'ro.product.model': 'Android SDK built for x86', 'ro.build.version.sdk': '24', 'ro.product.cpu.abi': 'x86' };
    out((props[shell[1]] || 'unknown') + '\\n');
    process.exit(0);
  }
}
fail('unexpected fake adb command: ' + rawArgs.join(' '), 64);
`;

function setup(scenario, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'android-check-'));
  const fakeAdb = path.join(root, 'fake-adb.js');
  const stateDir = path.join(root, 'state');
  const outDir = path.join(root, 'out');
  const apk = path.join(root, 'app-release.apk');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(fakeAdb, FAKE_ADB);
  fs.writeFileSync(apk, 'synthetic-apk');
  if (scenario === 'stale-xml') {
    fs.writeFileSync(path.join(stateDir, 'window.xml'), '<hierarchy><node resource-id="login-email-input" /></hierarchy>');
  }
  const env = {
    ...process.env,
    ADB_BIN: fakeAdb,
    FAKE_ADB_SCENARIO: scenario,
    FAKE_ADB_STATE_DIR: stateDir,
    FAKE_ADB_PACKAGE: PACKAGE,
    ANDROID_CHECK_BUDGET_MS: '4000',
    ANDROID_CHECK_DIAGNOSTIC_BUDGET_MS: '1500',
    ...extraEnv,
  };
  const result = spawnSync(process.execPath, [SCRIPT, apk, PACKAGE, outDir], {
    env,
    encoding: 'utf8',
    timeout: 30000,
  });
  return { root, stateDir, outDir, env, result };
}

function read(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

describe('android-install-launch-check (fake adb, no signing key)', () => {
  jest.setTimeout(60000);

  it('passes install, cold launch, screenshot, force-stop, relaunch with stage markers and target serial', () => {
    const { stateDir, outDir, result } = setup('success');
    expect(result.status).toBe(0);
    const summary = read(path.join(outDir, 'install-launch.txt'));
    expect(summary).toContain('PACKAGE=tech.easymod.merchant.preview VERSION=1.0.0 (1783)');
    expect(summary).toContain('SERIAL=emulator-5554');
    expect(summary).toContain('INSTALL=PASS COLD_LAUNCH=PASS');
    expect(summary).toContain('RELAUNCH=PASS');
    expect(summary).toContain('LOGIN_SCREEN=VISIBLE CRASHES=0');

    const trace = read(path.join(outDir, 'runtime-trace.log'));
    for (const marker of [
      'stage=install event=begin',
      'stage=install event=end',
      'stage=package-info event=end',
      'stage=cold launch:launch event=end',
      'stage=login-detect event=end attempt=cold launch visible=true',
      'stage=screenshot event=end',
      'stage=force-stop event=end',
      'stage=relaunch:launch event=end',
      'stage=crash-check event=end attempt=relaunch',
      'stage=done event=success',
    ]) {
      expect(trace).toContain(marker);
    }

    const screenshot = fs.readFileSync(path.join(outDir, 'launch-login.png'));
    expect(screenshot.subarray(0, 8).equals(PNG_BYTES.subarray(0, 8))).toBe(true);

    const calls = read(path.join(stateDir, 'calls.log')).trim().split('\n');
    expect(calls[0]).toBe('devices');
    expect(calls.slice(1).every((line) => line.startsWith('-s emulator-5554 '))).toBe(true);
    const dumpIndex = calls.findIndex((line) => line.includes('uiautomator dump'));
    const rmIndex = calls.findIndex((line) => line.includes('rm -f /sdcard/window.xml'));
    expect(rmIndex).toBeGreaterThan(-1);
    expect(dumpIndex).toBeGreaterThan(rmIndex);
    const forceStopIndex = calls.findIndex((line) => line.includes('force-stop'));
    const relaunchIndex = calls.findLastIndex((line) => line.includes('am start'));
    expect(forceStopIndex).toBeGreaterThan(-1);
    expect(relaunchIndex).toBeGreaterThan(forceStopIndex);
  });

  it('keeps a failed install a failure and still writes bounded diagnostics', () => {
    const { outDir, result } = setup('install-failed');
    expect(result.status).toBe(1);
    const summary = read(path.join(outDir, 'install-launch.txt'));
    expect(summary).toContain('RESULT=FAIL code=INSTALL_FAILED');
    expect(read(path.join(outDir, 'runtime-trace.log'))).not.toContain('stage=done event=success');
    expect(read(path.join(outDir, 'install-launch-logcat.txt'))).toContain('synthetic log');
    expect(read(path.join(outDir, 'diagnostics-status.txt'))).toContain('logcat: status=0');
    expect(fs.existsSync(path.join(outDir, 'install-launch-failure.png'))).toBe(true);
  });

  it('terminates a stalled adb subprocess, reports the stalled stage and preserves evidence', () => {
    const startedAt = Date.now();
    const { stateDir, outDir, result } = setup('stall-dump', {
      ANDROID_CHECK_BUDGET_MS: '2500',
      ANDROID_CHECK_DIAGNOSTIC_BUDGET_MS: '1200',
    });
    const elapsedMs = Date.now() - startedAt;
    expect(result.status).toBe(1);
    expect(elapsedMs).toBeLessThan(12000);
    expect(read(path.join(outDir, 'install-launch.txt'))).toMatch(/RESULT=FAIL code=(DEVICE_STALLED|ADB_TIMEOUT|OVERALL_DEADLINE)/);
    const trace = read(path.join(outDir, 'runtime-trace.log'));
    expect(trace).toContain('stage=ui-dump event=begin');
    expect(trace).toContain('stage=ui-dump event=timeout');
    expect(read(path.join(outDir, 'diagnostics-status.txt'))).toContain('diagnosticBudgetMs=1200');

    const pidFile = path.join(stateDir, 'stalled.pid');
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(read(pidFile).trim());
    expect(Number.isFinite(pid)).toBe(true);
    expect(pidAlive(pid)).toBe(false);
  });

  it('rejects a stale login XML when the UI dump fails', () => {
    const { stateDir, outDir, result } = setup('stale-xml', { ANDROID_CHECK_BUDGET_MS: '1500' });
    expect(result.status).toBe(1);
    const summary = read(path.join(outDir, 'install-launch.txt'));
    expect(summary).toContain('RESULT=FAIL');
    expect(summary).not.toContain('LOGIN_SCREEN=VISIBLE');
    expect(result.stdout).not.toContain('LOGIN_SCREEN=VISIBLE');
    expect(read(path.join(outDir, 'runtime-trace.log'))).toContain('kind=dump_failed');
    const calls = read(path.join(stateDir, 'calls.log'));
    expect(calls).toContain('rm -f /sdcard/window.xml');
  });

  it('distinguishes a missing app process from a visible login screen', () => {
    const { outDir, result } = setup('missing-process');
    expect(result.status).toBe(1);
    const summary = read(path.join(outDir, 'install-launch.txt'));
    expect(summary).toContain('code=APP_PROCESS_MISSING');
    expect(read(path.join(outDir, 'runtime-trace.log'))).not.toContain('stage=done event=success');
  });

  it('reports an app crash from the crash buffer', () => {
    const { outDir, result } = setup('crash');
    expect(result.status).toBe(1);
    const summary = read(path.join(outDir, 'install-launch.txt'));
    expect(summary).toContain('code=APP_CRASH');
    expect(read(path.join(outDir, 'install-launch-crash.txt'))).toContain('FATAL EXCEPTION');
  });
});
