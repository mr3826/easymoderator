'use strict';

const mockProvider = {
    previewHistory: jest.fn(),
};

jest.mock('../provider.registry', () => ({
    getProvider: jest.fn(() => mockProvider),
}));

jest.mock('../../customer/customer.entity', () => ({
    findAll: jest.fn(),
    findOne: jest.fn(),
    findOrCreate: jest.fn(),
    create: jest.fn(),
    bulkCreate: jest.fn(),
    update: jest.fn(),
}));

const Customer = require('../../customer/customer.entity');
const service = require('../meta-history-preview.service');

const channel = {
    id: 'channel-1',
    platform: 'facebook',
    meta_asset_id: 'page-1',
};

describe('meta-history-preview.service', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        Customer.findAll.mockResolvedValue([{ channel_user_id: 'user-1', name: 'Known buyer' }]);
    });

    test('shapes owned text messages with opaque keys and local participant labels', async () => {
        mockProvider.previewHistory.mockResolvedValue({
            threads: [{
                id: 'thread-raw-1',
                updated_time: '2026-12-01T10:00:00Z',
                messages: [
                    {
                        id: 'message-raw-1',
                        from: { id: 'user-1' },
                        to: { id: 'page-1' },
                        message: 'Hello from the customer',
                        created_time: '2026-12-01T09:58:00Z',
                    },
                    {
                        id: 'message-raw-2',
                        from: { id: 'page-1' },
                        to: { id: 'user-1' },
                        message: 'Reply from the Page',
                        created_time: '2026-12-01T09:59:00Z',
                    },
                    {
                        id: 'message-raw-2',
                        from: { id: 'page-1' },
                        to: { id: 'user-1' },
                        message: 'duplicate must be dropped',
                        created_time: '2026-12-01T10:00:00Z',
                    },
                    {
                        id: 'message-raw-3',
                        from: { id: 'user-1' },
                        to: { id: 'page-1' },
                        attachments: [{ type: 'image' }],
                        created_time: '2026-12-01T10:01:00Z',
                    },
                    {
                        id: 'message-raw-off-page',
                        from: { id: 'user-2' },
                        to: { id: 'page-2' },
                        message: 'must be dropped',
                        created_time: '2026-12-01T10:02:00Z',
                    },
                ],
            }],
        });

        const result = await service.previewHistory({ channel, shopId: 'shop-1' });

        expect(result.partial).toBe(true);
        expect(result.reason).toBe('HISTORY_PREVIEW_PARTIAL');
        expect(result.threads).toHaveLength(1);
        expect(result.threads[0]).toMatchObject({
            participantLabel: 'Known buyer',
            partial: false,
            messages: [
                { direction: 'inbound', text: 'Hello from the customer' },
                { direction: 'outbound', text: 'Reply from the Page' },
            ],
        });
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain('thread-raw-1');
        expect(serialized).not.toContain('message-raw-1');
        expect(serialized).not.toContain('page-1');
        expect(Customer.findAll).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({
                shop_id: 'shop-1',
                channel_type: 'messenger',
                meta_channel_id: 'channel-1',
            }),
        }));
    });

    test('missing local Customer is privacy-preserving: messages are dropped, no Customer is created, partial is honest', async () => {
        Customer.findAll.mockResolvedValue([]);
        mockProvider.previewHistory.mockResolvedValue({
            threads: [{
                id: 'thread-2',
                messages: [{
                    id: 'message-2',
                    from: { id: 'unknown-user' },
                    to: { id: 'page-1' },
                    message: 'Hello',
                    created_time: '2026-12-01T09:58:00Z',
                }],
            }],
        });

        const result = await service.previewHistory({ channel, shopId: 'shop-1' });

        expect(result.threads).toEqual([]);
        expect(result.partial).toBe(true);
        expect(JSON.stringify(result)).not.toContain('unknown-user');
        expect(Customer.findOrCreate).not.toHaveBeenCalled();
        expect(Customer.create).not.toHaveBeenCalled();
        expect(Customer.bulkCreate).not.toHaveBeenCalled();
        expect(Customer.update).not.toHaveBeenCalled();
        expect(Customer.findOne).not.toHaveBeenCalled();
    });

    test('a mixed thread keeps only known-customer messages, marks partial and never leaks the unknown PSID', async () => {
        Customer.findAll.mockResolvedValue([{ channel_user_id: 'user-1', name: 'Known buyer' }]);
        mockProvider.previewHistory.mockResolvedValue({
            threads: [{
                id: 'thread-mixed-user',
                messages: [
                    { id: 'm-1', from: { id: 'user-1' }, to: { id: 'page-1' }, message: 'Known', created_time: '2026-12-01T09:58:00Z' },
                    { id: 'm-2', from: { id: 'unknown-user' }, to: { id: 'page-1' }, message: 'Unknown', created_time: '2026-12-01T09:59:00Z' },
                ],
            }],
        });

        const result = await service.previewHistory({ channel, shopId: 'shop-1' });

        expect(result.partial).toBe(true);
        expect(result.threads).toHaveLength(1);
        expect(result.threads[0].messages).toHaveLength(1);
        expect(result.threads[0].messages[0].text).toBe('Known');
        expect(JSON.stringify(result)).not.toContain('unknown-user');
        expect(Customer.create).not.toHaveBeenCalled();
    });

    test('drops an ambiguous thread instead of assigning its label from the last message', async () => {
        Customer.findAll.mockResolvedValue([
            { channel_user_id: 'user-1', name: 'Known buyer' },
            { channel_user_id: 'user-2', name: 'Another buyer' },
        ]);
        mockProvider.previewHistory.mockResolvedValue({
            threads: [{
                id: 'thread-mixed',
                messages: [
                    { id: 'message-a', from: { id: 'user-1' }, to: { id: 'page-1' }, message: 'A', created_time: '2026-12-01T09:58:00Z' },
                    { id: 'message-b', from: { id: 'user-2' }, to: { id: 'page-1' }, message: 'B', created_time: '2026-12-01T09:59:00Z' },
                ],
            }],
        });

        const result = await service.previewHistory({ channel, shopId: 'shop-1' });

        expect(result.partial).toBe(true);
        expect(result.threads).toEqual([]);
    });

    test('rejects a provider reference explicitly typed as another Page', async () => {
        mockProvider.previewHistory.mockResolvedValue({
            threads: [{
                id: 'thread-other-page',
                messages: [{
                    id: 'message-other-page',
                    from: { id: 'page-2', type: 'page' },
                    to: { id: 'page-1', type: 'page' },
                    message: 'foreign page message',
                    created_time: '2026-12-01T09:58:00Z',
                }],
            }],
        });

        const result = await service.previewHistory({ channel, shopId: 'shop-1' });

        expect(result.threads).toEqual([]);
        expect(JSON.stringify(result)).not.toContain('page-2');
    });

    test('fails closed when the provider adapter is unavailable', async () => {
        mockProvider.previewHistory = undefined;

        await expect(service.previewHistory({ channel, shopId: 'shop-1' })).rejects.toMatchObject({
            status: 502,
            code: 'HISTORY_PREVIEW_UNAVAILABLE',
        });
    });

    test.each([
        ['null result', null],
        ['missing threads array', {}],
        ['non-array threads', { threads: {} }],
    ])('malformed provider result (%s) fails closed instead of returning empty history', async (_label, raw) => {
        mockProvider.previewHistory = jest.fn().mockResolvedValue(raw);

        await expect(service.previewHistory({ channel, shopId: 'shop-1' })).rejects.toMatchObject({
            status: 502,
            code: 'HISTORY_PREVIEW_UNAVAILABLE',
        });
    });

    test('exactly 10 threads x 20 text messages are accepted with opaque unique keys and no partial flag', async () => {
        Customer.findAll.mockResolvedValue([{ channel_user_id: 'user-1', name: 'Known buyer' }]);
        const threadFixtures = Array.from({ length: 10 }, (_, t) => ({
            id: `thread-raw-${t}`,
            updated_time: `2026-12-01T10:${String(t).padStart(2, '0')}:00Z`,
            messages: Array.from({ length: 20 }, (_, m) => ({
                id: `message-raw-${t}-${m}`,
                from: { id: m % 2 === 0 ? 'user-1' : 'page-1' },
                to: { id: m % 2 === 0 ? 'page-1' : 'user-1' },
                message: `Text ${t}-${m}`,
                created_time: `2026-12-01T09:${String(m).padStart(2, '0')}:00Z`,
            })),
        }));
        mockProvider.previewHistory = jest.fn().mockResolvedValue({ threads: threadFixtures, hasMoreThreads: false });

        const first = await service.previewHistory({ channel, shopId: 'shop-1' });
        const second = await service.previewHistory({ channel, shopId: 'shop-1' });

        expect(first.partial).toBe(false);
        expect(first.threads).toHaveLength(10);
        for (const thread of first.threads) {
            expect(thread.messages).toHaveLength(20);
            expect(thread.partial).toBe(false);
            expect(thread.participantLabel).toBe('Known buyer');
        }
        const serialized = JSON.stringify(first);
        expect(serialized).not.toContain('thread-raw-');
        expect(serialized).not.toContain('message-raw-');
        expect(serialized).not.toContain('page-1');
        expect(serialized).not.toContain('user-1');
        // Per-response opaque keys differ between calls.
        const firstKeys = new Set(first.threads.flatMap((thread) => [
            thread.threadKey, ...thread.messages.map((message) => message.messageKey),
        ]));
        const secondKeys = new Set(second.threads.flatMap((thread) => [
            thread.threadKey, ...thread.messages.map((message) => message.messageKey),
        ]));
        expect([...firstKeys].some((key) => secondKeys.has(key))).toBe(false);
    });

    test('provider over-limit results are defensively sliced and disclosed as partial', async () => {
        Customer.findAll.mockResolvedValue([{ channel_user_id: 'user-1', name: 'Known buyer' }]);
        const threads = Array.from({ length: 11 }, (_, t) => ({
            id: `raw-thread-${t}`,
            messages: Array.from({ length: 25 }, (_, m) => ({
                id: `raw-msg-${t}-${m}`,
                from: { id: 'user-1' },
                to: { id: 'page-1' },
                message: `M${m}`,
                created_time: '2026-12-01T09:00:00Z',
            })),
        }));
        mockProvider.previewHistory = jest.fn().mockResolvedValue({ threads, hasMoreThreads: false });

        const result = await service.previewHistory({ channel, shopId: 'shop-1' });

        expect(result.partial).toBe(true);
        expect(result.threads).toHaveLength(10);
        expect(result.threads[0].messages).toHaveLength(20);
        expect(result.threads[0].partial).toBe(true);
    });
});
