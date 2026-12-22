'use strict';

/**
 * M02 Task 4 — bounded callback-time portfolio discovery (design
 * docs/meta-portfolio-onboarding-20261221/01-design.md §5.2 + §5.2.1).
 *
 * Pins the bounded-traversal contract against a MOCKED Graph:
 *   - ≤5 businesses, ≤50 pages/business, ≤100 unique pages total,
 *     ≤1 transient retry, ≤10s elapsed budget, concurrency ≤2, page size 25;
 *   - cursor-only pagination against the allowlisted Graph base (a returned
 *     paging.next URL is NEVER followed), stop on a repeated cursor;
 *   - the §5.2.1 status/reason whitelists — a partial pass is NEVER an
 *     empty-as-complete claim and never collapses into NO_BUSINESSES /
 *     NO_OWNED_PAGES;
 *   - fail-closed grant gate: VALID token without the business_management
 *     grant ⇒ DENIED/PERMISSION_MISSING with ZERO Graph calls; dead token
 *     (190/463, HTTP-200 is_valid:false) ⇒ UNAVAILABLE/READ_FAILED (§5.2.1:
 *     the only DENIED row is absent-scopes, not a revoked token);
 *   - redaction: the raw user token and provider paging URLs appear nowhere
 *     in the result, logs or error surfaces;
 *   - hydration reuses provider.hydrateStrictGrantedPage (GRANULAR_PERMISSIONS
 *     provenance) — no new credential path, explicit task evidence preserved.
 *
 * All IDs and tokens here are fictitious.
 */

const axios = require('axios');
const config = require('../../../config/config');

jest.mock('axios');

const {
    discoverPortfolioPages,
    hydratePortfolioOwnedPages,
    PORTFOLIO_DISCOVERY_STATUS,
    PORTFOLIO_DISCOVERY_REASON,
    PORTFOLIO_DISCOVERY_STATUS_REASONS,
    PORTFOLIO_MAX_BUSINESSES,
    PORTFOLIO_MAX_PAGES_PER_BUSINESS,
    PORTFOLIO_MAX_TOTAL_PAGES,
    PORTFOLIO_PAGE_SIZE,
    PORTFOLIO_MAX_TRANSIENT_RETRIES,
    PORTFOLIO_ELAPSED_BUDGET_MS,
    PORTFOLIO_GRAPH_CONCURRENCY,
    PORTFOLIO_RETRY_BACKOFF_MS,
} = require('../meta-portfolio-discovery.service');

const GRAPH_BASE = `https://graph.facebook.com/${process.env.META_GRAPH_API_VERSION || 'v22.0'}`;
const USER_TOKEN = 'FAKE_USER_TOKEN_SENTINEL';
// A provider paging URL embeds the user token — following it OR leaking it is
// a contract violation. The fixture is deliberately hostile.
const PAGING_URL_SENTINEL = `${GRAPH_BASE}/me/businesses?after=FAKE_CURSOR&access_token=${USER_TOKEN}&limit=25`;

const STATUS_VALUES = ['COMPLETE', 'PARTIAL', 'UNAVAILABLE', 'DENIED'];
const REASON_VALUES = [
    'PORTFOLIO_PERMISSION_MISSING',
    'PORTFOLIO_DISCOVERY_PARTIAL',
    'PORTFOLIO_NO_BUSINESSES',
    'PORTFOLIO_NO_OWNED_PAGES',
    'PORTFOLIO_READ_FAILED',
    'PORTFOLIO_CONFIG_UNAVAILABLE',
];

function grantedSnapshot(overrides = {}) {
    return {
        tokenStatus: 'VALID',
        businessManagementGranted: true,
        strictPageGrant: { mode: 'ALL', pageIds: new Set(), reason: null },
        ...overrides,
    };
}

function biz(id, name = `Business ${id}`) {
    return { id, name };
}

function ownedPage(id, name = `Page ${id}`) {
    return { id, name };
}

/** One Graph collection response batch with an optional next cursor. */
function batch(items, after = null) {
    return {
        data: {
            data: items,
            paging: {
                ...(after ? { cursors: { after } } : {}),
                // Hostile returned URL: must never be requested or leaked.
                next: PAGING_URL_SENTINEL,
            },
        },
    };
}

function graphError(status, code, subcode = null, extra = {}) {
    return {
        response: {
            status,
            data: { error: { code, ...(subcode ? { error_subcode: subcode } : {}), message: `Graph error ${code} for ${USER_TOKEN} at ${PAGING_URL_SENTINEL}`, ...extra } },
        },
        config: { url: `${GRAPH_BASE}/me/businesses`, params: { access_token: USER_TOKEN } },
        message: `request to ${PAGING_URL_SENTINEL} failed for ${USER_TOKEN}`,
    };
}

/**
 * Route mocked Graph calls by URL + cursor. `businessBatches` and
 * `ownedBatches[businessId]` are arrays of batch responses keyed by the
 * `after` cursor of the PREVIOUS batch (first batch = no cursor).
 */
function routeGraph({ businessBatches = [batch([])], ownedBatches = {}, onCall = null, fail = {}, malformed = {} }) {
    const calls = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const attemptCounts = new Map();
    axios.get.mockImplementation(async (url, request = {}) => {
        const key = String(url);
        const attempt = (attemptCounts.get(key) || 0) + 1;
        attemptCounts.set(key, attempt);
        calls.push({ url: key, params: request.params, timeout: request.timeout });
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
            if (onCall) await onCall(key, request, attempt);
            const failure = fail[key];
            if (failure) {
                const err = typeof failure === 'function' ? failure(attempt) : failure;
                if (err) throw err;
            }
            if (Object.prototype.hasOwnProperty.call(malformed, key)) return malformed[key];
            const after = request.params?.after;
            const pick = (batches) => {
                if (after === undefined || after === null) return batches[0];
                const index = batches.findIndex((b, i) => i > 0 && String(batches[i - 1]?.data?.paging?.cursors?.after ?? '') === String(after));
                return index >= 0 ? batches[index] : batch([]);
            };
            if (key === `${GRAPH_BASE}/me/businesses`) return pick(businessBatches);
            const ownedMatch = key.match(/\/([0-9]+)\/owned_pages$/);
            if (ownedMatch) return pick(ownedBatches[ownedMatch[1]] || [batch([])]);
            throw new Error(`unexpected Graph URL ${key}`);
        } finally {
            inFlight -= 1;
        }
    });
    return { calls, maxInFlight: () => maxInFlight, attemptCounts };
}

function businessUrl(id) {
    return `${GRAPH_BASE}/${id}/owned_pages`;
}

const noopSleep = async () => {};

beforeEach(() => {
    jest.clearAllMocks();
    process.env.META_APP_SECRET = 'test-webhook-secret';
    config.metaAppSecret = 'test-webhook-secret';
    config.metaAppId = '123456789';
});

afterEach(() => {
    delete process.env.META_APP_SECRET;
});

describe('§5.2.1 whitelists + named bounds', () => {
    test('status and reason enums are exactly the design whitelists', () => {
        expect(Object.values(PORTFOLIO_DISCOVERY_STATUS).sort()).toEqual([...STATUS_VALUES].sort());
        expect(Object.values(PORTFOLIO_DISCOVERY_REASON).sort()).toEqual([...REASON_VALUES].sort());
        for (const reason of Object.values(PORTFOLIO_DISCOVERY_REASON)) {
            expect(reason).toMatch(/^[A-Z][A-Z0-9_]{3,63}$/);
        }
    });

    test('status→reason matrix is EXACTLY the §5.2.1 table (design lines 221–232)', () => {
        expect(PORTFOLIO_DISCOVERY_STATUS_REASONS).toEqual({
            COMPLETE: [null, 'PORTFOLIO_NO_BUSINESSES', 'PORTFOLIO_NO_OWNED_PAGES'],
            PARTIAL: ['PORTFOLIO_DISCOVERY_PARTIAL', 'PORTFOLIO_READ_FAILED'],
            UNAVAILABLE: ['PORTFOLIO_CONFIG_UNAVAILABLE', 'PORTFOLIO_READ_FAILED'],
            DENIED: ['PORTFOLIO_PERMISSION_MISSING'],
        });
        // PERMISSION_MISSING maps ONLY to DENIED — never dual-mapped.
        const statusesForReason = (reason) => Object.entries(PORTFOLIO_DISCOVERY_STATUS_REASONS)
            .filter(([, reasons]) => reasons.includes(reason))
            .map(([status]) => status);
        expect(statusesForReason('PORTFOLIO_PERMISSION_MISSING')).toEqual(['DENIED']);
        // READ_FAILED is the ONE dual-mapping reason.
        expect(statusesForReason('PORTFOLIO_READ_FAILED').sort()).toEqual(['PARTIAL', 'UNAVAILABLE']);
        for (const reason of REASON_VALUES.filter((r) => r !== 'PORTFOLIO_READ_FAILED')) {
            expect(statusesForReason(reason)).toHaveLength(1);
        }
        // Every status has at least one reason row; null only on COMPLETE.
        for (const status of STATUS_VALUES) {
            expect(PORTFOLIO_DISCOVERY_STATUS_REASONS[status].length).toBeGreaterThan(0);
        }
        expect(statusesForReason(null)).toEqual(['COMPLETE']);
    });

    test('bounds are the controller-ruled design values (not the superseded brief)', () => {
        expect(PORTFOLIO_MAX_BUSINESSES).toBe(5);
        expect(PORTFOLIO_MAX_PAGES_PER_BUSINESS).toBe(50);
        expect(PORTFOLIO_MAX_TOTAL_PAGES).toBe(100);
        expect(PORTFOLIO_PAGE_SIZE).toBe(25);
        expect(PORTFOLIO_MAX_TRANSIENT_RETRIES).toBe(1);
        expect(PORTFOLIO_ELAPSED_BUDGET_MS).toBe(10000);
        expect(PORTFOLIO_GRAPH_CONCURRENCY).toBe(2);
        expect(PORTFOLIO_RETRY_BACKOFF_MS).toBeGreaterThan(0);
    });
});

describe('discoverPortfolioPages — grant gate (fail-closed negative controls)', () => {
    test('missing business_management grant on a VALID token ⇒ DENIED/PORTFOLIO_PERMISSION_MISSING with ZERO HTTP calls (§5.2.1)', async () => {
        routeGraph({ businessBatches: [batch([biz('111111')])] });

        const result = await discoverPortfolioPages(USER_TOKEN, {
            grantSnapshot: grantedSnapshot({ businessManagementGranted: false }),
            sleep: noopSleep,
        });

        expect(result.status).toBe('DENIED');
        expect(result.reason).toBe('PORTFOLIO_PERMISSION_MISSING');
        expect(result.businesses).toEqual([]);
        expect(axios.get).not.toHaveBeenCalled();
    });

    test('absent or UNKNOWN grant snapshot ⇒ UNAVAILABLE/READ_FAILED (technical, before any read), ZERO HTTP calls', async () => {
        routeGraph({});
        for (const snapshot of [undefined, null, grantedSnapshot({ tokenStatus: 'UNKNOWN' })]) {
            axios.get.mockClear();
            const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: snapshot, sleep: noopSleep });
            expect(result.status).toBe('UNAVAILABLE');
            expect(result.reason).toBe('PORTFOLIO_READ_FAILED');
            expect(result.businesses).toEqual([]);
            expect(axios.get).not.toHaveBeenCalled();
        }
    });

    test('revoked token snapshot (HTTP-200 is_valid:false shape) ⇒ UNAVAILABLE/READ_FAILED (dead token is NOT the absent-scopes DENIED row), ZERO HTTP calls', async () => {
        routeGraph({});
        const result = await discoverPortfolioPages(USER_TOKEN, {
            grantSnapshot: grantedSnapshot({ tokenStatus: 'INVALID', businessManagementGranted: false }),
            sleep: noopSleep,
        });
        expect(result.status).toBe('UNAVAILABLE');
        expect(result.reason).toBe('PORTFOLIO_READ_FAILED');
        expect(result.businesses).toEqual([]);
        expect(axios.get).not.toHaveBeenCalled();
    });

    test('missing user token ⇒ UNAVAILABLE, ZERO HTTP calls', async () => {
        routeGraph({});
        const result = await discoverPortfolioPages('', { grantSnapshot: grantedSnapshot(), sleep: noopSleep });
        expect(result.status).toBe('UNAVAILABLE');
        expect(result.businesses).toEqual([]);
        expect(axios.get).not.toHaveBeenCalled();
    });
});

describe('discoverPortfolioPages — happy path and sanitization', () => {
    test('two businesses / two pages ⇒ COMPLETE with sanitized {id,name} mappings only', async () => {
        const graph = routeGraph({
            businessBatches: [batch([biz('111111', 'Biz A'), biz('222222', 'Biz B')])],
            ownedBatches: {
                111111: [batch([ownedPage('333333', 'Page A')])],
                222222: [batch([ownedPage('444444', 'Page B')])],
            },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result).toEqual({
            status: 'COMPLETE',
            reason: null,
            businesses: [
                { id: '111111', name: 'Biz A', pages: [{ id: '333333', name: 'Page A' }], partial: false },
                { id: '222222', name: 'Biz B', pages: [{ id: '444444', name: 'Page B' }], partial: false },
            ],
        });

        // Cursor-only reads against the allowlisted Graph base, page size 25,
        // fields=id,name — and the returned paging.next URL is NEVER requested.
        expect(graph.calls).toHaveLength(3);
        for (const call of graph.calls) {
            expect(call.url.startsWith(GRAPH_BASE)).toBe(true);
            expect(call.url).not.toContain('access_token=');
            expect(call.params.fields).toBe('id,name');
            expect(call.params.limit).toBe(call.url.endsWith('/me/businesses') ? 5 : PORTFOLIO_PAGE_SIZE);
            expect(call.params.access_token).toBe(USER_TOKEN);
            expect(typeof call.params.appsecret_proof).toBe('string');
        }
        expect(graph.calls.map((c) => c.url)).not.toContain(PAGING_URL_SENTINEL);
        expect(JSON.stringify(result)).not.toContain(USER_TOKEN);
        expect(JSON.stringify(result)).not.toContain(PAGING_URL_SENTINEL);
        expect(JSON.stringify(result)).not.toContain('paging');
    });

    test('pagination overlap dedupes by Page ID within a business', async () => {
        routeGraph({
            businessBatches: [batch([biz('111111')])],
            ownedBatches: {
                111111: [
                    batch([ownedPage('333333'), ownedPage('444444')], 'CURSOR_A'),
                    batch([ownedPage('444444'), ownedPage('555555')]),
                ],
            },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result.status).toBe('COMPLETE');
        expect(result.businesses[0].pages.map((p) => p.id)).toEqual(['333333', '444444', '555555']);
    });

    test('repeated cursor stops traversal (honest partial, never an exhausted-collection claim)', async () => {
        const graph = routeGraph({
            businessBatches: [batch([biz('111111')])],
            ownedBatches: {
                111111: [
                    batch([ownedPage('333333')], 'CURSOR_A'),
                    batch([ownedPage('444444')], 'CURSOR_A'), // repeated cursor
                ],
            },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(graph.calls.filter((c) => c.url === businessUrl('111111'))).toHaveLength(2);
        expect(result.status).toBe('PARTIAL');
        expect(result.reason).toBe('PORTFOLIO_DISCOVERY_PARTIAL');
        expect(result.businesses[0].pages.map((p) => p.id)).toEqual(['333333', '444444']);
        expect(result.businesses[0].partial).toBe(true);
    });

    test('honestly empty passes are COMPLETE with the distinct empty reasons', async () => {
        routeGraph({ businessBatches: [batch([])] });
        const noBusinesses = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });
        expect(noBusinesses).toMatchObject({ status: 'COMPLETE', reason: 'PORTFOLIO_NO_BUSINESSES', businesses: [] });

        routeGraph({
            businessBatches: [batch([biz('111111')])],
            ownedBatches: { 111111: [batch([])] },
        });
        const noPages = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });
        expect(noPages).toMatchObject({ status: 'COMPLETE', reason: 'PORTFOLIO_NO_OWNED_PAGES' });
        expect(noPages.businesses).toEqual([
            { id: '111111', name: 'Business 111111', pages: [], partial: false },
        ]);
    });
});

describe('discoverPortfolioPages — transient failures and budget', () => {
    test('429 retried exactly once then recovered ⇒ COMPLETE', async () => {
        const sleep = jest.fn(noopSleep);
        const graph = routeGraph({
            businessBatches: [batch([biz('111111')])],
            ownedBatches: { 111111: [batch([ownedPage('333333')])] },
            fail: {
                [businessUrl('111111')]: (attempt) => (attempt === 1 ? graphError(429, 4) : null),
            },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep });

        expect(result.status).toBe('COMPLETE');
        expect(graph.attemptCounts.get(businessUrl('111111'))).toBe(2);
        expect(sleep).toHaveBeenCalledTimes(1);
        expect(sleep).toHaveBeenCalledWith(PORTFOLIO_RETRY_BACKOFF_MS);
    });

    test('429 → one retry → still failing ⇒ PARTIAL/READ_FAILED, completed businesses preserved (never empty-as-complete)', async () => {
        const graph = routeGraph({
            businessBatches: [batch([biz('111111'), biz('222222')])],
            ownedBatches: {
                111111: [batch([ownedPage('333333')])],
                222222: [batch([ownedPage('444444')])],
            },
            fail: { [businessUrl('222222')]: graphError(429, 4) },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result.status).toBe('PARTIAL');
        expect(result.reason).toBe('PORTFOLIO_READ_FAILED');
        // Exactly one retry — never a third attempt.
        expect(graph.attemptCounts.get(businessUrl('222222'))).toBe(2);
        const kept = result.businesses.find((b) => b.id === '111111');
        const failed = result.businesses.find((b) => b.id === '222222');
        expect(kept.pages).toEqual([{ id: '333333', name: 'Page 333333' }]);
        expect(kept.partial).toBe(false);
        expect(failed.partial).toBe(true);
        // A partial pass is NEVER the honestly-empty COMPLETE claim.
        expect(result.reason).not.toBe('PORTFOLIO_NO_OWNED_PAGES');
        expect(result.reason).not.toBe('PORTFOLIO_NO_BUSINESSES');
    });

    test('5xx and network errors are transient (one retry); a 4xx permission error is NOT retried', async () => {
        for (const transient of [graphError(500, 2), Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })]) {
            const graph = routeGraph({
                businessBatches: [batch([biz('111111'), biz('222222')])],
                ownedBatches: { 111111: [batch([ownedPage('333333')])], 222222: [batch([])] },
                fail: { [businessUrl('222222')]: transient },
            });
            const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });
            expect(result.status).toBe('PARTIAL');
            expect(result.reason).toBe('PORTFOLIO_READ_FAILED');
            expect(graph.attemptCounts.get(businessUrl('222222'))).toBe(2);
        }

        const graph = routeGraph({
            businessBatches: [batch([biz('111111'), biz('222222')])],
            ownedBatches: { 111111: [batch([ownedPage('333333')])], 222222: [batch([])] },
            fail: { [businessUrl('222222')]: graphError(400, 100) },
        });
        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });
        expect(result.status).toBe('PARTIAL');
        expect(graph.attemptCounts.get(businessUrl('222222'))).toBe(1);
    });

    test('the businesses read failing after retry with zero usable results ⇒ UNAVAILABLE/READ_FAILED (T-04), never COMPLETE-empty', async () => {
        routeGraph({
            businessBatches: [batch([biz('111111')])],
            fail: { [`${GRAPH_BASE}/me/businesses`]: graphError(429, 4) },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result.status).toBe('UNAVAILABLE');
        expect(result.reason).toBe('PORTFOLIO_READ_FAILED');
        expect(result.businesses).toEqual([]);
        expect(axios.get).toHaveBeenCalledTimes(2);
    });

    test.each([
        ['timeout', Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }), 2],
        ['5xx', graphError(503, 2), 2],
        ['4xx refusal', graphError(400, 100), 1],
    ])('businesses read %s with zero usable results ⇒ UNAVAILABLE/READ_FAILED', async (_label, failure, expectedCalls) => {
        routeGraph({
            businessBatches: [batch([biz('111111')])],
            fail: { [`${GRAPH_BASE}/me/businesses`]: failure },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result.status).toBe('UNAVAILABLE');
        expect(result.reason).toBe('PORTFOLIO_READ_FAILED');
        expect(result.businesses).toEqual([]);
        expect(axios.get).toHaveBeenCalledTimes(expectedCalls);
    });

    test('malformed HTTP 200 bodies are read failures, not valid empty results', async () => {
        for (const body of [{ data: {} }, { data: { data: null } }, { data: { data: 'nope' } }]) {
            const graph = routeGraph({
                businessBatches: [batch([biz('111111')])],
                malformed: { [`${GRAPH_BASE}/me/businesses`]: { status: 200, ...body } },
            });
            const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });
            expect(result).toMatchObject({ status: 'UNAVAILABLE', reason: 'PORTFOLIO_READ_FAILED', businesses: [] });
            // Malformed is deterministic, not transient: no retry.
            expect(graph.attemptCounts.get(`${GRAPH_BASE}/me/businesses`)).toBe(1);
        }
    });

    test('malformed owned_pages HTTP 200 keeps usable businesses and reports PARTIAL/READ_FAILED', async () => {
        const graph = routeGraph({
            businessBatches: [batch([biz('111111'), biz('222222')])],
            ownedBatches: { 111111: [batch([ownedPage('333333')])], 222222: [batch([ownedPage('444444')])] },
            malformed: { [businessUrl('222222')]: { status: 200, data: { unexpected: true } } },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result.status).toBe('PARTIAL');
        expect(result.reason).toBe('PORTFOLIO_READ_FAILED');
        expect(result.businesses.find((b) => b.id === '111111').pages).toEqual([{ id: '333333', name: 'Page 333333' }]);
        expect(result.businesses.find((b) => b.id === '222222')).toMatchObject({ pages: [], partial: true });
        expect(graph.attemptCounts.get(businessUrl('222222'))).toBe(1);
    });

    test('partial recovery: first businesses page usable, second page transient failure ⇒ PARTIAL with usable businesses preserved', async () => {
        routeGraph({
            businessBatches: [
                batch([biz('111111')], 'CURSOR_A'),
                {
                    data: {
                        data: [biz('222222')],
                        paging: { cursors: { after: 'CURSOR_B' } },
                    },
                },
            ],
            ownedBatches: { 111111: [batch([ownedPage('333333')])], 222222: [batch([ownedPage('444444')])] },
            fail: {
                [`${GRAPH_BASE}/me/businesses`]: (attempt) => (attempt >= 3 ? graphError(500, 2) : null),
            },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        // First page (111111) was usable and the second page (222222) arrived
        // before its continuation failed; usable results remain → PARTIAL.
        expect(result.status).toBe('PARTIAL');
        expect(result.reason).toBe('PORTFOLIO_READ_FAILED');
        expect(result.businesses.map((b) => b.id)).toEqual(expect.arrayContaining(['111111', '222222']));
    });

    test('elapsed-budget exceeded ⇒ PARTIAL/DISCOVERY_PARTIAL with what completed, remaining businesses unread', async () => {
        let t = 1_000_000;
        const now = () => t;
        const graph = routeGraph({
            businessBatches: [batch([biz('111111'), biz('222222'), biz('333333')])],
            ownedBatches: {
                111111: [batch([ownedPage('444444')])],
                222222: [batch([ownedPage('555555')])],
                333333: [batch([ownedPage('666666')])],
            },
            onCall: async (url) => {
                // Each owned_pages read burns 6s of the 10s budget.
                if (url.endsWith('/owned_pages')) t += 6000;
            },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, {
            grantSnapshot: grantedSnapshot(), now, sleep: noopSleep,
        });

        expect(result.status).toBe('PARTIAL');
        expect(result.reason).toBe('PORTFOLIO_DISCOVERY_PARTIAL');
        expect(result.businesses.find((b) => b.id === '111111').pages).toEqual([{ id: '444444', name: 'Page 444444' }]);
        expect(graph.calls.some((c) => c.url === businessUrl('333333'))).toBe(false);
        // Every request carries a timeout bounded by the remaining budget.
        for (const call of graph.calls) {
            expect(call.timeout).toBeGreaterThan(0);
            expect(call.timeout).toBeLessThanOrEqual(PORTFOLIO_ELAPSED_BUDGET_MS);
        }
    });

    test('a hung request (timeout error) is transient: one retry, then PARTIAL — not an empty claim', async () => {
        const timeoutErr = Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' });
        routeGraph({
            businessBatches: [batch([biz('111111'), biz('222222')])],
            ownedBatches: { 111111: [batch([ownedPage('333333')])], 222222: [batch([])] },
            fail: { [businessUrl('222222')]: timeoutErr },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result.status).toBe('PARTIAL');
        expect(result.businesses.find((b) => b.id === '111111').pages).toHaveLength(1);
    });
});

describe('discoverPortfolioPages — bounds and concurrency', () => {
    test('>5 businesses are truncated at 5 with an honest partial indicator', async () => {
        const seven = Array.from({ length: 7 }, (_, i) => biz(String(100000 + i)));
        const ownedBatches = Object.fromEntries(seven.map((b) => [b.id, [batch([ownedPage(String(200000 + Number(b.id)))])]]));
        const graph = routeGraph({ businessBatches: [batch(seven)], ownedBatches });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result.businesses).toHaveLength(PORTFOLIO_MAX_BUSINESSES);
        expect(result.status).toBe('PARTIAL');
        expect(result.reason).toBe('PORTFOLIO_DISCOVERY_PARTIAL');
        expect(graph.calls.filter((c) => c.url.endsWith('/owned_pages'))).toHaveLength(PORTFOLIO_MAX_BUSINESSES);
    });

    test('>50 pages per business are capped at 50 (partial), page size stays 25', async () => {
        const sixty = Array.from({ length: 60 }, (_, i) => ownedPage(String(300000 + i)));
        const graph = routeGraph({
            businessBatches: [batch([biz('111111')])],
            ownedBatches: {
                111111: [batch(sixty.slice(0, 25), 'C1'), batch(sixty.slice(25, 50), 'C2'), batch(sixty.slice(50))],
            },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result.businesses[0].pages).toHaveLength(PORTFOLIO_MAX_PAGES_PER_BUSINESS);
        expect(result.businesses[0].partial).toBe(true);
        expect(result.status).toBe('PARTIAL');
        expect(result.reason).toBe('PORTFOLIO_DISCOVERY_PARTIAL');
        // Third batch is never requested — the cap stops traversal early.
        expect(graph.calls.filter((c) => c.url === businessUrl('111111'))).toHaveLength(2);
        for (const call of graph.calls.filter((entry) => entry.url === businessUrl('111111'))) {
            expect(call.params.limit).toBe(25);
        }
    });

    test('>100 unique pages total are capped at 100 across businesses', async () => {
        const businesses = [biz('111111'), biz('222222'), biz('333333')];
        const ownedBatches = {
            111111: [batch(Array.from({ length: 40 }, (_, i) => ownedPage(String(400000 + i))))],
            222222: [batch(Array.from({ length: 40 }, (_, i) => ownedPage(String(440000 + i))))],
            333333: [batch(Array.from({ length: 40 }, (_, i) => ownedPage(String(480000 + i))))],
        };
        routeGraph({ businessBatches: [batch(businesses)], ownedBatches });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        const unique = new Set(result.businesses.flatMap((b) => b.pages.map((p) => p.id)));
        expect(unique.size).toBe(PORTFOLIO_MAX_TOTAL_PAGES);
        expect(result.status).toBe('PARTIAL');
        expect(result.reason).toBe('PORTFOLIO_DISCOVERY_PARTIAL');
    });

    test('Graph request concurrency never exceeds 2', async () => {
        const five = Array.from({ length: 5 }, (_, i) => biz(String(500000 + i)));
        const ownedBatches = Object.fromEntries(five.map((b) => [b.id, [batch([ownedPage(String(600000 + Number(b.id)))])]]));
        const graph = routeGraph({
            businessBatches: [batch(five)],
            ownedBatches,
            onCall: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result.status).toBe('COMPLETE');
        expect(graph.maxInFlight()).toBeLessThanOrEqual(PORTFOLIO_GRAPH_CONCURRENCY);
        expect(graph.maxInFlight()).toBeGreaterThan(1); // the pool actually parallelizes
    });
});

describe('discoverPortfolioPages — revoked token fail-closed (UNAVAILABLE/READ_FAILED per §5.2.1)', () => {
    test.each([
        ['code 190', graphError(400, 190)],
        ['code 463', graphError(400, 463)],
        ['subcode 460', graphError(400, 100, 460)],
    ])('Graph %s during the businesses read ⇒ UNAVAILABLE/READ_FAILED, no owned_pages reads', async (_label, err) => {
        const graph = routeGraph({
            businessBatches: [batch([biz('111111')])],
            ownedBatches: { 111111: [batch([ownedPage('333333')])] },
            fail: { [`${GRAPH_BASE}/me/businesses`]: err },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result.status).toBe('UNAVAILABLE');
        expect(result.reason).toBe('PORTFOLIO_READ_FAILED');
        expect(result.businesses).toEqual([]);
        expect(graph.calls.some((c) => c.url.endsWith('/owned_pages'))).toBe(false);
        // A revoked token is NOT retried as transient.
        expect(graph.attemptCounts.get(`${GRAPH_BASE}/me/businesses`)).toBe(1);
    });

    test('Graph 190 during an owned_pages read ⇒ UNAVAILABLE/READ_FAILED fail-closed (authorization died mid-pass)', async () => {
        routeGraph({
            businessBatches: [batch([biz('111111'), biz('222222')])],
            ownedBatches: { 111111: [batch([ownedPage('333333')])], 222222: [batch([])] },
            fail: { [businessUrl('222222')]: graphError(400, 190) },
        });

        const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

        expect(result.status).toBe('UNAVAILABLE');
        expect(result.reason).toBe('PORTFOLIO_READ_FAILED');
        expect(result.businesses).toEqual([]);
    });
});

describe('discoverPortfolioPages — redaction sentinel', () => {
    test('raw token and paging URLs appear nowhere in the result, logs or error surfaces', async () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            routeGraph({
                businessBatches: [batch([biz('111111'), biz('222222')])],
                ownedBatches: { 111111: [batch([ownedPage('333333')])], 222222: [batch([])] },
                fail: { [businessUrl('222222')]: graphError(429, 4) },
            });

            const result = await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), sleep: noopSleep });

            const serializedResult = JSON.stringify(result);
            const serializedLogs = JSON.stringify([
                ...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls,
            ]);
            for (const surface of [serializedResult, serializedLogs]) {
                expect(surface).not.toContain(USER_TOKEN);
                expect(surface).not.toContain(PAGING_URL_SENTINEL);
                expect(surface).not.toContain('FAKE_CURSOR');
            }
            expect(result.status).toBe('PARTIAL');
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });
});

describe('discoverPortfolioPages — diagnostics stages (canary only, path-scoped)', () => {
    test('records portfolio_businesses / portfolio_owned_pages stages without touching meAccounts', async () => {
        const diagnostics = {
            meAccounts: {
                rich: { status: 'NOT_ATTEMPTED' },
                minimal: { status: 'NOT_ATTEMPTED' },
            },
        };
        routeGraph({
            businessBatches: [batch([biz('111111')])],
            ownedBatches: { 111111: [batch([ownedPage('333333')])] },
        });

        await discoverPortfolioPages(USER_TOKEN, { grantSnapshot: grantedSnapshot(), diagnostics, sleep: noopSleep });

        expect(diagnostics.portfolio_businesses).toMatchObject({ status: 'PASS', requestCount: 1, itemCount: 1 });
        expect(diagnostics.portfolio_owned_pages).toMatchObject({ status: 'PASS', requestCount: 1, itemCount: 1 });
        expect(diagnostics.meAccounts.rich.status).toBe('NOT_ATTEMPTED');
        expect(diagnostics.meAccounts.minimal.status).toBe('NOT_ATTEMPTED');
        // Numeric/enum-only safety contract: no message text, no URLs.
        expect(JSON.stringify(diagnostics)).not.toContain(USER_TOKEN);
        expect(JSON.stringify(diagnostics)).not.toContain('https://');
    });
});

describe('hydratePortfolioOwnedPages — reuse of the existing minimal-hydration mechanism', () => {
    function hydratedAsset(id) {
        return {
            id,
            name: `Page ${id}`,
            category: null,
            pictureUrl: null,
            tasks: [],
            connectable: true,
            reason: null,
            eligibilitySource: 'GRANULAR_PERMISSIONS',
            taskAvailability: 'UNAVAILABLE',
        };
    }

    function mockProvider(impl) {
        return {
            hydrateStrictGrantedPage: jest.fn(impl || (async (pageId, _token, sink) => {
                sink[pageId] = { pageId, token: `FAKE_PAGE_TOKEN_${pageId}`, expiresAt: null };
                return hydratedAsset(pageId);
            })),
        };
    }

    const businesses = [{ id: '111111', name: 'Biz A', pages: [{ id: '333333', name: 'Page A' }, { id: '444444', name: 'Page B' }], partial: false }];

    test('portfolio-only Pages without explicit evidence hydrate via hydrateStrictGrantedPage with GRANULAR_PERMISSIONS provenance', async () => {
        const provider = mockProvider();
        const pageCredentials = Object.create(null);

        const result = await hydratePortfolioOwnedPages({
            provider,
            userToken: USER_TOKEN,
            businesses,
            basePages: [],
            pageCredentials,
            strictPageGrant: { mode: 'EXPLICIT', pageIds: new Set(['333333', '444444']), reason: null },
            deadlineMs: Date.now() + PORTFOLIO_ELAPSED_BUDGET_MS,
        });

        expect(provider.hydrateStrictGrantedPage).toHaveBeenCalledTimes(2);
        expect(provider.hydrateStrictGrantedPage).toHaveBeenCalledWith(
            '333333',
            USER_TOKEN,
            pageCredentials,
            null,
            expect.any(Number),
        );
        expect(result.assets.map((a) => a.id)).toEqual(['333333', '444444']);
        for (const asset of result.assets) {
            expect(asset).toMatchObject({
                connectable: true,
                eligibilitySource: 'GRANULAR_PERMISSIONS',
                taskAvailability: 'UNAVAILABLE',
                source: 'PORTFOLIO_DISCOVERY',
            });
            expect(asset).not.toHaveProperty('access_token');
        }
        // Credentials land ONLY in the existing server-only sink.
        expect(pageCredentials['333333']).toEqual({ pageId: '333333', token: 'FAKE_PAGE_TOKEN_333333', expiresAt: null });
        expect(JSON.stringify(result)).not.toContain('FAKE_PAGE_TOKEN');
        expect(JSON.stringify(result)).not.toContain(USER_TOKEN);
    });

    test('base Pages with explicit evidence are never re-hydrated or overwritten', async () => {
        const provider = mockProvider();
        const basePages = [
            { id: '333333', name: 'Page A', tasks: ['MESSAGING', 'MANAGE'], connectable: true, reason: null, eligibilitySource: 'META_TASKS', taskAvailability: 'PRESENT' },
            // Explicit PRESENT rejection — hydration must NEVER upgrade it.
            { id: '444444', name: 'Page B', tasks: ['CREATE_CONTENT'], connectable: false, reason: 'INSUFFICIENT_TASKS', taskAvailability: 'PRESENT' },
        ];

        const result = await hydratePortfolioOwnedPages({
            provider,
            userToken: USER_TOKEN,
            businesses,
            basePages,
            pageCredentials: Object.create(null),
            strictPageGrant: { mode: 'ALL', pageIds: new Set(), reason: null },
            deadlineMs: Date.now() + PORTFOLIO_ELAPSED_BUDGET_MS,
        });

        expect(provider.hydrateStrictGrantedPage).not.toHaveBeenCalled();
        expect(result.assets).toEqual([]);
        expect(result.skipped).toBe(2);
    });

    test('a base Page that is UNAVAILABLE and not connectable may be recovered by hydration', async () => {
        const provider = mockProvider();
        const basePages = [
            { id: '333333', name: 'Page A', tasks: [], connectable: false, reason: 'X', taskAvailability: 'UNAVAILABLE' },
        ];

        const result = await hydratePortfolioOwnedPages({
            provider,
            userToken: USER_TOKEN,
            businesses,
            basePages,
            pageCredentials: Object.create(null),
            strictPageGrant: { mode: 'ALL', pageIds: new Set(), reason: null },
            deadlineMs: Date.now() + PORTFOLIO_ELAPSED_BUDGET_MS,
        });

        expect(provider.hydrateStrictGrantedPage).toHaveBeenCalledTimes(2);
        expect(result.assets.map((a) => a.id)).toEqual(['333333', '444444']);
    });

    test('strict grant NONE/UNKNOWN or a page outside the EXPLICIT set ⇒ no hydration (grantAllowsPage gate)', async () => {
        for (const grant of [
            { mode: 'NONE', pageIds: new Set(), reason: 'REQUIRED_PERMISSION_MISSING' },
            { mode: 'UNKNOWN', pageIds: new Set(), reason: 'REQUIRED_PERMISSION_AMBIGUOUS' },
            { mode: 'EXPLICIT', pageIds: new Set(['999999']), reason: null },
        ]) {
            const provider = mockProvider();
            const result = await hydratePortfolioOwnedPages({
                provider,
                userToken: USER_TOKEN,
                businesses,
                basePages: [],
                pageCredentials: Object.create(null),
                strictPageGrant: grant,
                deadlineMs: Date.now() + PORTFOLIO_ELAPSED_BUDGET_MS,
            });
            expect(provider.hydrateStrictGrantedPage).not.toHaveBeenCalled();
            expect(result.assets).toEqual([]);
        }
    });

    test('hydration failure yields no asset and no credential (honest, never throws)', async () => {
        const provider = mockProvider(async () => null);
        const pageCredentials = Object.create(null);

        const result = await hydratePortfolioOwnedPages({
            provider,
            userToken: USER_TOKEN,
            businesses,
            basePages: [],
            pageCredentials,
            strictPageGrant: { mode: 'ALL', pageIds: new Set(), reason: null },
            deadlineMs: Date.now() + PORTFOLIO_ELAPSED_BUDGET_MS,
        });

        expect(result.assets).toEqual([]);
        expect(result.unconnectable).toEqual(expect.arrayContaining([
            expect.objectContaining({
                id: '333333',
                connectable: false,
                reason: 'AUTHORIZED_PAGE_HYDRATION_FAILED',
                source: 'PORTFOLIO_DISCOVERY',
            }),
        ]));
        expect(result.failed).toBe(2);
        expect(Object.keys(pageCredentials)).toHaveLength(0);
    });

    test('hydration concurrency never exceeds 2 and respects the shared elapsed budget', async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const provider = mockProvider(async (pageId, _token, sink) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 5));
            inFlight -= 1;
            sink[pageId] = { pageId, token: `FAKE_PAGE_TOKEN_${pageId}`, expiresAt: null };
            return hydratedAsset(pageId);
        });
        const manyBusinesses = [{
            id: '111111',
            name: 'Biz',
            pages: Array.from({ length: 6 }, (_, i) => ({ id: String(700000 + i), name: `P${i}` })),
            partial: false,
        }];

        const result = await hydratePortfolioOwnedPages({
            provider,
            userToken: USER_TOKEN,
            businesses: manyBusinesses,
            basePages: [],
            pageCredentials: Object.create(null),
            strictPageGrant: { mode: 'ALL', pageIds: new Set(), reason: null },
            deadlineMs: Date.now() + PORTFOLIO_ELAPSED_BUDGET_MS,
        });

        expect(maxInFlight).toBeLessThanOrEqual(PORTFOLIO_GRAPH_CONCURRENCY);
        expect(result.assets).toHaveLength(6);

        // An already-exhausted budget mints nothing.
        const expiredProvider = mockProvider();
        const expired = await hydratePortfolioOwnedPages({
            provider: expiredProvider,
            userToken: USER_TOKEN,
            businesses,
            basePages: [],
            pageCredentials: Object.create(null),
            strictPageGrant: { mode: 'ALL', pageIds: new Set(), reason: null },
            deadlineMs: Date.now() - 1,
        });
        expect(expiredProvider.hydrateStrictGrantedPage).not.toHaveBeenCalled();
        expect(expired.assets).toEqual([]);
        expect(expired.budgetExhausted).toBe(true);
    });
});
