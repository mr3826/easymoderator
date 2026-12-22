'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
    deriveRuntimeBindings,
    verifyLiveEnvironment,
    formatResult,
    runCli,
} = require('../meta-testapp-live-verifier');

const SCRIPT = path.resolve(__dirname, '..', 'meta-testapp-live-verifier.js');
const FIXTURES = path.resolve(__dirname, '..', '..', '..', 'docs', 'meta-portfolio-onboarding-20261221', 'fixtures');
const SYNTHETIC_FIXTURE = path.join(FIXTURES, 'testapp-isolation.synthetic.json');

const loadSynthetic = () => JSON.parse(fs.readFileSync(SYNTHETIC_FIXTURE, 'utf8'));

function liveManifest() {
    const manifest = loadSynthetic();
    manifest.evidenceSource = 'live';
    for (const entry of Object.values(manifest.isolationEvidence)) {
        entry.evidenceRef = `private-evidence:test-fixture#${entry.evidenceRef.split(':').pop()}`;
    }
    manifest.productionBoundary.evidenceRef = 'private-evidence:test-fixture#production-boundary';
    manifest.infrastructure.postgres.evidenceRef = 'private-evidence:test-fixture#postgres';
    manifest.infrastructure.redis.evidenceRef = 'private-evidence:test-fixture#redis';
    manifest.infrastructure.queues.evidenceRef = 'private-evidence:test-fixture#queues';
    manifest.infrastructure.storage.evidenceRef = 'private-evidence:test-fixture#storage';
    manifest.infrastructure.outbound.evidenceRef = 'private-evidence:test-fixture#outbound';
    return manifest;
}

function isolatedEnv(overrides = {}) {
    return {
        REDIS_URL: 'rediss://:super-secret-redis-password@redis.internal.example:6380/0',
        REDIS_SESSION_DB: '10',
        REDIS_CACHE_DB: '11',
        REDIS_RATELIMIT_DB: '12',
        REDIS_LEGACY_DB: '14',
        REDIS_QUEUE_DB: '13',
        REDIS_SSE_DB: '15',
        DATABASE_URL: 'postgres://tester:super-secret-db-password@db.internal.example:5432/easymod_testapp_test',
        META_APP_ID: '123456789012345',
        META_APP_SECRET: 'super-secret-app-secret',
        META_LOGIN_CONFIG_ID: '111111111111111',
        META_LOGIN_CONFIG_ID_PORTFOLIO: '222222222222222',
        META_GRAPH_API_VERSION: 'v22.0',
        META_PORTFOLIO_DISCOVERY_ENABLED: 'true',
        META_HISTORY_PREVIEW_ENABLED: 'true',
        CHANNEL_ENCRYPTION_KEY: 'a'.repeat(64),
        SESSION_SECRET: 'testapp-session-secret-value',
        ...overrides,
    };
}

function passingProbes() {
    const calls = [];
    const ok = (name) => async (args) => {
        calls.push({ name, origin: args.origin || null, hostname: args.hostname || null });
        return { ok: true, code: `${name.toUpperCase()}_OK` };
    };
    return {
        calls,
        hostTls: ok('hostTls'),
        http: ok('http'),
    };
}

describe('deriveRuntimeBindings (redacted, pure)', () => {
    test('defaults expose the DB0 session/legacy and DB3 queue/SSE overlaps', () => {
        const bindings = deriveRuntimeBindings({ REDIS_URL: 'redis://redis:6379' });
        expect(bindings.redis.distinct).toBe(false);
        expect(bindings.redis.queueSseOverlap).toBe(true);
        expect(bindings.redis.overlaps).toEqual(expect.arrayContaining([
            { pair: ['session', 'legacy'], db: 0 },
            { pair: ['queue', 'sse'], db: 3 },
        ]));
        expect(bindings.redis.bindings.queue).toEqual({ db: 3, dbValid: true, source: 'default' });
        expect(bindings.redis.bindings.sse).toEqual({ db: 3, dbValid: true, source: 'default' });
    });

    test('six distinct configured DBs resolve the overlap and never echo secrets or hosts', () => {
        const env = isolatedEnv();
        const bindings = deriveRuntimeBindings(env);
        expect(bindings.redis.distinct).toBe(true);
        expect(bindings.redis.queueSseOverlap).toBe(false);
        expect(bindings.redis.overlaps).toEqual([]);
        expect(bindings.flags.standardLoginConfigValid).toBe(true);
        expect(bindings.flags.portfolioLoginConfigValid).toBe(true);
        expect(bindings.flags.portfolioLoginConfigDistinct).toBe(true);
        expect(bindings.postgres.disposableDatabaseName).toBe(true);
        expect(bindings.postgres.databaseNameMatchesManifest).toBeNull();

        const serialized = JSON.stringify(bindings);
        expect(serialized).not.toContain('super-secret');
        expect(serialized).not.toContain('redis.internal.example');
        expect(serialized).not.toContain('111111111111111');
        expect(serialized).not.toContain('222222222222222');
        expect(serialized).not.toContain('easymod_testapp_test');
    });

    test('invalid DB values, malformed Redis URLs and cookie domains fail closed', () => {
        const bindings = deriveRuntimeBindings({
            REDIS_URL: 'http://not-redis',
            REDIS_QUEUE_DB: '99',
            REDIS_SSE_DB: 'not-a-number',
            COOKIE_DOMAIN: '.example.test',
            META_LOGIN_CONFIG_ID: '111111',
            META_LOGIN_CONFIG_ID_PORTFOLIO: '111111',
        });
        expect(bindings.redis.malformed).toBe(true);
        expect(bindings.redis.allDbValuesValid).toBe(false);
        expect(bindings.flags.cookieDomainPresent).toBe(true);
        expect(bindings.flags.portfolioLoginConfigDistinct).toBe(false);
    });
});

describe('verifyLiveEnvironment', () => {
    test('refuses an invalid/synthetic manifest before running any probe', async () => {
        const probes = passingProbes();
        const result = await verifyLiveEnvironment({
            manifest: loadSynthetic(),
            env: isolatedEnv(),
            probes,
        });
        expect(result.manifestSafe).toBe(false);
        expect(result.status).toBe('INVALID_MANIFEST');
        expect(result.liveEnvironmentReadiness).toBe('NOT_VERIFIED');
        expect(probes.calls).toEqual([]);
        expect(result.problems.map((problem) => problem.code)).toContain('EVIDENCE_SOURCE_MISMATCH');
    });

    test('passing probes + isolated env produce bounded checks only, never a live GO claim', async () => {
        const probes = passingProbes();
        const result = await verifyLiveEnvironment({
            manifest: liveManifest(),
            env: isolatedEnv(),
            probes,
            now: () => new Date('2026-12-23T00:00:00.000Z'),
        });

        expect(result.manifestSafe).toBe(true);
        expect(result.status).toBe('BOUNDED_CHECKS_PASS');
        expect(result.liveEnvironmentReadiness).toBe('NOT_VERIFIED');
        expect(result.conflicts).toEqual([]);
        expect(result.checklist).toHaveLength(20);
        expect(result.manualReviewRequired).toEqual(expect.arrayContaining([
            'oauthStateStore', 'sessionSigning', 'appIdentity', 'credentials',
            'workers', 'storage', 'outboundDestinations', 'testEventIsolation',
        ]));
        expect(probes.calls).toHaveLength(7);
        expect(probes.calls.filter((call) => call.name === 'hostTls').map((call) => call.hostname))
            .toEqual(expect.arrayContaining(['testapp-web.example.test', 'testapp-api.example.test']));
        expect(probes.calls.filter((call) => call.name === 'http').every((call) => call.origin)).toBe(true);

        const text = formatResult(result);
        expect(text).toContain('live environment readiness: NOT_VERIFIED');
        expect(text).not.toContain('testapp-web.example.test');
        expect(text).not.toContain('testapp-api.example.test');
        expect(text).not.toContain('super-secret');
        expect(text).not.toContain('111111111111111');
        expect(text).not.toContain('222222222222222');
    });

    test('queue/SSE DB3 overlap from env conflicts with the manifest binding claim', async () => {
        const result = await verifyLiveEnvironment({
            manifest: liveManifest(),
            env: isolatedEnv({ REDIS_QUEUE_DB: '3', REDIS_SSE_DB: '3' }),
            probes: passingProbes(),
        });
        expect(result.status).toBe('CONFLICTING');
        expect(result.conflicts).toEqual(expect.arrayContaining(['redis', 'queues']));
        expect(result.runtimeBindings.redis.queueSseOverlap).toBe(true);
        const redisRow = result.checklist.find((row) => row.item === 'redis');
        expect(redisRow.checks).toContain('QUEUE_SSE_DB_OVERLAP');
    });

    test('probe/timeout failures are reported as sanitized codes, never raw error text', async () => {
        const probes = {
            hostTls: jest.fn().mockRejectedValue(new Error('secret-host-and-token')),
            http: jest.fn().mockResolvedValue({ ok: false, code: 'HTTP_TIMEOUT', raw: 'https://leak.example' }),
        };
        const result = await verifyLiveEnvironment({
            manifest: liveManifest(),
            env: isolatedEnv(),
            probes,
        });
        expect(result.status).toBe('CONFLICTING');
        expect(result.conflicts).toEqual(expect.arrayContaining([
            'dnsTlsOwnership', 'webHostOwnership', 'apiHostOwnership', 'routing',
        ]));
        const text = formatResult(result);
        expect(text).not.toContain('secret-host-and-token');
        expect(text).not.toContain('leak.example');
    });

    test('CLI refuses without --confirm-live and never touches the network for a synthetic manifest', async () => {
        const withoutConfirm = spawnSync(process.execPath, [SCRIPT, '--manifest', SYNTHETIC_FIXTURE], {
            encoding: 'utf8', timeout: 15000,
        });
        expect(withoutConfirm.status).toBe(2);
        expect(withoutConfirm.stderr).toContain('--confirm-live');

        const synthetic = spawnSync(process.execPath, [SCRIPT, '--manifest', SYNTHETIC_FIXTURE, '--confirm-live'], {
            encoding: 'utf8', timeout: 15000,
        });
        expect(synthetic.status).toBe(1);
        expect(synthetic.stdout).toContain('status: INVALID_MANIFEST');
        expect(synthetic.stdout).not.toContain('testapp-web.example.test');

        const missing = await runCli([]);
        expect(missing).toBe(2);
    });
});
