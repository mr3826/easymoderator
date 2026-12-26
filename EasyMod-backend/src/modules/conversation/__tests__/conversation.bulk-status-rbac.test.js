'use strict';

/**
 * Step 1 extension — role + ownership checks on PATCH /api/conversation/bulk-status.
 * Same matrix as single status endpoints; denied chats are returned in `failed`
 * and the remaining chats continue. No other bulk behaviour is changed.
 */

const { Op } = require('sequelize');

const makeConversation = (id, over = {}) => {
    const row = {
        id,
        shop_id: 'shop-1',
        channel: 'messenger',
        customer_id: `cust-${id}`,
        hitl: false,
        status: 'active',
        assignee_id: null,
        resolution_note: null,
        resolved_at: null,
        metadata: {},
        ...over,
    };
    row.update = jest.fn(async (fields) => { Object.assign(row, fields); return row; });
    return row;
};

const mockConversationModel = {
    findOne: jest.fn(),
    findAll: jest.fn(),
    update: jest.fn(),
};

jest.mock('../../entities', () => ({
    Conversation: mockConversationModel,
    Message: { findAll: jest.fn(async () => []), findOne: jest.fn(async () => null) },
    Customer: {},
    MetaChannel: {},
    MetaChannelSettings: {},
    InboxDeliveryOutbox: {},
    UserShop: { findOne: jest.fn(async () => ({ user_id: 'member-1', shop_id: 'shop-1' })) },
    User: { findAll: jest.fn(async () => []) },
    AuditLog: { create: jest.fn(async () => ({})) },
}));
jest.mock('../../subscription/subscription.service', () => ({ trackUsage: jest.fn() }));
jest.mock('../../shop/shop.service', () => ({ getShopAiSettings: jest.fn(async () => ({ automation_mode: 'AUTO' })) }));
jest.mock('../../shop/ai-reply-mode', () => ({
    ...jest.requireActual('../../shop/ai-reply-mode'),
    getEffectiveAiReplyMode: jest.fn(async () => 'MANUAL'),
}));
jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: { getDialect: () => 'sqlite', transaction: undefined },
}));
jest.mock('../../../utils/structured-logger', () => ({
    createLogger: jest.fn(() => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() })),
}));
jest.mock('../../../utils/sse-manager', () => ({ emit: jest.fn() }));
jest.mock('../../../config/redis', () => ({
    cacheRedis: { set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1) },
}));
jest.mock('../conversation-lock.service', () => ({
    acquireForDelivery: jest.fn(async () => ({ available: true, success: true, lockId: 'lock-1' })),
    releaseLock: jest.fn(async () => {}),
}));

const entities = require('../../entities');
const conversationService = require('../conversation.service');

const actorFor = (role) => ({
    owner: { userId: 'owner-1', role: 'owner' },
    admin: { userId: 'admin-1', role: 'admin' },
    staff: { userId: 'staff-1', role: 'staff' },
}[role]);

let rows;

const installRows = (list) => {
    rows = new Map(list.map((row) => [String(row.id), row]));
    mockConversationModel.findOne.mockImplementation(async ({ where }) => rows.get(String(where.id)) || null);
    mockConversationModel.findAll.mockImplementation(async ({ where }) => {
        const ids = where?.id?.[Op.in] || [];
        return ids.map((id) => rows.get(String(id))).filter((row) => row && row.shop_id === where.shop_id);
    });
    mockConversationModel.update.mockImplementation(async ({ status }, { where }) => {
        const ids = where?.id?.[Op.in] || [];
        let count = 0;
        for (const id of ids) {
            const row = rows.get(String(id));
            if (!row || row.shop_id !== where.shop_id) continue;
            row.status = status;
            row.update = row.update || jest.fn();
            count += 1;
        }
        return [count];
    });
};

const mixedChats = () => [
    makeConversation('conv-unassigned', { status: 'active', assignee_id: null }),
    makeConversation('conv-own', { status: 'active', assignee_id: 'staff-1', hitl: true }),
    makeConversation('conv-other', { status: 'active', assignee_id: 'other-staff', hitl: true }),
];

beforeEach(() => {
    jest.clearAllMocks();
    entities.Message.findAll.mockResolvedValue([]);
    entities.Message.findOne.mockResolvedValue(null);
    entities.AuditLog.create.mockResolvedValue({});
    installRows(mixedChats());
});

describe('bulk status closed — role + ownership with per-chat failures', () => {
    test('staff closes unassigned + own chats and gets a failure for another member\'s chat; the rest continue', async () => {
        const result = await conversationService.bulkUpdateStatus(
            'shop-1',
            ['conv-unassigned', 'conv-own', 'conv-other'],
            'closed',
            { actor: actorFor('staff') },
        );

        expect(result).toMatchObject({
            requested: 3,
            updated: 2,
            skipped: 1,
            status: 'closed',
            updated_conversation_ids: ['conv-unassigned', 'conv-own'],
        });
        expect(result.failed).toEqual([{
            conversation_id: 'conv-other',
            code: 'HANDOFF_RESOLUTION_CONFLICT',
            message: expect.any(String),
        }]);
        expect(rows.get('conv-unassigned').status).toBe('closed');
        expect(rows.get('conv-own').status).toBe('closed');
        expect(rows.get('conv-other').status).toBe('active');
    });

    test.each(['owner', 'admin'])('%s may close every chat in the shop', async (role) => {
        const result = await conversationService.bulkUpdateStatus(
            'shop-1',
            ['conv-unassigned', 'conv-own', 'conv-other'],
            'closed',
            { actor: actorFor(role) },
        );

        expect(result).toMatchObject({ updated: 3, skipped: 0, failed: [] });
        expect(result.updated_conversation_ids).toEqual(['conv-unassigned', 'conv-own', 'conv-other']);
        for (const row of rows.values()) expect(row.status).toBe('closed');
    });

    test('staff force:true is inert on another member\'s chat but does not block allowed chats', async () => {
        const result = await conversationService.bulkUpdateStatus(
            'shop-1',
            ['conv-own', 'conv-other'],
            'closed',
            { actor: actorFor('staff'), force: true },
        );

        expect(result).toMatchObject({ updated: 1, skipped: 1 });
        expect(result.updated_conversation_ids).toEqual(['conv-own']);
        expect(result.failed).toEqual([expect.objectContaining({
            conversation_id: 'conv-other',
            code: 'HANDOFF_RESOLUTION_CONFLICT',
        })]);
        expect(rows.get('conv-other').status).toBe('active');
    });

    test('owner force:true on another member\'s chat is allowed and audited as forced', async () => {
        const result = await conversationService.bulkUpdateStatus(
            'shop-1',
            ['conv-other'],
            'closed',
            { actor: actorFor('owner'), force: true },
        );

        expect(result).toMatchObject({ updated: 1, failed: [] });
        expect(rows.get('conv-other').status).toBe('closed');
        expect(entities.AuditLog.create).toHaveBeenCalledTimes(1);
        expect(entities.AuditLog.create.mock.calls[0][0].metadata).toMatchObject({
            forced: true,
            actor_role: 'owner',
            from: { status: 'active' },
            to: { status: 'closed' },
        });
    });

    test('unknown role fails every chat with 403 code and updates nothing', async () => {
        const result = await conversationService.bulkUpdateStatus(
            'shop-1',
            ['conv-unassigned', 'conv-own', 'conv-other'],
            'closed',
            { actor: { userId: 'user-1', role: 'agent' } },
        );

        expect(result).toMatchObject({ requested: 3, updated: 0, skipped: 3, updated_conversation_ids: [] });
        expect(result.failed).toHaveLength(3);
        for (const failure of result.failed) {
            expect(failure).toMatchObject({ code: 'CONVERSATION_STATUS_FORBIDDEN', message: expect.any(String) });
        }
        for (const row of rows.values()) expect(row.status).toBe('active');
    });
});

describe('bulk status non-closed — role + ownership with per-chat failures', () => {
    test('staff archiving mixed chats updates own/unassigned only and reports the other member\'s chat', async () => {
        const result = await conversationService.bulkUpdateStatus(
            'shop-1',
            ['conv-unassigned', 'conv-own', 'conv-other'],
            'archived',
            { actor: actorFor('staff') },
        );

        expect(result).toMatchObject({ requested: 3, updated: 2, skipped: 1, status: 'archived' });
        expect(result.failed).toEqual([{
            conversation_id: 'conv-other',
            code: 'CONVERSATION_OWNED_BY_ANOTHER_MEMBER',
            message: expect.any(String),
        }]);
        expect(rows.get('conv-unassigned').status).toBe('archived');
        expect(rows.get('conv-own').status).toBe('archived');
        expect(rows.get('conv-other').status).toBe('active');
        // Only the allowed ids reach the existing bulk update.
        expect(mockConversationModel.update).toHaveBeenCalledWith(
            { status: 'archived' },
            expect.objectContaining({
                where: { shop_id: 'shop-1', id: { [Op.in]: ['conv-unassigned', 'conv-own'] } },
            }),
        );
    });

    test.each(['owner', 'admin'])('%s may archive every chat in the shop', async (role) => {
        const result = await conversationService.bulkUpdateStatus(
            'shop-1',
            ['conv-unassigned', 'conv-own', 'conv-other'],
            'archived',
            { actor: actorFor(role) },
        );

        expect(result).toMatchObject({ updated: 3, skipped: 0, failed: [] });
        for (const row of rows.values()) expect(row.status).toBe('archived');
    });

    test('staff unarchiving another member\'s archived chat gets a failure and continues with own', async () => {
        installRows([
            makeConversation('conv-own', { status: 'archived', assignee_id: 'staff-1' }),
            makeConversation('conv-other', { status: 'archived', assignee_id: 'other-staff' }),
        ]);

        const result = await conversationService.bulkUpdateStatus(
            'shop-1',
            ['conv-own', 'conv-other'],
            'active',
            { actor: actorFor('staff') },
        );

        expect(result).toMatchObject({ requested: 2, updated: 1, skipped: 1 });
        expect(result.failed).toEqual([expect.objectContaining({
            conversation_id: 'conv-other',
            code: 'CONVERSATION_OWNED_BY_ANOTHER_MEMBER',
        })]);
        expect(rows.get('conv-own').status).toBe('active');
        expect(rows.get('conv-other').status).toBe('archived');
    });

    test('staff force:true on bulk archive is inert for another member\'s chat', async () => {
        const result = await conversationService.bulkUpdateStatus(
            'shop-1',
            ['conv-other'],
            'archived',
            { actor: actorFor('staff'), force: true },
        );

        expect(result).toMatchObject({ updated: 0, skipped: 1 });
        expect(result.failed).toEqual([expect.objectContaining({
            conversation_id: 'conv-other',
            code: 'CONVERSATION_OWNED_BY_ANOTHER_MEMBER',
        })]);
        expect(rows.get('conv-other').status).toBe('active');
    });

    test('missing / other-shop ids stay skipped without being reported as permission failures', async () => {
        const result = await conversationService.bulkUpdateStatus(
            'shop-1',
            ['conv-own', 'conv-other-shop'],
            'archived',
            { actor: actorFor('staff') },
        );

        expect(result).toMatchObject({ requested: 2, updated: 1, skipped: 1, failed: [] });
        expect(rows.get('conv-own').status).toBe('archived');
    });

    test('without an actor the existing bulk path is unchanged (internal/system caller)', async () => {
        const result = await conversationService.bulkUpdateStatus(
            'shop-1',
            ['conv-unassigned', 'conv-own', 'conv-other'],
            'archived',
        );

        expect(result).toMatchObject({ requested: 3, updated: 3, skipped: 0, status: 'archived', failed: [] });
        for (const row of rows.values()) expect(row.status).toBe('archived');
    });
});
