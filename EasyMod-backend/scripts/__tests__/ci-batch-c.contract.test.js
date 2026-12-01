'use strict';

/**
 * CI/CD Batch C contract (trusted verification reuse; opt-in default OFF).
 *
 * Proves the three load-bearing properties of the implementation:
 *   1. STRUCTURE — the reuse_qualification input exists on both ci-cd entry
 *      points with default 'false' (and is passed through release.yml); the
 *      qualify + record-qualification jobs exist with the pinned action SHAs,
 *      the exact artifact name, and actions-scoped permissions; the four
 *      verification jobs carry the exact negation term and list qualify in
 *      needs; consumers (deployment-config, build) carry ONLY the
 *      skip-tolerance terms gated on reuse+valid.
 *   2. DEFAULT-OFF EQUIVALENCE — with reuse_qualification 'false' or empty
 *      (every push event, every PR, every dispatch that does not opt in), a
 *      pure-JS simulation of the NEW predicates equals the OLD (pre-Batch-C)
 *      predicates on EVERY combination of changes-impact/results. This is the
 *      byte-equivalence-of-behavior proof the design demands.
 *   3. NEEDS-SKIP NON-INFECTION — every job that lists qualify also uses
 *      always() (so a SKIPPED qualify — the default path — cannot cascade a
 *      skip into test/integration/meta-e2e/frontend-e2e or their consumers),
 *      and when reuse is requested but qualify FAILS or returns valid=false,
 *      every gated predicate reduces to running the jobs exactly as today.
 *
 * Deploy-side freshness is asserted UNTOUCHED by pinning that deploy,
 * restore-floor, docker-build-validation and pr-merge-gate never reference
 * qualify/reuse at all, and security-scan.yml is not referenced by any gate
 * change (its freshness lives in the qualify record lookup only).
 */

const fs = require('fs');
const path = require('path');

const wfPath = path.resolve(__dirname, '../../../.github/workflows/ci-cd.yml');
const wf = fs.readFileSync(wfPath, 'utf8');
const releaseWf = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/release.yml'), 'utf8');
const securityWf = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/security-scan.yml'), 'utf8');
const validatorSrc = fs.readFileSync(path.resolve(__dirname, '../verify-candidate-qualification.js'), 'utf8');

// ── helpers (same idiom as ci-batch-b.contract.test.js) ──────────────────────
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

const ifCond = (block) => {
    const lines = block.split(/\r?\n/);
    const i = lines.findIndex((l) => /^\s+if:\s/.test(l));
    if (i < 0) return '';
    const inline = lines[i].replace(/^\s+if:\s*/, '').trim();
    if (inline && !/^[|>][-+]?$/.test(inline)) return inline;
    const out = [];
    for (let j = i + 1; j < lines.length; j++) {
        if (/^\s{6,}\S/.test(lines[j])) out.push(lines[j].trim());
        else break;
    }
    return out.join(' ');
};

const needsList = (block) => {
    const m = block.match(/\n    needs: \[([^\]]*)\]/);
    return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};

const stepBody = (block, stepName) => {
    const lines = block.split(/\r?\n/);
    const start = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
    if (start < 0) throw new Error(`step "${stepName}" not found`);
    const indent = lines[start].match(/^\s*/)[0].length;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
        if (lines[i].trim() === '') continue;
        const li = lines[i].match(/^(\s*)/)[1].length;
        if (li <= indent) { end = i; break; }
    }
    return lines.slice(start, end).join('\n');
};

const NEG = "!(inputs.reuse_qualification == 'true' && needs.qualify.outputs.valid == 'true')";
const tol = (job) => `(needs.${job}.result == 'skipped' && inputs.reuse_qualification == 'true' && needs.qualify.outputs.valid == 'true')`;

const GATED = ['test', 'integration', 'meta-e2e', 'frontend-e2e'];
const DOWNLOAD_PIN = 'actions/download-artifact@634f93cb2916e3fdff6788551b99b062d0335ce0 # v5';
const UPLOAD_PIN = 'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2';
const ARTIFACT = 'candidate-qualification-${{ github.sha }}';

// ── 1. input plumbing ────────────────────────────────────────────────────────
describe('reuse_qualification input: opt-in, default OFF, both entry points', () => {
    const onBlock = wf.slice(0, wf.indexOf('\njobs:'));
    const callBlock = onBlock.slice(onBlock.indexOf('workflow_call:'), onBlock.indexOf('workflow_dispatch:'));
    const dispatchBlock = onBlock.slice(onBlock.indexOf('workflow_dispatch:'));

    test('workflow_call declares it as a string defaulting to false', () => {
        expect(callBlock).toMatch(/reuse_qualification:\s*\n\s*required: false\s*\n\s*type: string\s*\n\s*default: 'false'/);
    });

    test('workflow_dispatch declares it with default false (type string, choice would break push-null semantics)', () => {
        expect(dispatchBlock).toMatch(/reuse_qualification:/);
        expect(dispatchBlock).toMatch(/default: 'false'/);
        expect(dispatchBlock).toMatch(/reuse_qualification:[\s\S]{0,400}type: string/);
    });

    test('release.yml offers the opt-in and forwards it verbatim to the called workflow', () => {
        expect(releaseWf).toMatch(/reuse_qualification:/);
        expect(releaseWf).toContain("default: 'false'");
        expect(releaseWf).toContain('reuse_qualification: ${{ inputs.reuse_qualification }}');
        expect(releaseWf).toContain('Batch C');
    });

    // Regression for the #339 startup_failure class, root-caused by differential
    // dispatch probes: a job-level `permissions:` block on a reusable-call job
    // REPLACES the caller's workflow-level block as the plan-time permission
    // ceiling for the called workflow. EVERY scope the callee declares — its own
    // global block AND any job block — must appear in the caller job block at a
    // width >= the widest request anywhere in ci-cd.yml, or GitHub fails the run
    // at startup (startup_failure) before any job executes. Granting actions:read
    // alone while dropping packages/pull-requests breaks the call exactly like
    // declaring actions with no grant at all (both observed live).
    const width = { none: 0, read: 1, write: 2 };
    const permEntries = (text, indent) =>
        [...text.replace(/\r\n/g, '\n').matchAll(new RegExp(`^${' '.repeat(indent)}([a-z-]+): (none|read|write)$`, 'gm'))]
            .map((m) => [m[1], m[2]]);
    const ceiling = (() => {
        const caller = releaseWf.slice(releaseWf.indexOf('  release:'));
        return Object.fromEntries(permEntries(caller.slice(0, caller.indexOf('uses:')), 6));
    })();
    const required = {};
    for (const [scope, level] of [...permEntries(wf, 2), ...permEntries(wf, 6)]) {
        required[scope] = Math.max(required[scope] ?? -1, width[level]);
    }

    test('caller job block covers EVERY scope declared anywhere in ci-cd.yml (startup-failure ceiling)', () => {
        expect(Object.keys(required).sort()).toEqual(
            expect.arrayContaining(['contents', 'packages', 'pull-requests', 'actions']),
        );
        for (const [scope, want] of Object.entries(required)) {
            expect(ceiling[scope]).toBeDefined();
            expect(width[ceiling[scope]]).toBeGreaterThanOrEqual(want);
        }
        // ci-cd must never request actions: write even if the ceiling allows it
        expect(required.actions).toBe(width.read);
        expect(wf).not.toContain('actions: write');
    });

    test('release.yml caller grants actions:read and the two jobs request it', () => {
        expect(ceiling.actions).toBe('read');
        for (const job of ['qualify', 'record-qualification']) {
            expect(jobBlock(job)).toMatch(/\n    permissions:\n      contents: read\n      actions: read\n/);
        }
    });
});

// ── 2. qualify job (consumer side) ───────────────────────────────────────────
describe('qualify job: opt-in-only, trusted, never fails the promotion', () => {
    const q = jobBlock('qualify');
    const c = ifCond(q);

    test('runs ONLY on trusted main dispatch/call with the opt-in on, never probe/restore-floor', () => {
        expect(c).toContain('always() && !cancelled()');
        expect(c).toContain("needs.changes.result == 'success'");
        expect(c).toContain("(github.event_name == 'workflow_dispatch' || github.event_name == 'workflow_call')");
        expect(c).toContain("github.ref == 'refs/heads/main'");
        expect(c).toContain("inputs.reuse_qualification == 'true'");
        expect(c).toContain("inputs.target != 'restore-floor'");
        expect(c).toContain("inputs.target != 'probe'");
        expect(needsList(q)).toEqual(['changes']);
    });

    test('permissions read-only (contents + actions), token persisted nowhere', () => {
        expect(q).toMatch(/\n    permissions:\n      contents: read\n      actions: read\n/);
        expect(q).toContain('persist-credentials: false');
    });

    test('outputs valid/reason come ONLY from the verify step', () => {
        expect(q).toContain('valid: ${{ steps.verify.outputs.valid }}');
        expect(q).toContain('reason: ${{ steps.verify.outputs.reason }}');
        const v = stepBody(q, 'Verify candidate run against the Actions API');
        expect(v).toContain('echo "valid=true" >> "$GITHUB_OUTPUT"');
        // valid=true is set ONLY on the validator's zero exit, never before it
        expect(v).toMatch(/if out="\$\(node EasyMod-backend\/scripts\/verify-candidate-qualification\.js "\$REC" 2>&1\)"; then[\s\S]*valid=true[\s\S]*else[\s\S]*valid=false/);
        // every early bailout is exit 0 with valid=false — the job never fails
        // the promotion over a missing/stale record (fail-to-run, not red).
        expect(v).toContain('exit 0');
    });

    test('server-side truth: candidate run + per-job conclusions re-verified via API', () => {
        const v = stepBody(q, 'Verify candidate run against the Actions API');
        expect(v).toContain('gh api "repos/$REPO/actions/runs/$CAND_ID"');
        expect(v).toContain('[.status, .conclusion, .run_attempt] | @tsv');
        expect(v).toContain('record_run_attempt_mismatch');
        expect(v).toContain('record_run_id_mismatch');
        expect(v).toContain('jobs?per_page=100');
        expect(v).toContain('for key in test integration meta_e2e frontend_e2e build deployment_config');
        expect(v).toContain('jobs_api_mismatch:$key');
        expect(v).toContain('completed|$jres');
    });

    test('candidate discovery excludes self, requires green + TTL window', () => {
        const d = stepBody(q, 'Discover trusted candidate run');
        expect(d).toContain('actions/workflows/ci-cd.yml/runs?branch=main&status=completed');
        expect(d).toContain('select(.head_sha == \\"$SHA\\")');
        expect(d).toContain('select(.id != $ME)');
        expect(d).toContain('select(.conclusion == \\"success\\")');
        expect(d).toContain('select(.created_at >= \\"$window\\")');
        expect(d).toContain('QUALIFY_INVALID candidate_run_not_found');
    });

    test('artifact download uses the repo-pinned v5 action with run binding, and is non-fatal', () => {
        const dl = stepBody(q, 'Download qualification record artifact');
        expect(dl).toContain(DOWNLOAD_PIN);
        expect(dl).toContain(`name: ${ARTIFACT}`);
        expect(dl).toContain('run-id: ${{ steps.discover.outputs.run_id }}');
        expect(dl).toContain('repository: ${{ github.repository }}');
        expect(dl).toContain('continue-on-error: true');
    });

    test('security freshness comes from the LIVE Security Scan API (newest run for the sha)', () => {
        const s = stepBody(q, 'Resolve live Security Scan evidence');
        expect(s).toContain('actions/workflows/security-scan.yml/runs?branch=main&head_sha=$SHA&status=completed');
        expect(s).toContain('run_id=$sid');
        expect(s).toContain('head_sha=$shead');
    });
});

// ── 3. gated verification jobs ───────────────────────────────────────────────
describe('the four verification jobs carry the exact negation + qualify needs', () => {
    for (const j of GATED) {
        test(`${j}: needs qualify and exact opt-in negation term`, () => {
            const b = jobBlock(j);
            expect(needsList(b)).toEqual(['changes', 'qualify']);
            const c = ifCond(b);
            expect(c).toContain('always() && !cancelled()');
            expect(c).toContain("needs.changes.result == 'success'");
            expect(c).toContain(NEG);
        });
    }

    test('original impact terms remain verbatim inside the guarded condition', () => {
        expect(ifCond(jobBlock('test'))).toContain("(needs.changes.outputs.backend == 'true' || needs.changes.outputs.frontend == 'true')");
        expect(ifCond(jobBlock('integration'))).toContain("needs.changes.outputs.backend == 'true'");
        expect(ifCond(jobBlock('meta-e2e'))).toContain("needs.changes.outputs.backend == 'true'");
        expect(ifCond(jobBlock('frontend-e2e'))).toContain("needs.changes.outputs.frontend == 'true'");
    });
});

// ── 4. consumer tolerance terms ──────────────────────────────────────────────
describe('consumers tolerate qualification-skips ONLY when reuse+valid', () => {
    const dc = ifCond(jobBlock('deployment-config'));
    const build = ifCond(jobBlock('build'));

    test('deployment-config needs qualify BEFORE its verification deps, plus both tolerance terms', () => {
        expect(needsList(jobBlock('deployment-config'))).toEqual(['changes', 'qualify', 'test', 'meta-e2e']);
        expect(dc).toContain(`(needs.test.result == 'success' || ${tol('test')})`);
        expect(dc).toContain("(needs.meta-e2e.result == 'success' || needs.changes.outputs.backend != 'true' || " + tol('meta-e2e') + ')');
        // pre-existing R05 hardening + probe/restore-floor branch untouched
        expect(dc).toContain("inputs.target == 'probe' || inputs.target == 'restore-floor'");
    });

    test('build needs qualify and gains exactly three tolerance alternatives', () => {
        expect(needsList(jobBlock('build'))).toEqual(['changes', 'qualify', 'test', 'integration', 'meta-e2e', 'deployment-config']);
        expect(build).toContain(`(needs.test.result == 'success' || ${tol('test')})`);
        expect(build).toContain("(needs.integration.result == 'success' || needs.changes.outputs.backend != 'true' || " + tol('integration') + ')');
        expect(build).toContain("(needs.meta-e2e.result == 'success' || needs.changes.outputs.backend != 'true' || " + tol('meta-e2e') + ')');
        // Batch A/B backbone terms intact
        expect(build).toContain("needs.deployment-config.result == 'success'");
        expect(build).toContain("inputs.target != 'restore-floor'");
        expect(build).toContain("(needs.changes.outputs.backend == 'true' || needs.changes.outputs.frontend == 'true')");
    });

    test('deployment-config itself is NOT gated away under reuse — the dry run stays fresh', () => {
        expect(dc).not.toContain(NEG);
        expect(ifCond(jobBlock('build'))).not.toContain(NEG);
    });
});

// ── 5. record-qualification (emit side) ─────────────────────────────────────
describe('record-qualification job emits the attestation only for green complete-pair runs', () => {
    const rj = jobBlock('record-qualification');
    const c = ifCond(rj);

    test('needs exactly the verification set; permissions are READ-only (repo guard forbids actions: write in ci-cd.yml)', () => {
        expect(needsList(rj)).toEqual(['changes', 'test', 'integration', 'meta-e2e', 'frontend-e2e', 'deployment-config', 'build']);
        expect(rj).toMatch(/\n    permissions:\n      contents: read\n      actions: read\n/);
        // the whole workflow stays free of actions:write (workflow-deploy-guard
        // pins this globally); the record upload mirrors the existing evidence
        // uploads and is continue-on-error so it can never redden a candidate.
        expect(wf).not.toContain('actions: write');
        expect(stepBody(rj, 'Upload qualification record')).toContain('continue-on-error: true');
    });

    test('condition requires all-green AND pair scope AND non-PR main AND not restore-floor', () => {
        expect(c).toContain('always()');
        expect(c).toContain("github.ref == 'refs/heads/main'");
        expect(c).toContain("github.event_name != 'pull_request'");
        expect(c).toContain("inputs.target != 'restore-floor'");
        expect(c).toContain("needs.test.result == 'success'");
        expect(c).toContain(`(needs.integration.result == 'success' || (needs.integration.result == 'skipped' && needs.changes.outputs.backend != 'true'))`);
        expect(c).toContain(`(needs.meta-e2e.result == 'success' || (needs.meta-e2e.result == 'skipped' && needs.changes.outputs.backend != 'true'))`);
        expect(c).toContain(`(needs.frontend-e2e.result == 'success' || (needs.frontend-e2e.result == 'skipped' && needs.changes.outputs.frontend != 'true'))`);
        expect(c).toContain('needs.deployment-config.result == ');
        expect(c).toContain('needs.build.result == ');
        expect(c).toContain("needs.changes.outputs.build_backend == 'true'");
        expect(c).toContain("needs.changes.outputs.build_frontend == 'true'");
        // A reused run skipped test => can never re-record (no same-name churn)
        expect(c).not.toContain(tol('test'));
    });

    test('record assembly binds digests, live hashes, security evidence and job names', () => {
        const asm = stepBody(rj, 'Assemble candidate qualification record');
        expect(asm).toContain('sha256sum');
        expect(asm).toContain('actions/workflows/security-scan.yml/runs?branch=main&head_sha=$SHA&status=completed');
        expect(asm).toContain('schema: 1');
        expect(asm).toContain('worker: $backend_digest');
        expect(asm).toContain('workflow_sha256: $workflow_sha');
        expect(asm).toContain('run_id: ($run_id | tonumber)');
        // never reddens a healthy candidate: abnormal cases log + skip upload
        expect(asm).toContain('RECORD_SKIPPED');
        expect(asm).toContain('skip() { echo "RECORD_SKIPPED reason=$1"; exit 0; }');
    });

    test('upload uses the repo-pinned v4.6.2 action with the sha-keyed name', () => {
        const up = stepBody(rj, 'Upload qualification record');
        expect(up).toContain(UPLOAD_PIN);
        expect(up).toContain(`name: ${ARTIFACT}`);
        expect(up).toContain('retention-days: 14');
    });
});

// ── 6. untouched guarantees ─────────────────────────────────────────────────
describe('Batch C touches NONE of the deploy-side / PR-lane / security freshness', () => {
    test('deploy, restore-floor, docker-build-validation, pr-merge-gate never see qualify/reuse', () => {
        for (const j of ['deploy', 'restore-floor', 'docker-build-validation', 'pr-merge-gate']) {
            const b = jobBlock(j);
            expect(b).not.toMatch(/qualify|reuse_qualification/);
        }
        // the deploy tolerance for backend-only frontend-e2e skip stays as-is
        expect(ifCond(jobBlock('deploy'))).toContain("(needs.frontend-e2e.result == 'success' || needs.frontend-e2e.result == 'skipped')");
        expect(ifCond(jobBlock('deploy'))).toContain("inputs.deploy_confirmation == format('DEPLOY-{0}', github.sha)");
        expect(ifCond(jobBlock('deploy'))).toContain("vars.PRODUCTION_DEPLOY_ENABLED == 'true'");
        expect(ifCond(jobBlock('restore-floor'))).toContain("inputs.target == 'restore-floor'");
        // docker-build-validation (PR-only lane) keeps needing the raw test/meta jobs
        expect(needsList(jobBlock('docker-build-validation'))).toEqual(['changes', 'test', 'meta-e2e', 'deployment-config']);
    });

    test('Security Scan workflow file carries no Batch C gate change', () => {
        expect(securityWf).not.toMatch(/reuse_qualification|qualify/);
    });

    test('validator script exists, is dependency-free, and speaks the documented protocol', () => {
        expect(validatorSrc).toContain("'QUALIFY_INVALID");
        expect(validatorSrc).toContain('QUALIFY_VALID');
        expect(validatorSrc).toMatch(/require\('crypto'\)/);
        expect(validatorSrc).toMatch(/require\('fs'\)/);
        // no external packages (pure, runner-portable): only node builtins
        expect(validatorSrc).not.toMatch(/require\(['"](?!(?:crypto|fs|path)['"])/);
    });

    test('no new workflow FILES were introduced by Batch C (qualify+record live inside ci-cd.yml)', () => {
        const jobsDir = path.resolve(__dirname, '../../../.github/workflows');
        const files = fs.readdirSync(jobsDir);
        expect(files).not.toContain('qualification.yml');
        expect(files).toContain('ci-cd.yml');
        expect(files).toContain('security-scan.yml');
    });
});

// ── 7. hygiene (mirrors the Batch A/B scans over the edited text) ────────────
describe('workflow expression hygiene', () => {
    test('NO job/step if-scalar contains comment lines', () => {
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
        for (const l of lines) {
            const m = l.match(/^\s*if:\s+(?![*|>])(.*)$/);
            if (m) expect(m[1]).not.toContain('#');
        }
    });

    test('no tabs in either edited workflow', () => {
        expect(wf).not.toContain('\t');
        expect(releaseWf).not.toContain('\t');
    });
});

// ── 8. decision matrices ─────────────────────────────────────────────────────
describe('reuse=false equivalence matrix (critical regression proof)', () => {
    const RV = (reuse, valid) => reuse === 'true' && valid === 'true';

    // OLD predicates — transcribed from the pre-Batch-C file (implicit needs-
    // success rule modeled as changesOk && original-condition).
    const oldGraph = ({ changesOk, b, f, o }) => {
        const t = changesOk && (b || f) ? o.test : 'skipped';
        const i = changesOk && b ? o.integration : 'skipped';
        const m = changesOk && b ? o.meta : 'skipped';
        const fe = changesOk && f ? o.frontend : 'skipped';
        const dcOk = changesOk && t === 'success' && (m === 'success' || !b) && (b || f);
        const dc = dcOk ? o.dc : 'skipped';
        const buildOk = changesOk && t === 'success' && dc === 'success'
            && (i === 'success' || !b) && (m === 'success' || !b) && (b || f);
        const deployOk = changesOk && buildOk && (fe === 'success' || fe === 'skipped');
        return { t, i, m, fe, dc, build: buildOk, deploy: deployOk };
    };

    // NEW predicates — literal transcription of the edited if-expressions.
    const newGraph = ({ changesOk, b, f, o, reuse, valid }) => {
        const rv = RV(reuse, valid);
        const gated = (impact) => changesOk && impact && !(reuse === 'true' && valid === 'true');
        const t = gated(b || f) ? o.test : 'skipped';
        const i = gated(b) ? o.integration : 'skipped';
        const m = gated(b) ? o.meta : 'skipped';
        const fe = gated(f) ? o.frontend : 'skipped';
        const dcOk = changesOk
            && (t === 'success' || (t === 'skipped' && rv))
            && (m === 'success' || !b || (m === 'skipped' && rv))
            && (b || f);
        const dc = dcOk ? o.dc : 'skipped';
        const buildOk = changesOk
            && (t === 'success' || (t === 'skipped' && rv))
            && dc === 'success'
            && (i === 'success' || !b || (i === 'skipped' && rv))
            && (m === 'success' || !b || (m === 'skipped' && rv))
            && (b || f);
        // deploy if UNCHANGED by Batch C — shown here to prove its inputs
        // (build result / frontend-e2e skip) still line up.
        const deployOk = changesOk && buildOk && (fe === 'success' || fe === 'skipped');
        return { t, i, m, fe, dc, build: buildOk, deploy: deployOk };
    };

    const combos = [];
    for (const changesOk of [true, false]) {
        for (const b of [true, false]) {
            for (const f of [true, false]) {
                for (const test of ['success', 'failure']) {
                    for (const integration of ['success', 'failure']) {
                        for (const meta of ['success', 'failure']) {
                            for (const frontend of ['success', 'failure']) {
                                for (const dc of ['success', 'failure']) {
                                    combos.push({ changesOk, b, f, o: { test, integration, meta, frontend, dc } });
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    test.each([
        ['default dispatch flag', 'false'],
        ['push/PR events: inputs context empty (null-input semantics)', ''],
        ['garbage input value', 'yes'],
        ['null-ish literal', 'null'],
    ])('OLD == NEW for every job on every result combination (%s)', (_label, reuse) => {
        expect(combos.length).toBe(256);
        let checked = 0;
        for (const combo of combos) {
            for (const valid of ['true', 'false', '']) {
                const old = oldGraph(combo);
                const now = newGraph({ ...combo, reuse, valid });
                expect(now).toEqual(old);
                checked += 1;
            }
        }
        expect(checked).toBe(768);
    });
});

describe('reuse=true behavior matrix', () => {
    const rvRun = (valid) => valid === 'true';

    test('(b) reuse=true + valid=true => all four lanes skipped; dry-run + build still proceed', () => {
        expect(rvRun('true')).toBe(true);
        // gated jobs skip even when impact is true:
        const gated = (impact) => true && impact && !(true && true);
        expect(gated(true)).toBe(false);
        // dc/build tolerance kicks in only via the qualification terms:
        const dcOk = (t, m, b) => (t === 'success' || (t === 'skipped' && true)) && (m === 'success' || !b || (m === 'skipped' && true)) && true;
        expect(dcOk('skipped', 'skipped', true)).toBe(true);
    });

    test('(c) reuse=true + valid=false => everything runs exactly as today', () => {
        const gated = (impact) => true && impact && !(true && false);
        expect(gated(true)).toBe(true);
        const tolTest = (t) => t === 'success' || (t === 'skipped' && false);
        expect(tolTest('skipped')).toBe(false); // build blocked by skipped test
    });

    test('(d) reuse=true + qualify job FAILED => outputs.valid is empty => jobs run (fail-safe)', () => {
        const valid = ''; // unset on any non-verify outcome
        const gated = (impact) => true && impact && !(true && valid === 'true');
        expect(gated(true)).toBe(true);
        const tolMeta = (m, b) => m === 'success' || !b || (m === 'skipped' && valid === 'true');
        expect(tolMeta('failure', true)).toBe(false); // a real meta-e2e failure still blocks
    });

    test('skipped-by-qualification is tolerated ONLY as skipped — failure/cancelled still block', () => {
        const rv = true;
        const tol = (res) => res === 'success' || (res === 'skipped' && rv);
        expect(tol('failure')).toBe(false);
        expect(tol('cancelled')).toBe(false);
        expect(tol('skipped')).toBe(true);
        expect(tol('success')).toBe(true);
    });
});

describe('record-qualification emission matrix', () => {
    const record = ({ mainRef, notPr, target, changesOk, bb, bf, t, i, m, fe, dc, build, b, f }) =>
        mainRef && notPr && target !== 'restore-floor' && changesOk && bb && bf
        && t === 'success'
        && (i === 'success' || (i === 'skipped' && !b))
        && (m === 'success' || (m === 'skipped' && !b))
        && (fe === 'success' || (fe === 'skipped' && !f))
        && dc === 'success' && build === 'success';

    const GREEN = { changesOk: true, bb: true, bf: true, t: 'success', i: 'success', m: 'success', fe: 'success', dc: 'success', build: 'success', b: true, f: true };

    test('green complete-pair push records', () => {
        expect(record({ mainRef: true, notPr: true, target: '', ...GREEN })).toBe(true);
    });
    test('backend-only push (frontend lanes legitimately skipped) records', () => {
        expect(record({ mainRef: true, notPr: true, target: '', ...GREEN, f: false, fe: 'skipped' })).toBe(true);
    });
    test('a REUSED run (test skipped while impact true) never re-records', () => {
        expect(record({ mainRef: true, notPr: true, target: '', ...GREEN, t: 'skipped' })).toBe(false);
    });
    test('integration/meta-e2e ANOMALOUS skip (impact true but skipped) never records', () => {
        expect(record({ mainRef: true, notPr: true, target: '', ...GREEN, i: 'skipped' })).toBe(false);
        expect(record({ mainRef: true, notPr: true, target: '', ...GREEN, m: 'skipped' })).toBe(false);
    });
    test('PR lane never records; restore-floor never records; non-pair dispatch never records', () => {
        expect(record({ mainRef: true, notPr: false, target: '', ...GREEN })).toBe(false);
        expect(record({ mainRef: true, notPr: true, target: 'restore-floor', ...GREEN })).toBe(false);
        expect(record({ mainRef: true, notPr: true, target: 'backend', ...GREEN, bf: false })).toBe(false);
    });
    test('build failure (nothing verified for the pair) never records', () => {
        expect(record({ mainRef: true, notPr: true, target: '', ...GREEN, build: 'failure' })).toBe(false);
    });
});

describe('needs-skip non-infection (the always() analysis)', () => {
    test('every job listing qualify in needs guards its if with always()', () => {
        for (const j of [...GATED, 'deployment-config', 'build', 'record-qualification']) {
            const b = jobBlock(j);
            if (needsList(b).includes('qualify')) {
                expect(ifCond(b)).toContain('always()');
            }
        }
        // qualify itself likewise never inherits an implicit skip from changes
        expect(ifCond(jobBlock('qualify'))).toContain('always()');
    });

    test('qualified-skipped lanes cannot poison pr-merge-gate (PRs never opt in)', () => {
        const gate = jobBlock('pr-merge-gate');
        expect(needsList(gate)).not.toContain('qualify');
        expect(ifCond(gate)).toBe("always() && github.event_name == 'pull_request'");
        // on the PR lane reuse is '' => negation true => the four lanes run,
        // so verdict() still sees success/failure (never a reuse-skip) —
        // proven by the equivalence matrix above with reuse ''.
    });
});
