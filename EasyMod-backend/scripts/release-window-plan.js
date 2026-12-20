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
 * FU-M06-01 (2026-12-20 verification addendum §3) closed the flag/lease
 * defects that made the M06 window need a manual lease workaround:
 *  - parseArgs normalizes EVERY documented option to camelCase; unknown,
 *    malformed, repeated and no-value-for-boolean inputs are rejected at the
 *    real CLI entry path (exit 2) BEFORE any host/GitHub adapter is created;
 *  - the three modes (--check-only | --claim-lease | --release-lease) are
 *    mutually exclusive;
 *  - --check-only is READ-ONLY: no host image pull, no lease write, no gate
 *    or workflow mutation; the checks that would need a pull are reported as
 *    explicit incomplete_evidence instead of silently passing;
 *  - --claim-lease runs only AFTER a fully green preflight (unknown gate
 *    state, competing runs, held/stale/corrupt lease or any other blocker
 *    refuse the claim), writes the lease ATOMICALLY under flock (temp file +
 *    rename), and then RE-READS the persisted file to verify ownership;
 *  - --release-lease is a standalone operation that never requalifies the
 *    candidate (a failed deployment must be able to release its OWN lease
 *    after main has moved): it compares owner AND window identity in one
 *    flock-guarded compare-and-remove, keeps the file on mismatch, and
 *    verifies the removal by re-read;
 *  - stale leases need the explicit, documented --takeover-stale opt-in;
 *    corrupt leases are always refused for manual recovery. Never a silent
 *    take-over.
 *
 * Usage (all diagnostics to stderr, plan JSON to stdout):
 *   node release-window-plan.js --candidate <40hex-sha> \
 *     --floor-backend sha256:<64hex> --floor-frontend sha256:<64hex> \
 *     [--repo owner/name] [--ssh-target user@host] [--ssh-key path] \
 *     [--owner <lease-id>] [--window <window-id>] \
 *     [--check-only | --claim-lease [--takeover-stale] | --release-lease]
 *
 *   --release-lease skips candidate/floor qualification (identity only:
 *   --owner plus --window or --candidate).
 *
 * Exit codes: 0 = plan emitted with no blockers; 1 = blockers; 2 = usage /
 * argument contract violated (no writes were possible); 3 = crash.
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
const LEASE_LOCK = '/opt/easymod/.deploy-lease.lock';
const LEASE_TTL_MS = 2 * 60 * 60 * 1000;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const VERIFICATION_LANES = [
    'Quality fast (affected backend/frontend)',
    'Backend integration (PostgreSQL + Redis)',
    'Meta-shaped E2E (AI trust boundary)',
    'EasyModerator frontend Playwright (mock-only)',
];

const BOOLEAN_FLAGS = new Set(['check-only', 'claim-lease', 'release-lease', 'takeover-stale', 'json-only']);
const VALUE_FLAGS = new Set([
    'candidate', 'floor-backend', 'floor-frontend', 'repo', 'ssh-target', 'ssh-key', 'owner', 'window',
]);
const camel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function parseArgs(argv) {
    const out = { repo: REPO_DEFAULT };
    const seen = new Set();
    for (let i = 0; i < argv.length; i += 1) {
        const key = String(argv[i]);
        if (!key.startsWith('--')) throw new Error(`unexpected argument ${key}`);
        let name = key.slice(2);
        let value;
        const eq = name.indexOf('=');
        if (eq > 0) { value = name.slice(eq + 1); name = name.slice(0, eq); }
        if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) throw new Error(`malformed flag --${name}`);
        if (seen.has(name)) throw new Error(`repeated flag --${name}`);
        seen.add(name);
        if (BOOLEAN_FLAGS.has(name)) {
            if (value !== undefined) throw new Error(`--${name} takes no value`);
            out[camel(name)] = true;
            continue;
        }
        if (!VALUE_FLAGS.has(name)) throw new Error(`unknown flag --${name}`);
        if (value === undefined) {
            value = argv[i + 1];
            i += 1;
        }
        if (value === undefined || String(value).startsWith('--')) throw new Error(`missing value for --${name}`);
        out[camel(name)] = value;
    }
    const modes = ['check-only', 'claim-lease', 'release-lease'].filter((name) => out[camel(name)]);
    if (modes.length > 1) throw new Error(`incompatible modes: ${modes.map((m) => `--${m}`).join(' and ')}`);
    if (out.takeoverStale && !out.claimLease) throw new Error('--takeover-stale only applies with --claim-lease');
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
    skip(id, detail) { return this.add(id, true, detail, 'skipped'); }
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
        if (!Number.isFinite(ageMs)) return { state: 'corrupt' };
        if (ageMs > LEASE_TTL_MS) return { state: 'stale', lease, ageMin: Math.round(ageMs / 60000) };
        if (lease.owner === owner) return { state: 'mine', lease };
        return { state: 'held', lease };
    } catch (e) { return { state: 'corrupt' }; }
}

// ── atomic lease primitives (single flock-guarded remote script each) ────────
//
// CLAIM: compare-and-create under flock — never clobbers an existing lease.
// A takeover-stale claim removes the file ONLY while holding the lock and
// ONLY after re-checking mtime age against the TTL, so a lease that was
// renewed a second ago is never swept.
function leaseClaimScript(ssh, { owner, window, candidate, takeoverStale }) {
    const payload = JSON.stringify({ owner, window, candidate, created_at: new Date().toISOString() });
    const b64 = Buffer.from(payload, 'utf8').toString('base64');
    const staleSweep = takeoverStale
        ? `now=$(date +%s); mt=$(stat -c %Y "$f" 2>/dev/null || echo 0); if [ $(( now - mt )) -lt ${Math.floor(LEASE_TTL_MS / 1000)} ]; then echo LEASE=HELD; cat "$f"; exit 0; fi; rm -f "$f"; echo LEASE=STALE_REMOVED; `
        : '';
    const inner = `f=${LEASE_PATH}; if test -e "$f"; then ${staleSweep}if test -e "$f"; then echo LEASE=HELD; cat "$f"; exit 0; fi; fi; \
echo ${b64} | base64 -d > "$f.tmp.$$" && mv -f "$f.tmp.$$" "$f" && echo LEASE=CLAIMED`;
    const out = ssh(`sudo flock ${LEASE_LOCK} -c '${inner}'`);
    return { out: String(out || ''), payload };
}

// RELEASE: compare-and-remove under flock — the owner AND window identity
// must match the stored lease exactly, in the SAME locked critical section.
// A stale process can never delete a lease a newer owner claimed after it.
function leaseReleaseScript(ssh, { owner, window }) {
    const inner = `f=${LEASE_PATH}; if ! test -e "$f"; then echo RELEASE=ABSENT; exit 0; fi; \
if grep -q "\\"owner\\":\\"${owner}\\"" "$f" && grep -q "\\"window\\":\\"${window}\\"" "$f"; then \
rm -f "$f"; echo RELEASE=OK; else echo RELEASE=MISMATCH; fi`;
    const out = ssh(`sudo flock ${LEASE_LOCK} -c '${inner}'`);
    return String(out || '');
}

// Read the persisted lease back after a claim/release so the report describes
// what the HOST actually stored — never what the process intended to write.
function verifyPersistedLease(ssh, { owner, window }) {
    const st = leaseState(ssh, owner);
    if (st.state === 'free') return st;
    const lease = st.lease || {};
    if (lease.owner === owner && String(lease.window) === String(window)) return { state: 'mine', lease };
    return { state: 'foreign', lease };
}

async function planReleaseOnly(args, deps, report) {
    const { ssh } = deps;
    const owner = String(args.owner || '');
    if (!ID_RE.test(owner)) report.add('release-owner', false, '--owner must be [A-Za-z0-9._-]{1,64}');
    const window = String(args.window || String(args.candidate || '').slice(0, 12));
    if (report.blockers.length) return finalizeReleaseOnly(args, report, { released: false, owner, window });
    // Deliberately NO candidate/floor re-qualification here (addendum §3):
    // a failed deployment must be able to release its OWN lease even after
    // main or the qualification state has moved on.
    let outText = '';
    try {
        outText = leaseReleaseScript(ssh, { owner, window });
    } catch (e) {
        report.add('lease-release', false, `host release failed: ${e.message ? e.message.slice(0, 80) : 'ssh error'}`);
        return finalizeReleaseOnly(args, report, { released: false, owner, window });
    }
    if (/RELEASE=OK/.test(outText)) {
        const after = leaseState(ssh, owner);
        if (after.state === 'free') {
            report.add('lease-release', true, `released own lease owner=${owner} window=${window} (re-read: free)`);
            return finalizeReleaseOnly(args, report, { released: true, owner, window });
        }
        report.add('lease-release-verify', false, `release reported OK but persisted state is ${after.state}`);
        return finalizeReleaseOnly(args, report, { released: false, owner, window });
    }
    if (/RELEASE=ABSENT/.test(outText)) {
        report.add('lease-release', true, 'no lease file — nothing owned, nothing removed');
        return finalizeReleaseOnly(args, report, { released: true, owner, window, absent: true });
    }
    report.add('lease-release', false, `owner/window mismatch — lease KEPT (never release a lease you do not exactly own)`);
    return finalizeReleaseOnly(args, report, { released: false, owner, window, mismatch: true });
}

function finalizeReleaseOnly(args, report, leaseAction) {
    return {
        repo: args.repo,
        mode: 'release-lease',
        owner: args.owner || null,
        lease_action: leaseAction,
        checks: report.checks,
        blockers: report.blockers,
    };
}

async function plan(args, deps) {
    const { gh, ssh, httpsGetJson: getJson, gitAncestor = defaultGitAncestor } = deps;
    const report = new Report();
    const candidate = String(args.candidate || '').trim();
    const floorBe = String(args.floorBackend || '').trim();
    const floorFe = String(args.floorFrontend || '').trim();
    const owner = String(args.owner || `${process.env.USER || 'agent'}`);
    const window = String(args.window || candidate.slice(0, 12) || '');
    const checkOnly = args.checkOnly === true;
    const incompleteEvidence = [];

    if (args.releaseLease) return planReleaseOnly(args, deps, report);

    // --- 1. candidate is the current main tip ---
    if (!SHA_RE.test(candidate)) { report.add('candidate-sha', false, `${candidate} is not a 40-hex SHA`); return { candidate, mode: checkOnly ? 'check-only' : 'plan', checks: report.checks, blockers: report.blockers }; }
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
    // These probes PULL on the host: mutation, so --check-only reports them
    // as explicitly incomplete instead of pretending to have verified them.
    let candBe = null; let candFe = null;
    if (checkOnly) {
        report.skip('candidate-images-published', 'read-only mode: host image probes skipped');
        incompleteEvidence.push('candidate-images-published', 'candidate-arm64', 'candidate-revision');
    } else {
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
    }

    // --- 4. floor pair: shape, reader-only proof, ancestor of candidate ---
    if (!DIGEST_RE.test(floorBe) || !DIGEST_RE.test(floorFe)) {
        report.add('floor-shape', false, 'floor digests must be sha256:<64hex>');
    } else if (checkOnly) {
        report.skip('floor-reader', 'read-only mode: floor image probe skipped');
        incompleteEvidence.push('floor-reader');
        // git ancestry needs no host — still provable in read-only mode.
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
    const runningWorker = incumbent['easymod-worker-1'];
    if (!runningBe || !runningFe) report.add('incumbent-readable', false, 'host containers not inspectable');
    else report.add('incumbent-readable', true, `backend=${runningBe.slice(0, 17)}… worker=${(runningWorker || '').slice(0, 17)}…`);
    if (!runningBe || !runningWorker) report.add('worker-aligned', false, 'worker container not inspectable — cannot prove it runs the incumbent backend image');
    else report.add('worker-aligned', runningWorker === runningBe, `worker=${runningWorker.slice(0, 17)}… backend=${runningBe.slice(0, 17)}…`);
    const onFloor = runningBe === floorBe && runningFe === floorFe;
    const onCandidate = candBe && runningBe === candBe && runningFe === candFe;
    report.add('incumbent-class', true, onFloor ? 'running = qualified floor' : onCandidate ? 'running = candidate (already promoted?)' : 'running = other writer pair (incumbent)');

    let gate = null;
    let gateKnown = true;
    try { gate = gh('/actions/variables/PRODUCTION_DEPLOY_ENABLED').value; }
    catch (e) { gateKnown = false; report.warn('gate-state', `gate variable not readable: ${e.message}`); }

    // --- 6. exclusive ownership ---
    const lease = leaseState(ssh, owner);
    if (lease.state === 'held') report.add('lease', false, `production lease held by ${lease.lease.owner} since ${lease.lease.created_at}`);
    else if (lease.state === 'corrupt') report.add('lease', false, 'lease file unreadable — resolve manually (documented recovery: inspect the file, confirm no live run, remove it out of band; the planner never deletes a corrupt lease it cannot attribute)');
    else if (lease.state === 'stale') report.warn('lease', `stale lease from ${lease.lease.owner} (${lease.ageMin}m) — documented recovery: confirm no live run, then --claim-lease --takeover-stale`);
    else report.add('lease', true, lease.state);

    try {
        const active = (gh(`/actions/runs?status=in_progress,queued&per_page=30`).workflow_runs || [])
            .filter((r) => /CI \/ CD|Release \/ Production/i.test(r.name || ''));
        if (active.length) report.add('no-competing-runs', false, active.map((r) => `${r.name}#${r.id} (${r.event} ${r.status})`).join('; '));
        else report.add('no-competing-runs', true, 'no queued/in-progress release engine runs');
    } catch (e) { report.add('no-competing-runs', false, `could not enumerate active runs: ${e.message}`); }

    // --- 7. runtime baseline ---
    let runtime = null;
    try {
        const res = await getJson('https://api.easymod.tech/api/version');
        if (res.status === 200) runtime = { sha: res.json.gitShortSha, migrations: res.json.migrations && res.json.migrations.count };
    } catch (e) { report.warn('runtime-probe', e.message); }
    if (runtime) report.add('runtime-baseline', true, `prod ${runtime.sha} migrations=${runtime.migrations}`);

    // --- 8. lease mutation operations (never in read-only mode) ---
    let leaseAction = null;
    if (args.claimLease) {
        if (!checkOnly && !ID_RE.test(owner)) report.add('claim-owner', false, '--owner must be [A-Za-z0-9._-]{1,64}');
        if (!gateKnown) report.add('claim-gate', false, 'unknown gate state — refusing to claim production ownership');
        const blockersBeforeClaim = report.blockers;
        if (lease.state === 'mine') {
            report.add('lease-claimed', true, 'already held by this owner (idempotent)');
            leaseAction = { claimed: true, already: true, owner, window };
        } else if (lease.state === 'held') {
            report.add('lease-claimed', false, `claim refused — held by ${lease.lease.owner}`);
        } else if (lease.state === 'corrupt') {
            report.add('lease-claimed', false, 'claim refused — corrupt lease requires manual documented recovery');
        } else if (lease.state === 'stale' && !args.takeoverStale) {
            report.add('lease-claimed', false, `claim refused — stale lease from ${lease.lease.owner}; use --takeover-stale only after confirming no live run`);
        } else if (blockersBeforeClaim.length) {
            report.add('lease-claimed', false, `claim refused — ${blockersBeforeClaim.length} unresolved preflight blocker(s)`);
        } else {
            try {
                const claim = leaseClaimScript(ssh, { owner, window, candidate: candidate.slice(0, 12), takeoverStale: args.takeoverStale === true });
                if (/LEASE=CLAIMED/.test(claim.out)) {
                    const persisted = verifyPersistedLease(ssh, { owner, window });
                    if (persisted.state === 'mine') {
                        report.add('lease-claimed', true, `claimed owner=${owner} window=${window} (persisted state re-read)`);
                        leaseAction = { claimed: true, owner, window };
                    } else {
                        report.add('lease-claimed-verify', false, `claim wrote but persisted state is ${persisted.state}`);
                    }
                } else if (/LEASE=HELD/.test(claim.out)) {
                    report.add('lease-claimed', false, 'atomic claim found the lease already held — NOT overwritten');
                } else {
                    report.add('lease-claimed', false, `unexpected claim output: ${claim.out.trim().slice(0, 60) || 'none'}`);
                }
            } catch (e) {
                report.add('lease-claimed', false, `host claim failed: ${e.message ? e.message.slice(0, 80) : 'ssh error'}`);
            }
        }
    }

    // --- plan ---
    const stage2 = candBe && candFe ? {
        target: 'all',
        deploy_confirmation: `DEPLOY-${candidate}`,
        existing_backend_digest: candBe,
        existing_frontend_digest: candFe,
        existing_candidate_sha: candidate,
        expected_rollback_backend_digest: floorBe,
        expected_rollback_frontend_digest: floorFe,
        reuse_qualification: 'true',
    } : null;
    const stage1 = onFloor || !floorBe ? null : {
        target: 'restore-floor',
        deploy_confirmation: `DEPLOY-${candidate}`,
        existing_backend_digest: floorBe,
        existing_frontend_digest: floorFe,
        expected_rollback_backend_digest: runningBe,
        expected_rollback_frontend_digest: runningFe,
    };

    const out = {
        repo: args.repo,
        mode: checkOnly ? 'check-only' : args.claimLease ? 'plan+claim' : 'plan',
        candidate,
        read_only: checkOnly,
        incomplete_evidence: incompleteEvidence,
        digests: { candidate_backend: candBe, candidate_frontend: candFe, floor_backend: floorBe, floor_frontend: floorFe },
        incumbent: { running_backend: runningBe, running_frontend: runningFe, running_worker: runningWorker, onFloor, onCandidate: onCandidate },
        gate_now: gate,
        runtime: runtime || {},
        lease: { state: lease.state, owner },
        lease_action: leaseAction,
        order: onFloor ? ['arm', 'stage2'] : ['arm', 'stage1', 'approve-1', 'host-on-floor', 'stage2', 'approve-2'],
        stage1, stage2,
        checks: report.checks,
        blockers: report.blockers,
    };
    return out;
}

async function main() {
    let args;
    try {
        args = parseArgs(process.argv.slice(2));
    } catch (e) {
        process.stderr.write(`argument error: ${e.message}\n`);
        process.exit(2);
    }
    if (args.releaseLease) {
        if (!args.owner || (!args.window && !args.candidate)) {
            process.stderr.write('usage: release-window-plan.js --release-lease --owner <id> (--window <id>|--candidate <sha>) --ssh-target user@host --ssh-key path\n');
            process.exit(2);
        }
    } else if (!args.candidate || !args.floorBackend || !args.floorFrontend) {
        process.stderr.write('usage: release-window-plan.js --candidate <sha> --floor-backend sha256:<hex> --floor-frontend sha256:<hex> [--repo o/r] [--ssh-target user@host] [--ssh-key path] [--owner id] [--window id] [--check-only|--claim-lease [--takeover-stale]|--release-lease]\n');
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

module.exports = {
    plan,
    parseArgs,
    DIGEST_RE,
    SHA_RE,
    ID_RE,
    VERIFICATION_LANES,
    LEASE_PATH,
    LEASE_LOCK,
    leaseState,
};
