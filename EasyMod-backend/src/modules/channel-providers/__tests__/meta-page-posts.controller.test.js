'use strict';

const mockMetaChannel = { findByPk: jest.fn() };
const mockPagePosts = { listPagePosts: jest.fn() };
const mockDiscovery = {
    isHistoryPreviewGateEnabled: jest.fn(),
    isPagePostReferenceAvailable: jest.fn(),
};

jest.mock('../meta-channel.entity', () => mockMetaChannel);
jest.mock('../meta-history-preview.service', () => ({ previewHistory: jest.fn() }));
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

describe('meta-channel.controller page post reference', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockDiscovery.isPagePostReferenceAvailable.mockResolvedValue(true);
    });

    test('flag off for this shop returns FEATURE_DISABLED before reading the channel', async () => {
        mockDiscovery.isPagePostReferenceAvailable.mockResolvedValue(false);
        const next = jest.fn();

        await controller.pagePosts(
            { params: { channelId: 'channel-1' }, user: { shopId: 'shop-other' } },
            response(),
            next,
        );

        expect(mockDiscovery.isPagePostReferenceAvailable).toHaveBeenCalledWith('shop-other');
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 409, code: 'FEATURE_DISABLED' }));
        expect(mockMetaChannel.findByPk).not.toHaveBeenCalled();
        expect(mockPagePosts.listPagePosts).not.toHaveBeenCalled();
    });

    test('an unlisted shop sees no Page post data even when another shop is allowlisted', async () => {
        mockDiscovery.isPagePostReferenceAvailable.mockImplementation(async (shopId) => shopId === 'shop-allow');
        const next = jest.fn();

        await controller.pagePosts(
            { params: { channelId: 'channel-1' }, user: { shopId: 'shop-other' } },
            response(),
            next,
        );

        expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 409, code: 'FEATURE_DISABLED' }));
        expect(mockMetaChannel.findByPk).not.toHaveBeenCalled();
        expect(mockPagePosts.listPagePosts).not.toHaveBeenCalled();
    });

    test('cross-tenant channel is a 404 and never reaches the service or provider', async () => {
        mockMetaChannel.findByPk.mockResolvedValue({ id: 'channel-1', shop_id: 'other-shop' });
        const next = jest.fn();

        await controller.pagePosts(
            { params: { channelId: 'channel-1' }, user: { shopId: 'shop-1' } },
            response(),
            next,
        );

        expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }));
        expect(mockPagePosts.listPagePosts).not.toHaveBeenCalled();
    });

    test('requires a connected Facebook channel with a server-held token', async () => {
        mockMetaChannel.findByPk.mockResolvedValue({
            id: 'channel-1',
            shop_id: 'shop-1',
            platform: 'facebook',
            status: 'DISCONNECTED',
            page_access_token_ct: null,
        });
        const next = jest.fn();

        await controller.pagePosts(
            { params: { channelId: 'channel-1' }, user: { shopId: 'shop-1' } },
            response(),
            next,
        );

        expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 409, code: 'CHANNEL_NOT_CONNECTED' }));
        expect(mockPagePosts.listPagePosts).not.toHaveBeenCalled();
    });

    test('returns the isolated read-only DTO', async () => {
        const channel = {
            id: 'channel-1',
            shop_id: 'shop-1',
            platform: 'facebook',
            status: 'CONNECTED',
            page_access_token_ct: 'decrypted-token',
        };
        const data = { posts: [], partial: false, reason: null };
        mockMetaChannel.findByPk.mockResolvedValue(channel);
        mockPagePosts.listPagePosts.mockResolvedValue(data);
        const res = response();

        await controller.pagePosts(
            { params: { channelId: 'channel-1' }, user: { shopId: 'shop-1' } },
            res,
            jest.fn(),
        );

        expect(mockPagePosts.listPagePosts).toHaveBeenCalledWith({ channel, shopId: 'shop-1' });
        expect(res.json).toHaveBeenCalledWith({ success: true, data });
    });

    test('forwards permission-denied and revoked-token errors from the service', async () => {
        mockMetaChannel.findByPk.mockResolvedValue({
            id: 'channel-1',
            shop_id: 'shop-1',
            platform: 'facebook',
            status: 'CONNECTED',
            page_access_token_ct: 'decrypted-token',
        });
        for (const [status, code] of [[409, 'PAGE_POSTS_PERMISSION_DENIED'], [409, 'PAGE_POSTS_TOKEN_INVALID']]) {
            mockPagePosts.listPagePosts.mockRejectedValueOnce(
                Object.assign(new Error(code), { status, code }),
            );
            const next = jest.fn();
            await controller.pagePosts(
                { params: { channelId: 'channel-1' }, user: { shopId: 'shop-1' } },
                response(),
                next,
            );
            expect(next).toHaveBeenCalledWith(expect.objectContaining({ status, code }));
        }
    });
});
