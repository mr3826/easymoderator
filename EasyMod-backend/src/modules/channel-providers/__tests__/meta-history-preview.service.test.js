'use strict';

const mockProvider = {
    previewHistory: jest.fn(),
};

jest.mock('../provider.registry', () => ({
    getProvider: jest.fn(() => mockProvider),
}));

jest.mock('../../customer/customer.entity', () => ({
    findAll: jest.fn(),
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

    test('drops messages whose participant is not a tenant-scoped local customer', async () => {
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
        expect(JSON.stringify(result)).not.toContain('unknown-user');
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
});
