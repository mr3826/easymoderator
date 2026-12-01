'use strict';

/**
 * Service-level contract for the 2026-12-01 activation fixes:
 *  - empty picker returns a sanitized discoveryReason + correlation supportRef
 *  - the long-lived user-token expiry becomes the Page token ceiling, so
 *    token_expires_at is populated and the refresh sweep can see the channel
 *    (all production rows had NULL — connected Pages would silently die ~60d)
 */

jest.mock('../oauth-state.store', () => ({
    put: jest.fn().mockResolvedValue(undefined),
    get: jest.fn(),
    take: jest.fn().mockResolvedValue({
        userId: 'user-xyz',
        shopId: 'shop-abc',
        platform: 'facebook',
        redirectUri: 'https://app.easymod.tech/channels/oauth-callback',
    }),
    TTL_SECONDS: 900,
}));

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const mockExchangeCode = jest.fn();
const mockListManagedAssets = jest.fn();
const mockGetOAuthIdentity = jest.fn();
const mockSubscribeWebhook = jest.fn().mockResolvedValue(undefined);
const mockVerifyWebhookSubscription = jest.fn().mockResolvedValue({ ok: true, fields: ['messages'] });

jest.mock('../provider.registry', () => ({
    getProvider: () => ({
        buildAuthUrl: jest.fn().mockResolvedValue('https://example/dialog?state=x'),
        exchangeCode: mockExchangeCode,
        listManagedAssets: mockListManagedAssets,
        getOAuthIdentity: mockGetOAuthIdentity,
        subscribeWebhook: mockSubscribeWebhook,
        verifyWebhookSubscription: mockVerifyWebhookSubscription,
    }),
}));

jest.mock('../meta-user-identity.entity', () => ({
    update: jest.fn().mockResolvedValue([1]),
    findOrCreate: jest.fn().mockResolvedValue([{ update: jest.fn().mockResolvedValue({}) }]),
}));
jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: { transaction: jest.fn(async (cb) => cb({})) },
}));

const mockUpsertFromOAuth = jest.fn();
jest.mock('../meta-channel.service', () => ({
    upsertFromOAuth: mockUpsertFromOAuth,
    updateStatus: jest.fn().mockResolvedValue({}),
    confirmWebhookActive: jest.fn().mockResolvedValue({ id: 'chan-1', toJSON: () => ({ id: 'chan-1' }) }),
    disconnect: jest.fn().mockResolvedValue({}),
    findByShopAndAsset: jest.fn(),
}));

const stateStore = require('../oauth-state.store');
const oauthService = require('../meta-oauth.service');

describe('handleCallback discovery contract', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        stateStore.take.mockResolvedValue({
            userId: 'user-xyz',
            shopId: 'shop-abc',
            platform: 'facebook',
            redirectUri: 'https://app.easymod.tech/channels/oauth-callback',
        });
    });

    test('empty picker returns a sanitized discoveryReason and a request-scoped supportRef', async () => {
        mockExchangeCode.mockResolvedValue({ userToken: 'user-tok', expiresAt: new Date(Date.now() + 3600_000) });
        mockGetOAuthIdentity.mockResolvedValue({ appScopedUserId: 'app-1', pageScopedIdentities: [] });
        mockListManagedAssets.mockImplementation(async ({ discoveryMeta }) => {
            discoveryMeta.failureReason = 'AUTHORIZED_PAGE_HYDRATION_FAILED';
            return [];
        });

        const result = await oauthService.handleCallback('code', 'state', 'user-xyz', 'shop-abc', REQUEST_ID);

        expect(result.pages).toEqual([]);
        expect(result.discoveryReason).toBe('AUTHORIZED_PAGE_HYDRATION_FAILED');
        expect(result.supportRef).toBe(REQUEST_ID);
        expect(result).not.toHaveProperty('userToken');
    });

    test('a non-uppercase provider reason collapses to AUTHORIZATION_INCONCLUSIVE (no raw leak)', async () => {
        mockExchangeCode.mockResolvedValue({ userToken: 'user-tok', expiresAt: null });
        mockGetOAuthIdentity.mockResolvedValue({ appScopedUserId: 'app-1', pageScopedIdentities: [] });
        mockListManagedAssets.mockImplementation(async ({ discoveryMeta }) => {
            discoveryMeta.failureReason = 'graph said: access_token=SECRET is invalid';
            return [];
        });

        const result = await oauthService.handleCallback('code', 'state', 'user-xyz', 'shop-abc', REQUEST_ID);
        expect(result.discoveryReason).toBe('AUTHORIZATION_INCONCLUSIVE');
        expect(JSON.stringify(result)).not.toContain('SECRET');
    });

    test('a successful picker carries no discoveryReason and stores the token ceiling', async () => {
        const expiry = new Date(Date.now() + 5184000_000);
        mockExchangeCode.mockResolvedValue({ userToken: 'user-tok', expiresAt: expiry });
        mockGetOAuthIdentity.mockResolvedValue({ appScopedUserId: 'app-1', pageScopedIdentities: [] });
        mockListManagedAssets.mockResolvedValue([{ id: 'P1', name: 'Page', connectable: true, tasks: ['MESSAGING'] }]);

        const result = await oauthService.handleCallback('code', 'state', 'user-xyz', 'shop-abc', REQUEST_ID);
        expect(result.discoveryReason).toBeNull();
        expect(result.supportRef).toBeNull();

        const payload = stateStore.put.mock.calls.find(([key]) => key.startsWith('callback:'))[1];
        expect(payload.userTokenExpiresAtMs).toBe(expiry.getTime());
    });
});

describe('connectPage Page-token expiry contract', () => {
    const SHOP_ID = 'shop-abc';
    const USER_ID = 'user-xyz';
    const ASSET_ID = 'P1';
    const CEILING = Date.now() + 10 * 24 * 3600 * 1000;

    beforeEach(() => {
        jest.clearAllMocks();
        mockUpsertFromOAuth.mockResolvedValue({ id: 'chan-1', toJSON: () => ({ id: 'chan-1' }) });
        stateStore.get.mockResolvedValue({
            platform: 'facebook',
            pages: [{ id: ASSET_ID, name: 'Stored', tasks: ['MESSAGING', 'MANAGE'], connectable: true, reason: null }],
            metaIdentity: { appScopedUserId: 'app-1', pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'ps-1' }] },
            userId: USER_ID,
            shopId: SHOP_ID,
            userTokenExpiresAtMs: CEILING,
            pageCredentials: { [ASSET_ID]: { pageId: ASSET_ID, token: 'PAGE_TOKEN', expiresAt: null } },
        });
    });

    // Reversal pin (Task 2 review): long-lived Page tokens have NO scheduled
    // expiry per current Meta docs, and populating token_expires_at exposes
    // the channel to the refresh job's any-failure → TOKEN_EXPIRED + webhook
    // stamp clear path. The user-token expiry in the payload must NOT be
    // substituted as the Page credential's expiry.
    test('connectPage stores tokenExpiresAt NULL, never the user-token expiry', async () => {
        await oauthService.connectPage(ASSET_ID, 'My Page', 'temp', USER_ID, SHOP_ID, 'facebook');

        const arg = mockUpsertFromOAuth.mock.calls[0][0];
        expect(arg.tokenExpiresAt).toBeNull();
    });
});
