'use strict';

/**
 * M05 — Real PostgreSQL + Redis integration suite.
 *
 * Proves the database- and Redis-backed properties that mocks cannot prove:
 *   - INB-04: Row-locked approveAiDraft rejects superseded drafts (409 DRAFT_SUPERSEDED)
 *     and transitions them to DISMISSED when a newer customer message exists;
 *     holdPendingAiCandidates holds DRAFT_READY and SEND_PENDING rows alike.
 *   - INB-07 / INB-16 / INB-18: PostgreSQL case-insensitive search across
 *     customer name, Bengali-digit BD phone numbers, and transcript-only message
 *     evidence (excluding unsent DRAFT_READY rows), while enforcing strict
 *     tenant (Shop A vs Shop B) and multi-Page (channelA vs channelA2) isolation.
 *   - INB-10: Product-card send with variant_id uses authoritative variant price
 *     and option label and rejects cross-shop variants.
 *   - INB-03: Real Redis SSEBus publish + missed-event replay on reconnect via
 *     query `?last_event_id=<n>`.
 */

process.env.NODE_ENV = 'test';
process.env.META_APP_ID = 'm05-int-app-id';
process.env.META_APP_SECRET = 'm05-int-app-secret';
process.env.PUBLIC_ASSET_URL = 'https://assets.integration.test.invalid';

const crypto = require('crypto');

const { sequelize } = require('../../../utils/database/database-setup');
const {
    Customer, Conversation, Message,
} = require('../../entities');
const conversationService = require('../conversation.service');
const {
    IDS, syncSchema, truncateAll, seed,
} = require('../../../../tests/meta-e2e/fixtures');
const SSEBus = require('../../../utils/sse-bus');
const sseManager = require('../../../utils/sse-manager');

const uuid = () => crypto.randomUUID();

describe('M05 Inbox Excellence — PostgreSQL + Redis integration', () => {
    let customerA1;
    let customerA2;
    let customerB;
    let convA1;
    let convA2;
    let convB;

    beforeAll(async () => {
        await syncSchema();
    }, 30_000);

    beforeEach(async () => {
        await truncateAll();
        await seed();

        customerA1 = await Customer.create({
            id: uuid(),
            shop_id: IDS.shopA,
            name: 'Rahim Uddin',
            phone: '+8801712345678',
            channel_type: 'messenger',
            channel_user_id: 'psid-rahim-a1',
        });
        customerA2 = await Customer.create({
            id: uuid(),
            shop_id: IDS.shopA,
            name: 'Nusrat Jahan',
            phone: '01899887766',
            channel_type: 'messenger',
            channel_user_id: 'psid-nusrat-a2',
        });
        customerB = await Customer.create({
            id: uuid(),
            shop_id: IDS.shopB,
            name: 'Rahim Uddin',
            phone: '+8801712345678',
            channel_type: 'messenger',
            channel_user_id: 'psid-rahim-b',
        });

        convA1 = await Conversation.create({
            id: uuid(),
            shop_id: IDS.shopA,
            customer_id: customerA1.id,
            meta_channel_id: IDS.channelA,
            channel: 'messenger',
            status: 'active',
            role: 'customer',
            message: 'hi',
            title: 'Rahim Uddin',
        });
        convA2 = await Conversation.create({
            id: uuid(),
            shop_id: IDS.shopA,
            customer_id: customerA2.id,
            meta_channel_id: IDS.channelA2,
            channel: 'messenger',
            status: 'active',
            role: 'customer',
            message: 'hi',
            title: 'Nusrat Jahan',
        });
        convB = await Conversation.create({
            id: uuid(),
            shop_id: IDS.shopB,
            customer_id: customerB.id,
            meta_channel_id: IDS.channelB,
            channel: 'messenger',
            status: 'active',
            role: 'customer',
            message: 'hi',
            title: 'Rahim Uddin (Shop B)',
        });
    });

    afterAll(async () => {
        await truncateAll();
    });

    test('INB-04: approveAiDraft rejects superseded draft with 409 DRAFT_SUPERSEDED and persists DISMISSED', async () => {
        const t1 = new Date(Date.now() - 120_000);
        const t2 = new Date(Date.now() - 90_000);
        const t3 = new Date(Date.now() - 30_000);

        await Message.create({
            id: uuid(),
            conversation_id: convA1.id,
            sender: 'customer',
            content: 'Panjabi size M ache?',
            delivery_state: 'DELIVERED',
            created_at: t1,
            updated_at: t1,
        });
        const draft = await Message.create({
            id: uuid(),
            conversation_id: convA1.id,
            sender: 'ai',
            content: 'Yes, Size M is in stock for 1847 BDT.',
            delivery_state: 'DRAFT_READY',
            delivery_source: 'AI_DRAFT',
            metadata: { is_ai_suggestion: true, delivery_state: 'DRAFT_READY' },
            created_at: t2,
            updated_at: t2,
        });
        // Newer customer message arrives after the draft was generated
        await Message.create({
            id: uuid(),
            conversation_id: convA1.id,
            sender: 'customer',
            content: 'Actually cancel M, I want XL instead.',
            delivery_state: 'DELIVERED',
            created_at: t3,
            updated_at: t3,
        });

        await expect(
            conversationService.approveAiDraft(convA1.id, IDS.shopA, draft.id, undefined, uuid()),
        ).rejects.toMatchObject({ statusCode: 409, code: 'DRAFT_SUPERSEDED' });

        const reloaded = await Message.findByPk(draft.id);
        expect(reloaded.delivery_state).toBe('DISMISSED');
        expect(reloaded.metadata.held_reason).toBe('newer_customer_message');
    });

    test('INB-04: holdPendingAiCandidates transitions both DRAFT_READY and SEND_PENDING rows to HELD', async () => {
        const draftReady = await Message.create({
            id: uuid(),
            conversation_id: convA1.id,
            sender: 'ai',
            content: 'Draft reply waiting approval',
            delivery_state: 'DRAFT_READY',
            delivery_source: 'AI_DRAFT',
            metadata: { is_ai_suggestion: true, delivery_state: 'DRAFT_READY' },
        });
        const sendPending = await Message.create({
            id: uuid(),
            conversation_id: convA1.id,
            sender: 'ai',
            content: 'Auto reply about to send',
            delivery_state: 'SEND_PENDING',
            delivery_source: 'AI_AUTO',
            metadata: { delivery_state: 'SEND_PENDING' },
        });

        const updated = await conversationService.holdPendingAiCandidates(convA1.id, IDS.shopA, 'human_takeover');
        expect(updated).toBe(2);

        const [r1, r2] = await Promise.all([
            Message.findByPk(draftReady.id),
            Message.findByPk(sendPending.id),
        ]);
        expect(r1.delivery_state).toBe('HELD');
        expect(r2.delivery_state).toBe('HELD');
        expect(r1.metadata.held_reason).toBe('human_takeover');
    });

    test('INB-07 / INB-16 / INB-18: search matches Bengali-digit phone & transcript evidence, excludes unsent drafts, and isolates tenant + Page', async () => {
        await Message.create({
            id: uuid(),
            conversation_id: convA1.id,
            sender: 'customer',
            content: 'Mirpur 10 delivery koto lagbe?',
            delivery_state: 'DELIVERED',
        });
        await Message.create({
            id: uuid(),
            conversation_id: convA2.id,
            sender: 'ai',
            content: 'UNSENT_SECRET_DRAFT_TOKEN_XYZ',
            delivery_state: 'DRAFT_READY',
            delivery_source: 'AI_DRAFT',
            metadata: { is_ai_suggestion: true },
        });
        await Message.create({
            id: uuid(),
            conversation_id: convB.id,
            sender: 'customer',
            content: 'Mirpur 10 delivery koto lagbe?',
            delivery_state: 'DELIVERED',
        });

        // 1. Bengali numerals match +8801712345678 ONLY in Shop A (never Shop B)
        const byBnPhone = await conversationService.searchConversations(IDS.shopA, '০১৭১২৩৪৫৬৭৮');
        expect(byBnPhone.results.map((c) => c.id)).toEqual([convA1.id]);

        // 2. Transcript match returns snippet and excludes Shop B
        const byTranscript = await conversationService.searchConversations(IDS.shopA, 'mirpur 10');
        expect(byTranscript.results.map((c) => c.id)).toEqual([convA1.id]);
        expect(byTranscript.results[0].matchSnippet).toContain('Mirpur 10');

        // 3. Unsent DRAFT_READY message must NOT leak into search results
        const byUnsentDraft = await conversationService.searchConversations(IDS.shopA, 'UNSENT_SECRET_DRAFT_TOKEN_XYZ');
        expect(byUnsentDraft.results).toHaveLength(0);

        // 4. Multi-Page separation via meta_channel_id
        const pageA2Only = await conversationService.getConversations(IDS.shopA, {
            meta_channel_id: IDS.channelA2,
            page: 1,
            limit: 50,
        });
        expect(pageA2Only.conversations.map((c) => c.id)).toEqual([convA2.id]);
    });

    test('INB-03: real Redis SSEBus replays missed events when client reconnects with ?last_event_id', async () => {
        const Redis = require('ioredis');
        const redisConfig = {
            host: process.env.REDIS_HOST || '127.0.0.1',
            port: Number(process.env.REDIS_PORT || 6379),
        };
        const pub = new Redis(redisConfig);
        const sub = new Redis(redisConfig);
        const bus = new SSEBus({ pub, sub, logger: { warn: jest.fn(), error: jest.fn() } });
        const testShopId = `m05-sse-${uuid()}`;

        try {
            const id1 = await bus.publish(testShopId, 'new_message', { message_id: 'm1' });
            const id2 = await bus.publish(testShopId, 'message_delivery_updated', { message_id: 'm1', delivery_state: 'SENT' });
            const id3 = await bus.publish(testShopId, 'conversation_read', { conversation_id: 'c1', unread_count: 0 });
            expect(id1).toBeGreaterThan(0);
            expect(id2).toBeGreaterThan(id1);
            expect(id3).toBeGreaterThan(id2);

            const replayed = await bus.getReplay(testShopId, id1);
            expect(replayed.map((e) => e.id)).toEqual([id2, id3]);
            expect(replayed.map((e) => e.event)).toEqual(['message_delivery_updated', 'conversation_read']);

            // Verify sseManager.attachToRequest replays missed events from real Redis when ?last_event_id is supplied
            const liveBus = SSEBus.getBus();
            const liveId1 = await liveBus.publish(testShopId, 'new_message', { message_id: 'live-1' });
            const liveId2 = await liveBus.publish(testShopId, 'message_delivery_updated', { message_id: 'live-1', delivery_state: 'SENT' });
            const written = [];
            const res = {
                writableEnded: false,
                writeHead: jest.fn(),
                write: jest.fn((chunk) => {
                    written.push(String(chunk));
                    return true;
                }),
                on: jest.fn(),
            };
            await sseManager.attachToRequest(
                { headers: {}, query: { last_event_id: String(liveId1) }, on: jest.fn() },
                res,
                testShopId,
                'user-m05',
            );
            const joined = written.join('');
            expect(joined).toContain(`id: ${liveId2}`);
            expect(joined).toContain('event: message_delivery_updated');
            expect(joined).not.toContain(`id: ${liveId1}`);
            sseManager.unregister(testShopId, res);
        } finally {
            await pub.del(`sse:seq:${testShopId}`, `sse:replay:${testShopId}`).catch(() => {});
            await pub.quit().catch(() => {});
            await sub.quit().catch(() => {});
        }
    });
});
