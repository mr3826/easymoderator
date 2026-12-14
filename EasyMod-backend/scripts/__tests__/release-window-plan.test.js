'use strict';

/**
 * release-window-plan unit contract: every precondition decision must be
 * derivable from injected live facts, fail-closed, and never invent digests.
 */

process.env.NODE_ENV = 'test';

const { plan, VERIFICATION_LANES } = require('../release-window-plan');

const CAND = 'a'.repeat(40);
const FLOOR_BE = `sha256:${'b'.repeat(64)}`;
const FLOOR_FE = `sha256:${'c'.repeat(64)}`;
const RUN_BE = `sha256:${'d'.repeat(64)}`;
const RUN_FE = `sha256:${'e'.repeat(64)}`;
const CAND_BE = `sha256:${'f'.repeat(64)}`;
const CAND_FE = `sha256:${'1'.repeat(64)}`;

function stubs(over = {}) {
    const ssh = over.ssh || ((script) => {
        if (script.includes('easymod-backend-1 easymod-frontend-1')) {
            return `/easymod-backend-1 ${over.runningBe || RUN_BE}\n/easymod-frontend-1 ${over.runningFe || RUN_FE}\n/easymod-worker-1 ${over.runningBe || RUN_BE}`;
        }
        if (script.includes('.deploy-lease')) return 'NOLEASE';
        if (script.includes('easymoderator-frontend:')) {
            return `ghcr.io/mr3826/easymoderator-frontend@${CAND_FE} arm64 ${CAND}`;
        }
        if (script.includes('reply-confidence')) {
            return over.floorReader === false ? '' : '1';
        }
        if (script.includes('easymoderator-backend:')) {
            return `ghcr.io/mr3826/easymoderator-backend@${CAND_BE} arm64 ${CAND}`;
        }
        if (script.includes('easymoderator-backend@')) {
            return over.floorBad === true ? '' : `sha256:${'9'.repeat(64)} arm64 ${'9'.repeat(40)}`;
        }
        return '';
    });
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
                ...VERIFICATION_LANES.map((name) => ({ name: `Release engine / ${name}`, conclusion: over.laneFail ? 'failure' : 'success' })),
                { name: 'Release engine / Record candidate qualification', conclusion: 'success' },
            ];
            return { jobs };
        }
        if (endpoint.includes('/check-runs')) {
            return { check_runs: [{ name: 'Security Scan', conclusion: over.secFail ? 'failure' : 'success' }] };
        }
        if (endpoint.includes('PRODUCTION_DEPLOY_ENABLED')) return { value: over.gate || 'false' };
        if (endpoint.includes('status=in_progress')) return { workflow_runs: over.competing ? [{ id: 9, name: 'CI / CD', event: 'workflow_dispatch', status: 'in_progress' }] : [] };
        return {};
    });
    const httpsGetJson = async () => ({ status: 200, json: { gitShortSha: CAND.slice(0, 7), migrations: { count: 88 } } });
    const gitAncestor = over.gitAncestor || (() => true);
    return { gh, ssh, httpsGetJson, gitAncestor };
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
        const scripts = [];
        const base = stubs();
        const ssh = (script) => { scripts.push(script); return base.ssh(script); };
        await plan(args, { ...base, ssh });
        expect(scripts.some((s) => /rmi\s+-f/.test(s))).toBe(false);
    });

    test('a lease held by another owner blocks production ownership', async () => {
        const ssh = (script) => {
            if (script.includes('.deploy-lease')) return JSON.stringify({ owner: 'other-agent', created_at: new Date().toISOString() });
            return stubs().ssh(script);
        };
        const out = await plan(args, { ...stubs(), ssh });
        expect(out.blockers.join(' ')).toMatch(/lease/);
    });

    test('a competing release run blocks', async () => {
        const out = await plan(args, stubs({ competing: true }));
        expect(out.blockers.join(' ')).toMatch(/no-competing-runs/);
    });

    test('a stale lease is a warning, not a blocker', async () => {
        const ssh = (script) => {
            if (script.includes('.deploy-lease')) return JSON.stringify({ owner: 'ghost', created_at: new Date(Date.now() - 5 * 3600000).toISOString() });
            return stubs().ssh(script);
        };
        const out = await plan(args, { ...stubs(), ssh });
        expect(out.blockers).toEqual([]);
        expect(out.checks.find((c) => c.id === 'lease').status).toBe('warn');
    });
});
