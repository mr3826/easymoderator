'use strict';

/**
 * T-02 / T-05 — the actual authorized connection boundary for Business
 * Portfolio discovery results.
 *
 * A Business Portfolio can prove a Page's ownership, but ownership is never
 * Page authorization: connectPage() must still require the Page to be in the
 * authorized `pages` selection, valid server-held Page credentials and either
 * sufficient Page tasks or verified GRANULAR_PERMISSIONS provenance. Any
 * failure is a 403/502 before an OAuth upsert, identity mapping or webhook
 * subscription mutation.
 */

const PAGE_ID = 'PAGE_PORTFOLIO_1';
const PAGE_TOKEN = 'PAGE_PORTFOLIO_TOKEN_SENTINEL';
const SHOP_ID = 'shop-portfolio-boundary';
const USER_ID = 'user-portfolio-boundary';

const mockSubscribeWebhook = jest.fn().mockResolvedValue(undefined);
const mockVerifyWebhookSubscription = jest.fn().mockResolvedValue({ ok: true, fields: ['messages'] });
const mockProbeWebhookFields = jest.fn().mockResolvedValue({ ok: true, code: 'SUBSCRIBED', subscribedFields: ['messages', 'message_echoes'] });
const mockInspectLifecycle = jest.fn().mockResolvedValue({ ok: true, valid: true, expiresAt: null });

jest.mock('../provider.registry', () => ({
    getProvider: () => ({
        subscribeWebhook: mockSubscribeWebhook,
        verifyWebhookSubscription: mockVerifyWebhookSubscription,
        probeInteractionWebhookFields: mockProbeWebhookFields,
        inspectPageTokenLifecycle: mockInspectLifecycle,
    }),
}));

const mockStateStore = { get: jest.fn() };
jest.mock('../oauth-state.store', () => mockStateStore);

const mockIdentityUpdate = jest.fn().mockResolvedValue(undefined);
const mockIdentityFindOrCreate = jest.fn().mockResolvedValue([{ update: mockIdentityUpdate }]);
jest.mock('../meta-user-identity.entity', () => ({
    update: jest.fn().mockResolvedValue([1]),
    findOrCreate: mockIdentityFindOrCreate,
}));
jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: { transaction: jest.fn(async (callback) => callback({ id: 'identity-tx' })) },
}));

const mockUpsertFromOAuth = jest.fn();
const mockConfirmWebhookActive = jest.fn();
const mockUpdateStatus = jest.fn();
const mockDisconnect = jest.fn();
jest.mock('../meta-channel.service', () => ({
    upsertFromOAuth: mockUpsertFromOAuth,
    confirmWebhookActive: mockConfirmWebhookActive,
    updateStatus: mockUpdateStatus,
    disconnect: mockDisconnect,
    findByShopAndAsset: jest.fn(),
    stampTokenLifecycle: jest.fn(),
}));

const oauthService = require('../meta-oauth.service');

const CHANNEL = { id: 'chan-portfolio-1', toJSON: () => ({ id: 'chan-portfolio-1', status: 'CONNECTED' }) };

function callbackPayload(overrides = {}) {
    return {
        platform: 'facebook',
        userToken: 'user-token',
        userId: USER_ID,
        shopId: SHOP_ID,
        pages: [],
        pageCredentials: {
            [PAGE_ID]: { pageId: PAGE_ID, token: PAGE_TOKEN, expiresAt: null },
        },
        metaIdentity: {
            appScopedUserId: 'app-scoped-user-1',
            pageScopedIdentities: [{ pageId: PAGE_ID, pageScopedUserId: 'page-scoped-user-1' }],
        },
        ...overrides,
    };
}

const connect = () => oauthService.connectPage(PAGE_ID, 'Portfolio Page', 'temp-callback-key', USER_ID, SHOP_ID, 'facebook');

describe('T-05 portfolio membership cannot connect without independent Page authorization', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockUpsertFromOAuth.mockResolvedValue(CHANNEL);
        mockConfirmWebhookActive.mockResolvedValue(CHANNEL);
    });

    test('portfolio-only entry with no tasks and no granular provenance is rejected before any mutation', async () => {
        mockStateStore.get.mockResolvedValueOnce(callbackPayload({
            portfolios: [{
                businessId: 'biz-1',
                pages: [{ id: PAGE_ID, name: 'Portfolio Page', source: 'PORTFOLIO_DISCOVERY' }],
            }],
            pages: [{
                id: PAGE_ID,
                name: 'Portfolio Page',
                tasks: [],
                connectable: false,
                reason: 'AUTHORIZED_PAGE_HYDRATION_FAILED',
                source: 'PORTFOLIO_DISCOVERY',
                taskAvailability: 'UNAVAILABLE',
            }],
        }));

        await expect(connect()).rejects.toMatchObject({ status: 403, code: 'META_PAGE_TASKS_REQUIRED' });

        expect(mockUpsertFromOAuth).not.toHaveBeenCalled();
        expect(mockSubscribeWebhook).not.toHaveBeenCalled();
        expect(mockIdentityFindOrCreate).not.toHaveBeenCalled();
        expect(mockConfirmWebhookActive).not.toHaveBeenCalled();
        expect(mockDisconnect).not.toHaveBeenCalled();
    });

    test('a Page present only in portfolio membership (absent from authorized selection) is rejected 403', async () => {
        mockStateStore.get.mockResolvedValueOnce(callbackPayload({
            portfolios: [{
                businessId: 'biz-1',
                pages: [{ id: PAGE_ID, name: 'Portfolio Page', source: 'PORTFOLIO_DISCOVERY', connectable: true }],
            }],
            pages: [],
        }));

        await expect(connect()).rejects.toMatchObject({ status: 403 });
        expect(mockUpsertFromOAuth).not.toHaveBeenCalled();
        expect(mockSubscribeWebhook).not.toHaveBeenCalled();
    });

    test('a forged connectable flag without GRANULAR_PERMISSIONS/UNAVAILABLE provenance is rejected', async () => {
        for (const forged of [
            { id: PAGE_ID, name: 'Forged', tasks: [], connectable: true, source: 'PORTFOLIO_DISCOVERY' },
            { id: PAGE_ID, name: 'Forged', tasks: [], connectable: true, source: 'PORTFOLIO_DISCOVERY', eligibilitySource: 'GRANULAR_PERMISSIONS' },
            { id: PAGE_ID, name: 'Forged', tasks: [], connectable: true, source: 'PORTFOLIO_DISCOVERY', taskAvailability: 'UNAVAILABLE' },
            { id: PAGE_ID, name: 'Forged', tasks: [], connectable: true, source: 'PORTFOLIO_DISCOVERY', eligibilitySource: 'GRANULAR_PERMISSIONS', taskAvailability: 'PRESENT' },
        ]) {
            mockStateStore.get.mockResolvedValueOnce(callbackPayload({ pages: [forged] }));
            await expect(connect()).rejects.toMatchObject({ status: 403, code: 'META_PAGE_TASKS_REQUIRED' });
            expect(mockUpsertFromOAuth).not.toHaveBeenCalled();
            expect(mockSubscribeWebhook).not.toHaveBeenCalled();
        }
    });

    test('missing server-held Page credential fails 502 after eligibility, before upsert', async () => {
        mockStateStore.get.mockResolvedValueOnce(callbackPayload({
            pages: [{
                id: PAGE_ID,
                name: 'Portfolio Page',
                tasks: [],
                connectable: true,
                source: 'PORTFOLIO_DISCOVERY',
                eligibilitySource: 'GRANULAR_PERMISSIONS',
                taskAvailability: 'UNAVAILABLE',
            }],
            pageCredentials: {},
        }));

        await expect(connect()).rejects.toMatchObject({ status: 502, code: 'META_PAGE_ACCESS_TOKEN_MISSING' });
        expect(mockUpsertFromOAuth).not.toHaveBeenCalled();
        expect(mockSubscribeWebhook).not.toHaveBeenCalled();
    });
});

describe('T-02 verified portfolio Page can connect with real credential and subscription', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockUpsertFromOAuth.mockResolvedValue(CHANNEL);
        mockConfirmWebhookActive.mockResolvedValue(CHANNEL);
        mockVerifyWebhookSubscription.mockResolvedValue({ ok: true, fields: ['messages'] });
        mockIdentityFindOrCreate.mockResolvedValue([{ update: mockIdentityUpdate }]);
        mockStateStore.get.mockResolvedValue(callbackPayload({
            portfolios: [{
                businessId: 'biz-1',
                pages: [{ id: PAGE_ID, name: 'Portfolio Page', source: 'PORTFOLIO_DISCOVERY' }],
            }],
            pages: [{
                id: PAGE_ID,
                name: 'Portfolio Page',
                tasks: [],
                connectable: true,
                reason: null,
                source: 'PORTFOLIO_DISCOVERY',
                eligibilitySource: 'GRANULAR_PERMISSIONS',
                taskAvailability: 'UNAVAILABLE',
            }],
        }));
    });

    test('connects with the exact credential, subscribes and read-back verifies', async () => {
        const result = await connect();

        expect(mockUpsertFromOAuth).toHaveBeenCalledTimes(1);
        expect(mockUpsertFromOAuth).toHaveBeenCalledWith(expect.objectContaining({
            shopId: SHOP_ID,
            platform: 'facebook',
            metaAssetId: PAGE_ID,
            pageAccessToken: PAGE_TOKEN,
            userId: USER_ID,
        }));
        expect(mockSubscribeWebhook).toHaveBeenCalledTimes(1);
        expect(mockVerifyWebhookSubscription).toHaveBeenCalledTimes(1);
        expect(mockConfirmWebhookActive).toHaveBeenCalledTimes(1);
        expect(result).toBeDefined();
    });
});
