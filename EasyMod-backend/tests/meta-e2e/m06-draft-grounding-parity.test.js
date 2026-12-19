'use strict';

/**
 * M06 T01–T08 / T10 / T11 — draft-grounding parity journey matrix.
 *
 * Real webhook → BullMQ → worker → router → grounding → presentation chain
 * on the disposable meta-e2e Postgres/Redis. ONLY the Graph axios transport
 * and the LLM wire responses are stubbed (tests/meta-e2e/transport.js).
 * Regenerate/approve/dismiss go through the REAL HTTP routes with real
 * merchant auth (harness.merchantPost / asMerchant).
 *
 * T09 (forced interleavings on two real PG connections) lives in
 * src/modules/conversation/__tests__/m06-regeneration-races.integration.test.js.
 *
 * Every case records a redacted per-turn trace (ids, decision, references,
 * send counts) and asserts on persisted state, not on console output.
 */

const harness = require('./harness');
const transport = require('./transport');
const fixtures = require('./fixtures');
const { IDS, CUSTOMER_PSID, product } = fixtures;
const Product = require('../../src/modules/product/product.entity');
const ProductVariant = require('../../src/modules/product/product-variant.entity');
const { Message, Conversation } = require('../../src/modules/conversation/conversation.entity');
const Customer = require('../../src/modules/customer/customer.entity');
const { FaqResponse } = require('../../src/modules/entities');
const InboxDeliveryOutbox = require('../../src/modules/conversation/inbox-delivery-outbox.entity');
const OrderSession = require('../../src/modules/order/order-session.entity');
const {
    MESSAGE_DELIVERY_STATES,
    normalizeDeliveryState,
    isReviewableSuggestion,
} = require('../../src/modules/conversation/message-lifecycle');

jest.setTimeout(120000);

// ── M06 synthetic catalog (additive to the base seed; unique m06 ids) ────────
const M06_IDS = Object.freeze({
    denim: 'aaaaaaaa-0000-4000-8000-000000000d01',
    decoyJacket: 'aaaaaaaa-0000-4000-8000-000000000d02',
    plainTee: 'aaaaaaaa-0000-4000-8000-000000000d03',
    preorderHoodie: 'aaaaaaaa-0000-4000-8000-000000000d04',
    disabledCombo: 'aaaaaaaa-0000-4000-8000-000000000d05',
    shopBDenim: 'bbbbbbbb-0000-4000-8000-000000000d01',
    vBlue32: 'aaaaaaaa-0000-4000-8000-000000000b32',
    vBlack34: 'aaaaaaaa-0000-4000-8000-000000000b34',
    vBlack32Disabled: 'aaaaaaaa-0000-4000-8000-000000000b35',
});

const seedM06Catalog = async () => {
    await Product.bulkCreate([
        product({
            id: M06_IDS.denim,
            name: 'Classic Blue Denim Jeans',
            category: 'jeans',
            price: 1290,
            quantity: 8,
            ai_category: 'jeans',
            ai_color_primary: 'blue',
            ai_material: 'Denim',
        }),
        product({
            id: M06_IDS.decoyJacket,
            name: 'Classic Blue Denim Jacket',
            category: 'jacket',
            price: 2400,
            quantity: 4,
            ai_category: 'jacket',
            ai_color_primary: 'blue',
            ai_material: 'Denim',
        }),
        product({
            id: M06_IDS.plainTee,
            name: 'EM M06 Plain Tee',
            category: 'tee',
            price: 450,
            quantity: 7,
            ai_category: 'tee',
            ai_color_primary: 'white',
            ai_material: 'Cotton',
        }),
        product({
            id: M06_IDS.preorderHoodie,
            name: 'EM M06 Preorder Hoodie',
            category: 'hoodie',
            price: 950,
            quantity: 0,
            allow_backorder: true,
            ai_category: 'hoodie',
            ai_color_primary: 'grey',
            ai_material: 'Fleece',
        }),
        product({
            id: M06_IDS.disabledCombo,
            name: 'EM M06 Combo Kurti',
            category: 'kurti',
            price: 1100,
            quantity: 5,
            ai_category: 'kurti',
            ai_color_primary: 'blue',
            ai_material: 'Cotton',
        }),
        // Same wording, conflicting price — cross-scope isolation probe.
        product({
            id: M06_IDS.shopBDenim,
            shop_id: IDS.shopB,
            name: 'Classic Blue Denim Jeans',
            category: 'jeans',
            price: 9999,
            quantity: 2,
            ai_category: 'jeans',
            ai_color_primary: 'blue',
            ai_material: 'Denim',
        }),
    ]);
    await ProductVariant.bulkCreate([
        {
            id: M06_IDS.vBlue32, product_id: M06_IDS.denim,
            option_name: 'Color / Size', option_value: 'Blue / 32',
            price: 1290, quantity: 5, is_active: true,
        },
        {
            id: M06_IDS.vBlack34, product_id: M06_IDS.denim,
            option_name: 'Color / Size', option_value: 'Black / 34',
            price: 1390, quantity: 3, is_active: true,
        },
        {
            id: M06_IDS.vBlack32Disabled, product_id: M06_IDS.disabledCombo,
            option_name: 'Color / Size', option_value: 'Black / 32',
            price: 1100, quantity: 4, is_active: false,
        },
    ]);
    // Bangla delivery-policy FAQ (the base seed ships an EN-only row; the
    // keyword tier scores query tokens against category/template text, so a
    // Bangla question needs a Bangla row to be answerable from shop policy).
    await FaqResponse.create({
        shop_id: IDS.shopA,
        category: 'ডেলিভারি চার্জ',
        question: 'ঢাকার বাইরে ডেলিভারি চার্জ কত?',
        template_bn: 'ঢাকার ভিতরে ডেলিভারি চার্জ 60 টাকা এবং ঢাকার বাইরে ডেলিভারি চার্জ 120 টাকা।',
        status: 'published',
        is_active: true,
        priority: 10,
    });
    // Blue/32 active sibling for the disabled-combo product.
    await ProductVariant.create({
        id: 'aaaaaaaa-0000-4000-8000-000000000b36',
        product_id: M06_IDS.disabledCombo,
        option_name: 'Color / Size', option_value: 'Blue / 32',
        price: 1100, quantity: 5, is_active: true,
    });
};

// Redacted per-turn trace sink (ids + enums only; no customer text persisted).
const trace = [];
const recordTurn = (label, result, extra = {}) => {
    trace.push({
        label,
        receiptStatus: result?.receipt?.status || null,
        worker: (result?.jobResults || []).map((job) => ({
            sent: job?.sent ?? null, reason: job?.reason ?? null, handoff: job?.handoff ?? null,
        })),
        decision: result?.decision ? {
            decision: result.decision.decision,
            reasonCode: result.decision.reasonCode,
            verifiedProductIds: result.decision.verifiedProductIds || [],
        } : null,
        sendCount: result?.sends?.length ?? 0,
        ...extra,
    });
};

// The deployed card-UX condenser (founder mission 2026-12-09 §1) moves price
// and stock onto the AUTHORIZED card once it is delivered/drafted, leaving a
// short pointer text. Grounding assertions therefore read the whole persisted
// fact surface — text AND product-card metadata — never text alone.
// Prices render with thousands separators (৳1,290); strip commas so a numeric
// grounding assertion reads the value, not its display formatting.
const factsJson = (value) => JSON.stringify(value).replace(/,/g, '');
const messageFactsJson = (message) => factsJson({
    content: message?.content || '',
    card: message?.metadata?.product_card || null,
});

const regenerateViaHttp = async (shopId, dismissMessageId = null) => {
    const conversation = await harness.conversationFor(shopId);
    const merchant = await harness.asMerchant(shopId);
    const response = await harness.merchantPost(
        merchant,
        `/api/conversation/${conversation.id}/drafts/regenerate`,
        dismissMessageId ? { dismiss_message_id: dismissMessageId } : {},
    );
    return { response, conversationId: conversation.id };
};

beforeAll(async () => {
    await harness.setupSuite();
});

beforeEach(async () => {
    await harness.resetRun();
    trace.length = 0;
    await seedM06Catalog();
});

afterAll(async () => {
    await harness.teardownSuite();
});

describe('M06 T01 — denim subject continuity + regenerate at each unanswered turn', () => {
    it('keeps denim as the subject across price → other-color → size turns; regenerate stays draft-only', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');

        const turn1 = await harness.deliver({
            text: 'Classic Blue Denim Jeans এর দাম কত?',
            candidate: 'The jeans cost ৳1290.',
        });
        recordTurn('t1-price', turn1);
        expect(turn1.sends).toHaveLength(0);
        expect(turn1.decision.verifiedProductIds).toContain(M06_IDS.denim);
        expect(turn1.decision.verifiedProductIds).not.toContain(M06_IDS.decoyJacket);

        const draft1 = await harness.draftMessageFor(IDS.shopA);
        expect(draft1).not.toBeNull();
        expect(messageFactsJson(draft1)).toContain('1290');
        expect(draft1.provider_message_id).toBeNull();

        const regen1 = await regenerateViaHttp(IDS.shopA, draft1.id);
        expect(regen1.response.status).toBe(201);
        const regen1Message = regen1.response.body.data.message;
        expect(regen1Message.delivery_state).toBe(MESSAGE_DELIVERY_STATES.DRAFT_READY);
        expect(regen1Message.provider_message_id).toBeNull();
        const draft1After = await Message.findByPk(draft1.id);
        expect(normalizeDeliveryState(draft1After)).toBe(MESSAGE_DELIVERY_STATES.DISMISSED);

        const turn2 = await harness.deliver({
            text: 'এটা অন্য রং আছে?',
            candidate: 'Yes, it also comes in black.',
        });
        recordTurn('t2-other-color', turn2);
        expect(turn2.sends).toHaveLength(0);
        // Anaphora keeps the denim subject — never the decoy jacket.
        expect(turn2.decision.verifiedProductIds).toContain(M06_IDS.denim);
        expect(turn2.decision.verifiedProductIds).not.toContain(M06_IDS.decoyJacket);
        const draft2 = await harness.draftMessageFor(IDS.shopA);
        expect(messageFactsJson(draft2)).toMatch(/Black|কালো/i);

        const regen2 = await regenerateViaHttp(IDS.shopA, draft2.id);
        expect(regen2.response.status).toBe(201);

        const turn3 = await harness.deliver({
            text: '32 সাইজটা আছে?',
            candidate: 'Size 32 is available.',
        });
        recordTurn('t3-size', turn3);
        expect(turn3.sends).toHaveLength(0);
        expect(turn3.decision.verifiedProductIds).toContain(M06_IDS.denim);
        const draft3 = await harness.draftMessageFor(IDS.shopA);
        // Only Blue/32 exists — the answer must stand on that SKU, not a
        // generic parent claim, and never promise Black/32.
        expect(messageFactsJson(draft3)).toMatch(/32/);
        expect(messageFactsJson(draft3)).not.toMatch(/Black \/ 32/);

        const regen3 = await regenerateViaHttp(IDS.shopA, draft3.id);
        expect(regen3.response.status).toBe(201);
        expect(regen3.response.body.data.message.provider_message_id).toBeNull();

        // Zero provider dispatch across the whole journey.
        expect(transport.capturedSends()).toHaveLength(0);
        const outboxCount = await InboxDeliveryOutbox.count();
        expect(outboxCount).toBe(0);
    });
});

describe('M06 T02 — digit normalization, Banglish anaphora, quoted target', () => {
    it('৩২ আছে? resolves the size-32 SKU; etar black ta ase? preserves Black/34', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        await harness.deliver({ text: 'Classic Blue Denim Jeans এর দাম কত?', candidate: '৳1290.' });

        const bnDigits = await harness.deliver({ text: '৩২ আছে?', candidate: 'Yes, 32 is available.' });
        recordTurn('t2-bn-digits', bnDigits);
        expect(bnDigits.decision.verifiedProductIds).toContain(M06_IDS.denim);
        const draftBn = await harness.draftMessageFor(IDS.shopA);
        expect(draftBn.content).toMatch(/32|৩২/);

        const banglish = await harness.deliver({ text: 'etar black ta ase?', candidate: 'Black is available.' });
        recordTurn('t2-banglish-anaphora', banglish);
        expect(banglish.decision.verifiedProductIds).toContain(M06_IDS.denim);
        const draftBlack = await harness.draftMessageFor(IDS.shopA);
        expect(draftBlack.content).toMatch(/Black|কালো/i);
        expect(draftBlack.content).toMatch(/34/);
        expect(transport.capturedSends()).toHaveLength(0);
    });

    it('a quoted older card keeps its own product even after a newer product turn', async () => {
        // AUTO so the first card actually ships and carries a provider mid.
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');
        const first = await harness.deliver({
            text: 'Classic Blue Denim Jeans এর দাম কত?',
            candidate: '৳1290.',
        });
        recordTurn('t2-quote-first', first);
        expect(first.sends.length).toBeGreaterThan(0);
        // The durable provider mid lives on the stored AI row (the Graph
        // request body carries no mid; the ack does).
        const firstStored = await harness.lastStoredAiMessage(IDS.shopA);
        const firstMid = firstStored?.provider_message_id || null;
        expect(firstMid).toBeTruthy();

        // A newer, different product turn.
        await harness.deliver({ text: 'EM M06 Plain Tee এর দাম কত?', candidate: '৳450.' });

        // Quote the OLDER denim card — the reply must stay on denim.
        const quoted = await harness.deliver({
            text: 'এটার দাম?',
            candidate: 'It is ৳1290.',
            replyTo: { mid: firstMid },
        });
        recordTurn('t2-quoted-older', quoted);
        expect(quoted.decision.verifiedProductIds).toContain(M06_IDS.denim);
        expect(quoted.decision.verifiedProductIds).not.toContain(M06_IDS.plainTee);
        // Price rides the delivered card when the condenser fires; the whole
        // outbound payload (text + template elements) is the fact surface.
        const sentJson = factsJson(quoted.sends);
        expect(sentJson).toContain('1290');
        expect(sentJson).not.toContain('450');
    });
});

describe('M06 T03 — exclusion honored in context and search', () => {
    it('mission journey: two products shown → ambiguous price → exclusion → explicit selection', async () => {
        // AI_ACTIVE so the products are actually SHOWN to the customer — only a
        // provider-confirmed reply carries conversational product context (the
        // eligible-history contract); a held draft does not establish context.
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');

        // Two products share the denim identity — both verify. The query names
        // no color/size, so neither product gets a variant selection and the
        // pair stays genuinely ambiguous (a color token would select a variant
        // and let the M2 selection pointer converge the next turn).
        const both = await harness.deliver({
            text: 'denim দেখান',
            candidate: 'Here are our denim items.',
        });
        recordTurn('t3-both', both);
        expect(both.decision.verifiedProductIds).toContain(M06_IDS.denim);
        expect(both.decision.verifiedProductIds).toContain(M06_IDS.decoyJacket);

        // Ambiguous price follow-up clarifies instead of guessing a product.
        const ambiguous = await harness.deliver({
            text: 'এটার দাম?',
            candidate: 'It is ৳1290.',
        });
        recordTurn('t3-ambiguous', ambiguous);
        expect(harness.sentTexts(ambiguous.sends).join('\n'))
            .toMatch(/কোন পণ্য|কোনটির|Which one do you mean|Kon product ta/);

        // Exclusion in CONTEXT: the ruled-out jacket drops, the jeans stays.
        const excluded = await harness.deliver({
            text: 'Jacket বাদ দিয়ে আর কী আছে?',
            candidate: 'The jeans are ৳1290.',
        });
        recordTurn('t3-context-exclusion', excluded);
        expect(excluded.decision.verifiedProductIds).not.toContain(M06_IDS.decoyJacket);
        expect(excluded.decision.verifiedProductIds).toContain(M06_IDS.denim);
        expect(factsJson(excluded.sends)).not.toMatch(/Jacket/);
        expect(factsJson(excluded.sends)).toContain('1290');

        // Explicit selection converges onto the named product.
        const selected = await harness.deliver({
            text: 'Classic Blue Denim Jeans টাই চাই',
            candidate: 'Great choice — the jeans are ৳1290.',
        });
        recordTurn('t3-selection', selected);
        expect(selected.decision.verifiedProductIds).toContain(M06_IDS.denim);
        expect(selected.decision.verifiedProductIds).not.toContain(M06_IDS.decoyJacket);
    });

    it('search-lane exclusion never verifies the ruled-out product', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        const excluded = await harness.deliver({
            text: 'Classic Blue Denim Jacket বাদ দিয়ে Classic Blue Denim Jeans দেখান',
            candidate: 'Here are the jeans.',
        });
        recordTurn('t3-search-exclusion', excluded);
        expect(excluded.decision.verifiedProductIds).not.toContain(M06_IDS.decoyJacket);
        expect(excluded.decision.verifiedProductIds).toContain(M06_IDS.denim);
        const draft = await harness.draftMessageFor(IDS.shopA);
        expect(messageFactsJson(draft)).not.toMatch(/Jacket/);
        expect(transport.capturedSends()).toHaveLength(0);
    });
});

describe('M06 T04 — fresh evidence wins; backorder labeled distinctly', () => {
    it('a live price change is reflected on the next turn (no cached price)', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        await harness.deliver({ text: 'Classic Blue Denim Jeans এর দাম কত?', candidate: '৳1290.' });
        const before = await harness.draftMessageFor(IDS.shopA);
        expect(messageFactsJson(before)).toContain('1290');

        await Product.update({ price: 1450 }, { where: { id: M06_IDS.denim } });
        await ProductVariant.update({ price: 1450 }, { where: { id: M06_IDS.vBlue32 } });

        const after = await harness.deliver({ text: 'এটার দাম কত?', candidate: '৳1290.' });
        recordTurn('t4-fresh-price', after);
        const fresh = await harness.draftMessageFor(IDS.shopA);
        expect(messageFactsJson(fresh)).toContain('1450');
        expect(messageFactsJson(fresh)).not.toContain('1290');
    });

    it('zero stock + allow_backorder answers প্রি-অর্ডার, never a bare in-stock claim', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        const result = await harness.deliver({
            text: 'EM M06 Preorder Hoodie স্টকে আছে?',
            candidate: 'Yes it is in stock.',
        });
        recordTurn('t4-backorder', result);
        expect(result.decision.verifiedProductIds).toContain(M06_IDS.preorderHoodie);
        const draft = await harness.draftMessageFor(IDS.shopA);
        expect(draft.content).toMatch(/প্রি-অর্ডার|ব্যাকঅর্ডার|backorder|pre-order/i);
        expect(draft.content).not.toMatch(/স্টকে আছে।/);
        expect(transport.capturedSends()).toHaveLength(0);
    });
});

describe('M06 T05 — shop policies only, never invented', () => {
    it('answers the seeded delivery FAQ and never fabricates an exchange policy', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');
        // The grounded answer must frame the figure as a delivery CHARGE (the
        // policy-fee authority); a bare "Delivery is 120" reads as a product
        // price the catalog never verified. Mirrors the seeded FAQ source.
        const delivery = await harness.deliver({
            text: 'ঢাকার বাইরে ডেলিভারি কত?',
            candidate: 'ঢাকার বাইরে ডেলিভারি চার্জ 120 টাকা।',
        });
        recordTurn('t5-delivery-faq', delivery);
        const deliveryText = harness.sentTexts(delivery.sends).join('\n');
        expect(deliveryText).toContain('120');

        const exchange = await harness.deliver({ text: 'এক্সচেঞ্জ হবে?', candidate: 'Yes, exchange within 7 days no questions asked.' });
        recordTurn('t5-exchange-unknown', exchange);
        const exchangeText = harness.sentTexts(exchange.sends).join('\n');
        // No seeded exchange policy exists — the unsupported "7 days" claim
        // must never reach the customer verbatim.
        expect(exchangeText).not.toMatch(/7 days|no questions/i);
    });
});

describe('M06 T06 — inquiry vs negation vs handoff vs opt-out', () => {
    it('negated purchase inquiry stays a read-only grounded turn (zero order sessions)', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');
        // Establish the denim subject first — a negated inquiry with no prior
        // product context honestly asks which product (nothing to ground on).
        await harness.deliver({
            text: 'Classic Blue Denim Jeans এর দাম কত?',
            candidate: '৳1290.',
        });
        const before = await OrderSession.count();
        const result = await harness.deliver({
            text: 'দাম জানতে চাই, অর্ডার করব না',
            candidate: 'The price is ৳1290.',
        });
        recordTurn('t6-negated-inquiry', result);
        const after = await OrderSession.count();
        expect(after).toBe(before);
        expect(factsJson(result.sends)).toContain('1290');
    });

    it('মানুষের সাথে কথা বলব fires handoff before any LLM turn', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        const result = await harness.deliver({
            text: 'মানুষের সাথে কথা বলব',
            candidate: 'Sure, connecting you.',
        });
        recordTurn('t6-handoff', result);
        expect(result.jobResults[0]).toEqual(expect.objectContaining({ handoff: true }));
        const conversation = await harness.conversationFor(IDS.shopA);
        const fresh = await Conversation.findByPk(conversation.id);
        expect(fresh.hitl).toBe(true);
        expect(transport.llmProvidersCalled()).toHaveLength(0);
    });

    it('আর মেসেজ দিবেন না records a durable opt-out and stops AI output', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');
        const result = await harness.deliver({
            text: 'আর মেসেজ দিবেন না',
            candidate: 'Sorry to bother you!',
        });
        recordTurn('t6-opt-out', result);
        const conversation = await harness.conversationFor(IDS.shopA);
        const customer = await Customer.findByPk(conversation.customer_id);
        const consent = customer.messaging_consent || {};
        expect(consent.facebook?.opted_out_at).toBeTruthy();
        // No commercial AI output after the opt-out turn.
        const aiTexts = harness.sentTexts(result.sends);
        expect(aiTexts.join('\n')).not.toMatch(/Sorry to bother/i);
    });
});

describe('M06 T07 — cross-scope isolation', () => {
    it('same wording on page A vs page B answers each shop’s own live price', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');
        await harness.setBusinessReplyMode(IDS.shopB, 'AI_ACTIVE');

        const shopA = await harness.deliver({
            text: 'Classic Blue Denim Jeans এর দাম কত?',
            candidate: '৳1290.',
            pageId: IDS.pageA,
        });
        recordTurn('t7-shopA', shopA);
        expect(factsJson(shopA.sends)).toContain('1290');

        const shopB = await harness.deliver({
            text: 'Classic Blue Denim Jeans এর দাম কত?',
            candidate: '৳9999.',
            pageId: IDS.pageB,
            psid: '7000000000000002',
        });
        recordTurn('t7-shopB', shopB);
        const bJson = factsJson(shopB.sends);
        expect(bJson).toContain('9999');
        expect(bJson).not.toContain('1290');
        expect(shopB.decision.verifiedProductIds).toContain(M06_IDS.shopBDenim);
        expect(shopB.decision.verifiedProductIds).not.toContain(M06_IDS.denim);
    });
});

describe('M06 T08 — failure and threshold boundaries', () => {
    it('a nonexistent product never fabricates a card or price', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');
        const result = await harness.deliver({
            text: 'chiffon saree ache?',
            candidate: 'Yes! Our chiffon saree is ৳999.',
        });
        recordTurn('t8-not-found', result);
        const text = harness.sentTexts(result.sends).join('\n');
        expect(text).not.toMatch(/999/);
        expect(result.decision?.verifiedProductIds || []).toHaveLength(0);
    });

    it('provider failure degrades safely — no crash, no raw leak, receipt terminal', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');
        // deliver's plain drain leaves the receipt QUEUED by design; run the
        // production settlement step so the durable receipt reaches terminal.
        const result = await harness.deliver({
            text: 'tell me something about your shop',
            candidate: new Error('provider 503'),
            drain: false,
        });
        const jobResults = await harness.drainAndSettle();
        const receipt = await harness.receiptForEvent(result.eventId);
        recordTurn('t8-provider-failure', { ...result, jobResults, receipt });
        expect(receipt?.status).toMatch(/PROCESSED|SKIPPED|FAILED/);
        // With drain:false the sends happen inside drainAndSettle — read the
        // transport capture (reset per run) for the raw-leak assertion.
        expect(JSON.stringify(transport.capturedSends())).not.toMatch(/provider 503/i);
    });

    it('partial FAQ match below the 75% threshold is held, not auto-sent', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');
        const result = await harness.deliver({
            text: 'delivery charge koto?',
            candidate: 'Delivery charge is 60 taka inside Dhaka.',
        });
        recordTurn('t8-low-confidence', result);
        expect(result.jobResults[0]).toEqual(expect.objectContaining({ sent: false }));
        // The held answer never ships. The only permitted outbound is the
        // documented escalation ack (team-forward), never the FAQ answer.
        const texts = harness.sentTexts(result.sends);
        expect(texts.join('\n')).not.toMatch(/60|taka/i);
        for (const text of texts) {
            expect(text).toMatch(/টিমের কাছে পাঠানো হয়েছে|forwarded to our team/);
        }
    });
});

describe('M06 T10 — superseded approval through the real HTTP error middleware', () => {
    it('approving a superseded draft → 409 DRAFT_SUPERSEDED + persisted DISMISSED + zero dispatch; the fresh draft still approves', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        await harness.deliver({ text: 'Classic Blue Denim Jeans এর দাম কত?', candidate: '৳1290.' });
        const stale = await harness.draftMessageFor(IDS.shopA);
        expect(stale).not.toBeNull();

        // Newer customer inbound supersedes the pending turn.
        await harness.deliver({ text: 'আসলে ৩৪ সাইজ লাগবে', candidate: 'Size 34 noted.' });

        const approval = await harness.approveDraft({ shopId: IDS.shopA, messageId: stale.id });
        expect(approval.status).toBe(409);
        expect(approval.body.code).toBe('DRAFT_SUPERSEDED');

        const staleAfter = await Message.findByPk(stale.id);
        expect(normalizeDeliveryState(staleAfter)).toBe(MESSAGE_DELIVERY_STATES.DISMISSED);
        const meta = staleAfter.metadata || {};
        expect(meta.dismissed_by_newer_customer_message === true || meta.held_reason === 'newer_customer_message').toBe(true);
        expect(staleAfter.provider_message_id).toBeNull();
        expect(transport.capturedSends()).toHaveLength(0);
        expect(await InboxDeliveryOutbox.count()).toBe(0);

        // Positive control: the CURRENT turn's draft approves and sends.
        const fresh = await harness.draftMessageFor(IDS.shopA);
        expect(fresh).not.toBeNull();
        expect(isReviewableSuggestion(fresh)).toBe(true);
        const freshApproval = await harness.approveDraft({ shopId: IDS.shopA, messageId: fresh.id });
        expect(freshApproval.status).toBe(200);
        await harness.drainAndSettle();
        expect(transport.capturedSends().length).toBeGreaterThan(0);
    });
});

describe('M06 T11 — regenerate can never mutate commerce state', () => {
    it('regenerate with an active checkout leaves the session, orders and outbox untouched; repeated webhook is idempotent', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        const turn = await harness.deliver({ text: 'Classic Blue Denim Jeans এর দাম কত?', candidate: '৳1290.' });
        const conversation = await harness.conversationFor(IDS.shopA);

        // An active checkout session exists on this conversation.
        const session = await OrderSession.create({
            conversation_id: conversation.id,
            shop_id: IDS.shopA,
            customer_id: conversation.customer_id,
            customer_channel_id: CUSTOMER_PSID,
            meta_channel_id: IDS.channelA,
            status: 'ACTIVE',
            automation_mode: 'DRAFT',
            current_step: 'ADDRESS',
            step_data: { product_id: M06_IDS.denim, quantity: 1 },
            product_info: { product_id: M06_IDS.denim, name: 'Classic Blue Denim Jeans', price: 1290 },
        });
        const sessionBefore = JSON.stringify((await OrderSession.findByPk(session.id)).toJSON());
        const outboxBefore = await InboxDeliveryOutbox.count();

        const regen = await regenerateViaHttp(IDS.shopA);
        expect(regen.response.status).toBe(201);
        expect(regen.response.body.data.message.provider_message_id).toBeNull();

        const sessionAfter = JSON.stringify((await OrderSession.findByPk(session.id)).toJSON());
        expect(sessionAfter).toBe(sessionBefore);
        expect(await InboxDeliveryOutbox.count()).toBe(outboxBefore);
        expect(transport.capturedSends()).toHaveLength(0);

        // Repeated webhook with the SAME mid must not create a second draft.
        const draftsBefore = await Message.count({ where: { conversation_id: conversation.id, sender: 'ai' } });
        await harness.deliver({
            text: 'Classic Blue Denim Jeans এর দাম কত?',
            candidate: '৳1290.',
            mid: turn.eventId,
        });
        const draftsAfter = await Message.count({ where: { conversation_id: conversation.id, sender: 'ai' } });
        expect(draftsAfter).toBe(draftsBefore);
    });
});