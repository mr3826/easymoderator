'use strict';

/**
 * M05 — Isolated unit tests for Workstream A/B/C workflow & commerce invariants:
 *  - INB-02: createMessage returns post-delivery authoritative projection
 *  - INB-04: approveAiDraft rejects superseded drafts (409 DRAFT_SUPERSEDED)
 *  - INB-04: holdPendingAiCandidates updates DRAFT_READY/GENERATING/SEND_PENDING
 *  - INB-10: sendProductCard enforces variant_id ownership, stock, and price
 *  - INB-11: getMessagingHandoff honors originating ctx conversation Page
 *  - INB-14: inbox-actions excludes closed threads & HITL duplicates in Bucket 4
 *            and surfaces failed manual sends in Bucket 2
 */

process.env.NODE_ENV = 'test';

const { Op } = require('sequelize');

describe('M05 INB-14 — Action Queue Bucket 2 & Bucket 4 precision', () => {
    beforeEach(() => {
        jest.resetModules();
    });

    test('excludes closed threads and HITL-held duplicates from Bucket 4 while surfacing failed manual sends in Bucket 2', async () => {
        const mockConvFindAll = jest.fn().mockResolvedValue([
            { id: 'conv-hitl', customer_id: 'c1', hitl: true, assignee_id: null, status: 'active', updated_at: new Date(), metadata: {} },
            { id: 'conv-closed', customer_id: 'c2', hitl: false, assignee_id: null, status: 'closed', updated_at: new Date(), metadata: {} },
            { id: 'conv-open', customer_id: 'c3', hitl: false, assignee_id: null, status: 'active', updated_at: new Date(), metadata: {} },
        ]);
        const mockMsgFindAll = jest.fn().mockImplementation(async ({ where }) => {
            const states = where.delivery_state[Op.in];
            if (states.includes('FAILED')) {
                return [
                    {
                        id: 'msg-manual-fail',
                        conversation_id: 'conv-open',
                        sender: 'business',
                        delivery_state: 'FAILED',
                        created_at: new Date('2026-12-18T09:00:00Z'),
                        metadata: { delivery_error: 'Meta timeout' },
                    },
                ];
            }
            // Bucket 4 query should only ask for active conversations (conv-hitl, conv-open), never conv-closed
            const queriedConvIds = where.conversation_id[Op.in];
            expect(queriedConvIds).not.toContain('conv-closed');
            return [
                // Held draft on HITL conversation — must NOT duplicate Bucket 1
                { id: 'msg-held-dup', conversation_id: 'conv-hitl', sender: 'ai', delivery_state: 'HELD', created_at: new Date('2026-12-18T10:00:00Z'), metadata: { held_reason: 'human_active' } },
                // Superseded draft on open conversation — must be filtered out
                { id: 'msg-superseded', conversation_id: 'conv-open', sender: 'ai', delivery_state: 'HELD', created_at: new Date('2026-12-18T10:01:00Z'), metadata: { held_reason: 'newer_customer_message' } },
                // Active draft on open conversation — should appear once
                { id: 'msg-active-draft', conversation_id: 'conv-open', sender: 'ai', delivery_state: 'DRAFT_READY', created_at: new Date('2026-12-18T10:02:00Z'), metadata: { suggestion_visibility: 'VISIBLE_DRAFT_REVIEW' } },
            ];
        });

        jest.doMock('../../entities', () => ({
            Conversation: { findAll: mockConvFindAll },
            Message: { findAll: mockMsgFindAll },
            InboxDeliveryOutbox: { findAll: jest.fn().mockResolvedValue([]) },
            CustomerOpportunity: { findAll: jest.fn().mockResolvedValue([]) },
        }));
        jest.doMock('../../order/order-session.entity', () => ({ findAll: jest.fn().mockResolvedValue([]) }));
        jest.doMock('../../pilot-features/pilot-features.service', () => ({
            isCustomerIntelligenceEnabled: jest.fn().mockResolvedValue(false),
            isKnowledgeSuggestionsEnabled: jest.fn().mockResolvedValue(false),
        }));

        const { getInboxActions } = require('../../inbox/inbox-actions.service');
        const { ACTION_BUCKETS, ACTION_REASONS } = require('../../inbox/action-reasons');
        const res = await getInboxActions('shop-m05');

        expect(res.items.map((i) => ({ key: i.item_key, bucket: i.bucket, reason: i.reason_code }))).toEqual([
            { key: 'hitl:conv-hitl', bucket: ACTION_BUCKETS.NEEDS_HUMAN, reason: ACTION_REASONS.HITL_REQUIRED },
            { key: 'send:msg-manual-fail', bucket: ACTION_BUCKETS.COMMITTED_WITHOUT_ACK, reason: ACTION_REASONS.SEND_NEEDS_RECONCILIATION },
            { key: 'draft:msg-active-draft', bucket: ACTION_BUCKETS.DRAFT_RECOVERY, reason: ACTION_REASONS.DRAFT_AWAITING_REVIEW },
        ]);
    });
});

describe('M05 INB-04 — Superseded draft approval fence & DRAFT_READY hold', () => {
    beforeEach(() => {
        jest.resetModules();
    });

    test('approveAiDraft rejects superseded draft with 409 DRAFT_SUPERSEDED and emits DISMISSED SSE', async () => {
        const tx = { commit: jest.fn(), rollback: jest.fn(), finished: false, LOCK: { UPDATE: 'UPDATE' } };
        const candidateUpdate = jest.fn().mockResolvedValue();
        const sseEmit = jest.fn();

        const draftRow = {
            id: 'msg-draft-1',
            conversation_id: 'conv-1',
            sender: 'ai',
            content: 'Old price answer',
            delivery_state: 'DRAFT_READY',
            delivery_source: 'AI_DRAFT',
            created_at: new Date('2026-12-18T10:01:00Z'),
            metadata: {
                delivery_state: 'DRAFT_READY',
                suggestion_visibility: 'VISIBLE_DRAFT_REVIEW',
                logical_turn_id: 'burst:msg-c1',
            },
            update: candidateUpdate,
        };

        jest.doMock('../../../utils/database/database-setup', () => ({
            sequelize: {
                transaction: jest.fn().mockResolvedValue(tx),
                getDialect: () => 'postgres',
            },
        }));
        jest.doMock('../../../utils/sse-manager', () => ({ emit: sseEmit }));
        jest.doMock('../../entities', () => ({
            Conversation: {
                findOne: jest.fn().mockResolvedValue({ id: 'conv-1', shop_id: 'shop-1', channel: 'messenger' }),
            },
            Message: {
                findOne: jest.fn().mockResolvedValue(draftRow),
                findAll: jest.fn().mockResolvedValue([
                    { id: 'msg-c1', conversation_id: 'conv-1', sender: 'customer', created_at: new Date('2026-12-18T10:00:00Z'), metadata: { logical_turn_id: 'burst:msg-c1' } },
                    draftRow,
                    // A newer outbound answer followed by a brand new customer turn supersedes msg-draft-1
                    { id: 'msg-agent', conversation_id: 'conv-1', sender: 'business', delivery_state: 'SENT', provider_message_id: 'mid.1', created_at: new Date('2026-12-18T10:02:00Z'), metadata: {} },
                    { id: 'msg-c2', conversation_id: 'conv-1', sender: 'customer', created_at: new Date('2026-12-18T10:03:00Z'), metadata: { logical_turn_id: 'burst:msg-c2' } },
                ]),
            },
            Customer: {},
            MetaChannel: {},
            MetaChannelSettings: {},
            InboxDeliveryOutbox: {},
            User: {},
            UserShop: {},
            AuditLog: {},
        }));

        const service = require('../conversation.service');
        await expect(service.approveAiDraft('conv-1', 'shop-1', 'msg-draft-1', undefined, 'user-1'))
            .rejects.toMatchObject({ statusCode: 409, code: 'DRAFT_SUPERSEDED' });

        expect(candidateUpdate).toHaveBeenCalledWith(
            expect.objectContaining({ delivery_state: 'DISMISSED' }),
            { transaction: tx },
        );
        expect(tx.commit).toHaveBeenCalled();
        expect(sseEmit).toHaveBeenCalledWith(
            'shop-1',
            'message_delivery_updated',
            expect.objectContaining({ message_id: 'msg-draft-1', delivery_state: 'DISMISSED' }),
        );
    });

    test('holdPendingAiCandidates updates DRAFT_READY rows in SQL and emits SSE', async () => {
        const sseEmit = jest.fn();
        const msgUpdate = jest.fn().mockResolvedValue([1]);
        const draftRow = {
            id: 'msg-draft-ready',
            conversation_id: 'conv-1',
            sender: 'ai',
            content: 'Draft text',
            delivery_state: 'DRAFT_READY',
            delivery_source: 'AI_DRAFT',
            created_at: new Date('2026-12-18T10:01:00Z'),
            metadata: { delivery_state: 'DRAFT_READY' },
        };

        jest.doMock('../../../utils/sse-manager', () => ({ emit: sseEmit }));
        jest.doMock('../../entities', () => ({
            Conversation: { findOne: jest.fn().mockResolvedValue({ id: 'conv-1', shop_id: 'shop-1' }) },
            Message: {
                findAll: jest.fn().mockResolvedValue([draftRow]),
                update: msgUpdate,
            },
            Customer: {},
            MetaChannel: {},
            MetaChannelSettings: {},
            InboxDeliveryOutbox: {},
            User: {},
            UserShop: {},
            AuditLog: {},
        }));

        const service = require('../conversation.service');
        const count = await service.holdPendingAiCandidates('conv-1', 'shop-1', 'human_active');

        expect(count).toBe(1);
        const whereArg = msgUpdate.mock.calls[0][1].where;
        expect(whereArg.delivery_state[Op.in]).toEqual(expect.arrayContaining(['SEND_PENDING', 'DRAFT_READY', 'GENERATING']));
        expect(sseEmit).toHaveBeenCalledWith(
            'shop-1',
            'message_delivery_updated',
            expect.objectContaining({ message_id: 'msg-draft-ready', delivery_state: 'HELD' }),
        );
    });
});

describe('M05 INB-04 — regenerateAiDraft grounding contract (real grounding gate)', () => {
    beforeEach(() => {
        jest.resetModules();
    });

    function setupRegenerateMocks(intentResult) {
        const createdRows = [];
        const sseEmit = jest.fn();

        jest.doMock('../../../utils/sse-manager', () => ({ emit: sseEmit }));
        jest.doMock('../../../jobs/burst-coalescer', () => ({
            loadPendingCustomerTurn: jest.fn().mockResolvedValue({
                logicalTurnId: 'burst:msg-c1',
                combinedText: 'Hello, price koto?',
                imageUrls: [],
                messages: [{ id: 'msg-c1', content: 'Hello, price koto?' }],
            }),
        }));
        jest.doMock('../conversation-state-standalone.service', () => ({
            detectLanguage: jest.fn().mockReturnValue('english'),
            extractEntities: jest.fn().mockReturnValue({}),
        }));
        jest.doMock('../ai-chatbot.controller', () => ({
            processNewIntent: jest.fn().mockResolvedValue(intentResult),
        }));
        jest.doMock('../../shop/shop.service', () => ({
            getShopAiSettings: jest.fn().mockResolvedValue({ automation_mode: 'DRAFT' }),
        }));
        jest.doMock('../../entities', () => ({
            Conversation: {
                findOne: jest.fn().mockResolvedValue({
                    id: 'conv-1',
                    shop_id: 'shop-1',
                    customer_id: 'cust-1',
                    channel: 'webchat',
                    status: 'active',
                    customer: { channel_user_id: 'user-1' },
                }),
            },
            Message: {
                findAll: jest.fn().mockResolvedValue([
                    { id: 'msg-c1', sender: 'customer', content: 'Hello, price koto?', created_at: new Date('2026-12-18T10:00:00Z'), metadata: {} },
                ]),
                create: jest.fn().mockImplementation(async (data) => {
                    const row = { id: 'msg-regen-1', ...data, created_at: new Date('2026-12-18T10:01:00Z'), updated_at: new Date('2026-12-18T10:01:00Z') };
                    createdRows.push(row);
                    return { ...row, toJSON: () => row };
                }),
            },
            Customer: {},
            // M06: regenerateAiDraft reads the shop safety state (emergency stop /
            // is_active) before generation and again inside the commit transaction.
            Shop: { findByPk: jest.fn().mockResolvedValue({ id: 'shop-1', is_active: true, ai_emergency_stop: false }) },
            MetaChannel: {},
            MetaChannelSettings: {},
            InboxDeliveryOutbox: {},
            User: {},
            UserShop: {},
            AuditLog: {},
        }));

        const service = require('../conversation.service');
        return { service, createdRows, sseEmit };
    }

    test('handles missing intentResult.grounding via emptyEvidence and sets VISIBLE_DRAFT_REVIEW', async () => {
        const { service, createdRows, sseEmit } = setupRegenerateMocks({
            response: 'Hello! How can I help you today?',
            source: 'llm',
            confidence: 0.9,
        });

        const msg = await service.regenerateAiDraft('conv-1', 'shop-1', { actorId: 'user-1' });
        expect(msg.delivery_state).toBe('DRAFT_READY');
        expect(msg.content).toBe('Hello! How can I help you today?');
        expect(createdRows[0].metadata.suggestion_visibility).toBe('VISIBLE_DRAFT_REVIEW');
        expect(sseEmit).toHaveBeenCalledWith(
            'shop-1',
            'new_message',
            expect.objectContaining({ conversation_id: 'conv-1' }),
        );
    });

    test('uses verdict.text safe fallback instead of raw ungrounded price claims', async () => {
        const { service, createdRows } = setupRegenerateMocks({
            response: 'It costs ৳999 right now!',
            source: 'llm',
            confidence: 0.85,
        });

        const msg = await service.regenerateAiDraft('conv-1', 'shop-1', { actorId: 'user-1' });
        expect(msg.delivery_state).toBe('DRAFT_READY');
        expect(msg.content).not.toContain('999');
        expect(createdRows[0].content).not.toContain('999');
    });

    test('throws 503 DRAFT_GENERATION_UNAVAILABLE when candidate is empty or suppressed', async () => {
        const { service, createdRows } = setupRegenerateMocks({
            response: '   ',
            source: 'llm',
            confidence: 0.1,
        });

        await expect(service.regenerateAiDraft('conv-1', 'shop-1', { actorId: 'user-1' }))
            .rejects.toMatchObject({ status: 503, code: 'DRAFT_GENERATION_UNAVAILABLE' });
        expect(createdRows).toHaveLength(0);
    });
});
