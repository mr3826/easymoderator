'use strict';

/**
 * M06 R5 — shared history projection + eligible quoted-target resolution.
 * Real helper + real lifecycle predicates; in-memory model stand-ins that
 * honor the same where-clauses the real queries use.
 */

process.env.NODE_ENV = 'test';

const {
    PRODUCT_CONTEXT_TTL_MS,
    isHistoryEligibleMessage,
    projectEligibleConversationHistory,
    loadEligibleConversationHistory,
    resolveEligibleReplyTarget,
} = require('../conversation-history.projection');

const NOW = Date.parse('2026-12-19T12:00:00Z');
const minutesAgo = (m) => new Date(NOW - m * 60_000).toISOString();
const { Op } = require('sequelize');

const row = (over = {}) => ({
    id: over.id || `m-${Math.random().toString(36).slice(2, 8)}`,
    conversation_id: 'conv-1',
    sender: 'customer',
    content: 'hello',
    created_at: minutesAgo(5),
    metadata: {},
    ...over,
});

const sentAi = (over = {}) => row({
    sender: 'ai',
    delivery_state: 'SENT',
    provider_message_id: 'pmid-1',
    metadata: { delivery_state: 'SENT' },
    ...over,
});

describe('M06 R5 — eligibility', () => {
    test('private notes are never eligible (type or metadata flags)', () => {
        expect(isHistoryEligibleMessage(row({ message_type: 'note' }))).toBe(false);
        expect(isHistoryEligibleMessage(row({ metadata: { private_note: true } }))).toBe(false);
        expect(isHistoryEligibleMessage(row({ metadata: { is_private_note: true } }))).toBe(false);
    });

    test.each(['DRAFT_READY', 'HELD', 'FAILED', 'SEND_PENDING', 'GENERATING', 'DISMISSED'])(
        'unsent AI %s rows are excluded from history',
        (state) => {
            expect(isHistoryEligibleMessage(row({ sender: 'ai', delivery_state: state }))).toBe(false);
        },
    );

    test('provider-confirmed SENT/DELIVERED AI rows are eligible', () => {
        expect(isHistoryEligibleMessage(sentAi())).toBe(true);
        expect(isHistoryEligibleMessage(sentAi({ delivery_state: 'DELIVERED' }))).toBe(true);
    });

    test('legacy AI history without any delivery lifecycle stays eligible', () => {
        expect(isHistoryEligibleMessage(row({ sender: 'ai', content: 'legacy answer' }))).toBe(true);
    });

    test('SENT without a provider id is NOT provider-confirmed', () => {
        expect(isHistoryEligibleMessage(row({ sender: 'ai', delivery_state: 'SENT', provider_message_id: null }))).toBe(false);
    });
});

describe('M06 R5 — projection ordering, aliases, bounded scan', () => {
    test('agent maps to business/assistant; customer to user; chronological output', () => {
        const rows = [
            row({ id: 'm-3', sender: 'agent', content: 'agent here', created_at: minutesAgo(1) }),
            row({ id: 'm-1', sender: 'customer', content: 'first', created_at: minutesAgo(3) }),
            row({ id: 'm-2', sender: 'ai', content: 'legacy ai', created_at: minutesAgo(2) }),
        ];
        const projected = projectEligibleConversationHistory(rows);
        expect(projected.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3']);
        expect(projected[0].role).toBe('user');
        expect(projected[1].role).toBe('assistant');
        expect(projected[2].sender).toBe('business');
    });

    test('createdAt alias and id tie-break are honored', () => {
        const rows = [
            row({ id: 'm-b', createdAt: minutesAgo(2), created_at: undefined }),
            row({ id: 'm-a', created_at: minutesAgo(2) }),
        ];
        const projected = projectEligibleConversationHistory(rows);
        // Same timestamp → id DESC tie-break internally, chronological output.
        expect(projected.map((m) => m.id)).toEqual(['m-a', 'm-b']);
        expect(projected[0].createdAt).toBeTruthy();
    });

    test('source_references column wins over metadata fallbacks', () => {
        const columnRefs = [{ kind: 'product', id: 'p-column' }];
        const projected = projectEligibleConversationHistory([
            row({
                source_references: columnRefs,
                metadata: { sourceReferences: [{ kind: 'product', id: 'p-meta' }] },
            }),
            row({ id: 'm-meta-only', metadata: { source_references: [{ kind: 'product', id: 'p-meta2' }] } }),
        ]);
        expect(projected.find((m) => m.sourceReferences === columnRefs)).toBeTruthy();
        expect(projected.find((m) => m.id === 'm-meta-only').sourceReferences)
            .toEqual([{ kind: 'product', id: 'p-meta2' }]);
    });

    test('excludeIds and limit bound the scan; hidden rows never substitute silently', () => {
        const rows = [
            row({ id: 'keep-1', created_at: minutesAgo(4) }),
            row({ id: 'exclude-1', created_at: minutesAgo(3) }),
            row({ id: 'keep-2', created_at: minutesAgo(2) }),
            row({ id: 'private-1', message_type: 'note', created_at: minutesAgo(1) }),
        ];
        const projected = projectEligibleConversationHistory(rows, { excludeIds: ['exclude-1'], limit: 2 });
        expect(projected.map((m) => m.id)).toEqual(['keep-1', 'keep-2']);
    });

    test('loadEligibleConversationHistory queries by conversation and passes the transaction', async () => {
        const findAll = jest.fn().mockResolvedValue([row({ id: 'm-1' })]);
        const transaction = { id: 'tx' };
        const projected = await loadEligibleConversationHistory('conv-1', {
            Message: { findAll },
            excludeIds: ['x'],
            limit: 5,
            transaction,
        });
        expect(findAll).toHaveBeenCalledWith(expect.objectContaining({
            where: { conversation_id: 'conv-1', is_history_import: false },
            transaction,
        }));
        expect(projected).toHaveLength(1);
    });
});

describe('M06 R5 — resolveEligibleReplyTarget scoping, expiry, provenance', () => {
    const models = (rows, { conversationExists = true } = {}) => ({
        Message: {
            findOne: jest.fn().mockImplementation(async ({ where }) => rows.find((r) => {
                if (where.conversation_id && r.conversation_id !== where.conversation_id) return false;
                if (where.id && r.id !== where.id) return false;
                if (where[Op.or]) {
                    return where[Op.or].some((clause) => Object.entries(clause).every(([k, v]) => r[k] === v));
                }
                return true;
            }) || null),
        },
        Conversation: {
            findOne: jest.fn().mockResolvedValue(conversationExists ? { id: 'conv-1', shop_id: 'shop-1' } : null),
        },
    });

    const target = (over = {}) => sentAi({
        id: 'm-card',
        created_at: minutesAgo(10),
        source_references: [{ kind: 'product', id: 'p-denim', title: 'Classic Blue Denim Jeans' }],
        metadata: {
            delivery_state: 'SENT',
            product_card: { product_id: 'p-denim', variant_id: 'v-blue-32', variant_label: 'Blue / 32' },
        },
        ...over,
    });

    test('resolves by internal id with product ids, names and selected variants', async () => {
        const { Message, Conversation } = models([target()]);
        const resolved = await resolveEligibleReplyTarget({
            shopId: 'shop-1',
            conversationId: 'conv-1',
            replyContext: { internal_message_id: 'm-card' },
            Message,
            Conversation,
            now: NOW,
        });
        expect(resolved.internalMessageId).toBe('m-card');
        expect(resolved.providerMessageId).toBe('pmid-1');
        expect(resolved.productIds).toEqual(['p-denim']);
        expect(resolved.productNames).toContain('Classic Blue Denim Jeans');
        expect(resolved.selectedVariants['p-denim']).toEqual(expect.objectContaining({ id: 'v-blue-32' }));
    });

    test('resolves by provider mid (external_id alias)', async () => {
        const { Message, Conversation } = models([target({
            external_id: 'pmid-1',
            provider_message_id: null,
            // Provider confirmation lives in metadata on this legacy-shaped row.
            metadata: { delivery_state: 'SENT', provider_message_id: 'pmid-1' },
        })]);
        const resolved = await resolveEligibleReplyTarget({
            shopId: 'shop-1',
            conversationId: 'conv-1',
            replyContext: { provider_message_id: 'pmid-1' },
            Message,
            Conversation,
            now: NOW,
        });
        expect(resolved?.internalMessageId).toBe('m-card');
    });

    test('a foreign-thread message is never resolved', async () => {
        const { Message, Conversation } = models([target({ conversation_id: 'conv-other' })]);
        const resolved = await resolveEligibleReplyTarget({
            shopId: 'shop-1',
            conversationId: 'conv-1',
            replyContext: { internal_message_id: 'm-card' },
            Message,
            Conversation,
            now: NOW,
        });
        expect(resolved).toBeNull();
    });

    test('a foreign-shop conversation is never resolved', async () => {
        const { Message, Conversation } = models([target()], { conversationExists: false });
        const resolved = await resolveEligibleReplyTarget({
            shopId: 'shop-2',
            conversationId: 'conv-1',
            replyContext: { internal_message_id: 'm-card' },
            Message,
            Conversation,
            now: NOW,
        });
        expect(resolved).toBeNull();
    });

    test('expired (>24h) and far-future targets are rejected; just-inside TTL accepted', async () => {
        const expired = target({ created_at: new Date(NOW - PRODUCT_CONTEXT_TTL_MS - 60_000).toISOString() });
        const future = target({ created_at: new Date(NOW + 10 * 60_000).toISOString() });
        const inside = target({ created_at: new Date(NOW - PRODUCT_CONTEXT_TTL_MS + 60_000).toISOString() });
        for (const [row_, expected] of [[expired, null], [future, null], [inside, 'm-card']]) {
            const { Message, Conversation } = models([row_]);
            const resolved = await resolveEligibleReplyTarget({
                shopId: 'shop-1',
                conversationId: 'conv-1',
                replyContext: { internal_message_id: 'm-card' },
                Message,
                Conversation,
                now: NOW,
            });
            if (expected === null) expect(resolved).toBeNull();
            else expect(resolved?.internalMessageId).toBe(expected);
        }
    });

    test('an unsent AI draft can never be a quoted target; a private note neither', async () => {
        const draft = target({ delivery_state: 'DRAFT_READY', provider_message_id: null, metadata: { delivery_state: 'DRAFT_READY' } });
        const note = target({ message_type: 'note' });
        for (const row_ of [draft, note]) {
            const { Message, Conversation } = models([row_]);
            const resolved = await resolveEligibleReplyTarget({
                shopId: 'shop-1',
                conversationId: 'conv-1',
                replyContext: { internal_message_id: 'm-card' },
                Message,
                Conversation,
                now: NOW,
            });
            expect(resolved).toBeNull();
        }
    });

    test('missing context or identifiers resolve to null without queries', async () => {
        const { Message, Conversation } = models([target()]);
        expect(await resolveEligibleReplyTarget({ shopId: 'shop-1', conversationId: 'conv-1', replyContext: null, Message, Conversation })).toBeNull();
        expect(await resolveEligibleReplyTarget({ shopId: 'shop-1', conversationId: 'conv-1', replyContext: {}, Message, Conversation })).toBeNull();
        expect(Message.findOne).not.toHaveBeenCalled();
    });
});
describe('imported past-chat rows are never AI/order history context', () => {
    test('isHistoryEligibleMessage rejects rows flagged is_history_import or history_import metadata', () => {
        expect(isHistoryEligibleMessage(row({ sender: 'customer', is_history_import: true }))).toBe(false);
        expect(isHistoryEligibleMessage(row({ sender: 'business', metadata: { history_import: true } }))).toBe(false);
        expect(isHistoryEligibleMessage(row({ sender: 'customer', is_history_import: false }))).toBe(true);
    });

    test('loadEligibleConversationHistory queries only live (non-imported) messages', async () => {
        const findAll = jest.fn().mockResolvedValue([]);
        await loadEligibleConversationHistory('conv-1', { Message: { findAll } });
        expect(findAll).toHaveBeenCalledWith(expect.objectContaining({
            where: { conversation_id: 'conv-1', is_history_import: false },
        }));
    });
});
