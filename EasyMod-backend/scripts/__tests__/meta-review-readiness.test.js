'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
    evaluateReadiness,
    formatResult,
} = require('../meta-review-readiness');

const SCRIPT = path.resolve(__dirname, '..', 'meta-review-readiness.js');
const DOCS_DIR = path.resolve(__dirname, '..', '..', '..', 'docs', 'meta-review-readiness-20261223');
const SYNTHETIC_FIXTURE = path.join(DOCS_DIR, 'fixtures', 'readiness.synthetic.json');
const ACTUAL_BUNDLE = path.join(DOCS_DIR, 'readiness.json');
const NOW = '2026-12-23T00:00:00.000Z';

const loadSynthetic = () => JSON.parse(fs.readFileSync(SYNTHETIC_FIXTURE, 'utf8'));

function liveBundle(overrides = {}) {
    const bundle = loadSynthetic();
    const sha = 'a'.repeat(40);
    bundle.evidenceSource = 'live';
    bundle.label = '';
    bundle.declaredVerdict = 'META_REVIEW_GO';
    bundle.testedSha = sha;
    bundle.submissionApp = { alias: 'saas-easymod', parentAppAlias: 'saas-easymod', isTestApp: false };
    bundle.permissions = bundle.permissions.map((permission) => ({
        ...permission,
        evidenceRef: `private:test#${permission.name}`,
        callAttribution: { ...permission.callAttribution, appAlias: 'saas-easymod' },
        recording: { ...permission.recording, source: 'live', appAlias: 'saas-easymod' },
    }));
    bundle.dashboard = { ...bundle.dashboard, parentAppAlias: 'saas-easymod' };
    bundle.reviewEnvironment = { ...bundle.reviewEnvironment, buildSha: sha };
    bundle.isolation = {
        ...bundle.isolation,
        evidenceRef: 'private:test#isolation',
        evidenceSource: 'live',
    };
    bundle.ci = { ...bundle.ci, reviewedSha: sha };
    bundle.evidence = {
        privateVerificationProcess: 'approved',
        entries: [{
            ref: 'private:test#permission',
            kind: 'permission',
            source: 'live',
            checkedAt: '2026-12-22T22:00:00.000Z',
            expiresAt: '2026-12-29T22:00:00.000Z',
            appAlias: 'saas-easymod',
            sha,
        }],
    };
    return { ...bundle, ...overrides };
}

const evaluate = (bundle, options = {}) => evaluateReadiness(bundle, {
    now: NOW,
    bundleDir: DOCS_DIR,
    ...options,
});

describe('meta-review-readiness — synthetic fixture and live structural path', () => {
    test('all-fixture pass is labelled SYNTHETIC ONLY and is never META_REVIEW_GO', () => {
        const result = evaluate(loadSynthetic());
        expect(result.ok).toBe(true);
        expect(result.label).toBe('SYNTHETIC ONLY');
        expect(result.syntheticOnly).toBe(true);
        expect(result.computedVerdict).toBe('SYNTHETIC_ONLY_PASS');
        expect(result.issues).toEqual([]);
        const text = formatResult(result);
        expect(text).toContain('SYNTHETIC ONLY');
        expect(text).not.toContain('computed verdict: META_REVIEW_GO');
    });

    test('a complete live-shaped test bundle computes META_REVIEW_GO and requires manual review of private refs', () => {
        const result = evaluate(liveBundle());
        expect(result.ok).toBe(true);
        expect(result.computedVerdict).toBe('META_REVIEW_GO');
        expect(result.consistent).toBe(true);
        expect(result.manualReviewRequired.length).toBeGreaterThan(0);
    });

    test('wrong-app, mismatched-SHA and contradictory verdict are rejected', () => {
        const wrongApp = liveBundle();
        wrongApp.submissionApp.alias = 'saas-easymod - TestApp';
        expect(evaluate(wrongApp).issues.map((i) => i.code)).toEqual(expect.arrayContaining(['WRONG_APP']));

        const wrongSha = liveBundle();
        wrongSha.reviewEnvironment.buildSha = 'b'.repeat(40);
        expect(evaluate(wrongSha).issues.map((i) => i.code)).toContain('MISMATCHED_SHA');

        const conditional = liveBundle({ declaredVerdict: 'CONDITIONAL GO' });
        const conditionalResult = evaluate(conditional);
        expect(conditionalResult.ok).toBe(false);
        expect(conditionalResult.issues.map((i) => i.code)).toEqual(expect.arrayContaining([
            'CONDITIONAL_VERDICT_FORBIDDEN', 'INVALID_VERDICT',
        ]));
    });
});

describe('meta-review-readiness — required negative cases', () => {
    test.each([
        ['missing prerequisite', (b) => { b.decisions.dependencyDecisionSettled = false; }, 'UNRESOLVED_PREREQUISITE'],
        ['unapproved scope', (b) => {
            b.permissions.push({ ...b.permissions[0], name: 'pages_manage_engagement', requested: true });
        }, 'UNAPPROVED_SCOPE'],
        ['no successful credited call', (b) => { b.permissions[0].callCredited = false; }, 'MISSING_CREDITED_CALL'],
        ['wrong attribution app', (b) => { b.permissions[0].callAttribution.appAlias = 'other-app'; }, 'WRONG_APP'],
        ['inaccessible reviewer flow', (b) => { b.reviewEnvironment.exists = false; }, 'INACCESSIBLE_REVIEWER_FLOW'],
        ['absent recording', (b) => {
            b.permissions[0].recording.ref = null;
            b.permissions[0].recording.recordedAt = null;
        }, 'ABSENT_RECORDING'],
        ['isolation issue', (b) => {
            b.isolation.liveVerified = false;
            b.isolation.queueSseSeparate = false;
        }, 'ISOLATION_ISSUE'],
        ['expired evidence (old call)', (b) => {
            b.permissions[0].lastSuccessfulCallAt = '2026-11-01T00:00:00.000Z';
        }, 'EXPIRED_EVIDENCE'],
        ['synthetic evidence used in live bundle', (b) => {
            b.evidence.entries[0].source = 'synthetic';
        }, 'SYNTHETIC_EVIDENCE_NOT_LIVE'],
        ['missing live evidence', (b) => { b.evidence.entries = []; }, 'MISSING_LIVE_EVIDENCE'],
    ])('%s → BLOCKED with %s', (_label, mutate, expectedCode) => {
        const bundle = liveBundle();
        mutate(bundle);
        const result = evaluate(bundle);
        expect(result.ok).toBe(false);
        expect(result.computedVerdict).toBe('META_REVIEW_BLOCKED');
        expect(result.issues.map((issue) => issue.code)).toContain(expectedCode);
        // A GO claim alongside a blocker must be flagged as contradictory.
        expect(result.consistent).toBe(false);
        expect(result.issues.map((issue) => issue.code)).toContain('CONTRADICTORY_VERDICT');
    });

    test('expired bundle/evidence fails even if everything else is current', () => {
        const bundle = liveBundle();
        const result = evaluateReadiness(bundle, {
            now: '2027-02-01T00:00:00.000Z',
            bundleDir: DOCS_DIR,
        });
        expect(result.ok).toBe(false);
        expect(result.computedVerdict).toBe('META_REVIEW_BLOCKED');
        expect(result.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining([
            'EXPIRED_EVIDENCE', 'CONTRADICTORY_VERDICT',
        ]));
    });
});

describe('meta-review-readiness — actual packet and CLI', () => {
    test('the committed M03 packet is a consistent META_REVIEW_BLOCKED bundle', () => {
        const bundle = JSON.parse(fs.readFileSync(ACTUAL_BUNDLE, 'utf8'));
        const result = evaluate(bundle);
        expect(result.ok).toBe(false);
        expect(result.computedVerdict).toBe('META_REVIEW_BLOCKED');
        expect(result.declaredVerdict).toBe('META_REVIEW_BLOCKED');
        expect(result.consistent).toBe(true);
        expect(result.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining([
            'UNRESOLVED_PREREQUISITE',
            'MISSING_LIVE_EVIDENCE',
            'MISSING_CREDITED_CALL',
            'ABSENT_RECORDING',
            'INACCESSIBLE_REVIEWER_FLOW',
            'ISOLATION_ISSUE',
            'MISSING_FILE', // only if 07-verification.md is absent; must never remain
        ].filter((code) => code !== 'MISSING_FILE')));
        expect(result.issues.map((issue) => issue.code)).not.toContain('MISSING_FILE');
    });

    test('CLI accepts the synthetic fixture only with --fixture-check and never as GO', () => {
        const fixture = spawnSync(process.execPath, [
            SCRIPT, '--bundle', SYNTHETIC_FIXTURE, '--bundle-dir', DOCS_DIR, '--now', NOW, '--fixture-check',
        ], { encoding: 'utf8', timeout: 15000 });
        expect(fixture.status).toBe(0);
        expect(fixture.stdout).toContain('SYNTHETIC ONLY');
        expect(fixture.stdout).toContain('computed verdict: SYNTHETIC_ONLY_PASS');

        const refused = spawnSync(process.execPath, [
            SCRIPT, '--bundle', SYNTHETIC_FIXTURE, '--bundle-dir', DOCS_DIR, '--now', NOW,
        ], { encoding: 'utf8', timeout: 15000 });
        expect(refused.status).toBe(1);
    });

    test('CLI returns nonzero and BLOCKED for the actual packet', () => {
        const actual = spawnSync(process.execPath, [
            SCRIPT, '--bundle', ACTUAL_BUNDLE, '--now', NOW,
        ], { encoding: 'utf8', timeout: 15000 });
        expect(actual.status).toBe(1);
        expect(actual.stdout).toContain('computed verdict: META_REVIEW_BLOCKED');
        expect(actual.stdout).toContain('UNRESOLVED_PREREQUISITE');
    });
});
