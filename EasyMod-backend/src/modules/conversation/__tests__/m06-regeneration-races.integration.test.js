'use strict';

/**
 * M06 R4 / T09 — concurrent regeneration on REAL PostgreSQL.
 *
 * Two service calls race on the same unanswered turn while a barrier holds
 * generation; the row-locked commit transaction (SELECT ... FOR UPDATE) must
 * admit exactly one winner. Separate interleavings force newer-inbound,
 * manual-reply, takeover and close to land DURING generation. The generation
 * seam is wrapped for timing only — the real router/grounding still run
 * (deterministic product reply; the provider wire is stubbed to fail loudly
 * if anything tries to reach it).
 */

process.env.NODE_ENV = 'test';
process.env.META_APP_ID = 'm06-race-app-id';
process.env.META_APP_SECRET = 'm06-race-app-secret';
process.env.PUBLIC_ASSET_URL = 'https://assets.integration.test.invalid';

const crypto = require('crypto');

const { sequelize } = require('../../../utils/database/database-setup');
const { Customer, Conversation, Message, Shop } = require('../../entities');
const Product = require('../../product/product.entity');
const ProductVariant = require('../../product/product-variant.entity');
const InboxDeliveryOutbox = require('../inbox-delivery-outbox.entity');
const conversationService = require('../conversation.service');
const AIChatbotController = require('../ai-chatbot.controller');
const {
    IDS, syncSchema, truncateAll, seed, product,
} = require('../../../../tests/meta-e2e/fixtures');
const {
    MESSAGE_DELIVERY_STATES,
    normalizeDeliveryState,
    isReviewableSuggestion,
} = require('../message-lifecycle');

const uuid = () => crypto.randomUUID();

const DENIM_ID = 'aaaaaaaa-0000-4000-8000-000000000e01';
const PRICE_QUESTION = 'Classic Blue Denim Jeans এর দাম কত?';

const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

describe('M06 R4/T09 — regeneration races on real PostgreSQL', () => {
    let customer;
    let conversation;
    let inbound;
    let realProcessNewIntent;
    let fetchSpy;

    beforeAll(async () => {
        await syncSchema();
        // Provider-boundary stub: the deterministic product reply must not
        // need the wire; any attempted provider/BERT call fails loudly.
        fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
            const host = String(url);
            if (host.includes('bert')) {
                return { ok: false, status: 503, json: async () => ({}), text: async () => 'bert unavailable' };
            }
            throw new Error(`m06-races: unexpected provider fetch ${host}`);
        });
        realProcessNewIntent = AIChatbotController.processNewIntent.bind(AIChatbotController);
    }, 60_000);

    beforeEach(async () => {
        await truncateAll();
        await seed();
        await Product.create(product({
            id: DENIM_ID,
            name: 'Classic Blue Denim Jeans',
            category: 'jeans',
            price: 1290,
            quantity: 8,
            ai_category: 'jeans',
            ai_color_primary: 'blue',
            ai_material: 'Denim',
        }));
        await ProductVariant.bulkCreate([
            {
                id: uuid(), product_id: DENIM_ID,
                option_name: 'Color / Size', option_value: 'Blue / 32',
                price: 1290, quantity: 5, is_active: true,
            },
            {
                id: uuid(), product_id: DENIM_ID,
                option_name: 'Color / Size', option_value: 'Black / 34',
                price: 1390, quantity: 3, is_active: true,
            },
        ]);
        await Shop.update(
            { settings: { ai: { automation_mode: 'DRAFT', confidence_threshold: 75 } } },
            { where: { id: IDS.shopA } },
        );

        customer = await Customer.create({
            id: uuid(),
            shop_id: IDS.shopA,
            name: 'M06 Race Customer',
            channel_type: 'messenger',
            channel_user_id: 'psid-m06-race',
        });
        conversation = await Conversation.create({
            id: uuid(),
            shop_id: IDS.shopA,
            customer_id: customer.id,
            meta_channel_id: IDS.channelA,
            channel: 'messenger',
            status: 'active',
            role: 'user',
            message: PRICE_QUESTION,
            title: 'M06 Race Customer',
        });
        inbound = await Message.create({
            id: uuid(),
            conversation_id: conversation.id,
            sender: 'customer',
            content: PRICE_QUESTION,
            delivery_state: 'DELIVERED',
        });
    });

    afterEach(() => {
        jest.restoreAllMocks();
        // restoreAllMocks removes the fetch spy too — reinstall for next test.
        fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
            const host = String(url);
            if (host.includes('bert')) {
                return { ok: false, status: 503, json: async () => ({}), text: async () => 'bert unavailable' };
            }
            throw new Error(`m06-races: unexpected provider fetch ${host}`);
        });
    });

    afterAll(async () => {
        fetchSpy?.mockRestore();
        await truncateAll();
        await sequelize.close();
    });

    /** Hold generation at a barrier; release lets the REAL router run. */
    const holdGeneration = () => {
        const gate = deferred();
        const started = deferred();
        jest.spyOn(AIChatbotController, 'processNewIntent').mockImplementation(async (...args) => {
            started.resolve();
            await gate.promise;
            return realProcessNewIntent(...args);
        });
        return { gate, started };
    };

    const reviewableDrafts = async () => {
        const rows = await Message.findAll({
            where: { conversation_id: conversation.id, sender: 'ai' },
            order: [['created_at', 'ASC']],
        });
        return rows.filter((row) => isReviewableSuggestion(row));
    };

    test('positive control: a single regeneration stores one grounded DRAFT_READY with no provider id', async () => {
        const message = await conversationService.regenerateAiDraft(conversation.id, IDS.shopA, { actorId: null });
        expect(message.delivery_state).toBe(MESSAGE_DELIVERY_STATES.DRAFT_READY);
        expect(message.provider_message_id).toBeNull();
        // The card-UX condenser may move the price onto the attached card —
        // assert the whole persisted fact surface, not text alone.
        expect(JSON.stringify({
            content: message.content,
            card: message.metadata?.product_card || null,
        }).replace(/,/g, '')).toContain('1290');
        expect(await reviewableDrafts()).toHaveLength(1);
        expect(await InboxDeliveryOutbox.count()).toBe(0);
    });

    test('regenerate × regenerate on the same turn: exactly one winner, the loser gets 409 DRAFT_SUPERSEDED', async () => {
        const { gate, started } = holdGeneration();
        const first = conversationService.regenerateAiDraft(conversation.id, IDS.shopA, {});
        await started.promise;
        const second = conversationService.regenerateAiDraft(conversation.id, IDS.shopA, {});
        // Let the second reach the generation barrier too, then release both.
        await new Promise((resolve) => setTimeout(resolve, 50));
        gate.resolve();

        const results = await Promise.allSettled([first, second]);
        const fulfilled = results.filter((r) => r.status === 'fulfilled');
        const rejected = results.filter((r) => r.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0].reason).toMatchObject({ status: 409, code: 'DRAFT_SUPERSEDED' });
        expect(fulfilled[0].value.delivery_state).toBe(MESSAGE_DELIVERY_STATES.DRAFT_READY);

        const drafts = await reviewableDrafts();
        expect(drafts).toHaveLength(1);
        expect(drafts[0].provider_message_id).toBeNull();
        expect(await InboxDeliveryOutbox.count()).toBe(0);
    });

    test('newer inbound during generation → 409 DRAFT_SUPERSEDED, no draft persisted', async () => {
        const { gate, started } = holdGeneration();
        const pending = conversationService.regenerateAiDraft(conversation.id, IDS.shopA, {});
        await started.promise;
        await Message.create({
            id: uuid(),
            conversation_id: conversation.id,
            sender: 'customer',
            content: 'আসলে ৩৪ সাইজ লাগবে',
            delivery_state: 'DELIVERED',
        });
        gate.resolve();
        await expect(pending).rejects.toMatchObject({ status: 409, code: 'DRAFT_SUPERSEDED' });
        expect(await reviewableDrafts()).toHaveLength(0);
    });

    test('manual agent reply during generation → 409 DRAFT_SUPERSEDED, no draft persisted', async () => {
        const { gate, started } = holdGeneration();
        const pending = conversationService.regenerateAiDraft(conversation.id, IDS.shopA, {});
        await started.promise;
        await Message.create({
            id: uuid(),
            conversation_id: conversation.id,
            sender: 'agent',
            content: 'I will help you directly.',
            delivery_state: 'DELIVERED',
        });
        gate.resolve();
        await expect(pending).rejects.toMatchObject({ status: 409, code: 'DRAFT_SUPERSEDED' });
        expect(await reviewableDrafts()).toHaveLength(0);
    });

    test('human takeover during generation → 409 TAKEOVER_ACTIVE, no draft persisted', async () => {
        const { gate, started } = holdGeneration();
        const pending = conversationService.regenerateAiDraft(conversation.id, IDS.shopA, {});
        await started.promise;
        await Conversation.update({ hitl: true }, { where: { id: conversation.id } });
        gate.resolve();
        await expect(pending).rejects.toMatchObject({ status: 409, code: 'TAKEOVER_ACTIVE' });
        expect(await reviewableDrafts()).toHaveLength(0);
    });

    test('thread closed during generation → 409, no draft persisted', async () => {
        const { gate, started } = holdGeneration();
        const pending = conversationService.regenerateAiDraft(conversation.id, IDS.shopA, {});
        await started.promise;
        await Conversation.update({ status: 'closed' }, { where: { id: conversation.id } });
        gate.resolve();
        await expect(pending).rejects.toMatchObject({ status: 409 });
        expect(await reviewableDrafts()).toHaveLength(0);
    });

    test('emergency stop during generation → 409 EMERGENCY_STOP_ACTIVE, no draft persisted', async () => {
        const { gate, started } = holdGeneration();
        const pending = conversationService.regenerateAiDraft(conversation.id, IDS.shopA, {});
        await started.promise;
        await Shop.update({ ai_emergency_stop: true }, { where: { id: IDS.shopA } });
        gate.resolve();
        await expect(pending).rejects.toMatchObject({ status: 409, code: 'EMERGENCY_STOP_ACTIVE' });
        expect(await reviewableDrafts()).toHaveLength(0);
    });

    // M06 R4 review #8: regenerate × approval race — the spec-required proof the
    // first matrix pass omitted. Generation runs outside the lock, so approval
    // can commit while a regeneration is held at the barrier. Both commit orders
    // must preserve the safety invariants: no late overwrite of a committed send,
    // zero duplicate sends, no events from rolled-back transactions.
    test('regenerate × approval — approval commits during held generation: approved send protected, exactly one outbox send', async () => {
        const draft1 = await conversationService.regenerateAiDraft(conversation.id, IDS.shopA, {});
        expect(draft1.delivery_state).toBe(MESSAGE_DELIVERY_STATES.DRAFT_READY);
        const { gate, started } = holdGeneration();
        const pending = conversationService.regenerateAiDraft(conversation.id, IDS.shopA, {});
        await started.promise;
        // Approval acquires the conversation lock while generation is held outside it.
        const approved = await conversationService.approveAiDraft(conversation.id, IDS.shopA, draft1.id, draft1.content, null);
        expect(approved.message.delivery_state).toBe(MESSAGE_DELIVERY_STATES.SEND_PENDING);
        gate.resolve();
        const regen = await pending.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
        // The committed approval is never overwritten or dismissed by the regeneration.
        const reloaded = await Message.findByPk(draft1.id);
        expect(reloaded.delivery_state).toBe(MESSAGE_DELIVERY_STATES.SEND_PENDING);
        expect((reloaded.metadata || {}).delivery_state).toBe(MESSAGE_DELIVERY_STATES.SEND_PENDING);
        // Exactly one outbox send (the approval); a regenerated draft is held, never sent.
        expect(await InboxDeliveryOutbox.count()).toBe(1);
        expect(await InboxDeliveryOutbox.count({ where: { message_id: draft1.id } })).toBe(1);
        if (regen.ok) {
            expect(regen.v.delivery_state).toBe(MESSAGE_DELIVERY_STATES.DRAFT_READY);
            expect(regen.v.provider_message_id).toBeNull();
        } else {
            expect(regen.e).toMatchObject({ status: 409 });
        }
        for (const d of await reviewableDrafts()) expect(d.provider_message_id).toBeNull();
    });

    test('regenerate × approval — regenerate commits first: old draft dismissed, approval 409s, zero sends', async () => {
        const draft1 = await conversationService.regenerateAiDraft(conversation.id, IDS.shopA, {});
        const { gate, started } = holdGeneration();
        const pending = conversationService.regenerateAiDraft(conversation.id, IDS.shopA, {});
        await started.promise;
        gate.resolve();
        const draft2 = await pending;
        expect(draft2.delivery_state).toBe(MESSAGE_DELIVERY_STATES.DRAFT_READY);
        await expect(conversationService.approveAiDraft(conversation.id, IDS.shopA, draft1.id, draft1.content, null))
            .rejects.toMatchObject({ status: 409 });
        const reloaded = await Message.findByPk(draft1.id);
        expect(reloaded.delivery_state).toBe(MESSAGE_DELIVERY_STATES.DISMISSED);
        expect(await InboxDeliveryOutbox.count()).toBe(0);
    });
});