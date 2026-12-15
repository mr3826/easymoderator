'use strict';

/**
 * CI-20: the post-seed verification battery — adaptive to the pilot flag,
 * fails loudly on a bad wall, closes the session, prints no secrets.
 */

process.env.NODE_ENV = 'test';

const { runPilotReviewShopVerification } = require('../pilot-review-shop-verification');

const json = (status, body) => ({
    status,
    json: async () => body,
    headers: { getSetCookie: () => [] },
});

let fetches;
let out;

beforeEach(() => {
    fetches = [];
    out = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
    global.fetch = jest.fn(async (url, options = {}) => {
        fetches.push({ url: String(url), method: options.method || 'GET', auth: Boolean(options.headers?.Authorization) });
        const path = String(url).replace(/^https?:\/\/[^/]+/, '');
        if (path === '/api/auth/native/signin') {
            return json(200, { success: true, data: { accessToken: 'test-fixture-token-do-not-use' } });
        }
        if (path === '/api/auth/native/logout') return json(200, { success: true });
        return dispatch(path, options);
    });
});

afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.META_REVIEW_MERCHANT_PASSWORD;
});

// Per-test route behavior.
let dispatch = () => json(200, { success: true, data: {} });

const isAnon = (options) => !options?.headers?.Authorization;

test('missing merchant password fails without attempting anything', async () => {
    delete process.env.META_REVIEW_MERCHANT_PASSWORD;
    expect(await runPilotReviewShopVerification({ log: { log() {} } })).toBe(false);
    expect(fetches).toHaveLength(0);
});

test('feature-ON: full battery runs every documented surface and passes', async () => {
    process.env.META_REVIEW_MERCHANT_PASSWORD = 'test-only-never-printed';
    dispatch = (path, options) => {
        if (isAnon(options) && path.startsWith('/api/customer-intelligence/')) return json(401, {});
        if (path.startsWith('/api/customer-intelligence/status')) {
            return json(200, { success: true, data: { customer_intelligence: true } });
        }
        if (path.startsWith('/api/customer-intelligence/overview')) {
            return json(200, { success: true, data: { total_records: 6, open_opportunities: 1 } });
        }
        if (path.includes('view=opportunities&segment=')) return json(400, { error: { code: 'VALIDATION_ERROR' } });
        if (path.startsWith('/api/customer-intelligence/customers?segment=') || path === '/api/customer-intelligence/customers?page=1&pageSize=20') {
            return json(200, {
                success: true,
                data: [{ id: 'c-1', first_delivered_at: null, contact_window_open: true, last_delivered_at_approximate: false }],
                total: 1,
                segment: new URL(`http://x${path}`).searchParams.get('segment') || '',
                segment_coverage: { customers_scanned: 1, complete: true },
            });
        }
        if (path.startsWith('/api/customer-intelligence/customers/00000000')) return json(404, { error: { code: 'NOT_FOUND' } });
        if (path.startsWith('/api/customer-intelligence/customers/11111111')) return json(404, { error: { code: 'NOT_FOUND' } });
        if (path.startsWith('/api/customer-intelligence/opportunities?')) {
            return json(200, {
                success: true, data: [{ id: 'o-1', expires_at: null, contactability: null, resolved_by: null }],
                sort: 'recent', sort_definition: 'Newest signal first.',
            });
        }
        if (path.startsWith('/api/customer-intelligence/opportunities/summary')) {
            return json(200, { success: true, data: { converted_outcomes: { delivered: 1 }, dismissed_by_reason: {} } });
        }
        if (path.startsWith('/api/customer-intelligence/product-demand')) {
            return json(200, {
                success: true,
                data: { top: [], coverage: {}, variant_questions: { opportunities: 0, linked_to_products: false } },
            });
        }
        if (path.startsWith('/api/customer-intelligence/overview')) return json(200, { success: true, data: {} });
        return json(200, { success: true, data: {} });
    };

    const allPass = await runPilotReviewShopVerification({ log: { log() {} } });
    expect(allPass).toBe(true);

    // All six segments were probed, plus the mutual-exclusion 400 wall.
    for (const segment of ['repeat_buyer', 'new_buyer', 'interested', 'inactive', 'follow_up_due', 'returned_history']) {
        expect(fetches.some((f) => f.url.includes(`segment=${segment}`))).toBe(true);
    }
    expect(fetches.some((f) => f.url.includes('view=opportunities&segment=inactive'))).toBe(true);
    // Session opened with Bearer and closed with logout.
    expect(fetches.some((f) => f.auth && f.method === 'GET')).toBe(true);
    expect(fetches.some((f) => f.url.includes('native/logout') && f.method === 'POST')).toBe(true);
    // No secret ever appears in the printed lines.
    expect(out.join('')).not.toMatch(/test-fixture-token-do-not-use|test-only-never-printed/);
});

test('feature-OFF: the wall battery is the pass condition', async () => {
    process.env.META_REVIEW_MERCHANT_PASSWORD = 'test-only-never-printed';
    dispatch = (path, options) => {
        if (isAnon(options) && path.startsWith('/api/customer-intelligence/')) return json(401, {});
        if (path.startsWith('/api/customer-intelligence/status')) {
            return json(200, { success: true, data: { customer_intelligence: false } });
        }
        if (path.includes('/overview') || path.includes('/opportunities') || path.includes('/product-demand')) {
            return json(409, { error: { code: 'FEATURE_DISABLED' } });
        }
        // Router gate order: flag OFF answers 409 on EVERY gated path, before
        // the controller's tenant-scoped 404 (mock must mirror middleware order).
        if (path.startsWith('/api/customer-intelligence/customers/')) return json(409, { error: { code: 'FEATURE_DISABLED' } });
        return json(200, { success: true, data: {} });
    };

    const allPass = await runPilotReviewShopVerification({ log: { log() {} } });
    expect(allPass).toBe(true);
    expect(out.join('')).toMatch(/GET \/api\/customer-intelligence\/product-demand → 409/);
});

test('a wrong wall status fails the run', async () => {
    process.env.META_REVIEW_MERCHANT_PASSWORD = 'test-only-never-printed';
    dispatch = (path, options) => {
        if (isAnon(options) && path.startsWith('/api/customer-intelligence/')) return json(401, {});
        if (path.startsWith('/api/customer-intelligence/status')) {
            return json(200, { success: true, data: { customer_intelligence: false } });
        }
        if (path.includes('/overview') && !path.includes('opportunities')) return json(500, {});
        return json(409, { error: { code: 'FEATURE_DISABLED' } });
    };

    expect(await runPilotReviewShopVerification({ log: { log() {} } })).toBe(false);
});
