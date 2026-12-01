'use strict';

/**
 * CI/CD Batch C — verify-candidate-qualification.js unit matrix.
 *
 * The validator is the whole fail-closed contract behind skipping the four
 * source-verification jobs: it MUST accept exactly one record shape (the one
 * the record-qualification job emits, re-verified against the live checkout)
 * and reject every other case with a QUALIFY_INVALID reason, exit 1.
 *
 * Tests spawn the real script with node (spawnSync) against a temp sandbox
 * whose live files have known contents, so every drift check is exercised
 * against real bytes — no mocking. NOW_EPOCH/TTL_SECONDS are pinned for
 * determinism (the workflow uses wall-clock defaults).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '../verify-candidate-qualification.js');

const NOW = 1780000000; // fixed epoch seconds used across all cases
const SHA = 'a'.repeat(40);
const REPO = 'mr3826/easymoderator';
const D_BE = `sha256:${'b'.repeat(64)}`;
const D_FE = `sha256:${'c'.repeat(64)}`;
const iso = (epoch) => new Date(epoch * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

const LIVE_FILES = {
    'package-lock.json': 'LOCK-ROOT\n',
    'EasyMod-frontend/package-lock.json': 'LOCK-FRONTEND\n',
    'EasyMod-growth/package-lock.json': 'LOCK-GROWTH\n',
    'EasyMod-backend/Dockerfile': 'FROM backend-base\n',
    'EasyMod-frontend/Dockerfile': 'FROM frontend-base\n',
    '.github/workflows/ci-cd.yml': 'name: CI / CD\n',
};
const hex = (content) => crypto.createHash('sha256').update(content).digest('hex');

let sandbox;
let recordPath;

beforeAll(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-sandbox-'));
    for (const [rel, content] of Object.entries(LIVE_FILES)) {
        const abs = path.join(sandbox, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
    }
    recordPath = path.join(sandbox, 'candidate-qualification.json');
});

afterAll(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
});

const validRecord = () => ({
    schema: 1,
    repo: REPO,
    sha: SHA,
    ref: 'refs/heads/main',
    run_id: 46565309969,
    run_attempt: 1,
    built_at: iso(NOW - 3600),
    impact: { backend: true, frontend: true },
    jobs: {
        test: { name: 'Quality fast (affected backend/frontend)', result: 'success' },
        integration: { name: 'Backend integration (PostgreSQL + Redis)', result: 'success' },
        meta_e2e: { name: 'Meta-shaped E2E (AI trust boundary)', result: 'success' },
        frontend_e2e: { name: 'EasyModerator frontend Playwright (mock-only)', result: 'success' },
        build: { name: 'Build & publish immutable images', result: 'success' },
        deployment_config: { name: 'Deployment configuration dry run', result: 'success' },
    },
    digests: { backend: D_BE, worker: D_BE, frontend: D_FE },
    inputs: {
        lockfile_sha256: {
            root: hex(LIVE_FILES['package-lock.json']),
            frontend: hex(LIVE_FILES['EasyMod-frontend/package-lock.json']),
            growth: hex(LIVE_FILES['EasyMod-growth/package-lock.json']),
        },
        dockerfile_sha256: {
            backend: hex(LIVE_FILES['EasyMod-backend/Dockerfile']),
            frontend: hex(LIVE_FILES['EasyMod-frontend/Dockerfile']),
        },
    },
    workflow_sha256: hex(LIVE_FILES['.github/workflows/ci-cd.yml']),
    security: {
        run_id: 987654321,
        head_sha: SHA,
        conclusion: 'success',
        created_at: iso(NOW - 3000),
    },
});

const run = (record, env = {}) => {
    fs.writeFileSync(recordPath, typeof record === 'string' ? record : JSON.stringify(record));
    const res = spawnSync(process.execPath, [SCRIPT, recordPath], {
        encoding: 'utf8',
        env: {
            PATH: process.env.PATH,
            SYSTEMROOT: process.env.SYSTEMROOT,
            EXPECTED_SHA: SHA,
            REPO,
            NOW_EPOCH: String(NOW),
            SEC_HEAD_SHA: SHA,
            SEC_RUN_ID: String((record && record.security && record.security.run_id) || 987654321),
            LIVE_ROOT: sandbox,
            ...env,
        },
    });
    return { code: res.status, out: `${res.stdout || ''}${res.stderr || ''}` };
};

// Deep-set helper: mutate ONE field of an otherwise-valid record.
const tamper = (fn) => {
    const r = validRecord();
    fn(r);
    return r;
};

const expectInvalid = (record, reason, env) => {
    const { code, out } = run(record, env);
    expect({ code, hit: out.includes(`QUALIFY_INVALID ${reason}`) }).toEqual({ code: 1, hit: true });
    // no VALID line may ever accompany a rejection
    expect(out).not.toContain('QUALIFY_VALID');
};

const expectValid = (record, env) => {
    const { code, out } = run(record, env);
    expect(code).toBe(0);
    expect(out).toContain('QUALIFY_VALID');
    expect(out).not.toContain('QUALIFY_INVALID');
};

describe('happy path (the exact record-qualification job shape)', () => {
    test('fully consistent record => QUALIFY_VALID, exit 0', () => {
        expectValid(validRecord());
    });

    test('VALID detail names the bound sha/run/digests for the log', () => {
        const { out } = run(validRecord());
        expect(out).toContain(`sha=${SHA}`);
        expect(out).toContain('backend_digest=' + D_BE);
        expect(out).toContain('frontend_digest=' + D_FE);
    });

    test('skipped backend lanes are legal when impact says they never ran', () => {
        const r = tamper((x) => {
            x.impact = { backend: false, frontend: true };
            x.jobs.integration.result = 'skipped';
            x.jobs.meta_e2e.result = 'skipped';
        });
        expectValid(r);
    });

    test('all four lanes skipped with impact false/false — but build/dc still required success', () => {
        const r = tamper((x) => {
            x.impact = { backend: false, frontend: false };
            for (const k of ['test', 'integration', 'meta_e2e', 'frontend_e2e']) x.jobs[k].result = 'skipped';
        });
        expectValid(r);
    });
});

describe('identity + schema tampering => INVALID', () => {
    test('schema !== 1', () => expectInvalid(tamper((r) => { r.schema = 2; }), 'schema_unsupported'));
    test('schema missing', () => expectInvalid(tamper((r) => { delete r.schema; }), 'schema_unsupported'));
    test('repo mismatch', () => expectInvalid(tamper((r) => { r.repo = 'evil/other'; }), 'repo_mismatch'));
    test('sha mismatch vs EXPECTED_SHA', () => expectInvalid(tamper((r) => { r.sha = 'f'.repeat(40); }), 'sha_mismatch'));
    test('sha not 40-hex', () => expectInvalid(tamper((r) => { r.sha = 'abc123'; }), 'sha_invalid'));
    test('ref not refs/heads/main', () => expectInvalid(tamper((r) => { r.ref = 'refs/heads/dev'; }), 'ref_unsupported'));
    test('EXPECTED_SHA env invalid', () => expectInvalid(validRecord(), 'env_expected_sha_invalid', { EXPECTED_SHA: 'nope' }));
    test('REPO env missing', () => expectInvalid(validRecord(), 'env_repo_missing', { REPO: '' }));
});

describe('staleness (TTL) => INVALID', () => {
    test('built_at older than default TTL', () => {
        expectInvalid(tamper((r) => { r.built_at = iso(NOW - 86400 - 10); }), 'built_at_outside_ttl');
    });
    test('built_at inside default TTL but outside pinned short TTL', () => {
        expectInvalid(tamper((r) => { r.built_at = iso(NOW - 120); }), 'built_at_outside_ttl', { TTL_SECONDS: '60' });
    });
    test('built_at unparsable', () => expectInvalid(tamper((r) => { r.built_at = 'yesterday-ish'; }), 'built_at_unparsable'));
    test('run_id must be a positive integer', () => expectInvalid(tamper((r) => { r.run_id = 0; }), 'run_id_invalid'));
    test('run_id non-integer', () => expectInvalid(tamper((r) => { r.run_id = '12345'; }), 'run_id_invalid'));
    test('run_attempt must be >= 1', () => expectInvalid(tamper((r) => { r.run_attempt = 0; }), 'run_attempt_invalid'));
});

describe('jobs map semantics => INVALID for any non-success/skipped-legal result', () => {
    test('integration failure', () => expectInvalid(tamper((r) => { r.jobs.integration.result = 'failure'; }), 'job_result_invalid:integration'));
    test('test cancelled', () => expectInvalid(tamper((r) => { r.jobs.test.result = 'cancelled'; }), 'job_result_invalid:test'));
    test('meta_e2e skipped WITH backend impact', () => expectInvalid(tamper((r) => { r.jobs.meta_e2e.result = 'skipped'; }), 'job_result_invalid:meta_e2e'));
    test('frontend_e2e skipped WITH frontend impact', () => expectInvalid(tamper((r) => { r.jobs.frontend_e2e.result = 'skipped'; }), 'job_result_invalid:frontend_e2e'));
    test('test skipped with impact backend=true,frontend=false', () => {
        expectInvalid(tamper((r) => {
            r.impact = { backend: true, frontend: false };
            r.jobs.test.result = 'skipped';
        }), 'job_result_invalid:test');
    });
    test('integration skipped with impact backend=false is legal (covered in happy path)', () => {
        expectValid(tamper((r) => {
            r.impact = { backend: false, frontend: true };
            r.jobs.integration.result = 'skipped';
        }));
    });
    test('build must be success, not skipped', () => expectInvalid(tamper((r) => { r.jobs.build.result = 'skipped'; }), 'job_result_invalid:build'));
    test('deployment_config must be success, not failure', () => expectInvalid(tamper((r) => { r.jobs.deployment_config.result = 'failure'; }), 'job_result_invalid:deployment_config'));
    test('missing jobs key', () => expectInvalid(tamper((r) => { delete r.jobs.frontend_e2e; }), 'job_result_invalid:frontend_e2e'));
    test('jobs entry not an object', () => expectInvalid(tamper((r) => { r.jobs.test = 'success'; }), 'job_result_invalid:test'));
    test('jobs map missing entirely', () => expectInvalid(tamper((r) => { delete r.jobs; }), 'jobs_missing'));
    test('impact not boolean', () => expectInvalid(tamper((r) => { r.impact.backend = 'true'; }), 'impact_invalid'));
    test('impact missing', () => expectInvalid(tamper((r) => { delete r.impact; }), 'impact_invalid'));
});

describe('digest integrity => INVALID', () => {
    test('backend digest bad format', () => expectInvalid(tamper((r) => { r.digests.backend = 'sha256:deadbeef'; }), 'digest_format_invalid:backend'));
    test('frontend digest missing sha256 prefix', () => expectInvalid(tamper((r) => { r.digests.frontend = 'c'.repeat(64); }), 'digest_format_invalid:frontend'));
    test('worker digest must equal backend', () => expectInvalid(tamper((r) => { r.digests.worker = D_FE; }), 'worker_digest_mismatch'));
    test('worker key missing => mismatch', () => expectInvalid(tamper((r) => { delete r.digests.worker; }), 'worker_digest_mismatch'));
    test('digests map missing', () => expectInvalid(tamper((r) => { delete r.digests; }), 'digests_missing'));
});

describe('build-input / workflow drift vs the LIVE checkout => INVALID', () => {
    test('lockfile root drift (record hash != live file)', () => {
        expectInvalid(tamper((r) => { r.inputs.lockfile_sha256.root = 'd'.repeat(64); }), 'lockfile_drift:root');
    });
    test('lockfile frontend drift', () => {
        expectInvalid(tamper((r) => { r.inputs.lockfile_sha256.frontend = 'e'.repeat(64); }), 'lockfile_drift:frontend');
    });
    test('lockfile growth drift', () => {
        expectInvalid(tamper((r) => { r.inputs.lockfile_sha256.growth = 'f'.repeat(64); }), 'lockfile_drift:growth');
    });
    test('dockerfile backend drift', () => {
        expectInvalid(tamper((r) => { r.inputs.dockerfile_sha256.backend = '0'.repeat(64); }), 'dockerfile_drift:backend');
    });
    test('dockerfile frontend drift', () => {
        expectInvalid(tamper((r) => { r.inputs.dockerfile_sha256.frontend = '1'.repeat(64); }), 'dockerfile_drift:frontend');
    });
    test('workflow drift (candidate and promotion must share release logic)', () => {
        expectInvalid(tamper((r) => { r.workflow_sha256 = '2'.repeat(64); }), 'workflow_drift');
    });
    test('live file missing fails closed', () => {
        expectInvalid(validRecord(), 'live_file_missing:lockfile_growth', { LIVE_LOCKFILE_GROWTH: path.join(sandbox, 'does-not-exist.json') });
    });
    test('record hash not 64-hex => hash_invalid (no live read attempted)', () => {
        expectInvalid(tamper((r) => { r.inputs.lockfile_sha256.root = 'short'; }), 'lockfile_root_hash_invalid');
    });
    test('inputs missing', () => expectInvalid(tamper((r) => { delete r.inputs; }), 'inputs_missing'));
    test('lockfile block missing', () => expectInvalid(tamper((r) => { delete r.inputs.lockfile_sha256; }), 'lockfile_hashes_missing'));
    test('dockerfile block missing', () => expectInvalid(tamper((r) => { delete r.inputs.dockerfile_sha256; }), 'dockerfile_hashes_missing'));
    test('LIVE_ROOT override changes every comparison', () => {
        const other = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-other-'));
        try {
            expectInvalid(validRecord(), 'live_file_missing:lockfile_root', { LIVE_ROOT: other });
        } finally {
            fs.rmSync(other, { recursive: true, force: true });
        }
    });
});

describe('security evidence (record fields + caller-provided live env)', () => {
    test('record conclusion not success', () => expectInvalid(tamper((r) => { r.security.conclusion = 'failure'; }), 'security_conclusion_not_success'));
    test('record run_id zero/missing', () => expectInvalid(tamper((r) => { r.security.run_id = 0; }), 'security_run_id_invalid'));
    test('record created_at stale', () => {
        expectInvalid(tamper((r) => { r.security.created_at = iso(NOW - 86400 - 5); }), 'security_created_outside_ttl', { SEC_RUN_ID: '987654321' });
    });
    test('record created_at unparsable', () => expectInvalid(tamper((r) => { r.security.created_at = 'soon'; }), 'security_created_unparsable'));
    test('SEC_HEAD_SHA (live) mismatch vs EXPECTED_SHA', () => expectInvalid(validRecord(), 'security_head_sha_mismatch', { SEC_HEAD_SHA: 'e'.repeat(40) }));
    test('SEC_RUN_ID (live newest scan) != record.security.run_id => repudiated', () => expectInvalid(validRecord(), 'security_run_id_repudiated', { SEC_RUN_ID: '111111' }));
    test('SEC_RUN_ID env missing => invalid (fail closed)', () => expectInvalid(validRecord(), 'env_sec_run_id_missing', { SEC_RUN_ID: '' }));
    test('SEC_HEAD_SHA env missing => invalid (fail closed)', () => expectInvalid(validRecord(), 'env_sec_head_sha_missing', { SEC_HEAD_SHA: '' }));
    test('security block missing', () => expectInvalid(tamper((r) => { delete r.security; }), 'security_missing'));
});

describe('malformed record handling', () => {
    test('not JSON', () => expectInvalid('this is not json {{{', 'record_not_json'));
    test('top-level array not object', () => expectInvalid('[1,2,3]', 'record_not_object'));
    test('null json', () => expectInvalid('null', 'record_not_object'));
    test('unreadable path', () => {
        const { code, out } = run(validRecord());
        void code; void out;
        const res = spawnSync(process.execPath, [SCRIPT, path.join(sandbox, 'nope.json')], { encoding: 'utf8' });
        expect(res.status).toBe(1);
        expect(res.stdout).toContain('QUALIFY_INVALID record_unreadable');
    });
    test('missing argv record path', () => {
        const res = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
        expect(res.status).toBe(1);
        expect(res.stdout).toContain('QUALIFY_INVALID record_path_missing');
    });
});
