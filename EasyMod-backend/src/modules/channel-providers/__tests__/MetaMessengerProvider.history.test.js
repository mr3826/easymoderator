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
        expect(axios.get.mock.calls[1][1].params.limit).toBe(20);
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

    test('valid empty conversations response is an honest empty result', async () => {
        axios.get.mockResolvedValueOnce({ data: { data: [], paging: {} } });

        await expect(provider.previewHistory({ channel })).resolves.toEqual({
            threads: [],
            hasMoreThreads: false,
        });
        expect(axios.get).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['missing data array', { data: {} }],
        ['null data array', { data: { data: null } }],
        ['non-array data', { data: { data: 'unexpected' } }],
    ])('malformed HTTP 200 conversations (%s) is unavailable, never an empty history', async (_label, body) => {
        axios.get.mockResolvedValueOnce(body);

        await expect(provider.previewHistory({ channel })).rejects.toMatchObject({
            status: 502,
            code: 'HISTORY_PREVIEW_UNAVAILABLE',
        });
        expect(axios.get).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['missing data array', { data: {} }],
        ['null data array', { data: { data: null } }],
    ])('malformed HTTP 200 messages (%s) is unavailable, never fabricated empty messages', async (_label, messageBody) => {
        axios.get
            .mockResolvedValueOnce({ data: { data: [{ id: 'thread-1', updated_time: '2026-12-01T10:00:00Z' }] } })
            .mockResolvedValueOnce(messageBody);

        await expect(provider.previewHistory({ channel })).rejects.toMatchObject({
            status: 502,
            code: 'HISTORY_PREVIEW_UNAVAILABLE',
        });
        expect(axios.get).toHaveBeenCalledTimes(2);
    });

    test('exactly 10 threads and 20 messages per thread are accepted without a partial marker', async () => {
        const threadIds = Array.from({ length: 10 }, (_, index) => `thread-${index}`);
        const messageRows = Array.from({ length: 20 }, (_, index) => ({
            id: `message-${index}`,
            from: { id: 'user-1' },
            to: { id: 'page-1' },
            message: `message ${index}`,
            created_time: '2026-12-01T09:59:00Z',
        }));
        axios.get.mockImplementation(async (url) => {
            if (String(url).endsWith('/conversations')) {
                return { data: { data: threadIds.map((id) => ({ id, updated_time: '2026-12-01T10:00:00Z' })) } };
            }
            return { data: { data: messageRows } };
        });

        const result = await provider.previewHistory({ channel });

        expect(result.hasMoreThreads).toBe(false);
        expect(result.threads).toHaveLength(10);
        for (const thread of result.threads) {
            expect(thread.messages).toHaveLength(20);
            expect(thread.hasMore).toBe(false);
        }
        expect(axios.get).toHaveBeenCalledTimes(11);
    });

    test('over-limit responses are sliced and disclosed as partial even without paging.next', async () => {
        const threadRows = Array.from({ length: 11 }, (_, index) => ({ id: `thread-${index}`, updated_time: '2026-12-01T10:00:00Z' }));
        const messageRows = Array.from({ length: 21 }, (_, index) => ({
            id: `message-${index}`,
            from: { id: 'user-1' },
            to: { id: 'page-1' },
            message: `m${index}`,
            created_time: '2026-12-01T09:59:00Z',
        }));
        axios.get.mockImplementation(async (url) => {
            if (String(url).endsWith('/conversations')) return { data: { data: threadRows } };
            return { data: { data: messageRows } };
        });

        const result = await provider.previewHistory({ channel });

        expect(result.hasMoreThreads).toBe(true);
        expect(result.threads).toHaveLength(10);
        expect(result.threads[0].messages).toHaveLength(20);
        expect(result.threads[0].hasMore).toBe(true);
    });

    test('a transient retry consumes the 11-call cap and returns a partial honest result', async () => {
        // First messages call succeeds after one transient retry; remaining
        // threads consume the rest of the 11-call budget and the cap is honest.
        let messageCalls = 0;
        axios.get.mockImplementation(async (url) => {
            if (String(url).endsWith('/conversations')) {
                return { data: { data: Array.from({ length: 10 }, (_, index) => ({ id: `thread-${index}` })) } };
            }
            messageCalls += 1;
            if (messageCalls === 1) throw Object.assign(new Error('temporary'), { response: { status: 503 } });
            return { data: { data: [] } };
        });

        const result = await provider.previewHistory({ channel });

        expect(axios.get).toHaveBeenCalledTimes(11);
        expect(result.hasMoreThreads).toBe(true);
        expect(result.threads.length).toBeLessThan(10);
    });

    test('the shared elapsed budget stops further Graph calls once exhausted', async () => {
        let clock = 1_000_000;
        const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => clock);
        try {
            axios.get.mockImplementation(async (url) => {
                if (String(url).endsWith('/conversations')) {
                    clock += 1001;
                    return { data: { data: [{ id: 'thread-1' }] } };
                }
                throw new Error('must not be requested after the deadline');
            });

            await expect(provider.previewHistory({ channel, timeoutMs: 1000 })).rejects.toMatchObject({
                status: 502,
                code: 'HISTORY_PREVIEW_UNAVAILABLE',
            });
            expect(axios.get).toHaveBeenCalledTimes(1);
        } finally {
            nowSpy.mockRestore();
        }
    });

    test('uses the requested exact caps in the conversation query', async () => {
        axios.get.mockResolvedValueOnce({ data: { data: [] } });

        await provider.previewHistory({ channel, maxThreads: 10, maxMessages: 20 });

        expect(axios.get.mock.calls[0][1].params.limit).toBe(10);
    });
});
