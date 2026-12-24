'use strict';

/**
 * M02 Task 4 — callback wiring for bounded portfolio discovery (design
 * docs/meta-portfolio-onboarding-20261221/01-design.md §5.2).
 *
 * Pins the callback contract with a MOCKED provider + discovery service:
 *   - the stored connectionPath/loginConfigId is audit binding, NOT
 *     authorization: the callback RE-CHECKS isPortfolioDiscoveryAvailable()
 *     and records UNAVAILABLE/PORTFOLIO_CONFIG_UNAVAILABLE with zero
 *     discovery calls when the gate/config changed since initiate;
 *   - discovery runs ONLY under gate + a debug_token-proven
 *     business_management grant; missing grant on a VALID token ⇒ DENIED/
 *     PORTFOLIO_PERMISSION_MISSING with zero business Graph calls (§5.2.1);
 *   - revoked/dead token ⇒ UNAVAILABLE/PORTFOLIO_READ_FAILED fail-closed
 *     (the only DENIED row is absent-scopes, not a dead token);
 *   - the payload gains SANITIZED portfolios + portfolioDiscovery;
 *     the raw user token exists only inside handleCallback — never stored,
 *     never logged, never returned (redaction sentinel);
 *   - M2-01: the ordinary/legacy callback makes ZERO new provider calls and
 *     its payload/response shape is unchanged (absence pins are path-scoped,
 *     never deleted).
 *
 * All IDs and tokens here are fictitious.
 */

const USER_TOKEN = 'FAKE_USER_TOKEN_SENTINEL';
const PAGING_URL_SENTINEL = 'https://graph.facebook.com/v22.0/me/businesses?after=FAKE_CURSOR&access_token=FAKE_USER_TOKEN_SENTINEL';

jest.mock('../oauth-state.store', () => ({
    put: jest.fn().mockResolvedValue(undefined),
    get: jest.fn(),
    take: jest.fn().mockResolvedValue({
        userId: 'user-xyz',
        shopId: 'shop-abc',
        platform: 'facebook',
        redirectUri: 'https://app.easymod.tech/channels/oauth-callback',
        connectionPath: 'portfolio',
        loginConfigId: '654321',
    }),
    TTL_SECONDS: 900,
}));

const mockExchangeCode = jest.fn().mockResolvedValue({
    userToken: USER_TOKEN,
    expiresAt: new Date('2027-02-01T00:00:00.000Z'),
});
const mockListManagedAssets = jest.fn().mockResolvedValue([]);
const mockGetOAuthIdentity = jest.fn().mockResolvedValue({
    appScopedUserId: 'app-user-1',
    pageScopedIdentities: [],
});
const mockGetPortfolioGrantSnapshot = jest.fn();
const mockHydrateStrictGrantedPage = jest.fn();

jest.mock('../provider.registry', () => ({
    getProvider: () => ({
        buildAuthUrl: jest.fn(),
        exchangeCode: mockExchangeCode,
        listManagedAssets: mockListManagedAssets,
        getOAuthIdentity: mockGetOAuthIdentity,
        getPortfolioGrantSnapshot: mockGetPortfolioGrantSnapshot,
        hydrateStrictGrantedPage: mockHydrateStrictGrantedPage,
        subscribeWebhook: jest.fn(),
        verifyWebhookSubscription: jest.fn(),
    }),
}));

const mockGetPilotFeatures = jest.fn();
jest.mock('../../pilot-features/pilot-features.service', () => ({
    getPilotFeatures: (...args) => mockGetPilotFeatures(...args),
}));

const mockDiscoverPortfolioPages = jest.fn();
const mockHydratePortfolioOwnedPages = jest.fn();
jest.mock('../meta-portfolio-discovery.service', () => {
    const actual = jest.requireActual('../meta-portfolio-discovery.service');
    return {
        ...actual,
        discoverPortfolioPages: mockDiscoverPortfolioPages,
        hydratePortfolioOwnedPages: mockHydratePortfolioOwnedPages,
    };
});

jest.mock('../meta-user-identity.entity', () => ({ update: jest.fn(), findOrCreate: jest.fn() }));
jest.mock('../../../utils/database/database-setup', () => ({ sequelize: { transaction: jest.fn() } }));
jest.mock('../meta-channel.service', () => ({
    upsertFromOAuth: jest.fn(),
    updateStatus: jest.fn(),
    confirmWebhookActive: jest.fn(),
    disconnect: jest.fn(),
    findByShopAndAsset: jest.fn(),
    stampTokenLifecycle: jest.fn(),
}));

const stateStore = require('../oauth-state.store');
const oauthService = require('../meta-oauth.service');
const config = require('../../../config/config');

const PORTFOLIO_STATE = {
    userId: 'user-xyz',
    shopId: 'shop-abc',
    platform: 'facebook',
    redirectUri: 'https://app.easymod.tech/channels/oauth-callback',
    connectionPath: 'portfolio',
    loginConfigId: '654321',
};

const VALID_SNAPSHOT = {
    tokenStatus: 'VALID',
    businessManagementGranted: true,
    strictPageGrant: { mode: 'ALL', pageIds: new Set(), reason: null },
};

const DISCOVERY_COMPLETE = {
    status: 'COMPLETE',
    reason: null,
    businesses: [
        { id: '111111', name: 'Biz A', pages: [{ id: '333333', name: 'Page A' }], partial: false },
        { id: '222222', name: 'Biz B', pages: [{ id: '444444', name: 'Page B' }], partial: false },
    ],
};

const HYDRATED_ASSET = {
    id: '444444',
    name: 'Page B',
    category: null,
    pictureUrl: null,
    tasks: [],
    connectable: true,
    reason: null,
    eligibilitySource: 'GRANULAR_PERMISSIONS',
    taskAvailability: 'UNAVAILABLE',
    source: 'PORTFOLIO_DISCOVERY',
};

const BASE_PAGE = {
    id: '333333',
    name: 'Page A',
    category: null,
    pictureUrl: null,
    tasks: ['MESSAGING', 'MANAGE'],
    connectable: true,
    reason: null,
};

let savedConfig;

beforeEach(() => {
    jest.clearAllMocks();
    savedConfig = {
        gate: config.metaPortfolioDiscoveryEnabled,
        standard: config.metaLoginConfigId,
        portfolio: config.metaLoginConfigIdPortfolio,
    };
    config.metaPortfolioDiscoveryEnabled = true;
    config.metaLoginConfigId = '123456';
    config.metaLoginConfigIdPortfolio = '654321';
    stateStore.take.mockResolvedValue(PORTFOLIO_STATE);
    mockListManagedAssets.mockResolvedValue([]);
    mockGetPilotFeatures.mockResolvedValue({
        metaPortfolioDiscovery: true,
        metaPagePostReference: true,
    });
    mockGetPortfolioGrantSnapshot.mockResolvedValue(VALID_SNAPSHOT);
    mockDiscoverPortfolioPages.mockResolvedValue(DISCOVERY_COMPLETE);
    mockHydratePortfolioOwnedPages.mockResolvedValue({
        assets: [], attempted: 0, succeeded: 0, failed: 0, skipped: 0, budgetExhausted: false,
    });
});

afterEach(() => {
    config.metaPortfolioDiscoveryEnabled = savedConfig.gate;
    config.metaLoginConfigId = savedConfig.standard;
    config.metaLoginConfigIdPortfolio = savedConfig.portfolio;
});

function callbackPayload() {
    const call = stateStore.put.mock.calls.find(([key]) => key.startsWith('callback:shop-abc:facebook:'));
    return call ? call[1] : null;
}

describe('handleCallback — portfolio re-check (stored loginConfigId is audit binding, NOT authorization)', () => {
    test('gate flipped OFF since initiate ⇒ UNAVAILABLE/PORTFOLIO_CONFIG_UNAVAILABLE, zero discovery calls', async () => {
        config.metaPortfolioDiscoveryEnabled = false;

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(result.portfolioDiscovery).toEqual({ status: 'UNAVAILABLE', reason: 'PORTFOLIO_CONFIG_UNAVAILABLE' });
        expect(result.portfolios).toEqual([]);
        expect(callbackPayload().portfolioDiscovery).toEqual({ status: 'UNAVAILABLE', reason: 'PORTFOLIO_CONFIG_UNAVAILABLE' });
        expect(callbackPayload().portfolios).toEqual([]);
        expect(mockGetPortfolioGrantSnapshot).not.toHaveBeenCalled();
        expect(mockDiscoverPortfolioPages).not.toHaveBeenCalled();
        expect(mockHydratePortfolioOwnedPages).not.toHaveBeenCalled();
    });

    test.each([
        ['missing', null],
        ['invalid', '12345'],
        ['identical to the standard config', '123456'],
    ])('gate ON but portfolio config %s at callback time ⇒ UNAVAILABLE/PORTFOLIO_CONFIG_UNAVAILABLE, zero discovery calls', async (_label, value) => {
        config.metaLoginConfigIdPortfolio = value;

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(result.portfolioDiscovery).toEqual({ status: 'UNAVAILABLE', reason: 'PORTFOLIO_CONFIG_UNAVAILABLE' });
        expect(mockGetPortfolioGrantSnapshot).not.toHaveBeenCalled();
        expect(mockDiscoverPortfolioPages).not.toHaveBeenCalled();
    });

    test('ordinary results are preserved when the portfolio pass is unavailable', async () => {
        config.metaPortfolioDiscoveryEnabled = false;
        mockListManagedAssets.mockResolvedValue([BASE_PAGE]);

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(result.pages).toEqual([expect.objectContaining({ id: '333333' })]);
        expect(result.tempToken).toMatch(/^[a-f0-9]{64}$/);
    });

    test('a shop removed from the allowlist at callback time fails closed without discovery calls', async () => {
        mockGetPilotFeatures.mockResolvedValue({ metaPortfolioDiscovery: false });
        mockListManagedAssets.mockResolvedValue([BASE_PAGE]);

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(mockGetPilotFeatures).toHaveBeenCalledWith('shop-abc');
        expect(result.portfolioDiscovery).toEqual({ status: 'UNAVAILABLE', reason: 'PORTFOLIO_CONFIG_UNAVAILABLE' });
        expect(result.portfolios).toEqual([]);
        expect(mockGetPortfolioGrantSnapshot).not.toHaveBeenCalled();
        expect(mockDiscoverPortfolioPages).not.toHaveBeenCalled();
        expect(result.pages).toEqual([expect.objectContaining({ id: '333333' })]);
    });
});

describe('handleCallback — grant gate (debug_token proof required)', () => {
    test('missing business_management grant on a VALID token ⇒ DENIED/PORTFOLIO_PERMISSION_MISSING with ZERO business Graph calls (§5.2.1)', async () => {
        mockGetPortfolioGrantSnapshot.mockResolvedValue({ ...VALID_SNAPSHOT, businessManagementGranted: false });

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(result.portfolioDiscovery).toEqual({ status: 'DENIED', reason: 'PORTFOLIO_PERMISSION_MISSING' });
        expect(result.portfolios).toEqual([]);
        expect(mockDiscoverPortfolioPages).not.toHaveBeenCalled();
        expect(mockHydratePortfolioOwnedPages).not.toHaveBeenCalled();
        expect(mockHydrateStrictGrantedPage).not.toHaveBeenCalled();
    });

    test('revoked token snapshot (is_valid:false / 190 / 463) ⇒ UNAVAILABLE/READ_FAILED fail-closed, zero discovery calls', async () => {
        mockGetPortfolioGrantSnapshot.mockResolvedValue({
            tokenStatus: 'INVALID',
            businessManagementGranted: false,
            strictPageGrant: { mode: 'UNKNOWN', pageIds: new Set(), reason: 'STRICT_PROBE_TOKEN_INVALID' },
        });

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(result.portfolioDiscovery).toEqual({ status: 'UNAVAILABLE', reason: 'PORTFOLIO_READ_FAILED' });
        expect(result.portfolios).toEqual([]);
        expect(mockDiscoverPortfolioPages).not.toHaveBeenCalled();
    });

    test('technically unavailable grant probe ⇒ UNAVAILABLE/PORTFOLIO_READ_FAILED (never a guessed grant)', async () => {
        mockGetPortfolioGrantSnapshot.mockResolvedValue({
            tokenStatus: 'UNKNOWN',
            businessManagementGranted: false,
            strictPageGrant: { mode: 'UNKNOWN', pageIds: new Set(), reason: 'DEBUG_TOKEN_UNAVAILABLE' },
        });

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(result.portfolioDiscovery).toEqual({ status: 'UNAVAILABLE', reason: 'PORTFOLIO_READ_FAILED' });
        expect(mockDiscoverPortfolioPages).not.toHaveBeenCalled();
    });
});

describe('handleCallback — discovery wiring and sanitized retention', () => {
    test('gate + grant ⇒ discovery runs with the snapshot; payload gains sanitized portfolios + portfolioDiscovery', async () => {
        mockListManagedAssets.mockResolvedValue([BASE_PAGE]);
        mockHydratePortfolioOwnedPages.mockResolvedValue({
            assets: [HYDRATED_ASSET], attempted: 1, succeeded: 1, failed: 0, skipped: 1, budgetExhausted: false,
        });

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(mockGetPortfolioGrantSnapshot).toHaveBeenCalledWith(expect.objectContaining({ userToken: USER_TOKEN }));
        const grantProbeOptions = mockGetPortfolioGrantSnapshot.mock.calls[0][0];
        expect(grantProbeOptions.timeoutMs).toBeGreaterThan(0);
        expect(grantProbeOptions.timeoutMs).toBeLessThanOrEqual(10_000);
        expect(mockDiscoverPortfolioPages).toHaveBeenCalledWith(USER_TOKEN, expect.objectContaining({
            grantSnapshot: VALID_SNAPSHOT,
        }));
        expect(mockHydratePortfolioOwnedPages).toHaveBeenCalledWith(expect.objectContaining({
            userToken: USER_TOKEN,
            strictPageGrant: VALID_SNAPSHOT.strictPageGrant,
            basePages: [expect.objectContaining({ id: '333333' })],
        }));

        const expectedMappings = [
            { businessId: '111111', businessName: 'Biz A', pages: [{ id: '333333', name: 'Page A' }] },
            { businessId: '222222', businessName: 'Biz B', pages: [{ id: '444444', name: 'Page B' }] },
        ];
        expect(result.portfolios).toEqual(expectedMappings);
        expect(result.portfolioDiscovery).toEqual({ status: 'COMPLETE', reason: null });

        const payload = callbackPayload();
        expect(payload.portfolios).toEqual(expectedMappings);
        expect(payload.portfolioDiscovery).toEqual({ status: 'COMPLETE', reason: null });
        // Hydrated portfolio Page joins the server-side authorized set with
        // verified provenance; the base Page is untouched.
        expect(payload.pages).toEqual([
            expect.objectContaining({ id: '333333', connectable: true }),
            expect.objectContaining({
                id: '444444',
                connectable: true,
                eligibilitySource: 'GRANULAR_PERMISSIONS',
                taskAvailability: 'UNAVAILABLE',
                source: 'PORTFOLIO_DISCOVERY',
            }),
        ]);
        expect(result.pages.map((p) => p.id)).toEqual(['333333', '444444']);
        // The callback never mints credentials itself — hydration goes through
        // the existing provider mechanism inside the discovery service.
        expect(mockHydrateStrictGrantedPage).not.toHaveBeenCalled();
    });

    test('PARTIAL discovery is recorded honestly and never becomes a no-Pages claim', async () => {
        mockDiscoverPortfolioPages.mockResolvedValue({
            status: 'PARTIAL',
            reason: 'PORTFOLIO_READ_FAILED',
            businesses: [
                { id: '111111', name: 'Biz A', pages: [{ id: '333333', name: 'Page A' }], partial: false },
                { id: '222222', name: 'Biz B', pages: [], partial: true },
            ],
        });

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(result.portfolioDiscovery).toEqual({ status: 'PARTIAL', reason: 'PORTFOLIO_READ_FAILED' });
        expect(result.portfolios[0].pages).toEqual([{ id: '333333', name: 'Page A' }]);
        expect(result.portfolioDiscovery.reason).not.toBe('PORTFOLIO_NO_OWNED_PAGES');
        expect(result.portfolioDiscovery.reason).not.toBe('PORTFOLIO_NO_BUSINESSES');
    });

    test('hydration budget exhaustion downgrades an otherwise COMPLETE pass to PARTIAL/DISCOVERY_PARTIAL', async () => {
        mockHydratePortfolioOwnedPages.mockResolvedValue({
            assets: [], attempted: 2, succeeded: 0, failed: 0, skipped: 0, budgetExhausted: true,
        });

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(result.portfolioDiscovery).toEqual({ status: 'PARTIAL', reason: 'PORTFOLIO_DISCOVERY_PARTIAL' });
    });

    test('minimal hydration failure downgrades COMPLETE and retains a non-connectable Page', async () => {
        mockHydratePortfolioOwnedPages.mockResolvedValue({
            assets: [],
            unconnectable: [{
                id: '333333',
                name: 'Page A',
                connectable: false,
                reason: 'AUTHORIZED_PAGE_HYDRATION_FAILED',
                source: 'PORTFOLIO_DISCOVERY',
            }],
            attempted: 1,
            succeeded: 0,
            failed: 1,
            skipped: 0,
            budgetExhausted: false,
        });

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(result.portfolioDiscovery).toEqual({ status: 'PARTIAL', reason: 'PORTFOLIO_READ_FAILED' });
        expect(result.pages).toEqual([expect.objectContaining({
            id: '333333',
            connectable: false,
            reason: 'AUTHORIZED_PAGE_HYDRATION_FAILED',
        })]);
    });

    test('an unexpected portfolio failure never destroys the ordinary callback result', async () => {
        mockListManagedAssets.mockResolvedValue([BASE_PAGE]);
        mockDiscoverPortfolioPages.mockRejectedValue(new Error(`boom ${USER_TOKEN} ${PAGING_URL_SENTINEL}`));
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        try {
            const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');
            expect(result.pages).toEqual([expect.objectContaining({ id: '333333' })]);
            expect(result.portfolioDiscovery).toEqual({ status: 'UNAVAILABLE', reason: 'PORTFOLIO_READ_FAILED' });
            expect(result.portfolios).toEqual([]);
            const serializedLogs = JSON.stringify([...warnSpy.mock.calls, ...logSpy.mock.calls]);
            expect(serializedLogs).not.toContain(USER_TOKEN);
            expect(serializedLogs).not.toContain(PAGING_URL_SENTINEL);
        } finally {
            warnSpy.mockRestore();
            logSpy.mockRestore();
        }
    });

    test('emitted status/reason always stay inside the §5.2.1 whitelists (unexpected values collapse)', async () => {
        mockDiscoverPortfolioPages.mockResolvedValue({
            status: 'WEIRD',
            reason: 'raw Graph string',
            businesses: [{ id: '111111', name: 'Biz', pages: [], partial: false }],
        });

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(['COMPLETE', 'PARTIAL', 'UNAVAILABLE', 'DENIED']).toContain(result.portfolioDiscovery.status);
        expect(result.portfolioDiscovery.status).toBe('UNAVAILABLE');
        expect(result.portfolioDiscovery.reason).toBe('PORTFOLIO_READ_FAILED');
    });

    test.each([
        ['COMPLETE with a failure reason', 'COMPLETE', 'PORTFOLIO_READ_FAILED'],
        ['DENIED with a non-permission reason', 'DENIED', 'PORTFOLIO_READ_FAILED'],
        ['UNAVAILABLE with the DENIED-only reason', 'UNAVAILABLE', 'PORTFOLIO_PERMISSION_MISSING'],
        ['PARTIAL with an empty-collection reason', 'PARTIAL', 'PORTFOLIO_NO_OWNED_PAGES'],
    ])('a whitelisted but mispaired status/reason (%s) collapses to UNAVAILABLE/READ_FAILED (§5.2.1 matrix)', async (_label, status, reason) => {
        mockDiscoverPortfolioPages.mockResolvedValue({
            status,
            reason,
            businesses: [{ id: '111111', name: 'Biz', pages: [], partial: false }],
        });

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(result.portfolioDiscovery).toEqual({ status: 'UNAVAILABLE', reason: 'PORTFOLIO_READ_FAILED' });
        expect(result.portfolios).toEqual([]);
    });
});

describe('handleCallback — token retention (redaction sentinel)', () => {
    test('the raw user token and paging URLs appear nowhere in the payload, response or logs', async () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            mockListManagedAssets.mockResolvedValue([BASE_PAGE]);
            mockHydratePortfolioOwnedPages.mockResolvedValue({
                assets: [HYDRATED_ASSET], attempted: 1, succeeded: 1, failed: 0, skipped: 1, budgetExhausted: false,
            });

            const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

            const payload = callbackPayload();
            const surfaces = [
                JSON.stringify(result),
                JSON.stringify(payload),
                JSON.stringify([...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]),
            ];
            for (const surface of surfaces) {
                expect(surface).not.toContain(USER_TOKEN);
                expect(surface).not.toContain(PAGING_URL_SENTINEL);
            }
            expect(payload).not.toHaveProperty('userToken');
            // Informational-only expiry is retained; no durable token storage.
            expect(payload.userTokenExpiresAtMs).toBe(new Date('2027-02-01T00:00:00.000Z').getTime());
            expect(result.tempToken).toMatch(/^[a-f0-9]{64}$/);
            expect(result.tempToken).not.toBe(USER_TOKEN);
            // Exactly ONE callback payload entry — no continuation store, no
            // second token-bearing entry.
            expect(stateStore.put.mock.calls.filter(([key]) => key.startsWith('callback:'))).toHaveLength(1);
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });
});

describe('M2-01 — standard-path callback makes ZERO new provider/discovery calls (path-scoped absence pin)', () => {
    test.each([
        ['legacy state without connectionPath', {
            userId: 'user-xyz', shopId: 'shop-abc', platform: 'facebook',
            redirectUri: 'https://app.easymod.tech/channels/oauth-callback',
        }],
        ['explicit ordinary path', { ...PORTFOLIO_STATE, connectionPath: 'ordinary', loginConfigId: '123456' }],
    ])('%s: no grant probe, no discovery, no portfolio keys in payload or response', async (_label, stored) => {
        stateStore.take.mockResolvedValue(stored);
        // Gate ON with a valid portfolio config — the ordinary path must STILL
        // make zero new calls (the path, not the gate, is the trigger).
        mockListManagedAssets.mockResolvedValue([BASE_PAGE]);

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(mockGetPortfolioGrantSnapshot).not.toHaveBeenCalled();
        expect(mockDiscoverPortfolioPages).not.toHaveBeenCalled();
        expect(mockHydratePortfolioOwnedPages).not.toHaveBeenCalled();
        expect(mockHydrateStrictGrantedPage).not.toHaveBeenCalled();
        expect(mockExchangeCode).toHaveBeenCalledTimes(1);
        expect(mockListManagedAssets).toHaveBeenCalledTimes(1);
        expect(mockGetOAuthIdentity).toHaveBeenCalledTimes(1);

        const payload = callbackPayload();
        expect(payload).not.toHaveProperty('portfolios');
        expect(payload).not.toHaveProperty('portfolioDiscovery');
        expect(result).not.toHaveProperty('portfolios');
        expect(result).not.toHaveProperty('portfolioDiscovery');
        expect(result.pages).toEqual([expect.objectContaining({ id: '333333' })]);
    });
});
