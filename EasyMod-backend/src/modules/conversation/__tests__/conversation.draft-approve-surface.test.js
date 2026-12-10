'use strict';

/**
 * B3 (Product Engine Batch 2) — DRAFT approval must RE-HYDRATE the
 * gate-authorized surface the worker persisted on the draft row at hold time
 * (message-worker.js storeAiResponse: grounding_attachment_urls :3182,
 * product_card :3191, interaction_id :3170) instead of delivering a bare text
 * reply [audit 07 §B3][verify-A1 E1][A4 OT-22/L4].
 *
 * These are controller-boundary unit tests in the exact style of
 * conversation.draft-send.controller.test.js: the approve route runs against
 * mocked entities/service/provider, while the REAL isTenantOwnedMediaUrl
 * (env-driven origin check) and the REAL interactions serializer/markSent
 * (against a mocked entity model) are exercised, so the revalidation and
 * degradation matrix below are genuine.
 *
 * Pinned invariants:
 *  - re-validation, NOT re-authorization (no gate call, no new surfaces);
 *  - cards supersede raw images; failed media never sneaks back as raw;
 *  - foreign/expired/superseded interaction rows never carry stale chips;
 *  - approval of a TEXT draft NEVER executes the interaction (mutation
 *    boundary): only the GENERATED->SENT delivery bookkeeping the AUTO leg
 *    already performs;
 *  - a plain draft with none of this metadata sends byte-identically to the
 *    pre-B3 approve leg.
 */

// isTenantOwnedMediaUrl (real module) only trusts configured https origins.
process.env.PUBLIC_ASSET_URL = 'https://assets.easymod.test';
process.env.API_URL = 'https://api.easymod.test';
// Card-UX §3: the View-details origin-pinning and /store path check both use
// getOrigins().app; a stored link must address exactly this origin.
process.env.APP_URL = 'https://app.easymod.test';

const mockApproveAiDraft = jest.fn();
const mockMapMessage = jest.fn((message) => message);
const mockConversationFindOne = jest.fn();
const mockMessageFindOne = jest.fn();
const mockMessageUpdate = jest.fn();
const mockProviderSend = jest.fn();
const mockInteractionFindByPk = jest.fn();
const mockInteractionUpdate = jest.fn();

jest.mock('../conversation.service', () => ({
    approveAiDraft: mockApproveAiDraft,
    updateConversation: jest.fn(),
    dismissAiDraft: jest.fn(),
    markConversationRead: jest.fn(),
    mapMessage: mockMapMessage,
    settleInboxDeliveryOutbox: jest.fn(async () => {}),
}));
jest.mock('../escalation-auto-reply.service', () => ({ sendEscalationAutoReply: jest.fn() }));
jest.mock('../../entities', () => ({
    Conversation: { findOne: mockConversationFindOne, update: jest.fn() },
    Customer: {},
    Message: { findOne: mockMessageFindOne, update: mockMessageUpdate },
}));
jest.mock('../../channel-providers/meta-channel.service', () => ({
    findConnectedById: jest.fn(),
    findUniqueConnectedByShopAndPlatform: jest.fn(),
}));
jest.mock('../../channel-providers/provider.registry', () => ({
    getProvider: jest.fn(() => ({ sendMessage: mockProviderSend })),
}));
jest.mock('../../policy/policy.engine', () => ({
    evaluateOutbound: jest.fn(async () => ({ allow: true })),
}));
jest.mock('../../../utils/sse-manager', () => ({ emit: jest.fn() }));
jest.mock('../../../config/redis', () => ({
    cacheRedis: { setex: jest.fn(), del: jest.fn(async () => 1) },
}));
jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: {
        transaction: jest.fn(),
        define: jest.fn(() => ({
            findOne: jest.fn(), findAll: jest.fn(), create: jest.fn(), update: jest.fn(), findByPk: jest.fn(),
        })),
    },
}));
// The real interactions.service runs (renderQuickReplies serialization +
// markSent CAS are exactly what the approve leg reuses); only its MODEL is
// doubled so findByPk/update are observable.
jest.mock('../../interactions/interaction.entity', () => ({
    findByPk: (...args) => mockInteractionFindByPk(...args),
    update: (...args) => mockInteractionUpdate(...args),
}));

const metaChannelService = require('../../channel-providers/meta-channel.service');
const controller = require('../conversation.controller');
const interactionsService = require('../../interactions/interactions.service');

const SHOP = 'shop-1';
const CONVERSATION = 'conversation-1';
const INTERACTION_UUID = '11111111-2222-3333-4444-555555555555';
const TENANT_IMAGE = `https://assets.easymod.test/uploads/product-images/${SHOP}/panjabi.jpg`;
const FOREIGN_IMAGE = `https://cdn.evil.test/uploads/product-images/${SHOP}/panjabi.jpg`;

const conversation = {
    id: CONVERSATION,
    shop_id: SHOP,
    channel: 'facebook',
    meta_channel_id: 'channel-1',
    customer: { channel_user_id: 'psid-1' },
};
const channel = { id: 'channel-1', shop_id: SHOP, platform: 'facebook', status: 'CONNECTED' };

/** Draft row as conversation.service.approveAiDraft returns it (raw candidate). */
const draftWith = (metadata, content = 'Approved text') => ({
    id: 'draft-1',
    conversation_id: CONVERSATION,
    content,
    sender: 'ai',
    message_type: 'text',
    metadata: {
        delivery_state: 'SEND_PENDING',
        delivery_status: 'pending',
        delivered: false,
        delivery_source: 'DRAFT_APPROVAL',
        ...metadata,
    },
    delivery_state: 'SEND_PENDING',
    delivery_source: 'DRAFT_APPROVAL',
});

const liveCheckoutDecisionRow = (overrides = {}) => ({
    id: INTERACTION_UUID,
    shop_id: SHOP,
    conversation_id: CONVERSATION,
    kind: 'CHECKOUT_DECISION',
    status: 'GENERATED',
    language: 'en',
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    options: [
        { option_id: 'checkout.confirm', title: 'Confirm order' },
        { option_id: 'checkout.cancel', title: 'Cancel order' },
    ],
    ...overrides,
});

const response = () => ({
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
});

const approve = async (body = {}) => {
    const res = response();
    const next = jest.fn();
    await controller.approveAiDraft({
        params: { conversationId: CONVERSATION, messageId: 'draft-1' },
        body,
        user: { shopId: SHOP, userId: 'merchant-1' },
    }, res, next);
    if (next.mock.calls.length > 0) throw next.mock.calls[0][0];
    return res;
};

const sentNormalizedMessage = () => {
    expect(mockProviderSend).toHaveBeenCalledTimes(1);
    return mockProviderSend.mock.calls[0][0].normalizedMessage;
};

let resolveSpy;

beforeEach(() => {
    jest.clearAllMocks();
    resolveSpy = jest.spyOn(interactionsService, 'resolveInteraction').mockName('resolveInteraction');
    mockApproveAiDraft.mockResolvedValue({ message: draftWith({}), alreadySent: false });
    mockMessageFindOne.mockResolvedValue({
        id: 'draft-1',
        delivery_state: 'SENT',
        provider_message_id: 'mid-1',
        metadata: { delivery_state: 'SENT', provider_send_confirmed: true },
    });
    mockConversationFindOne.mockResolvedValue(conversation);
    metaChannelService.findConnectedById.mockResolvedValue(channel);
    mockProviderSend.mockResolvedValue({ providerMessageId: 'mid-1' });
});

afterEach(() => {
    resolveSpy.mockRestore();
});

describe('B3 — plain draft regression (byte-identical to the pre-B3 approve leg)', () => {
    it('a DRAFT row with none of the persisted surface keys sends exactly today\'s payload', async () => {
        await approve({ content: 'Approved text' });

        const normalized = sentNormalizedMessage();
        // Exact object equality pins the regression: no product_card key, no
        // quick_replies key, no attachments — the pre-B3 shape verbatim.
        expect(normalized).toEqual({
            text: 'Approved text',
            attachments: [],
            platform: 'facebook',
            direction: 'outbound',
            senderRole: 'agent',
        });
        expect(mockInteractionFindByPk).not.toHaveBeenCalled();
        expect(mockInteractionUpdate).not.toHaveBeenCalled();
    });

    it('empty grounding/card arrays and a null interaction_id change nothing', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                grounding_attachment_urls: [],
                product_card: null,
                interaction_id: null,
            }),
            alreadySent: false,
        });

        await approve();

        expect(sentNormalizedMessage()).toEqual({
            text: 'Approved text',
            attachments: [],
            platform: 'facebook',
            direction: 'outbound',
            senderRole: 'agent',
        });
    });
});

describe('B3 — gate-authorized image (no card) survives approval', () => {
    it('re-attaches the single tenant-owned https image as an attachment', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({ grounding_attachment_urls: [TENANT_IMAGE] }),
            alreadySent: false,
        });

        await approve();

        const normalized = sentNormalizedMessage();
        expect(normalized.text).toBe('Approved text');
        expect(normalized.attachments).toEqual([{
            type: 'image',
            url: TENANT_IMAGE,
            name: null,
            mime_type: null,
            size: null,
        }]);
        expect(normalized).not.toHaveProperty('product_card');
        expect(normalized).not.toHaveProperty('quick_replies');
    });

    it('accepts stringified metadata JSON (storage-column shape)', async () => {
        const message = draftWith({ grounding_attachment_urls: [TENANT_IMAGE] });
        message.metadata = JSON.stringify(message.metadata);
        mockApproveAiDraft.mockResolvedValue({ message, alreadySent: false });

        await approve();

        expect(sentNormalizedMessage().attachments).toEqual([
            expect.objectContaining({ type: 'image', url: TENANT_IMAGE }),
        ]);
    });

    it('drops a foreign-origin grounding image and sends plain text', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                grounding_attachment_urls: [
                    'http://assets.easymod.test/uploads/product-images/shop-1/insecure.jpg',
                    FOREIGN_IMAGE,
                    'https://assets.easymod.test/uploads/product-images/other-shop/x.jpg',
                ],
            }),
            alreadySent: false,
        });

        await approve();

        const normalized = sentNormalizedMessage();
        expect(normalized.attachments).toEqual([]);
        expect(normalized.text).toBe('Approved text');
    });
});

describe('B3 — gate-authorized card survives approval (cards supersede raw images)', () => {
    const authorizedCard = {
        product_id: 'product-1',
        title: 'Premium Panjabi',
        subtitle: '৳1200 · In stock (4)',
        image_url: TENANT_IMAGE,
    };

    it('ships the card on the existing carrier with the approved text beside it', async () => {
        mockApproveAiDraft.mockResolvedValue({
            // Card + grounding url stored together (the hold-time shape): the
            // raw image must NEVER duplicate the card body (Batch 1a doctrine).
            message: draftWith({ product_card: authorizedCard, grounding_attachment_urls: [TENANT_IMAGE] }),
            alreadySent: false,
        });

        await approve();

        const normalized = sentNormalizedMessage();
        expect(normalized.product_card).toEqual(authorizedCard);
        expect(normalized.attachments).toEqual([]);
        // Unlike the merchant sendProductCard path (which blanks its content
        // summary), the approved reply keeps its text — AUTO-parity.
        expect(normalized.text).toBe('Approved text');
    });

    it('keeps only the P0-allowlisted card fields and slices to Meta-safe bounds', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                product_card: {
                    ...authorizedCard,
                    private_note: 'merchant margin',
                    customer_phone: '01700000000',
                },
            }),
            alreadySent: false,
        });

        await approve();

        expect(sentNormalizedMessage().product_card).toEqual({
            title: authorizedCard.title,
            image_url: TENANT_IMAGE,
            subtitle: authorizedCard.subtitle,
            product_id: 'product-1',
        });
    });

    it('a card whose image no longer verifies degrades to plain text — never a half-authorized card, never raw-media sneak-back', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                product_card: { ...authorizedCard, image_url: FOREIGN_IMAGE },
                grounding_attachment_urls: [TENANT_IMAGE],
            }),
            alreadySent: false,
        });

        await approve();

        const normalized = sentNormalizedMessage();
        expect(normalized).not.toHaveProperty('product_card');
        // A stored card that FAILED revalidation does not fall back to the raw
        // grounding image — same bytes, and the gate's rejection doctrine
        // forbids sneaking media back after a rejection.
        expect(normalized.attachments).toEqual([]);
        expect(normalized.text).toBe('Approved text');
    });

    it('a Batch 1b carousel array keeps its valid elements (ordered, capped at 3) and drops failed ones', async () => {
        const badCard = { product_id: 'p2', title: 'Stale', image_url: FOREIGN_IMAGE };
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                product_card: [
                    { product_id: 'p1', title: 'One', image_url: TENANT_IMAGE },
                    badCard,
                    { product_id: 'p3', title: 'Three', image_url: `https://assets.easymod.test/uploads/product-images/${SHOP}/three.jpg` },
                    { product_id: 'p4', title: 'Four', image_url: `https://assets.easymod.test/uploads/product-images/${SHOP}/four.jpg` },
                ],
            }),
            alreadySent: false,
        });

        await approve();

        const normalized = sentNormalizedMessage();
        // Elements are dropped or kept whole — never image-stripped — and the
        // original presentation order survives (the app never re-ranks).
        expect(normalized.product_card.map((c) => c.title)).toEqual(['One', 'Three']);
        expect(normalized.attachments).toEqual([]);
    });
});

// Card UX refinement (founder mission 2026-12-09 §3/§4/§6). The approve leg must
// carry the SAME View-details link the AUTO leg shipped — but only under the
// presentation bar's own structural authority — and must never strand a customer
// with a condensed pointer when the card fails to rehydrate.
describe('Card UX refinement — approve-leg detail_url + fallback restore', () => {
    const APP_LINK = 'https://app.easymod.test/store/easystyle?p=product-1';
    const card = (over = {}) => ({
        product_id: 'product-1',
        title: 'Classic Blue Denim Jeans',
        subtitle: '৳1,290 · In stock',
        image_url: TENANT_IMAGE,
        ...over,
    });

    it('carries a verified, origin-pinned, product-matched detail_url to the provider', async () => {
        mockApproveAiDraft.mockResolvedValue({ message: draftWith({ product_card: card({ detail_url: APP_LINK }) }), alreadySent: false });
        await approve();
        expect(sentNormalizedMessage().product_card.detail_url).toBe(APP_LINK);
    });

    // Mission §6: the language-aware detail label rides approval only when the
    // link itself survived revalidation — and never exceeds Meta's 20-char cap.
    it('carries a valid detail_label with the verified link', async () => {
        mockApproveAiDraft.mockResolvedValue({ message: draftWith({ product_card: card({ detail_url: APP_LINK, detail_label: 'বিস্তারিত দেখুন' }) }), alreadySent: false });
        await approve();
        expect(sentNormalizedMessage().product_card.detail_label).toBe('বিস্তারিত দেখুন');
    });

    it('drops an oversize detail_label but keeps the verified link', async () => {
        mockApproveAiDraft.mockResolvedValue({ message: draftWith({ product_card: card({ detail_url: APP_LINK, detail_label: 'X'.repeat(21) }) }), alreadySent: false });
        await approve();
        const normalized = sentNormalizedMessage();
        expect(normalized.product_card.detail_url).toBe(APP_LINK);
        expect(normalized.product_card.detail_label).toBeUndefined();
    });

    it('drops a foreign-origin detail_url but still ships the card', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({ product_card: card({ detail_url: 'https://evil.test/store/easystyle?p=product-1' }) }),
            alreadySent: false,
        });
        await approve();
        const normalized = sentNormalizedMessage();
        expect(normalized.product_card.title).toBe('Classic Blue Denim Jeans');
        expect(normalized.product_card.detail_url).toBeUndefined();
    });

    it('drops a detail_url whose product param does not match the card', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({ product_card: card({ detail_url: 'https://app.easymod.test/store/easystyle?p=OTHER' }) }),
            alreadySent: false,
        });
        await approve();
        expect(sentNormalizedMessage().product_card.detail_url).toBeUndefined();
    });

    it('restores the full echo when the stored card fails revalidation and the draft was NOT edited', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                product_card: card({ image_url: FOREIGN_IMAGE, detail_url: APP_LINK }),
                presentation_text_fallback: 'Classic Blue Denim Jeans — ৳1,290\nSize: 28, 30, 32',
            }, 'তথ্যগুলো কার্ডে দেখে নিন।'),
            alreadySent: false,
        });
        await approve();
        const normalized = sentNormalizedMessage();
        expect(normalized).not.toHaveProperty('product_card');
        // The condensed pointer alone would strand the customer; the grounded
        // full echo (DB facts, not model text) is delivered instead.
        expect(normalized.text).toBe('Classic Blue Denim Jeans — ৳1,290\nSize: 28, 30, 32');
    });

    it('restores the full echo on PARTIAL card loss, keeping the surviving card', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                product_card: [
                    { product_id: 'p1', title: 'One', image_url: TENANT_IMAGE },
                    { product_id: 'p2', title: 'Two', image_url: FOREIGN_IMAGE },
                ],
                presentation_text_fallback: 'One — ৳1,200\nTwo — ৳1,300\nWhich one do you mean?',
            }, 'Which one do you mean?'),
            alreadySent: false,
        });
        await approve();
        const normalized = sentNormalizedMessage();
        expect(normalized.product_card.map((c) => c.title)).toEqual(['One']);
        // The condense was keyed on the hold-time PAIR; one element failed, so
        // the dropped product's facts must come back with the full echo.
        expect(normalized.text).toBe('One — ৳1,200\nTwo — ৳1,300\nWhich one do you mean?');
    });

    it('an intact approve-time card set keeps the condensed pointer untouched', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                product_card: [
                    { product_id: 'p1', title: 'One', image_url: TENANT_IMAGE },
                    { product_id: 'p3', title: 'Three', image_url: `https://assets.easymod.test/uploads/product-images/${SHOP}/three.jpg` },
                ],
                presentation_text_fallback: 'Full echo that should NOT ship',
            }, 'Which one do you mean?'),
            alreadySent: false,
        });
        await approve();
        const normalized = sentNormalizedMessage();
        expect(normalized.product_card).toHaveLength(2);
        expect(normalized.text).toBe('Which one do you mean?');
    });

    it('never overrides a merchant-edited approval with the fallback echo', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                product_card: card({ image_url: FOREIGN_IMAGE }),
                presentation_text_fallback: 'Full auto echo',
                draft_content_edited: true,
            }, 'Merchant rewrote this themselves'),
            alreadySent: false,
        });
        await approve();
        expect(sentNormalizedMessage().text).toBe('Merchant rewrote this themselves');
    });
});

describe('B3 — quick replies ride the approved send via the existing serializer', () => {
    it('renders quick_replies from the live owned row (opaque p1 payloads) and only performs GENERATED->SENT after the ack', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({ interaction_id: INTERACTION_UUID }),
            alreadySent: false,
        });
        mockInteractionFindByPk.mockResolvedValue(liveCheckoutDecisionRow());

        await approve();

        const normalized = sentNormalizedMessage();
        expect(normalized.quick_replies).toEqual([
            { title: 'Confirm order', content_type: 'text', payload: `p1:${INTERACTION_UUID}:checkout.confirm` },
            { title: 'Cancel order', content_type: 'text', payload: `p1:${INTERACTION_UUID}:checkout.cancel` },
        ]);
        expect(normalized.text).toBe('Approved text');

        // Delivery bookkeeping only — identical to the worker's AUTO leg:
        // a conditional GENERATED->SENT, nothing else.
        expect(mockInteractionUpdate).toHaveBeenCalledTimes(1);
        const [patch, query] = mockInteractionUpdate.mock.calls[0];
        expect(patch).toEqual(expect.objectContaining({ status: 'SENT' }));
        expect(query.where).toEqual({ id: INTERACTION_UUID, status: 'GENERATED' });
        expect(JSON.stringify(mockInteractionUpdate.mock.calls)).not.toMatch(/EXECUTING|CONSUMED/);
    });

    it('caps the rendered chips at Meta\'s 13 limit and keeps titles/payloads within contract bounds', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({ interaction_id: INTERACTION_UUID }),
            alreadySent: false,
        });
        mockInteractionFindByPk.mockResolvedValue(liveCheckoutDecisionRow({
            options: Array.from({ length: 20 }, (_, i) => ({
                option_id: `select:${i + 1}`,
                title: `Option ${i + 1}`,
            })),
        }));

        await approve();

        const { quick_replies: chips } = sentNormalizedMessage();
        expect(chips).toHaveLength(13);
        chips.forEach((chip, i) => {
            expect(chip.title.length).toBeLessThanOrEqual(20);
            expect(chip.content_type).toBe('text');
            expect(chip.payload).toBe(`p1:${INTERACTION_UUID}:select:${i + 1}`);
            expect(chip.payload.length).toBeLessThanOrEqual(1000);
        });
    });

    it('an expired row sends plain text — no stale chips, no SENT bookkeeping', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({ interaction_id: INTERACTION_UUID }),
            alreadySent: false,
        });
        mockInteractionFindByPk.mockResolvedValue(liveCheckoutDecisionRow({
            expires_at: new Date(Date.now() - 1000).toISOString(),
        }));

        await approve();

        const normalized = sentNormalizedMessage();
        expect(normalized).not.toHaveProperty('quick_replies');
        expect(normalized.text).toBe('Approved text');
        expect(mockInteractionUpdate).not.toHaveBeenCalled();
    });

    it('a superseded row sends plain text', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({ interaction_id: INTERACTION_UUID }),
            alreadySent: false,
        });
        mockInteractionFindByPk.mockResolvedValue(liveCheckoutDecisionRow({ status: 'SUPERSEDED' }));

        await approve();

        expect(sentNormalizedMessage()).not.toHaveProperty('quick_replies');
        expect(mockInteractionUpdate).not.toHaveBeenCalled();
    });

    it.each([
        ['another conversation', () => liveCheckoutDecisionRow({ conversation_id: 'other-conversation' })],
        ['another shop', () => liveCheckoutDecisionRow({ shop_id: 'other-shop' })],
        ['a vanished row', () => null],
    ])('never renders chips for a row owned by %s (ownership precedes serialization)', async (_label, rowFor) => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({ interaction_id: INTERACTION_UUID }),
            alreadySent: false,
        });
        mockInteractionFindByPk.mockResolvedValue(rowFor());
        const renderSpy = jest.spyOn(interactionsService, 'renderQuickReplies');

        try {
            await approve();
        } finally {
            renderSpy.mockRestore();
        }

        expect(renderSpy).not.toHaveBeenCalled();
        expect(mockProviderSend).toHaveBeenCalledTimes(1);
        expect(mockProviderSend.mock.calls[0][0].normalizedMessage).not.toHaveProperty('quick_replies');
        expect(mockInteractionUpdate).not.toHaveBeenCalled();
    });

    it('never marks the proposal SENT when the provider send did not succeed', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({ interaction_id: INTERACTION_UUID }),
            alreadySent: false,
        });
        mockInteractionFindByPk.mockResolvedValue(liveCheckoutDecisionRow());
        mockProviderSend.mockRejectedValue(new Error('(#190) Temporary hold on messaging'));

        await expect(approve()).rejects.toMatchObject({ code: 'DRAFT_DELIVERY_NOT_CONFIRMED' });

        expect(mockInteractionUpdate).not.toHaveBeenCalled();
    });
});

describe('B3 — merchant-edited approval still rides the evidence', () => {
    it('edited content keeps card + quick replies (product facts come from the DB row, not the model text)', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                product_card: { product_id: 'p1', title: 'Premium Panjabi', image_url: TENANT_IMAGE },
                interaction_id: INTERACTION_UUID,
            }, 'Edited merchant answer'),
            alreadySent: false,
        });
        mockInteractionFindByPk.mockResolvedValue(liveCheckoutDecisionRow());

        await approve({ content: 'Edited merchant answer' });

        const normalized = sentNormalizedMessage();
        expect(normalized.text).toBe('Edited merchant answer');
        expect(normalized.product_card).toEqual(expect.objectContaining({ title: 'Premium Panjabi' }));
        expect(normalized.quick_replies).toHaveLength(2);
        expect(normalized.attachments).toEqual([]);
        // Deliberate choice (documented in the helper): the card is EVIDENCE for
        // the reply and the proposal is this turn's binding — both survive an
        // edit of the wording. The text itself is human-approved either way.
        expect(resolveSpy).not.toHaveBeenCalled();
    });
});

describe('B3 — AI-mutation boundary stays closed on the approve leg', () => {
    it('approving a text draft attached to a CHECKOUT_DECISION interaction never executes it', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                interaction_id: INTERACTION_UUID,
                product_card: { product_id: 'p1', title: 'Premium Panjabi', image_url: TENANT_IMAGE },
            }),
            alreadySent: false,
        });
        mockInteractionFindByPk.mockResolvedValue(liveCheckoutDecisionRow());

        await approve();

        // No execution authority is touched: resolveInteraction (the ONLY
        // executor, and the one path that reaches the Action Gate, order
        // sessions and the step machine) is never called by approval, and no
        // status beyond the delivery bookkeeping GENERATED->SENT is written.
        expect(resolveSpy).not.toHaveBeenCalled();
        expect(mockInteractionUpdate).toHaveBeenCalledTimes(1);
        expect(mockInteractionUpdate.mock.calls[0][0]).toEqual(expect.objectContaining({ status: 'SENT' }));
        // The reply was sent exactly once as a human-approved outbound message.
        expect(mockProviderSend).toHaveBeenCalledTimes(1);
    });

    it('a replay of an already-sent approval sends nothing again, with or without persisted surface', async () => {
        mockApproveAiDraft.mockResolvedValue({
            message: draftWith({
                product_card: { product_id: 'p1', title: 'Premium Panjabi', image_url: TENANT_IMAGE },
                interaction_id: INTERACTION_UUID,
            }),
            alreadySent: true,
        });

        await approve();

        expect(mockProviderSend).not.toHaveBeenCalled();
        expect(mockInteractionFindByPk).not.toHaveBeenCalled();
        expect(mockInteractionUpdate).not.toHaveBeenCalled();
    });
});
