'use strict';

/**
 * Offline synthetic fail-closed tests for Meta OAuth state/origin/tenant
 * binding. These mirror the isolated TestApp constraints without any live
 * Meta credentials or provider network calls:
 *   - stale/expired state (take -> null) fails 400 before any provider call;
 *   - replayed state (single-use) fails 400 on the second attempt before any
 *     provider call and never creates a second continuation;
 *   - tenant/user mismatch fails 403 before any provider call;
 *   - the code exchange uses the exact redirect URI bound in server-side
 *     state, not a changed live config value.
 */

const mockTake = jest.fn();
const mockPut = jest.fn();
const mockGet = jest.fn();

jest.mock('../oauth-state.store', () => ({
    put: (...a) => mockPut(...a),
    get: (...a) => mockGet(...a),
    take: (...a) => mockTake(...a),
    TTL_SECONDS: 900,
}));

const mockExchangeCode = jest.fn().mockResolvedValue({ userToken: 'FAKE_TEST_USER_TOKEN' });
const mockListManagedAssets = jest.fn().mockResolvedValue([]);
const mockGetOAuthIdentity = jest.fn().mockResolvedValue({ appScopedUserId: 'app-user-1', pageScopedIdentities: [] });

jest.mock('../provider.registry', () => ({
    getProvider: () => ({
        buildAuthUrl: jest.fn(),
        exchangeCode: (...a) => mockExchangeCode(...a),
        listManagedAssets: (...a) => mockListManagedAssets(...a),
        getOAuthIdentity: (...a) => mockGetOAuthIdentity(...a),
        subscribeWebhook: jest.fn(),
        verifyWebhookSubscription: jest.fn(),
    }),
}));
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
jest.mock('../meta-portfolio-discovery.service', () => {
    const actual = jest.requireActual('../meta-portfolio-discovery.service');
    return {
        ...actual,
        discoverPortfolioPages: jest.fn(),
        hydratePortfolioOwnedPages: jest.fn(),
    };
});
jest.mock('../../../utils/structured-logger', () => ({
    createLogger: jest.fn(() => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() })),
}));

const oauthService = require('../meta-oauth.service');
const config = require('../../../config/config');

const baseState = (overrides = {}) => ({
    userId: 'user-xyz',
    shopId: 'shop-abc',
    platform: 'facebook',
    redirectUri: 'https://testapp-web.example.test/channels/oauth-callback',
    ...overrides,
});

beforeEach(() => {
    jest.clearAllMocks();
    mockExchangeCode.mockResolvedValue({ userToken: 'FAKE_TEST_USER_TOKEN' });
    mockListManagedAssets.mockResolvedValue([]);
    mockGetOAuthIdentity.mockResolvedValue({ appScopedUserId: 'app-user-1', pageScopedIdentities: [] });
    mockPut.mockResolvedValue(undefined);
});

describe('Meta TestApp synthetic fail-closed OAuth flow', () => {
    test('stale or expired state fails 400 before any provider call', async () => {
        mockTake.mockResolvedValueOnce(null);

        const err = await oauthService.handleCallback('auth-code', 'stale-state', 'user-xyz', 'shop-abc')
            .then(() => null, (e) => e);

        expect(err).toMatchObject({ status: 400 });
        expect(mockExchangeCode).not.toHaveBeenCalled();
        expect(mockListManagedAssets).not.toHaveBeenCalled();
        expect(mockGetOAuthIdentity).not.toHaveBeenCalled();
        expect(mockPut).not.toHaveBeenCalled();
    });

    test('replayed single-use state fails 400 before a second provider exchange', async () => {
        mockTake
            .mockResolvedValueOnce(baseState())
            .mockResolvedValueOnce(null);

        const first = await oauthService.handleCallback('auth-code', 'state-1', 'user-xyz', 'shop-abc');
        expect(first.pages).toEqual([]);
        expect(first.tempToken).toMatch(/^[a-f0-9]{64}$/);
        expect(mockExchangeCode).toHaveBeenCalledTimes(1);
        expect(mockListManagedAssets).toHaveBeenCalledTimes(1);
        expect(mockGetOAuthIdentity).toHaveBeenCalledTimes(1);
        expect(mockPut).toHaveBeenCalledTimes(1);

        const replay = await oauthService.handleCallback('auth-code', 'state-1', 'user-xyz', 'shop-abc')
            .then(() => null, (e) => e);
        expect(replay).toMatchObject({ status: 400 });
        expect(mockExchangeCode).toHaveBeenCalledTimes(1);
        expect(mockListManagedAssets).toHaveBeenCalledTimes(1);
        expect(mockGetOAuthIdentity).toHaveBeenCalledTimes(1);
        expect(mockPut).toHaveBeenCalledTimes(1);
    });

    test('tenant mismatch fails 403 before any provider call and burns the state', async () => {
        mockTake.mockResolvedValueOnce(baseState({ shopId: 'other-shop' }));

        const err = await oauthService.handleCallback('auth-code', 'state-tenant', 'user-xyz', 'shop-abc')
            .then(() => null, (e) => e);

        expect(err).toMatchObject({ status: 403 });
        expect(mockTake).toHaveBeenCalledWith('state-tenant');
        expect(mockExchangeCode).not.toHaveBeenCalled();
        expect(mockListManagedAssets).not.toHaveBeenCalled();
        expect(mockGetOAuthIdentity).not.toHaveBeenCalled();
        expect(mockPut).not.toHaveBeenCalled();
    });

    test('user mismatch fails 403 before any provider call and never mints a continuation', async () => {
        mockTake.mockResolvedValueOnce(baseState({ userId: 'other-user' }));

        const err = await oauthService.handleCallback('auth-code', 'state-user', 'user-xyz', 'shop-abc')
            .then(() => null, (e) => e);

        expect(err).toMatchObject({ status: 403 });
        expect(mockExchangeCode).not.toHaveBeenCalled();
        expect(mockListManagedAssets).not.toHaveBeenCalled();
        expect(mockGetOAuthIdentity).not.toHaveBeenCalled();
        expect(mockPut).not.toHaveBeenCalled();
    });

    test('code exchange uses the exact redirect URI bound in state, not a mutated live config', async () => {
        const saved = config.metaOAuthRedirectUri;
        config.metaOAuthRedirectUri = 'https://changed-origin.example.test/channels/oauth-callback';
        try {
            mockTake.mockResolvedValueOnce(baseState());

            await oauthService.handleCallback('auth-code', 'state-origin', 'user-xyz', 'shop-abc');

            expect(mockExchangeCode).toHaveBeenCalledWith({
                code: 'auth-code',
                redirectUri: 'https://testapp-web.example.test/channels/oauth-callback',
            });
        } finally {
            config.metaOAuthRedirectUri = saved;
        }
    });
});
