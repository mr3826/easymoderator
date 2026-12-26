'use strict';

/**
 * Step 1 — HTTP seam for PUT /api/conversation/:conversationId/status.
 * The controller must forward the live membership actor + explicit force flag
 * to updateConversationStatus, and surface the service's 409/403 codes.
 */

const mockUpdateConversationStatus = jest.fn();
const mockBulkUpdateStatus = jest.fn();

jest.mock('../conversation.service', () => ({
    updateConversationStatus: (...args) => mockUpdateConversationStatus(...args),
    bulkUpdateStatus: (...args) => mockBulkUpdateStatus(...args),
}));
jest.mock('../../../config/redis', () => ({ cacheRedis: { del: jest.fn(async () => 1) } }));
jest.mock('../../../utils/sse-manager', () => ({ emit: jest.fn() }));
jest.mock('../../../utils/cache.service', () => ({}));
jest.mock('../../channel-providers/meta-channel.service', () => ({}));
jest.mock('../../channel-providers/provider.registry', () => ({ getProvider: jest.fn() }));
jest.mock('../conversation-lock.service', () => ({ acquireForDelivery: jest.fn(), releaseForDelivery: jest.fn() }));
jest.mock('../../policy/policy.engine', () => ({ evaluateOutbound: jest.fn() }));
jest.mock('../../../config/origins', () => ({
    resolvePublicAssetOrigin: jest.fn(() => ''),
    getOrigins: jest.fn(() => []),
}));
jest.mock('../../entities', () => ({
    Conversation: {},
    Message: {},
    Customer: {},
    MetaChannel: {},
    MetaChannelSettings: {},
    User: {},
    UserShop: {},
    Shop: {},
    Subscription: {},
    InboxDeliveryOutbox: {},
}));

const controller = require('../conversation.controller');

const mkRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = jest.fn((code) => { res.statusCode = code; return res; });
    res.json = jest.fn((payload) => { res.body = payload; return res; });
    return res;
};

describe('conversation PUT status controller — actor and force forwarding', () => {
    beforeEach(() => {
        mockUpdateConversationStatus.mockReset();
        mockUpdateConversationStatus.mockResolvedValue({
            id: 'conv-1', shop_id: 'shop-1', hitl: false, status: 'archived', metadata: {},
        });
    });

    test.each([
        ['owner', 'owner-1'],
        ['admin', 'admin-1'],
        ['staff', 'staff-1'],
    ])('forwards actor role %s (and force) to updateConversationStatus', async (role, userId) => {
        const res = mkRes();
        await controller.updateConversationStatus({
            params: { conversationId: 'conv-1' },
            user: { shopId: 'shop-1', userId, role },
            body: { status: 'archived', force: true },
        }, res);

        expect(mockUpdateConversationStatus).toHaveBeenCalledWith(
            'conv-1',
            'shop-1',
            'archived',
            { actor: { userId, role }, force: true },
        );
        expect(res.body.success).toBe(true);
    });

    test('uses req.user.id when userId is absent', async () => {
        await controller.updateConversationStatus({
            params: { conversationId: 'conv-1' },
            user: { shopId: 'shop-1', id: 'user-legacy', role: 'admin' },
            body: { status: 'closed' },
        }, mkRes());

        expect(mockUpdateConversationStatus).toHaveBeenCalledWith(
            'conv-1', 'shop-1', 'closed',
            { actor: { userId: 'user-legacy', role: 'admin' }, force: false },
        );
    });

    test('missing shop id still returns 400 VALIDATION_ERROR before service call', async () => {
        const res = mkRes();
        await controller.updateConversationStatus({
            params: { conversationId: 'conv-1' },
            user: { userId: 'user-1', role: 'staff' },
            body: { status: 'closed' },
        }, res);

        expect(res.statusCode).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(mockUpdateConversationStatus).not.toHaveBeenCalled();
    });

    test.each([
        [409, 'HANDOFF_RESOLUTION_CONFLICT', 'Only the assigned teammate (or an admin/owner) can resolve this handoff'],
        [409, 'CONVERSATION_OWNED_BY_ANOTHER_MEMBER', 'Only the assigned teammate (or an admin/owner) can change this conversation status'],
        [403, 'CONVERSATION_STATUS_FORBIDDEN', 'You do not have permission to change this conversation status'],
    ])('surfaces %s %s from the service', async (statusCode, code, message) => {
        const error = new Error(message);
        error.statusCode = statusCode;
        error.code = code;
        mockUpdateConversationStatus.mockRejectedValueOnce(error);
        const res = mkRes();

        await controller.updateConversationStatus({
            params: { conversationId: 'conv-1' },
            user: { shopId: 'shop-1', userId: 'staff-1', role: 'staff' },
            body: { status: 'closed' },
        }, res);

        expect(res.statusCode).toBe(statusCode);
        expect(res.body).toEqual({
            success: false,
            error: { code, message },
        });
    });
});

describe('conversation PATCH bulk-status controller — actor and force forwarding', () => {
    beforeEach(() => {
        mockBulkUpdateStatus.mockReset();
        mockBulkUpdateStatus.mockResolvedValue({
            requested: 2,
            updated: 1,
            skipped: 1,
            status: 'archived',
            failed: [{ conversation_id: 'conv-other', code: 'CONVERSATION_OWNED_BY_ANOTHER_MEMBER', message: 'no' }],
        });
    });

    test.each([
        ['owner', 'owner-1'],
        ['admin', 'admin-1'],
        ['staff', 'staff-1'],
    ])('forwards actor role %s and force to bulkUpdateStatus', async (role, userId) => {
        const res = mkRes();
        await controller.bulkUpdateStatus({
            user: { shopId: 'shop-1', userId, role },
            body: { conversationIds: ['conv-1', 'conv-other'], status: 'archived', force: true },
        }, res);

        expect(mockBulkUpdateStatus).toHaveBeenCalledWith(
            'shop-1',
            ['conv-1', 'conv-other'],
            'archived',
            { actor: { userId, role }, force: true },
        );
        expect(res.body.success).toBe(true);
        expect(res.body.data.failed).toHaveLength(1);
    });

    test('missing shop id returns 400 before calling the service', async () => {
        const res = mkRes();
        await controller.bulkUpdateStatus({
            user: { userId: 'staff-1', role: 'staff' },
            body: { conversationIds: ['conv-1'], status: 'archived' },
        }, res);

        expect(res.statusCode).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(mockBulkUpdateStatus).not.toHaveBeenCalled();
    });
});
