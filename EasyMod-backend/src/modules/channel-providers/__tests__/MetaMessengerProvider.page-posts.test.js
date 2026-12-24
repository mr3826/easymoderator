'use strict';

const axios = require('axios');
const config = require('../../../config/config');

jest.mock('axios');

const MetaMessengerProvider = require('../providers/MetaMessengerProvider');

describe('MetaMessengerProvider.listPagePosts', () => {
    let provider;
    const channel = {
        meta_asset_id: '1234567890',
        page_access_token_ct: 'page-secret-token-value',
    };

    beforeEach(() => {
        jest.clearAllMocks();
        config.metaAppSecret = 'app-secret-value';
        provider = new MetaMessengerProvider();
    });

    test('reads only the Page posts edge with minimal fields and appsecret_proof', async () => {
        axios.get.mockResolvedValue({
            data: {
                data: [{ id: '1234567890_1', message: 'Offer', created_time: '2026-12-01T10:00:00+0000' }],
                paging: { next: 'https://raw-next.example/should-not-be-followed' },
            },
        });

        const result = await provider.listPagePosts({ channel, limit: 500, timeoutMs: 1000 });

        expect(axios.get).toHaveBeenCalledTimes(1);
        const [url, options] = axios.get.mock.calls[0];
        expect(url).toMatch(/^https:\/\/graph\.facebook\.com\/v\d+\.\d+\/1234567890\/posts$/);
        expect(options.timeout).toBe(1000);
        expect(options.params).toEqual(expect.objectContaining({
            fields: 'id,message,created_time',
            limit: 10,
            access_token: 'page-secret-token-value',
            appsecret_proof: expect.stringMatching(/^[0-9a-f]{64}$/),
        }));
        // No comments, follower, insight or write parameters.
        expect(options.params).not.toHaveProperty('comment_count');
        expect(options.params).not.toHaveProperty('followers');
        expect(JSON.stringify(options.params)).not.toMatch(/comments|followers|insights|reactions/i);
        expect(result).toEqual({
            posts: [{ id: '1234567890_1', message: 'Offer', created_time: '2026-12-01T10:00:00+0000' }],
            hasMore: true,
        });
        expect(axios.get.mock.calls.some(([calledUrl]) => String(calledUrl).includes('raw-next'))).toBe(false);
    });

    test('caps the requested limit to the contract maximum and floor', async () => {
        axios.get.mockResolvedValue({ data: { data: [] } });

        await provider.listPagePosts({ channel, limit: 0 });
        expect(axios.get.mock.calls[0][1].params.limit).toBe(1);

        await provider.listPagePosts({ channel, limit: 999 });
        expect(axios.get.mock.calls[1][1].params.limit).toBe(10);
    });

    test('rejects a non-numeric page id before any Graph request', async () => {
        await expect(provider.listPagePosts({
            channel: { ...channel, meta_asset_id: '../me' },
        })).rejects.toMatchObject({ status: 502, code: 'PAGE_POSTS_UNAVAILABLE' });
        expect(axios.get).not.toHaveBeenCalled();
    });

    test('maps missing pages_read_engagement grant to a sanitized permission-denied error', async () => {
        for (const code of [10, 200]) {
            axios.get.mockRejectedValueOnce({
                response: {
                    status: 400,
                    data: { error: { code, error_subcode: 2107, message: 'token page-secret-token-value leaked' } },
                },
            });
            const error = await provider.listPagePosts({ channel }).catch((err) => err);
            expect(error).toMatchObject({ status: 409, code: 'PAGE_POSTS_PERMISSION_DENIED' });
            expect(error.message).not.toContain('page-secret-token-value');
        }
    });

    test('maps a revoked/expired Page token to PAGE_POSTS_TOKEN_INVALID', async () => {
        for (const graphError of [{ code: 190 }, { code: 463 }, { code: 190, error_subcode: 463 }]) {
            axios.get.mockRejectedValueOnce({
                response: { status: 401, data: { error: graphError } },
            });
            await expect(provider.listPagePosts({ channel })).rejects.toMatchObject({
                status: 409,
                code: 'PAGE_POSTS_TOKEN_INVALID',
            });
        }
    });

    test('maps any other failure or malformed 200 to PAGE_POSTS_UNAVAILABLE', async () => {
        axios.get.mockRejectedValueOnce(new Error('network exploded with page-secret-token-value'));
        await expect(provider.listPagePosts({ channel })).rejects.toMatchObject({
            status: 502,
            code: 'PAGE_POSTS_UNAVAILABLE',
        });

        axios.get.mockResolvedValueOnce({ data: { unexpected: true } });
        await expect(provider.listPagePosts({ channel })).rejects.toMatchObject({
            status: 502,
            code: 'PAGE_POSTS_UNAVAILABLE',
        });
    });

    test('refuses when the connected channel has no server-held token', async () => {
        await expect(provider.listPagePosts({
            channel: { meta_asset_id: '1234567890', page_access_token_ct: null },
        })).rejects.toMatchObject({ status: 502, code: 'PAGE_POSTS_UNAVAILABLE' });
        expect(axios.get).not.toHaveBeenCalled();
    });
});
