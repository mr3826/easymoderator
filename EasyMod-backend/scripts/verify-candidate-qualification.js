#!/usr/bin/env node
'use strict';

/**
 * CI/CD Batch C — candidate qualification record validator.
 *
 * Usage:
 *   node verify-candidate-qualification.js <record.json>
 *
 * Reads a `candidate-qualification.json` record emitted by a trusted green
 * main candidate run (see the `record-qualification` job in ci-cd.yml) and
 * decides whether a later promotion run may treat that candidate's four
 * source-verification jobs (test / integration / meta-e2e / frontend-e2e) as
 * already done. It is deliberately PURE and dependency-free (node builtins
 * only) so it is unit-testable via spawnSync and safe inside any checkout.
 *
 * Environment contract (all required unless a default is shown):
 *   EXPECTED_SHA   40-hex SHA of the promotion run (github.sha)
 *   REPO           "owner/name" of the repository (github.repository)
 *   TTL_SECONDS    record/security freshness window (default 86400)
 *   NOW_EPOCH      fixed "now" in unix seconds (default: wall clock; the
 *                  workflow passes nothing — tests pin it for determinism)
 *   SEC_HEAD_SHA   head_sha of the NEWEST completed Security Scan run for the
 *                  candidate SHA (caller fetched live via the Actions API)
 *   SEC_RUN_ID     that run's id (caller fetched live; anti-swap pin)
 *   LIVE_ROOT      repo-relative base for live files (default '.')
 *   LIVE_LOCKFILE_ROOT / LIVE_LOCKFILE_FRONTEND / LIVE_LOCKFILE_GROWTH /
 *   LIVE_DOCKERFILE_BACKEND / LIVE_DOCKERFILE_FRONTEND / LIVE_WORKFLOW
 *                  optional full-path overrides of each live file
 *
 * Output protocol (consumed by the `qualify` job and by unit tests):
 *   success -> exit 0, prints  QUALIFY_VALID <details>
 *   failure -> exit 1, prints one QUALIFY_INVALID <reason> line per failure
 * Every check is fail-closed: a missing field, unreadable live file or unset
 * env var means INVALID, and the calling workflow then runs every
 * verification job exactly as it did before Batch C.
 *
 * What this validator does NOT do (owned by the workflow's qualify steps,
 * which have API access): cross-checking the record's per-job conclusions
 * against the Actions API (server-side truth), run status/attempt liveness.
 * What it never touches: deployment-side freshness (dry run, DB probe,
 * health, runtime verification, digests/rollback validators) — Batch C
 * reuses SOURCE VERIFICATION only; authorization is never reused.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HEX64 = /^[0-9a-f]{64}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

// Which impact flag(s) make a verification job "required" — mirrors the
// per-job `if:` gates in ci-cd.yml (test runs when either side changed).
const REQUIRED_WHEN = {
    test: (impact) => impact.backend || impact.frontend,
    integration: (impact) => impact.backend,
    meta_e2e: (impact) => impact.backend,
    frontend_e2e: (impact) => impact.frontend,
};
// These two must always be 'success' in a qualified record (they gate the
// build inputs and the release-logic revision).
const ALWAYS_SUCCESS_JOBS = ['build', 'deployment_config'];

const reasons = [];
const fail = (reason) => reasons.push(reason);

function readEnvInt(name, dflt) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return dflt;
    const n = Number.parseInt(raw, 10);
    return Number.isNaN(n) ? Number.NaN : n;
}

function isoToEpoch(value) {
    if (typeof value !== 'string') return Number.NaN;
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? Number.NaN : Math.floor(ms / 1000);
}

// Streaming sha256 (hex) of a live file; rejects on any fs error.
function sha256File(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('error', reject);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

function livePath(overrideEnv, relDefault) {
    const override = process.env[overrideEnv];
    if (override) return override;
    const root = process.env.LIVE_ROOT || '.';
    return path.join(root, relDefault);
}

async function checkLiveHash(label, recorded, file, mismatchReason) {
    if (typeof recorded !== 'string' || !HEX64.test(recorded)) {
        fail(`${label}_hash_invalid`);
        return;
    }
    let live;
    try {
        live = await sha256File(file);
    } catch {
        fail(`live_file_missing:${label}`);
        return;
    }
    if (live !== recorded) fail(mismatchReason);
}

// Hash checks are async (streaming) while field checks are sync; queue the
// async ones and await them in main() before deciding.
const pendingHashChecks = [];
function queueLiveHash(label, store, key, relDefault, overrideEnv, mismatchReason) {
    const recorded = store === null || typeof store !== 'object' ? undefined : store[key];
    pendingHashChecks.push(checkLiveHash(label, recorded, livePath(overrideEnv, relDefault), mismatchReason));
}

function validate(record, expectedSha, repo, ttl, now) {
    if (record.schema !== 1) fail('schema_unsupported');
    if (record.repo !== repo) fail('repo_mismatch');

    if (typeof record.sha !== 'string' || !SHA40.test(record.sha)) {
        fail('sha_invalid');
    } else if (record.sha !== expectedSha) {
        fail('sha_mismatch');
    }
    if (record.ref !== 'refs/heads/main') fail('ref_unsupported');

    const builtAt = isoToEpoch(record.built_at);
    if (Number.isNaN(builtAt)) fail('built_at_unparsable');
    else if (Math.abs(now - builtAt) > ttl) fail('built_at_outside_ttl');

    if (!Number.isInteger(record.run_id) || record.run_id <= 0) fail('run_id_invalid');
    if (!Number.isInteger(record.run_attempt) || record.run_attempt < 1) fail('run_attempt_invalid');

    const impact = record.impact;
    const impactOk = impact !== null && typeof impact === 'object' && !Array.isArray(impact)
        && typeof impact.backend === 'boolean' && typeof impact.frontend === 'boolean';
    if (!impactOk) fail('impact_invalid');

    const jobs = record.jobs;
    if (jobs === null || typeof jobs !== 'object' || Array.isArray(jobs)) {
        fail('jobs_missing');
    } else if (impactOk) {
        for (const key of Object.keys(REQUIRED_WHEN)) {
            const entry = jobs[key];
            const result = entry !== null && typeof entry === 'object' ? entry.result : undefined;
            if (result === 'success') continue;
            if (result === 'skipped' && !REQUIRED_WHEN[key](impact)) continue;
            // covers: 'failure', 'cancelled', 'skipped'-with-impact-true,
            // missing key, non-object entry, any other string.
            fail(`job_result_invalid:${key}`);
        }
        for (const key of ALWAYS_SUCCESS_JOBS) {
            const entry = jobs[key];
            const result = entry !== null && typeof entry === 'object' ? entry.result : undefined;
            if (result !== 'success') fail(`job_result_invalid:${key}`);
        }
    }

    const digests = record.digests;
    if (digests === null || typeof digests !== 'object' || Array.isArray(digests)) {
        fail('digests_missing');
    } else {
        for (const key of ['backend', 'frontend']) {
            if (typeof digests[key] !== 'string' || !DIGEST.test(digests[key])) {
                fail(`digest_format_invalid:${key}`);
            }
        }
        if (digests.worker !== digests.backend) fail('worker_digest_mismatch');
    }

    const inputs = record.inputs;
    if (inputs === null || typeof inputs !== 'object' || Array.isArray(inputs)) {
        fail('inputs_missing');
        return;
    }
    const lock = inputs.lockfile_sha256;
    const docker = inputs.dockerfile_sha256;
    if (lock === null || typeof lock !== 'object' || Array.isArray(lock)) fail('lockfile_hashes_missing');
    else {
        queueLiveHash('lockfile_root', lock, 'root', 'package-lock.json', 'LIVE_LOCKFILE_ROOT', 'lockfile_drift:root');
        queueLiveHash('lockfile_frontend', lock, 'frontend', path.join('EasyMod-frontend', 'package-lock.json'), 'LIVE_LOCKFILE_FRONTEND', 'lockfile_drift:frontend');
        queueLiveHash('lockfile_growth', lock, 'growth', path.join('EasyMod-growth', 'package-lock.json'), 'LIVE_LOCKFILE_GROWTH', 'lockfile_drift:growth');
    }
    if (docker === null || typeof docker !== 'object' || Array.isArray(docker)) fail('dockerfile_hashes_missing');
    else {
        queueLiveHash('dockerfile_backend', docker, 'backend', path.join('EasyMod-backend', 'Dockerfile'), 'LIVE_DOCKERFILE_BACKEND', 'dockerfile_drift:backend');
        queueLiveHash('dockerfile_frontend', docker, 'frontend', path.join('EasyMod-frontend', 'Dockerfile'), 'LIVE_DOCKERFILE_FRONTEND', 'dockerfile_drift:frontend');
    }
    // Release-logic revision: the candidate and this promotion run must share
    // the exact ci-cd.yml content (any workflow edit invalidates reuse).
    queueLiveHash('workflow', { sha: record.workflow_sha256 }, 'sha', path.join('.github', 'workflows', 'ci-cd.yml'), 'LIVE_WORKFLOW', 'workflow_drift');
}

async function main() {
    const recordPath = process.argv[2];
    if (!recordPath) {
        console.log('QUALIFY_INVALID record_path_missing');
        return 1;
    }
    let raw;
    try {
        raw = fs.readFileSync(recordPath, 'utf8');
    } catch {
        console.log('QUALIFY_INVALID record_unreadable');
        return 1;
    }
    let record;
    try {
        record = JSON.parse(raw);
    } catch {
        console.log('QUALIFY_INVALID record_not_json');
        return 1;
    }
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
        console.log('QUALIFY_INVALID record_not_object');
        return 1;
    }

    const expectedSha = process.env.EXPECTED_SHA || '';
    const repo = process.env.REPO || '';
    const ttl = readEnvInt('TTL_SECONDS', 86400);
    const now = readEnvInt('NOW_EPOCH', Math.floor(Date.now() / 1000));
    if (!SHA40.test(expectedSha)) fail('env_expected_sha_invalid');
    if (!repo) fail('env_repo_missing');
    if (!Number.isInteger(ttl) || ttl <= 0) fail('env_ttl_invalid');
    if (!Number.isInteger(now)) fail('env_now_invalid');

    const security = record.security;
    if (security === null || typeof security !== 'object' || Array.isArray(security)) {
        fail('security_missing');
    } else {
        if (!Number.isInteger(security.run_id) || security.run_id <= 0) fail('security_run_id_invalid');
        if (security.conclusion !== 'success') fail('security_conclusion_not_success');
        const secAt = isoToEpoch(security.created_at);
        if (Number.isNaN(secAt)) fail('security_created_unparsable');
        else if (Math.abs(now - secAt) > ttl) fail('security_created_outside_ttl');
    }
    // Caller-supplied LIVE evidence (fetched from the Actions API by the
    // qualify job) must agree with the record — this pins record substitution
    // and repudiation to what the server says about THIS sha.
    const secHeadSha = process.env.SEC_HEAD_SHA;
    if (secHeadSha === undefined || secHeadSha === '') fail('env_sec_head_sha_missing');
    else if (secHeadSha !== expectedSha) fail('security_head_sha_mismatch');
    const secRunId = process.env.SEC_RUN_ID;
    if (secRunId === undefined || secRunId === '') fail('env_sec_run_id_missing');
    else if (security !== null && typeof security === 'object' && String(security.run_id) !== String(secRunId)) {
        fail('security_run_id_repudiated');
    }

    // Field checks are synchronous; hash comparisons were queued above.
    validate(record, expectedSha, repo, ttl, now);
    await Promise.all(pendingHashChecks);

    if (reasons.length > 0) {
        for (const r of reasons) console.log(`QUALIFY_INVALID ${r}`);
        return 1;
    }
    console.log(
        `QUALIFY_VALID sha=${record.sha} run_id=${record.run_id} run_attempt=${record.run_attempt} ` +
        `built_at=${record.built_at} backend_digest=${record.digests.backend} frontend_digest=${record.digests.frontend} ` +
        `security_run_id=${record.security.run_id}`,
    );
    return 0;
}

main()
    .then((code) => {
        process.exitCode = code;
    })
    .catch((err) => {
        console.log(`QUALIFY_INVALID validator_error:${err && err.message ? err.message : String(err)}`);
        process.exitCode = 1;
    });
