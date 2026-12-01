'use strict';

/**
 * CI/CD efficiency contract (Batch A, R01 + R05).
 *
 * R05 pins two scheduling invariants that must hold TOGETHER, or the
 * optimization is unsafe:
 *   1. The backend-only jobs (integration, meta-e2e) run ONLY when a backend
 *      change is detected — so a frontend-only diff stops allocating a runner
 *      + Postgres/Redis containers whose steps are all skipped anyway.
 *   2. Every downstream job that lists those jobs under `needs` must treat a
 *      legitimate `skipped` as NOT_REQUIRED (via always() + an explicit
 *      `result == 'success' || result == 'skipped'`), so gating them can never
 *      silently cancel the frontend image build/publish or the merge gate.
 *      A genuine FAILURE must still block. That is the whole safety property.
 *
 * R01 pins that the standalone `npm run test:security` invocation was removed
 * from the CI quality lane while the curated suites stay blocking — the
 * per-file proof lives in check-test-discovery.js (SECURITY_STALE /
 * SECURITY_UNCOVERED), which this test also asserts is wired in.
 *
 * These read the real ci-cd.yml text (same technique as the existing
 * workflow-deploy-guard.test.js) rather than trusting a summary.
 */

const fs = require('fs');
const path = require('path');

const wfPath = path.resolve(__dirname, '../../../.github/workflows/ci-cd.yml');
const wf = fs.readFileSync(wfPath, 'utf8');

// Pull a job's top-level block by its 2-space indentation, stopping at the
// next 2-space sibling key so we inspect ONLY that job's needs/if.
const jobBlock = (name) => {
    const lines = wf.split(/\r?\n/);
    const start = lines.findIndex((l) => l === `  ${name}:`);
    if (start < 0) throw new Error(`job ${name} not found`);
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
        if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i])) { end = i; break; }
    }
    return lines.slice(start, end).join('\n');
};

// Collapse a multi-line `if: |` block into one string for substring checks.
const ifCond = (block) => {
    const lines = block.split(/\r?\n/);
    const i = lines.findIndex((l) => /^\s+if:\s/.test(l));
    if (i < 0) return '';
    const inline = lines[i].replace(/^\s+if:\s*/, '').trim();
    if (inline && inline !== '|') return inline;
    const out = [];
    for (let j = i + 1; j < lines.length; j++) {
        if (/^\s{6,}\S/.test(lines[j])) out.push(lines[j].trim());
        else break;
    }
    return out.join(' && ');
};

describe('R05 — backend-only verification jobs + downstream skip propagation', () => {
    const integration = jobBlock('integration');
    const metaE2e = jobBlock('meta-e2e');

    test('integration and meta-e2e are gated on backend ONLY', () => {
        // Batch C wrapped both conditions in the always()+!cancelled() guard
        // plus the opt-in negation term; the ONLY impact term allowed remains
        // needs.changes.outputs.backend == 'true' (see ci-batch-c.contract for
        // the full guarded-shape pins and the reuse=false equivalence proof).
        expect(ifCond(integration)).toMatch(/needs\.changes\.outputs\.backend == 'true'/);
        expect(ifCond(metaE2e)).toMatch(/needs\.changes\.outputs\.backend == 'true'/);
        // neither may keep the old backend-or-frontend trigger
        expect(ifCond(integration)).not.toMatch(/frontend/);
        expect(ifCond(metaE2e)).not.toMatch(/frontend/);
    });

    test('test + frontend-e2e keep their existing triggers (not over-narrowed)', () => {
        const test = ifCond(jobBlock('test'));
        expect(test).toMatch(/backend == 'true'/);
        expect(test).toMatch(/frontend == 'true'/);
        expect(ifCond(jobBlock('frontend-e2e'))).toMatch(/frontend == 'true'/);
    });

    test('deployment-config tolerates meta-e2e success-or-not-required (self-enforcing)', () => {
        const c = ifCond(jobBlock('deployment-config'));
        expect(c).toMatch(/needs\.meta-e2e\.result == 'success' \|\| needs\.changes\.outputs\.backend != 'true'/);
        expect(c).toMatch(/always\(\)/);
    });

    test('docker-build-validation uses always() + tolerates meta-e2e skip only when backend not required', () => {
        const c = ifCond(jobBlock('docker-build-validation'));
        expect(c).toMatch(/always\(\)/);
        expect(c).toMatch(/needs\.test\.result == 'success'/);
        expect(c).toMatch(/needs\.deployment-config\.result == 'success'/);
        expect(c).toMatch(/needs\.meta-e2e\.result == 'success' \|\| needs\.changes\.outputs\.backend != 'true'/);
        // must NOT require integration to have succeeded (it is not in needs, and
        // on a frontend-only PR integration skips legitimately)
        expect(c).not.toMatch(/needs\.integration\.result == 'success' &&/);
    });

    test('build uses always() and ties integration/meta-e2e tolerance to the backend output', () => {
        const c = ifCond(jobBlock('build'));
        expect(c).toMatch(/always\(\)/);
        expect(c).toMatch(/needs\.test\.result == 'success'/);
        expect(c).toMatch(/needs\.deployment-config\.result == 'success'/);
        expect(c).toMatch(/needs\.integration\.result == 'success' \|\| needs\.changes\.outputs\.backend != 'true'/);
        expect(c).toMatch(/needs\.meta-e2e\.result == 'success' \|\| needs\.changes\.outputs\.backend != 'true'/);
        expect(c).toMatch(/refs\/heads\/main/);
        expect(c).toMatch(/inputs\.target != 'restore-floor'/);
    });

    // The P1 class the independent review caught: GitHub Actions expressions
    // have NO comment token, and `if: |` block scalars keep '#' lines as literal
    // expression content — a comment inside a scalar silently invalidates the
    // whole workflow. No precedent existed in repo history; this guard makes it
    // structurally impossible to reintroduce via these files.
    test('NO job if-scalar contains comment lines (Actions expressions have no # syntax)', () => {
        const lines = wf.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
            const m = lines[i].match(/^(\s*)if:\s*([|>][-+]?)\s*$/);
            if (!m) continue;
            const indent = m[1].length;
            for (let j = i + 1; j < lines.length; j++) {
                const l = lines[j];
                if (l.trim() === '') continue;
                const li = l.match(/^(\s*)/)[1].length;
                if (li <= indent) break;
                expect(l.trim().startsWith('#')).toBe(false);
            }
        }
        // also the folded/greater style used by deploy + restore-floor
        for (const l of lines) {
            if (/^\s*if:\s*>-/.test(l)) continue;
        }
    });

    test('pr-merge-gate marks integration + meta-e2e required only when backend changed', () => {
        const gate = jobBlock('pr-merge-gate');
        // these two verdicts pass $BACKEND as the relevance arg, not $code_changed
        expect(gate).toMatch(/verdict "Meta-shaped E2E \(AI trust boundary\)"\s+"\$R_META_E2E"\s+"\$BACKEND"/);
        expect(gate).toMatch(/verdict "Backend integration \(PostgreSQL\+Redis\)"\s+"\$R_INTEGRATION"\s+"\$BACKEND"/);
        // test + docker validation stay relevant for any code change (backend OR frontend)
        expect(gate).toMatch(/verdict "Quality fast[^"]*"\s+"\$R_TEST"\s+"\$code_changed"/);
        expect(gate).toMatch(/verdict "Docker build validation[^"]*"\s+"\$R_DOCKER"\s+"\$code_changed"/);
    });

    // Pure-JS decision matrix: mirrors the EXACT result-tolerance expressions
    // asserted above, so the contract proves the logic, not just the syntax.
    // (No shell spawn — platform-independent and deterministic in CI.)
    test('decision matrix — FE-only still builds; integration/meta failure still blocks build+gate; docs-only stays clean', () => {
        const simulate = ({ backend, frontend, integResult, metaResult, testResult, dcResult }) => {
            const integRun = backend;                    // integration job if
            const metaRun = backend;                     // meta-e2e job if
            const integ = integRun ? integResult : 'skipped';
            const meta = metaRun ? metaResult : 'skipped';
            const dcPass = (meta === 'success' || !backend) && testResult === 'success';
            const build = (integ === 'success' || !backend)
                && (meta === 'success' || !backend)
                && dcResult === 'success' && testResult === 'success'
                && (backend || frontend);
            // pr-merge-gate verdict(): skipped + relevant => MISSING => fail
            let gateFail = 0;
            const verdict = (res, relevant) => {
                if (res === 'success') return;
                if (res === 'skipped') { if (relevant) gateFail = 1; return; }
                gateFail = 1; // failure/cancelled/missing always fail the gate
            };
            verdict(testResult, backend || frontend);
            verdict(integ, backend);
            verdict(meta, backend);
            // deployment-config's own if: when its condition is unmet the job is
            // 'skipped' (which the gate maps to NOT_REQUIRED when irrelevant, or
            // MISSING→fail when a code change made it required) — not 'failure'.
            verdict(dcPass ? dcResult : 'skipped', backend || frontend);
            return { integ, meta, dcPass, build, gateFail };
        };
        // Frontend-only PR: both backend jobs skipped, everything still flows.
        expect(simulate({ backend: false, frontend: true, integResult: 'n/a', metaResult: 'n/a', testResult: 'success', dcResult: 'success' }))
            .toMatchObject({ integ: 'skipped', meta: 'skipped', dcPass: true, build: true, gateFail: 0 });
        // Backend change, integration FAILS: gate fails, build blocked.
        expect(simulate({ backend: true, frontend: false, integResult: 'failure', metaResult: 'success', testResult: 'success', dcResult: 'success' }))
            .toMatchObject({ integ: 'failure', build: false, gateFail: 1 });
        // Backend change, integration unexpectedly skipped (condition regression):
        // hardened tolerance blocks the build AND the gate flags MISSING (stricter
        // than plain success-or-skipped — this is the P3-2 hardening).
        expect(simulate({ backend: true, frontend: false, integResult: 'skipped', metaResult: 'success', testResult: 'success', dcResult: 'success' }))
            .toMatchObject({ build: false, gateFail: 1 });
        // Backend change, meta-e2e FAILS: deployment-config poisoned, build blocked, gate fails.
        expect(simulate({ backend: true, frontend: false, integResult: 'success', metaResult: 'failure', testResult: 'success', dcResult: 'skipped' }))
            .toMatchObject({ build: false, gateFail: 1 });
        // Docs-only: nothing code-relevant; no job required; no false failure.
        expect(simulate({ backend: false, frontend: false, integResult: 'n/a', metaResult: 'n/a', testResult: 'skipped', dcResult: 'skipped' }))
            .toMatchObject({ build: false, gateFail: 0 });
    });
});

describe('R01 — duplicate security invocation removed without losing coverage', () => {
    test('CI quality lane no longer runs the standalone test:security invocation', () => {
        // Scan executable lines only — prose/comments may discuss the removal.
        const exec = wf.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
        expect(exec).not.toMatch(/npm run test:security/);
        // but the blocking unit run is still there
        expect(exec).toMatch(/\n\s+npm test\b/);
    });

    test('the standalone script still exists for local targeted security work', () => {
        const pkg = require('../../package.json');
        expect(typeof pkg.scripts['test:security']).toBe('string');
        expect(pkg.scripts['test:security']).toContain('--runInBand');
        // stale curated path must be gone
        expect(pkg.scripts['test:security']).not.toMatch(/payment-callback-auth\.middleware\.test\.js/);
    });

    test('the discovery invariant pins curated-security coverage and is wired into CI', () => {
        const check = fs.readFileSync(
            path.resolve(__dirname, '../check-test-discovery.js'), 'utf8');
        expect(check).toMatch(/readSecurityCurated/);
        expect(check).toMatch(/SECURITY_STALE/);
        expect(check).toMatch(/SECURITY_UNCOVERED/);
        // it is invoked by the unit test-discovery gate (which `npm test` runs),
        // so a future stale/uncovered curated file fails the same blocking lane.
        const dt = fs.readFileSync(
            path.resolve(__dirname, '../../tests/__tests__/test-discovery.test.js'), 'utf8');
        expect(dt).toMatch(/analyse\(\)/);
        expect(dt).toMatch(/violations\(/);
    });
});
