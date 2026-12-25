'use strict';

const mockMetaChannel = { findByPk: jest.fn() };
jest.mock('src/modules/channel-providers/meta-channel.entity', () => mockMetaChannel);
jest.mock('src/modules/channel-providers/meta-channel-settings.entity', () => ({ findAll: jest.fn() }));
jest.mock('src/modules/channel-providers/meta-channel-consent-event.entity', () => ({ create: jest.fn() }));
jest.mock('src/modules/channel-providers/channel-automation.resolver', () => ({
    resolveChannelAutomation: jest.fn((channel) => channel),
    loadEffectiveChannelAutomation: jest.fn(),
    readEmergencyStopState: jest.fn(),
}));
const mockMetaChannelService = {
    listByShop: jest.fn(),
    disconnect: jest.fn(),
    reconnect: jest.fn(),
};
jest.mock('src/modules/channel-providers/meta-channel.service', () => mockMetaChannelService);
jest.mock('src/modules/channel-providers/meta-oauth.service', () => ({
    initiateOAuth: jest.fn(),
    handleCallback: jest.fn(),
    connectPage: jest.fn(),
}));
const mockIsHistoryImportAvailable = jest.fn();
jest.mock('src/modules/channel-providers/meta-portfolio-discovery.service', () => ({
    isHistoryImportAvailable: (...args) => mockIsHistoryImportAvailable(...args),
}));
jest.mock('src/modules/channel-providers/provider.registry', () => ({ getProvider: jest.fn() }));
const mockHistoryService = {
    getStatus: jest.fn(),
    startHistoryImport: jest.fn(),
    cancelForChannel: jest.fn(),
};
jest.mock('src/modules/channel-providers/meta-history-import.service', () => mockHistoryService);

const controller = require('../meta-channel.controller');

const SHOP_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_SHOP_ID = '99999999-9999-4999-8999-999999999999';
const CHANNEL_ID = '22222222-2222-4222-8222-222222222222';
const channel = {
    id: CHANNEL_ID,
    shop_id: SHOP_ID,
    platform: 'facebook',
    status: 'CONNECTED',
    connection_path: 'portfolio',
};

function mkRes() {
    const res = {};
    res.json = jest.fn().mockReturnValue(res);
    res.status = jest.fn().mockReturnValue(res);
    return res;
}

beforeEach(() => {
    jest.clearAllMocks();
    mockIsHistoryImportAvailable.mockResolvedValue(true);
    mockMetaChannel.findByPk.mockResolvedValue(channel);
    mockHistoryService.getStatus.mockResolvedValue({ status: 'NOT_STARTED', eligible: true });
    mockHistoryService.startHistoryImport.mockResolvedValue({ status: 'QUEUED', eligible: true });
    mockHistoryService.cancelForChannel.mockResolvedValue(undefined);
});

describe('history-import endpoints — server-side gate and tenant isolation', () => {
    test.each(['getHistoryImport', 'startHistoryImport'])(
        '%s: env+shop gate off returns 409 FEATURE_DISABLED before reading any channel',
        async (handler) => {
            mockIsHistoryImportAvailable.mockResolvedValue(false);
            const res = mkRes();
            const next = jest.fn((err) => {
                expect(err.statusCode).toBe(409);
                expect(err.code).toBe('FEATURE_DISABLED');
            });
            await controller[handler]({ params: { channelId: CHANNEL_ID }, user: { shopId: SHOP_ID } }, res, next);
            expect(next).toHaveBeenCalled();
            expect(mockMetaChannel.findByPk).not.toHaveBeenCalled();
            expect(mockHistoryService.getStatus).not.toHaveBeenCalled();
            expect(mockHistoryService.startHistoryImport).not.toHaveBeenCalled();
            expect(res.json).not.toHaveBeenCalled();
        },
    );

    test.each(['getHistoryImport', 'startHistoryImport'])(
        '%s: another shop\'s channel is a 404 and never reaches the import service',
        async (handler) => {
            mockMetaChannel.findByPk.mockResolvedValue({ ...channel, shop_id: OTHER_SHOP_ID });
            const res = mkRes();
            const next = jest.fn((err) => {
                expect(err.statusCode).toBe(404);
            });
            await controller[handler]({ params: { channelId: CHANNEL_ID }, user: { shopId: SHOP_ID } }, res, next);
            expect(next).toHaveBeenCalled();
            expect(mockHistoryService.getStatus).not.toHaveBeenCalled();
            expect(mockHistoryService.startHistoryImport).not.toHaveBeenCalled();
            expect(res.json).not.toHaveBeenCalled();
        },
    );

    test('unknown channel id is a 404 for both handlers', async () => {
        mockMetaChannel.findByPk.mockResolvedValue(null);
        for (const handler of ['getHistoryImport', 'startHistoryImport']) {
            const next = jest.fn((err) => expect(err.statusCode).toBe(404));
            await controller[handler]({ params: { channelId: CHANNEL_ID }, user: { shopId: SHOP_ID } }, mkRes(), next);
            expect(next).toHaveBeenCalled();
        }
        expect(mockHistoryService.getStatus).not.toHaveBeenCalled();
    });

    test('returns the status DTO for the owning shop', async () => {
        const res = mkRes();
        const next = jest.fn();
        await controller.getHistoryImport({ params: { channelId: CHANNEL_ID }, user: { shopId: SHOP_ID } }, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(mockIsHistoryImportAvailable).toHaveBeenCalledWith(SHOP_ID);
        expect(mockHistoryService.getStatus).toHaveBeenCalledWith({ shopId: SHOP_ID, channel });
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: { status: 'NOT_STARTED', eligible: true },
        });
    });

    test('POST starts/resumes the import for the owning shop only', async () => {
        const res = mkRes();
        const next = jest.fn();
        await controller.startHistoryImport({ params: { channelId: CHANNEL_ID }, user: { shopId: SHOP_ID } }, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(mockHistoryService.startHistoryImport).toHaveBeenCalledWith({ shopId: SHOP_ID, channel });
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: { status: 'QUEUED', eligible: true },
        });
    });

    test('disconnect cancels any queued/running import job for that channel', async () => {
        mockMetaChannelService.disconnect.mockResolvedValue({ ...channel, status: 'DISCONNECTED' });
        const res = mkRes();
        const next = jest.fn();
        await controller.disconnect({ params: { channelId: CHANNEL_ID }, user: { shopId: SHOP_ID } }, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(mockHistoryService.cancelForChannel).toHaveBeenCalledWith({
            channelId: CHANNEL_ID,
            shopId: SHOP_ID,
            reason: 'CHANNEL_DISCONNECTED',
        });
    });
});
