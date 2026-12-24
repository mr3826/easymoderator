'use strict';

// Mock the OAuth state store so tests don't need a real Redis instance.
jest.mock('../oauth-state.store', () => ({
    put:  jest.fn().mockResolvedValue(undefined),
    get:  jest.fn(),
    take: jest.fn().mockResolvedValue({
        userId: 'user-xyz',
        shopId: 'shop-abc',
        platform: 'facebook',
        redirectUri: 'https://app.easymod.tech/channels/oauth-callback',
    }),
    TTL_SECONDS: 900,
}));

// Capture the scopes passed into buildAuthUrl by stubbing the provider registry.
const mockBuildAuthUrl = jest.fn().mockResolvedValue('https://www.facebook.com/v22.0/dialog/oauth?scope=stub');
const mockSubscribeWebhook = jest.fn().mockResolvedValue(undefined);
const mockVerifyWebhookSubscription = jest.fn();
const mockProbeWebhookFields = jest.fn().mockResolvedValue({ ok: true, code: 'SUBSCRIBED', coreMessagesIntact: true, subscribedFields: ['messages', 'message_echoes'], addedFields: ['message_echoes'] });
const mockExchangeCode = jest.fn().mockResolvedValue({ userToken: 'user-tok' });
const mockListManagedAssets = jest.fn().mockResolvedValue([]);
const mockGetOAuthIdentity = jest.fn().mockResolvedValue({
    appScopedUserId: 'app-user-1',
    pageScopedIdentities: [{ pageId: 'PAGE_42', pageScopedUserId: 'psid-1' }],
});
const PAGE_TOKEN_SENTINEL = 'PAGE_SECRET_SENTINEL_42';
const PAGE_TOKEN_A = 'PAGE_SECRET_SENTINEL_A';
const PAGE_TOKEN_B = 'PAGE_SECRET_SENTINEL_B';
// FU-4 lifecycle probe stub: default = provider says non-expiring (no stamp).
const mockInspectLifecycle = jest.fn().mockResolvedValue({ ok: true, valid: true, expiresAt: null });

jest.mock('../provider.registry', () => ({
    getProvider: () => ({
        buildAuthUrl: mockBuildAuthUrl,
        exchangeCode: mockExchangeCode,
        listManagedAssets: mockListManagedAssets,
        getOAuthIdentity: mockGetOAuthIdentity,
        subscribeWebhook: mockSubscribeWebhook,
        verifyWebhookSubscription: mockVerifyWebhookSubscription,
        probeInteractionWebhookFields: mockProbeWebhookFields,
        inspectPageTokenLifecycle: mockInspectLifecycle,
    }),
}));

const mockIdentityUpdate = jest.fn().mockResolvedValue(undefined);
const mockIdentityRetire = jest.fn().mockResolvedValue([1]);
const mockIdentityFindOrCreate = jest.fn().mockResolvedValue([
    { update: mockIdentityUpdate },
]);
jest.mock('../meta-user-identity.entity', () => ({
    update: mockIdentityRetire,
    findOrCreate: mockIdentityFindOrCreate,
}));
jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: {
        transaction: jest.fn(async (callback) => callback({ id: 'identity-tx' })),
    },
}));

const mockGetPilotFeatures = jest.fn().mockResolvedValue({
    metaPortfolioDiscovery: true,
    metaPagePostReference: true,
});
jest.mock('../../pilot-features/pilot-features.service', () => ({
    getPilotFeatures: (...args) => mockGetPilotFeatures(...args),
}));

const mockUpsertFromOAuth = jest.fn();
const mockUpdateStatus = jest.fn().mockResolvedValue({});
const mockConfirmWebhookActive = jest.fn();
const mockDisconnect = jest.fn().mockResolvedValue({});
const mockFindByShopAndAsset = jest.fn();
const mockStampTokenLifecycle = jest.fn().mockResolvedValue({});

jest.mock('../meta-channel.service', () => ({
    upsertFromOAuth: mockUpsertFromOAuth,
    updateStatus: mockUpdateStatus,
    confirmWebhookActive: mockConfirmWebhookActive,
    disconnect: mockDisconnect,
    findByShopAndAsset: mockFindByShopAndAsset,
    stampTokenLifecycle: mockStampTokenLifecycle,
}));

const stateStore = require('../oauth-state.store');
const oauthService = require('../meta-oauth.service');

describe('initiateOAuth (facebook) permission surface', () => {
    beforeEach(() => jest.clearAllMocks());

    // Under Facebook Login for Business the Meta Login Configuration owns the
    // permission set, so the service must not negotiate permissions at all.
    // It still passes an empty `scopes` to keep the ChannelProvider contract;
    // what matters is that it never populates it. See
    // docs/incidents/2026-09-22-meta-login-unavailable.md.
    // M02 Task 4 path-scoping note: this absence pin covers the STANDARD
    // initiate surface — no runtime scope negotiation on ANY path (the
    // portfolio consent rides a distinct server-resolved config_id, pinned
    // in the connectionPath describe below). Portfolio business-edge reads
    // happen only in the callback under gate + proven grant, never here.
    // Never delete this pin.
    test('requests no runtime permissions and never injects business_management or Instagram', async () => {
        await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook');
        const { scopes } = mockBuildAuthUrl.mock.calls[0][0];

        expect(scopes).toEqual([]);
        expect(scopes).not.toContain('business_management');
        expect(scopes).not.toContain('instagram_basic');
        expect(scopes).not.toContain('instagram_manage_messages');
        expect(scopes).not.toContain('instagram_manage_comments');
    });

    // The provider owns config_id; the service must not invent one or reach
    // around the provider to build its own authorization URL.
    test('delegates the authorization URL to the provider and returns it unchanged', async () => {
        mockBuildAuthUrl.mockResolvedValueOnce('https://www.facebook.com/v22.0/dialog/oauth?config_id=stub');
        const result = await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook');

        expect(mockBuildAuthUrl).toHaveBeenCalledTimes(1);
        expect(result.redirectUrl).toBe('https://www.facebook.com/v22.0/dialog/oauth?config_id=stub');
    });

    // A provider that fails closed on a missing configuration must surface as a
    // failed initiation, not as a half-built dialog or a swallowed error.
    test('propagates a fail-closed provider error instead of returning a URL', async () => {
        mockBuildAuthUrl.mockRejectedValueOnce(
            Object.assign(new Error('Facebook login is not configured.'), {
                status: 500,
                code: 'META_LOGIN_CONFIG_ID_INVALID',
            }),
        );

        await expect(oauthService.initiateOAuth('user-1', 'shop-1', 'facebook'))
            .rejects.toMatchObject({ code: 'META_LOGIN_CONFIG_ID_INVALID' });
    });

    test('builds an OAuth redirect URL + facebook-prefixed state', async () => {
        const result = await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook');
        expect(result.redirectUrl).toBeTruthy();
        expect(result.state).toMatch(/^facebook:/);
    });

    test('stores a reconnect target in the server-side OAuth state', async () => {
        await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook', {
            targetChannelId: 'channel-1',
            targetAssetId: 'PAGE_1',
        });

        expect(stateStore.put).toHaveBeenCalledWith(
            expect.stringMatching(/^facebook:/),
            expect.objectContaining({
                reconnectChannelId: 'channel-1',
                reconnectAssetId: 'PAGE_1',
            }),
        );
    });
});

describe('initiateOAuth state binding', () => {
    const config = require('../../../config/config');
    const REDIRECT = 'https://app.easymod.tech/channels/oauth-callback';
    let savedRedirect;

    beforeEach(() => {
        jest.clearAllMocks();
        savedRedirect = config.metaOAuthRedirectUri;
        config.metaOAuthRedirectUri = REDIRECT;
    });

    afterEach(() => {
        config.metaOAuthRedirectUri = savedRedirect;
    });

    test('state is platform:shop:user plus a 128-bit hex nonce', async () => {
        const { state } = await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook');
        expect(state).toMatch(/^facebook:shop-1:user-1:[0-9a-f]{32}$/);
    });

    test('draws the nonce from the CSPRNG (crypto.randomBytes, 16 bytes)', async () => {
        // The format and uniqueness tests below would also pass for Math.random().
        const crypto = require('crypto');
        const spy = jest.spyOn(crypto, 'randomBytes');
        try {
            await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook');
            expect(spy).toHaveBeenCalledWith(16);
        } finally {
            spy.mockRestore();
        }
    });

    test('every initiation gets a fresh nonce', async () => {
        const states = new Set();
        for (let i = 0; i < 25; i += 1) {
            const { state } = await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook');
            states.add(state);
        }
        expect(states.size).toBe(25);
    });

    test('returns, stores and dials with the same state value', async () => {
        const { state } = await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook');

        expect(stateStore.put).toHaveBeenCalledWith(
            state,
            expect.objectContaining({ userId: 'user-1', shopId: 'shop-1', platform: 'facebook' }),
        );
        expect(mockBuildAuthUrl.mock.calls[0][0].state).toBe(state);
    });

    test('binds the exact redirect URI into both the stored state and the dialog request', async () => {
        await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook');

        expect(stateStore.put.mock.calls[0][1].redirectUri).toBe(REDIRECT);
        expect(mockBuildAuthUrl.mock.calls[0][0].redirectUri).toBe(REDIRECT);
    });

    test('passes no scopes, leaving the consent request to the provider allowlist', async () => {
        await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook');
        expect(mockBuildAuthUrl.mock.calls[0][0].scopes).toEqual([]);
    });
});

// The 403 paths for a different user, shop or platform are covered by the
// test.each in 'OAuth callback null-state guards'. Only the redirect binding is
// added here. The state store and provider are mocked in this file: single-use
// consumption and TTL are covered by the oauth-state store tests, and note that
// handleCallback consumes the state (take) before it checks who is calling.
describe('OAuth callback redirect URI binding', () => {
    const config = require('../../../config/config');
    let savedRedirect;

    beforeEach(() => {
        jest.clearAllMocks();
        savedRedirect = config.metaOAuthRedirectUri;
    });

    afterEach(() => {
        config.metaOAuthRedirectUri = savedRedirect;
    });

    test('exchanges the code with the redirect URI stored in state, not live config', async () => {
        config.metaOAuthRedirectUri = 'https://changed.example.com/channels/oauth-callback';

        await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(mockExchangeCode).toHaveBeenCalledWith({
            code: 'auth-code',
            redirectUri: 'https://app.easymod.tech/channels/oauth-callback',
        });
    });
});

describe('OAuth callback null-state guards', () => {
    beforeEach(() => jest.clearAllMocks());

    test('handleCallback rejects with status 400 and merchant-safe copy when stateStore.take returns null', async () => {
        stateStore.take.mockResolvedValueOnce(null);

        const err = await oauthService
            .handleCallback('auth-code', 'stale-state', 'user-xyz', 'shop-abc')
            .then(() => null, (e) => e);
        expect(err).toMatchObject({ status: 400 });
        expect(err.message).toContain('sign-in step has expired');
        // Stage 3 terminology guard: engineering vocabulary must not reach the merchant sentence.
        expect(err.message).not.toMatch(/OAuth|token|state/i);
    });

    test('handleCallback returns an opaque callback token without retaining the Meta user token', async () => {
        const pages = [{
            id: 'PAGE_42',
            name: 'My Page',
            category: null,
            pictureUrl: null,
            tasks: ['MESSAGING', 'MANAGE'],
            connectable: true,
            reason: null,
        }];
        mockListManagedAssets.mockResolvedValueOnce(pages);

        const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');

        expect(result.pages).toEqual(pages);
        expect(result.tempToken).toMatch(/^[a-f0-9]{64}$/);
        expect(result.reconnectChannelId).toBeNull();
        expect(result.reconnectAssetId).toBeNull();
        expect(result.tempToken).not.toBe('user-tok');
        expect(stateStore.put).toHaveBeenCalledWith(
            `callback:shop-abc:facebook:${result.tempToken}`,
            expect.objectContaining({
                pages,
                userId: 'user-xyz',
                shopId: 'shop-abc',
                platform: 'facebook',
            }),
        );
        const callbackPayload = stateStore.put.mock.calls[0][1];
        expect(callbackPayload).not.toHaveProperty('userToken');
        expect(mockExchangeCode).toHaveBeenCalledWith({
            code: 'auth-code',
            redirectUri: 'https://app.easymod.tech/channels/oauth-callback',
        });
    });

    test('retains the discovered Page credential server-side without returning or logging it', async () => {
        const pages = [{
            id: 'PAGE_42',
            name: 'My Page',
            category: 'Shopping',
            pictureUrl: null,
            tasks: ['MESSAGING', 'MANAGE'],
            connectable: true,
            reason: null,
            access_token: PAGE_TOKEN_SENTINEL,
        }];
        mockListManagedAssets.mockImplementationOnce(async ({ pageCredentials }) => {
            pageCredentials.PAGE_42 = {
                pageId: 'PAGE_42',
                token: PAGE_TOKEN_SENTINEL,
                expiresAt: null,
            };
            return pages;
        });
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        try {
            const result = await oauthService.handleCallback('auth-code', 'state-ok', 'user-xyz', 'shop-abc');
            const serializedResponse = JSON.stringify(result);
            const serializedLogs = JSON.stringify(logSpy.mock.calls);

            expect(result.pages).toEqual([expect.objectContaining({ id: 'PAGE_42' })]);
            expect(result.pages[0]).not.toHaveProperty('access_token');
            expect(serializedResponse).not.toContain(PAGE_TOKEN_SENTINEL);
            expect(serializedLogs).not.toContain(PAGE_TOKEN_SENTINEL);
            expect(stateStore.put).toHaveBeenCalledWith(
                `callback:shop-abc:facebook:${result.tempToken}`,
                expect.objectContaining({
                    pageCredentials: {
                        PAGE_42: {
                            pageId: 'PAGE_42',
                            token: PAGE_TOKEN_SENTINEL,
                            expiresAt: null,
                        },
                    },
                }),
            );
        } finally {
            logSpy.mockRestore();
        }
    });

    test('carries a reconnect target from OAuth state into the opaque callback payload', async () => {
        stateStore.take.mockResolvedValueOnce({
            userId: 'user-xyz',
            shopId: 'shop-abc',
            platform: 'facebook',
            redirectUri: 'https://app.easymod.tech/channels/oauth-callback',
            reconnectChannelId: 'channel-1',
            reconnectAssetId: 'PAGE_42',
        });

        const result = await oauthService.handleCallback('auth-code', 'state-targeted', 'user-xyz', 'shop-abc');

        expect(result).toEqual(expect.objectContaining({
            reconnectChannelId: 'channel-1',
            reconnectAssetId: 'PAGE_42',
        }));
        expect(stateStore.put).toHaveBeenCalledWith(
            expect.stringMatching(/^callback:shop-abc:facebook:/),
            expect.objectContaining({
                reconnectChannelId: 'channel-1',
                reconnectAssetId: 'PAGE_42',
            }),
        );
    });

    test.each([
        ['different user', { userId: 'user-other', shopId: 'shop-abc', platform: 'facebook' }],
        ['different shop', { userId: 'user-xyz', shopId: 'shop-other', platform: 'facebook' }],
        ['wrong platform', { userId: 'user-xyz', shopId: 'shop-abc', platform: 'instagram' }],
    ])('rejects state bound to a %s before exchanging the code', async (_label, stored) => {
        stateStore.take.mockResolvedValueOnce(stored);
        await expect(
            oauthService.handleCallback('auth-code', 'state-mismatch', 'user-xyz', 'shop-abc'),
        ).rejects.toMatchObject({ status: 403 });
        expect(mockExchangeCode).not.toHaveBeenCalled();
    });
});

describe('connectPage() webhook verify wiring', () => {
    const SHOP_ID = 'shop-abc';
    const USER_ID = 'user-xyz';
    const ASSET_ID = 'PAGE_42';
    const CHANNEL = { id: 'chan-1', toJSON: () => ({ id: 'chan-1', status: 'CONNECTED' }) };

    beforeEach(() => {
        jest.clearAllMocks();
        mockUpsertFromOAuth.mockResolvedValue(CHANNEL);
        mockFindByShopAndAsset.mockResolvedValue(CHANNEL);
        mockConfirmWebhookActive.mockResolvedValue(CHANNEL);
        mockSubscribeWebhook.mockResolvedValue(undefined);
        stateStore.get.mockResolvedValue({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{
                id: ASSET_ID,
                name: 'Stored Page Name',
                tasks: ['MESSAGING', 'MANAGE'],
                connectable: true,
                reason: null,
            }],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {
                [ASSET_ID]: {
                    pageId: ASSET_ID,
                    token: PAGE_TOKEN_SENTINEL,
                    expiresAt: null,
                },
            },
        });
    });

    test.each([
        ['missing', undefined],
        ['non-array', 'MESSAGING'],
        ['non-string entry', ['MESSAGING', 7]],
        ['malformed entry', ['MESSAGING', 'MANAGE!']],
        ['missing subscription task', ['MESSAGING']],
    ])('rejects a %s Page before Meta token exchange or channel upsert', async (_label, tasks) => {
        const page = { id: ASSET_ID, name: 'Stored Page Name', tasks };
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [page],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {
                [ASSET_ID]: {
                    pageId: ASSET_ID,
                    token: PAGE_TOKEN_SENTINEL,
                    expiresAt: null,
                },
            },
        });

        await expect(
            oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook'),
        ).rejects.toMatchObject({
            status: 403,
            code: 'META_PAGE_TASKS_REQUIRED',
        });

        expect(mockUpsertFromOAuth).not.toHaveBeenCalled();
    });

    test('subscribes message_echoes additively when coexistence is enabled', async () => {
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{
                id: ASSET_ID,
                name: 'Stored Page Name',
                tasks: ['messaging', 'create content'],
                connectable: true,
                reason: null,
            }],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {
                [ASSET_ID]: { pageId: ASSET_ID, token: PAGE_TOKEN_SENTINEL, expiresAt: null },
            },
        });
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: true, fields: ['messages'] });
        mockProbeWebhookFields.mockClear();
        process.env.META_ECHO_COEXISTENCE_ENABLED = 'true';
        try {
            await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');
            expect(mockProbeWebhookFields).toHaveBeenCalledTimes(1);
            expect(mockProbeWebhookFields).toHaveBeenCalledWith(expect.objectContaining({
                fields: ['message_echoes'],
            }));
            expect(mockSubscribeWebhook).toHaveBeenCalledTimes(1);
        } finally {
            delete process.env.META_ECHO_COEXISTENCE_ENABLED;
        }
    });

    test('a blocked or failing echo probe never fails connect', async () => {
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{
                id: ASSET_ID,
                name: 'Stored Page Name',
                tasks: ['messaging', 'create content'],
                connectable: true,
                reason: null,
            }],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {
                [ASSET_ID]: { pageId: ASSET_ID, token: PAGE_TOKEN_SENTINEL, expiresAt: null },
            },
        });
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: true, fields: ['messages'] });
        mockProbeWebhookFields.mockRejectedValueOnce(new Error('Meta 5xx'));
        process.env.META_ECHO_COEXISTENCE_ENABLED = 'true';
        try {
            const result = await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');
            expect(result).toBeDefined();
            expect(mockUpdateStatus).not.toHaveBeenCalledWith(expect.anything(), 'ERROR', 'webhook_subscription_failed');
        } finally {
            delete process.env.META_ECHO_COEXISTENCE_ENABLED;
        }
    });

    test('re-derives eligibility from normalized tasks held in the callback payload', async () => {
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{
                id: ASSET_ID,
                name: 'Stored Page Name',
                tasks: [' messaging ', ' create   content '],
                connectable: false,
                reason: 'tampered-client-value',
            }],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {
                [ASSET_ID]: {
                    pageId: ASSET_ID,
                    token: PAGE_TOKEN_SENTINEL,
                    expiresAt: null,
                },
            },
        });
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: true, fields: ['messages'] });

        await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');

        expect(mockUpsertFromOAuth).toHaveBeenCalledWith(expect.objectContaining({
            pageAccessToken: PAGE_TOKEN_SENTINEL,
        }));
    });

    test('FU-4: a provider-reported Page token expiry is stamped at connect', async () => {
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{
                id: ASSET_ID,
                name: 'Stored Page Name',
                tasks: ['messaging', 'create content'],
                connectable: true,
                reason: null,
            }],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {
                [ASSET_ID]: { pageId: ASSET_ID, token: PAGE_TOKEN_SENTINEL, expiresAt: null },
            },
        });
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: true, fields: ['messages'] });
        const expiry = new Date(Date.now() + 55 * 24 * 3600 * 1000);
        mockInspectLifecycle.mockResolvedValueOnce({ ok: true, valid: true, expiresAt: expiry });
        mockStampTokenLifecycle.mockClear();

        await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');

        expect(mockInspectLifecycle).toHaveBeenCalledTimes(1);
        expect(mockStampTokenLifecycle).toHaveBeenCalledWith(expect.any(String), { tokenExpiresAt: expiry });
    });

    test('FU-4: non-expiring or failing lifecycle probe never stamps and never fails connect', async () => {
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{
                id: ASSET_ID,
                name: 'Stored Page Name',
                tasks: ['messaging', 'create content'],
                connectable: true,
                reason: null,
            }],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {
                [ASSET_ID]: { pageId: ASSET_ID, token: PAGE_TOKEN_SENTINEL, expiresAt: null },
            },
        });
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: true, fields: ['messages'] });
        mockInspectLifecycle.mockRejectedValueOnce(new Error('debug_token exploded'));
        mockStampTokenLifecycle.mockClear();

        const result = await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');

        expect(result).toBeDefined();
        expect(mockStampTokenLifecycle).not.toHaveBeenCalled();
        expect(mockUpdateStatus).not.toHaveBeenCalledWith(expect.any(String), 'ERROR', 'webhook_subscription_failed');
    });

    test('accepts verified granular-permission provenance when task metadata is omitted', async () => {
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{
                id: ASSET_ID,
                name: 'Stored Page Name',
                tasks: [],
                connectable: true,
                reason: null,
                eligibilitySource: 'GRANULAR_PERMISSIONS',
                taskAvailability: 'UNAVAILABLE',
            }],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {
                [ASSET_ID]: {
                    pageId: ASSET_ID,
                    token: PAGE_TOKEN_SENTINEL,
                    expiresAt: null,
                },
            },
        });
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: true, fields: ['messages'] });

        await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');

        expect(mockUpsertFromOAuth).toHaveBeenCalledWith(expect.objectContaining({
            metaAssetId: ASSET_ID,
            pageAccessToken: PAGE_TOKEN_SENTINEL,
        }));
    });

    test('does not let granular-permission provenance override explicitly insufficient tasks', async () => {
        stateStore.get.mockResolvedValueOnce({
            platform: 'facebook',
            pages: [{
                id: ASSET_ID,
                name: 'Stored Page Name',
                tasks: ['CREATE_CONTENT'],
                connectable: true,
                eligibilitySource: 'GRANULAR_PERMISSIONS',
                taskAvailability: 'PRESENT',
            }],
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {
                [ASSET_ID]: { pageId: ASSET_ID, token: PAGE_TOKEN_SENTINEL, expiresAt: null },
            },
        });

        await expect(
            oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook'),
        ).rejects.toMatchObject({ status: 403, code: 'META_PAGE_TASKS_REQUIRED' });
        expect(mockUpsertFromOAuth).not.toHaveBeenCalled();
        expect(mockSubscribeWebhook).not.toHaveBeenCalled();
    });

    test('fails closed when the authorized Page has no server-side credential', async () => {
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{
                id: ASSET_ID,
                name: 'Stored Page Name',
                tasks: ['MESSAGING', 'MANAGE'],
            }],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {},
        });

        await expect(
            oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook'),
        ).rejects.toMatchObject({
            status: 502,
            code: 'META_PAGE_ACCESS_TOKEN_MISSING',
        });

        expect(mockUpsertFromOAuth).not.toHaveBeenCalled();
        expect(mockSubscribeWebhook).not.toHaveBeenCalled();
    });

    test('calls updateStatus(ERROR, webhook_subscription_unverified) when verify returns ok:false', async () => {
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: false, fields: [] });

        await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');

        expect(mockUpsertFromOAuth).toHaveBeenCalledWith(expect.objectContaining({
            displayName: 'Stored Page Name',
            pageAccessToken: PAGE_TOKEN_SENTINEL,
        }));
        expect(mockSubscribeWebhook).toHaveBeenCalledTimes(1);
        expect(mockVerifyWebhookSubscription).toHaveBeenCalledTimes(1);
        expect(mockUpdateStatus).toHaveBeenCalledWith('chan-1', 'ERROR', 'webhook_subscription_unverified');
        expect(mockConfirmWebhookActive).not.toHaveBeenCalled();
    });

    test('calls confirmWebhookActive and NOT updateStatus(ERROR) when verify returns ok:true', async () => {
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: true, fields: ['messages'] });

        await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');

        expect(mockConfirmWebhookActive).toHaveBeenCalledWith('chan-1', ['messages']);
        expect(mockUpdateStatus).not.toHaveBeenCalledWith('chan-1', 'ERROR', expect.anything());
        expect(mockIdentityRetire).toHaveBeenCalledWith(
            { is_current_connection: false },
            expect.objectContaining({ where: { channel_id: 'chan-1' } }),
        );
        expect(mockIdentityUpdate).toHaveBeenCalledWith(
            expect.objectContaining({ is_current_connection: true }),
            expect.objectContaining({ transaction: expect.anything() }),
        );
    });

    test('fails closed and clears the Page token when identity persistence fails', async () => {
        mockIdentityFindOrCreate.mockRejectedValueOnce(new Error('identity database unavailable'));

        await expect(
            oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook'),
        ).rejects.toThrow('identity database unavailable');

        expect(mockDisconnect).toHaveBeenCalledWith('chan-1', {
            status: 'ERROR',
            lastError: 'meta_identity_mapping_failed',
        });
        expect(mockSubscribeWebhook).not.toHaveBeenCalled();
    });

    test('calls updateStatus(ERROR, webhook_subscription_failed) when subscribeWebhook throws', async () => {
        mockSubscribeWebhook.mockRejectedValue(new Error('network timeout'));

        const result = await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');

        expect(mockUpdateStatus).toHaveBeenCalledWith('chan-1', 'ERROR', 'webhook_subscription_failed');
        // Stage 3: the client gets a machine sentinel, never the raw provider
        // error text (which can embed tokens/scopes).
        expect(result.webhookWarning).toBe('webhook_subscription_failed');
        expect(result.webhookWarning).not.toContain('network timeout');
        expect(mockConfirmWebhookActive).not.toHaveBeenCalled();
    });

    test('surfaces a sentinel webhookWarning (not prose) when verify fails', async () => {
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: false, fields: [] });

        const result = await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');

        expect(result.webhookWarning).toBe('webhook_subscription_unverified');
    });

    test('webhookWarning is null when verify succeeds', async () => {
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: true, fields: ['messages'] });

        const result = await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');

        expect(result.webhookWarning).toBeNull();
    });

    test('rejects a Page that was not selected in the Meta OAuth callback', async () => {
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: true, fields: ['messages'] });
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{ id: 'PAGE_OTHER', name: 'Other Page' }],
            userId: USER_ID,
            shopId: SHOP_ID,
        });

        await expect(
            oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook'),
        ).rejects.toMatchObject({
            status: 403,
            message: expect.stringContaining('was not selected'),
        });

        expect(mockUpsertFromOAuth).not.toHaveBeenCalled();
    });

    test.each([
        ['different user', { userId: 'user-other', shopId: SHOP_ID }],
        ['different shop', { userId: USER_ID, shopId: 'shop-other' }],
    ])('rejects a connect attempt from a %s before reading the Page credential', async (_label, binding) => {
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{ id: ASSET_ID, name: 'Stored Page Name', tasks: ['MESSAGING', 'MANAGE'] }],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            ...binding,
            pageCredentials: {
                [ASSET_ID]: { pageId: ASSET_ID, token: PAGE_TOKEN_SENTINEL, expiresAt: null },
            },
        });

        await expect(
            oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook'),
        ).rejects.toMatchObject({ status: 403 });

        expect(mockUpsertFromOAuth).not.toHaveBeenCalled();
    });

    test('uses the credential bound to the selected Page in a multi-Page callback', async () => {
        const secondPageId = 'PAGE_99';
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [
                { id: ASSET_ID, name: 'Page A', tasks: ['MESSAGING', 'MANAGE'] },
                { id: secondPageId, name: 'Page B', tasks: ['MESSAGING', 'MANAGE'] },
            ],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: secondPageId, pageScopedUserId: 'psid-b' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {
                [ASSET_ID]: { pageId: ASSET_ID, token: PAGE_TOKEN_A, expiresAt: null },
                [secondPageId]: { pageId: secondPageId, token: PAGE_TOKEN_B, expiresAt: null },
            },
        });
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: true, fields: ['messages'] });

        await oauthService.connectPage(secondPageId, 'Browser supplied name', 'user-tok', USER_ID, SHOP_ID, 'facebook');

        expect(mockUpsertFromOAuth).toHaveBeenCalledWith(expect.objectContaining({
            metaAssetId: secondPageId,
            displayName: 'Page B',
            pageAccessToken: PAGE_TOKEN_B,
        }));
        expect(mockUpsertFromOAuth).not.toHaveBeenCalledWith(expect.objectContaining({
            pageAccessToken: PAGE_TOKEN_A,
        }));
    });

    test('rejects a credential whose binding does not match the authorized Page ID', async () => {
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{ id: ASSET_ID, name: 'Stored Page Name', tasks: ['MESSAGING', 'MANAGE'] }],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            pageCredentials: {
                [ASSET_ID]: { pageId: 'PAGE_OTHER', token: PAGE_TOKEN_A, expiresAt: null },
            },
        });

        await expect(
            oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook'),
        ).rejects.toMatchObject({
            status: 502,
            code: 'META_PAGE_ACCESS_TOKEN_MISSING',
        });

        expect(mockUpsertFromOAuth).not.toHaveBeenCalled();
        expect(mockSubscribeWebhook).not.toHaveBeenCalled();
    });

    test('rejects a reconnect callback that targets a different channel or Page', async () => {
        stateStore.get.mockResolvedValueOnce({
            userToken: 'stored-user-token',
            platform: 'facebook',
            pages: [{
                id: ASSET_ID,
                name: 'Stored Page Name',
                tasks: ['MESSAGING', 'MANAGE'],
            }],
            metaIdentity: {
                appScopedUserId: 'app-user-1',
                pageScopedIdentities: [{ pageId: ASSET_ID, pageScopedUserId: 'psid-1' }],
            },
            userId: USER_ID,
            shopId: SHOP_ID,
            reconnectChannelId: 'expected-channel',
            reconnectAssetId: ASSET_ID,
        });
        mockFindByShopAndAsset.mockResolvedValueOnce({ id: 'different-channel' });

        await expect(
            oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook'),
        ).rejects.toMatchObject({
            status: 409,
            code: 'META_RECONNECT_TARGET_MISMATCH',
        });

        expect(mockUpsertFromOAuth).not.toHaveBeenCalled();
    });

    test('returns the updated unhealthy status when webhook verification fails', async () => {
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: false, fields: [] });
        const unhealthyChannel = {
            id: 'chan-1',
            status: 'ERROR',
            toJSON: () => ({ id: 'chan-1', status: 'ERROR' }),
        };
        mockUpdateStatus.mockResolvedValueOnce(unhealthyChannel);

        const result = await oauthService.connectPage(ASSET_ID, 'My Page', 'user-tok', USER_ID, SHOP_ID, 'facebook');

        expect(result).toEqual(expect.objectContaining({
            status: 'ERROR',
            isHealthy: false,
            needsReconnect: true,
        }));
    });
});

describe('shop-scoped Meta discovery canary', () => {
    const canaryEnvKeys = [
        'META_DISCOVERY_CANARY_ENABLED',
        'META_DISCOVERY_CANARY_SHOP_ID',
        'META_DISCOVERY_CANARY_PAGE_ID',
        'META_DISCOVERY_CANARY_EXPIRES_AT',
    ];
    let savedEnv;

    beforeEach(() => {
        savedEnv = Object.fromEntries(canaryEnvKeys.map((key) => [key, process.env[key]]));
        process.env.META_DISCOVERY_CANARY_ENABLED = 'true';
        process.env.META_DISCOVERY_CANARY_SHOP_ID = 'shop-abc';
        process.env.META_DISCOVERY_CANARY_PAGE_ID = '1362174360316889';
        process.env.META_DISCOVERY_CANARY_EXPIRES_AT = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        jest.clearAllMocks();
    });

    afterEach(() => {
        for (const key of canaryEnvKeys) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
    });

    test('stores only a server-generated canary correlation record for the exact shop', async () => {
        await oauthService.initiateOAuth(
            'user-xyz',
            'shop-abc',
            'facebook',
            null,
            '11111111-1111-4111-8111-111111111111',
        );
        const statePayload = stateStore.put.mock.calls[0][1];

        expect(statePayload.canaryAttempt).toMatchObject({
            expectedPageId: '1362174360316889',
            initiateRequestId: '11111111-1111-4111-8111-111111111111',
        });
        expect(statePayload.canaryAttempt.correlationId).toMatch(/^[a-f0-9]{32}$/);
        expect(JSON.stringify(statePayload.canaryAttempt)).not.toContain('token');

        stateStore.put.mockClear();
        await oauthService.initiateOAuth('user-xyz', 'different-shop', 'facebook');
        expect(stateStore.put.mock.calls[0][1].canaryAttempt).toBeUndefined();
    });

    test('passes correlation diagnostics only after OAuth state and shop binding succeed', async () => {
        await oauthService.initiateOAuth('user-xyz', 'shop-abc', 'facebook');
        const statePayload = stateStore.put.mock.calls[0][1];
        stateStore.put.mockClear();
        stateStore.take.mockResolvedValueOnce(statePayload);
        mockListManagedAssets.mockResolvedValueOnce([{
            id: '1362174360316889',
            name: 'Kutir Fashion',
            tasks: ['MESSAGING', 'MANAGE'],
            connectable: true,
        }]);

        const result = await oauthService.handleCallback(
            'auth-code',
            'state-ok',
            'user-xyz',
            'shop-abc',
            '22222222-2222-4222-8222-222222222222',
        );

        const diagnostics = mockListManagedAssets.mock.calls[0][0].diagnostics;
        expect(diagnostics).toMatchObject({
            correlationId: statePayload.canaryAttempt.correlationId,
            callbackRequestId: '22222222-2222-4222-8222-222222222222',
            expectedPageId: '1362174360316889',
        });
        expect(result).not.toHaveProperty('diagnostics');
        expect(JSON.stringify(diagnostics)).not.toContain('user-tok');
    });

    test('does not activate when the expiry exceeds one hour', async () => {
        process.env.META_DISCOVERY_CANARY_EXPIRES_AT = new Date(Date.now() + 61 * 60 * 1000).toISOString();
        await oauthService.initiateOAuth('user-xyz', 'shop-abc', 'facebook');
        expect(stateStore.put.mock.calls[0][1].canaryAttempt).toBeUndefined();
    });
});

// M02 Task 3 — path-bound OAuth initiate (design
// docs/meta-portfolio-onboarding-20261221/01-design.md §5.1). The browser may
// only choose `connectionPath` ('ordinary'|'portfolio'); the server resolves
// the Login configuration ID, re-checks isPortfolioDiscoveryAvailable()
// independently of the UI, and fails closed with 409 rather than silently
// downgrading to a different consent. Reconnect always stays ordinary (D1).
// All configuration IDs here are fictitious.
describe('initiateOAuth connectionPath (M02 §5.1 — intentional consent)', () => {
    const config = require('../../../config/config');
    const STANDARD_CONFIG_ID = '123456';
    const PORTFOLIO_CONFIG_ID = '654321';
    const REDIRECT = 'https://app.easymod.tech/channels/oauth-callback';
    let saved;

    beforeEach(() => {
        jest.clearAllMocks();
        saved = {
            standard: config.metaLoginConfigId,
            portfolio: config.metaLoginConfigIdPortfolio,
            gate: config.metaPortfolioDiscoveryEnabled,
            redirect: config.metaOAuthRedirectUri,
        };
        config.metaLoginConfigId = STANDARD_CONFIG_ID;
        config.metaLoginConfigIdPortfolio = PORTFOLIO_CONFIG_ID;
        config.metaPortfolioDiscoveryEnabled = false;
        config.metaOAuthRedirectUri = REDIRECT;
        mockGetPilotFeatures.mockResolvedValue({
            metaPortfolioDiscovery: true,
            metaPagePostReference: true,
        });
    });

    afterEach(() => {
        config.metaLoginConfigId = saved.standard;
        config.metaLoginConfigIdPortfolio = saved.portfolio;
        config.metaPortfolioDiscoveryEnabled = saved.gate;
        config.metaOAuthRedirectUri = saved.redirect;
    });

    test('old clients (no connectionPath) resolve the standard config and bind ordinary into state', async () => {
        const { state } = await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook');

        expect(mockBuildAuthUrl).toHaveBeenCalledWith(expect.objectContaining({
            configId: STANDARD_CONFIG_ID,
            scopes: [],
            redirectUri: REDIRECT,
            state,
        }));
        expect(stateStore.put).toHaveBeenCalledWith(state, expect.objectContaining({
            connectionPath: 'ordinary',
            loginConfigId: STANDARD_CONFIG_ID,
            userId: 'user-1',
            shopId: 'shop-1',
            platform: 'facebook',
            redirectUri: REDIRECT,
        }));
    });

    test('gate ON with a valid portfolio config does not change the ordinary path', async () => {
        config.metaPortfolioDiscoveryEnabled = true;

        await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook');
        await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook', null, null, 'ordinary');

        for (const call of mockBuildAuthUrl.mock.calls) {
            expect(call[0].configId).toBe(STANDARD_CONFIG_ID);
            expect(call[0].scopes).toEqual([]);
        }
        for (const call of stateStore.put.mock.calls) {
            expect(call[1].connectionPath).toBe('ordinary');
            expect(call[1].loginConfigId).toBe(STANDARD_CONFIG_ID);
        }
    });

    test('gate ON with an invalid portfolio config still serves the ordinary path unchanged', async () => {
        config.metaPortfolioDiscoveryEnabled = true;
        config.metaLoginConfigIdPortfolio = '12345'; // fails the 6–32-digit pattern

        await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook', null, null, 'ordinary');

        expect(mockBuildAuthUrl).toHaveBeenCalledWith(expect.objectContaining({
            configId: STANDARD_CONFIG_ID,
        }));
        expect(stateStore.put.mock.calls[0][1].connectionPath).toBe('ordinary');
    });

    test('portfolio initiate fails closed with 409 FEATURE_DISABLED when the gate is OFF', async () => {
        // Gate OFF wins even though a valid, distinct portfolio config exists.
        await expect(
            oauthService.initiateOAuth('user-1', 'shop-1', 'facebook', null, null, 'portfolio'),
        ).rejects.toMatchObject({ status: 409, code: 'FEATURE_DISABLED' });

        expect(stateStore.put).not.toHaveBeenCalled();
        expect(mockBuildAuthUrl).not.toHaveBeenCalled();
    });

    test.each([
        ['missing', null],
        ['empty', ''],
        ['too short', '12345'],
        ['non-numeric', 'abcdef'],
        ['injection-shaped', '654321&scope=business_management'],
        ['identical to the standard config', STANDARD_CONFIG_ID],
    ])('portfolio initiate fails closed with 409 PORTFOLIO_CONFIG_UNAVAILABLE when the gate is ON but the config is %s', async (_label, portfolioValue) => {
        config.metaPortfolioDiscoveryEnabled = true;
        config.metaLoginConfigIdPortfolio = portfolioValue;

        await expect(
            oauthService.initiateOAuth('user-1', 'shop-1', 'facebook', null, null, 'portfolio'),
        ).rejects.toMatchObject({ status: 409, code: 'PORTFOLIO_CONFIG_UNAVAILABLE' });

        // Never a silent downgrade: no state, no dialog, no ordinary fallback.
        expect(stateStore.put).not.toHaveBeenCalled();
        expect(mockBuildAuthUrl).not.toHaveBeenCalled();
    });

    test('fail-closed 409 copy never echoes the raw configuration value', async () => {
        config.metaPortfolioDiscoveryEnabled = true;
        config.metaLoginConfigIdPortfolio = STANDARD_CONFIG_ID; // identical ⇒ unavailable

        const err = await oauthService
            .initiateOAuth('user-1', 'shop-1', 'facebook', null, null, 'portfolio')
            .then(() => null, (e) => e);

        expect(err).toMatchObject({ status: 409, code: 'PORTFOLIO_CONFIG_UNAVAILABLE' });
        expect(err.message).not.toContain(STANDARD_CONFIG_ID);
        expect(err.message).not.toContain(PORTFOLIO_CONFIG_ID);
    });

    test('portfolio initiate uses the portfolio config ONLY when gate ON + valid + distinct, with no scope injection', async () => {
        config.metaPortfolioDiscoveryEnabled = true;

        const { state } = await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook', null, null, 'portfolio');

        expect(mockGetPilotFeatures).toHaveBeenCalledWith('shop-1');
        expect(mockBuildAuthUrl).toHaveBeenCalledTimes(1);
        expect(mockBuildAuthUrl).toHaveBeenCalledWith(expect.objectContaining({
            configId: PORTFOLIO_CONFIG_ID,
            scopes: [],
            redirectUri: REDIRECT,
            state,
        }));
        expect(stateStore.put).toHaveBeenCalledTimes(1);
        expect(stateStore.put).toHaveBeenCalledWith(state, expect.objectContaining({
            connectionPath: 'portfolio',
            loginConfigId: PORTFOLIO_CONFIG_ID,
            userId: 'user-1',
            shopId: 'shop-1',
            platform: 'facebook',
            redirectUri: REDIRECT,
            reconnectChannelId: null,
            reconnectAssetId: null,
        }));
    });

    test('portfolio initiate fails closed for a shop outside the allowlist while an allowlisted shop gets the flow', async () => {
        config.metaPortfolioDiscoveryEnabled = true;
        mockGetPilotFeatures
            .mockResolvedValueOnce({ metaPortfolioDiscovery: false })
            .mockResolvedValueOnce({ metaPortfolioDiscovery: true });

        await expect(
            oauthService.initiateOAuth('user-1', 'shop-other', 'facebook', null, null, 'portfolio'),
        ).rejects.toMatchObject({ status: 409, code: 'FEATURE_DISABLED' });
        expect(stateStore.put).not.toHaveBeenCalled();
        expect(mockBuildAuthUrl).not.toHaveBeenCalled();

        await oauthService.initiateOAuth('user-1', 'shop-allow', 'facebook', null, null, 'portfolio');
        expect(mockBuildAuthUrl).toHaveBeenCalledWith(expect.objectContaining({
            configId: PORTFOLIO_CONFIG_ID,
            scopes: [],
        }));
    });

    test('portfolio state keeps the single-use store mechanics (one put, no read/consume)', async () => {
        config.metaPortfolioDiscoveryEnabled = true;

        await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook', null, null, 'portfolio');

        expect(stateStore.put).toHaveBeenCalledTimes(1);
        expect(stateStore.take).not.toHaveBeenCalled();
        expect(stateStore.get).not.toHaveBeenCalled();
    });

    test('reconnect with a target stays ordinary even when portfolio is requested (D1)', async () => {
        config.metaPortfolioDiscoveryEnabled = true;

        await oauthService.initiateOAuth(
            'user-1',
            'shop-1',
            'facebook',
            { targetChannelId: 'channel-1', targetAssetId: 'PAGE_1' },
            null,
            'portfolio',
        );

        expect(mockBuildAuthUrl).toHaveBeenCalledWith(expect.objectContaining({
            configId: STANDARD_CONFIG_ID,
            scopes: [],
        }));
        expect(stateStore.put).toHaveBeenCalledWith(expect.stringMatching(/^facebook:/), expect.objectContaining({
            connectionPath: 'ordinary',
            loginConfigId: STANDARD_CONFIG_ID,
            reconnectChannelId: 'channel-1',
            reconnectAssetId: 'PAGE_1',
        }));
    });

    test('reconnect with the gate OFF never hits the portfolio guard', async () => {
        await oauthService.initiateOAuth(
            'user-1',
            'shop-1',
            'facebook',
            { targetChannelId: 'channel-1', targetAssetId: 'PAGE_1' },
        );

        expect(mockBuildAuthUrl).toHaveBeenCalledWith(expect.objectContaining({
            configId: STANDARD_CONFIG_ID,
        }));
        expect(stateStore.put.mock.calls[0][1].connectionPath).toBe('ordinary');
    });

    test.each([
        ['the superseded brief value', 'standard'],
        ['wrong case', 'PORTFOLIO'],
        ['empty string', ''],
        ['null', null],
        ['a non-string', { path: 'portfolio' }],
    ])('an unrecognized connectionPath (%s) never selects the portfolio config', async (_label, value) => {
        config.metaPortfolioDiscoveryEnabled = true;

        await oauthService.initiateOAuth('user-1', 'shop-1', 'facebook', null, null, value);

        expect(mockBuildAuthUrl).toHaveBeenCalledWith(expect.objectContaining({
            configId: STANDARD_CONFIG_ID,
        }));
        expect(stateStore.put.mock.calls[0][1].connectionPath).toBe('ordinary');
    });
});
