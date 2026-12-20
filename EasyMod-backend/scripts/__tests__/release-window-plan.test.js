'use strict';

/**
 * release-window-plan unit contract: every precondition decision must be
 * derivable from injected live facts, fail-closed, and never invent digests.
 *
 * FU-M06-01 (verification addendum §3) adds the argument/lease contract:
 * normalized documented options, rejected unknown/malformed/repeated inputs,
 * mutually exclusive modes, read-only check mode, preflight-gated atomic
 * claim, owner+window compare-and-remove release, and stale/corrupt recovery
 * discipline — all exercised through DEPENDENCY-INJECTED host + GitHub
 * adapters against an isolated in-memory host, never the production lease.
 */

process.env.NODE_ENV = 'test';

const path = require('path');
const { execFileSync } = require('child_process');
const { plan, parseArgs, LEASE_PATH } = require('../release-window-plan');

const CAND = 'a'.repeat(40);
const FLOOR_BE = `sha256:${'b'.repeat(64)}`;
const FLOOR_FE = `sha256:${'c'.repeat(64)}`;
const RUN_BE = `sha256:${'d'.repeat(64)}`;
const RUN_FE = `sha256:${'e'.repeat(64)}`;
const CAND_BE = `sha256:${'f'.repeat(64)}`;
const CAND_FE = `sha256:${'1'.repeat(64)}`;

// ── isolated fake host ───────────────────────────────────────────────────────
// A tiny state machine standing in for the production host: it honours the
// planner's flock-guarded claim/release scripts with compare-and-create /
// compare-and-remove semantics, and records EVERY script the planner ran so
// read-only claims can be audited (zero unintended writes).
function fakeHost(over = {}) {
    const host = {
        lease: over.lease || null,           // parsed object, or raw corrupt string
        leaseAgeMs: over.leaseAgeMs || 0,
        scripts: [],
        writes: [],
    };
    host.read = () => (host.lease
        ? (typeof host.lease === 'string' ? host.lease : JSON.stringify(host.lease))
        : 'NOLEASE');
    host.ssh = (script) => {
        host.scripts.push(script);
        if (script.includes(LEASE_PATH) && script.includes('base64 -d')) {
            // claim
            if (host.lease) {
                const takeover = script.includes('stat -c %Y');
                if (takeover && host.leaseAgeMs > 2 * 60 * 60 * 1000) {
                    const m = /echo (\S+) \| base64 -d/.exec(script);
                    host.lease = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
                    host.writes.push('claim-after-stale-removal');
                    return 'LEASE=STALE_REMOVED\nLEASE=CLAIMED';
                }
                void staleTakeover;
                return `LEASE=HELD\n${host.read()}`;
            }
            const m = /echo (\S+) \| base64 -d/.exec(script);
            if (!m) return 'CLAIM-MISSING-PAYLOAD';
            host.lease = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
            host.writes.push('claim');
            return 'LEASE=CLAIMED';
        }
        if (script.includes('RELEASE=')) {
            // release (compare-and-remove)
            if (!host.lease) return 'RELEASE=ABSENT';
            const flat = script.replace(/\\"/g, '"');
            const o = (flat.match(/"owner":"([^"]+)"/) || [])[1];
            const w = (flat.match(/"window":"([^"]+)"/) || [])[1];
            if (host.lease && typeof host.lease === 'object'
                && String(host.lease.owner) === String(o) && String(host.lease.window) === String(w)) {
                host.lease = null;
                host.writes.push('release');
                return 'RELEASE=OK';
            }
            return 'RELEASE=MISMATCH';
        }
        if (script.includes(LEASE_PATH)) return host.read();          // sudo cat
        if (script.includes('easymod-backend-1 easymod-frontend-1')) {
            return `/easymod-backend-1 ${over.runningBe || RUN_BE}\n/easymod-frontend-1 ${over.runningFe || RUN_FE}\n/easymod-worker-1 ${over.workerBe || over.runningBe || RUN_BE}`;
        }
        if (script.includes('reply-confidence')) return over.floorReader === false ? '' : '1';
        if (script.includes('easymoderator-frontend:')) return `ghcr.io/mr3826/easymoderator-frontend@${CAND_FE} arm64 ${CAND}`;
        if (script.includes('easymoderator-backend@')) return over.floorBad === true ? '' : `sha256:${'9'.repeat(64)} arm64 ${'9'.repeat(40)}`;
        if (script.includes('easymoderator-backend:')) return `ghcr.io/mr3826/easymoderator-backend@${CAND_BE} arm64 ${CAND}`;
        return '';
    };
    return host;
}

function stubs(over = {}) {
    const host = over.host || fakeHost(over);
    const ssh = over.ssh || ((script) => host.ssh(script));
    const gh = over.gh || ((endpoint) => {
        if (endpoint.includes('/git/ref/heads/main')) return { object: { sha: over.mainSha || CAND } };
        if (endpoint.includes('/actions/runs?branch=main')) {
            return {
                workflow_runs: over.noQualify ? [] : [{
                    id: 1, head_sha: over.qualifySha || CAND, status: 'completed', conclusion: 'success', event: 'workflow_dispatch',
                }],
            };
        }
        if (endpoint.includes('/jobs')) {
            const jobs = [
                ...['Quality fast (affected backend/frontend)', 'Backend integration (PostgreSQL + Redis)',
                    'Meta-shaped E2E (AI trust boundary)', 'EasyModerator frontend Playwright (mock-only)',
                ].map((name) => ({ name: `Release engine / ${name}`, conclusion: over.laneFail ? 'failure' : 'success' })),
                { name: 'Release engine / Record candidate qualification', conclusion: 'success' },
            ];
            return { jobs };
        }
        if (endpoint.includes('/check-runs')) {
            return { check_runs: [{ name: 'Security Scan', conclusion: over.secFail ? 'failure' : 'success' }] };
        }
        if (endpoint.includes('PRODUCTION_DEPLOY_ENABLED')) {
            if (over.gateUnreadable) throw new Error('404 Not Found');
            return { value: over.gate || 'false' };
        }
        if (endpoint.includes('status=in_progress')) return { workflow_runs: over.competing ? [{ id: 9, name: 'CI / CD', event: 'workflow_dispatch', status: 'in_progress' }] : [] };
        return {};
    });
    const httpsGetJson = async () => ({ status: 200, json: { gitShortSha: CAND.slice(0, 7), migrations: { count: 92 } } });
    const gitAncestor = over.gitAncestor || (() => true);
    return { gh, ssh, httpsGetJson, gitAncestor, host };
}

const args = { candidate: CAND, floorBackend: FLOOR_BE, floorFrontend: FLOOR_FE, repo: 'o/r', owner: 'agent-1' };

describe('release-window-plan', () => {
    test('two-stage order when the host runs the incumbent writer pair', async () => {
        const out = await plan(args, stubs());
        expect(out.blockers).toEqual([]);
        expect(out.order).toEqual(['arm', 'stage1', 'approve-1', 'host-on-floor', 'stage2', 'approve-2']);
        expect(out.stage1).toMatchObject({
            target: 'restore-floor',
            existing_backend_digest: FLOOR_BE,
            existing_frontend_digest: FLOOR_FE,
            expected_rollback_backend_digest: RUN_BE,
            expected_rollback_frontend_digest: RUN_FE,
        });
        expect(out.stage2).toMatchObject({
            deploy_confirmation: `DEPLOY-${CAND}`,
            existing_backend_digest: CAND_BE,
            existing_frontend_digest: CAND_FE,
            expected_rollback_backend_digest: FLOOR_BE,
            expected_rollback_frontend_digest: FLOOR_FE,
            reuse_qualification: 'true',
        });
    });

    test('host already on the floor collapses to a single promotion', async () => {
        const out = await plan(args, stubs({ runningBe: FLOOR_BE, runningFe: FLOOR_FE }));
        expect(out.blockers).toEqual([]);
        expect(out.stage1).toBeNull();
        expect(out.order).toEqual(['arm', 'stage2']);
    });

    test('candidate that is not the main tip blocks', async () => {
        const out = await plan(args, stubs({ mainSha: 'f'.repeat(40) }));
        expect(out.blockers.join(' ')).toMatch(/candidate-is-main/);
    });

    test('missing qualification run blocks with an actionable reason', async () => {
        const out = await plan(args, stubs({ noQualify: true }));
        expect(out.blockers.join(' ')).toMatch(/candidate-qualified/);
    });

    test('failed verification lane blocks', async () => {
        const out = await plan(args, stubs({ laneFail: true }));
        expect(out.blockers.join(' ')).toMatch(/candidate-qualified/);
    });

    test('failed security scan blocks', async () => {
        const out = await plan(args, stubs({ secFail: true }));
        expect(out.blockers.join(' ')).toMatch(/security-scan/);
    });

    test('floor that fails the reader projection is refused (never a writer swap-in)', async () => {
        const out = await plan(args, stubs({ floorReader: false }));
        expect(out.blockers.join(' ')).toMatch(/floor-reader/);
    });

    test('floor digest that does not resolve on the host blocks', async () => {
        const out = await plan(args, stubs({ floorBad: true }));
        expect(out.blockers.join(' ')).toMatch(/floor-reader/);
    });

    test('floor revision that is not an ancestor of the candidate blocks', async () => {
        const out = await plan(args, stubs({ gitAncestor: () => false }));
        expect(out.blockers.join(' ')).toMatch(/floor-ancestor/);
    });

    test('incident guard: never docker rmi -f on the host (breaks running-image RepoDigests)', async () => {
        const s = stubs();
        await plan(args, s);
        expect(s.host.scripts.some((x) => /rmi\s+-f/.test(x))).toBe(false);
    });

    test('a lease held by another owner blocks production ownership', async () => {
        const s = stubs({ lease: { owner: 'other-agent', window: 'aaaaaaaaaaaa', created_at: new Date().toISOString() } });
        const out = await plan(args, s);
        expect(out.blockers.join(' ')).toMatch(/lease/);
    });

    test('a competing release run blocks', async () => {
        const out = await plan(args, stubs({ competing: true }));
        expect(out.blockers.join(' ')).toMatch(/no-competing-runs/);
    });

    test('a stale lease is a warning, not a blocker', async () => {
        const s = stubs({
            lease: { owner: 'ghost', window: 'x', created_at: new Date(Date.now() - 5 * 3600000).toISOString() },
            leaseAgeMs: 5 * 3600000,
        });
        const out = await plan(args, s);
        expect(out.blockers).toEqual([]);
        expect(out.checks.find((c) => c.id === 'lease').status).toBe('warn');
    });

    // ── FU-M06-01: argument contract ─────────────────────────────────────────

    describe('parseArgs (FU-M06-01 normalization)', () => {
        const base = ['--candidate', CAND, '--floor-backend', FLOOR_BE, '--floor-frontend', FLOOR_FE];
        test('documented boolean flags land camelCased and actually readable', () => {
            expect(parseArgs([...base, '--claim-lease'])).toMatchObject({ claimLease: true });
            expect(parseArgs([...base, '--check-only'])).toMatchObject({ checkOnly: true });
            expect(parseArgs([...base, '--release-lease'])).toMatchObject({ releaseLease: true });
            expect(parseArgs([...base, '--claim-lease', '--takeover-stale'])).toMatchObject({ claimLease: true, takeoverStale: true });
        });
        test('value flags normalize too, including the = form and repo default', () => {
            const a = parseArgs([...base, '--ssh-target=root@host', '--ssh-key', 'k', '--owner', 'o1', '--window', 'w1']);
            expect(a).toMatchObject({ sshTarget: 'root@host', sshKey: 'k', owner: 'o1', window: 'w1', repo: 'mr3826/easymoderator' });
        });
        test('unknown flag rejected', () => expect(() => parseArgs([...base, '--frobnicate'])).toThrow(/unknown flag/));
        test('malformed flag rejected', () => expect(() => parseArgs([...base, '--Bad_Name'])).toThrow(/malformed flag/));
        test('repeated flag rejected', () => expect(() => parseArgs([...base, '--owner', 'a', '--owner', 'b'])).toThrow(/repeated flag/));
        test('boolean with value rejected', () => expect(() => parseArgs([...base, '--check-only=yes'])).toThrow(/takes no value/));
        test('missing value rejected', () => expect(() => parseArgs([...base, '--owner'])).toThrow(/missing value/));
        test('incompatible modes rejected', () => {
            expect(() => parseArgs([...base, '--check-only', '--claim-lease'])).toThrow(/incompatible modes/);
            expect(() => parseArgs([...base, '--claim-lease', '--release-lease'])).toThrow(/incompatible modes/);
            expect(() => parseArgs([...base, '--check-only', '--release-lease'])).toThrow(/incompatible modes/);
        });
        test('--takeover-stale only with --claim-lease', () => {
            expect(() => parseArgs([...base, '--takeover-stale'])).toThrow(/only applies/);
        });
        test('positional junk rejected', () => expect(() => parseArgs([...base, 'oops'])).toThrow(/unexpected argument/));
    });

    // Real CLI entry path: usage errors exit 2 BEFORE any gh/ssh subprocess is
    // created — a parser patch can therefore never activate write paths here.
    describe('CLI entry path', () => {
        const script = path.join(__dirname, '..', 'release-window-plan.js');
        const run = (argv) => {
            try {
                const stdout = execFileSync(process.execPath, [script, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
                return { status: 0, stdout, stderr: '' };
            } catch (e) {
                return { status: e.status, stdout: e.stdout || '', stderr: e.stderr || '' };
            }
        };
        test('no arguments → usage, exit 2, zero host contact', () => {
            const r = run([]);
            expect(r.status).toBe(2);
            expect(r.stderr).toMatch(/usage/i);
        });
        test('unknown flag → exit 2 before deps construction', () => {
            const r = run(['--candidate', CAND, '--bogus']);
            expect(r.status).toBe(2);
            expect(r.stderr).toMatch(/unknown flag --bogus/);
        });
        test('missing ssh facts → exit 2 even with good flags', () => {
            const r = run(['--candidate', CAND, '--floor-backend', FLOOR_BE, '--floor-frontend', FLOOR_FE, '--check-only']);
            expect(r.status).toBe(2);
            expect(r.stderr).toMatch(/--ssh-target and --ssh-key are required/);
        });
    });

    // ── FU-M06-01: lease safety on the isolated fake host ────────────────────

    describe('lease claim/release (isolated fake host, never production)', () => {
        test('green preflight + free lease → exactly one atomic claim, persisted state re-read', async () => {
            const s = stubs();
            const out = await plan({ ...args, claimLease: true }, s);
            expect(out.blockers).toEqual([]);
            expect(s.host.lease).toMatchObject({ owner: 'agent-1', window: CAND.slice(0, 12), candidate: CAND.slice(0, 12) });
            expect(s.host.writes.filter((w) => w === 'claim')).toHaveLength(1);
            expect(out.lease_action).toMatchObject({ claimed: true });
            expect(out.checks.find((c) => c.id === 'lease-claimed').status).toBe('ok');
        });

        test('two simultaneous claimants: only the first atomic claim succeeds', async () => {
            const host = fakeHost();
            const a = await plan({ ...args, owner: 'agent-A', claimLease: true }, stubs({ host }));
            expect(a.blockers).toEqual([]);
            const b = await plan({ ...args, owner: 'agent-B', claimLease: true }, stubs({ host }));
            expect(b.blockers.join(' ')).toMatch(/lease/);
            expect(host.lease.owner).toBe('agent-A');           // never overwritten
            expect(host.writes.filter((w) => w === 'claim')).toHaveLength(1); // exactly one claim write
            // B's claim is refused on preflight BEFORE any script runs — zero
            // extra host writes by the losing claimant:
            expect(host.scripts.filter((x) => x.includes('base64 -d'))).toHaveLength(1);
        });

        test('claim with ANY unresolved preflight blocker writes nothing', async () => {
            const s = stubs({ noQualify: true });
            const out = await plan({ ...args, claimLease: true }, s);
            expect(out.blockers.join(' ')).toMatch(/lease-claimed: claim refused/);
            expect(s.host.writes).toHaveLength(0);
            expect(s.host.lease).toBeNull();
        });

        test('unknown gate state blocks the claim (plan alone only warns)', async () => {
            const plain = await plan(args, stubs({ gateUnreadable: true }));
            expect(plain.blockers).toEqual([]);
            expect(plain.checks.find((c) => c.id === 'gate-state').status).toBe('warn');
            const claiming = await plan({ ...args, claimLease: true }, stubs({ gateUnreadable: true }));
            expect(claiming.blockers.join(' ')).toMatch(/claim-gate/);
        });

        test('stale lease is NOT silently taken over; documented --takeover-stale opts in', async () => {
            const lease = { owner: 'ghost', window: 'old', created_at: new Date(Date.now() - 5 * 3600000).toISOString() };
            const s1 = stubs({ lease, leaseAgeMs: 5 * 3600000 });
            const refused = await plan({ ...args, claimLease: true }, s1);
            expect(refused.blockers.join(' ')).toMatch(/lease-claimed: claim refused — stale lease/);
            expect(s1.host.lease.owner).toBe('ghost');
            const s2 = stubs({ lease, leaseAgeMs: 5 * 3600000 });
            const opted = await plan({ ...args, claimLease: true, takeoverStale: true }, s2);
            expect(opted.blockers).toEqual([]);
            expect(s2.host.lease.owner).toBe('agent-1');
            expect(s2.host.writes).toContain('claim-after-stale-removal');
        });

        test('stale takeover re-checks age under the lock: a fresh lease is never swept', async () => {
            const lease = { owner: 'ghost', window: 'x', created_at: new Date().toISOString() };
            const s = stubs({ lease, leaseAgeMs: 1000 });
            const out = await plan({ ...args, claimLease: true, takeoverStale: true }, s);
            expect(out.blockers.join(' ')).toMatch(/lease/);
            expect(s.host.lease.owner).toBe('ghost');        // untouched
            expect(s.host.writes).toHaveLength(0);
        });

        test('corrupt lease: claim always refused, manual recovery documented', async () => {
            const s = stubs({ lease: '{ not json' });
            const out = await plan({ ...args, claimLease: true }, s);
            expect(out.blockers.join(' ')).toMatch(/lease: lease file unreadable/);
            expect(out.blockers.join(' ')).toMatch(/lease-claimed: claim refused — corrupt/);
            expect(s.host.writes).toHaveLength(0);
        });

        test('release requires the EXACT owner+window; mismatch keeps the file', async () => {
            const host = fakeHost({ lease: { owner: 'agent-1', window: 'w-1', created_at: new Date().toISOString() } });
            const out = await plan({ candidate: 'b'.repeat(40), owner: 'agent-1', window: 'w-TYPO', releaseLease: true, repo: 'o/r' }, stubs({ host }));
            expect(out.blockers.join(' ')).toMatch(/lease-release/);
            expect(host.lease).not.toBeNull();
        });

        test('release by the wrong owner never deletes', async () => {
            const host = fakeHost({ lease: { owner: 'someone-else', window: 'w-1', created_at: new Date().toISOString() } });
            const out = await plan({ owner: 'agent-1', window: 'w-1', releaseLease: true, repo: 'o/r' }, stubs({ host }));
            expect(out.blockers.join(' ')).toMatch(/lease-release/);
            expect(host.lease.owner).toBe('someone-else');
        });

        test('own release removes and verifies; an absent lease is an idempotent no-op', async () => {
            const host = fakeHost({ lease: { owner: 'agent-1', window: 'w-1', created_at: new Date().toISOString() } });
            const out = await plan({ owner: 'agent-1', window: 'w-1', releaseLease: true, repo: 'o/r' }, stubs({ host }));
            expect(out.blockers).toEqual([]);
            expect(host.lease).toBeNull();
            expect(out.mode).toBe('release-lease');
            const again = await plan({ owner: 'agent-1', window: 'w-1', releaseLease: true, repo: 'o/r' }, stubs({ host }));
            expect(again.blockers).toEqual([]);
            expect(again.lease_action.absent).toBe(true);
        });

        test('release does NOT depend on requalifying the candidate (failed deployment path)', async () => {
            // Even a candidate that no longer qualifies, with a moved main and
            // zero image pulls, still releases its own lease.
            const host = fakeHost({ lease: { owner: 'agent-1', window: CAND.slice(0, 12), created_at: new Date().toISOString() } });
            const out = await plan({
                ...args, candidate: '0'.repeat(40), window: CAND.slice(0, 12), releaseLease: true,
            }, stubs({ host, mainSha: CAND, noQualify: true }));
            expect(out.blockers).toEqual([]);
            expect(host.lease).toBeNull();
            expect(host.scripts.some((x) => /docker pull/.test(x))).toBe(false);
        });

        test('check-only: read-only — no host image probes, no lease writes, explicit incomplete evidence', async () => {
            const s = stubs();
            const out = await plan({ ...args, checkOnly: true }, s);
            expect(out.blockers).toEqual([]);
            expect(out.read_only).toBe(true);
            expect(out.mode).toBe('check-only');
            expect(s.host.scripts.some((x) => /docker pull/.test(x))).toBe(false);
            expect(s.host.writes).toHaveLength(0);
            expect(out.incomplete_evidence).toEqual(expect.arrayContaining([
                'candidate-images-published', 'candidate-arm64', 'candidate-revision', 'floor-reader',
            ]));
            expect(out.stage2).toBeNull();
            expect(out.checks.find((c) => c.id === 'candidate-images-published').status).toBe('skipped');
        });

        test('incumbent worker misalignment blocks (image drift is a preflight failure)', async () => {
            const out = await plan(args, stubs({ workerBe: `sha256:${'2'.repeat(64)}` }));
            expect(out.blockers.join(' ')).toMatch(/worker-aligned/);
        });

        test('an unreadable worker container blocks too (unknown ≠ aligned)', async () => {
            const ssh = (script) => (script.includes('easymod-worker-1')
                ? `/easymod-backend-1 ${RUN_BE}\n/easymod-frontend-1 ${RUN_FE}`
                : stubs().ssh(script));
            const out = await plan(args, { ...stubs(), ssh });
            expect(out.blockers.join(' ')).toMatch(/worker-aligned/);
        });
    });
});
