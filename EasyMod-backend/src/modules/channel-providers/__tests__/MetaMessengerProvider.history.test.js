'use strict';

const axios = require('axios');
const config = require('../../../config/config');

jest.mock('axios');
jest.mock('../meta-authorization-recovery.service', () => ({ recoverInvalidToken: jest.fn() }));

const MetaMessengerProvider = require('../providers/MetaMessengerProvider');

describe('MetaMessengerProvider.previewHistory', () => {
    let provider;
    const channel = {
        meta_asset_id: 'page-1',
        page_access_token_ct: 'page-secret-token',
    };

    beforeEach(() => {
        jest.clearAllMocks();
        config.metaAppSecret = 'app-secret';
        provider = new MetaMessengerProvider();
    });

    test('reads one conversation edge and one message edge per thread without following paging URLs', async () => {
        axios.get.mockImplementation(async (url) => {
            if (String(url).endsWith('/page-1/conversations')) {
                return { data: { data: [{ id: 'thread-1', updated_time: '2026-12-01T10:00:00Z' }], paging: { next: 'https://raw-next.example' } } };
            }
            return { data: { data: [{
                id: 'message-1',
                from: { id: 'user-1' },
                to: { id: 'page-1' },
                message: 'Hello',
                created_time: '2026-12-01T09:59:00Z',
            }], paging: { next: 'https://raw-message-next.example' } } };
        });

        const result = await provider.previewHistory({ channel, timeoutMs: 1000 });

        expect(result).toEqual(expect.objectContaining({ hasMoreThreads: true }));
        expect(result.threads[0].hasMore).toBe(true);
        expect(axios.get).toHaveBeenCalledTimes(2);
        expect(axios.get.mock.calls[0][1]).toEqual(expect.objectContaining({
            timeout: expect.any(Number),
            params: expect.objectContaining({
                fields: 'id,updated_time',
                limit: 10,
                access_token: 'page-secret-token',
            }),
        }));
        expect(axios.get.mock.calls[1][1].params.fields).toBe('id,from,to,message,created_time');
        expect(axios.get.mock.calls.some(([url]) => String(url).includes('raw-next'))).toBe(false);
    });

    test('retries one transient Graph failure within the shared deadline', async () => {
        axios.get
            .mockRejectedValueOnce(Object.assign(new Error('temporary'), { response: { status: 503 } }))
            .mockResolvedValueOnce({ data: { data: [], paging: {} } });

        await expect(provider.previewHistory({ channel, timeoutMs: 1000 })).resolves.toEqual({
            threads: [],
            hasMoreThreads: false,
        });
        expect(axios.get).toHaveBeenCalledTimes(2);
    });

    test('never exceeds eleven Graph calls even when ten threads are returned', async () => {
        axios.get.mockImplementation(async (url) => {
            if (String(url).endsWith('/conversations')) {
                return { data: { data: Array.from({ length: 10 }, (_, index) => ({ id: `thread-${index}` })) } };
            }
            return { data: { data: [] } };
        });

        await provider.previewHistory({ channel });

        expect(axios.get).toHaveBeenCalledTimes(11);
    });

    test('maps a Graph refusal to the sanitized unavailable error', async () => {
        axios.get.mockRejectedValue(new Error('token page-secret-token leaked'));

        await expect(provider.previewHistory({ channel })).rejects.toMatchObject({
            status: 502,
            code: 'HISTORY_PREVIEW_UNAVAILABLE',
        });
    });
});
