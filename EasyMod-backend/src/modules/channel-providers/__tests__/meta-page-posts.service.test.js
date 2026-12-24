'use strict';

const mockGetProvider = jest.fn();
jest.mock('../provider.registry', () => ({ getProvider: mockGetProvider }));

const { AppError } = require('../../../utils/AppError');
const service = require('../meta-page-posts.service');

function channel(overrides = {}) {
    return {
        id: 'channel-1',
        shop_id: 'shop-1',
        platform: 'facebook',
        status: 'CONNECTED',
        meta_asset_id: '1234567890',
        page_access_token_ct: 'decrypted-page-token',
        ...overrides,
    };
}

describe('meta-page-posts.service', () => {
    beforeEach(() => jest.clearAllMocks());

    test('rejects a cross-tenant channel before reaching the provider', async () => {
        await expect(service.listPagePosts({
            channel: channel({ shop_id: 'other-shop' }),
            shopId: 'shop-1',
        })).rejects.toMatchObject({ status: 404, code: 'INTERNAL_ERROR' });
        expect(mockGetProvider).not.toHaveBeenCalled();
    });

    test('returns sanitized read-only DTO with opaque keys and no provider identifiers', async () => {
        const token = 'page-secret-token-value';
        mockGetProvider.mockReturnValue({
            listPagePosts: jest.fn().mockResolvedValue({
                posts: [
                    { id: '1234567890_old', message: 'Old offer', created_time: '2026-11-01T08:00:00+0000' },
                    { id: '1234567890_new', message: 'New offer', created_time: '2026-12-01T08:00:00+0000' },
                    { id: '1234567890_empty', message: '   ', created_time: '2026-12-02T08:00:00+0000' },
                    { message: 'missing id', created_time: '2026-12-02T08:00:00+0000' },
                ],
                hasMore: false,
            }),
        });

        const result = await service.listPagePosts({ channel: channel(), shopId: 'shop-1' });

        expect(mockGetProvider).toHaveBeenCalledWith('facebook');
        expect(result.posts).toHaveLength(2);
        expect(result.posts.map((post) => post.message)).toEqual(['New offer', 'Old offer']);
        expect(result.posts.every((post) => typeof post.postKey === 'string' && post.postKey.length >= 16)).toBe(true);
        expect(result.posts[0].createdTime).toBe('2026-12-01T08:00:00.000Z');
        expect(result.partial).toBe(true);
        expect(result.reason).toBe('PAGE_POSTS_PARTIAL');
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain('1234567890');
        expect(serialized).not.toContain(token);
        expect(serialized).not.toContain('1234567890_new');
    });

    test('passes the bounded read-only contract to the provider', async () => {
        const listPagePosts = jest.fn().mockResolvedValue({ posts: [], hasMore: false });
        mockGetProvider.mockReturnValue({ listPagePosts });

        const result = await service.listPagePosts({ channel: channel(), shopId: 'shop-1' });

        expect(listPagePosts).toHaveBeenCalledWith({
            channel: expect.objectContaining({ id: 'channel-1' }),
            timeoutMs: 10000,
            limit: 10,
        });
        expect(result).toEqual({ posts: [], partial: false, reason: null });
    });

    test('propagates missing-grant (permission denied) without leaking Graph detail', async () => {
        mockGetProvider.mockReturnValue({
            listPagePosts: jest.fn().mockRejectedValue(
                new AppError('Facebook did not grant permission to read this Page\'s posts.', 409, 'PAGE_POSTS_PERMISSION_DENIED'),
            ),
        });

        await expect(service.listPagePosts({ channel: channel(), shopId: 'shop-1' }))
            .rejects.toMatchObject({ status: 409, code: 'PAGE_POSTS_PERMISSION_DENIED' });
    });

    test('propagates revoked-token errors', async () => {
        mockGetProvider.mockReturnValue({
            listPagePosts: jest.fn().mockRejectedValue(
                new AppError('This Page needs to be reconnected before posts can be shown.', 409, 'PAGE_POSTS_TOKEN_INVALID'),
            ),
        });

        await expect(service.listPagePosts({ channel: channel(), shopId: 'shop-1' }))
            .rejects.toMatchObject({ status: 409, code: 'PAGE_POSTS_TOKEN_INVALID' });
    });

    test('treats a malformed provider result as unavailable, never an empty list', async () => {
        mockGetProvider.mockReturnValue({
            listPagePosts: jest.fn().mockResolvedValue({ posts: null, hasMore: false }),
        });

        await expect(service.listPagePosts({ channel: channel(), shopId: 'shop-1' }))
            .rejects.toMatchObject({ status: 502, code: 'PAGE_POSTS_UNAVAILABLE' });
    });

    test('treats a provider without the read-only adapter as unavailable', async () => {
        mockGetProvider.mockReturnValue({});
        await expect(service.listPagePosts({ channel: channel(), shopId: 'shop-1' }))
            .rejects.toMatchObject({ status: 502, code: 'PAGE_POSTS_UNAVAILABLE' });
    });

    test('caps posts and truncates long messages without marking the list partial', async () => {
        const manyPosts = Array.from({ length: 15 }, (_, index) => ({
            id: `post-${index}`,
            message: 'x'.repeat(3000),
            created_time: '2026-12-01T08:00:00+0000',
        }));
        mockGetProvider.mockReturnValue({
            listPagePosts: jest.fn().mockResolvedValue({ posts: manyPosts, hasMore: true }),
        });

        const result = await service.listPagePosts({ channel: channel(), shopId: 'shop-1' });

        expect(result.posts).toHaveLength(10);
        expect(result.posts[0].message).toHaveLength(2000);
        expect(result.partial).toBe(false);
        expect(result.reason).toBeNull();
    });

    test('skips posts with no text without marking the list partial', async () => {
        mockGetProvider.mockReturnValue({
            listPagePosts: jest.fn().mockResolvedValue({
                posts: [
                    { id: 'post-1', message: 'Visible text', created_time: '2026-12-01T08:00:00+0000' },
                    { id: 'post-2', message: '', created_time: '2026-12-02T08:00:00+0000' },
                    { id: 'post-3', message: '   ', created_time: '2026-12-03T08:00:00+0000' },
                ],
                hasMore: true,
            }),
        });

        const result = await service.listPagePosts({ channel: channel(), shopId: 'shop-1' });

        expect(result.posts.map((post) => post.message)).toEqual(['Visible text']);
        expect(result.partial).toBe(false);
        expect(result.reason).toBeNull();
    });

    test('marks the list partial only for malformed provider rows, including no-text rows beyond the cap', async () => {
        mockGetProvider.mockReturnValue({
            listPagePosts: jest.fn().mockResolvedValue({
                posts: [
                    null,
                    'not-an-object',
                    { id: 'post-1', message: 42, created_time: '2026-12-01T08:00:00+0000' },
                    { id: 'post-2', message: 'Visible text', created_time: '2026-12-02T08:00:00+0000' },
                ],
                hasMore: false,
            }),
        });

        const result = await service.listPagePosts({ channel: channel(), shopId: 'shop-1' });

        expect(result.posts.map((post) => post.message)).toEqual(['Visible text']);
        expect(result.partial).toBe(true);
        expect(result.reason).toBe('PAGE_POSTS_PARTIAL');
    });
});
