'use strict';

const crypto = require('crypto');
const {
    run,
    validateConfig,
    parseArgs,
    sanitizedErrorCode,
    tokenHasScope,
} = require('../meta-review-api-test');

const BASE_ENV = {
    META_GRAPH_API_VERSION: 'v27.0',
    META_REVIEW_APP_ID: '2040799330176198',
    META_APP_SECRET: 'test-app-secret-value',
    META_REVIEW_BUSINESS_ID: '111111111111111',
    META_REVIEW_PAGE_ID: '222222222222222',
    META_REVIEW_USER_TOKEN: 'user-token-secret-value',
    META_REVIEW_PAGE_TOKEN: 'page-token-secret-value',
};

function collect() {
    const lines = [];
    return {
        lines,
        log: (line) => lines.push(JSON.parse(line)),
    };
}

function debugResponse(overrides = {}) {
    return {
        status: 200,
        data: {
            data: {
                app_id: BASE_ENV.META_REVIEW_APP_ID,
                is_valid: true,
                scopes: ['business_management', 'pages_read_engagement', 'pages_show_list'],
                expires_at: Math.floor(Date.now() / 1000) + 3600,
                ...overrides,
            },
        },
    };
}

function okGet() {
    const calls = [];
    const get = async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/debug_token')) {
            const input = options.params.input_token;
            return debugResponse(input === BASE_ENV.META_REVIEW_PAGE_TOKEN
                ? { profile_id: BASE_ENV.META_REVIEW_PAGE_ID }
                : {});
        }
        return { status: 200, data: { data: [] } };
    };
    return { get, calls };
}

describe('meta-review-api-test script', () => {
    test('dry-run validates config, prints the plan and makes zero network calls', async () => {
        const { lines, log } = collect();
        const get = jest.fn(() => { throw new Error('must not be called'); });

        const code = await run({
            argv: ['--dry-run'],
            env: { ...BASE_ENV, META_REVIEW_USER_TOKEN: '', META_REVIEW_PAGE_TOKEN: '' },
            log,
            get,
        });

        expect(code).toBe(0);
        expect(get).not.toHaveBeenCalled();
        expect(lines).toHaveLength(5);
        expect(lines.map((row) => row.status)).toEqual(['DRY_RUN', 'DRY_RUN', 'DRY_RUN', 'DRY_RUN', 'DRY_RUN']);
        for (const row of lines) {
            expect(Object.keys(row).sort()).toEqual(['endpoint', 'errorCode', 'status', 'timestamp']);
            expect(row.errorCode).toBeNull();
            expect(JSON.stringify(row)).not.toContain(BASE_ENV.META_APP_SECRET);
            expect(row.endpoint).toMatch(/^GET \/v27\.0\//);
        }
        const output = JSON.stringify(lines);
        expect(output).toContain('/me/businesses?fields=id,name');
        expect(output).toContain('/111111111111111/owned_pages?fields=id,name');
        expect(output).toContain('/222222222222222/posts?fields=id,message&limit=1');
    });

    test('requires an explicit Graph version and test asset ids', () => {
        expect(validateConfig({ ...BASE_ENV, META_GRAPH_API_VERSION: undefined }, false).errors)
            .toContain('CONFIG_META_GRAPH_API_VERSION');
        expect(validateConfig({ ...BASE_ENV, META_GRAPH_API_VERSION: 'latest' }, false).errors)
            .toContain('CONFIG_META_GRAPH_API_VERSION');
        expect(validateConfig({ ...BASE_ENV, META_REVIEW_BUSINESS_ID: '' }, false).errors)
            .toContain('CONFIG_META_REVIEW_BUSINESS_ID');
        expect(validateConfig({ ...BASE_ENV, META_REVIEW_PAGE_ID: 'page-1' }, false).errors)
            .toContain('CONFIG_META_REVIEW_PAGE_ID');
        expect(validateConfig({ ...BASE_ENV, META_REVIEW_APP_ID: 'abc' }, false).errors)
            .toContain('CONFIG_META_REVIEW_APP_ID');
        expect(validateConfig({ ...BASE_ENV, META_APP_SECRET: '' }, false).errors)
            .toContain('CONFIG_META_APP_SECRET');
        expect(validateConfig({ ...BASE_ENV, META_REVIEW_USER_TOKEN: '' }, false).errors)
            .toContain('CONFIG_META_REVIEW_USER_TOKEN');
        expect(validateConfig({ ...BASE_ENV, META_REVIEW_PAGE_TOKEN: '' }, true).errors)
            .not.toContain('CONFIG_META_REVIEW_PAGE_TOKEN');
        expect(parseArgs(['--dry-run'])).toEqual({ dryRun: true });
        expect(() => parseArgs(['--unknown'])).toThrow();
    });

    test('invalid config exits 2 and makes no network call', async () => {
        const { lines, log } = collect();
        const get = jest.fn();
        const code = await run({
            argv: [],
            env: { ...BASE_ENV, META_GRAPH_API_VERSION: '' },
            log,
            get,
        });
        expect(code).toBe(2);
        expect(get).not.toHaveBeenCalled();
        expect(lines).toEqual([expect.objectContaining({
            endpoint: 'CONFIG',
            status: null,
            errorCode: 'CONFIG_META_GRAPH_API_VERSION',
        })]);
    });

    test('debug_token runs first for both tokens with appsecret_proof, then the three mapped GETs', async () => {
        const { lines, log } = collect();
        const { get, calls } = okGet();

        const code = await run({ argv: [], env: BASE_ENV, log, get });

        expect(code).toBe(0);
        expect(calls).toHaveLength(5);
        expect(calls[0].url).toBe('https://graph.facebook.com/v27.0/debug_token');
        expect(calls[1].url).toBe('https://graph.facebook.com/v27.0/debug_token');
        expect(calls[0].options.params.input_token).toBe(BASE_ENV.META_REVIEW_USER_TOKEN);
        expect(calls[1].options.params.input_token).toBe(BASE_ENV.META_REVIEW_PAGE_TOKEN);
        expect(calls[2].url).toBe('https://graph.facebook.com/v27.0/me/businesses');
        expect(calls[2].options.params).toEqual(expect.objectContaining({
            fields: 'id,name',
            access_token: BASE_ENV.META_REVIEW_USER_TOKEN,
        }));
        expect(calls[3].url).toBe('https://graph.facebook.com/v27.0/111111111111111/owned_pages');
        expect(calls[4].url).toBe('https://graph.facebook.com/v27.0/222222222222222/posts');
        expect(calls[4].options.params).toEqual(expect.objectContaining({
            fields: 'id,message',
            limit: 1,
            access_token: BASE_ENV.META_REVIEW_PAGE_TOKEN,
        }));

        const expectedProofFor = (token) => crypto.createHmac('sha256', BASE_ENV.META_APP_SECRET).update(token).digest('hex');
        expect(calls[0].options.params.appsecret_proof)
            .toBe(expectedProofFor(`${BASE_ENV.META_REVIEW_APP_ID}|${BASE_ENV.META_APP_SECRET}`));
        expect(calls[2].options.params.appsecret_proof).toBe(expectedProofFor(BASE_ENV.META_REVIEW_USER_TOKEN));
        expect(calls[3].options.params.appsecret_proof).toBe(expectedProofFor(BASE_ENV.META_REVIEW_USER_TOKEN));
        expect(calls[4].options.params.appsecret_proof).toBe(expectedProofFor(BASE_ENV.META_REVIEW_PAGE_TOKEN));

        // The app access token / secret / user / page tokens never appear in output.
        const output = JSON.stringify(lines);
        expect(output).not.toContain(BASE_ENV.META_APP_SECRET);
        expect(output).not.toContain(BASE_ENV.META_REVIEW_USER_TOKEN);
        expect(output).not.toContain(BASE_ENV.META_REVIEW_PAGE_TOKEN);
        expect(output).not.toContain(`${BASE_ENV.META_REVIEW_APP_ID}|`);
        expect(lines).toHaveLength(5);
        for (const row of lines) {
            expect(Object.keys(row).sort()).toEqual(['endpoint', 'errorCode', 'status', 'timestamp']);
            expect(row.status).toBe(200);
            expect(row.errorCode).toBeNull();
        }
    });

    test('aborts user-token reads on app id mismatch while still checking the Page token', async () => {
        const { lines, log } = collect();
        const calls = [];
        const get = async (url, options) => {
            calls.push({ url, options });
            if (url.endsWith('/debug_token')) {
                if (options.params.input_token === BASE_ENV.META_REVIEW_USER_TOKEN) {
                    return debugResponse({ app_id: '999999999999999' });
                }
                return debugResponse();
            }
            return { status: 200, data: { data: [] } };
        };

        const code = await run({ argv: [], env: BASE_ENV, log, get });

        expect(code).toBe(1);
        expect(calls).toHaveLength(3); // 2 debug_token + the Page posts call
        expect(calls[2].url).toContain('/222222222222222/posts');
        expect(lines.find((row) => row.endpoint.includes('debug_token') && row.errorCode))
            .toEqual(expect.objectContaining({ errorCode: 'APP_ID_MISMATCH' }));
        expect(lines.filter((row) => row.errorCode && row.errorCode.startsWith('NOT_EXECUTED_')).map((row) => row.errorCode))
            .toEqual(['NOT_EXECUTED_APP_ID_MISMATCH', 'NOT_EXECUTED_APP_ID_MISMATCH']);
    });

    test('fails closed on an invalid token and on a missing required scope', async () => {
        for (const [overrides, expected] of [
            [{ is_valid: false }, 'TOKEN_INVALID'],
            [{ scopes: ['pages_show_list'] }, 'SCOPE_MISSING_BUSINESS_MANAGEMENT'],
            [{ expires_at: Math.floor(Date.now() / 1000) - 60 }, 'TOKEN_EXPIRED'],
        ]) {
            const { lines, log } = collect();
            const get = async (url, options) => {
                if (url.endsWith('/debug_token')) {
                    if (options.params.input_token === BASE_ENV.META_REVIEW_USER_TOKEN) {
                        return debugResponse(overrides);
                    }
                    return debugResponse();
                }
                return { status: 200, data: { data: [] } };
            };
            const code = await run({ argv: [], env: BASE_ENV, log, get });
            expect(code).toBe(1);
            expect(lines.some((row) => row.errorCode === expected)).toBe(true);
            expect(lines.filter((row) => row.errorCode === `NOT_EXECUTED_${expected}`)).toHaveLength(2);
        }
    });

    test('maps revoked Page token and missing pages_read_engagement scope without calling posts', async () => {
        for (const [overrides, expected] of [
            [{ is_valid: false }, 'TOKEN_INVALID'],
            [{ scopes: ['business_management'] }, 'SCOPE_MISSING_PAGES_READ_ENGAGEMENT'],
        ]) {
            const { lines, log } = collect();
            const calls = [];
            const get = async (url, options) => {
                calls.push(url);
                if (url.endsWith('/debug_token')) {
                    if (options.params.input_token === BASE_ENV.META_REVIEW_PAGE_TOKEN) {
                        return debugResponse(overrides);
                    }
                    return debugResponse();
                }
                return { status: 200, data: { data: [] } };
            };
            const code = await run({ argv: [], env: BASE_ENV, log, get });
            expect(code).toBe(1);
            expect(calls).not.toContain('https://graph.facebook.com/v27.0/222222222222222/posts');
            expect(lines.find((row) => row.endpoint.includes('/posts'))).toEqual(expect.objectContaining({
                status: null,
                errorCode: `NOT_EXECUTED_${expected}`,
            }));
        }
    });

    test('outputs only a sanitized Graph error code, never the Graph message or token', async () => {
        const { lines, log } = collect();
        const get = async (url, options) => {
            if (url.endsWith('/debug_token')) return debugResponse();
            expect(options.params.appsecret_proof).toBeDefined();
            throw {
                response: {
                    status: 400,
                    data: {
                        error: {
                            code: 190,
                            error_subcode: 458,
                            message: `Invalid token ${BASE_ENV.META_REVIEW_USER_TOKEN} / ${BASE_ENV.META_APP_SECRET}`,
                        },
                    },
                },
            };
        };

        const code = await run({ argv: [], env: BASE_ENV, log, get });

        expect(code).toBe(1);
        const output = JSON.stringify(lines);
        expect(output).not.toContain('Invalid token');
        expect(output).not.toContain(BASE_ENV.META_REVIEW_USER_TOKEN);
        expect(output).not.toContain(BASE_ENV.META_APP_SECRET);
        expect(lines.filter((row) => row.errorCode === 'META_190_458')).toHaveLength(3);
        expect(sanitizedErrorCode({ response: { status: 500 } })).toBe('HTTP_500');
        expect(sanitizedErrorCode({ code: 'ETIMEDOUT' })).toBe('NETWORK_ETIMEDOUT');
        expect(sanitizedErrorCode(new Error('boom'))).toBe('REQUEST_FAILED');
    });

    test('treats a 2xx response carrying a Graph error object as a failure with a sanitized code', async () => {
        const { lines, log } = collect();
        const get = async (url) => {
            if (url.endsWith('/debug_token')) return debugResponse();
            return { status: 200, data: { error: { code: 10, message: 'token secret-value' } } };
        };
        const code = await run({ argv: [], env: BASE_ENV, log, get });
        expect(code).toBe(1);
        expect(lines.filter((row) => row.errorCode === 'META_10')).toHaveLength(3);
        expect(JSON.stringify(lines)).not.toContain('secret-value');
    });

    test('granular_scopes can satisfy the page-scoped permission check for the test Page only', () => {
        const data = {
            scopes: ['business_management'],
            granular_scopes: [{ scope: 'pages_read_engagement', target_ids: [BASE_ENV.META_REVIEW_PAGE_ID] }],
        };
        expect(tokenHasScope(data, 'pages_read_engagement', BASE_ENV.META_REVIEW_PAGE_ID)).toBe(true);
        expect(tokenHasScope(data, 'pages_read_engagement', '999999999999999')).toBe(false);
    });
});
