'use strict';

/**
 * C3 (Product Engine Batch 3, amendment §6E / directives §8) — delivery
 * recovery parity PROOF at the reconciler seam.
 *
 * The InboxDeliveryReconciler re-sends DRAFT_APPROVAL rows that never crossed
 * the provider boundary (inbox-delivery-reconciler.job.js:262-272). Before the
 * §6E fix that call passed ONLY {failureState, failureSuggestionVisibility},
 * while deliverViaMetaIfApplicable attaches product_card / quick_replies /
 * gate-authorized raw media ONLY from caller options
 * (conversation.controller.js:784-787, :866-871) and buildOutboundAttachments
 * (:336-366) never sees the worker-persisted keys (message-worker.js:3342
 * interaction_id, :3354 grounding_attachment_urls, :3363 product_card). So a
 * reconciled resend silently delivered LESS than the merchant approved and
 * less than the Batch 2 approve leg sends after rehydrateApprovedDraftSurface
 * (:1288-1299).
 *
 * Unlike a mock-boundary test, this file runs the REAL controller module and
 * the REAL rehydrateApprovedDraftSurface / renderQuickReplies / markSent
 * against doubled entities + doubled Meta provider (same style as
 * src/modules/conversation/__tests__/conversation.draft-approve-surface.test.js).
 * The asserted artifact is the exact normalizedMessage handed to the provider,
 * so the dropped-surface case is proven on the real send path, not a stub.
 *
 * Pinned protections (must NOT regress while parity is added):
 *  - post-attempt states are NEVER blind-resent (job :209-218);
 *  - a resend that never reaches the provider never flips the interaction to
 *    SENT (taps stay rejected by resolveInteraction GENERATED check,
 *    interactions.service.js:346);
 *  - foreign/expired surface degrades to plain approved text (re-validation,
 *    never re-authorization);
 *  - no order path is touched: resolveInteraction is spied and must stay
 *    uncalled.
 */

process.env.PUBLIC_ASSET_URL = 'https://assets.easymod.test';
process.env.API_URL = 'https://api.easymod.test';

const mockOutboxFindAll = jest.fn();
const mockOutboxUpdate = jest.fn();
const mockMessageFindOne = jest.fn();
const mockMessageUpdate = jest.fn();
const mockConversationFindOne = jest.fn();
const mockConversationUpdate = jest.fn(async () => [1]);
const mockProviderSend = jest.fn();
const mockInteractionFindByPk = jest.fn();
const mockInteractionUpdate = jest.fn();
const mockRecordAcceptedAiReply = jest.fn();

jest.mock('../../modules/entities', () => ({
    Message: { findOne: mockMessageFindOne, update: mockMessageUpdate },
    InboxDeliveryOutbox: { findAll: mockOutboxFindAll, update: mockOutboxUpdate },
    Conversation: { findOne: mockConversationFindOne, update: mockConversationUpdate },
    Customer: {},
    Product: {},
    AuditLog: { create: jest.fn(async () => ({})) },
}));
jest.mock('../../modules/conversation/conversation.service', () => ({
    mapMessage: (message) => message,
    settleInboxDeliveryOutbox: jest.fn(async () => {}),
}));
jest.mock('../../modules/channel-providers/meta-channel.service', () => ({
    findConnectedById: jest.fn(),
    findUniqueConnectedByShopAndPlatform: jest.fn(),
}));
jest.mock('../../modules/channel-providers/provider.registry', () => ({
    getProvider: jest.fn(() => ({ sendMessage: mockProviderSend })),
}));
jest.mock('../../modules/policy/policy.engine', () => ({
    evaluateOutbound: jest.fn(async () => ({ allow: true })),
}));
jest.mock('../../utils/sse-manager', () => ({ emit: jest.fn() }));
jest.mock('../../config/redis', () => ({
    cacheRedis: { setex: jest.fn(), del: jest.fn(async () => 1) },
}));
jest.mock('../../utils/database/database-setup', () => ({
    sequelize: {
        transaction: jest.fn(),
        define: jest.fn(() => ({
            findOne: jest.fn(), findAll: jest.fn(), create: jest.fn(),
            update: jest.fn(), findByPk: jest.fn(),
        })),
    },
}));
// Real interactions.service; only its MODEL is doubled so render + markSent
// CAS behavior is genuinely exercised and observable.
jest.mock('../../modules/interactions/interaction.entity', () => ({
    findByPk: (...args) => mockInteractionFindByPk(...args),
    update: (...args) => mockInteractionUpdate(...args),
}));
jest.mock('../../modules/subscription/ai-reply-shadow-ledger.service', () => ({
    recordAcceptedAiReply: mockRecordAcceptedAiReply,
}));
jest.mock('../../utils/ops-alert', () => ({ opsAlert: jest.fn(async () => undefined) }));

const InboxDeliveryReconcilerJob = require('../inbox-delivery-reconciler.job');
const metaChannelService = require('../../modules/channel-providers/meta-channel.service');
const interactionsService = require('../../modules/interactions/interactions.service');

const SHOP = 'shop-1';
const CONVERSATION = 'conversation-1';
const INTERACTION_UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const TENANT_IMAGE = `https://assets.easymod.test/uploads/product-images/${SHOP}/panjabi.jpg`;
const FOREIGN_IMAGE = `https://cdn.evil.test/uploads/product-images/${SHOP}/panjabi.jpg`;

const dueRow = {
    id: 'outbox-1',
    shop_id: SHOP,
    conversation_id: CONVERSATION,
    message_id: 'draft-1',
    delivery_source: 'DRAFT_APPROVAL',
    status: 'PENDING',
    processing_token: null,
    attempt_count: 0,
    next_attempt_at: new Date('2026-12-01T09:00:00Z'),
    provider_message_id: null,
};

/** Draft row exactly as storeAiResponse + approveAiDraft persist it: the
 *  worker surface keys ride through approval untouched
 *  (conversation.service.js:1283-1294 spreads candidate.metadata). */
const surfaceDraft = (overrides = {}, metadataOverrides = {}) => ({
    id: 'draft-1',
    conversation_id: CONVERSATION,
    sender: 'ai',
    content: 'Approved reply text',
    message_type: 'text',
    delivery_state: 'SEND_PENDING',
    delivery_source: 'DRAFT_APPROVAL',
    provider_message_id: null,
    metadata: {
        delivered: false,
        delivery_status: 'pending',
        delivery_state: 'SEND_PENDING',
        delivery_source: 'DRAFT_APPROVAL',
        suggestion_visibility: 'HIDDEN_AUTO_PROCESSING',
        provider_send_attempted: false,
        product_card: {
            product_id: 'prod-1',
            title: 'Premium Panjabi',
            subtitle: '39.99৳',
            image_url: TENANT_IMAGE,
        },
        grounding_attachment_urls: [TENANT_IMAGE],
        interaction_id: INTERACTION_UUID,
        ...metadataOverrides,
    },
    ...overrides,
});

const liveInteractionRow = (overrides = {}) => ({
    id: INTERACTION_UUID,
    shop_id: SHOP,
    conversation_id: CONVERSATION,
    kind: 'PRODUCT_SELECTION',
    status: 'GENERATED',
    language: 'en',
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    options: [
        { option_id: 'select:1', title: 'Yes, order it' },
        { option_id: 'select:2', title: 'Show alternatives' },
    ],
    ...overrides,
});

let resolveSpy;

beforeEach(() => {
    jest.clearAllMocks();
    resolveSpy = jest.spyOn(interactionsService, 'resolveInteraction').mockName('resolveInteraction');
    mockOutboxFindAll.mockResolvedValue([{ ...dueRow }]);
    mockOutboxUpdate.mockResolvedValue([1]);
    mockMessageUpdate.mockResolvedValue([1]);
    mockMessageFindOne.mockResolvedValue(surfaceDraft());
    mockConversationFindOne.mockResolvedValue({
        id: CONVERSATION,
        shop_id: SHOP,
        channel: 'facebook',
        meta_channel_id: 'channel-1',
        hitl: false,
        status: 'open',
        customer: { channel_user_id: 'psid-1' },
    });
    metaChannelService.findConnectedById.mockResolvedValue({
        id: 'channel-1', shop_id: SHOP, platform: 'facebook', status: 'CONNECTED',
    });
    mockProviderSend.mockResolvedValue({ providerMessageId: 'mid-reconcile-1' });
    mockInteractionFindByPk.mockResolvedValue(liveInteractionRow());
    mockInteractionUpdate.mockResolvedValue([1]);
    mockRecordAcceptedAiReply.mockResolvedValue({ recorded: false, reason: 'flag_off' });
});

afterEach(() => {
    resolveSpy.mockRestore();
});

const sentNormalizedMessage = () => {
    expect(mockProviderSend).toHaveBeenCalledTimes(1);
    return mockProviderSend.mock.calls[0][0].normalizedMessage;
};

describe('C3 §6E — reconciler resend carries the gate-authorized surface', () => {
    it('re-sends product_card + quick replies and books GENERATED->SENT on confirmed delivery', async () => {
        const result = await new InboxDeliveryReconcilerJob().execute();

        const normalized = sentNormalizedMessage();
        // The rehydrated surface must reach the provider, mirroring the
        // Batch 2 approve leg: card rides ALONGSIDE the approved text.
        expect(normalized.text).toBe('Approved reply text');
        expect(normalized.product_card).toEqual({
            product_id: 'prod-1',
            title: 'Premium Panjabi',
            subtitle: '39.99৳',
            image_url: TENANT_IMAGE,
        });
        expect(normalized.quick_replies).toEqual([
            { title: 'Yes, order it', content_type: 'text', payload: `p1:${INTERACTION_UUID}:select:1` },
            { title: 'Show alternatives', content_type: 'text', payload: `p1:${INTERACTION_UUID}:select:2` },
        ]);
        // Card supersedes the raw grounding image (Batch 1a doctrine): the
        // image must NOT sneak out beside its own card.
        expect(normalized.attachments).toEqual([]);

        // Delivery ack makes the re-attached proposal tappable — the same
        // GENERATED->SENT bookkeeping the approve leg performs.
        expect(mockInteractionUpdate).toHaveBeenCalledWith(
            expect.objectContaining({ status: 'SENT' }),
            expect.objectContaining({ where: { id: INTERACTION_UUID, status: 'GENERATED' } }),
        );
        expect(result.completed).toBe(1);
        // Zero order paths.
        expect(resolveSpy).not.toHaveBeenCalled();
    });

    it('never blind-resends after an attempted provider call', async () => {
        mockMessageFindOne.mockResolvedValue(surfaceDraft({}, {
            provider_send_attempted: true,
        }));

        const result = await new InboxDeliveryReconcilerJob().execute();

        expect(mockProviderSend).not.toHaveBeenCalled();
        expect(mockInteractionUpdate).not.toHaveBeenCalled();
        expect(mockOutboxUpdate).toHaveBeenLastCalledWith(
            expect.objectContaining({
                status: 'NEEDS_RECONCILIATION',
                last_error_code: 'PROVIDER_OUTCOME_UNKNOWN',
            }),
            expect.anything(),
        );
        expect(result.reconciliations).toBe(1);
    });

    it('drops non-tenant card media to plain approved text (re-validation, never re-authorization)', async () => {
        mockMessageFindOne.mockResolvedValue(surfaceDraft({}, {
            product_card: {
                product_id: 'prod-9',
                title: 'Stolen card',
                image_url: FOREIGN_IMAGE,
            },
            grounding_attachment_urls: [],
            interaction_id: null,
        }));

        const result = await new InboxDeliveryReconcilerJob().execute();

        const normalized = sentNormalizedMessage();
        expect(normalized.text).toBe('Approved reply text');
        expect(normalized).not.toHaveProperty('product_card');
        expect(normalized).not.toHaveProperty('quick_replies');
        expect(normalized.attachments).toEqual([]);
        expect(mockInteractionUpdate).not.toHaveBeenCalled();
        expect(result.completed).toBe(1);
    });

    it('expired interaction rows never carry stale chips but keep the valid card', async () => {
        mockInteractionFindByPk.mockResolvedValue(liveInteractionRow({
            expires_at: new Date(Date.now() - 1000).toISOString(),
        }));

        await new InboxDeliveryReconcilerJob().execute();

        const normalized = sentNormalizedMessage();
        expect(normalized.product_card).toBeDefined();
        expect(normalized).not.toHaveProperty('quick_replies');
        // Expired row forfeited the surface: never book it as delivered.
        expect(mockInteractionUpdate).not.toHaveBeenCalled();
    });

    it('a resend that never reaches the provider leaves the interaction GENERATED (no SENT bookkeeping)', async () => {
        metaChannelService.findConnectedById.mockResolvedValue(null);

        const result = await new InboxDeliveryReconcilerJob().execute();

        expect(mockProviderSend).not.toHaveBeenCalled();
        expect(mockInteractionUpdate).not.toHaveBeenCalled();
        expect(mockOutboxUpdate).toHaveBeenLastCalledWith(
            expect.objectContaining({
                status: 'PENDING',
                last_error_code: 'DRAFT_DELIVERY_NOT_CONFIRMED',
                attempt_count: 1,
            }),
            expect.anything(),
        );
        expect(result.retried).toBe(1);
    });
});
