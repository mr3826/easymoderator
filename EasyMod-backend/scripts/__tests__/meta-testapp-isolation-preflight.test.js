'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
    REQUIRED_ISOLATION_ITEMS,
    evaluateIsolationManifest,
    formatResult,
    isProductionHost,
    isValidEvidenceRef,
} = require('../meta-testapp-isolation-preflight');

const SCRIPT = path.resolve(__dirname, '..', 'meta-testapp-isolation-preflight.js');
const FIXTURES = path.resolve(__dirname, '..', '..', '..', 'docs', 'meta-portfolio-onboarding-20261221', 'fixtures');
const POSITIVE = path.join(FIXTURES, 'testapp-isolation.synthetic.json');
const SHARED_PROD = path.join(FIXTURES, 'testapp-isolation.shared-production.invalid.json');
const MISSING_EVIDENCE = path.join(FIXTURES, 'testapp-isolation.missing-evidence.invalid.json');
const WRONG_CALLBACK = path.join(FIXTURES, 'testapp-isolation.wrong-callback.invalid.json');

const load = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const codes = (result) => result.problems.map((p) => p.code);

function runCli(file, mode = 'synthetic') {
    return spawnSync(process.execPath, [SCRIPT, '--manifest', file, '--mode', mode], {
        encoding: 'utf8',
        timeout: 15000,
    });
}

describe('Meta TestApp offline isolation preflight', () => {
    test('positive synthetic fixture passes local readiness while live readiness stays NOT_VERIFIED', () => {
        const result = evaluateIsolationManifest(load(POSITIVE), { mode: 'synthetic' });
        expect(result.redacted).toBe(true);
        expect(result.safe).toBe(true);
        expect(result.localReadiness.status).toBe('PASS');
        expect(result.liveEnvironmentReadiness.status).toBe('NOT_VERIFIED');
        expect(result.checklist).toHaveLength(REQUIRED_ISOLATION_ITEMS.length);
        expect(result.checklist.every((row) => row.status === 'verified' && row.verified)).toBe(true);

        const text = formatResult(result);
        expect(text).toContain('redacted=true');
        expect(text).toContain('live environment readiness: NOT_VERIFIED');
        // Redacted output must not echo manifest values/host literals.
        expect(text).not.toContain('testapp-web.example.test');
        expect(text).not.toContain('testapp-api.example.test');
        expect(text).not.toContain('local-synthetic:dns-tls-ownership');

        const cli = runCli(POSITIVE);
        expect(cli.status).toBe(0);
        expect(cli.stdout).toContain('local readiness: PASS');
        expect(cli.stdout).toContain('NOT_VERIFIED');
    });

    test('rejects a simulated shared production resource with a nonzero exit', () => {
        const result = evaluateIsolationManifest(load(SHARED_PROD), { mode: 'synthetic' });
        expect(result.safe).toBe(false);
        expect(result.localReadiness.status).toBe('FAIL');
        expect(codes(result)).toEqual(expect.arrayContaining([
            'SHARED_PRODUCTION_RESOURCE',
            'ISOLATION_EVIDENCE_CONFLICTING',
            'OUTBOUND_DESTINATIONS_UNSAFE',
        ]));
        // Production hostnames are rejected as origins.
        expect(codes(result)).toEqual(expect.arrayContaining(['WEB_ORIGIN_INVALID', 'API_ORIGIN_INVALID']));
        const text = formatResult(result);
        expect(text).not.toContain('easymod.tech');
        expect(text).not.toContain('api.easymod.tech');
        const cli = runCli(SHARED_PROD);
        expect(cli.status).toBe(1);
        expect(cli.stdout).toContain('SHARED_PRODUCTION_RESOURCE');
    });

    test('rejects missing/unknown isolation evidence and a missing evidence ref', () => {
        const result = evaluateIsolationManifest(load(MISSING_EVIDENCE), { mode: 'synthetic' });
        expect(result.safe).toBe(false);
        expect(codes(result)).toEqual(expect.arrayContaining([
            'ISOLATION_EVIDENCE_MISSING',
            'ISOLATION_EVIDENCE_NOT_VERIFIED',
            'ISOLATION_EVIDENCE_MISSING_REF',
        ]));
        const failedIds = result.problems.map((p) => p.id);
        expect(failedIds).toEqual(expect.arrayContaining([
            'isolation.apiHostOwnership',
            'isolation.webHostOwnership',
            'isolation.credentials',
            'isolation.testEventIsolation',
        ]));
        expect(runCli(MISSING_EVIDENCE).status).toBe(1);
    });

    test('rejects the wrong callback path and non-exact redirect allowlist', () => {
        const result = evaluateIsolationManifest(load(WRONG_CALLBACK), { mode: 'synthetic' });
        expect(result.safe).toBe(false);
        expect(codes(result)).toEqual(expect.arrayContaining([
            'CALLBACK_URI_MISMATCH',
            'REDIRECT_ALLOWLIST_NOT_EXACT',
        ]));
        expect(runCli(WRONG_CALLBACK).status).toBe(1);
    });

    test('live mode rejects synthetic evidence references and source markers', () => {
        const result = evaluateIsolationManifest(load(POSITIVE), { mode: 'live' });
        expect(result.safe).toBe(false);
        expect(codes(result)).toEqual(expect.arrayContaining([
            'EVIDENCE_SOURCE_MISMATCH',
            'ISOLATION_EVIDENCE_MISSING_REF',
        ]));
    });

    test('rejects forbidden secret/raw-ID fields and secret-looking values without echoing them', () => {
        const manifest = load(POSITIVE);
        manifest.appSecret = 'placeholder-should-not-echo';
        manifest.hosts.pageId = '1234567890';
        manifest.note = `EAAB${'A'.repeat(28)}`;
        const result = evaluateIsolationManifest(manifest, { mode: 'synthetic' });
        expect(result.safe).toBe(false);
        expect(codes(result)).toEqual(expect.arrayContaining([
            'FORBIDDEN_SECRET_OR_ID_FIELD',
            'SECRET_VALUE_FORBIDDEN',
        ]));
        const text = formatResult(result);
        expect(text).not.toContain('placeholder-should-not-echo');
        expect(text).not.toContain('1234567890');
        expect(text).not.toContain('EAAB');
    });

    test('enforces production gate boundary, permission surface, Graph version and exact origins', () => {
        const boundary = load(POSITIVE);
        boundary.productionBoundary.portfolioDiscoveryEnabled = true;
        expect(evaluateIsolationManifest(boundary).problems.map((p) => p.code))
            .toContain('PRODUCTION_BOUNDARY_VIOLATION');

        const permissions = load(POSITIVE);
        permissions.provider.permissions.baseline.push('business_management');
        permissions.provider.permissions.pagesReadEngagement = 'REQUESTED';
        expect(evaluateIsolationManifest(permissions).problems.map((p) => p.code))
            .toContain('PERMISSION_SURFACE_MISMATCH');

        const graph = load(POSITIVE);
        graph.provider.graphApiVersion = 'latest';
        expect(evaluateIsolationManifest(graph).problems.map((p) => p.code))
            .toContain('GRAPH_VERSION_NOT_FIXED');

        const origin = load(POSITIVE);
        origin.hosts.webOrigin = 'https://TestApp-Web.example.test/';
        origin.hosts.oauthRedirectAllowlist = ['*'];
        const originResult = evaluateIsolationManifest(origin);
        expect(originResult.safe).toBe(false);
        expect(codes(originResult)).toEqual(expect.arrayContaining(['WEB_ORIGIN_INVALID', 'REDIRECT_ALLOWLIST_NOT_EXACT']));

        const webhook = load(POSITIVE);
        webhook.hosts.internalWebhookRoute = '/webhooks/meta';
        expect(evaluateIsolationManifest(webhook).problems.map((p) => p.code))
            .toContain('WEBHOOK_ROUTE_MISMATCH');

        const cookie = load(POSITIVE);
        cookie.oauth.cookieDomain = '.easymod.test';
        expect(evaluateIsolationManifest(cookie).problems.map((p) => p.code))
            .toContain('COOKIE_DOMAIN_FORBIDDEN');
    });

    test('is pure/offline: makes no network call and never reads secrets', () => {
        const fetchSpy = jest.fn(() => { throw new Error('network must not be used'); });
        const originalFetch = global.fetch;
        global.fetch = fetchSpy;
        try {
            const result = evaluateIsolationManifest(load(POSITIVE), { mode: 'synthetic' });
            expect(result.safe).toBe(true);
            expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
            global.fetch = originalFetch;
        }
        expect(isProductionHost('api.easymod.tech')).toBe(true);
        expect(isProductionHost('testapp-api.example.test')).toBe(false);
        expect(isValidEvidenceRef('local-synthetic:x', 'synthetic')).toBe(true);
        expect(isValidEvidenceRef('local-synthetic:x', 'live')).toBe(false);
        expect(isValidEvidenceRef('docs/meta/evidence.md#row', 'live')).toBe(true);
    });

    describe('trailing DNS dots and ambiguous host representations (PR #437 finding r5022736067)', () => {
        test.each([
            ['app.easymod.tech.', true],
            ['api.easymod.tech.', true],
            ['API.EASYMOD.TECH.', true],
            ['app.easymod.tech...', true],
            ['easymod.tech.', true],
            ['evil-app.easymod.tech.', true],
            ['not-easymod.tech', false],
            ['app.easymod.tech.evil.test', false],
        ])('isProductionHost(%s) => %s (trailing dots normalized before comparison)', (host, expected) => {
            expect(isProductionHost(host)).toBe(expected);
        });

        test('rejects trailing-dot production origins on web, api, marketing, callback, webhook and allowlists', () => {
            const cases = [
                ['web origin', (m) => { m.hosts.webOrigin = 'https://app.easymod.tech.'; }, 'WEB_ORIGIN_INVALID'],
                ['api origin', (m) => { m.hosts.apiOrigin = 'https://api.easymod.tech.'; }, 'API_ORIGIN_INVALID'],
                ['marketing origin', (m) => { m.hosts.marketingOrigin = 'https://easymod.tech.'; }, 'MARKETING_ORIGIN_INVALID'],
                ['callback origin', (m) => {
                    m.hosts.oauthRedirectUri = 'https://testapp-web.example.test./channels/oauth-callback';
                }, 'CALLBACK_ORIGIN_INVALID'],
            ];
            for (const [label, mutate, expectedCode] of cases) {
                const manifest = load(POSITIVE);
                mutate(manifest);
                const result = evaluateIsolationManifest(manifest, { mode: 'synthetic' });
                expect(`${label}:${result.safe}`).toBe(`${label}:false`);
                expect(codes(result)).toContain(expectedCode);
                const text = formatResult(result);
                expect(text).not.toContain('easymod.tech');
                expect(text).not.toContain('testapp-web.example.test');
            }
        });

        test('a full production-looking manifest with trailing dots everywhere is still rejected', () => {
            const manifest = load(POSITIVE);
            manifest.hosts.webOrigin = 'https://app.easymod.tech.';
            manifest.hosts.apiOrigin = 'https://api.easymod.tech.';
            manifest.hosts.marketingOrigin = 'https://easymod.tech.';
            manifest.hosts.oauthRedirectUri = 'https://app.easymod.tech./channels/oauth-callback';
            manifest.hosts.publicWebhookUrl = 'https://api.easymod.tech./webhooks/meta';
            manifest.hosts.oauthRedirectAllowlist = ['https://app.easymod.tech./channels/oauth-callback'];
            manifest.hosts.corsAllowlist = ['https://app.easymod.tech.'];

            const result = evaluateIsolationManifest(manifest, { mode: 'synthetic' });

            expect(result.safe).toBe(false);
            expect(codes(result)).toEqual(expect.arrayContaining([
                'WEB_ORIGIN_INVALID',
                'API_ORIGIN_INVALID',
                'MARKETING_ORIGIN_INVALID',
                'CALLBACK_ORIGIN_INVALID',
                'WEBHOOK_ROUTE_MISMATCH',
                'REDIRECT_ALLOWLIST_NOT_EXACT',
                'CORS_ALLOWLIST_NOT_EXACT',
            ]));
            expect(formatResult(result)).not.toContain('easymod.tech');
        });

        test('rejects trailing-dot and mixed-case synthetic hostnames as ambiguous', () => {
            const trailing = load(POSITIVE);
            trailing.hosts.webOrigin = 'https://testapp-web.example.test.';
            const trailingResult = evaluateIsolationManifest(trailing, { mode: 'synthetic' });
            expect(trailingResult.safe).toBe(false);
            expect(codes(trailingResult)).toContain('WEB_ORIGIN_INVALID');

            const mixedCase = load(POSITIVE);
            mixedCase.hosts.apiOrigin = 'https://TestApp-API.example.test';
            const mixedResult = evaluateIsolationManifest(mixedCase, { mode: 'synthetic' });
            expect(mixedResult.safe).toBe(false);
            expect(codes(mixedResult)).toContain('API_ORIGIN_INVALID');
        });
    });

    describe('mode, identity and contradiction checks', () => {
        test('rejects an invalid mode instead of silently treating it as synthetic', () => {
            const result = evaluateIsolationManifest(load(POSITIVE), { mode: 'production' });
            expect(result.safe).toBe(false);
            expect(result.localReadiness.status).toBe('FAIL');
            expect(codes(result)).toContain('INVALID_MODE');

            const cli = runCli(POSITIVE, 'production');
            expect(cli.status).toBe(2);
            expect(cli.stdout).not.toContain('local readiness: PASS');
        });

        test('rejects conflicting or non-isolated app identity claims', () => {
            const conflicting = load(POSITIVE);
            conflicting.provider.appIdentityIsolated = true;
            conflicting.provider.appIdentityDistinctFromProduction = false;
            const conflictResult = evaluateIsolationManifest(conflicting, { mode: 'synthetic' });
            expect(conflictResult.safe).toBe(false);
            expect(codes(conflictResult)).toContain('APP_IDENTITY_NOT_ISOLATED');

            const wrongEnv = load(POSITIVE);
            wrongEnv.environment = 'production';
            const envResult = evaluateIsolationManifest(wrongEnv, { mode: 'synthetic' });
            expect(envResult.safe).toBe(false);
            expect(codes(envResult)).toContain('ENVIRONMENT_NOT_ISOLATED');

            const contradictory = load(POSITIVE);
            contradictory.provider.standardLoginConfigPresent = true;
            contradictory.productionBoundary.standardLoginConfigPresent = false;
            const contradictionResult = evaluateIsolationManifest(contradictory, { mode: 'synthetic' });
            expect(contradictionResult.safe).toBe(false);
            expect(codes(contradictionResult)).toContain('PRODUCTION_BOUNDARY_VIOLATION');
        });

        test('live mode rejects synthetic evidence even when every status says verified', () => {
            const manifest = load(POSITIVE);
            manifest.evidenceSource = 'live';
            const result = evaluateIsolationManifest(manifest, { mode: 'live' });
            expect(result.safe).toBe(false);
            expect(codes(result)).toContain('ISOLATION_EVIDENCE_MISSING_REF');
            expect(result.liveEnvironmentReadiness.status).toBe('NOT_VERIFIED');
        });
    });
});
