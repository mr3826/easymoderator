'use strict';

const mockMetaChannel = { findByPk: jest.fn() };
const mockHistoryPreview = { previewHistory: jest.fn() };
const mockPagePosts = { listPagePosts: jest.fn() };
const mockDiscovery = {
    isHistoryPreviewGateEnabled: jest.fn(),
    isPagePostReferenceAvailable: jest.fn(),
};

jest.mock('../meta-channel.entity', () => mockMetaChannel);
jest.mock('../meta-history-preview.service', () => mockHistoryPreview);
jest.mock('../meta-page-posts.service', () => mockPagePosts);
jest.mock('../meta-portfolio-discovery.service', () => mockDiscovery);
jest.mock('../meta-channel.service', () => ({}));
jest.mock('../meta-oauth.service', () => ({}));
jest.mock('../provider.registry', () => ({ getProvider: jest.fn() }));
jest.mock('../meta-channel-settings.entity', () => ({}));
jest.mock('../meta-channel-consent-event.entity', () => ({}));
jest.mock('../channel-automation.resolver', () => ({
    resolveChannelAutomation: jest.fn(),
    loadEffectiveChannelAutomation: jest.fn(),
    readEmergencyStopState: jest.fn(),
}));
jest.mock('src/utils/structured-logger', () => ({ createLogger: jest.fn(() => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() })) }));

const controller = require('../meta-channel.controller');

function response() {
    return { json: jest.fn() };
}

describe('meta-channel.controller history preview', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockDiscovery.isHistoryPreviewGateEnabled.mockReturnValue(true);
    });

    test('gate off returns FEATURE_DISABLED before reading the channel', async () => {
        mockDiscovery.isHistoryPreviewGateEnabled.mockReturnValue(false);
        const next = jest.fn();

        await controller.historyPreview({ params: { channelId: 'channel-1' }, user: { shopId: 'shop-1' } }, response(), next);

        expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 409, code: 'FEATURE_DISABLED' }));
        expect(mockMetaChannel.findByPk).not.toHaveBeenCalled();
    });

    test('cross-tenant channel is a 404 and never reaches the provider adapter', async () => {
        mockMetaChannel.findByPk.mockResolvedValue({ id: 'channel-1', shop_id: 'other-shop' });
        const next = jest.fn();

        await controller.historyPreview({ params: { channelId: 'channel-1' }, user: { shopId: 'shop-1' } }, response(), next);

        expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }));
        expect(mockHistoryPreview.previewHistory).not.toHaveBeenCalled();
    });

    test('requires a connected Facebook channel with a token', async () => {
        mockMetaChannel.findByPk.mockResolvedValue({
            id: 'channel-1', shop_id: 'shop-1', platform: 'facebook', status: 'DISCONNECTED', page_access_token_ct: null,
        });
        const next = jest.fn();

        await controller.historyPreview({ params: { channelId: 'channel-1' }, user: { shopId: 'shop-1' } }, response(), next);

        expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 409, code: 'CHANNEL_NOT_CONNECTED' }));
        expect(mockHistoryPreview.previewHistory).not.toHaveBeenCalled();
    });

    test('returns the isolated read-only DTO', async () => {
        const channel = {
            id: 'channel-1', shop_id: 'shop-1', platform: 'facebook', status: 'CONNECTED', page_access_token_ct: 'decrypted-token',
        };
        const data = { threads: [], partial: false, reason: null };
        mockMetaChannel.findByPk.mockResolvedValue(channel);
        mockHistoryPreview.previewHistory.mockResolvedValue(data);
        const res = response();

        await controller.historyPreview({ params: { channelId: 'channel-1' }, user: { shopId: 'shop-1' } }, res, jest.fn());

        expect(mockHistoryPreview.previewHistory).toHaveBeenCalledWith({ channel, shopId: 'shop-1' });
        expect(res.json).toHaveBeenCalledWith({ success: true, data });
    });
});
