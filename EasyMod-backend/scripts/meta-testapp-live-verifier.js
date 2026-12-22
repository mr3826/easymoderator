'use strict';

/**
 * Bounded, read-only verifier for an isolated Meta TestApp environment.
 *
 * The offline preflight (meta-testapp-isolation-preflight.js) validates that a
 * manifest is complete and internally consistent; it cannot prove live
 * infrastructure. This verifier adds the separate, explicitly-confirmed live
 * step for the 20-item checklist:
 *
 *   - exact HTTPS origin checks perform read-only DNS/TLS/HTTP probes against
 *     ONLY the validated isolated hosts (no redirects, short timeouts, no
 *     request bodies for state-changing endpoints);
 *   - runtime bindings are derived from an explicit env object and reported
 *     redacted (DB numbers, presence booleans, host classes only — never
 *     hosts, URLs, passwords, tokens, app IDs or login config IDs);
 *   - items that cannot be proven by a local probe stay `manual-review`
 *     (evidence references must be reviewed in the private verification
 *     process) and `liveEnvironmentReadiness` is ALWAYS `NOT_VERIFIED` here.
 *
 * The CLI refuses to run without `--confirm-live` and refuses any manifest
 * that fails live preflight (production hosts, trailing DNS dots, synthetic
 * evidence, shared resources, etc.), so a default invocation is offline.
 */

const fs = require('fs');
const dns = require('dns').promises;
const tls = require('tls');
const https = require('https');
const { evaluateIsolationManifest, isProductionHost } = require('./meta-testapp-isolation-preflight');

const MAX_REDIS_DB = 15;
const DISPOSABLE_DB_PATTERN = /(^|[^a-z0-9])(test|e2e)([^a-z0-9]|$)/i;
const GRAPH_VERSION_PATTERN = /^v\d+\.\d+$/;
const LOGIN_CONFIG_ID_PATTERN = /^[0-9]{6,32}$/;
const REDACTED = 'REDACTED';

const REDIS_BINDING_ENV = Object.freeze({
    session: { env: 'REDIS_SESSION_DB', fallback: 0 },
    cache: { env: 'REDIS_CACHE_DB', fallback: 1 },
    rateLimit: { env: 'REDIS_RATELIMIT_DB', fallback: 2 },
    legacy: { env: 'REDIS_LEGACY_DB', fallback: 0 },
    queue: { env: 'REDIS_QUEUE_DB', fallback: 3 },
    sse: { env: 'REDIS_SSE_DB', fallback: 3 },
});

function parseDb(raw, fallback) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return { db: fallback, valid: true, source: 'default' };
    }
    const value = Number(String(raw).trim());
    if (!Number.isInteger(value) || value < 0 || value > MAX_REDIS_DB) {
        return { db: fallback, valid: false, source: 'invalid' };
    }
    return { db: value, valid: true, source: 'env' };
}

function classifyHost(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return 'unknown';
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return 'local';
    if (host.startsWith('10.') || host.startsWith('192.168.')) return 'private';
    const parts = host.split('.').map((part) => Number(part));
    if (parts.length === 4 && parts.every((part) => Number.isInteger(part))) {
        if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return 'private';
        return 'external';
    }
    return 'external';
}

function parseRedisUrl(raw) {
    if (typeof raw !== 'string' || raw.trim() === '') {
        return { configured: false, malformed: false, protocol: null, hostClass: 'unknown', urlPathDb: null };
    }
    try {
        const url = new URL(raw.trim());
        if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
            return { configured: true, malformed: true, protocol: null, hostClass: 'unknown', urlPathDb: null };
        }
        const pathDb = url.pathname && url.pathname.length > 1 ? Number(url.pathname.slice(1)) : 0;
        return {
            configured: true,
            malformed: false,
            protocol: url.protocol,
            hostClass: classifyHost(url.hostname),
            urlPathDb: Number.isInteger(pathDb) && pathDb >= 0 && pathDb <= MAX_REDIS_DB ? pathDb : null,
        };
    } catch (_) {
        return { configured: true, malformed: true, protocol: null, hostClass: 'unknown', urlPathDb: null };
    }
}

function parsePostgresUrl(raw) {
    if (typeof raw !== 'string' || raw.trim() === '') {
        return { configured: false, malformed: false, disposableName: false, hostClass: 'unknown', databaseName: null };
    }
    try {
        const url = new URL(raw.trim());
        const name = decodeURIComponent((url.pathname || '').replace(/^\//, ''));
        return {
            configured: true,
            malformed: !name,
            disposableName: DISPOSABLE_DB_PATTERN.test(name),
            hostClass: classifyHost(url.hostname),
            databaseName: name,
        };
    } catch (_) {
        return { configured: true, malformed: true, disposableName: false, hostClass: 'unknown', databaseName: null };
    }
}

function isFixedGraphVersion(value) {
    return typeof value === 'string' && GRAPH_VERSION_PATTERN.test(value);
}

/**
 * Pure, redacted runtime-binding derivation. No raw env value is returned.
 *
 * Effective Redis DBs mirror the code after the binding fix:
 *   session -> REDIS_SESSION_DB (default 0), cache -> REDIS_CACHE_DB (1),
 *   rateLimit -> REDIS_RATELIMIT_DB (2), legacy -> REDIS_LEGACY_DB (0),
 *   queue -> REDIS_QUEUE_DB (3), sse -> REDIS_SSE_DB (3).
 * With defaults, session/legacy share DB 0 and queue/sse share DB 3; an
 * isolated TestApp must set six distinct DBs (or use a dedicated instance).
 */
function deriveRuntimeBindings(env = {}) {
    const redisUrl = parseRedisUrl(env.REDIS_URL);
    const bindings = {};
    for (const [name, spec] of Object.entries(REDIS_BINDING_ENV)) {
        const parsed = parseDb(env[spec.env], spec.fallback);
        bindings[name] = {
            db: parsed.db,
            dbValid: parsed.valid,
            source: parsed.source === 'env' ? spec.env : 'default',
        };
    }
    const entries = Object.entries(bindings).map(([name, entry]) => ({ name, db: entry.db }));
    const overlaps = [];
    for (let i = 0; i < entries.length; i += 1) {
        for (let j = i + 1; j < entries.length; j += 1) {
            if (entries[i].db === entries[j].db) {
                overlaps.push({ pair: [entries[i].name, entries[j].name], db: entries[i].db });
            }
        }
    }
    const distinct = overlaps.length === 0;
    const standardConfig = typeof env.META_LOGIN_CONFIG_ID === 'string' ? env.META_LOGIN_CONFIG_ID.trim() : '';
    const portfolioConfig = typeof env.META_LOGIN_CONFIG_ID_PORTFOLIO === 'string'
        ? env.META_LOGIN_CONFIG_ID_PORTFOLIO.trim() : '';
    const postgres = parsePostgresUrl(env.DATABASE_URL);
    return {
        redis: {
            configured: redisUrl.configured,
            malformed: redisUrl.malformed,
            protocol: redisUrl.protocol,
            hostClass: redisUrl.hostClass,
            urlPathDb: redisUrl.urlPathDb,
            bindings,
            distinct,
            overlaps,
            queueSseOverlap: bindings.queue.db === bindings.sse.db,
            allDbValuesValid: Object.values(bindings).every((entry) => entry.dbValid === true),
        },
        postgres: {
            configured: postgres.configured,
            malformed: postgres.malformed,
            disposableDatabaseName: postgres.disposableName,
            hostClass: postgres.hostClass,
            databaseNameMatchesManifest: null,
        },
        flags: {
            portfolioDiscoveryEnabled: String(env.META_PORTFOLIO_DISCOVERY_ENABLED ?? 'false') === 'true',
            historyPreviewEnabled: String(env.META_HISTORY_PREVIEW_ENABLED ?? 'false') === 'true',
            standardLoginConfigPresent: standardConfig !== '',
            standardLoginConfigValid: LOGIN_CONFIG_ID_PATTERN.test(standardConfig),
            portfolioLoginConfigPresent: portfolioConfig !== '',
            portfolioLoginConfigValid: LOGIN_CONFIG_ID_PATTERN.test(portfolioConfig),
            portfolioLoginConfigDistinct: portfolioConfig !== '' && portfolioConfig !== standardConfig,
            cookieDomainPresent: Boolean(env.COOKIE_DOMAIN),
            sessionSecretPresent: typeof env.SESSION_SECRET === 'string' && env.SESSION_SECRET.length > 0,
            appIdPresent: typeof env.META_APP_ID === 'string' && env.META_APP_ID.length > 0,
            appSecretPresent: typeof env.META_APP_SECRET === 'string' && env.META_APP_SECRET.length > 0,
            channelEncryptionKeyPresent: typeof env.CHANNEL_ENCRYPTION_KEY === 'string'
                && env.CHANNEL_ENCRYPTION_KEY.length > 0,
            graphApiVersionFixed: isFixedGraphVersion(env.META_GRAPH_API_VERSION),
            graphApiVersion: isFixedGraphVersion(env.META_GRAPH_API_VERSION)
                ? env.META_GRAPH_API_VERSION : null,
        },
    };
}

function normalizeProbeResult(result, fallbackCode = 'PROBE_FAILED') {
    if (result && typeof result === 'object' && result.ok === true) {
        return { ok: true, code: typeof result.code === 'string' ? result.code : 'OK' };
    }
    return {
        ok: false,
        code: result && typeof result.code === 'string' && /^[A-Z0-9_]{2,64}$/.test(result.code)
            ? result.code : fallbackCode,
    };
}

async function runProbe(fn, args, fallbackCode) {
    try {
        return normalizeProbeResult(await fn(args), fallbackCode);
    } catch (_) {
        return { ok: false, code: fallbackCode };
    }
}

function defaultProbes() {
    return {
        hostTls: async ({ hostname }) => {
            await dns.lookup(hostname);
            return new Promise((resolve) => {
                let settled = false;
                const finish = (value) => {
                    if (settled) return;
                    settled = true;
                    resolve(value);
                };
                const socket = tls.connect({
                    host: hostname,
                    port: 443,
                    servername: hostname,
                    timeout: 5000,
                    rejectUnauthorized: true,
                }, () => {
                    try {
                        const cert = socket.getPeerCertificate();
                        const san = String(cert?.subjectaltname || '').toLowerCase();
                        const nameMatches = san.split(',').map((part) => part.trim())
                            .includes(`dns:${hostname.toLowerCase()}`);
                        socket.end();
                        finish({
                            ok: socket.authorized === true && nameMatches,
                            code: socket.authorized === true && nameMatches ? 'TLS_VALID' : 'TLS_NAME_OR_TRUST_MISMATCH',
                        });
                    } catch (_) {
                        socket.destroy();
                        finish({ ok: false, code: 'TLS_ERROR' });
                    }
                });
                socket.on('timeout', () => {
                    socket.destroy();
                    finish({ ok: false, code: 'TLS_TIMEOUT' });
                });
                socket.on('error', () => finish({ ok: false, code: 'TLS_ERROR' }));
            });
        },
        http: async ({ origin, method = 'GET', path, body = null, expectedStatuses }) => {
            let target;
            try {
                target = new URL(path, origin);
            } catch (_) {
                return { ok: false, code: 'URL_INVALID' };
            }
            if (target.origin !== origin || isProductionHost(target.hostname)) {
                return { ok: false, code: 'ORIGIN_MISMATCH' };
            }
            return new Promise((resolve) => {
                let settled = false;
                const finish = (value) => {
                    if (settled) return;
                    settled = true;
                    resolve(value);
                };
                const request = https.request(target, {
                    method,
                    timeout: 5000,
                    headers: {
                        'user-agent': 'easymod-testapp-verifier/1',
                        ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
                    },
                }, (res) => {
                    res.resume();
                    const status = Number(res.statusCode);
                    const ok = Array.isArray(expectedStatuses) && expectedStatuses.includes(status);
                    finish({ ok, code: ok ? 'HTTP_OK' : `HTTP_${Number.isInteger(status) ? status : 0}` });
                });
                request.on('timeout', () => {
                    request.destroy();
                    finish({ ok: false, code: 'HTTP_TIMEOUT' });
                });
                request.on('error', () => finish({ ok: false, code: 'HTTP_ERROR' }));
                if (body) request.write(body);
                request.end();
            });
        },
    };
}

function item(itemId, status, checks, note) {
    return { item: itemId, status, checks, ...(note ? { note } : {}) };
}

/**
 * Run the bounded live verification. `probes` is injectable for offline tests;
 * the network is only touched when the manifest passes live preflight.
 */
async function verifyLiveEnvironment({ manifest, env = {}, probes = null, now = () => new Date() } = {}) {
    const current = now();
    const checkedAt = (current instanceof Date ? current : new Date()).toISOString();
    const manifestResult = evaluateIsolationManifest(manifest, { mode: 'live' });
    if (!manifestResult.safe) {
        return {
            redacted: true,
            mode: 'live',
            checkedAt,
            manifestSafe: false,
            status: 'INVALID_MANIFEST',
            problems: manifestResult.problems,
            conflicts: manifestResult.problems.map((problem) => problem.code),
            checklist: [],
            liveEnvironmentReadiness: 'NOT_VERIFIED',
        };
    }

    const activeProbes = probes || defaultProbes();
    const hosts = manifest.hosts;
    const webOrigin = new URL(hosts.webOrigin);
    const apiOrigin = new URL(hosts.apiOrigin);
    const bindings = deriveRuntimeBindings(env);
    if (bindings.postgres.databaseNameMatchesManifest !== null) bindings.postgres.databaseNameMatchesManifest = null;
    const expectedDbName = typeof manifest.infrastructure?.postgres?.disposableDatabaseName === 'string'
        ? manifest.infrastructure.postgres.disposableDatabaseName : null;
    const actualDbName = parsePostgresUrl(env.DATABASE_URL).databaseName;
    bindings.postgres.databaseNameMatchesManifest = Boolean(
        expectedDbName && actualDbName && expectedDbName === actualDbName,
    );

    const [webTls, apiTls, webRoot, apiVersion, callback, webhookGet, webhookPost] = await Promise.all([
        runProbe(activeProbes.hostTls, { hostname: webOrigin.hostname }, 'TLS_PROBE_FAILED'),
        runProbe(activeProbes.hostTls, { hostname: apiOrigin.hostname }, 'TLS_PROBE_FAILED'),
        runProbe(activeProbes.http, { origin: webOrigin.origin, method: 'GET', path: '/', expectedStatuses: [200] }, 'HTTP_PROBE_FAILED'),
        runProbe(activeProbes.http, { origin: apiOrigin.origin, method: 'GET', path: '/api/version', expectedStatuses: [200] }, 'HTTP_PROBE_FAILED'),
        runProbe(activeProbes.http, { origin: webOrigin.origin, method: 'GET', path: '/channels/oauth-callback', expectedStatuses: [200] }, 'HTTP_PROBE_FAILED'),
        runProbe(activeProbes.http, {
            origin: apiOrigin.origin,
            method: 'GET',
            path: '/webhooks/meta?hub.mode=subscribe&hub.verify_token=not-a-valid-probe-token&hub.challenge=probe',
            expectedStatuses: [400, 401, 403],
        }, 'HTTP_PROBE_FAILED'),
        runProbe(activeProbes.http, {
            origin: apiOrigin.origin,
            method: 'POST',
            path: '/webhooks/meta',
            body: '{}',
            expectedStatuses: [400, 401, 403],
        }, 'HTTP_PROBE_FAILED'),
    ]);

    const networkChecks = {
        webTls,
        apiTls,
        webRoot,
        apiVersion,
        callback,
        webhookRejectsInvalidVerifyToken: webhookGet,
        webhookRejectsUnsignedPost: webhookPost,
    };

    const envGraphVersionMatches = bindings.flags.graphApiVersionFixed
        && bindings.flags.graphApiVersion === manifest.provider.graphApiVersion;
    const redisBindingOk = bindings.redis.configured && !bindings.redis.malformed
        && bindings.redis.allDbValuesValid && bindings.redis.distinct
        && manifest.infrastructure.redis.dbMappingVerified === true;
    const postgresOk = bindings.postgres.configured && !bindings.postgres.malformed
        && bindings.postgres.disposableDatabaseName && bindings.postgres.databaseNameMatchesManifest;
    const loginConfigOk = bindings.flags.standardLoginConfigValid
        && bindings.flags.portfolioLoginConfigValid
        && bindings.flags.portfolioLoginConfigDistinct;
    const secretsPresent = bindings.flags.appIdPresent && bindings.flags.appSecretPresent
        && bindings.flags.channelEncryptionKeyPresent && bindings.flags.sessionSecretPresent;

    const checklist = [
        item('dnsTlsOwnership', webTls.ok && apiTls.ok ? 'verified' : 'conflicting',
            [webTls.code, apiTls.code], 'DNS + TLS verified for both exact isolated hosts only'),
        item('webHostOwnership', webRoot.ok && webTls.ok ? 'verified' : 'conflicting',
            [webTls.code, webRoot.code], 'Isolated web origin serves HTTP 200 over valid TLS'),
        item('apiHostOwnership', apiVersion.ok && apiTls.ok ? 'verified' : 'conflicting',
            [apiTls.code, apiVersion.code], 'Isolated API origin serves /api/version over valid TLS'),
        item('routing', callback.ok && webhookGet.ok && webhookPost.ok ? 'verified' : 'conflicting',
            [callback.code, webhookGet.code, webhookPost.code], 'Callback route reachable; webhook rejects invalid token and unsigned POST'),
        item('callbackRouteOwnership', callback.ok ? 'verified' : 'conflicting',
            [callback.code], 'Exact /channels/oauth-callback returned 200'),
        item('webhookRouteOwnership', webhookGet.ok && webhookPost.ok ? 'verified' : 'conflicting',
            [webhookGet.code, webhookPost.code], 'Exact /webhooks/meta rejects invalid token and unsigned POST'),
        item('oauthStateStore', bindings.redis.configured && !bindings.redis.malformed
            ? 'manual-review' : 'conflicting',
            [bindings.redis.configured ? 'REDIS_CONFIGURED' : 'REDIS_MISSING'],
            'State-store Redis ownership/single-use evidence reference must be reviewed privately'),
        item('cookieDomain', bindings.flags.cookieDomainPresent ? 'conflicting' : 'verified',
            [bindings.flags.cookieDomainPresent ? 'COOKIE_DOMAIN_SET' : 'COOKIE_DOMAIN_HOST_ONLY'],
            'COOKIE_DOMAIN must stay unset for host-only cookies'),
        item('sessionSigning', bindings.flags.sessionSecretPresent ? 'manual-review' : 'conflicting',
            [bindings.flags.sessionSecretPresent ? 'SESSION_SECRET_PRESENT' : 'SESSION_SECRET_MISSING'],
            'Signing-key isolation requires secret-manager evidence review'),
        item('appIdentity', bindings.flags.appIdPresent && bindings.flags.appSecretPresent
            ? 'manual-review' : 'conflicting',
            [bindings.flags.appIdPresent ? 'APP_ID_PRESENT' : 'APP_ID_MISSING',
                bindings.flags.appSecretPresent ? 'APP_SECRET_PRESENT' : 'APP_SECRET_MISSING'],
            'Distinct TestApp identity vs production requires dashboard evidence review'),
        item('graphVersion', envGraphVersionMatches ? 'verified' : 'conflicting',
            [envGraphVersionMatches ? 'GRAPH_VERSION_MATCH' : 'GRAPH_VERSION_MISMATCH'],
            'META_GRAPH_API_VERSION must be fixed and match the manifest'),
        item('loginConfiguration', loginConfigOk ? 'verified' : 'conflicting',
            [loginConfigOk ? 'LOGIN_CONFIGS_DISTINCT' : 'LOGIN_CONFIGS_INVALID'],
            'Standard and portfolio login configurations present, numeric and distinct'),
        item('credentials', secretsPresent ? 'manual-review' : 'conflicting',
            [bindings.flags.appSecretPresent ? 'APP_SECRET_PRESENT' : 'APP_SECRET_MISSING',
                bindings.flags.channelEncryptionKeyPresent ? 'ENCRYPTION_KEY_PRESENT' : 'ENCRYPTION_KEY_MISSING'],
            'Secret injection path/isolation requires secret-manager evidence review'),
        item('postgresql', postgresOk ? 'verified' : 'conflicting',
            [postgresOk ? 'POSTGRES_DISPOSABLE_MATCH' : 'POSTGRES_BINDING_MISMATCH'],
            'DATABASE_URL names the manifest disposable database; instance ownership requires evidence review'),
        item('redis', redisBindingOk ? 'verified' : 'conflicting',
            [bindings.redis.queueSseOverlap ? 'QUEUE_SSE_DB_OVERLAP' : 'QUEUE_SSE_DB_SEPARATE',
                bindings.redis.distinct ? 'REDIS_DB_DISTINCT' : 'REDIS_DB_OVERLAP'],
            'All six Redis DB bindings distinct; Redis instance ownership requires evidence review'),
        item('queues', bindings.redis.allDbValuesValid && !bindings.redis.queueSseOverlap
            && manifest.infrastructure.queues.dedicatedOrNamespaced === true ? 'verified' : 'conflicting',
            [bindings.redis.queueSseOverlap ? 'QUEUE_SSE_DB_OVERLAP' : 'QUEUE_DB_SEPARATE'],
            'Queue DB is separate from SSE and manifest declares dedicated/namespaced queue'),
        item('workers', 'manual-review', ['WORKER_EVIDENCE_REQUIRED'],
            'Isolated worker process/container evidence reference must be reviewed privately'),
        item('storage', 'manual-review', ['STORAGE_EVIDENCE_REQUIRED'],
            'Dedicated uploads volume/path evidence reference must be reviewed privately'),
        item('outboundDestinations', 'manual-review', ['EGRESS_EVIDENCE_REQUIRED'],
            'Network/egress fence evidence reference must be reviewed privately'),
        item('testEventIsolation', 'manual-review', ['TEST_EVENT_EVIDENCE_REQUIRED'],
            'Synthetic webhook/provider event isolation counts must be captured and reviewed privately'),
    ];

    const conflicts = checklist.filter((row) => row.status === 'conflicting').map((row) => row.item);
    return {
        redacted: true,
        mode: 'live',
        checkedAt,
        manifestSafe: true,
        status: conflicts.length === 0 ? 'BOUNDED_CHECKS_PASS' : 'CONFLICTING',
        networkChecks,
        runtimeBindings: bindings,
        checklist,
        conflicts,
        manualReviewRequired: checklist.filter((row) => row.status === 'manual-review').map((row) => row.item),
        liveEnvironmentReadiness: 'NOT_VERIFIED',
    };
}

function formatResult(result) {
    const lines = [
        `Meta TestApp live verifier (mode=${result.mode}, redacted=${result.redacted})`,
        `status: ${result.status}`,
        `checked at: ${result.checkedAt}`,
        `live environment readiness: ${result.liveEnvironmentReadiness}`,
    ];
    if (Array.isArray(result.problems) && result.problems.length > 0) {
        lines.push('manifest failures (redacted):');
        for (const problem of result.problems) {
            lines.push(`  - ${problem.id}: ${problem.code}${problem.field ? ` [${problem.field}]` : ''}`);
        }
    }
    if (result.runtimeBindings) {
        const redis = result.runtimeBindings.redis;
        lines.push(`redis bindings distinct: ${redis.distinct}`);
        lines.push(`redis queue/sse overlap: ${redis.queueSseOverlap}`);
        lines.push(`redis DB mapping: ${Object.entries(redis.bindings)
            .map(([name, entry]) => `${name}=${entry.db}`).join(', ')}`);
    }
    if (Array.isArray(result.checklist) && result.checklist.length > 0) {
        lines.push('checklist:');
        for (const row of result.checklist) {
            lines.push(`  - ${row.item}: ${row.status} (${row.checks.join(',')})`);
        }
    }
    if (Array.isArray(result.manualReviewRequired) && result.manualReviewRequired.length > 0) {
        lines.push(`manual evidence review required: ${result.manualReviewRequired.join(', ')}`);
    }
    return lines.join('\n');
}

function runCli(argv = process.argv.slice(2)) {
    let manifestPath = null;
    let confirmLive = false;
    for (const arg of argv) {
        if (arg === '--confirm-live') confirmLive = true;
        else if (arg === '--manifest' || arg.startsWith('--manifest=')) {
            const inline = arg.indexOf('=');
            if (inline !== -1) manifestPath = arg.slice(inline + 1);
            else manifestPath = argv[argv.indexOf(arg) + 1];
        }
    }
    if (!manifestPath || manifestPath.startsWith('--')) {
        process.stderr.write('usage: meta-testapp-live-verifier.js --manifest <live-manifest.json> --confirm-live\n');
        return 2;
    }
    if (!confirmLive) {
        process.stderr.write('refusing live verification without --confirm-live (offline use meta-testapp-isolation-preflight.js)\n');
        return 2;
    }
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (_) {
        process.stderr.write('manifest could not be read as JSON\n');
        return 2;
    }
    return verifyLiveEnvironment({ manifest, env: process.env }).then((result) => {
        process.stdout.write(`${formatResult(result)}\n`);
        return result.manifestSafe && result.status === 'BOUNDED_CHECKS_PASS' ? 0 : 1;
    }).catch(() => {
        process.stderr.write('live verification failed (redacted)\n');
        return 1;
    });
}

module.exports = {
    REDACTED,
    REDIS_BINDING_ENV,
    parseDb,
    classifyHost,
    parseRedisUrl,
    parsePostgresUrl,
    deriveRuntimeBindings,
    defaultProbes,
    verifyLiveEnvironment,
    formatResult,
    runCli,
};

if (require.main === module) {
    Promise.resolve(runCli()).then((code) => {
        process.exitCode = code;
    });
}
