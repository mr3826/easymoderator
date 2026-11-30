'use strict';

/**
 * The outbound boundary: what actually reaches Meta.
 *
 * The grounding module is deliberately NOT mocked here — these tests run the
 * real gate inside the real worker so the assertion is about the send call
 * itself, not about a helper in isolation. Before the gate existed, whatever
 * the model produced was handed to provider.sendMessage verbatim, with
 * `attachments: []` hard-coded.
 */

process.env.NODE_ENV = 'test';
process.env.API_URL = 'https://api.easymod.tech';
process.env.PUBLIC_ASSET_URL = 'https://api.easymod.tech';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

jest.mock('bullmq', () => ({
    Worker: jest.fn(),
    Queue: jest.fn(() => ({ add: jest.fn() })),
    UnrecoverableError: class UnrecoverableError extends Error {},
}));
jest.mock('src/jobs/message-queue', () => ({ connection: {} }));
jest.mock('src/config/redis', () => ({
    cacheRedis: {
        get: jest.fn(async () => null),
        set: jest.fn(async () => 'OK'),
        setex: jest.fn(async () => 'OK'),
        del: jest.fn(async () => 1),
    },
}));
jest.mock('src/utils/ops-alert', () => ({ opsAlert: jest.fn(async () => {}) }));
jest.mock('src/modules/conversation/conversation.entity', () => ({
    Conversation: { findOne: jest.fn(), findByPk: jest.fn() },
    Message: { findAll: jest.fn(async () => []), count: jest.fn(async () => 1) },
}));
const mockStoredAiMessageUpdate = jest.fn();
const mockRecordAcceptedAiReply = jest.fn();
const mockStoreAIResponse = jest.fn(async (_conversationId, content) => ({
    message: { id: 'ai-1', content, metadata: {}, update: mockStoredAiMessageUpdate },
}));
jest.mock('src/modules/subscription/ai-reply-shadow-ledger.service', () => ({
    recordAcceptedAiReply: (...args) => mockRecordAcceptedAiReply(...args),
}));
jest.mock('src/modules/conversation/conversation-state-standalone.service', () => ({
    detectLanguage: jest.fn(() => 'mixed'),
    extractEntities: jest.fn(() => ({})),
    storeAIResponse: mockStoreAIResponse,
}));
jest.mock('src/modules/channel-providers/provider.registry', () => ({ getProvider: jest.fn() }));
jest.mock('src/utils/sse-manager', () => ({ emit: jest.fn() }));
jest.mock('src/modules/policy/policy.engine', () => ({
    evaluateOutbound: jest.fn(async () => ({ allow: true, decisionId: 'dec-1' })),
}));
jest.mock('src/modules/channel-providers/meta-channel.service', () => ({
    findConnectedById: jest.fn(async () => ({
        id: 'ch-1', shop_id: 'shop-a', platform: 'facebook', status: 'CONNECTED', meta_asset_id: 'page-1',
    })),
    findByMetaAssetId: jest.fn(async () => null),
    findUniqueConnectedByShopAndPlatform: jest.fn(async () => ({
        id: 'ch-1', shop_id: 'shop-a', platform: 'facebook', status: 'CONNECTED', meta_asset_id: 'page-1',
    })),
    getSettings: jest.fn(async () => ({ automation_mode: 'DRAFT', ai_auto_reply: true })),
}));
jest.mock('src/modules/channel-providers/meta-channel.entity', () => ({ findByPk: jest.fn(async () => null) }));
const mockCustomerFindOne = jest.fn(async () => ({
    id: 'cust-1',
    shop_id: 'shop-a',
    channel_type: 'messenger',
    channel_user_id: '12345',
}));
jest.mock('src/modules/customer/customer.entity', () => ({ findOne: mockCustomerFindOne }));
const mockGetShopAiSettings = jest.fn(async () => ({ automation_mode: 'AI_ACTIVE', confidence_threshold: 75 }));
jest.mock('src/modules/shop/shop.service', () => ({ getShopAiSettings: mockGetShopAiSettings }));
const mockFaqFindAll = jest.fn();
jest.mock('src/modules/entities', () => ({
    Subscription: { findOne: jest.fn(async () => ({ status: 'active' })) },
    FaqResponse: { findAll: (...args) => mockFaqFindAll(...args) },
}));
const mockGetOperatingContext = jest.fn();
jest.mock('src/modules/ai/shop-operating-context.service', () => ({
    getOperatingContext: (...args) => mockGetOperatingContext(...args),
    hashOperatingContext: context => require('crypto').createHash('sha256')
        .update(String(context || '').trim()).digest('hex'),
}));
jest.mock('src/modules/subscription/subscription.access', () => ({ isAiActive: jest.fn(() => true) }));
jest.mock('src/modules/ai/sentiment.service', () => ({
    analyzeSentiment: jest.fn(async () => ({ sentiment: 'neutral', score: 0, method: 'keyword' })),
    shouldAutoEscalate: jest.fn(() => false),
}));
jest.mock('src/modules/conversation/order-flow.service', () => ({
    handleOrderFlow: jest.fn(async () => ({ handled: false })),
    hasPurchaseIntent: jest.fn(() => false),
}));
jest.mock('src/modules/conversation/ai-chatbot.controller', () => ({ processNewIntent: jest.fn() }));
jest.mock('src/modules/conversation/human-handoff.service', () => ({ escalateToHuman: jest.fn(async () => {}) }));
jest.mock('src/modules/notification/merchant-notification.service', () => ({
    notifyShop: jest.fn(async () => ({ queued: true })),
}));
jest.mock('src/modules/notification/notification-events', () => ({
    NOTIFICATION_EVENTS: { AI_HITL: 'ai_hitl' },
}));
jest.mock('src/modules/knowledge/knowledge-gap-capture.service', () => ({ recordKnowledgeGap: jest.fn(async () => {}) }));
jest.mock('src/modules/analytics/growth-metrics.service', () => ({ recordActivation: jest.fn(() => Promise.resolve()) }));
jest.mock('src/modules/analytics/funnel-events.service', () => ({ recordInternalFunnelEvent: jest.fn(() => Promise.resolve()) }));
jest.mock('src/modules/shop/ai-messaging', () => ({ buildGreeting: jest.fn(() => '') }));
jest.mock('src/modules/shop/shop.entity', () => ({ findByPk: jest.fn(async () => ({ name: 'Demo', settings: {} })) }));
jest.mock('src/modules/ai/recovery/turn-recovery.service', () => ({
    startTurn: jest.fn(async ({ traceId }) => ({
        turn: { trace_id: traceId, turn_started_at: new Date(), state: 'RECEIVED' },
    })),
    transition: jest.fn(async () => {}),
    requireHuman: jest.fn(async (input) => ({
        turn: null,
        handoff: await require('src/modules/conversation/human-handoff.service').escalateToHuman(input),
    })),
    isHoldingSuppressed: jest.fn(() => false),
    isHardTimeoutSuppressed: jest.fn(() => false),
}));
const mockGetProductsByIds = jest.fn();
jest.mock('src/modules/product/product-search.service', () => ({
    getProductsByIds: (...args) => mockGetProductsByIds(...args),
}));

const { processMessageJob, _private } = require('src/jobs/message-worker');
const { Conversation, Message } = require('src/modules/conversation/conversation.entity');
const { getProvider } = require('src/modules/channel-providers/provider.registry');
const metaChannelService = require('src/modules/channel-providers/meta-channel.service');
const AIChatbotController = require('src/modules/conversation/ai-chatbot.controller');
const { escalateToHuman } = require('src/modules/conversation/human-handoff.service');
const grounding = require('src/modules/ai/grounding');
const { handleOrderFlow } = require('src/modules/conversation/order-flow.service');
const { opsAlert } = require('src/utils/ops-alert');
const merchantNotificationService = require('src/modules/notification/merchant-notification.service');

const SHOP = 'shop-a';
const PHOTO_URL = 'https://api.easymod.tech/uploads/product-images/shop-a/black-saree.jpg';

const sendMessage = jest.fn(async () => ({ ok: true, providerMessageId: 'provider-1' }));

const job = (over = {}) => ({
    data: {
        shopId: SHOP,
        conversationId: 'conv-1',
        messageId: 'msg-1',
        externalId: 'ext-1',
        message: 'black saree picture den',
        platform: 'facebook',
        recipientId: '12345',
        senderInfo: {},
        ...over,
    },
    moveToDelayed: jest.fn(),
    token: 't',
});

/** Evidence for one verified product of this shop, with or without a photo. */
const verifiedEvidence = ({ photo = null, material = null } = {}) => grounding.resolveProductEvidence({
    shopId: SHOP,
    message: 'black saree picture den',
    candidates: [{
        id: 'p-1',
        shop_id: SHOP,
        name: 'Premium Black Saree',
        category: 'saree',
        price: 1490,
        quantity: 3,
        in_stock: true,
        is_active: true,
        variants: [],
        images: [],
        image_url: photo,
        tags: [],
        ai_color: 'black',
        ai_material: material,
    }],
});

const liveProductRow = (photo = null, price = 1490) => ({
    id: 'p-1', shop_id: SHOP, name: 'Premium Black Saree', category: 'saree', price,
    quantity: 3, track_quantity: false, in_stock: true, is_active: true,
    variants: [], images: [], image_url: photo, tags: [], ai_color: 'black', ai_material: null,
});

const sentPayload = () => sendMessage.mock.calls[0][0].normalizedMessage;
const faqContentHash = (faq) => crypto.createHash('sha256')
    .update([faq.category, faq.template_en, faq.template_bn].filter(Boolean).join('\n'), 'utf8')
    .digest('hex');
const operatingContextHash = (context) => crypto.createHash('sha256')
    .update(String(context || '').trim(), 'utf8')
    .digest('hex');

beforeEach(() => {
    jest.clearAllMocks();
    mockRecordAcceptedAiReply.mockResolvedValue({ recorded: false, reason: 'flag_off' });
    mockFaqFindAll.mockResolvedValue([]);
    mockGetOperatingContext.mockResolvedValue('');
    Conversation.findOne.mockResolvedValue({ id: 'conv-1', hitl: false, status: 'open' });
    mockCustomerFindOne.mockResolvedValue({
        id: 'cust-1',
        shop_id: 'shop-a',
        channel_type: 'messenger',
        channel_user_id: '12345',
    });
    mockGetShopAiSettings.mockResolvedValue({ automation_mode: 'AI_ACTIVE', confidence_threshold: 75 });
    metaChannelService.getSettings.mockResolvedValue({ automation_mode: 'DRAFT', ai_auto_reply: true });
    getProvider.mockReturnValue({ sendMessage });
    mockGetProductsByIds.mockImplementation(async (ids, shopId) => ids.includes('p-1') && shopId === SHOP
        ? [liveProductRow()]
        : []);
});

afterEach(() => {
    delete Message.findOne;
});

describe('conversation history preserves grounded product references', () => {
    test('assistant references survive metadata loading for attribute follow-ups', async () => {
        const sourceReferences = [{ kind: 'product', id: 'product-1', title: 'Classic Blue Denim Jacket' }];
        const productPresentation = {
            schemaVersion: '1', status: 'READY', shopId: SHOP,
            selection: 'SINGLE', products: [{ id: 'product-1', shopId: SHOP,
                selectedVariant: { id: 'variant-xl', option: 'Size', value: 'XL' } }],
        };
        Message.findAll.mockResolvedValueOnce([
            { id: 'current', sender: 'customer', content: 'size XL available?', metadata: {} },
            { id: 'assistant-1', sender: 'ai', content: 'Classic Blue Denim Jacket — ৳3200', metadata: { sourceReferences, product_presentation: productPresentation } },
        ]);

        const history = await _private.loadConversationHistory('conversation-1', ['current']);

        expect(history).toHaveLength(1);
        expect(history[0].sourceReferences).toEqual(sourceReferences);
        expect(history[0].productPresentation).toEqual(productPresentation);
    });
});

describe('grounded replies reach Meta intact', () => {
    test('retrying an already provider-accepted AUTO candidate records shadow usage without sending again', async () => {
        const acceptedAt = '2026-11-01T00:00:01.000Z';
        Message.findOne = jest.fn(async ({ where }) => {
            if (where.send_idempotency_key) {
                return {
                    id: 'ai-1',
                    sender: 'ai',
                    content: 'Accepted reply',
                    delivery_source: 'AUTO',
                    delivery_state: 'SENT',
                    provider_message_id: 'provider-accepted-1',
                    metadata: {
                        logical_turn_id: 'turn-1',
                        delivery_source: 'AUTO',
                        delivered: true,
                        provider_send_confirmed: true,
                        provider_message_id: 'provider-accepted-1',
                        provider_accepted_at: acceptedAt,
                    },
                };
            }
            return null;
        });
        mockRecordAcceptedAiReply.mockResolvedValueOnce({ recorded: true, reason: null });

        const result = await processMessageJob(job());

        expect(result).toEqual(expect.objectContaining({
            success: true,
            sent: true,
            reason: 'provider_send_already_claimed',
        }));
        expect(mockRecordAcceptedAiReply).toHaveBeenCalledWith(expect.objectContaining({
            shopId: SHOP,
            acceptedAt,
        }));
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('product presentation contracts are persisted with the grounded AI message', async () => {
        const productPresentation = {
            schemaVersion: '1', status: 'READY', shopId: SHOP,
            selection: 'SINGLE', products: [],
        };
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'A grounded reply',
            confidence: 0.9,
            source: 'llm',
            grounding: grounding.emptyEvidence(SHOP),
            productPresentation,
            attachments: [],
        });

        await processMessageJob(job());

        expect(mockStoreAIResponse.mock.calls[0][2]).toEqual(expect.objectContaining({
            product_presentation: productPresentation,
        }));
    });

    test('a verified product photo is attached to the outbound message', async () => {
        const evidence = verifiedEvidence({ photo: PHOTO_URL });
        mockGetProductsByIds.mockResolvedValueOnce([liveProductRow(PHOTO_URL)]);
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Premium Black Saree — ৳1490 😊',
            confidence: 0.9,
            source: 'llm',
            provider: 'gemini-lite',
            grounding: evidence,
            attachments: [{ type: 'image', url: PHOTO_URL, productId: 'p-1' }],
        });

        const result = await processMessageJob(job());

        expect(result.sent).toBe(true);
        expect(sentPayload().attachments).toEqual([{ type: 'image', url: PHOTO_URL, productId: 'p-1' }]);
        expect(sentPayload().text).toContain('৳1490');
        expect(sentPayload().product_card).toBeUndefined();
    });

    // PE-06: the worker hands the gate-reauthorized card to the provider on the
    // SAME normalizedMessage.product_card carrier the merchant sendProductCard
    // path uses (the provider serializes it as one generic template element).
    test('a gate-authorized product card rides the product_card carrier and suppresses the raw image', async () => {
        const evidence = verifiedEvidence({ photo: PHOTO_URL });
        mockGetProductsByIds.mockResolvedValueOnce([liveProductRow(PHOTO_URL)]);
        const productCard = {
            product_id: 'p-1',
            title: 'Premium Black Saree',
            subtitle: '৳1,490 · In stock',
            image_url: PHOTO_URL,
        };
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Premium Black Saree — ৳1490',
            confidence: 1.0,
            source: 'grounding_product_presentation',
            grounding: evidence,
            attachments: [],
            productCard,
        });

        const result = await processMessageJob(job());

        expect(result.sent).toBe(true);
        expect(sentPayload().product_card).toEqual(productCard);
        // Rule: text + card, never a duplicate raw image body next to the card.
        expect(sentPayload().attachments).toEqual([]);
        // Merchant inbox representation mirrors the P0 product-card metadata
        // contract (projectProductCard already allowlists this shape).
        expect(mockStoreAIResponse.mock.calls[0][2].product_card).toEqual(productCard);
    });

    test('a card whose image is not the verified tenant URL never reaches the provider', async () => {
        const evidence = verifiedEvidence({ photo: PHOTO_URL });
        mockGetProductsByIds.mockResolvedValueOnce([liveProductRow(PHOTO_URL)]);
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Premium Black Saree — ৳1490',
            confidence: 1.0,
            source: 'grounding_product_presentation',
            grounding: evidence,
            attachments: [],
            productCard: {
                product_id: 'p-1',
                title: 'Premium Black Saree',
                subtitle: '৳1,490 · In stock',
                image_url: 'https://evil.example.com/phishing.jpg',
            },
        });

        const result = await processMessageJob(job());

        // The grounded text still sends; the card is forfeited.
        expect(result.sent).toBe(true);
        expect(sentPayload().product_card).toBeUndefined();
        expect(sentPayload().attachments).toEqual([]);
        const storedMetadata = mockStoreAIResponse.mock.calls[0][2];
        expect(storedMetadata).not.toHaveProperty('product_card');
        expect(storedMetadata.grounding_violations).toContain('product_card_provenance_rejected');
    });

    // Batch 1b: the SAME carrier now holds an ARRAY (bounded carousel ≤3).
    // The proposedProductCard -> evaluateCandidate -> outboundProductCard ->
    // metadata.product_card -> provider path must pass it through element-by-
    // element, keep order, and still forbid a raw image beside the cards.
    test('a gate-authorized carousel array rides the product_card carrier', async () => {
        const COTTON_URL = 'https://api.easymod.tech/uploads/product-images/shop-a/cotton.jpg';
        const MAROON_URL = 'https://api.easymod.tech/uploads/product-images/shop-a/maroon.jpg';
        const rows = [
            { ...liveProductRow(PHOTO_URL), name: 'Premium Black Saree' },
            { ...liveProductRow(COTTON_URL, 990), id: 'p-2', name: 'Premium Cotton Saree' },
            { ...liveProductRow(MAROON_URL, 1290), id: 'p-3', name: 'Premium Maroon Saree' },
        ];
        const evidence = grounding.resolveProductEvidence({
            shopId: SHOP,
            message: 'premium saree price?',
            candidates: rows,
        });
        expect(evidence.verifiedProducts).toHaveLength(3);
        mockGetProductsByIds.mockResolvedValueOnce(rows);
        const productCard = rows.map(row => ({
            product_id: row.id,
            title: row.name,
            subtitle: `৳${row.price} · In stock`,
            image_url: row.image_url,
        }));
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Premium Black Saree / Cotton Saree / Maroon Saree — which one?',
            confidence: 1.0,
            source: 'grounding_ambiguous_products',
            grounding: evidence,
            attachments: [],
            productCard,
        });

        const result = await processMessageJob(job({ message: 'premium saree price?' }));

        expect(result.sent).toBe(true);
        // Order preserved, array shape preserved end to end.
        expect(sentPayload().product_card).toEqual(productCard);
        expect(sentPayload().attachments).toEqual([]);
        expect(mockStoreAIResponse.mock.calls[0][2].product_card).toEqual(productCard);
    });

    test('a carousel with one forged image loses exactly that card on the wire', async () => {
        const COTTON_URL = 'https://api.easymod.tech/uploads/product-images/shop-a/cotton.jpg';
        const rows = [
            { ...liveProductRow(PHOTO_URL), name: 'Premium Black Saree' },
            { ...liveProductRow(COTTON_URL, 990), id: 'p-2', name: 'Premium Cotton Saree' },
        ];
        const evidence = grounding.resolveProductEvidence({
            shopId: SHOP,
            message: 'premium saree price?',
            candidates: rows,
        });
        mockGetProductsByIds.mockResolvedValueOnce(rows);
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Two sarees — which one?',
            confidence: 1.0,
            source: 'grounding_ambiguous_products',
            grounding: evidence,
            attachments: [],
            productCard: [
                { product_id: 'p-1', title: 'Premium Black Saree', subtitle: '৳1490 · In stock', image_url: PHOTO_URL },
                { product_id: 'p-2', title: 'Premium Cotton Saree', subtitle: '৳990 · In stock', image_url: 'https://evil.example.com/phishing.jpg' },
            ],
        });

        const result = await processMessageJob(job({ message: 'premium saree price?' }));

        expect(result.sent).toBe(true);
        // The unauthorized card is dropped; the other survives; never a leak.
        expect(sentPayload().product_card).toEqual([
            { product_id: 'p-1', title: 'Premium Black Saree', subtitle: '৳1490 · In stock', image_url: PHOTO_URL },
        ]);
        expect(mockStoreAIResponse.mock.calls[0][2].grounding_violations)
            .toContain('product_card_provenance_rejected');
    });

    test('a card and an attachment can never both serialize to the wire', async () => {
        // Even if a caller proposes both, the provider payload must carry the
        // card alone — the image lives inside the generic element.
        const evidence = verifiedEvidence({ photo: PHOTO_URL });
        mockGetProductsByIds.mockResolvedValueOnce([liveProductRow(PHOTO_URL)]);
        const productCard = {
            product_id: 'p-1',
            title: 'Premium Black Saree',
            subtitle: '৳1,490 · In stock',
            image_url: PHOTO_URL,
        };
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Premium Black Saree — ৳1490',
            confidence: 1.0,
            source: 'grounding_product_presentation',
            grounding: evidence,
            attachments: [{ type: 'image', url: PHOTO_URL, productId: 'p-1' }],
            productCard,
        });

        const result = await processMessageJob(job());

        expect(result.sent).toBe(true);
        expect(sentPayload().product_card).toEqual(productCard);
        expect(sentPayload().attachments).toEqual([]);
    });

    test('a product price changed during generation holds the reply before provider delivery', async () => {
        const evidence = verifiedEvidence();
        mockGetProductsByIds.mockResolvedValueOnce([liveProductRow(null, 1590)]);
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Premium Black Saree — ৳1490',
            confidence: 0.9,
            source: 'llm',
            provider: 'gemini-lite',
            grounding: evidence,
            attachments: [],
        });

        const result = await processMessageJob(job());

        expect(mockGetProductsByIds).toHaveBeenCalledWith(['p-1'], SHOP, { throwOnError: true });
        expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'product_evidence_stale' }));
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('FAQ policy evidence is compared with the active tenant row before send', async () => {
        const faq = {
            id: '1', shop_id: SHOP, is_active: true,
            category: 'Delivery fee', template_en: 'Delivery fee is ৳60.', template_bn: null,
        };
        const evidence = grounding.emptyEvidence(SHOP);
        evidence.knowledgeIds = ['1'];
        evidence.knowledgeFound = true;
        evidence.knowledgeSnapshots = [{ id: '1', type: 'faq', contentHash: faqContentHash(faq) }];
        mockFaqFindAll.mockResolvedValueOnce([faq]);

        await expect(_private.revalidateKnowledgeEvidenceBeforeSend(evidence))
            .resolves.toEqual({ valid: true, changedKnowledgeIds: [] });
        // Pre-send revalidation is published-only (20261126_001 lifecycle; the
        // is_active mirror stays for rollback-window rows) and fetches the
        // question column so the content hash prefers it.
        expect(mockFaqFindAll).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ shop_id: SHOP, is_active: true, status: 'published' }),
            attributes: expect.arrayContaining(['id', 'question', 'category', 'template_en', 'template_bn']),
        }));
    });

    test('changed or deactivated FAQ evidence is not current at the send boundary', async () => {
        const faq = {
            id: '1', shop_id: SHOP, is_active: true,
            category: 'Delivery fee', template_en: 'Delivery fee is ৳60.', template_bn: null,
        };
        const evidence = grounding.emptyEvidence(SHOP);
        evidence.knowledgeIds = ['1'];
        evidence.knowledgeFound = true;
        evidence.knowledgeSnapshots = [{ id: '1', type: 'faq', contentHash: faqContentHash(faq) }];
        mockFaqFindAll.mockResolvedValueOnce([{
            ...faq, template_en: 'Delivery fee is ৳80.',
        }]);

        await expect(_private.revalidateKnowledgeEvidenceBeforeSend(evidence))
            .resolves.toEqual({ valid: false, changedKnowledgeIds: ['1'] });

        mockFaqFindAll.mockResolvedValueOnce([]);
        await expect(_private.revalidateKnowledgeEvidenceBeforeSend(evidence))
            .resolves.toEqual({ valid: false, changedKnowledgeIds: ['1'] });
    });

    test('a failed FAQ freshness read stays retryable', async () => {
        const faq = {
            id: '1', shop_id: SHOP, is_active: true,
            category: 'Delivery fee', template_en: 'Delivery fee is ৳60.', template_bn: null,
        };
        const evidence = grounding.emptyEvidence(SHOP);
        evidence.knowledgeIds = ['1'];
        evidence.knowledgeFound = true;
        evidence.knowledgeSnapshots = [{ id: '1', type: 'faq', contentHash: faqContentHash(faq) }];
        mockFaqFindAll.mockRejectedValueOnce(new Error('FAQ store unavailable'));

        await expect(_private.revalidateKnowledgeEvidenceBeforeSend(evidence)).rejects.toMatchObject({
            code: 'KNOWLEDGE_EVIDENCE_REVALIDATION_FAILED',
            retryable: true,
        });
    });

    test('operating payment and delivery context is compared with the current shop settings', async () => {
        const evidence = grounding.emptyEvidence(SHOP);
        evidence.operatingContextHash = operatingContextHash('COD only; no MFS number.');
        mockGetOperatingContext.mockResolvedValueOnce('COD only; no MFS number.');
        await expect(_private.revalidateOperatingContextBeforeSend(evidence))
            .resolves.toEqual({ valid: true, changed: false });

        mockGetOperatingContext.mockResolvedValueOnce('bKash 01712345678 is now active.');
        await expect(_private.revalidateOperatingContextBeforeSend(evidence))
            .resolves.toEqual({ valid: false, changed: true });
        expect(mockGetOperatingContext).toHaveBeenCalledWith(SHOP, { strict: true });
    });

    test('knowledge evidence without an operating-context hash is stale at the send boundary', async () => {
        const evidence = grounding.emptyEvidence(SHOP);
        evidence.knowledgeIds = ['faq-1'];
        evidence.knowledgeFound = true;

        await expect(_private.revalidateOperatingContextBeforeSend(evidence))
            .resolves.toEqual({ valid: false, changed: true });
        expect(mockGetOperatingContext).not.toHaveBeenCalled();
    });

    test('operating policy text without its context hash is stale at the send boundary', async () => {
        const evidence = grounding.emptyEvidence(SHOP);
        grounding.withPolicyText(evidence, 'Delivery is available nationwide.');

        await expect(_private.revalidateOperatingContextBeforeSend(evidence))
            .resolves.toEqual({ valid: false, changed: true });
        expect(mockGetOperatingContext).not.toHaveBeenCalled();
    });

    test('an operating-context read failure remains retryable', async () => {
        const evidence = grounding.emptyEvidence(SHOP);
        evidence.operatingContextHash = operatingContextHash('COD only.');
        mockGetOperatingContext.mockRejectedValueOnce(new Error('shop settings unavailable'));

        await expect(_private.revalidateOperatingContextBeforeSend(evidence)).rejects.toMatchObject({
            code: 'OPERATING_CONTEXT_REVALIDATION_FAILED',
            retryable: true,
        });
    });

    test('changed payment settings hold the candidate before provider delivery', async () => {
        const evidence = grounding.emptyEvidence(SHOP);
        evidence.operatingContextHash = operatingContextHash('COD only; no MFS number.');
        mockGetOperatingContext.mockResolvedValueOnce('bKash 01712345678 is now active.');
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'We can help with your question.',
            confidence: 0.9,
            source: 'llm',
            grounding: evidence,
            attachments: [],
        });

        const result = await processMessageJob(job());

        expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'operating_context_stale' }));
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('knowledge without a verifiable FAQ snapshot is held instead of auto-sent', async () => {
        const evidence = grounding.emptyEvidence(SHOP);
        evidence.knowledgeIds = ['custom-knowledge-1'];
        evidence.knowledgeFound = true;

        await expect(_private.revalidateKnowledgeEvidenceBeforeSend(evidence))
            .resolves.toEqual({ valid: false, changedKnowledgeIds: ['custom-knowledge-1'] });
        expect(mockFaqFindAll).not.toHaveBeenCalled();
    });

    test('an FAQ policy changed after generation is held before provider delivery', async () => {
        const faq = {
            id: '1', shop_id: SHOP, is_active: true,
            category: 'Delivery fee', template_en: 'Delivery fee is ৳60.', template_bn: null,
        };
        const evidence = grounding.emptyEvidence(SHOP);
        evidence.knowledgeIds = ['1'];
        evidence.knowledgeFound = true;
        evidence.knowledgeSnapshots = [{ id: '1', type: 'faq', contentHash: faqContentHash(faq) }];
        grounding.withPolicyText(evidence, faq.template_en);
        mockFaqFindAll.mockResolvedValueOnce([{
            ...faq, template_en: 'Delivery fee is ৳80.',
        }]);
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Delivery fee is ৳60.',
            confidence: 0.9,
            source: 'llm',
            grounding: evidence,
            attachments: [],
        });

        const result = await processMessageJob(job());

        expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'knowledge_evidence_stale' }));
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('media belonging to another product never leaves the worker', async () => {
        const evidence = verifiedEvidence({ photo: PHOTO_URL });
        mockGetProductsByIds.mockResolvedValueOnce([liveProductRow(PHOTO_URL)]);
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Premium Black Saree — ৳1490',
            confidence: 0.9,
            source: 'llm',
            grounding: evidence,
            attachments: [{ type: 'image', url: 'https://cdn.easymod.tech/products/someone-else.jpg' }],
        });

        await processMessageJob(job());

        expect(sentPayload().attachments).toEqual([]);
    });

    test('a product with no stored photo sends no attachment at all', async () => {
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Premium Black Saree — ৳1490. Chobi ekhon nei.',
            confidence: 0.9,
            source: 'llm',
            grounding: verifiedEvidence({ photo: null }),
            attachments: [],
        });

        await processMessageJob(job());

        expect(sentPayload().attachments).toEqual([]);
    });
});

describe('message-worker channel routing', () => {
    test('resolves an explicit channel only when shop, platform, status, and Page match', async () => {
        const channel = {
            id: 'ch-1',
            shop_id: SHOP,
            platform: 'facebook',
            status: 'CONNECTED',
            meta_asset_id: 'page-1',
        };
        metaChannelService.findConnectedById.mockResolvedValueOnce(channel);

        await expect(_private.resolveChannelForJob(SHOP, 'messenger', 'ch-1', 'page-1'))
            .resolves.toBe(channel);
        expect(metaChannelService.findConnectedById).toHaveBeenCalledWith('ch-1', {
            shopId: SHOP,
            platform: 'facebook',
            metaAssetId: 'page-1',
        });
        expect(metaChannelService.findUniqueConnectedByShopAndPlatform).not.toHaveBeenCalled();
    });

    test('never falls back to a shop-wide channel when the explicit channel is invalid', async () => {
        metaChannelService.findConnectedById.mockResolvedValueOnce(null);

        await expect(_private.resolveChannelForJob(SHOP, 'facebook', 'stale-channel', 'page-1'))
            .resolves.toBeNull();
        expect(metaChannelService.findUniqueConnectedByShopAndPlatform).not.toHaveBeenCalled();
    });

    test('propagates an explicit channel lookup failure instead of converting it to no channel', async () => {
        const lookupError = new Error('channel store unavailable');
        metaChannelService.findConnectedById.mockRejectedValueOnce(lookupError);

        await expect(_private.resolveChannelForJob(SHOP, 'facebook', 'channel-1', 'page-1'))
            .rejects.toBe(lookupError);
        expect(metaChannelService.findUniqueConnectedByShopAndPlatform).not.toHaveBeenCalled();
    });

    test('retries a job with no resolved channel without entering the AI or send path', async () => {
        metaChannelService.findConnectedById.mockResolvedValueOnce(null);

        await expect(processMessageJob(job({ metaChannelId: 'stale-channel' }))).rejects.toMatchObject({
            code: 'META_CHANNEL_UNAVAILABLE',
            retryable: true,
        });
        expect(AIChatbotController.processNewIntent).not.toHaveBeenCalled();
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('rejects an explicit channel returned with a different Page asset', async () => {
        metaChannelService.findConnectedById.mockResolvedValueOnce({
            id: 'ch-1',
            shop_id: SHOP,
            platform: 'facebook',
            status: 'CONNECTED',
            meta_asset_id: 'page-2',
        });

        await expect(_private.resolveChannelForJob(SHOP, 'facebook', 'ch-1', 'page-1'))
            .resolves.toBeNull();
        expect(metaChannelService.findUniqueConnectedByShopAndPlatform).not.toHaveBeenCalled();
    });

    test('resolves a supplied Page asset without falling back to an arbitrary shop channel', async () => {
        const channel = {
            id: 'ch-1',
            shop_id: SHOP,
            platform: 'facebook',
            status: 'CONNECTED',
            meta_asset_id: 'page-1',
        };
        metaChannelService.findByMetaAssetId.mockResolvedValueOnce(channel);

        await expect(_private.resolveChannelForJob(SHOP, 'facebook', null, 'page-1'))
            .resolves.toBe(channel);
        expect(metaChannelService.findUniqueConnectedByShopAndPlatform).not.toHaveBeenCalled();
    });
});

describe('ungrounded replies are replaced before the send', () => {
    test('an invented price is never the text handed to the provider', async () => {
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Ji, chiffon saree ache — 2200 taka!',
            confidence: 0.9,
            source: 'llm',
            provider: 'gemini-lite',
            grounding: grounding.resolveProductEvidence({
                shopId: SHOP,
                message: 'chiffon saree ache?',
                candidates: [],
            }),
            attachments: [],
        });

        const result = await processMessageJob(job({ message: 'chiffon saree ache?' }));

        expect(result.sent).toBe(true);
        expect(sentPayload().text).not.toContain('2200');
        expect(sentPayload().text.toLowerCase()).toContain('pacchi na');
    });

    test('a Page link offered instead of a product photo is stripped', async () => {
        const evidence = grounding.resolveProductEvidence({
            shopId: SHOP,
            message: 'chiffon saree picture den',
            candidates: [],
        });
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Amader page dekhen https://facebook.com/demoshop',
            confidence: 0.9,
            source: 'llm',
            grounding: evidence,
            attachments: [],
        });

        await processMessageJob(job({ message: 'chiffon saree picture den' }));

        expect(sentPayload().text).not.toContain('facebook.com');
        expect(sentPayload().attachments).toEqual([]);
    });

    test('a catalog outage holds the turn and pulls in a human instead of answering', async () => {
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Ji, ache!',
            confidence: 0.9,
            source: 'llm',
            grounding: grounding.resolveProductEvidence({
                shopId: SHOP,
                message: 'black saree ache?',
                candidates: [],
                retrievalFailed: true,
            }),
            attachments: [],
        });

        const result = await processMessageJob(job({ message: 'black saree ache?' }));

        expect(sendMessage).not.toHaveBeenCalled();
        expect(result.reason).toBe('low_confidence_handoff');
        expect(escalateToHuman).toHaveBeenCalled();
    });

    test('an unusable completion with nothing to answer suppresses the send', async () => {
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: '',
            confidence: 0.9,
            source: 'llm',
            grounding: grounding.emptyEvidence(SHOP),
            attachments: [],
        });

        const result = await processMessageJob(job({ message: 'hmm' }));

        expect(sendMessage).not.toHaveBeenCalled();
        expect(result.reason).toBe('grounding_suppressed');
        expect(escalateToHuman).toHaveBeenCalled();
    });
});

describe('existing behaviour is preserved', () => {
    test('deterministic order-flow replies are not second-guessed by the gate', async () => {
        const { handleOrderFlow } = require('src/modules/conversation/order-flow.service');
        handleOrderFlow.mockResolvedValue({
            handled: true,
            response: 'Total ৳3,750 — apnar naam ta bolun.',
            confidence: 1.0,
            meta: { step: 'NAME' },
        });

        const result = await processMessageJob(job({ message: 'order korbo' }));

        expect(result.sent).toBe(true);
        expect(sentPayload().text).toContain('3,750');
    });

    test('a duplicate delivery is still dropped before any AI work', async () => {
        const { cacheRedis } = require('src/config/redis');
        cacheRedis.set.mockResolvedValueOnce(null); // NX claim lost → already seen

        const result = await processMessageJob(job());

        expect(result).toEqual({ skipped: true, reason: 'duplicate', externalId: 'ext-1' });
        expect(AIChatbotController.processNewIntent).not.toHaveBeenCalled();
    });

    test('releases the dedup claim when a retryable provider send fails', async () => {
        const { cacheRedis } = require('src/config/redis');
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'A grounded reply',
            confidence: 0.9,
            source: 'llm',
            provider: 'gemini-lite',
            grounding: grounding.emptyEvidence(SHOP),
            attachments: [],
        });
        sendMessage.mockRejectedValueOnce(new Error('temporary Meta failure'));

        await expect(processMessageJob(job())).rejects.toThrow('temporary Meta failure');

        expect(cacheRedis.del).toHaveBeenCalledWith('msg:dedup:shop-a:facebook:ext-1');
    });

    test('persists acknowledged components when a later provider component fails', async () => {
        const partialError = Object.assign(new Error('attachment fetch failed'), {
            code: 'META_API_ERROR',
            providerMessageIds: ['mid_text_partial'],
            providerComponents: [
                { index: 0, type: 'text', attempted: true, status: 'ACKNOWLEDGED', providerMessageId: 'mid_text_partial' },
                { index: 1, type: 'image', attempted: true, status: 'FAILED', providerMessageId: null, failureCode: 100 },
            ],
            providerFailure: { code: 'META_API_ERROR', status: 400, metaCode: 100, metaSubcode: 2018001 },
        });
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Photo attached',
            confidence: 0.9,
            source: 'llm',
            provider: 'gemini-lite',
            grounding: verifiedEvidence({ photo: PHOTO_URL }),
            attachments: [{ type: 'image', url: PHOTO_URL, productId: 'p-1' }],
        });
        sendMessage.mockRejectedValueOnce(partialError);

        await expect(processMessageJob(job())).rejects.toBe(partialError);

        expect(mockStoredAiMessageUpdate).toHaveBeenCalledWith(expect.objectContaining({
            provider_message_id: 'mid_text_partial',
            metadata: expect.objectContaining({
                delivered: false,
                delivery_state: 'FAILED',
                provider_send_attempted: true,
                provider_message_ids: ['mid_text_partial'],
                provider_components: expect.arrayContaining([
                    expect.objectContaining({ type: 'text', status: 'ACKNOWLEDGED' }),
                    expect.objectContaining({ type: 'image', status: 'FAILED' }),
                ]),
                provider_failure: expect.objectContaining({ metaCode: 100, metaSubcode: 2018001 }),
            }),
        }));
    });

    test('a policy denial still holds the reply as a draft rather than sending', async () => {
        const policyEngine = require('src/modules/policy/policy.engine');
        policyEngine.evaluateOutbound.mockResolvedValueOnce({ allow: false, reason: 'OUTSIDE_24H' });
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'Premium Black Saree — ৳1490',
            confidence: 0.9,
            source: 'llm',
            grounding: verifiedEvidence({ photo: PHOTO_URL }),
            attachments: [],
        });

        const result = await processMessageJob(job());

        expect(result.sent).toBe(false);
        expect(result.reason).toBe('OUTSIDE_24H');
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('a policy denial after order mutation holds the deterministic template without sending', async () => {
        handleOrderFlow.mockResolvedValueOnce({
            handled: true,
            response: 'generated order success with unsupported claims',
            confidence: 0.1,
            meta: {
                completed: true,
                order: { id: 'ord-1', order_number: 'ORD-1', order_status: 'confirmed' },
            },
        });
        const policyEngine = require('src/modules/policy/policy.engine');
        policyEngine.evaluateOutbound.mockResolvedValueOnce({ allow: false, reason: 'DRAFT_MODE', decisionId: 'deny-1' });

        const result = await processMessageJob(job({ message: 'yes' }));

        expect(result).toEqual(expect.objectContaining({
            sent: false,
            reason: 'post_mutation_template',
        }));
        expect(sendMessage).not.toHaveBeenCalled();
        expect(mockStoreAIResponse).toHaveBeenCalledWith(
            'conv-1',
            expect.stringContaining('ORD-1'),
            expect.objectContaining({ order_flow: expect.any(Object) }),
        );
        expect(mockStoredAiMessageUpdate).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({
                delivered: false,
                held_reason: 'executed_mutation_without_outbound_send',
                delivery_state: 'HELD',
            }),
            delivery_state: 'HELD',
        }));
        expect(opsAlert).toHaveBeenCalledWith(
            'executed_mutation_without_outbound_send',
            expect.objectContaining({ level: 'error' }),
        );
        expect(merchantNotificationService.notifyShop).toHaveBeenCalledWith(
            SHOP,
            'ai_hitl',
            expect.objectContaining({
                reason: 'executed_mutation_without_outbound_send',
                orderNumber: 'ORD-1',
            }),
            expect.any(Object),
        );
    });

    test('a grounding denial after order mutation also holds and alerts without sending', async () => {
        handleOrderFlow.mockResolvedValueOnce({
            handled: true,
            response: 'generated order success',
            confidence: 0.1,
            meta: {
                completed: true,
                order: { id: 'ord-2', order_number: 'ORD-2', order_status: 'confirmed' },
            },
        });
        const policyEngine = require('src/modules/policy/policy.engine');
        policyEngine.evaluateOutbound.mockResolvedValueOnce({ allow: false, reason: 'OUTSIDE_24H', decisionId: 'deny-2' });

        const result = await processMessageJob(job({ message: 'yes' }));

        expect(result.sent).toBe(false);
        expect(sendMessage).not.toHaveBeenCalled();
        expect(opsAlert).toHaveBeenCalledWith(
            'executed_mutation_without_outbound_send',
            expect.objectContaining({ level: 'error' })
        );
        expect(require('src/modules/notification/merchant-notification.service').notifyShop)
            .toHaveBeenCalledWith(
                SHOP,
                'ai_hitl',
                expect.objectContaining({ reason: 'executed_mutation_without_outbound_send' }),
                 expect.any(Object)
             );
    });

    test('grounding suppression after order mutation holds the deterministic response without a synthetic allow', async () => {
        handleOrderFlow.mockResolvedValueOnce({
            handled: true,
            response: 'generated order success',
            confidence: 1,
            meta: {
                completed: true,
                order: { id: 'ord-grounding', order_number: 'ORD-G', order_status: 'confirmed' },
            },
        });
        const evaluateCandidate = jest.spyOn(grounding, 'evaluateCandidate').mockReturnValue({
            decision: grounding.GroundingDecision.SUPPRESS,
            reasonCode: grounding.ReasonCode.MODEL_OUTPUT_INVALID,
            text: null,
            attachments: [],
            violations: ['forced_test_suppression'],
        });

        try {
            const result = await processMessageJob(job({ message: 'yes' }));

            expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'post_mutation_template' }));
            expect(sendMessage).not.toHaveBeenCalled();
            expect(merchantNotificationService.notifyShop).toHaveBeenCalledWith(
                SHOP,
                'ai_hitl',
                expect.objectContaining({ reason: 'executed_mutation_without_outbound_send' }),
                expect.any(Object),
            );
        } finally {
            evaluateCandidate.mockRestore();
        }
    });

    test('grounding dependency failure after order mutation holds and alerts without sending', async () => {
        handleOrderFlow.mockResolvedValueOnce({
            handled: true,
            response: 'generated order success',
            confidence: 1,
            meta: {
                completed: true,
                order: { id: 'ord-grounding-error', order_number: 'ORD-GE', order_status: 'confirmed' },
            },
        });
        const evaluateCandidate = jest.spyOn(grounding, 'evaluateCandidate')
            .mockImplementationOnce(() => { throw new Error('grounding dependency unavailable'); });

        try {
            const result = await processMessageJob(job({ message: 'yes' }));

            expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'post_mutation_template' }));
            expect(sendMessage).not.toHaveBeenCalled();
            expect(merchantNotificationService.notifyShop).toHaveBeenCalledWith(
                SHOP,
                'ai_hitl',
                expect.objectContaining({ reason: 'executed_mutation_without_outbound_send' }),
                expect.any(Object),
            );
        } finally {
            evaluateCandidate.mockRestore();
        }
    });

    test('post-mutation draft persistence failure still alerts and never reports a send', async () => {
        handleOrderFlow.mockResolvedValueOnce({
            handled: true,
            response: 'generated order success',
            confidence: 1,
            meta: {
                completed: true,
                order: { id: 'ord-store-error', order_number: 'ORD-SE', order_status: 'confirmed' },
            },
        });
        mockStoreAIResponse.mockRejectedValueOnce(new Error('AI response store unavailable'));
        const policyEngine = require('src/modules/policy/policy.engine');
        policyEngine.evaluateOutbound.mockResolvedValueOnce({ allow: false, reason: 'NO_CONSENT', decisionId: 'deny-store' });

        await expect(processMessageJob(job({ message: 'yes' }))).rejects.toThrow('AI response store unavailable');
        expect(sendMessage).not.toHaveBeenCalled();
        expect(merchantNotificationService.notifyShop).toHaveBeenCalledWith(
            SHOP,
            'ai_hitl',
            expect.objectContaining({ reason: 'executed_mutation_without_outbound_send' }),
            expect.any(Object),
        );
    });

    test('customer context dependency failure after order mutation holds and alerts without sending', async () => {
        handleOrderFlow.mockResolvedValueOnce({
            handled: true,
            response: 'generated order success',
            confidence: 1,
            meta: {
                completed: true,
                order: { id: 'ord-customer-error', order_number: 'ORD-CE', order_status: 'confirmed' },
            },
        });
        mockCustomerFindOne.mockRejectedValueOnce(new Error('customer store unavailable'));

        const result = await processMessageJob(job({ message: 'yes' }));

        expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'post_mutation_template' }));
        expect(sendMessage).not.toHaveBeenCalled();
        expect(merchantNotificationService.notifyShop).toHaveBeenCalledWith(
            SHOP,
            'ai_hitl',
            expect.objectContaining({ reason: 'executed_mutation_without_outbound_send' }),
            expect.any(Object),
        );
    });

    test('latest channel settings failure after order mutation holds and alerts without sending', async () => {
        handleOrderFlow.mockResolvedValueOnce({
            handled: true,
            response: 'generated order success',
            confidence: 1,
            meta: {
                completed: true,
                order: { id: 'ord-settings-error', order_number: 'ORD-SE2', order_status: 'confirmed' },
            },
        });
        metaChannelService.getSettings
            .mockResolvedValueOnce({ automation_mode: 'AI_ACTIVE', ai_auto_reply: true })
            // Fresh allow_order_creation re-read immediately before the mutation.
            .mockResolvedValueOnce({ automation_mode: 'AI_ACTIVE', ai_auto_reply: true })
            .mockRejectedValueOnce(new Error('latest channel settings unavailable'));

        const result = await processMessageJob(job({ message: 'yes' }));

        expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'post_mutation_template' }));
        expect(sendMessage).not.toHaveBeenCalled();
        expect(merchantNotificationService.notifyShop).toHaveBeenCalledWith(
            SHOP,
            'ai_hitl',
            expect.objectContaining({ reason: 'executed_mutation_without_outbound_send' }),
            expect.any(Object),
        );
    });

    test('channel disconnect after order mutation holds and alerts without sending', async () => {
        handleOrderFlow.mockResolvedValueOnce({
            handled: true,
            response: 'generated order success',
            confidence: 1,
            meta: {
                completed: true,
                order: { id: 'ord-disabled', order_number: 'ORD-D', order_status: 'confirmed' },
            },
        });
        const channel = {
            id: 'ch-1',
            shop_id: SHOP,
            platform: 'facebook',
            status: 'CONNECTED',
            meta_asset_id: 'page-1',
        };
        metaChannelService.findUniqueConnectedByShopAndPlatform.mockResolvedValueOnce(channel);
        metaChannelService.getSettings
            .mockResolvedValueOnce({ automation_mode: 'AI_ACTIVE', ai_auto_reply: true })
            .mockImplementationOnce(async () => {
                channel.status = 'DISCONNECTED';
                return { automation_mode: 'AI_ACTIVE', ai_auto_reply: true };
            });

        const result = await processMessageJob(job({ message: 'yes' }));

        expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'post_mutation_template' }));
        expect(sendMessage).not.toHaveBeenCalled();
        expect(merchantNotificationService.notifyShop).toHaveBeenCalledWith(
            SHOP,
            'ai_hitl',
            expect.objectContaining({ reason: 'executed_mutation_without_outbound_send' }),
            expect.any(Object),
        );
    });

    test('policy dependency failure after order mutation holds and alerts without sending', async () => {
        handleOrderFlow.mockResolvedValueOnce({
            handled: true,
            response: 'generated order success',
            confidence: 1,
            meta: {
                completed: true,
                order: { id: 'ord-policy-error', order_number: 'ORD-PE', order_status: 'confirmed' },
            },
        });
        const policyEngine = require('src/modules/policy/policy.engine');
        policyEngine.evaluateOutbound.mockRejectedValueOnce(new Error('policy dependency unavailable'));

        const result = await processMessageJob(job({ message: 'yes' }));

        expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'post_mutation_template' }));
        expect(sendMessage).not.toHaveBeenCalled();
        expect(merchantNotificationService.notifyShop).toHaveBeenCalledWith(
            SHOP,
            'ai_hitl',
            expect.objectContaining({ reason: 'executed_mutation_without_outbound_send' }),
            expect.any(Object),
        );
    });

    test.each([
        ['DRAFT', 'DRAFT_MODE'],
        ['MANUAL', 'MANUAL'],
        ['HUMAN_ACTIVE', 'HUMAN_ACTIVE'],
        ['opt-out', 'OPTED_OUT'],
        ['no consent', 'NO_CONSENT'],
        ['window', 'OUTSIDE_24H_TEMPLATES_DISABLED'],
    ])('holds a %s policy denial as a visible draft and never sends', async (_label, reason) => {
        const policyEngine = require('src/modules/policy/policy.engine');
        policyEngine.evaluateOutbound.mockResolvedValueOnce({ allow: false, reason, decisionId: `deny-${reason}` });
        AIChatbotController.processNewIntent.mockResolvedValue({
            response: 'candidate response',
            confidence: 0.9,
            source: 'llm',
            grounding: grounding.emptyEvidence(SHOP),
            attachments: [],
        });

        const result = await processMessageJob(job());

        expect(result).toEqual(expect.objectContaining({ sent: false, reason }));
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('does not send or report success when the final customer context lookup fails', async () => {
        mockCustomerFindOne.mockRejectedValueOnce(new Error('customer store unavailable'));

        await expect(processMessageJob(job())).rejects.toThrow('customer store unavailable');
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('does not send when the final customer context is unknown even if a dependency reports allow', async () => {
        mockCustomerFindOne.mockResolvedValueOnce(null);
        const policyEngine = require('src/modules/policy/policy.engine');
        policyEngine.evaluateOutbound.mockResolvedValueOnce({ allow: true, decisionId: 'unsafe-test-allow' });

        const result = await processMessageJob(job());

        expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'CUSTOMER_CONTEXT_UNAVAILABLE' }));
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('does not send when the final customer context is incomplete', async () => {
        mockCustomerFindOne.mockResolvedValueOnce({ id: 'cust-1' });
        const policyEngine = require('src/modules/policy/policy.engine');
        policyEngine.evaluateOutbound.mockResolvedValueOnce({ allow: true, decisionId: 'incomplete-context-allow' });

        const result = await processMessageJob(job());

        expect(result).toEqual(expect.objectContaining({ sent: false, reason: 'CUSTOMER_CONTEXT_UNAVAILABLE' }));
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('retries instead of using permissive empty shop settings when the settings dependency fails', async () => {
        mockGetShopAiSettings.mockRejectedValueOnce(new Error('shop settings unavailable'));

        await expect(processMessageJob(job())).rejects.toThrow('shop settings unavailable');
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('retries instead of using permissive empty channel settings when the settings dependency fails', async () => {
        metaChannelService.getSettings.mockRejectedValueOnce(new Error('channel settings unavailable'));

        await expect(processMessageJob(job())).rejects.toThrow('channel settings unavailable');
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('denies instead of using an empty channel settings object', async () => {
        metaChannelService.getSettings.mockResolvedValueOnce({});

        await expect(processMessageJob(job())).rejects.toMatchObject({
            code: 'CHANNEL_SETTINGS_UNAVAILABLE',
            retryable: true,
        });
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('denies instead of using an empty shop settings object', async () => {
        mockGetShopAiSettings.mockResolvedValueOnce({});

        await expect(processMessageJob(job())).rejects.toMatchObject({
            code: 'SHOP_SETTINGS_UNAVAILABLE',
            retryable: true,
        });
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('holds a policy result unless allow is exactly true', async () => {
        const policyEngine = require('src/modules/policy/policy.engine');
        policyEngine.evaluateOutbound.mockResolvedValueOnce({ allow: 'true', reason: 'malformed' });

        const result = await processMessageJob(job());

        expect(result.sent).toBe(false);
        expect(sendMessage).not.toHaveBeenCalled();
    });

    test('does not report a final send when the provider returns no result', async () => {
        AIChatbotController.processNewIntent.mockResolvedValueOnce({
            response: 'A grounded reply',
            confidence: 0.9,
            source: 'llm',
            grounding: grounding.emptyEvidence(SHOP),
            attachments: [],
        });
        sendMessage.mockResolvedValueOnce(undefined);

        await expect(processMessageJob(job())).rejects.toMatchObject({ code: 'PROVIDER_NO_SEND' });
        expect(sendMessage).toHaveBeenCalledTimes(1);
        expect(mockStoredAiMessageUpdate).not.toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ delivered: true }),
        }));
    });
});

describe('message-worker source safety boundary', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../message-worker.js'), 'utf8');

    test('has no synthetic post-mutation allow or direct provider send path', () => {
        const postMutationStart = source.indexOf('const sendPostMutationTemplate');
        const postMutationEnd = source.indexOf("if (groundingVerdict.decision", postMutationStart);
        const postMutationSource = source.slice(postMutationStart, postMutationEnd);

        expect(postMutationSource).not.toContain('allow: true');
        expect(postMutationSource).not.toContain('provider.sendMessage');
        expect(postMutationSource).toContain('notifyExecutedMutationWithoutOutbound');
    });
});

/**
 * W3 FIX 1 (agent A5, from agent A8's blind merchant pass 2026-11-24):
 * "I want to talk to a real human, not a bot" missed Guard 5b (the phrase
 * list had 'real person'/'talk to a human' but not the 'real human' class)
 * and the customer got a product-catalog apology draft with no takeover.
 * The real stage2-rules classify runs here — only the conversational tier
 * is stubbed — so this pins the worker routing itself: an A8 sentence must
 * reach human recovery with zero product boilerplate written to the turn.
 */
describe('W3 FIX 1 — explicit "real human" request routes to recovery, never to a product draft', () => {
    const A8_SENTENCE = 'I want to talk to a real human, not a bot';

    const misrouteShape = () => ({
        response: "Sorry — I couldn't find that product in our current catalog. Tell me what else you're looking for.",
        confidence: 1.0,
        source: 'grounding_not_found',
        grounding: grounding.resolveProductEvidence({
            shopId: SHOP, message: A8_SENTENCE, candidates: [],
        }),
        attachments: [],
    });

    test('A8 sentence hands off via requireHuman recovery with zero product boilerplate', async () => {
        AIChatbotController.processNewIntent.mockResolvedValue(misrouteShape());

        // An earlier describe in this file sets a PERSISTENT
        // handleOrderFlow({handled:true}) default (clearAllMocks does not
        // restore implementations). Guard 5b only runs when the order-flow
        // tier did not take the turn, so this suite's baseline must be
        // re-asserted here.
        handleOrderFlow.mockResolvedValue({ handled: false });

        const result = await processMessageJob(job({ message: A8_SENTENCE }));

        expect(result.reason).toBe('human_requested');
        expect(result.handoff).toBe(true);
        expect(escalateToHuman).toHaveBeenCalledWith(expect.objectContaining({ reason: 'human_requested' }));
        // The conversational product tier never runs for a human request.
        expect(AIChatbotController.processNewIntent).not.toHaveBeenCalled();
        // Nothing reaches the customer, and no product boilerplate is drafted.
        expect(sendMessage).not.toHaveBeenCalled();
        expect(mockStoreAIResponse).not.toHaveBeenCalled();
    });

    test.each([
        'real human please',
        'can I speak to an actual person?',
        'asol manus please',
        'manush er sathe kotha bolun',
    ])('handoff also covers: %s', async (message) => {
        handleOrderFlow.mockResolvedValue({ handled: false }); // see note above
        AIChatbotController.processNewIntent.mockResolvedValue(misrouteShape());

        const result = await processMessageJob(job({ message }));

        expect(result.reason).toBe('human_requested');
        expect(escalateToHuman).toHaveBeenCalledWith(expect.objectContaining({ reason: 'human_requested' }));
        expect(mockStoreAIResponse).not.toHaveBeenCalled();
    });
});
