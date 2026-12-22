'use strict';

/**
 * Offline Meta TestApp isolation preflight.
 *
 * Validates a placeholder-only manifest describing an isolated TestApp
 * environment. It is deliberately pure/offline: it makes ZERO network calls,
 * reads NO environment secrets, and never echoes manifest values in its
 * output. Results are redacted (check ids/codes/statuses only).
 *
 * It separates:
 *   - local/offline readiness: every required isolation invariant/evidence row
 *     is complete and internally consistent;
 *   - live environment readiness: ALWAYS NOT_VERIFIED here. Live DNS/TLS,
 *     Meta TestApp assets, credential injection, database/Redis/queue
 *     ownership and T-01..T-11 still require external verification.
 *
 * Usage:
 *   node scripts/meta-testapp-isolation-preflight.js \
 *     --manifest docs/meta-portfolio-onboarding-20261221/fixtures/testapp-isolation.synthetic.json \
 *     --mode synthetic
 *
 * Exit code 0 only when local readiness passes; any unsafe/incomplete config
 * exits 1. `--mode live` additionally requires live (non-synthetic) evidence
 * references.
 */

const fs = require('fs');

const REQUIRED_ISOLATION_ITEMS = [
    'dnsTlsOwnership',
    'webHostOwnership',
    'apiHostOwnership',
    'routing',
    'callbackRouteOwnership',
    'webhookRouteOwnership',
    'oauthStateStore',
    'cookieDomain',
    'sessionSigning',
    'appIdentity',
    'graphVersion',
    'loginConfiguration',
    'credentials',
    'postgresql',
    'redis',
    'queues',
    'workers',
    'storage',
    'outboundDestinations',
    'testEventIsolation',
];

const PRODUCTION_HOST_SUFFIX = 'easymod.tech';
const EXPECTED_BASELINE_PERMISSIONS = ['pages_show_list', 'pages_messaging', 'pages_manage_metadata'];
const EXPECTED_OUTBOUND_HOSTS = ['graph.facebook.com'];
const GRAPH_VERSION_PATTERN = /^v\d+\.\d+$/;
const DISPOSABLE_NAME_PATTERN = /(^|[^a-z0-9])(test|e2e)([^a-z0-9]|$)/i;
const SYNTHETIC_REF_PREFIX = 'local-synthetic:';

// Key names that must never appear in a manifest (secrets or raw provider IDs).
const FORBIDDEN_KEY_PATTERN = /(access[_-]?token|user[_-]?token|page[_-]?token|id[_-]?token|appsecret|app[_-]?secret|client[_-]?secret|secret|password|passwd|credential|api[_-]?key|private[_-]?key|login[_-]?config[_-]?id|business[_-]?id|page[_-]?id|psid|bearer|authorization)/i;
const SECRET_VALUE_PATTERN = /(?:^|\s)(?:EAA[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|sk_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,})/;

function collectForbiddenFields(value, path = '$', findings = []) {
    if (Array.isArray(value)) {
        value.forEach((item, idx) => collectForbiddenFields(item, `${path}[${idx}]`, findings));
        return findings;
    }
    if (!value || typeof value !== 'object') {
        if (typeof value === 'string' && SECRET_VALUE_PATTERN.test(value)) {
            findings.push({ path, code: 'SECRET_VALUE_FORBIDDEN' });
        }
        return findings;
    }
    for (const [key, child] of Object.entries(value)) {
        const childPath = `${path}.${key}`;
        // The checklist item name "credentials" is evidence metadata, not a
        // credential value; secrets/IDs inside it are still scanned below.
        const isEvidenceCategory = path === '$.isolationEvidence' && key === 'credentials';
        if (FORBIDDEN_KEY_PATTERN.test(key) && !isEvidenceCategory) {
            findings.push({ path: childPath, code: 'FORBIDDEN_SECRET_OR_ID_FIELD' });
        }
        collectForbiddenFields(child, childPath, findings);
    }
    return findings;
}

function stripTrailingDots(hostname) {
    return String(hostname || '').toLowerCase().replace(/\.+$/, '');
}

/**
 * Reject ambiguous DNS host representations (trailing DNS dot, empty/oversize
 * labels, invalid label characters, IPv6 brackets/literals with odd forms).
 * Node's URL parser preserves a trailing dot in `hostname` and `origin`, so
 * `https://api.easymod.tech.` would otherwise bypass the production-domain
 * exclusion (PR #437 review finding r5022736067).
 */
function isAmbiguousHostname(hostname) {
    const raw = String(hostname || '');
    if (!raw || raw !== raw.trim()) return true;
    if (raw.startsWith('.') || raw.endsWith('.') || raw.includes('..')) return true;
    if (raw.length > 253) return true;
    if (!/^[A-Za-z0-9.-]+$/.test(raw)) return true;
    return raw.split('.').some((label) => (
        label.length === 0
        || label.length > 63
        || !/^[A-Za-z0-9-]+$/.test(label)
        || label.startsWith('-')
        || label.endsWith('-')
    ));
}

function isProductionHost(hostname) {
    const host = stripTrailingDots(hostname);
    return host === PRODUCTION_HOST_SUFFIX || host.endsWith(`.${PRODUCTION_HOST_SUFFIX}`);
}

function parseHttpsUrl(raw) {
    if (typeof raw !== 'string' || !raw || raw !== raw.trim()) return null;
    let url;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:') return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (isAmbiguousHostname(url.hostname)) return null;
    if (isProductionHost(url.hostname)) return null;
    // Exact canonical representation: no trailing slash, default port, or
    // uppercase host; a path is only accepted when appended to the origin.
    if (raw !== url.origin && !raw.startsWith(`${url.origin}/`)) return null;
    return url;
}

function parseHttpsOrigin(raw) {
    const url = parseHttpsUrl(raw);
    if (!url) return null;
    if (url.pathname !== '/') return null;
    if (raw !== url.origin) return null;
    return url;
}

function isValidEvidenceRef(ref, mode) {
    if (typeof ref !== 'string' || !ref.trim()) return false;
    const value = ref.trim();
    if (mode === 'synthetic') return value.startsWith(SYNTHETIC_REF_PREFIX);
    // Live evidence must be a real reference, never a synthetic placeholder.
    return !value.startsWith(SYNTHETIC_REF_PREFIX.replace(':', '')) && !value.startsWith(SYNTHETIC_REF_PREFIX);
}

function evaluateIsolationManifest(manifest, { mode = 'synthetic' } = {}) {
    const requestedMode = mode === undefined ? 'synthetic' : mode;
    const validMode = requestedMode === 'synthetic' || requestedMode === 'live';
    const selectedMode = validMode ? requestedMode : 'invalid';
    const checks = [];
    const problems = [];
    const fail = (id, code, field) => {
        checks.push({ id, status: 'fail', code, field });
        problems.push({ id, code, field });
    };
    const pass = (id) => checks.push({ id, status: 'pass' });

    if (!validMode) {
        fail('manifest.mode', 'INVALID_MODE', '$.mode');
    } else {
        pass('manifest.mode');
    }

    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        fail('manifest.shape', 'MANIFEST_NOT_OBJECT', '$');
        return buildResult(selectedMode, checks, problems, []);
    }

    const forbidden = collectForbiddenFields(manifest);
    if (forbidden.length > 0) {
        for (const finding of forbidden) {
            fail('manifest.secrets', finding.code, finding.path);
        }
    } else {
        pass('manifest.secrets');
    }

    if (manifest.environment === 'isolated-testapp') {
        pass('manifest.environment');
    } else {
        fail('manifest.environment', 'ENVIRONMENT_NOT_ISOLATED', '$.environment');
    }

    if (validMode) {
        const expectedSource = selectedMode === 'synthetic' ? 'local-synthetic' : 'live';
        if (manifest.evidenceSource !== expectedSource) {
            fail('manifest.evidenceSource', 'EVIDENCE_SOURCE_MISMATCH', '$.evidenceSource');
        } else {
            pass('manifest.evidenceSource');
        }
    }

    const hosts = manifest.hosts && typeof manifest.hosts === 'object' ? manifest.hosts : {};
    const webOrigin = parseHttpsOrigin(hosts.webOrigin);
    const apiOrigin = parseHttpsOrigin(hosts.apiOrigin);
    const marketingOrigin = hosts.marketingOrigin ? parseHttpsOrigin(hosts.marketingOrigin) : null;

    if (!webOrigin) fail('hosts.webOrigin', 'WEB_ORIGIN_INVALID', '$.hosts.webOrigin');
    if (!apiOrigin) fail('hosts.apiOrigin', 'API_ORIGIN_INVALID', '$.hosts.apiOrigin');
    if (webOrigin && apiOrigin) {
        if (webOrigin.origin === apiOrigin.origin) {
            fail('hosts.separation', 'WEB_API_ORIGIN_NOT_SEPARATE', '$.hosts.apiOrigin');
        } else {
            pass('hosts.separation');
        }
    }
    if (hosts.marketingOrigin) {
        if (!marketingOrigin || (webOrigin && marketingOrigin.origin === webOrigin.origin)
            || (apiOrigin && marketingOrigin.origin === apiOrigin.origin)) {
            fail('hosts.marketingOrigin', 'MARKETING_ORIGIN_INVALID', '$.hosts.marketingOrigin');
        } else {
            pass('hosts.marketingOrigin');
        }
    }
    if (webOrigin && apiOrigin) pass('hosts.origins');

    // Exact callback + webhook ownership/routing.
    const expectedCallback = webOrigin ? `${webOrigin.origin}/channels/oauth-callback` : null;
    const expectedWebhook = apiOrigin ? `${apiOrigin.origin}/webhooks/meta` : null;
    const redirectRaw = typeof hosts.oauthRedirectUri === 'string' ? hosts.oauthRedirectUri : '';
    const redirectParsed = parseHttpsUrl(redirectRaw);
    if (webOrigin && redirectRaw === expectedCallback && hosts.callbackRoutePath === '/channels/oauth-callback') {
        pass('hosts.callback');
    } else if (redirectParsed && webOrigin && redirectParsed.origin === webOrigin.origin) {
        fail('hosts.callback', 'CALLBACK_URI_MISMATCH', '$.hosts.oauthRedirectUri');
    } else if (redirectRaw && !redirectParsed) {
        // Covers production hosts (including trailing-dot variants), ambiguous
        // hostnames, non-HTTPS schemes, credentials, queries and fragments.
        fail('hosts.callback', 'CALLBACK_ORIGIN_INVALID', '$.hosts.oauthRedirectUri');
    } else {
        fail('hosts.callback', 'CALLBACK_URI_MISMATCH', '$.hosts.oauthRedirectUri');
    }

    if (hosts.publicWebhookUrl === expectedWebhook && hosts.internalWebhookRoute === '/api/webhooks/meta') {
        pass('hosts.webhook');
    } else {
        fail('hosts.webhook', 'WEBHOOK_ROUTE_MISMATCH', '$.hosts.publicWebhookUrl');
    }

    const redirectAllowlist = Array.isArray(hosts.oauthRedirectAllowlist) ? hosts.oauthRedirectAllowlist : null;
    if (!redirectAllowlist || redirectAllowlist.length !== 1 || redirectAllowlist[0] !== expectedCallback
        || redirectAllowlist.some((u) => typeof u !== 'string' || u.includes('*'))) {
        fail('hosts.oauthRedirectAllowlist', 'REDIRECT_ALLOWLIST_NOT_EXACT', '$.hosts.oauthRedirectAllowlist');
    } else {
        pass('hosts.oauthRedirectAllowlist');
    }

    const cors = Array.isArray(hosts.corsAllowlist) ? hosts.corsAllowlist : null;
    if (!cors || cors.length !== 1 || cors[0] !== (webOrigin && webOrigin.origin)
        || cors.some((o) => typeof o !== 'string' || o.includes('*') || !parseHttpsOrigin(o))) {
        fail('hosts.corsAllowlist', 'CORS_ALLOWLIST_NOT_EXACT', '$.hosts.corsAllowlist');
    } else {
        pass('hosts.corsAllowlist');
    }

    // OAuth/session isolation.
    const oauth = manifest.oauth && typeof manifest.oauth === 'object' ? manifest.oauth : {};
    if (oauth.stateStoreDedicated === true && oauth.stateSingleUse === true && oauth.stateStore === 'redis') {
        pass('oauth.stateStore');
    } else {
        fail('oauth.stateStore', 'OAUTH_STATE_ISOLATION_UNSAFE', '$.oauth.stateStore');
    }
    if (oauth.cookieDomain === null || oauth.cookieDomain === undefined || oauth.cookieDomain === '') {
        pass('oauth.cookieDomain');
    } else {
        fail('oauth.cookieDomain', 'COOKIE_DOMAIN_FORBIDDEN', '$.oauth.cookieDomain');
    }
    if (oauth.sessionStoreDedicated === true && oauth.sessionSigningKeyIsolated === true) {
        pass('oauth.session');
    } else {
        fail('oauth.session', 'SESSION_ISOLATION_UNSAFE', '$.oauth.sessionStoreDedicated');
    }

    // Provider identity, login configuration, permissions, fixed Graph version.
    const provider = manifest.provider && typeof manifest.provider === 'object' ? manifest.provider : {};
    if (provider.appIdentityIsolated === true && provider.appIdentityDistinctFromProduction === true) {
        pass('provider.appIdentity');
    } else {
        fail('provider.appIdentity', 'APP_IDENTITY_NOT_ISOLATED', '$.provider.appIdentityIsolated');
    }
    if (typeof provider.graphApiVersion === 'string' && GRAPH_VERSION_PATTERN.test(provider.graphApiVersion)) {
        pass('provider.graphApiVersion');
    } else {
        fail('provider.graphApiVersion', 'GRAPH_VERSION_NOT_FIXED', '$.provider.graphApiVersion');
    }
    if (provider.standardLoginConfigPresent === true && provider.portfolioLoginConfigPresent === true
        && provider.portfolioLoginConfigDistinct === true) {
        pass('provider.loginConfiguration');
    } else {
        fail('provider.loginConfiguration', 'LOGIN_CONFIGURATION_INCOMPLETE', '$.provider.loginConfiguration');
    }
    const perms = provider.permissions && typeof provider.permissions === 'object' ? provider.permissions : {};
    const baseline = Array.isArray(perms.baseline) ? [...perms.baseline].sort() : null;
    if (!baseline || JSON.stringify(baseline) !== JSON.stringify([...EXPECTED_BASELINE_PERMISSIONS].sort())
        || perms.businessManagement !== 'opt-in-portfolio-only'
        || perms.pagesReadEngagement !== 'HOLD') {
        fail('provider.permissions', 'PERMISSION_SURFACE_MISMATCH', '$.provider.permissions');
    } else {
        pass('provider.permissions');
    }

    // Production gate boundary: existing production gates stay OFF and empty.
    const boundary = manifest.productionBoundary && typeof manifest.productionBoundary === 'object'
        ? manifest.productionBoundary : {};
    if (boundary.portfolioDiscoveryEnabled === false && boundary.historyPreviewEnabled === false
        && boundary.portfolioLoginConfigEmpty === true && boundary.standardLoginConfigPresent === true
        && isValidEvidenceRef(boundary.evidenceRef, selectedMode)) {
        pass('production.boundary');
    } else {
        fail('production.boundary', 'PRODUCTION_BOUNDARY_VIOLATION', '$.productionBoundary');
    }

    // Infrastructure ownership.
    const infra = manifest.infrastructure && typeof manifest.infrastructure === 'object' ? manifest.infrastructure : {};
    const pg = infra.postgres && typeof infra.postgres === 'object' ? infra.postgres : {};
    if (pg.dedicated === true && pg.sharedWithProduction === false
        && typeof pg.disposableDatabaseName === 'string' && DISPOSABLE_NAME_PATTERN.test(pg.disposableDatabaseName)
        && isValidEvidenceRef(pg.evidenceRef, selectedMode)) {
        pass('infrastructure.postgres');
    } else {
        const code = pg.sharedWithProduction === true ? 'SHARED_PRODUCTION_RESOURCE' : 'POSTGRES_ISOLATION_INCOMPLETE';
        fail('infrastructure.postgres', code, '$.infrastructure.postgres');
    }

    const redis = infra.redis && typeof infra.redis === 'object' ? infra.redis : {};
    if (redis.dedicated === true && redis.sharedWithProduction === false
        && redis.dbMappingVerified === true && redis.queueRedisDedicatedOrNamespaced === true
        && isValidEvidenceRef(redis.evidenceRef, selectedMode)) {
        pass('infrastructure.redis');
    } else {
        const code = redis.sharedWithProduction === true ? 'SHARED_PRODUCTION_RESOURCE' : 'REDIS_ISOLATION_INCOMPLETE';
        fail('infrastructure.redis', code, '$.infrastructure.redis');
    }

    const queues = infra.queues && typeof infra.queues === 'object' ? infra.queues : {};
    if (queues.dedicatedOrNamespaced === true && queues.workersIsolatedFromProduction === true
        && queues.scheduledJobsScoped === true && isValidEvidenceRef(queues.evidenceRef, selectedMode)) {
        pass('infrastructure.queues');
    } else {
        fail('infrastructure.queues', 'QUEUE_WORKER_ISOLATION_INCOMPLETE', '$.infrastructure.queues');
    }

    const storage = infra.storage && typeof infra.storage === 'object' ? infra.storage : {};
    if (storage.dedicated === true && storage.sharedWithProduction === false
        && isValidEvidenceRef(storage.evidenceRef, selectedMode)) {
        pass('infrastructure.storage');
    } else {
        const code = storage.sharedWithProduction === true ? 'SHARED_PRODUCTION_RESOURCE' : 'STORAGE_ISOLATION_INCOMPLETE';
        fail('infrastructure.storage', code, '$.infrastructure.storage');
    }

    const outbound = infra.outbound && typeof infra.outbound === 'object' ? infra.outbound : {};
    const outboundHosts = Array.isArray(outbound.allowedHosts) ? [...outbound.allowedHosts].sort() : null;
    if (outboundHosts && JSON.stringify(outboundHosts) === JSON.stringify([...EXPECTED_OUTBOUND_HOSTS].sort())
        && outbound.productionHostsBlocked === true && isValidEvidenceRef(outbound.evidenceRef, selectedMode)) {
        pass('infrastructure.outbound');
    } else {
        fail('infrastructure.outbound', 'OUTBOUND_DESTINATIONS_UNSAFE', '$.infrastructure.outbound');
    }

    // Isolation evidence checklist: every required item verified with a valid ref.
    const evidence = manifest.isolationEvidence && typeof manifest.isolationEvidence === 'object'
        ? manifest.isolationEvidence : {};
    const checklist = REQUIRED_ISOLATION_ITEMS.map((item) => {
        const entry = evidence[item];
        const status = entry && typeof entry === 'object' ? entry.status : 'missing';
        const refValid = entry && typeof entry === 'object' && isValidEvidenceRef(entry.evidenceRef, selectedMode);
        const verified = Boolean(entry) && status === 'verified' && refValid;
        const normalizedStatus = ['verified', 'absent', 'conflicting', 'unknown', 'missing'].includes(status)
            ? status : 'unknown';
        if (!verified) {
            let code;
            if (!entry) code = 'ISOLATION_EVIDENCE_MISSING';
            else if (status === 'conflicting') code = 'ISOLATION_EVIDENCE_CONFLICTING';
            else if (status !== 'verified') code = 'ISOLATION_EVIDENCE_NOT_VERIFIED';
            else code = 'ISOLATION_EVIDENCE_MISSING_REF';
            fail(`isolation.${item}`, code, `$.isolationEvidence.${item}`);
        } else {
            pass(`isolation.${item}`);
        }
        return { item, status: normalizedStatus, verified };
    });

    return buildResult(selectedMode, checks, problems, checklist);
}

function buildResult(mode, checks, problems, checklist) {
    return {
        redacted: true,
        mode,
        safe: problems.length === 0,
        localReadiness: {
            status: problems.length === 0 ? 'PASS' : 'FAIL',
            failedChecks: problems.length,
            checks,
        },
        liveEnvironmentReadiness: {
            status: 'NOT_VERIFIED',
            reason: 'Offline preflight validates manifest completeness only; live DNS/TLS, Meta TestApp assets, credential injection, PostgreSQL/Redis/queue ownership and T-01..T-11 must be verified in the isolated environment before any live run.',
        },
        checklist,
        problems,
    };
}

function loadManifest(filePath) {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function formatResult(result) {
    const lines = [
        `Meta TestApp isolation preflight (mode=${result.mode}, redacted=${result.redacted})`,
        `local readiness: ${result.localReadiness.status} (${result.localReadiness.failedChecks} failed checks)`,
        `live environment readiness: ${result.liveEnvironmentReadiness.status}`,
        'isolation checklist:',
    ];
    for (const row of result.checklist) {
        lines.push(`  - ${row.item}: ${row.status}`);
    }
    if (result.problems.length > 0) {
        lines.push('failures (redacted):');
        for (const p of result.problems) {
            lines.push(`  - ${p.id}: ${p.code}${p.field ? ` [${p.field}]` : ''}`);
        }
    }
    return lines.join('\n');
}

function runCli(argv = process.argv.slice(2)) {
    let manifestPath = null;
    let mode = 'synthetic';
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === '--manifest') manifestPath = argv[i + 1];
        else if (argv[i] === '--mode') mode = argv[i + 1] || 'synthetic';
    }
    if (!manifestPath) {
        process.stderr.write('usage: meta-testapp-isolation-preflight.js --manifest <path> [--mode synthetic|live]\n');
        return 2;
    }
    if (mode !== 'synthetic' && mode !== 'live') {
        process.stderr.write('invalid --mode (expected synthetic or live)\n');
        return 2;
    }
    let manifest;
    try {
        manifest = loadManifest(manifestPath);
    } catch {
        process.stderr.write('manifest could not be read as JSON\n');
        return 2;
    }
    const result = evaluateIsolationManifest(manifest, { mode });
    process.stdout.write(`${formatResult(result)}\n`);
    return result.safe ? 0 : 1;
}

module.exports = {
    REQUIRED_ISOLATION_ITEMS,
    EXPECTED_BASELINE_PERMISSIONS,
    EXPECTED_OUTBOUND_HOSTS,
    stripTrailingDots,
    isAmbiguousHostname,
    isProductionHost,
    parseHttpsUrl,
    parseHttpsOrigin,
    isValidEvidenceRef,
    collectForbiddenFields,
    evaluateIsolationManifest,
    formatResult,
    loadManifest,
    runCli,
};

if (require.main === module) {
    process.exit(runCli());
}
