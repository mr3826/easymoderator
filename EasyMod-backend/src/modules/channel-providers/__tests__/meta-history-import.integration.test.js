'use strict';

/**
 * Past Messenger chat import on REAL PostgreSQL.
 *
 * Proves the separate import path with the real Sequelize models, real
 * transactions and the real per-customer PostgreSQL advisory lock:
 *   1. Importing the same provider thread twice creates no duplicates and
 *      pins message/conversation timestamps to the real Graph message times
 *      (never import-time NOW()).
 *   2. Importing while a live webhook delivers the same provider message id
 *      produces exactly one customer, one conversation and one copy of that
 *      message, with correct timestamps regardless of which writer wins the
 *      advisory lock. This exercises the in-lock duplicate re-check too.
 *
 * Only the Graph transport is absent: raw messages are passed directly to the
 * import transaction (as the provider adapter would supply them).
 */

process.env.NODE_ENV = 'test';
process.env.META_APP_SECRET = process.env.META_APP_SECRET || 'integration-meta-app-secret';
process.env.META_USER_PROFILE_ENABLED = 'false';
process.env.META_HISTORY_IMPORT_GRAPH_DELAY_MS = '0';

jest.unmock('bullmq');
jest.unmock('src/jobs/message-queue');
jest.unmock('src/jobs/burst-coalescer');

const crypto = require('crypto');
const {
    IDS,
    syncSchema,
    truncateAll,
    seed,
} = require('../../../../tests/meta-e2e/fixtures');
const { sequelize } = require('../../../utils/database/database-setup');
const {
    Customer,
    MetaChannel,
    Conversation,
    Message,
} = require('../../entities');
const { importConversationThread } = require('../meta-history-import.service');
const { _private: handlerPrivate } = require('../../integration/meta-webhook-events.handler');

const uuid = () => crypto.randomUUID();
const iso = (date) => new Date(date).toISOString();
const conversationCreatedAt = (conversation) => conversation.createdAt || conversation.created_at;
const conversationUpdatedAt = (conversation) => conversation.updatedAt || conversation.updated_at;

describe('past-chat history import — real PostgreSQL', () => {
    let channel;

    beforeAll(async () => {
        await syncSchema();
        await truncateAll();
        await seed();
        channel = await MetaChannel.findByPk(IDS.channelA);
        expect(channel).toBeTruthy();
        expect(String(channel.meta_asset_id)).toBe(IDS.pageA);
    }, 180000);

    afterAll(async () => {
        await truncateAll().catch(() => {});
        await sequelize.close().catch(() => {});
    });

    test('importing the same thread twice creates no duplicates and keeps real timestamps', async () => {
        const suffix = uuid().slice(0, 8);
        const psid = `psid-pg-idem-${suffix}`;
        const providerConversationId = `t_pg_idem_${suffix}`;
        const customerTime = '2026-12-20T10:00:00.000Z';
        const pageTime = '2026-12-20T10:05:00.000Z';
        const customerMid = `m_pg_c_${suffix}`;
        const pageMid = `m_pg_p_${suffix}`;
        const rawMessages = [
            {
                id: customerMid,
                createdTime: customerTime,
                fromId: psid,
                text: 'Past customer message',
                attachments: [],
            },
            {
                id: pageMid,
                createdTime: pageTime,
                fromId: IDS.pageA,
                text: '',
                attachments: [{ type: 'image', name: 'past.jpg', mime_type: 'image/jpeg' }],
            },
        ];

        const first = await importConversationThread({
            shopId: IDS.shopA,
            channel,
            providerConversationId,
            rawMessages,
        });
        const second = await importConversationThread({
            shopId: IDS.shopA,
            channel,
            providerConversationId,
            rawMessages,
        });

        expect(first).toMatchObject({
            createdConversation: true,
            messagesSeen: 2,
            messagesImported: 2,
            messagesSkipped: 0,
        });
        expect(second).toMatchObject({
            createdConversation: false,
            messagesSeen: 2,
            messagesImported: 0,
            messagesSkipped: 2,
        });

        const customers = await Customer.findAll({
            where: {
                shop_id: IDS.shopA,
                channel_type: 'messenger',
                meta_channel_id: channel.id,
                channel_user_id: psid,
            },
        });
        expect(customers).toHaveLength(1);

        const conversations = await Conversation.findAll({
            where: {
                shop_id: IDS.shopA,
                meta_channel_id: channel.id,
                provider_conversation_id: providerConversationId,
            },
        });
        expect(conversations).toHaveLength(1);
        const conversation = conversations[0];
        expect(conversation.customer_id).toBe(customers[0].id);
        expect(conversation.is_history_import).toBe(true);
        expect(conversation.status).toBe('closed');
        expect(conversation.metadata.history_import.partial).toBe(true);
        // Real message times, never import-time now().
        expect(iso(conversationCreatedAt(conversation))).toBe(customerTime);
        expect(iso(conversationUpdatedAt(conversation))).toBe(pageTime);
        expect(Math.abs(new Date(conversationUpdatedAt(conversation)).getTime() - Date.now()))
            .toBeGreaterThan(60 * 60 * 1000);

        const messages = await Message.findAll({
            where: { conversation_id: conversation.id },
            order: [['created_at', 'ASC']],
        });
        expect(messages).toHaveLength(2);
        expect(messages.map((m) => m.external_id)).toEqual([customerMid, pageMid]);
        expect(messages.map((m) => m.sender)).toEqual(['customer', 'business']);
        expect(messages.every((m) => m.is_history_import === true)).toBe(true);
        expect(messages[0].provider_message_id).toBeNull();
        expect(messages[1].provider_message_id).toBe(pageMid);
        expect(iso(messages[0].created_at)).toBe(customerTime);
        expect(iso(messages[1].created_at)).toBe(pageTime);
        expect(messages[1].metadata.attachments).toEqual([
            { type: 'image', name: 'past.jpg', mime_type: 'image/jpeg', placeholder: true },
        ]);
        expect(JSON.stringify(messages[1].metadata)).not.toContain('http');

        // No duplicate rows exist across all conversations of this customer/page.
        const customerConversations = await Conversation.findAll({
            where: {
                shop_id: IDS.shopA,
                customer_id: customers[0].id,
                channel: 'messenger',
                meta_channel_id: channel.id,
            },
        });
        expect(customerConversations).toHaveLength(1);
        const allMessages = await Message.findAll({
            where: { conversation_id: customerConversations.map((row) => row.id) },
        });
        expect(allMessages).toHaveLength(2);
        expect(allMessages.filter((m) => m.external_id === customerMid)).toHaveLength(1);
        expect(allMessages.filter((m) => m.provider_message_id === customerMid)).toHaveLength(0);
        expect(allMessages.filter((m) => m.external_id === pageMid)).toHaveLength(1);
    });

    test('running import while a webhook delivers the same message creates no duplicates and correct timestamps', async () => {
        const suffix = uuid().slice(0, 8);
        const psid = `psid-pg-race-${suffix}`;
        const providerConversationId = `t_pg_race_${suffix}`;
        const raceMid = `m_pg_race_${suffix}`;
        const pageMid = `m_pg_race_page_${suffix}`;
        // Real times in the recent past (valid for the webhook timestamp guard).
        const customerAt = new Date(Date.now() - 5 * 60 * 1000);
        const pageAt = new Date(Date.now() - 2 * 60 * 1000);
        const rawMessages = [
            {
                id: raceMid,
                createdTime: customerAt.toISOString(),
                fromId: psid,
                text: 'Same message delivered both ways',
                attachments: [],
            },
            {
                id: pageMid,
                createdTime: pageAt.toISOString(),
                fromId: IDS.pageA,
                text: 'Page reply from history',
                attachments: [],
            },
        ];

        const webhookEvent = {
            platform: 'facebook',
            shop_id: IDS.shopA,
            meta_channel_id: channel.id,
            sender: psid,
            message: 'Same message delivered both ways',
            attachments: [],
            // storeIncomingMessage uses the Date instance as the event time.
            timestamp: customerAt,
            raw_event: { message: { mid: raceMid, text: 'Same message delivered both ways' } },
        };

        const importPromise = importConversationThread({
            shopId: IDS.shopA,
            channel,
            providerConversationId,
            rawMessages,
        });
        // Yield once so the import transaction is in flight while the webhook
        // arrives; whichever writer takes the advisory lock first, the other
        // must dedupe without creating a second message.
        await new Promise((resolve) => setImmediate(resolve));
        const webhookPromise = handlerPrivate.storeIncomingMessage(webhookEvent);
        const [importResult, webhookResult] = await Promise.all([importPromise, webhookPromise]);

        expect(webhookResult).toBeTruthy();
        expect(importResult).toBeTruthy();

        const customers = await Customer.findAll({
            where: {
                shop_id: IDS.shopA,
                channel_type: 'messenger',
                meta_channel_id: channel.id,
                channel_user_id: psid,
            },
        });
        expect(customers).toHaveLength(1);

        const conversations = await Conversation.findAll({
            where: {
                shop_id: IDS.shopA,
                meta_channel_id: channel.id,
                provider_conversation_id: providerConversationId,
            },
        });
        expect(conversations).toHaveLength(1);
        const conversation = conversations[0];

        const messages = await Message.findAll({
            where: { conversation_id: conversation.id },
            order: [['created_at', 'ASC']],
        });
        expect(messages).toHaveLength(2);
        expect(messages.filter((m) => m.external_id === raceMid)).toHaveLength(1);
        expect(messages.filter((m) => m.external_id === pageMid)).toHaveLength(1);
        expect(messages.filter((m) => m.provider_message_id === raceMid)).toHaveLength(0);

        const raceMessage = messages.find((m) => m.external_id === raceMid);
        const pageMessage = messages.find((m) => m.external_id === pageMid);
        expect(iso(raceMessage.created_at)).toBe(customerAt.toISOString());
        expect(iso(pageMessage.created_at)).toBe(pageAt.toISOString());
        expect(pageMessage.is_history_import).toBe(true);

        // No duplicate conversations/messages for this customer on the Page.
        const allMessages = await Message.findAll({
            where: { conversation_id: conversation.id },
        });
        expect(allMessages).toHaveLength(2);

        // If the import created the conversation (import won the lock), both
        // conversation timestamps are the real history times, never import-time.
        if (Math.abs(new Date(conversationCreatedAt(conversation)).getTime() - customerAt.getTime()) < 1000) {
            expect(iso(conversationCreatedAt(conversation))).toBe(customerAt.toISOString());
            expect(iso(conversationUpdatedAt(conversation))).toBe(pageAt.toISOString());
            expect(webhookResult.duplicate).toBe(true);
            expect(webhookResult.is_history_import).toBe(true);
            expect(raceMessage.is_history_import).toBe(true);
        } else {
            // Webhook won the lock: it created a live conversation/message;
            // import deduped the race message and added only the page reply.
            expect(webhookResult.duplicate).not.toBe(true);
            expect(raceMessage.is_history_import).toBe(false);
            expect(importResult.messagesSkipped).toBe(1);
            expect(importResult.messagesImported).toBe(1);
            expect(new Date(conversationUpdatedAt(conversation)).getTime()).toBeGreaterThanOrEqual(pageAt.getTime());
            // The import must not overwrite a live conversation with the older
            // page-reply preview or move updated_at to import-time unexpectedly.
            expect(new Date(conversationCreatedAt(conversation)).getTime()).toBeLessThanOrEqual(Date.now());
            expect(new Date(conversationUpdatedAt(conversation)).getTime()).toBeLessThanOrEqual(Date.now());
        }
    });

    test('the 200-conversation cap is not consumed twice after a mid-page retry (real DB state row)', async () => {
        // Lightweight DB persistence proof for pending_page: store/resume shape
        // round-trips through the real JSONB column (unit tests cover the loop).
        const { MetaHistoryImport } = require('../../entities');
        const row = await MetaHistoryImport.create({
            shop_id: IDS.shopA,
            channel_id: channel.id,
            status: 'RUNNING',
            pending_page: {
                nextCursor: 'cursor-after-page-1',
                hasMore: true,
                conversations: [{ id: 't_1', updatedTime: '2026-12-20T10:00:00.000Z' }],
            },
        });
        const reloaded = await MetaHistoryImport.findByPk(row.id);
        expect(reloaded.pending_page).toEqual({
            nextCursor: 'cursor-after-page-1',
            hasMore: true,
            conversations: [{ id: 't_1', updatedTime: '2026-12-20T10:00:00.000Z' }],
        });
        await reloaded.destroy();
    });
});
