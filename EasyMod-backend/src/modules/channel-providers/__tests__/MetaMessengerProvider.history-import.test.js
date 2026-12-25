'use strict';

const axios = require('axios');
jest.mock('axios');

const config = require('../../../config/config');
const MetaMessengerProvider = require('../providers/MetaMessengerProvider');

const channel = {
    meta_asset_id: '1234567890',
    page_access_token_ct: 'page-token-value',
};

beforeEach(() => {
    jest.clearAllMocks();
    config.metaAppSecret = 'test-secret';
});

describe('MetaMessengerProvider.readHistoryConversationsPage', () => {
    test('pages conversations by cursor with bounded limit and never follows paging.next URLs', async () => {
        axios.get.mockResolvedValue({
            data: {
                data: [
                    { id: 't_1', updated_time: '2026-12-20T10:00:00+0000' },
                    { id: 't_2', updated_time: '2026-12-19T10:00:00+0000' },
                ],
                paging: { cursors: { after: 'cursor-2' }, next: 'https://graph.facebook.com/next?access_token=leak' },
            },
        });
        const provider = new MetaMessengerProvider();
        const result = await provider.readHistoryConversationsPage({
            channel,
            after: 'cursor-1',
            limit: 25,
        });

        expect(axios.get).toHaveBeenCalledTimes(1);
        const [url, options] = axios.get.mock.calls[0];
        expect(url).toMatch(/\/1234567890\/conversations$/);
        expect(options.params).toEqual(expect.objectContaining({
            fields: 'id,updated_time',
            limit: 25,
            after: 'cursor-1',
            access_token: 'page-token-value',
        }));
        expect(options.params.appsecret_proof).toEqual(expect.any(String));
        expect(result).toEqual({
            conversations: [
                { id: 't_1', updatedTime: '2026-12-20T10:00:00+0000' },
                { id: 't_2', updatedTime: '2026-12-19T10:00:00+0000' },
            ],
            nextCursor: 'cursor-2',
            hasMore: true,
        });
    });

    test('slices over-limit responses and reports hasMore without trusting a token-bearing URL', async () => {
        axios.get.mockResolvedValue({
            data: {
                data: [
                    { id: 't_1', updated_time: '2026-12-20T10:00:00+0000' },
                    { id: 't_2', updated_time: '2026-12-19T10:00:00+0000' },
                    { id: 't_3', updated_time: '2026-12-18T10:00:00+0000' },
                ],
                paging: { next: 'https://graph.facebook.com/next' },
            },
        });
        const provider = new MetaMessengerProvider();
        const result = await provider.readHistoryConversationsPage({ channel, limit: 2 });
        expect(result.conversations).toHaveLength(2);
        expect(result.hasMore).toBe(true);
        expect(result.nextCursor).toBeNull();
    });

    test('treats malformed HTTP 200 (non-array data) as unavailable', async () => {
        axios.get.mockResolvedValue({ data: { unexpected: true } });
        const provider = new MetaMessengerProvider();
        await expect(provider.readHistoryConversationsPage({ channel })).rejects.toMatchObject({
            code: 'HISTORY_IMPORT_UNAVAILABLE',
            statusCode: 502,
        });
    });

    test.each([
        [10, 'HISTORY_IMPORT_PERMISSION_DENIED', 409],
        [200, 'HISTORY_IMPORT_PERMISSION_DENIED', 409],
        [294, 'HISTORY_IMPORT_PERMISSION_DENIED', 409],
        [190, 'HISTORY_IMPORT_TOKEN_INVALID', 409],
        [463, 'HISTORY_IMPORT_TOKEN_INVALID', 409],
    ])('maps Graph code %s to %s', async (code, expectedCode, status) => {
        axios.get.mockRejectedValue({
            response: { status: 400, data: { error: { code, message: 'raw provider message' } } },
        });
        const provider = new MetaMessengerProvider();
        const error = await provider.readHistoryConversationsPage({ channel }).catch((err) => err);
        expect(error.code).toBe(expectedCode);
        expect(error.statusCode).toBe(status);
        expect(error.message).toContain('Business Portfolio');
        expect(JSON.stringify(error)).not.toContain('raw provider message');
    });

    test('HTTP 403 maps to permission denial', async () => {
        axios.get.mockRejectedValue({ response: { status: 403, data: {} } });
        const provider = new MetaMessengerProvider();
        await expect(provider.readHistoryConversationsPage({ channel })).rejects.toMatchObject({
            code: 'HISTORY_IMPORT_PERMISSION_DENIED',
        });
    });

    test('transient failures are retryable unavailable (503)', async () => {
        axios.get.mockRejectedValue({
            response: { status: 429, data: { error: { code: 4, is_transient: true, message: 'rate limit' } } },
        });
        const provider = new MetaMessengerProvider();
        const error = await provider.readHistoryConversationsPage({ channel }).catch((err) => err);
        expect(error.code).toBe('HISTORY_IMPORT_UNAVAILABLE');
        expect(error.statusCode).toBe(503);
        expect(error.details).toEqual({ kind: 'transient', retryable: true });
    });

    test('missing token fails closed without any Graph call', async () => {
        const provider = new MetaMessengerProvider();
        await expect(provider.readHistoryConversationsPage({
            channel: { meta_asset_id: '1234567890', page_access_token_ct: null },
        })).rejects.toMatchObject({ code: 'HISTORY_IMPORT_UNAVAILABLE' });
        expect(axios.get).not.toHaveBeenCalled();
    });
});

describe('MetaMessengerProvider.readHistoryMessages', () => {
    test('requests the latest 20 with attachment metadata and strips all URLs', async () => {
        axios.get.mockResolvedValue({
            data: {
                data: [
                    {
                        id: 'm_1',
                        from: { id: 'psid-1' },
                        message: 'Hello there',
                        created_time: '2026-12-20T10:00:00+0000',
                        attachments: {
                            data: [{
                                id: 'att-1',
                                mime_type: 'image/jpeg',
                                name: 'photo.jpg',
                                image_data: { url: 'https://cdn.example/secret-image' },
                                file_url: 'https://cdn.example/file',
                            }],
                        },
                    },
                    {
                        id: 'm_2',
                        from: { id: '1234567890' },
                        message: 'Page reply',
                        created_time: '2026-12-20T10:01:00+0000',
                    },
                ],
            },
        });
        const provider = new MetaMessengerProvider();
        const messages = await provider.readHistoryMessages({
            channel,
            conversationId: 't_1',
            limit: 20,
        });

        expect(axios.get).toHaveBeenCalledTimes(1);
        const [url, options] = axios.get.mock.calls[0];
        expect(url).toMatch(/\/t_1\/messages$/);
        expect(options.params.fields).toBe('id,from,to,message,created_time,attachments{mime_type,name,size}');
        expect(options.params.limit).toBe(20);
        expect(options.params.access_token).toBe('page-token-value');
        expect(messages).toEqual([
            {
                id: 'm_1',
                createdTime: '2026-12-20T10:00:00+0000',
                fromId: 'psid-1',
                text: 'Hello there',
                attachments: [{ type: 'image', name: 'photo.jpg', mime_type: 'image/jpeg' }],
            },
            {
                id: 'm_2',
                createdTime: '2026-12-20T10:01:00+0000',
                fromId: '1234567890',
                text: 'Page reply',
                attachments: [],
            },
        ]);
        // Never stores or fetches attachment URLs; only the metadata GET ran.
        expect(JSON.stringify(messages)).not.toContain('http');
        expect(axios.get).toHaveBeenCalledTimes(1);
    });

    test('attachment-only messages and multiple attachments map to sanitized metadata', async () => {
        axios.get.mockResolvedValue({
            data: {
                data: [{
                    id: 'm_att',
                    from: { id: 'psid-1' },
                    created_time: '2026-12-20T10:00:00+0000',
                    attachments: {
                        data: [
                            { mime_type: 'video/mp4', name: 'vid.mp4', video_data: { url: 'https://x' } },
                            { mime_type: 'application/pdf', name: 'doc.pdf', file_url: 'https://y' },
                        ],
                    },
                }],
            },
        });
        const provider = new MetaMessengerProvider();
        const [message] = await provider.readHistoryMessages({ channel, conversationId: 't_1' });
        expect(message.text).toBe('');
        expect(message.attachments).toEqual([
            { type: 'video', name: 'vid.mp4', mime_type: 'video/mp4' },
            { type: 'file', name: 'doc.pdf', mime_type: 'application/pdf' },
        ]);
    });

    test('falls back to core fields once when Graph rejects the attachments subfield', async () => {
        axios.get
            .mockRejectedValueOnce({
                response: {
                    status: 400,
                    data: { error: { code: 100, message: 'Tried accessing nonexisting field (attachments) on node type' } },
                },
            })
            .mockResolvedValueOnce({
                data: {
                    data: [{
                        id: 'm_1',
                        from: { id: 'psid-1' },
                        message: 'still works',
                        created_time: '2026-12-20T10:00:00+0000',
                    }],
                },
            });
        const provider = new MetaMessengerProvider();
        const messages = await provider.readHistoryMessages({ channel, conversationId: 't_1' });
        expect(axios.get).toHaveBeenCalledTimes(2);
        expect(axios.get.mock.calls[1][1].params.fields).toBe('id,from,to,message,created_time');
        expect(messages[0]).toEqual(expect.objectContaining({ id: 'm_1', text: 'still works', attachments: [] }));
    });

    test('treats malformed HTTP 200 as unavailable', async () => {
        axios.get.mockResolvedValue({ data: { data: 'nope' } });
        const provider = new MetaMessengerProvider();
        await expect(provider.readHistoryMessages({ channel, conversationId: 't_1' })).rejects.toMatchObject({
            code: 'HISTORY_IMPORT_UNAVAILABLE',
        });
    });

    test.each([
        [10, 'HISTORY_IMPORT_PERMISSION_DENIED'],
        [294, 'HISTORY_IMPORT_PERMISSION_DENIED'],
        [190, 'HISTORY_IMPORT_TOKEN_INVALID'],
        [463, 'HISTORY_IMPORT_TOKEN_INVALID'],
    ])('maps Graph code %s on message reads', async (code, expectedCode) => {
        axios.get.mockRejectedValue({
            response: { status: 400, data: { error: { code, message: 'graph error' } } },
        });
        const provider = new MetaMessengerProvider();
        await expect(provider.readHistoryMessages({ channel, conversationId: 't_1' })).rejects.toMatchObject({
            code: expectedCode,
        });
    });
});
