'use strict';

/**
 * Step 1 — role and ownership checks on conversation status endpoints.
 *
 * Approved matrix (owner/admin/staff):
 *  - View/reply any shop conversation: all roles (unchanged, non-status updates not blocked).
 *  - Take over unassigned: all roles.
 *  - Take over another member's: owner/admin yes; staff 409 HUMAN_TAKEOVER_CONFLICT (force inert).
 *  - Resolve own/unassigned: all roles.
 *  - Resolve another member's: owner/admin yes; staff 409 HANDOFF_RESOLUTION_CONFLICT.
 *  - Reopen own/unassigned: all roles.
 *  - Reopen another member's: owner/admin yes; staff 409 CONVERSATION_OWNED_BY_ANOTHER_MEMBER.
 *  - Archive/unarchive own/unassigned: all roles.
 *  - Archive/unarchive another member's: owner/admin yes; staff 409 CONVERSATION_OWNED_BY_ANOTHER_MEMBER.
 *  - force:true: owner/admin override audited (forced:true, actor_role); staff inert.
 *
 * Both HTTP entry paths are exercised at the service seam:
 *  PATCH /:conversationId            -> updateConversation(id, shopId, updates, opts)
 *  PUT   /:conversationId/status     -> updateConversationStatus(id, shopId, status, opts)
 */

const mockConversation = (over = {}) => ({
    id: 'conv-1',
    shop_id: 'shop-1',
    channel: 'messenger',
    customer_id: 'cust-1',
    hitl: false,
    status: 'active',
    assignee_id: null,
    resolution_note: null,
    resolved_at: null,
    metadata: {},
    update: jest.fn(async function (fields) { Object.assign(this, fields); return this; }),
    ...over,
});

jest.mock('../../entities', () => ({
    Conversation: { findOne: jest.fn(), findAll: jest.fn() },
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

const entities = require('../../entities');
const conversationService = require('../conversation.service');

const actorFor = (role) => ({
    owner: { userId: 'owner-1', role: 'owner' },
    admin: { userId: 'admin-1', role: 'admin' },
    staff: { userId: 'staff-1', role: 'staff' },
}[role]);

const assigneeFor = (role, context) => {
    if (context === 'unassigned') return null;
    if (context === 'own') return actorFor(role).userId;
    return 'other-staff';
};

const entries = [
    {
        name: 'PATCH updateConversation',
        call: (updates, opts) => conversationService.updateConversation('conv-1', 'shop-1', updates, opts),
    },
    {
        name: 'PUT updateConversationStatus',
        call: (updates, opts) => conversationService.updateConversationStatus('conv-1', 'shop-1', updates.status, opts),
    },
];

const statusActions = [
    { action: 'resolve', base: { status: 'active', hitl: false }, updates: { status: 'closed' } },
    { action: 'reopen', base: { status: 'closed', hitl: false }, updates: { status: 'active' } },
    { action: 'archive', base: { status: 'active', hitl: false }, updates: { status: 'archived' } },
    { action: 'unarchive', base: { status: 'archived', hitl: false }, updates: { status: 'active' } },
];

const expectedDeniedCode = (action) => (
    action === 'resolve' ? 'HANDOFF_RESOLUTION_CONFLICT' : 'CONVERSATION_OWNED_BY_ANOTHER_MEMBER'
);

let row;

const prepare = (conversationOverrides = {}) => {
    row = mockConversation(conversationOverrides);
    entities.Conversation.findOne.mockResolvedValue(row);
    return row;
};

beforeEach(() => {
    jest.clearAllMocks();
    row = null;
    entities.Message.findAll.mockResolvedValue([]);
    entities.Message.findOne.mockResolvedValue(null);
    entities.AuditLog.create.mockResolvedValue({});
    entities.UserShop.findOne.mockResolvedValue({ user_id: 'member-1', shop_id: 'shop-1' });
});

describe.each(entries)('$name — status transition matrix', (entry) => {
    test.each(statusActions.flatMap((spec) => (
        ['owner', 'admin', 'staff'].flatMap((role) => (
            ['own', 'unassigned', 'other'].map((context) => ({
                spec,
                role,
                context,
                allowed: context !== 'other' || role !== 'staff',
            }))
        ))
    )))(
        '$spec.action as $role on $context-owned conversation -> allowed=$allowed',
        async ({ spec, role, context, allowed }) => {
            const actor = actorFor(role);
            prepare({
                ...spec.base,
                assignee_id: assigneeFor(role, context),
                hitl: context === 'own' ? true : false,
            });

            const promise = entry.call(spec.updates, { actor });
            if (allowed) {
                await expect(promise).resolves.toBeDefined();
                expect(row.update).toHaveBeenCalledTimes(1);
                expect(row.status).toBe(spec.updates.status);
            } else {
                await expect(promise).rejects.toMatchObject({
                    statusCode: 409,
                    code: expectedDeniedCode(spec.action),
                });
                expect(row.update).not.toHaveBeenCalled();
            }
        },
    );
});

describe('takeover and reassignment matrix (PATCH updateConversation)', () => {
    test.each(['owner', 'admin', 'staff'])(
        '%s can take over an unassigned conversation',
        async (role) => {
            const actor = actorFor(role);
            prepare({ status: 'active', hitl: false, assignee_id: null });

            await expect(conversationService.updateConversation('conv-1', 'shop-1', { hitl: true }, { actor }))
                .resolves.toBeDefined();
            expect(row.update).toHaveBeenCalledWith(expect.objectContaining({
                hitl: true,
                assignee_id: actor.userId,
            }));
        },
    );

    test.each(['owner', 'admin'])('%s can take over another member\'s assigned conversation', async (role) => {
        const actor = actorFor(role);
        prepare({ status: 'active', hitl: true, assignee_id: 'other-staff' });

        await expect(conversationService.updateConversation('conv-1', 'shop-1', { hitl: true }, { actor }))
            .resolves.toBeDefined();
        expect(row.update).toHaveBeenCalledWith(expect.objectContaining({
            hitl: true,
            assignee_id: actor.userId,
        }));
    });

    test('staff cannot take over another member\'s assigned conversation (open handoff)', async () => {
        prepare({ status: 'active', hitl: true, assignee_id: 'other-staff' });
        await expect(conversationService.updateConversation(
            'conv-1', 'shop-1', { hitl: true }, { actor: actorFor('staff') },
        )).rejects.toMatchObject({ statusCode: 409, code: 'HUMAN_TAKEOVER_CONFLICT' });
        expect(row.update).not.toHaveBeenCalled();
    });

    test('staff cannot take over another member\'s assigned conversation (no open handoff yet)', async () => {
        prepare({ status: 'active', hitl: false, assignee_id: 'other-staff' });
        await expect(conversationService.updateConversation(
            'conv-1', 'shop-1', { hitl: true }, { actor: actorFor('staff') },
        )).rejects.toMatchObject({ statusCode: 409, code: 'HUMAN_TAKEOVER_CONFLICT' });
        expect(row.update).not.toHaveBeenCalled();
    });

    test('staff cannot reassign another member\'s conversation to themselves', async () => {
        prepare({ status: 'active', hitl: false, assignee_id: 'other-staff' });
        await expect(conversationService.updateConversation(
            'conv-1', 'shop-1', { assignee_id: 'staff-1' }, { actor: actorFor('staff') },
        )).rejects.toMatchObject({ statusCode: 409, code: 'HUMAN_TAKEOVER_CONFLICT' });
        expect(row.update).not.toHaveBeenCalled();
    });

    test('assigned staff can resume their own handoff (existing behaviour preserved)', async () => {
        prepare({ status: 'active', hitl: true, assignee_id: 'staff-1' });
        await expect(conversationService.updateConversation(
            'conv-1', 'shop-1', { hitl: false }, { actor: actorFor('staff') },
        )).resolves.toBeDefined();
        expect(row.update).toHaveBeenCalledWith(expect.objectContaining({ hitl: false }));
    });

    test('view/reply path: a non-status update is not blocked by the role gate', async () => {
        prepare({ status: 'active', hitl: true, assignee_id: 'other-staff' });
        await expect(conversationService.updateConversation(
            'conv-1', 'shop-1', { resolution_note: 'customer asked for size info' }, { actor: actorFor('staff') },
        )).resolves.toBeDefined();
        expect(row.update).toHaveBeenCalledTimes(1);
    });
});

describe('force:true override semantics and audit', () => {
    test.each(entries)('$name: owner/admin force:true override is allowed and audited as forced', async (entry) => {
        for (const role of ['owner', 'admin']) {
            jest.clearAllMocks();
            const actor = actorFor(role);
            prepare({ status: 'active', hitl: true, assignee_id: 'other-staff' });

            await expect(entry.call({ status: 'closed' }, { actor, force: true })).resolves.toBeDefined();
            expect(row.update).toHaveBeenCalledTimes(1);
            expect(entities.AuditLog.create).toHaveBeenCalledTimes(1);
            const audit = entities.AuditLog.create.mock.calls[0][0];
            expect(audit.metadata).toMatchObject({
                forced: true,
                actor_role: role,
                from: { status: 'active' },
                to: { status: 'closed' },
            });
        }
    });

    test.each(entries)('$name: owner/admin without force still allowed; audit forced=false', async (entry) => {
        const actor = actorFor('owner');
        prepare({ status: 'active', hitl: false, assignee_id: 'other-staff' });

        await expect(entry.call({ status: 'archived' }, { actor })).resolves.toBeDefined();
        const audit = entities.AuditLog.create.mock.calls[0][0];
        expect(audit.metadata).toMatchObject({ forced: false, actor_role: 'owner' });
    });

    test.each(['owner', 'admin', 'staff'])('PUT status force:true is accepted by the validator', (role) => {
        const validator = require('../conversation.validator');
        const { error } = validator.updateConversationStatus.body.validate(
            { status: 'archived', force: true }, { allowUnknown: false },
        );
        expect(error).toBeUndefined();
        expect(role).toBeTruthy();
    });

    test('staff force:true is inert on another member\'s conversation (takeover/resolve)', async () => {
        const staff = actorFor('staff');

        for (const [base, updates, code] of [
            [{ status: 'active', hitl: true }, { hitl: true }, 'HUMAN_TAKEOVER_CONFLICT'],
            [{ status: 'active', hitl: true }, { status: 'closed' }, 'HANDOFF_RESOLUTION_CONFLICT'],
            [{ status: 'active', hitl: false }, { status: 'closed' }, 'HANDOFF_RESOLUTION_CONFLICT'],
            [{ status: 'closed', hitl: false }, { status: 'active' }, 'CONVERSATION_OWNED_BY_ANOTHER_MEMBER'],
            [{ status: 'active', hitl: false }, { status: 'archived' }, 'CONVERSATION_OWNED_BY_ANOTHER_MEMBER'],
            [{ status: 'archived', hitl: false }, { status: 'active' }, 'CONVERSATION_OWNED_BY_ANOTHER_MEMBER'],
        ]) {
            jest.clearAllMocks();
            prepare({ ...base, assignee_id: 'other-staff' });
            await expect(conversationService.updateConversation(
                'conv-1', 'shop-1', updates, { actor: staff, force: true },
            )).rejects.toMatchObject({ statusCode: 409, code });
            expect(row.update).not.toHaveBeenCalled();
            expect(entities.AuditLog.create).not.toHaveBeenCalled();
        }
    });

    test('staff force:true on their own conversation succeeds with forced=false in audit', async () => {
        const staff = actorFor('staff');
        prepare({ status: 'active', hitl: true, assignee_id: 'staff-1' });

        await conversationService.updateConversation(
            'conv-1', 'shop-1', { status: 'closed' }, { actor: staff, force: true },
        );
        expect(row.update).toHaveBeenCalledTimes(1);
        const audit = entities.AuditLog.create.mock.calls[0][0];
        expect(audit.metadata).toMatchObject({ forced: false, actor_role: 'staff' });
    });
});

describe('role validation defense in depth', () => {
    test.each([null, 'agent', 'customer', ''])('unknown actor role %p is rejected with 403', async (role) => {
        prepare({ status: 'active', hitl: false, assignee_id: null });
        await expect(conversationService.updateConversationStatus(
            'conv-1', 'shop-1', 'closed', { actor: { userId: 'user-1', role } },
        )).rejects.toMatchObject({ statusCode: 403, code: 'CONVERSATION_STATUS_FORBIDDEN' });
        expect(row.update).not.toHaveBeenCalled();
    });
});
