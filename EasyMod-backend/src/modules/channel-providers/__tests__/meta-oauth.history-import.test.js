'use strict';

/**
 * History-import OAuth wiring:
 *  - connectionPath (ordinary|portfolio) is stored in the callback payload and
 *    persisted via upsertFromOAuth so import only runs for portfolio Pages
 *  - portfolio connection auto-enqueues the history import (non-fatal)
 *  - ordinary Reconnect for a history-enabled shop uses the portfolio config
 *    rather than silently dropping pages_read_engagement
 */

jest.mock('../oauth-state.store', () => ({
    put: jest.fn().mockResolvedValue(undefined),
    get: jest.fn(),
    take: jest.fn(),
    TTL_SECONDS: 900,
}));

const mockBuildAuthUrl = jest.fn().mockResolvedValue('https://www.facebook.com/login?config_id=test');
const mockProvider = {
    buildAuthUrl: mockBuildAuthUrl,
    exchangeCode: jest.fn(),
    subscribeWebhook: jest.fn().mockResolvedValue(undefined),
    verifyWebhookSubscription: jest.fn().mockResolvedValue({ ok: true, fields: ['messages'] }),
    getPortfolioGrantSnapshot: jest.fn(),
};
jest.mock('../provider.registry', () => ({ getProvider: () => mockProvider }));

const mockIsPortfolioDiscoveryAvailable = jest.fn();
const mockIsHistoryImportAvailable = jest.fn();
jest.mock('../meta-portfolio-discovery.service', () => {
    const actual = jest.requireActual('../meta-portfolio-discovery.service');
    return {
        ...actual,
        isPortfolioDiscoveryAvailable: (...args) => mockIsPortfolioDiscoveryAvailable(...args),
        isHistoryImportAvailable: (...args) => mockIsHistoryImportAvailable(...args),
        discoverPortfolioPages: jest.fn(),
        hydratePortfolioOwnedPages: jest.fn(),
    };
});

const mockMetaUserIdentity = { update: jest.fn(), findOrCreate: jest.fn() };
jest.mock('../meta-user-identity.entity', () => mockMetaUserIdentity);
const mockTransaction = { LOCK: { UPDATE: 'UPDATE' } };
jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: { transaction: jest.fn(async (fn) => fn(mockTransaction)) },
}));

const mockMetaChannelService = {
    upsertFromOAuth: jest.fn(),
    updateStatus: jest.fn(),
    confirmWebhookActive: jest.fn(),
    disconnect: jest.fn(),
    findByShopAndAsset: jest.fn(),
    stampTokenLifecycle: jest.fn(),
};
jest.mock('../meta-channel.service', () => mockMetaChannelService);

const mockAutoEnqueue = jest.fn().mockResolvedValue({ enqueued: true });
jest.mock('../meta-history-import.service', () => ({
    autoEnqueueAfterConnect: (...args) => mockAutoEnqueue(...args),
}));

jest.mock('../../../utils/structured-logger', () => ({
    createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const config = require('../../../config/config');
const stateStore = require('../oauth-state.store');
const oauthService = require('../meta-oauth.service');

const SHOP_ID = 'shop-1';
const USER_ID = 'user-1';
const CHANNEL_ID = 'channel-1';
const PAGE_ID = 'page-1';

const originalConfig = {
    metaLoginConfigId: config.metaLoginConfigId,
    metaLoginConfigIdPortfolio: config.metaLoginConfigIdPortfolio,
    metaPortfolioDiscoveryEnabled: config.metaPortfolioDiscoveryEnabled,
    metaHistoryImportEnabled: config.metaHistoryImportEnabled,
};

function connectPayload(overrides = {}) {
    return {
        userId: USER_ID,
        shopId: SHOP_ID,
        platform: 'facebook',
        connectionPath: 'portfolio',
        pages: [{
            id: PAGE_ID,
            name: 'Page A',
            tasks: ['MESSAGING', 'MANAGE'],
            connectable: true,
        }],
        pageCredentials: {
            [PAGE_ID]: { pageId: PAGE_ID, token: 'page-token-fake' },
        },
        metaIdentity: {
            appScopedUserId: 'app-user-1',
            pageScopedIdentities: [{ pageId: PAGE_ID, pageScopedUserId: 'psid-1' }],
        },
        ...overrides,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(config, {
        metaLoginConfigId: 'ordinary-config-1',
        metaLoginConfigIdPortfolio: 'portfolio-config-2',
        metaPortfolioDiscoveryEnabled: true,
        metaHistoryImportEnabled: true,
    });
    mockIsPortfolioDiscoveryAvailable.mockResolvedValue({ available: true, reason: null });
    mockIsHistoryImportAvailable.mockResolvedValue(false);
    mockBuildAuthUrl.mockResolvedValue('https://www.facebook.com/login?config_id=test');
    stateStore.put.mockResolvedValue(undefined);
    mockMetaUserIdentity.update.mockResolvedValue([0]);
    mockMetaUserIdentity.findOrCreate.mockResolvedValue([{ update: jest.fn().mockResolvedValue(undefined) }]);
});

afterAll(() => {
    Object.assign(config, originalConfig);
});

describe('initiateOAuth — reconnect must not silently drop the history grant', () => {
    test('reconnect for a history-enabled shop uses the portfolio Login configuration', async () => {
        mockIsHistoryImportAvailable.mockResolvedValue(true);

        const result = await oauthService.initiateOAuth(
            USER_ID,
            SHOP_ID,
            'facebook',
            { targetChannelId: CHANNEL_ID, targetAssetId: PAGE_ID },
            null,
            'ordinary',
        );

        expect(result.redirectUrl).toContain('config_id=test');
        expect(mockBuildAuthUrl).toHaveBeenCalledWith(expect.objectContaining({
            configId: 'portfolio-config-2',
        }));
        expect(stateStore.put).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
            connectionPath: 'portfolio',
            reconnectChannelId: CHANNEL_ID,
            reconnectAssetId: PAGE_ID,
        }));
    });

    test('reconnect for a shop without history import keeps the ordinary Login configuration', async () => {
        mockIsHistoryImportAvailable.mockResolvedValue(false);

        await oauthService.initiateOAuth(
            USER_ID,
            SHOP_ID,
            'facebook',
            { targetChannelId: CHANNEL_ID, targetAssetId: PAGE_ID },
            null,
            'ordinary',
        );

        expect(mockBuildAuthUrl).toHaveBeenCalledWith(expect.objectContaining({
            configId: 'ordinary-config-1',
        }));
        expect(stateStore.put).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
            connectionPath: 'ordinary',
        }));
    });

    test('history-enabled reconnect fails closed with clear guidance when portfolio config is unavailable', async () => {
        mockIsHistoryImportAvailable.mockResolvedValue(true);
        mockIsPortfolioDiscoveryAvailable.mockResolvedValue({ available: false, reason: 'PORTFOLIO_CONFIG_UNAVAILABLE' });

        const error = await oauthService.initiateOAuth(
            USER_ID,
            SHOP_ID,
            'facebook',
            { targetChannelId: CHANNEL_ID, targetAssetId: PAGE_ID },
        ).catch((err) => err);

        expect(error).toMatchObject({ statusCode: 409, code: 'PORTFOLIO_CONFIG_UNAVAILABLE' });
        expect(error.message).toContain('Business Portfolio');
        expect(stateStore.put).not.toHaveBeenCalled();
    });

    test('new ordinary connect still uses the ordinary config even for a history-enabled shop', async () => {
        mockIsHistoryImportAvailable.mockResolvedValue(true);

        await oauthService.initiateOAuth(USER_ID, SHOP_ID, 'facebook', null, null, 'ordinary');
        expect(mockBuildAuthUrl).toHaveBeenCalledWith(expect.objectContaining({
            configId: 'ordinary-config-1',
        }));
        expect(stateStore.put).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
            connectionPath: 'ordinary',
        }));
    });
});

describe('connectPage — persists connectionPath and auto-enqueues import for portfolio Pages only', () => {
    const connectedChannel = {
        id: CHANNEL_ID,
        shop_id: SHOP_ID,
        platform: 'facebook',
        status: 'CONNECTED',
        meta_asset_id: PAGE_ID,
        display_name: 'Page A',
        connection_path: 'portfolio',
    };

    beforeEach(() => {
        mockMetaChannelService.upsertFromOAuth.mockResolvedValue(connectedChannel);
        mockMetaChannelService.confirmWebhookActive.mockResolvedValue(connectedChannel);
    });

    test('portfolio connection passes connectionPath to upsert and auto-enqueues import', async () => {
        stateStore.get.mockResolvedValue(connectPayload({ connectionPath: 'portfolio' }));

        await oauthService.connectPage(PAGE_ID, 'Page A', 'temp-token', USER_ID, SHOP_ID, 'facebook');

        expect(mockMetaChannelService.upsertFromOAuth).toHaveBeenCalledWith(expect.objectContaining({
            shopId: SHOP_ID,
            metaAssetId: PAGE_ID,
            connectionPath: 'portfolio',
        }));
        expect(mockAutoEnqueue).toHaveBeenCalledWith({
            channel: connectedChannel,
            shopId: SHOP_ID,
        });
    });

    test('ordinary connection persists ordinary and never auto-enqueues import', async () => {
        const ordinaryChannel = { ...connectedChannel, connection_path: 'ordinary' };
        mockMetaChannelService.upsertFromOAuth.mockResolvedValue(ordinaryChannel);
        mockMetaChannelService.confirmWebhookActive.mockResolvedValue(ordinaryChannel);
        stateStore.get.mockResolvedValue(connectPayload({ connectionPath: 'ordinary' }));

        await oauthService.connectPage(PAGE_ID, 'Page A', 'temp-token', USER_ID, SHOP_ID, 'facebook');

        expect(mockMetaChannelService.upsertFromOAuth).toHaveBeenCalledWith(expect.objectContaining({
            connectionPath: 'ordinary',
        }));
        expect(mockAutoEnqueue).not.toHaveBeenCalled();
    });

    test('auto-enqueue failure is non-fatal for the connection', async () => {
        stateStore.get.mockResolvedValue(connectPayload({ connectionPath: 'portfolio' }));
        mockAutoEnqueue.mockRejectedValueOnce(new Error('queue down'));

        const result = await oauthService.connectPage(PAGE_ID, 'Page A', 'temp-token', USER_ID, SHOP_ID, 'facebook');
        expect(result).toMatchObject({ id: CHANNEL_ID, status: 'CONNECTED' });
    });
});
