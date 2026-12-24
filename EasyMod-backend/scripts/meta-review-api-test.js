#!/usr/bin/env node
'use strict';

/**
 * Read-only Meta App Review API test script (GET only).
 *
 * Runs the three mapped qualifying calls for the five-permission target with
 * tokens supplied through environment variables:
 *   - GET /me/businesses?fields=id,name                  (user token)
 *   - GET /{business-id}/owned_pages?fields=id,name       (user token)
 *   - GET /{page-id}/posts?fields=id,message&limit=1      (Page token)
 *
 * Before any business/Page read, each token is checked with GET /debug_token
 * (app id, validity, expiry, required scope). Every request carries
 * appsecret_proof. Output is restricted to four fields per row: endpoint,
 * status, sanitized error code and timestamp — never tokens, secrets, names,
 * Page content, Graph messages or PII. `--dry-run` validates the configuration
 * and prints the plan without making any network call.
 *
 * Required environment:
 *   META_GRAPH_API_VERSION    explicit Graph version, e.g. v27.0 (no default)
 *   META_REVIEW_APP_ID        parent app id (numeric)
 *   META_APP_SECRET           app secret (used for appsecret_proof/debug_token)
 *   META_REVIEW_BUSINESS_ID   controlled test Business Portfolio id
 *   META_REVIEW_PAGE_ID       controlled test Page id
 *   META_REVIEW_USER_TOKEN    user access token (required unless --dry-run)
 *   META_REVIEW_PAGE_TOKEN    Page access token of the test Page (unless --dry-run)
 */

const crypto = require('crypto');

const GRAPH_ORIGIN = 'https://graph.facebook.com';
const REQUEST_TIMEOUT_MS = 10_000;
const VERSION_PATTERN = /^v\d{1,3}\.\d{1,3}$/;
const NUMERIC_ID_PATTERN = /^\d{1,32}$/;
const APP_ID_PATTERN = /^\d{6,32}$/;
const NETWORK_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,40}$/;

const USER_REQUIRED_SCOPE = 'business_management';
const PAGE_REQUIRED_SCOPE = 'pages_read_engagement';

function appsecretProof(secret, token) {
    return crypto.createHmac('sha256', secret).update(token).digest('hex');
}

function parseArgs(argv) {
    let dryRun = false;
    for (const arg of argv) {
        if (arg === '--dry-run') dryRun = true;
        else throw Object.assign(new Error('unsupported argument'), { code: 'CONFIG_UNSUPPORTED_ARGUMENT' });
    }
    return { dryRun };
}

function validateConfig(env, dryRun) {
    const errors = [];
    const version = typeof env.META_GRAPH_API_VERSION === 'string' ? env.META_GRAPH_API_VERSION.trim() : '';
    if (!VERSION_PATTERN.test(version)) errors.push('CONFIG_META_GRAPH_API_VERSION');
    const appId = typeof env.META_REVIEW_APP_ID === 'string' ? env.META_REVIEW_APP_ID.trim() : '';
    if (!APP_ID_PATTERN.test(appId)) errors.push('CONFIG_META_REVIEW_APP_ID');
    const appSecret = typeof env.META_APP_SECRET === 'string' ? env.META_APP_SECRET : '';
    if (appSecret.trim() === '') errors.push('CONFIG_META_APP_SECRET');
    const businessId = typeof env.META_REVIEW_BUSINESS_ID === 'string' ? env.META_REVIEW_BUSINESS_ID.trim() : '';
    if (!NUMERIC_ID_PATTERN.test(businessId)) errors.push('CONFIG_META_REVIEW_BUSINESS_ID');
    const pageId = typeof env.META_REVIEW_PAGE_ID === 'string' ? env.META_REVIEW_PAGE_ID.trim() : '';
    if (!NUMERIC_ID_PATTERN.test(pageId)) errors.push('CONFIG_META_REVIEW_PAGE_ID');
    const userToken = typeof env.META_REVIEW_USER_TOKEN === 'string' ? env.META_REVIEW_USER_TOKEN.trim() : '';
    const pageToken = typeof env.META_REVIEW_PAGE_TOKEN === 'string' ? env.META_REVIEW_PAGE_TOKEN.trim() : '';
    if (!dryRun) {
        if (userToken === '') errors.push('CONFIG_META_REVIEW_USER_TOKEN');
        if (pageToken === '') errors.push('CONFIG_META_REVIEW_PAGE_TOKEN');
    }
    return {
        errors,
        config: { version, appId, appSecret, businessId, pageId, userToken, pageToken },
    };
}

function makeWriter(log, now) {
    return (endpoint, status, errorCode) => {
        log(JSON.stringify({
            endpoint,
            status,
            errorCode: errorCode || null,
            timestamp: now().toISOString(),
        }));
    };
}

function sanitizedErrorCode(err) {
    const graphError = err?.response?.data?.error;
    if (graphError && typeof graphError === 'object') {
        const code = Number(graphError.code);
        const subcode = Number(graphError.error_subcode);
        if (Number.isInteger(code)) {
            return Number.isInteger(subcode) ? `META_${code}_${subcode}` : `META_${code}`;
        }
    }
    const status = Number(err?.response?.status);
    if (Number.isInteger(status) && status > 0) return `HTTP_${status}`;
    if (typeof err?.code === 'string' && NETWORK_CODE_PATTERN.test(err.code)) {
        return `NETWORK_${err.code}`;
    }
    return 'REQUEST_FAILED';
}

function statusFrom(err) {
    const status = Number(err?.response?.status);
    return Number.isInteger(status) && status > 0 ? status : null;
}

function tokenHasScope(data, scope, targetId) {
    if (Array.isArray(data?.scopes) && data.scopes.includes(scope)) return true;
    const granular = Array.isArray(data?.granular_scopes) ? data.granular_scopes : [];
    return granular.some((entry) => {
        if (entry?.scope !== scope) return false;
        if (!Array.isArray(entry.target_ids) || entry.target_ids.length === 0) return true;
        return targetId ? entry.target_ids.map(String).includes(String(targetId)) : true;
    });
}

/**
 * @param {{ argv?: string[], env?: object, log?: function, get?: function, now?: function }} options
 * @returns {Promise<number>} exit code: 0 all checks passed, 1 check failed, 2 config invalid
 */
async function run(options = {}) {
    const argv = options.argv || process.argv.slice(2);
    const env = options.env || process.env;
    const log = options.log || ((line) => process.stdout.write(`${line}\n`));
    const now = options.now || (() => new Date());
    const get = options.get || defaultGet;
    const write = makeWriter(log, now);

    let dryRun;
    try {
        ({ dryRun } = parseArgs(argv));
    } catch (err) {
        write('CONFIG', null, err.code || 'CONFIG_ARGUMENT');
        return 2;
    }

    const { errors, config } = validateConfig(env, dryRun);
    if (errors.length > 0) {
        for (const code of errors) write('CONFIG', null, code);
        return 2;
    }

    const { version, appId, appSecret, businessId, pageId, userToken, pageToken } = config;
    const base = `${GRAPH_ORIGIN}/${version}`;
    const appToken = `${appId}|${appSecret}`;
    const endpoints = {
        debugUser: `GET /${version}/debug_token`,
        debugPage: `GET /${version}/debug_token`,
        businesses: `GET /${version}/me/businesses?fields=id,name`,
        ownedPages: `GET /${version}/${businessId}/owned_pages?fields=id,name`,
        posts: `GET /${version}/${pageId}/posts?fields=id,message&limit=1`,
    };

    if (dryRun) {
        write(`${endpoints.debugUser} (user token)`, 'DRY_RUN', null);
        write(`${endpoints.debugPage} (page token)`, 'DRY_RUN', null);
        write(endpoints.businesses, 'DRY_RUN', null);
        write(endpoints.ownedPages, 'DRY_RUN', null);
        write(endpoints.posts, 'DRY_RUN', null);
        return 0;
    }

    let failed = false;

    async function debugToken(token, label, requiredScope, targetId) {
        const endpoint = label === 'user' ? endpoints.debugUser : endpoints.debugPage;
        try {
            const response = await get(`${base}/debug_token`, {
                params: {
                    input_token: token,
                    access_token: appToken,
                    appsecret_proof: appsecretProof(appSecret, appToken),
                },
                timeout: REQUEST_TIMEOUT_MS,
            });
            const status = Number.isInteger(Number(response?.status)) ? Number(response.status) : 200;
            if (response?.data?.error) {
                const code = sanitizedErrorCode({ response });
                write(endpoint, status, code);
                return { ok: false, code };
            }
            const data = response?.data?.data;
            if (!data || typeof data !== 'object') {
                write(endpoint, status, 'DEBUG_TOKEN_MALFORMED');
                return { ok: false, code: 'DEBUG_TOKEN_MALFORMED' };
            }
            if (String(data.app_id ?? '') !== appId) {
                write(endpoint, status, 'APP_ID_MISMATCH');
                return { ok: false, code: 'APP_ID_MISMATCH' };
            }
            if (data.is_valid !== true) {
                write(endpoint, status, 'TOKEN_INVALID');
                return { ok: false, code: 'TOKEN_INVALID' };
            }
            if (typeof data.expires_at === 'number' && data.expires_at > 0
                && data.expires_at * 1000 < now().getTime()) {
                write(endpoint, status, 'TOKEN_EXPIRED');
                return { ok: false, code: 'TOKEN_EXPIRED' };
            }
            if (!tokenHasScope(data, requiredScope, targetId)) {
                const code = requiredScope === USER_REQUIRED_SCOPE
                    ? 'SCOPE_MISSING_BUSINESS_MANAGEMENT'
                    : 'SCOPE_MISSING_PAGES_READ_ENGAGEMENT';
                write(endpoint, status, code);
                return { ok: false, code };
            }
            write(endpoint, status, null);
            return { ok: true, code: null };
        } catch (err) {
            const code = sanitizedErrorCode(err);
            write(endpoint, statusFrom(err), code);
            return { ok: false, code };
        }
    }

    async function graphRead(endpoint, path, params, token) {
        try {
            const response = await get(`${base}/${path}`, {
                params: {
                    ...params,
                    access_token: token,
                    appsecret_proof: appsecretProof(appSecret, token),
                },
                timeout: REQUEST_TIMEOUT_MS,
            });
            const status = Number.isInteger(Number(response?.status)) ? Number(response.status) : 200;
            const okStatus = status >= 200 && status < 300;
            if (!okStatus) {
                write(endpoint, status, `HTTP_${status}`);
                return false;
            }
            if (response?.data?.error) {
                write(endpoint, status, sanitizedErrorCode({ response }));
                return false;
            }
            write(endpoint, status, null);
            return true;
        } catch (err) {
            write(endpoint, statusFrom(err), sanitizedErrorCode(err));
            return false;
        }
    }

    // Tokens are checked with debug_token before any business/Page read.
    const userCheck = await debugToken(userToken, 'user', USER_REQUIRED_SCOPE, null);
    const pageCheck = await debugToken(pageToken, 'page', PAGE_REQUIRED_SCOPE, pageId);

    if (!userCheck.ok) {
        failed = true;
        write(endpoints.businesses, null, `NOT_EXECUTED_${userCheck.code}`);
        write(endpoints.ownedPages, null, `NOT_EXECUTED_${userCheck.code}`);
    } else {
        const businessesOk = await graphRead(endpoints.businesses, 'me/businesses', { fields: 'id,name' }, userToken);
        const ownedOk = await graphRead(
            endpoints.ownedPages,
            `${encodeURIComponent(businessId)}/owned_pages`,
            { fields: 'id,name' },
            userToken,
        );
        if (!businessesOk || !ownedOk) failed = true;
    }

    if (!pageCheck.ok) {
        failed = true;
        write(endpoints.posts, null, `NOT_EXECUTED_${pageCheck.code}`);
    } else {
        const postsOk = await graphRead(
            endpoints.posts,
            `${encodeURIComponent(pageId)}/posts`,
            { fields: 'id,message', limit: 1 },
            pageToken,
        );
        if (!postsOk) failed = true;
    }

    return failed ? 1 : 0;
}

async function defaultGet(url, { params, timeout }) {
    const { default: axios } = await import('axios');
    const response = await axios.get(url, { params, timeout });
    return { status: response.status, data: response.data };
}

if (require.main === module) {
    run()
        .then((code) => { process.exitCode = code; })
        .catch((err) => {
            process.stdout.write(`${JSON.stringify({
                endpoint: 'SCRIPT',
                status: null,
                errorCode: sanitizedErrorCode(err),
                timestamp: new Date().toISOString(),
            })}\n`);
            process.exitCode = 1;
        });
}

module.exports = {
    run,
    validateConfig,
    parseArgs,
    sanitizedErrorCode,
    tokenHasScope,
    appsecretProof,
    _private: { GRAPH_ORIGIN, VERSION_PATTERN },
};
