'use strict';

/**
 * CI/CD Batch B contract (R03 build-once reuse + R04 verification/artifact
 * scope separation; founder Decision 3 — approve-to-implement, bounded).
 *
 * Two independent properties must hold TOGETHER:
 *   1. VERIFICATION scope is untouched: `changes.outputs.backend/frontend/
 *      growth` keep their exact impact semantics for pull_request, push and
 *      dispatch; every test lane (test / integration / meta-e2e / frontend-e2e
 *      / deployment-config / docker-build-validation) and the PR merge gate
 *      keep consuming ONLY those. No test scope may be narrowed OR widened by
 *      Batch B, and no build-scope output may leak into a verification gate.
 *   2. ARTIFACT scope becomes pair-based + reuse-aware: a trusted main push
 *      (release.yml workflow_call with no target) publishes the COMPLETE
 *      backend+frontend :<sha> pair, and the build job REUSES an
 *      already-published, revision-verified :<sha> manifest digest instead of
 *      rebuilding it (observed pre-fix cost: the same SHA built twice with
 *      different digests, e.g. a79d8bc1 vs 40c23c3f, plus 9-13 min per failed
 *      arm64 QEMU attempt on every forced target=all dispatch).
 *
 * The reuse resolution MUST reuse the existing validated idioms (single
 * linux/arm64 runtime platform via imagetools+jq, pull + inspect the
 * org.opencontainers.image.revision label — the same pattern that already
 * protects exact-artifact promotion in this file and in the mission's P1
 * history: a mutable tag is never trusted without revision proof), and it
 * must NEVER fail the job: any miss leaves the output empty and the normal
 * build proceeds exactly as before.
 *
 * Structural text asserts on the real workflow file, mirroring
 * ci-efficiency.test.js (same jobBlock/ifCond technique).
 */

const fs = require('fs');
const path = require('path');

const wfPath = path.resolve(__dirname, '../../../.github/workflows/ci-cd.yml');
const wf = fs.readFileSync(wfPath, 'utf8');
const releasePath = path.resolve(__dirname, '../../../.github/workflows/release.yml');
const releaseWf = fs.readFileSync(releasePath, 'utf8');

// ── helpers (shared idiom with ci-efficiency.test.js) ────────────────────────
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
    // Handles all block styles this file uses: |, |-, >, >- (folded deploy).
    if (inline && !/^[|>][-+]?$/.test(inline)) return inline;
    const out = [];
    for (let j = i + 1; j < lines.length; j++) {
        if (/^\s{6,}\S/.test(lines[j])) out.push(lines[j].trim());
        else break;
    }
    return out.join(' ');
};

// Everything from the job's `steps:` key onward (the job-level `if:` lives
// ABOVE it, so slicing here keeps verification refs in the job `if:` out of
// "no verification scope may appear in build STEPS" assertions).
const stepsRegion = (block) => {
    const i = block.indexOf('\n    steps:');
    if (i < 0) throw new Error('steps region not found');
    return block.slice(i);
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

const changesJob = jobBlock('changes');
const buildJob = jobBlock('build');
const buildSteps = stepsRegion(buildJob);
const resolveStep = stepBody(buildJob, 'Resolve already-published candidate digests');
const filterScript = stepBody(changesJob, 'Detect changed service paths locally');

// ── 1. changes job: scope separation, verification semantics intact ─────────
describe('R04 — changes job exports artifact scope ALONGSIDE unchanged verification scope', () => {
    test('verification outputs keep their exact current expressions', () => {
        expect(changesJob).toContain("backend: ${{ steps.filter.outputs.backend == 'true' }}");
        expect(changesJob).toContain("frontend: ${{ steps.filter.outputs.frontend == 'true' }}");
        expect(changesJob).toContain("growth: ${{ steps.filter.outputs.growth == 'true' }}");
    });

    test('build_backend/build_frontend outputs are added, mapped from the filter step', () => {
        expect(changesJob).toContain("build_backend: ${{ steps.filter.outputs.build_backend == 'true' }}");
        expect(changesJob).toContain("build_frontend: ${{ steps.filter.outputs.build_frontend == 'true' }}");
        expect(filterScript).toContain('echo "build_backend=$build_backend" >> "$GITHUB_OUTPUT"');
        expect(filterScript).toContain('echo "build_frontend=$build_frontend" >> "$GITHUB_OUTPUT"');
        expect(filterScript).toContain('build_backend=false');
        expect(filterScript).toContain('build_frontend=false');
    });

    test('the impact-detection loop (verification semantics) is byte-identical', () => {
        // The three case-lists decide backend/frontend/growth — none of them may
        // gain or lose a path entry, and they must still assign exactly the
        // verification variables (never build_*).
        expect(filterScript).toContain('EasyMod-backend/*|docker-compose.prod.yml|docker-compose.test.yml|scripts/run-backend-integration.js|scripts/rollback-rehearsal.sh|docs/deployment/MONOREPO_CUTOVER_RUNBOOK.md|package.json|package-lock.json|.github/workflows/ci-cd.yml|.github/workflows/release.yml|.github/workflows/grant-growth-role.yml|.github/workflows/seed-initial-growth-admin.yml|.github/workflows/grant-platform-admin.yml)');
        expect(filterScript).toContain('EasyMod-frontend/*|Caddyfile|package.json|package-lock.json|.github/workflows/ci-cd.yml)');
        expect(filterScript).toContain('EasyMod-growth/*|EasyMod-extension/*|EasyMod-backend/*|scripts/run-growth-e2e.js|Caddyfile|docker-compose.prod.yml|docker-compose.test.yml|package.json|package-lock.json|.github/workflows/growth-os.yml|.github/workflows/ci-cd.yml|.github/workflows/grant-growth-role.yml|.github/workflows/seed-initial-growth-admin.yml)');
        const loop = filterScript.slice(filterScript.indexOf('while IFS= read -r path'), filterScript.indexOf('done <<< "$changed_paths"'));
        expect(loop).not.toMatch(/build_backend|build_frontend/);
    });

    test('dispatch/call-with-target maps build_* as today: backend/frontend/all/restore-floor', () => {
        // Inside the dispatch branch, build_* mirror the forced target mapping
        // (restore-floor/probe → neither, all → both).
        expect(filterScript).toMatch(/\[\[ "\$TARGET" == "all" \|\| "\$TARGET" == "backend" \]\] && backend=true/);
        expect(filterScript).toMatch(/\[\[ "\$TARGET" == "all" \|\| "\$TARGET" == "frontend" \]\] && frontend=true/);
        expect(filterScript).toContain('build_backend="$backend"');
        expect(filterScript).toContain('build_frontend="$frontend"');
    });

    test('trusted main push (release.yml call, empty target, refs/heads/main) sets BOTH build outputs true WITHOUT touching verification outputs', () => {
        const condLine = 'if [[ "$EVENT_NAME" == "workflow_call" && -z "$TARGET" && "$REF" == "refs/heads/main" ]]; then';
        const i = filterScript.indexOf(condLine);
        expect(i).toBeGreaterThan(-1);
        const body = filterScript.slice(i + condLine.length);
        const fi = body.indexOf('\n          fi');
        expect(fi).toBeGreaterThan(-1);
        const pushBranch = body.slice(0, fi);
        expect(pushBranch).toContain('build_backend=true');
        expect(pushBranch).toContain('build_frontend=true');
        // verification outputs must NOT be forced — no bare backend=true/frontend=true
        expect(pushBranch).not.toMatch(/^\s*backend=true$/m);
        expect(pushBranch).not.toMatch(/^\s*frontend=true$/m);
        // and the push branch sits AFTER the impact mirror (PR/others mirror)
        expect(filterScript.indexOf('build_backend="$backend"')).toBeLessThan(i);
    });

    test('ci-cd.yml still has no direct push trigger (entry stays release.yml)', () => {
        expect(wf).not.toMatch(/^ {2}push:/m);
    });
});

// ── 2. build job: artifact-scoped steps + reuse resolution ──────────────────
describe('R03 — build job publishes per artifact scope and reuses verified :<sha> digests', () => {
    test('per-image build step conditions switched to build_* and NO LONGER reference verification outputs in the steps region', () => {
        expect(buildSteps).toContain("needs.changes.outputs.build_backend == 'true' && env.EXISTING_BACKEND_DIGEST == '' && steps.resolve_published.outputs.backend == ''");
        expect(buildSteps).toContain("needs.changes.outputs.build_frontend == 'true' && env.EXISTING_FRONTEND_DIGEST == '' && steps.resolve_published.outputs.frontend == ''");
        expect(buildSteps).not.toMatch(/needs\.changes\.outputs\.(backend|frontend)\b/);
        // the old inline verification gates in `Set image tags` are gone app-wide
        expect(wf).not.toContain('if [ "${{ needs.changes.outputs.backend }}" = "true" ]; then');
        expect(wf).not.toContain('if [ "${{ needs.changes.outputs.frontend }}" = "true" ]; then');
        const meta = stepBody(buildJob, 'Set image tags');
        expect(meta).toContain('BUILD_BACKEND: ${{ needs.changes.outputs.build_backend }}');
        expect(meta).toContain('BUILD_FRONTEND: ${{ needs.changes.outputs.build_frontend }}');
        expect(meta).toContain('if [ "$BUILD_BACKEND" = "true" ]; then');
        expect(meta).toContain('if [ "$BUILD_FRONTEND" = "true" ]; then');
    });

    test('the EXISTING_*_DIGEST operator-pin guards are retained verbatim on both build steps', () => {
        expect(buildSteps).toContain('env.EXISTING_BACKEND_DIGEST == \'\'');
        expect(buildSteps).toContain('env.EXISTING_FRONTEND_DIGEST == \'\'');
    });

    test('digest outputs follow fresh-build > resolved-reuse > operator-input precedence', () => {
        expect(buildJob).toContain('backend_digest: ${{ steps.backend_image.outputs.digest || steps.resolve_published.outputs.backend || inputs.existing_backend_digest }}');
        expect(buildJob).toContain('frontend_digest: ${{ steps.frontend_image.outputs.digest || steps.resolve_published.outputs.frontend || inputs.existing_frontend_digest }}');
        // the old two-term forms are fully replaced (no stale expression left)
        expect(buildJob).not.toContain('steps.backend_image.outputs.digest || inputs.existing_backend_digest }');
        expect(buildJob).not.toContain('steps.frontend_image.outputs.digest || inputs.existing_frontend_digest }');
    });

    test('resolve step reuses the established arm64 revision-validation idiom', () => {
        expect(resolveStep).toContain('docker buildx imagetools inspect --raw');
        expect(resolveStep).toContain('| if length == 1 then .[0].digest else error("Expected a single linux/arm64 runtime platform") end');
        expect(resolveStep).toContain('linux/arm64');
        expect(resolveStep).toContain('docker pull --quiet --platform linux/arm64');
        expect(resolveStep).toContain('org.opencontainers.image.revision');
        expect(resolveStep).toContain('[[ "$revision" != "$CANDIDATE_SHA" ]]');
        // backend multi-arch integrity check is independent of the frontend one
        expect(resolveStep).toMatch(/need_amd64.*amd64/s);
        expect(resolveStep).toContain('resolve_component backend "$GHCR_BACKEND" "$BUILD_BACKEND" "$EXISTING_BACKEND_DIGEST" true');
        expect(resolveStep).toContain('resolve_component frontend "$GHCR_FRONTEND" "$BUILD_FRONTEND" "$EXISTING_FRONTEND_DIGEST" false');
        // digest-shape validation before anything is emitted as an output
        expect(resolveStep).toContain('[[ "$list_digest" =~ ^sha256:[0-9a-f]{64}$ ]]');
        expect(resolveStep).toContain('[[ "$platform_digest" =~ ^sha256:[0-9a-f]{64}$ ]]');
    });

    test('resolve step is failure-safe: misses emit empty output, never exit/fail', () => {
        // no deliberate failures at all inside the resolve body
        expect(resolveStep).not.toMatch(/\bexit 1\b/);
        expect(resolveStep).not.toMatch(/\breturn 1\b/);
        expect(resolveStep).not.toMatch(/^\s*set -e/m);
        // every fallible line is guarded, and both call sites are tail-guarded
        expect(resolveStep).toContain('--password-stdin >/dev/null 2>&1 || true');
        expect(resolveStep).toContain('|| echo "resolve[backend]: fell through unexpectedly - build proceeds normally"');
        expect(resolveStep).toContain('|| echo "resolve[frontend]: fell through unexpectedly - build proceeds normally"');
        // scope guards: only components in artifact scope with no operator pin
        expect(resolveStep).toContain('if [[ "$want_build" != "true" ]]; then');
        expect(resolveStep).toContain('if [[ -n "$existing" ]]; then');
        // output is ONLY written on a full verification match
        expect(resolveStep).toContain('echo "$out_name=$list_digest" >> "$GITHUB_OUTPUT"');
        // auth: the token is piped via env (never argv), inside the step
        expect(resolveStep).toContain('printf \'%s\' "$GH_TOKEN" | docker login ghcr.io -u "$GH_ACTOR" --password-stdin');
        expect(resolveStep).toContain('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}');
    });

    test('build job if-block semantics UNCHANGED from Batch A (verification tolerance intact)', () => {
        const c = ifCond(buildJob);
        expect(c).toMatch(/always\(\)/);
        expect(c).toMatch(/github\.event_name != 'pull_request'/);
        expect(c).toMatch(/refs\/heads\/main/);
        expect(c).toMatch(/inputs\.target != 'restore-floor'/);
        expect(c).toMatch(/needs\.changes\.result == 'success'/);
        expect(c).toMatch(/needs\.test\.result == 'success'/);
        expect(c).toMatch(/needs\.deployment-config\.result == 'success'/);
        expect(c).toMatch(/needs\.integration\.result == 'success' \|\| needs\.changes\.outputs\.backend != 'true'/);
        expect(c).toMatch(/needs\.meta-e2e\.result == 'success' \|\| needs\.changes\.outputs\.backend != 'true'/);
        // the job still triggers on VERIFICATION scope (backend OR frontend) —
        // unchanged; Batch B only moved per-image step gating to artifact scope.
        expect(c).toMatch(/\(needs\.changes\.outputs\.backend == 'true' \|\| needs\.changes\.outputs\.frontend == 'true'\)/);
        expect(c).not.toMatch(/build_backend|build_frontend/);
    });

    test('exact-artifact validators inside Set image tags are untouched (promotion pairing)', () => {
        const meta = stepBody(buildJob, 'Set image tags');
        expect(meta).toContain('candidate_revision=$(arm64_image_revision "$GHCR_BACKEND@$EXISTING_BACKEND_DIGEST")');
        expect(meta).toContain('test "$candidate_revision" = "$SHA"');
        expect(meta).toContain('pull_arm64_image "$GHCR_FRONTEND@$EXISTING_FRONTEND_DIGEST" >/dev/null');
        expect(meta).toContain('if [ "$RELEASE_TARGET" = backend ]; then');
        expect(meta).toContain('elif [ "$RELEASE_TARGET" = all ]; then');
        expect(meta).toContain('test "$revision" = "$SHA"');
    });
});

// ── 3. verification consumers keep consuming verification scope ─────────────
describe('no test-scope leak — verification jobs and gating untouched by build_*', () => {
    test('test / integration / meta-e2e / frontend-e2e conditions still reference backend/frontend only', () => {
        expect(ifCond(jobBlock('test'))).toMatch(/needs\.changes\.outputs\.backend == 'true' \|\| needs\.changes\.outputs\.frontend == 'true'/);
        // Batch C intentionally adds the always()/qualify guard wrapper to all
        // four verification lanes; the ORIGINAL impact terms must stay present
        // verbatim (byte-substring) — the guarded shape and the reuse=false
        // equivalence are pinned in ci-batch-c.contract.test.js.
        expect(ifCond(jobBlock('integration'))).toMatch(/needs\.changes\.outputs\.backend == 'true'/);
        expect(ifCond(jobBlock('meta-e2e'))).toMatch(/needs\.changes\.outputs\.backend == 'true'/);
        expect(ifCond(jobBlock('frontend-e2e'))).toMatch(/needs\.changes\.outputs\.frontend == 'true'/);
        for (const j of ['test', 'integration', 'meta-e2e', 'frontend-e2e', 'deployment-config']) {
            expect(jobBlock(j)).not.toMatch(/build_backend|build_frontend/);
        }
    });

    test('deployment-config + docker-build-validation keep the Batch A tolerance on verification outputs', () => {
        expect(ifCond(jobBlock('deployment-config'))).toMatch(/needs\.meta-e2e\.result == 'success' \|\| needs\.changes\.outputs\.backend != 'true'/);
        expect(ifCond(jobBlock('deployment-config'))).toMatch(/\(needs\.changes\.outputs\.backend == 'true' \|\| needs\.changes\.outputs\.frontend == 'true'\)/);
        expect(ifCond(jobBlock('docker-build-validation'))).toMatch(/needs\.changes\.outputs\.backend != 'true'/);
        // PR docker-build-validation step gates stay on verification outputs
        const dbv = jobBlock('docker-build-validation');
        expect(dbv).toContain("if: needs.changes.outputs.backend == 'true'");
        expect(dbv).toContain("if: needs.changes.outputs.frontend == 'true'");
        expect(dbv).not.toMatch(/build_backend|build_frontend/);
    });

    test('deploy + restore-floor never see artifact-scope outputs (deploy gating untouched)', () => {
        expect(jobBlock('deploy')).not.toMatch(/build_backend|build_frontend/);
        expect(jobBlock('restore-floor')).not.toMatch(/build_backend|build_frontend/);
        expect(ifCond(jobBlock('deploy'))).toContain('inputs.deploy_confirmation == format(\'DEPLOY-{0}\', github.sha)');
        expect(ifCond(jobBlock('deploy'))).toContain('vars.PRODUCTION_DEPLOY_ENABLED == \'true\'');
        expect(ifCond(jobBlock('deploy'))).toContain('inputs.target != \'restore-floor\'');
        expect(ifCond(jobBlock('deploy'))).toContain('inputs.target != \'frontend\' || inputs.existing_candidate_sha == github.sha');
    });

    test('pr-merge-gate still reads the three verification outputs', () => {
        const gate = jobBlock('pr-merge-gate');
        expect(gate).toContain('BACKEND: ${{ needs.changes.outputs.backend }}');
        expect(gate).toContain('FRONTEND: ${{ needs.changes.outputs.frontend }}');
        expect(gate).toContain('GROWTH: ${{ needs.changes.outputs.growth }}');
        expect(gate).not.toMatch(/build_backend|build_frontend/);
    });

    test('release.yml documents build-once and still forwards every existing_* input', () => {
        expect(releaseWf).toContain('Batch B (build-once)');
        expect(releaseWf).toContain('existing_backend_digest: ${{ inputs.existing_backend_digest }}');
        expect(releaseWf).toContain('existing_frontend_digest: ${{ inputs.existing_frontend_digest }}');
        expect(releaseWf).toContain('expected_rollback_backend_digest: ${{ inputs.expected_rollback_backend_digest }}');
        expect(releaseWf).toContain('expected_rollback_frontend_digest: ${{ inputs.expected_rollback_frontend_digest }}');
    });
});

// ── 4. if-scalar hygiene (Batch A P1 class must stay impossible) ────────────
describe('workflow expression hygiene', () => {
    test('NO job/step if-scalar contains comment lines (Actions expressions have no # syntax)', () => {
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
        // inline if: values must not embed '#' either
        for (const l of lines) {
            const m = l.match(/^\s*if:\s+(?![*|>])(.*)$/);
            if (m) expect(m[1]).not.toContain('#');
        }
    });
});

// ── 5. decision matrix (pure JS simulation of the edited graph) ─────────────
describe('Batch B decision matrix (pure simulation)', () => {
    const DIGEST = `sha256:${'d'.repeat(64)}`;
    const FRESH = `sha256:${'f'.repeat(64)}`;

    // Mirrors the edited changes-script branch structure EXACTLY.
    const changesSim = ({ event, target, ref, impact = { backend: false, frontend: false } }) => {
        let backend = false; let frontend = false;
        let build_backend = false; let build_frontend = false;
        if (event === 'workflow_dispatch' || (event === 'workflow_call' && target !== '')) {
            backend = target === 'all' || target === 'backend';
            frontend = target === 'all' || target === 'frontend';
            build_backend = backend;
            build_frontend = frontend;
        } else {
            backend = impact.backend;
            frontend = impact.frontend;
            build_backend = backend;   // PR + unknown: mirror build-relevant values
            build_frontend = frontend;
            if (event === 'workflow_call' && target === '' && ref === 'refs/heads/main') {
                build_backend = true;   // trusted main push: pair-ready candidate
                build_frontend = true;
            }
        }
        return { backend, frontend, build_backend, build_frontend };
    };

    // Mirrors the resolve step + build step conditions + digest outputs.
    const publishSim = ({ build_backend, build_frontend, existing_backend = '', existing_frontend = '', published_backend_tag = false, published_frontend_tag = false }) => {
        const resolve = (build, existing, published) =>
            (build && existing === '' && published) ? DIGEST : '';
        const resolved_backend = resolve(build_backend, existing_backend, published_backend_tag);
        const resolved_frontend = resolve(build_frontend, existing_frontend, published_frontend_tag);
        const step = (build, existing, resolved) => build && existing === '' && resolved === '';
        const built_backend = step(build_backend, existing_backend, resolved_backend) ? FRESH : '';
        const built_frontend = step(build_frontend, existing_frontend, resolved_frontend) ? FRESH : '';
        return {
            built_backend: !!built_backend,
            built_frontend: !!built_frontend,
            backend_digest: built_backend || resolved_backend || existing_backend,
            frontend_digest: built_frontend || resolved_frontend || existing_frontend,
        };
    };

    // Mirrors the (unchanged) build-job if expression.
    const buildJobIf = ({ event, ref, target, backend, frontend, results }) =>
        event !== 'pull_request' && ref === 'refs/heads/main' && target !== 'restore-floor'
        && results.changes === 'success' && results.test === 'success' && results.dc === 'success'
        && (results.integration === 'success' || !backend) && (results.meta === 'success' || !backend)
        && (backend || frontend);

    const push = (impact, results = { changes: 'success', test: 'success', dc: 'success', integration: null, meta: null }) => {
        const c = changesSim({ event: 'workflow_call', target: '', ref: 'refs/heads/main', impact });
        const integ = c.backend ? (results.integration || 'success') : 'skipped';
        const meta = c.backend ? (results.meta || 'success') : 'skipped';
        return { c, runs: buildJobIf({ event: 'workflow_call', ref: 'refs/heads/main', target: '', backend: c.backend, frontend: c.frontend, results: { ...results, integration: integ, meta } }), integ, meta };
    };

    test('frontend-only push: verification backend jobs stay skipped, artifact scope publishes the PAIR', () => {
        const { c, runs, integ, meta } = push({ backend: false, frontend: true });
        expect(c).toMatchObject({ backend: false, frontend: true, build_backend: true, build_frontend: true });
        expect(integ).toBe('skipped'); expect(meta).toBe('skipped');
        expect(runs).toBe(true);
        const p = publishSim({ build_backend: c.build_backend, build_frontend: c.build_frontend });
        expect(p.built_backend).toBe(true);
        expect(p.built_frontend).toBe(true); // the pair — this is the change
    });

    test('backend-only push: same — complete pair candidate published every push', () => {
        const { c } = push({ backend: true, frontend: false });
        expect(c).toMatchObject({ backend: true, frontend: false, build_backend: true, build_frontend: true });
        const p = publishSim({ build_backend: c.build_backend, build_frontend: c.build_frontend });
        expect(p.built_backend && p.built_frontend).toBe(true);
    });

    test('shared-contract push (lockfile): verification both, build pair (unchanged outcome, unchanged cost)', () => {
        const { c } = push({ backend: true, frontend: true });
        expect(c).toMatchObject({ backend: true, frontend: true, build_backend: true, build_frontend: true });
    });

    test('pull_request mirrors today\'s build-relevant values and never publishes (build job event-gated off)', () => {
        const c = changesSim({ event: 'pull_request', target: '', ref: 'refs/pull/1/merge', impact: { backend: false, frontend: true } });
        expect(c).toMatchObject({ backend: false, frontend: true, build_backend: false, build_frontend: true });
        const runs = buildJobIf({ event: 'pull_request', ref: 'refs/pull/1/merge', target: '', backend: c.backend, frontend: c.frontend, results: { changes: 'success', test: 'success', dc: 'success', integration: 'skipped', meta: 'skipped' } });
        expect(runs).toBe(false);
    });

    test('dispatch target=backend: build_backend only; EXISTING_FRONTEND_DIGEST carry-forward unchanged', () => {
        const c = changesSim({ event: 'workflow_dispatch', target: 'backend', ref: 'refs/heads/main', impact: {} });
        expect(c).toMatchObject({ backend: true, frontend: false, build_backend: true, build_frontend: false });
        const rollback = `sha256:${'a'.repeat(64)}`;
        // pair was already published by the push: backend REUSES, frontend stays
        // exactly the operator-pinned rollback digest (unchanged path).
        const p = publishSim({ build_backend: true, build_frontend: false, existing_frontend: rollback, published_backend_tag: true });
        expect(p.built_backend).toBe(false);
        expect(p.backend_digest).toBe(DIGEST);
        expect(p.built_frontend).toBe(false);
        expect(p.frontend_digest).toBe(rollback);
        // and without a published tag the reader build still happens (fallback)
        const fb = publishSim({ build_backend: true, build_frontend: false, existing_frontend: rollback });
        expect(fb.built_backend).toBe(true);
    });

    test('dispatch target=all after a pair-publishing push: resolve supplies BOTH digests, both build steps are skipped (replaces today\'s full forced rebuild)', () => {
        const c = changesSim({ event: 'workflow_dispatch', target: 'all', ref: 'refs/heads/main', impact: {} });
        expect(c).toMatchObject({ build_backend: true, build_frontend: true });
        const p = publishSim({ build_backend: true, build_frontend: true, published_backend_tag: true, published_frontend_tag: true });
        expect(p.built_backend).toBe(false);
        expect(p.built_frontend).toBe(false);
        expect(p.backend_digest).toBe(DIGEST);
        expect(p.frontend_digest).toBe(DIGEST);
    });

    test('dispatch target=all with NO published pair (old sha / GC / never-published): build proceeds as today', () => {
        const p = publishSim({ build_backend: true, build_frontend: true, published_backend_tag: false, published_frontend_tag: false });
        expect(p.built_backend).toBe(true);
        expect(p.built_frontend).toBe(true);
        expect(p.backend_digest).toBe(FRESH);
        expect(p.frontend_digest).toBe(FRESH);
    });

    test('dispatch target=frontend: backend digest STAYS empty even when a :<sha> backend tag exists — the frontend-only substitution guard cannot be tripped by reuse', () => {
        const c = changesSim({ event: 'workflow_dispatch', target: 'frontend', ref: 'refs/heads/main', impact: {} });
        expect(c).toMatchObject({ backend: false, frontend: true, build_backend: false, build_frontend: true });
        const p = publishSim({ build_backend: false, build_frontend: true, published_backend_tag: true });
        expect(p.backend_digest).toBe(''); // "Reject backend substitutions in frontend-only releases" holds
        expect(p.built_backend).toBe(false);
    });

    test('dispatch target=restore-floor builds nothing (unchanged); probe likewise', () => {
        expect(changesSim({ event: 'workflow_dispatch', target: 'restore-floor', ref: 'refs/heads/main' }))
            .toMatchObject({ backend: false, frontend: false, build_backend: false, build_frontend: false });
        expect(changesSim({ event: 'workflow_dispatch', target: 'probe', ref: 'refs/heads/main' }))
            .toMatchObject({ build_backend: false, build_frontend: false });
    });

    test('a main push can never enqueue the build job when both verification flags are false (no orphan pair without test coverage)', () => {
        const c = changesSim({ event: 'workflow_call', target: '', ref: 'refs/heads/main', impact: { backend: false, frontend: false } });
        expect(c).toMatchObject({ build_backend: true, build_frontend: true });
        const runs = buildJobIf({ event: 'workflow_call', ref: 'refs/heads/main', target: '', backend: false, frontend: false, results: { changes: 'success', test: 'skipped', dc: 'skipped', integration: 'skipped', meta: 'skipped' } });
        expect(runs).toBe(false);
        // (release.yml's path filter makes impact false/false unreachable in
        // practice — every path that triggers a release push sets at least one
        // verification flag — so no push publishes a pair nobody was tested for.)
    });

    test('reuse requires an operator-empty pin AND artifact scope: a pinned digest is never overwritten by resolution', () => {
        const p = publishSim({ build_backend: true, existing_backend: `sha256:${'9'.repeat(64)}`, published_backend_tag: true });
        expect(p.backend_digest).toBe(`sha256:${'9'.repeat(64)}`); // input, not resolved tag
    });
});
