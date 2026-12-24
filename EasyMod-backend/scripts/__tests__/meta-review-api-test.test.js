'use strict';

const crypto = require('crypto');
const {
    run,
    validateConfig,
    parseArgs,
    sanitizedErrorCode,
    tokenHasScope,
    missingScopes,
    MAIN_APP_ID,
    REQUIRED_SCOPES,
    PAGE_REQUIRED_SCOPE,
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

const EXPECTED_ENDPOINTS = [
    'GET /v27.0/debug_token (user token)',
    'GET /v27.0/debug_token (page token)',
    'GET /v27.0/me/businesses?fields=id,name',
    'GET /v27.0/{business-id}?fields=id,name',
    'GET /v27.0/{business-id}/owned_pages?fields=id,name',
    'GET /v27.0/{page-id}?fields=id,name',
    'GET /v27.0/{page-id}/posts?fields=id,message&limit=1',
];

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
                scopes: [...REQUIRED_SCOPES],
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
        if (url.endsWith(`/${BASE_ENV.META_REVIEW_BUSINESS_ID}`)) {
            return { status: 200, data: { id: BASE_ENV.META_REVIEW_BUSINESS_ID, name: 'Synthetic Test Portfolio' } };
        }
        if (url.endsWith(`/${BASE_ENV.META_REVIEW_PAGE_ID}`)) {
            return { status: 200, data: { id: BASE_ENV.META_REVIEW_PAGE_ID, name: 'Synthetic Test Page' } };
        }
        return { status: 200, data: { data: [] } };
    };
    return { get, calls };
}

describe('meta-review-api-test script', () => {
    test('dry-run validates Main App config, prints the plan and makes zero network calls', async () => {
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
        expect(lines).toHaveLength(7);
        expect(lines.map((row) => row.status)).toEqual(Array(7).fill('DRY_RUN'));
        expect(lines.map((row) => row.endpoint)).toEqual(EXPECTED_ENDPOINTS);
        for (const row of lines) {
            expect(Object.keys(row).sort()).toEqual(['endpoint', 'errorCode', 'status', 'timestamp']);
            expect(row.errorCode).toBeNull();
            expect(JSON.stringify(row)).not.toContain(BASE_ENV.META_APP_SECRET);
            expect(row.endpoint).toMatch(/^GET \/v27\.0\//);
        }
        const output = JSON.stringify(lines);
        expect(output).not.toContain(BASE_ENV.META_REVIEW_BUSINESS_ID);
        expect(output).not.toContain(BASE_ENV.META_REVIEW_PAGE_ID);
        expect(output).toContain('/me/businesses?fields=id,name');
        expect(output).toContain('/{business-id}?fields=id,name');
        expect(output).toContain('/{business-id}/owned_pages?fields=id,name');
        expect(output).toContain('/{page-id}?fields=id,name');
        expect(output).toContain('/{page-id}/posts?fields=id,message&limit=1');
    });

    test('requires an explicit Graph version, test asset ids and the Main App id (never TestApp)', () => {
        expect(MAIN_APP_ID).toBe('2040799330176198');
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
        expect(validateConfig({ ...BASE_ENV, META_REVIEW_APP_ID: '4064125980563451' }, false).errors)
            .toContain('CONFIG_META_REVIEW_APP_ID_NOT_MAIN_APP');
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
            argv: ['--dry-run'],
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

    test('a TestApp id is rejected before any network call', async () => {
        const { lines, log } = collect();
        const get = jest.fn();
        const code = await run({
            argv: [],
            env: { ...BASE_ENV, META_REVIEW_APP_ID: '4064125980563451' },
            log,
            get,
        });
        expect(code).toBe(2);
        expect(get).not.toHaveBeenCalled();
        expect(lines).toEqual([expect.objectContaining({
            endpoint: 'CONFIG',
            status: null,
            errorCode: 'CONFIG_META_REVIEW_APP_ID_NOT_MAIN_APP',
        })]);
    });

    test('debug_token runs first for both tokens with appsecret_proof, then the five mapped GETs', async () => {
        const { lines, log } = collect();
        const { get, calls } = okGet();

        const code = await run({ argv: [], env: BASE_ENV, log, get });

        expect(code).toBe(0);
        expect(calls).toHaveLength(7);
        expect(calls[0].url).toBe('https://graph.facebook.com/v27.0/debug_token');
        expect(calls[1].url).toBe('https://graph.facebook.com/v27.0/debug_token');
        expect(calls[0].options.params.input_token).toBe(BASE_ENV.META_REVIEW_USER_TOKEN);
        expect(calls[1].options.params.input_token).toBe(BASE_ENV.META_REVIEW_PAGE_TOKEN);
        expect(calls[2].url).toBe('https://graph.facebook.com/v27.0/me/businesses');
        expect(calls[2].options.params).toEqual(expect.objectContaining({
            fields: 'id,name',
            access_token: BASE_ENV.META_REVIEW_USER_TOKEN,
        }));
        expect(calls[3].url).toBe(`https://graph.facebook.com/v27.0/${BASE_ENV.META_REVIEW_BUSINESS_ID}`);
        expect(calls[3].options.params).toEqual(expect.objectContaining({
            fields: 'id,name',
            access_token: BASE_ENV.META_REVIEW_USER_TOKEN,
        }));
        expect(calls[4].url).toBe(`https://graph.facebook.com/v27.0/${BASE_ENV.META_REVIEW_BUSINESS_ID}/owned_pages`);
        expect(calls[5].url).toBe(`https://graph.facebook.com/v27.0/${BASE_ENV.META_REVIEW_PAGE_ID}`);
        expect(calls[5].options.params).toEqual(expect.objectContaining({
            fields: 'id,name',
            access_token: BASE_ENV.META_REVIEW_PAGE_TOKEN,
        }));
        expect(calls[6].url).toBe(`https://graph.facebook.com/v27.0/${BASE_ENV.META_REVIEW_PAGE_ID}/posts`);
        expect(calls[6].options.params).toEqual(expect.objectContaining({
            fields: 'id,message',
            limit: 1,
            access_token: BASE_ENV.META_REVIEW_PAGE_TOKEN,
        }));

        const expectedProofFor = (token) => crypto.createHmac('sha256', BASE_ENV.META_APP_SECRET).update(token).digest('hex');
        for (const index of [0, 1]) {
            expect(calls[index].options.params.appsecret_proof)
                .toBe(expectedProofFor(`${BASE_ENV.META_REVIEW_APP_ID}|${BASE_ENV.META_APP_SECRET}`));
        }
        for (const index of [2, 3, 4]) {
            expect(calls[index].options.params.appsecret_proof).toBe(expectedProofFor(BASE_ENV.META_REVIEW_USER_TOKEN));
        }
        for (const index of [5, 6]) {
            expect(calls[index].options.params.appsecret_proof).toBe(expectedProofFor(BASE_ENV.META_REVIEW_PAGE_TOKEN));
        }

        // The app access token / secret / user / page tokens and asset ids never appear in output.
        const output = JSON.stringify(lines);
        expect(output).not.toContain(BASE_ENV.META_APP_SECRET);
        expect(output).not.toContain(BASE_ENV.META_REVIEW_USER_TOKEN);
        expect(output).not.toContain(BASE_ENV.META_REVIEW_PAGE_TOKEN);
        expect(output).not.toContain(`${BASE_ENV.META_REVIEW_APP_ID}|`);
        expect(output).not.toContain(BASE_ENV.META_REVIEW_BUSINESS_ID);
        expect(output).not.toContain(BASE_ENV.META_REVIEW_PAGE_ID);
        expect(lines).toHaveLength(7);
        expect(lines.map((row) => row.endpoint)).toEqual(EXPECTED_ENDPOINTS);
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
            if (url.endsWith(`/${BASE_ENV.META_REVIEW_PAGE_ID}`)) {
                return { status: 200, data: { id: BASE_ENV.META_REVIEW_PAGE_ID } };
            }
            return { status: 200, data: { data: [] } };
        };

        const code = await run({ argv: [], env: BASE_ENV, log, get });

        expect(code).toBe(1);
        expect(calls).toHaveLength(4); // 2 debug_token + Page node + Page posts
        expect(calls.some((call) => call.url.includes(`/${BASE_ENV.META_REVIEW_BUSINESS_ID}`))).toBe(false);
        expect(calls[2].url).toContain(`/${BASE_ENV.META_REVIEW_PAGE_ID}`);
        expect(calls[3].url).toContain(`/${BASE_ENV.META_REVIEW_PAGE_ID}/posts`);
        expect(lines.find((row) => row.endpoint.includes('debug_token') && row.errorCode))
            .toEqual(expect.objectContaining({ errorCode: 'APP_ID_MISMATCH' }));
        expect(lines.filter((row) => row.errorCode?.startsWith('NOT_EXECUTED_')).map((row) => row.errorCode))
            .toEqual([
                'NOT_EXECUTED_APP_ID_MISMATCH',
                'NOT_EXECUTED_APP_ID_MISMATCH',
                'NOT_EXECUTED_APP_ID_MISMATCH',
            ]);
    });

    test.each(REQUIRED_SCOPES)('user token missing the %s scope fails closed with a sanitized code', async (missingScope) => {
        const scopes = REQUIRED_SCOPES.filter((scope) => scope !== missingScope);
        const { lines, log } = collect();
        const calls = [];
        const get = async (url, options) => {
            calls.push(url);
            if (url.endsWith('/debug_token')) {
                if (options.params.input_token === BASE_ENV.META_REVIEW_USER_TOKEN) return debugResponse({ scopes });
                return debugResponse();
            }
            if (url.endsWith(`/${BASE_ENV.META_REVIEW_PAGE_ID}`)) {
                return { status: 200, data: { id: BASE_ENV.META_REVIEW_PAGE_ID } };
            }
            return { status: 200, data: { data: [] } };
        };

        const code = await run({ argv: [], env: BASE_ENV, log, get });

        expect(code).toBe(1);
        expect(lines.some((row) => row.errorCode === `SCOPE_MISSING_${missingScope.toUpperCase()}`)).toBe(true);
        expect(lines.filter((row) => row.errorCode?.startsWith('NOT_EXECUTED_'))).toHaveLength(3);
        expect(calls.some((url) => url.includes(`/${BASE_ENV.META_REVIEW_BUSINESS_ID}`))).toBe(false);
    });

    test('fails closed on an invalid or expired user token', async () => {
        for (const [overrides, expected] of [
            [{ is_valid: false }, 'TOKEN_INVALID'],
            [{ expires_at: Math.floor(Date.now() / 1000) - 60 }, 'TOKEN_EXPIRED'],
        ]) {
            const { lines, log } = collect();
            const get = async (url, options) => {
                if (url.endsWith('/debug_token')) {
                    if (options.params.input_token === BASE_ENV.META_REVIEW_USER_TOKEN) return debugResponse(overrides);
                    return debugResponse();
                }
                if (url.endsWith(`/${BASE_ENV.META_REVIEW_PAGE_ID}`)) {
                    return { status: 200, data: { id: BASE_ENV.META_REVIEW_PAGE_ID } };
                }
                return { status: 200, data: { data: [] } };
            };
            const code = await run({ argv: [], env: BASE_ENV, log, get });
            expect(code).toBe(1);
            expect(lines.some((row) => row.errorCode === expected)).toBe(true);
            expect(lines.filter((row) => row.errorCode === `NOT_EXECUTED_${expected}`)).toHaveLength(3);
        }
    });

    test('maps revoked Page token and missing pages_read_engagement scope without calling Page endpoints', async () => {
        for (const [overrides, expected] of [
            [{ is_valid: false }, 'TOKEN_INVALID'],
            [{ scopes: REQUIRED_SCOPES.filter((scope) => scope !== PAGE_REQUIRED_SCOPE) }, 'SCOPE_MISSING_PAGES_READ_ENGAGEMENT'],
        ]) {
            const { lines, log } = collect();
            const calls = [];
            const get = async (url, options) => {
                calls.push(url);
                if (url.endsWith('/debug_token')) {
                    if (options.params.input_token === BASE_ENV.META_REVIEW_PAGE_TOKEN) return debugResponse(overrides);
                    return debugResponse();
                }
                return { status: 200, data: { data: [] } };
            };
            const code = await run({ argv: [], env: BASE_ENV, log, get });
            expect(code).toBe(1);
            expect(calls).not.toContain(`https://graph.facebook.com/v27.0/${BASE_ENV.META_REVIEW_PAGE_ID}`);
            expect(calls).not.toContain(`https://graph.facebook.com/v27.0/${BASE_ENV.META_REVIEW_PAGE_ID}/posts`);
            for (const endpoint of EXPECTED_ENDPOINTS.slice(5)) {
                expect(lines.find((row) => row.endpoint === endpoint)).toEqual(expect.objectContaining({
                    status: null,
                    errorCode: `NOT_EXECUTED_${expected}`,
                }));
            }
        }
    });

    test('requires the Test Portfolio and Test Page access nodes to return the operator-supplied ids', async () => {
        for (const [mismatchPath, expectedEndpoint] of [
            [BASE_ENV.META_REVIEW_BUSINESS_ID, EXPECTED_ENDPOINTS[3]],
            [BASE_ENV.META_REVIEW_PAGE_ID, EXPECTED_ENDPOINTS[5]],
        ]) {
            const { lines, log } = collect();
            const get = async (url) => {
                if (url.endsWith('/debug_token')) return debugResponse();
                if (url.endsWith(`/${BASE_ENV.META_REVIEW_BUSINESS_ID}`)) {
                    return {
                        status: 200,
                        data: { id: mismatchPath === BASE_ENV.META_REVIEW_BUSINESS_ID ? '999999999999999' : BASE_ENV.META_REVIEW_BUSINESS_ID },
                    };
                }
                if (url.endsWith(`/${BASE_ENV.META_REVIEW_PAGE_ID}`)) {
                    return {
                        status: 200,
                        data: { id: mismatchPath === BASE_ENV.META_REVIEW_PAGE_ID ? '999999999999999' : BASE_ENV.META_REVIEW_PAGE_ID },
                    };
                }
                return { status: 200, data: { data: [] } };
            };
            const code = await run({ argv: [], env: BASE_ENV, log, get });
            expect(code).toBe(1);
            expect(lines.find((row) => row.endpoint === expectedEndpoint))
                .toEqual(expect.objectContaining({ status: 200, errorCode: 'TARGET_ID_MISMATCH' }));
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
        expect(lines.filter((row) => row.errorCode === 'META_190_458')).toHaveLength(5);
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
        expect(lines.filter((row) => row.errorCode === 'META_10')).toHaveLength(5);
        expect(JSON.stringify(lines)).not.toContain('secret-value');
    });

    test('granular_scopes can satisfy page-scoped permissions for the test Page only', () => {
        const data = {
            scopes: ['business_management', 'pages_show_list', 'pages_messaging', 'pages_manage_metadata'],
            granular_scopes: [{ scope: 'pages_read_engagement', target_ids: [BASE_ENV.META_REVIEW_PAGE_ID] }],
        };
        expect(tokenHasScope(data, 'pages_read_engagement', BASE_ENV.META_REVIEW_PAGE_ID)).toBe(true);
        expect(tokenHasScope(data, 'pages_read_engagement', '999999999999999')).toBe(false);
        expect(missingScopes(data, REQUIRED_SCOPES, BASE_ENV.META_REVIEW_PAGE_ID)).toEqual([]);
        expect(missingScopes(data, REQUIRED_SCOPES, '999999999999999')).toEqual(['pages_read_engagement']);
    });
});
