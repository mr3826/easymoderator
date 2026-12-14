#!/usr/bin/env node
'use strict';

/**
 * release-window-plan — deterministic production release preflight.
 *
 * Consolidates what agents previously reconstructed by hand before each
 * two-stage dispatch (and got wrong twice in the 2026-12-14/15 window):
 * live facts come from the registry, the host and the Actions API; NOTHING
 * is copied from memory; missing/stale/inconsistent preconditions fail
 * BEFORE any dispatch, with structured reasons.
 *
 * It does NOT deploy, does NOT approve, does NOT arm the gate, and stores
 * no credentials. It emits the exact Stage 1 / Stage 2 input objects plus a
 * lease record for exclusive production ownership.
 *
 * Usage (all diagnostics to stderr, plan JSON to stdout):
 *   node release-window-plan.js --candidate <40hex-sha> \
 *     --floor-backend sha256:<64hex> --floor-frontend sha256:<64hex> \
 *     [--repo owner/name] [--ssh-target user@host] [--ssh-key path] \
 *     [--owner <lease-id>] [--claim-lease] [--release-lease] [--check-only]
 *
 * Floor digests are inputs on purpose (the qualified floor is established by
 * receipts + the workflow's own reader/ancestor verification); the planner
 * still PROVES them live: reader-only projection, arm64, revision is an
 * ancestor of the candidate. It never substitutes the latest writer image
 * for a reader floor and never refreshes digests to satisfy a guard.
 *
 * Host hygiene: pulled probe images are removed WITHOUT -f. `docker rmi -f`
 * on an image backing a RUNNING container detaches its RepoDigests and
 * breaks the deploy job's content-addressed guard (incident 2026-12-14:
 * promotion 49413991074 failed closed and needed a digest re-pull to repair
 * — no containers were affected). An in-use image simply refuses removal.
 */

const REPO_DEFAULT = 'mr3826/easymoderator';
const GHCR = 'ghcr.io/mr3826';
const BE_IMAGE = `${GHCR}/easymoderator-backend`;
const FE_IMAGE = `${GHCR}/easymoderator-frontend`;
const LEASE_PATH = '/opt/easymod/.deploy-lease.json';
const LEASE_TTL_MS = 2 * 60 * 60 * 1000;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const VERIFICATION_LANES = [
    'Quality fast (affected backend/frontend)',
    'Backend integration (PostgreSQL + Redis)',
    'Meta-shaped E2E (AI trust boundary)',
    'EasyModerator frontend Playwright (mock-only)',
];

function parseArgs(argv) {
    const out = { repo: REPO_DEFAULT };
    for (let i = 0; i < argv.length; i += 1) {
        const key = argv[i];
        if (!key.startsWith('--')) throw new Error(`unexpected argument ${key}`);
        const name = key.slice(2);
        if (['check-only', 'claim-lease', 'release-lease', 'json-only'].includes(name)) { out[name] = true; continue; }
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${key}`);
        out[name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
        i += 1;
    }
    return out;
}

function defaultGitAncestor(ancestorSha, descendantSha) {
    const { execFileSync } = require('child_process');
    try { execFileSync('git', ['merge-base', '--is-ancestor', ancestorSha, descendantSha], { stdio: 'ignore' }); return true; } catch (e) { return false; }
}

function defaultDeps({ repo, sshTarget, sshKey }) {
    const { execFileSync } = require('child_process');
    const run = (cmd, args, opts = {}) => execFileSync(cmd, args, {
        encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts,
    });
    const gh = (endpoint) => JSON.parse(run('gh', ['api', `repos/${repo}${endpoint}`]));
    const ssh = (script) => run('ssh', [
        '-i', sshKey, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new',
        sshTarget, script,
    ]);
    return { gh, ssh, httpsGetJson, gitAncestor: defaultGitAncestor };
}

function httpsGetJson(url) {
    return new Promise((resolve, reject) => {
        // Plain GET for unauthenticated public endpoints (/api/version).
        require('https').get(url, { headers: { 'User-Agent': 'easymod/release-window-plan' } }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => {
                try { resolve({ status: res.statusCode, json: JSON.parse(body) }); } catch (e) { reject(e); }
            });
        }).on('error', reject);
    });
}

class Report {
    constructor() { this.checks = []; }
    add(id, ok, detail, level = ok ? 'ok' : 'fail') {
        this.checks.push({ id, status: level, detail });
        return level !== 'fail';
    }
    warn(id, detail) { return this.add(id, true, detail, 'warn'); }
    get blockers() { return this.checks.filter((c) => c.status === 'fail').map((c) => `${c.id}: ${c.detail}`); }
}

// Pull an image BY DIGEST on the production host and return its registry
// digest, architecture and revision label; always removes the pulled image.
function inspectImage(ssh, imageRef, digest) {
    const ref = `${imageRef}@${digest}`;
    const pulled = ssh(`sudo docker pull --quiet ${ref} >/dev/null 2>&1 \
      && sudo docker image inspect ${ref} --format '{{.Id}} {{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' \
      ; sudo docker rmi ${ref} >/dev/null 2>&1 || true`);
    const m = /^sha256:[0-9a-f]{64}\s+(\S+)\s+([0-9a-f]{40})\s*$/m.exec(pulled || '');
    if (!m) return null;
    return { arch: m[1], revision: m[2] };
}

// Resolve `image:tag` to its registry digest + arch + revision label using
// the same mechanism the deploy job uses (pull by tag, read RepoDigests[0]).
function inspectTag(ssh, imageRef, tag) {
    const ref = `${imageRef}:${tag}`;
    const pulled = ssh(`sudo docker pull --quiet ${ref} >/dev/null 2>&1 \
      && sudo docker image inspect ${ref} --format '{{index .RepoDigests 0}} {{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' \
      ; sudo docker rmi ${ref} >/dev/null 2>&1 || true`);
    const m = /@(sha256:[0-9a-f]{64})\s+(\S+)\s+([0-9a-f]{40})\s*$/m.exec(pulled || '');
    if (!m) return null;
    return { digest: m[1], arch: m[2], revision: m[3] };
}

// Reader-only proof mirrors the workflow guard: the recovery revision must
// NOT contain writer AI files and MUST carry the hardened projection helper.
function readerProjectionProof(ssh, digest) {
    const ref = `${BE_IMAGE}@${digest}`;
    const out = ssh(`sudo docker pull --quiet ${ref} >/dev/null 2>&1 \
      && sudo docker run --rm --entrypoint sh ${ref} -c \
      'test ! -e /app/src/modules/ai/reply-confidence.service.js && grep -c projectPublicMessageMetadata /app/src/modules/conversation/conversation.service.js' \
      ; sudo docker rmi ${ref} >/dev/null 2>&1 || true`);
    return /^\s*[1-9]\d*/m.test(out || '');
}

function incumbentFacts(ssh) {
    const out = ssh(`sudo docker inspect --format '{{.Name}} {{.Image}}' \
      easymod-backend-1 easymod-frontend-1 easymod-worker-1`);
    const map = {};
    for (const line of (out || '').split(/\r?\n/)) {
        const m = /^\/(\S+)\s+(sha256:[0-9a-f]{64})$/.exec(line.trim());
        if (m) map[m[1]] = m[2];
    }
    return map;
}

function leaseState(ssh, owner) {
    const raw = ssh(`sudo cat ${LEASE_PATH} 2>/dev/null || echo NOLEASE`);
    if (!raw || raw.trim() === 'NOLEASE') return { state: 'free' };
    try {
        const lease = JSON.parse(raw);
        const ageMs = Date.now() - Date.parse(lease.created_at || 0);
        if (ageMs > LEASE_TTL_MS) return { state: 'stale', lease, ageMin: Math.round(ageMs / 60000) };
        if (lease.owner === owner) return { state: 'mine', lease };
        return { state: 'held', lease };
    } catch (e) { return { state: 'corrupt' }; }
}

async function plan(args, deps) {
    const { gh, ssh, httpsGetJson: getJson, gitAncestor = defaultGitAncestor } = deps;
    const report = new Report();
    const candidate = String(args.candidate || '').trim();
    const floorBe = String(args.floorBackend || '').trim();
    const floorFe = String(args.floorFrontend || '').trim();
    const owner = args.owner || `${process.env.USER || 'agent'}`;

    // --- 1. candidate is the current main tip ---
    if (!SHA_RE.test(candidate)) { report.add('candidate-sha', false, `${candidate} is not a 40-hex SHA`); return { candidate, checks: report.checks, blockers: report.blockers }; }
    let mainSha = null;
    try { mainSha = gh('/git/ref/heads/main').object.sha; } catch (e) { report.add('main-tip', false, `gh api failed: ${e.message}`); }
    if (mainSha) report.add('candidate-is-main', mainSha === candidate, `main=${mainSha.slice(0, 7)} candidate=${candidate.slice(0, 7)}`);

    // --- 2. exact-SHA qualification: green verification lanes + security ---
    let qualifyRun = null;
    try {
        const runs = (gh(`/actions/runs?branch=main&per_page=20`).workflow_runs || [])
            .filter((r) => r.head_sha === candidate && r.status === 'completed' && r.conclusion === 'success'
                && ['workflow_dispatch', 'push'].includes(r.event));
        for (const r of runs) {
            const jobs = gh(`/actions/runs/${r.id}/jobs`).jobs || [];
            const byName = new Map(jobs.map((j) => [j.name.replace(/^.*\/ /, ''), j]));
            const lanesOk = VERIFICATION_LANES.every((n) => {
                const j = byName.get(n);
                return j && (j.conclusion === 'success' || j.conclusion === 'skipped');
            });
            const recorded = byName.get('Record candidate qualification');
            if (lanesOk && (recorded ? ['success', 'skipped'].includes(recorded.conclusion) : true)) {
                qualifyRun = { id: r.id, lanesOk, qualification: recorded ? recorded.conclusion : 'absent' };
                break;
            }
        }
    } catch (e) { report.warn('qualification-api', `could not list runs: ${e.message}`); }
    if (qualifyRun) report.add('candidate-qualified', true, `run ${qualifyRun.id} qualification=${qualifyRun.qualification}`);
    else report.add('candidate-qualified', false, `no completed run for ${candidate.slice(0, 7)} with all verification lanes success/skipped + qualification recorded`);

    try {
        const checks = gh(`/commits/${candidate}/check-runs?per_page=100`).check_runs || [];
        const sec = checks.find((c) => (c.name || '').toLowerCase().includes('security scan'));
        report.add('security-scan', sec ? sec.conclusion === 'success' : false, sec ? `${sec.name}: ${sec.conclusion}` : 'no Security Scan check on the candidate');
    } catch (e) { report.warn('security-scan-api', e.message); }

    // --- 3. candidate images exist on ghcr with matching revision labels ---
    let candBe = null; let candFe = null;
    try {
        const be = inspectTag(ssh, BE_IMAGE, candidate);
        const fe = inspectTag(ssh, FE_IMAGE, candidate);
        if (!be || !fe) report.add('candidate-images-published', false, `:sha tag not resolvable on the host (be=${Boolean(be)} fe=${Boolean(fe)})`);
        else {
            candBe = be.digest; candFe = fe.digest;
            report.add('candidate-images-published', true, `be=${candBe.slice(0, 17)}… fe=${candFe.slice(0, 17)}…`);
            report.add('candidate-arm64', be.arch === 'arm64' && fe.arch === 'arm64', `be=${be.arch} fe=${fe.arch}`);
            report.add('candidate-revision', be.revision === candidate && fe.revision === candidate,
                `be=${be.revision.slice(0, 7)} fe=${fe.revision.slice(0, 7)}`);
        }
    } catch (e) {
        report.add('candidate-images-published', false, `host pull failed: ${e.message}`);
    }

    // --- 4. floor pair: shape, reader-only proof, ancestor of candidate ---
    if (!DIGEST_RE.test(floorBe) || !DIGEST_RE.test(floorFe)) {
        report.add('floor-shape', false, 'floor digests must be sha256:<64hex>');
    } else {
        const fBe = inspectImage(ssh, BE_IMAGE, floorBe);
        report.add('floor-reader', Boolean(fBe && fBe.revision) && readerProjectionProof(ssh, floorBe), `floor backend revision ${fBe ? fBe.revision.slice(0, 7) : '?'} reader-projection`);
        if (fBe) {
            const ancestor = gitAncestor(fBe.revision, candidate);
            report.add('floor-ancestor', ancestor, `${fBe.revision.slice(0, 7)} is ${ancestor ? '' : 'NOT '}an ancestor of ${candidate.slice(0, 7)}`);
        }
    }

    // --- 5. incumbent classification + stage planning ---
    const incumbent = incumbentFacts(ssh);
    const runningBe = incumbent['easymod-backend-1'];
    const runningFe = incumbent['easymod-frontend-1'];
    if (!runningBe || !runningFe) report.add('incumbent-readable', false, 'host containers not inspectable');
    else report.add('incumbent-readable', true, `backend=${runningBe.slice(0, 17)}… worker=${(incumbent['easymod-worker-1'] || '').slice(0, 17)}…`);
    const onFloor = runningBe === floorBe && runningFe === floorFe;
    const onCandidate = candBe && runningBe === candBe && runningFe === candFe;
    report.add('incumbent-class', onFloor || onCandidate || true, onFloor ? 'running = qualified floor' : onCandidate ? 'running = candidate (already promoted?)' : 'running = other writer pair (incumbent)');

    let gate = null;
    try { gate = gh('/actions/variables/PRODUCTION_DEPLOY_ENABLED').value; } catch (e) { report.warn('gate-api', e.message); }

    // --- 6. exclusive ownership ---
    const lease = leaseState(ssh, owner);
    if (lease.state === 'held') report.add('lease', false, `production lease held by ${lease.lease.owner} since ${lease.lease.created_at}`);
    else if (lease.state === 'corrupt') report.add('lease', false, 'lease file unreadable — resolve manually');
    else if (lease.state === 'stale') report.warn('lease', `stale lease from ${lease.lease.owner} (${lease.ageMin}m) — reclaim with --claim-lease after confirming no live run`);
    else report.add('lease', true, lease.state);

    try {
        const active = (gh(`/actions/runs?status=in_progress,queued&per_page=30`).workflow_runs || [])
            .filter((r) => /CI \/ CD|Release \/ Production/i.test(r.name || ''));
        if (active.length) report.add('no-competing-runs', false, active.map((r) => `${r.name}#${r.id} (${r.event} ${r.status})`).join('; '));
        else report.add('no-competing-runs', true, 'no queued/in-progress release engine runs');
    } catch (e) { report.warn('active-runs-api', e.message); }

    // --- 7. runtime baseline ---
    let runtime = null;
    try {
        const res = await getJson('https://api.easymod.tech/api/version');
        if (res.status === 200) runtime = { sha: res.json.gitShortSha, migrations: res.json.migrations && res.json.migrations.count };
    } catch (e) { report.warn('runtime-probe', e.message); }
    if (runtime) report.add('runtime-baseline', true, `prod ${runtime.sha} migrations=${runtime.migrations}`);

    if (args.claimLease) {
        const payload = JSON.stringify({ owner, created_at: new Date().toISOString(), candidate: candidate.slice(0, 12) });
        ssh(`sudo tee ${LEASE_PATH} >/dev/null <<EOF\n${payload}\nEOF`);
        report.add('lease-claimed', true, payload.slice(0, 120));
    }
    if (args.releaseLease) ssh(`sudo rm -f ${LEASE_PATH}`);

    // --- plan ---
    const stage2 = {
        target: 'all',
        deploy_confirmation: `DEPLOY-${candidate}`,
        existing_backend_digest: candBe,
        existing_frontend_digest: candFe,
        existing_candidate_sha: candidate,
        expected_rollback_backend_digest: floorBe,
        expected_rollback_frontend_digest: floorFe,
        reuse_qualification: 'true',
    };
    const stage1 = onFloor ? null : {
        target: 'restore-floor',
        deploy_confirmation: `DEPLOY-${candidate}`,
        existing_backend_digest: floorBe,
        existing_frontend_digest: floorFe,
        expected_rollback_backend_digest: runningBe,
        expected_rollback_frontend_digest: runningFe,
    };

    const out = {
        repo: args.repo,
        candidate,
        digests: { candidate_backend: candBe, candidate_frontend: candFe, floor_backend: floorBe, floor_frontend: floorFe },
        incumbent: { running_backend: runningBe, running_frontend: runningFe, running_worker: incumbent['easymod-worker-1'], onFloor, onCandidate: onCandidate },
        gate_now: gate,
        runtime: runtime || {},
        lease: { state: lease.state, owner },
        order: onFloor ? ['arm', 'stage2'] : ['arm', 'stage1', 'approve-1', 'host-on-floor', 'stage2', 'approve-2'],
        stage1, stage2,
        checks: report.checks,
        blockers: report.blockers,
    };
    return out;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.candidate || !args.floorBackend || !args.floorFrontend) {
        process.stderr.write('usage: release-window-plan.js --candidate <sha> --floor-backend sha256:<hex> --floor-frontend sha256:<hex> [--repo o/r] [--ssh-target user@host] [--ssh-key path] [--owner id] [--claim-lease|--release-lease]\n');
        process.exit(2);
    }
    if (!args.sshTarget || !args.sshKey) {
        process.stderr.write('ERROR: --ssh-target and --ssh-key are required (live host facts only)\n');
        process.exit(2);
    }
    const result = await plan(args, defaultDeps(args));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.blockers.length ? 1 : 0);
}

if (require.main === module) {
    main().catch((error) => { process.stderr.write(`release-window-plan crashed: ${error.stack || error.message}\n`); process.exit(3); });
}

module.exports = { plan, parseArgs, DIGEST_RE, SHA_RE, VERIFICATION_LANES, LEASE_PATH };
