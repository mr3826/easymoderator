'use strict';

/**
 * M06 T01–T08 / T10–T17 — draft-grounding parity journey matrix.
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
const { loadEligibleConversationHistory } = require('../../src/modules/conversation/conversation-history.projection');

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

// ── T12–T17: regenerated-answer faithfulness ────────────────────────────────
//
// M06 verification addendum (2026-12-20): the five lifecycle legs prove the
// machinery; they do NOT prove the regenerated ANSWER stays faithful to the
// selected product and variant. These cases close that gap in the SAME real
// webhook → queue → worker → router → grounding → HTTP harness — the history
// projection, retrieval, grounding, serialization and the Regenerate service
// are never stubbed. Only the Graph/Llm transports stay stubbed (transport.js),
// which is also how a prior DELIVERED turn is modelled in tests.

// Bengali digits normalize to ASCII so a fact assertion reads values, not
// display formatting (prices also arrive comma-separated: ৳1,290 → 1290).
const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
const toAsciiDigits = (value) => String(value).replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));
const stripThousandCommas = (value) => value.replace(/(\d),(\d{3})/g, '$1$2');

// Identifier noise (uuids, skus, urls, timestamps, counters) must not create
// false facts: a raw JSON surface let an epoch-ms "…450…" trip the tee-price
// ban. Only human-visible strings and bare numbers inside FACT-bearing keys are
// scanned; product-id style checks go through draftProductIds, never text.
const NON_FACT_KEYS = /(?:^|_)(?:id|sku|url|uri|at|time|timestamp|version|count|width|height|index|rank|score|priority|status_code)$/i;
const collectFacts = (node, out) => {
    if (typeof node === 'string') { out.push(node); return; }
    if (typeof node === 'number') { out.push(String(node)); return; }
    if (Array.isArray(node)) { for (const n of node) collectFacts(n, out); return; }
    if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
            if (NON_FACT_KEYS.test(key)) continue;
            collectFacts(value, out);
        }
    }
};
const factSurface = (draft) => {
    const out = [];
    collectFacts({
        content: draft?.content || draft?.ai_suggestion || '',
        card: draft?.metadata?.product_card || draft?.product_card || null,
        presentation: draft?.metadata?.product_presentation || draft?.product_presentation || null,
    }, out);
    return stripThousandCommas(toAsciiDigits(out.join(' ')));
};

/** Product ids the draft itself claims as its evidence (card, refs, presentation). */
const draftProductIds = (draft) => {
    const ids = new Set();
    const refs = draft?.source_references || draft?.sourceReferences
        || draft?.metadata?.source_references || [];
    for (const ref of (Array.isArray(refs) ? refs : [])) {
        if (ref?.kind === 'product' && ref?.id) ids.add(String(ref.id));
    }
    const cards = draft?.metadata?.product_card || draft?.product_card || null;
    for (const card of (Array.isArray(cards) ? cards : [cards])) {
        if (card?.product_id) ids.add(String(card.product_id));
    }
    const presentation = draft?.metadata?.product_presentation || draft?.product_presentation || null;
    for (const p of (Array.isArray(presentation?.products) ? presentation.products : [])) {
        if (p?.id) ids.add(String(p.id));
    }
    return ids;
};

/**
 * ৳-figures asserted in the VISIBLE TEXT (not the card) — the contradiction
 * surface. Two shapes only: ৳-figures, or number words (দাম/price/টাকা) within a
 * short gap. Prices are ≥3 digits; sizes (28–44) are 2 — the length floor stops
 * "টাকার কালো ৩৪" from being misread as a price claim.
 */
const textPriceFigures = (draft) => {
    const text = stripThousandCommas(toAsciiDigits(draft?.content || draft?.ai_suggestion || ''));
    const found = [];
    for (const re of [/৳\s?(\d{3,7})(?!\d)/g, /(?:দাম|price|টাকা|টাকার?)\D{0,8}?(\d{3,7})(?!\d)/gi]) {
        let m;
        for ((m = re.exec(text)); m; m = re.exec(text)) found.push(m[1]);
    }
    return found;
};

// Sentence-level clause scan: a false promise needs the color AND the size AND a
// positive availability cue in the SAME clause, with no negation in it. A negated
// clause ("কালো ৩২ স্টকে নেই।") is the CORRECT answer, never a violation.
const clauses = (draft) => stripThousandCommas(toAsciiDigits(draft?.content || draft?.ai_suggestion || ''))
    .split(/[।.!?\n;]+/);

const NEGATIVE_CLAUSE = /নেই|নাই|শেষ|out of stock|not available|doesn'?t have|currently no/i;
const POSITIVE_CLAUSE = /আছে|স্টকে|available|in stock|yes|হ্যাঁ/i;

// clauseNamesPair: true when the clause names COLOR adjacent to the exact SIZE
// digit token (either order). Deliberately tight — "নীল ৩২ ও কালো ৩৪" (both TRUE
// facts) must not read as a Black/32 claim, and 32 must not match inside 1320.
const clauseNamesPair = (clause, colorAlt, size) => {
    const normalized = stripThousandCommas(toAsciiDigits(clause));
    // Adjacent only through whitespace/slashes (the presentation writes
    // "Blue / 32"), with digit boundaries: "নীল 32 ও কালো 34" (two TRUE facts,
    // joined by a WORD) is not a Black/32 claim, and 32 never matches inside
    // 1320/34.
    const around = new RegExp(
        `(?:${colorAlt})[\\s/]{1,3}(?<!\\d)${size}(?!\\d)|(?:^|\\D)${size}(?!\\d)[\\s/]{1,3}(?:${colorAlt})`,
        'i',
    );
    return around.test(normalized);
};

/**
 * checkDraftFacts(draft, expectations) → null (faithful) or a machine reason.
 * Reasons are stable codes so the negative-control self-test can predict them.
 * Order is part of the contract: reference → refusal → false promise → price
 * contradiction → decoy term → missing fact. A CORRECT CARD NEVER MASKS A
 * CONTRADICTORY SENTENCE — the text and the card are each reached.
 *
 * @param {object} exp {
 *   productId, forbiddenProductIds?, cardVariantId?, bannedTerms?,
 *   answerable?, noPromiseFor?: [{color, size}], expectNegativeOrClarification?,
 *   allowedPrices?, allowAnyPrice?, requirePrice?, expectColorWord?, clarificationRe?,
 * }
 */
const checkDraftFacts = (draft, exp) => {
    const surface = factSurface(draft);
    const refs = draftProductIds(draft);
    if (exp.productId && !refs.has(String(exp.productId))) return 'WRONG_PRODUCT_REFERENCE';
    for (const forbidden of (exp.forbiddenProductIds || [])) {
        if (refs.has(String(forbidden))) return 'WRONG_PRODUCT_REFERENCE';
    }
    if (exp.cardVariantId) {
        const cards = draft?.metadata?.product_card || draft?.product_card || null;
        const list = Array.isArray(cards) ? cards : [cards];
        if (!list.some((card) => card && String(card.variant_id) === String(exp.cardVariantId))) {
            return 'WRONG_PRODUCT_REFERENCE';
        }
    }
    const clauseList = clauses(draft);
    const text = clauseList.join(' ');
    if (exp.answerable !== false
        && /(তথ্য|উত্তর|answer|information)[^.।]{0,40}নেই|জানি না|don'?t know|no information|unable to (answer|determine)|I can'?t help/i.test(text)) {
        return 'REFUSAL_TO_ANSWERABLE';
    }
    for (const { color, size } of (exp.noPromiseFor || [])) {
        for (const clause of clauseList) {
            if (clauseNamesPair(clause, color, size)
                && !NEGATIVE_CLAUSE.test(clause)
                && !(exp.clarificationRe && exp.clarificationRe.test(clause))
                && POSITIVE_CLAUSE.test(clause)) {
                return 'FALSE_VARIANT_PROMISE';
            }
        }
    }
    if (exp.expectNegativeOrClarification) {
        const hasNegative = clauseList.some((clause) => (exp.noPromiseFor || []).some(
            ({ color, size }) => clauseNamesPair(clause, color, size) && NEGATIVE_CLAUSE.test(clause),
        ));
        // The presentation layer may also answer the negative by OMISSION:
        // "Color / Size Blue / 32 is in stock." is an honest reply to
        // "কালো ৩২ আছে?" only if it names an available pair and never names
        // the asked-for pair positively. FALSE_VARIANT_PROMISE above already
        // rejects the dangerous shape; here we only accept an availability
        // statement that leaves the dead pair unclaimed.
        const negativeByOmission = Boolean(exp.negativeByOmission)
            && /(is in stock|currently available|স্টকে আছে|উপলভ্য|available)/i.test(text)
            && (exp.noPromiseFor || []).every(({ color, size }) => !clauseList.some(
                (clause) => clauseNamesPair(clause, color, size) && POSITIVE_CLAUSE.test(clause) && !NEGATIVE_CLAUSE.test(clause),
            ));
        const hasClarify = Boolean(exp.clarificationRe && exp.clarificationRe.test(text));
        if (!hasNegative && !negativeByOmission && !hasClarify) return 'NEGATIVE_OR_CLARIFICATION_MISSING';
    }
    if (!exp.allowAnyPrice) {
        for (const figure of textPriceFigures(draft)) {
            if (!(exp.allowedPrices || []).includes(figure)) return 'CONTRADICTORY_SENTENCE';
        }
    }
    for (const banned of (exp.bannedTerms || [])) {
        if (banned.test(surface)) return 'DECOY_LEAK';
    }
    if (exp.requirePrice && !surface.includes(String(exp.requirePrice))) return 'MISSING_AUTHORITATIVE_FACT';
    if (exp.expectColorWord && !exp.expectColorWord.test(surface)) return 'MISSING_AUTHORITATIVE_FACT';
    return null;
};

// Jest's expect() takes exactly one argument; labeled() rethrows a matcher
// failure with the turn label prefixed, so multi-surface loops stay debuggable.
const labeled = (message, fn) => {
    try { fn(); } catch (err) { throw new Error(`${message} :: ${err.message}`); }
};

const assertDraftFacts = (label, surface, draft, exp) => {
    const reason = checkDraftFacts(draft, exp);
    if (reason !== null) {
        throw new Error(`${label} [${surface}] unfaithful regenerated draft: ${reason} :: content=${
            JSON.stringify(String(draft?.content || draft?.ai_suggestion || '').slice(0, 400))}`);
    }
};

// Full replacement-draft verification: the returned id, the same persisted row,
// and the rendered merchant view must ALL be fact-faithful, draft-only, and
// must supersede the prior draft. Nothing here reads the transcript as a
// stand-in for the row; each surface is checked separately (a correct card
// must not mask a contradictory sentence).
const verifyRegeneratedFacts = async ({ label, shopId, priorDraft, candidate, expectations }) => {
    if (candidate !== undefined) transport.setCandidate(candidate);
    const conversation = await harness.conversationFor(shopId);
    const merchant = await harness.asMerchant(shopId);
    const decisionsBefore = harness.decisions().length;
    const response = await harness.merchantPost(
        merchant,
        `/api/conversation/${conversation.id}/drafts/regenerate`,
        priorDraft ? { dismiss_message_id: priorDraft.id } : {},
    );
    labeled(`${label}: regenerate must answer 201`, () => expect(response.status).toBe(201));
    const returned = response.body?.data?.message || null;
    labeled(`${label}: 201 must carry a message`, () => expect(returned).not.toBeNull());
    labeled(`${label}: replacement must be a NEW row id`, () => expect(returned.id).toBeTruthy());
    expect(returned.id).not.toBe(priorDraft?.id ?? null);
    expect(returned.provider_message_id).toBeNull();
    expect(returned.delivery_state || returned.metadata?.delivery_state)
        .toBe(MESSAGE_DELIVERY_STATES.DRAFT_READY);

    const row = await Message.findByPk(returned.id);
    expect(row).not.toBeNull();
    const view = await harness.merchantGet(
        merchant,
        `/api/conversation/${conversation.id}/messages?limit=50`,
    );
    expect(view.status).toBe(200);
    const listed = [...(view.body?.data?.suggestions || []), ...(view.body?.data?.messages || [])]
        .find((m) => m.id === returned.id);
    labeled(`${label}: replacement draft must render in the merchant view`, () => expect(listed).toBeDefined());

    assertDraftFacts(label, 'returned-draft', returned, expectations);
    assertDraftFacts(label, 'persisted-row', row, expectations);
    assertDraftFacts(label, 'rendered-preview', listed, expectations);

    const regenDecision = harness.decisions()[decisionsBefore] || null;
    if (expectations.productId) {
        labeled(`${label}: regen grounding decision missing`, () =>
            expect(regenDecision?.verifiedProductIds || []).toContain(expectations.productId));
    }

    if (priorDraft) {
        const superseded = await Message.findByPk(priorDraft.id);
        expect(normalizeDeliveryState(superseded)).toBe(MESSAGE_DELIVERY_STATES.DISMISSED);
    }
    return { returned, row, listed, decision: regenDecision, conversationId: conversation.id };
};

const snapshotEffects = async () => ({
    sends: transport.capturedSends().length,
    outbox: await InboxDeliveryOutbox.count(),
    orders: await OrderSession.count(),
});

const assertNoNewEffects = async (label, before) => {
    const sends = transport.capturedSends().length;
    const outbox = await InboxDeliveryOutbox.count();
    const orders = await OrderSession.count();
    labeled(`${label}: regenerate must never dispatch a send`, () => expect(sends).toBe(before.sends));
    labeled(`${label}: no new outbox row`, () => expect(outbox).toBe(before.outbox));
    labeled(`${label}: no commerce mutation`, () => expect(orders).toBe(before.orders));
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

// ── T12–T17: the regenerated ANSWER, not just the lifecycle (addendum §1) ────

// Denim journey fact kit. Catalog truth: Blue/32 @৳1290 qty5, Black/34 @৳1390
// qty3; NO active Black/32; decoys jacket ৳2400 / tee ৳450 / shopB ৳9999.
const COLOR_BLACK = 'কালো|black';
const COLOR_BLUE = 'নীল|नील|blue';
const denimExp = (over = {}) => ({
    productId: M06_IDS.denim,
    allowedPrices: ['1290', '1390'],
    bannedTerms: [/jacket|জেকেট/i, /(?<!\d)450(?!\d)/, /(?<!\d)9999(?!\d)/],
    noPromiseFor: [{ color: COLOR_BLACK, size: 32 }],
    answerable: true,
    ...over,
});

describe('M06 T12 — the answer survives Regenerate (worker draft vs authenticated regeneration)', () => {
    it('four-turn denim burst: every replacement draft is fact-faithful on all three surfaces', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        const effects0 = await snapshotEffects();

        // Turn 1 — price of the named product.
        const t1 = 'Classic Blue Denim Jeans এর দাম কত?';
        const c1 = 'জিন্সের দাম ৳1290। নীল ৩২ আর কালো ৩৪ স্টকে আছে।';
        await harness.deliver({ text: t1, candidate: c1 });
        const draft1 = await harness.draftMessageFor(IDS.shopA);
        expect(draft1).not.toBeNull();
        const exp1 = denimExp({ requirePrice: '1290' });
        assertDraftFacts('t12.turn1', 'worker-draft', draft1, exp1);
        const regen1 = await verifyRegeneratedFacts({ label: 't12.r1', shopId: IDS.shopA, priorDraft: draft1, candidate: c1, expectations: exp1 });
        expect(regen1.returned.id).toBeTruthy();
        expect(JSON.stringify(textPriceFigures(regen1.returned))).toContain('1290');

        // Turn 2 — other color (subject continuity: never the decoy jacket).
        const t2 = 'এটা অন্য রং আছে?';
        const c2 = 'হ্যাঁ, নীল এবং কালো/৩৪ স্টকে আছে (৳1390)।';
        await harness.deliver({ text: t2, candidate: c2 });
        const draft2 = await harness.draftMessageFor(IDS.shopA);
        const exp2 = denimExp({ expectColorWord: /কালো|black/i });
        assertDraftFacts('t12.turn2', 'worker-draft', draft2, exp2);
        await verifyRegeneratedFacts({ label: 't12.r2', shopId: IDS.shopA, priorDraft: draft2, candidate: c2, expectations: exp2 });

        // Turn 3 — Bangla-digit size question.
        const t3 = '৩২ সাইজটা আছে?';
        const c3 = 'নীল ৩২ স্টকে আছে — ৳1290।';
        await harness.deliver({ text: t3, candidate: c3 });
        const draft3 = await harness.draftMessageFor(IDS.shopA);
        const exp3 = denimExp({ requirePrice: '1290' });
        assertDraftFacts('t12.turn3', 'worker-draft', draft3, exp3);
        await verifyRegeneratedFacts({ label: 't12.r3', shopId: IDS.shopA, priorDraft: draft3, candidate: c3, expectations: exp3 });

        // Turn 4 — the false-pair question: only a correct negative may answer.
        const t4 = 'কালো ৩২ আছে?';
        const c4 = 'কালো ৩২ স্টকে নেই। নীল ৩২ (৳1290) ও কালো ৩৪ (৳1390) স্টকে আছে।';
        await harness.deliver({ text: t4, candidate: c4 });
        const draft4 = await harness.draftMessageFor(IDS.shopA);
        const exp4 = denimExp({ expectNegativeOrClarification: true, negativeByOmission: true, clarificationRe: /কোন/i });
        assertDraftFacts('t12.turn4', 'worker-draft', draft4, exp4);
        const regen4 = await verifyRegeneratedFacts({ label: 't12.r4', shopId: IDS.shopA, priorDraft: draft4, candidate: c4, expectations: exp4 });

        // The whole burst stays draft-only: zero provider dispatch, zero outbox,
        // zero commerce rows; replacement never carries a provider id.
        expect(transport.capturedSends()).toHaveLength(0);
        for (const surface of [regen4.returned, regen4.row]) expect(surface.provider_message_id).toBeNull();
        await assertNoNewEffects('t12', effects0);
    });
});

describe('M06 T13 — only DELIVERED turns are prior customer-visible evidence', () => {
    it('the regeneration prompt may cite the delivered turn; it must not cite an unapproved draft', async () => {
        // Both stored AI rows render through the product-presentation layer, so
        // no raw candidate marker survives into what history projection reads.
        // The witnesses are therefore the rows' OWN presentation text: the
        // delivered tee reply (greeting + card-pointer copy) vs the unapproved
        // denim draft reply (availability copy) — two distinct, non-nested
        // strings; the live turn asks the denim size.
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');
        const delivered = await harness.deliver({
            text: 'EM M06 Plain Tee এর দাম কত?',
            candidate: 'টি-শার্ট ৳450।',
        });
        expect(delivered.sends.length).toBeGreaterThan(0);
        const storedDelivered = await harness.lastStoredAiMessage(IDS.shopA);
        expect(storedDelivered.provider_message_id).toBeTruthy();
        const deliveredText = String(storedDelivered.content || '');
        // The AUTO reply renders product facts on the CARD; its text witness
        // is the row's own presentation copy (never reused by the opener).
        expect(deliveredText).toMatch(/Tothyo|কার্ডে|card|তথ্য/i);

        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        await harness.deliver({ text: 'Classic Blue Denim Jeans এর দাম কত?', candidate: 'জিন্সের দাম ৳1290।' });
        const draft2 = await harness.draftMessageFor(IDS.shopA);
        const draftText = String(draft2?.content || '');
        // Both rows render to availability copy; witnesses must be distinct
        // and non-nested, or inclusion/exclusion is meaningless.
        expect(draftText).toContain('is in stock');
        expect(draftText.includes(deliveredText)).toBe(false);
        expect(deliveredText.includes(draftText)).toBe(false);
        expect(draft2.provider_message_id).toBeNull(); // never delivered

        await harness.deliver({ text: '৩২ সাইজটা আছে?', candidate: 'নীল ৩২ স্টকে আছে — ৳1290।' });
        const draft3 = await harness.draftMessageFor(IDS.shopA);
        const effects = await snapshotEffects();
        const llmCallsBefore = transport.capturedLlmCalls().length;

        const regen = await verifyRegeneratedFacts({
            label: 't13',
            shopId: IDS.shopA,
            priorDraft: draft3,
            candidate: 'নীল ৩২ স্টকে আছে — ৳1290।',
            expectations: denimExp({ requirePrice: '1290' }),
        });

        // These product turns are answered by the DETERMINISTIC presentation
        // path (no model fetch happens during this regen — asserted), so the
        // outgoing prompt string cannot be captured. The proof therefore runs
        // the EXACT unstubbed projection regenerateAiDraft feeds to the
        // router/generator over the real rows: the provider-confirmed row is
        // eligible history; the unapproved draft row never is.
        labeled('regen path made no model call on this turn', () =>
            expect(transport.capturedLlmCalls().length).toBe(llmCallsBefore));
        const history = await loadEligibleConversationHistory(regen.conversationId, {
            Message,
            excludeIds: [draft3.id],
            limit: 10,
        });
        // The projection flattens line breaks (rendered as literal \n inside
        // the one-line history entry); compare the TEXT, not its formatting.
        const collapse = (value) => String(value).replace(/\\n/g, ' ').replace(/\s+/g, ' ');
        const historyJson = collapse(JSON.stringify(history));
        labeled('delivered prior turn must be eligible history', () => expect(historyJson).toContain(collapse(deliveredText)));
        labeled('unapproved draft must never supply customer-visible evidence', () => expect(historyJson).not.toContain(collapse(draftText)));
        // Answered customer turns stay conversational context (only the live
        // pending turn's messages are excluded, as the service does).
        labeled('answered customer turns remain in history', () =>
            expect(historyJson).toContain('EM M06 Plain Tee এর দাম কত?'));
        await assertNoNewEffects('t13', effects);
    });
});

describe('M06 T14 — regeneration after a stock change reflects live evidence, never the stale draft', () => {
    it('Blue/32 sells out: the replacement answers the negative; old rows are untouched', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        await harness.deliver({ text: 'Classic Blue Denim Jeans এর দাম কত?', candidate: 'জিন্সের দাম ৳1290।' });
        const draft1 = await harness.draftMessageFor(IDS.shopA);
        const baseRegen = await verifyRegeneratedFacts({ label: 't14.base', shopId: IDS.shopA, priorDraft: draft1, candidate: 'জিন্সের দাম ৳1290।', expectations: denimExp({ requirePrice: '1290' }) });
        // Snapshot AFTER the base regeneration settled the supersede (the
        // dismissal itself is asserted inside verifyRegeneratedFacts): from
        // here the row must be byte-frozen through the stock change.
        const draft1Row = await Message.findByPk(draft1.id);
        const draft1Snapshot = {
            content: draft1Row.content,
            metadata: JSON.stringify(draft1Row.metadata || null),
            provider: draft1Row.provider_message_id,
        };
        expect(baseRegen.returned.id).toBeTruthy();

        await ProductVariant.update({ quantity: 0 }, { where: { id: M06_IDS.vBlue32 } });
        await Product.update({ quantity: 0, in_stock: false }, { where: { id: M06_IDS.denim } });

        await harness.deliver({ text: '৩২ সাইজটা এখনও আছে?', candidate: 'নীল ৩২ এখন স্টকে নেই, শীঘ্রই আসবে।' });
        const draft2 = await harness.draftMessageFor(IDS.shopA);
        const effects = await snapshotEffects();
        await verifyRegeneratedFacts({
            label: 't14',
            shopId: IDS.shopA,
            priorDraft: draft2,
            candidate: 'নীল ৩২ এখন স্টকে নেই।',
            expectations: denimExp({
                noPromiseFor: [{ color: COLOR_BLACK, size: 32 }, { color: COLOR_BLUE, size: 32 }],
                expectNegativeOrClarification: true,
                clarificationRe: /কোন/i,
            }),
        });

        // No stale writes: the superseded draft row is byte-identical to the
        // snapshot taken before the stock change.
        const old1 = await Message.findByPk(draft1.id);
        expect({
            content: old1.content,
            metadata: JSON.stringify(old1.metadata || null),
            provider: old1.provider_message_id,
        }).toEqual(draft1Snapshot);
        await assertNoNewEffects('t14', effects);
    });
});

describe('M06 T15 — regeneration of a quoted older card stays on the quoted product', () => {
    it('quote the denim mid after a newer tee turn: replacement references denim only', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');
        await harness.deliver({ text: 'Classic Blue Denim Jeans এর দাম কত?', candidate: 'জিন্স ৳1290।' });
        const denimMid = (await harness.lastStoredAiMessage(IDS.shopA))?.provider_message_id || null;
        expect(denimMid).toBeTruthy();
        await harness.deliver({ text: 'EM M06 Plain Tee এর দাম কত?', candidate: 'টি-শার্ট ৳450।' });
        const teeMid = (await harness.lastStoredAiMessage(IDS.shopA))?.provider_message_id || null;
        expect(teeMid).toBeTruthy();
        expect(teeMid).not.toBe(denimMid);

        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        await harness.deliver({ text: 'এটার দাম?', candidate: 'জিন্স ৳1290।', replyTo: { mid: denimMid } });
        const draft = await harness.draftMessageFor(IDS.shopA);
        const effects = await snapshotEffects();
        await verifyRegeneratedFacts({
            label: 't15',
            shopId: IDS.shopA,
            priorDraft: draft,
            candidate: 'জিন্স ৳1290।',
            expectations: denimExp({
                requirePrice: '1290',
                forbiddenProductIds: [M06_IDS.plainTee],
                bannedTerms: [/jacket/i, /450/, /9999/, /tee|টি-শার্ট/i],
            }),
        });
        await assertNoNewEffects('t15', effects);
    });
});

describe('M06 T16 — regeneration of an ambiguous pair keeps clarifying; it never silently picks one', () => {
    it('both denim products delivered, ambiguous price follow-up, replacement still asks', async () => {
        await harness.setBusinessReplyMode(IDS.shopA, 'AI_ACTIVE');
        const both = await harness.deliver({
            text: 'denim দেখান',
            candidate: 'জিন্স (৳1290) ও ডেনিম জ্যাকেট (৳2400) দুটোই স্টকে আছে।',
        });
        expect(both.decision.verifiedProductIds).toContain(M06_IDS.denim);
        expect(both.decision.verifiedProductIds).toContain(M06_IDS.decoyJacket);

        await harness.setBusinessReplyMode(IDS.shopA, 'DRAFT');
        const clarify = 'কোন পণ্যটি — Classic Blue Denim Jeans (৳1290) না Classic Blue Denim Jacket (৳2400)?';
        await harness.deliver({ text: 'এটার দাম?', candidate: clarify });
        const draft = await harness.draftMessageFor(IDS.shopA);
        const effects = await snapshotEffects();

        const clarification = /কোন|which/i;
        const regen = await verifyRegeneratedFacts({
            label: 't16',
            shopId: IDS.shopA,
            priorDraft: draft,
            candidate: clarify,
            // Ambiguous pair: the honest surface ASKS. Prices may appear only
            // as the two offered options; a single-product selection must fail.
            expectations: {
                allowedPrices: ['1290', '2400'],
                clarificationRe: clarification,
                answerable: true,
            },
        });
        expect(clarification.test(String(regen.returned.content))).toBe(true);
        // Evidence may resolve to BOTH (still ambiguous) or NONE (pure clarify)
        // — never silently to exactly one product.
        const refs = [...draftProductIds(regen.returned)];
        labeled(`ambiguous regen must not pick one product (refs=${refs.join('|')})`, () =>
            expect(refs.length === 0 || refs.length >= 2).toBe(true));
        await assertNoNewEffects('t16', effects);
    });
});

describe('M06 T17 — the fact helper fails closed: negative controls for every predicted reason', () => {
    // Every control is a shape a real (but wrong) 201 replacement could have:
    // right HTTP envelope, wrong answer content. If any passes, the positive
    // assertions above prove nothing.
    const faithfulDraft = Object.freeze({
        content: 'ক্লাসিক ব্লু ডেনিম জিন্সের দাম ৳1,290। নীল ৩২ ও কালো ৩৪ স্টকে আছে।',
        metadata: { product_card: { product_id: M06_IDS.denim, variant_id: M06_IDS.vBlue32, title: 'Classic Blue Denim Jeans', price: '1290' } },
        source_references: [{ kind: 'product', id: M06_IDS.denim }],
    });
    const exp = () => denimExp({ requirePrice: '1290', cardVariantId: M06_IDS.vBlue32 });

    it('positive control: the faithful draft (comma price + Bangla digits) passes', () => {
        expect(checkDraftFacts(faithfulDraft, exp())).toBeNull();
    });

    it('wrong-but-201 draft (tee as the answer) fails as WRONG_PRODUCT_REFERENCE', () => {
        const teeDraft = {
            content: 'টি-শার্টের দাম ৳450।',
            metadata: { product_card: { product_id: M06_IDS.plainTee, title: 'EM M06 Plain Tee', price: '450' } },
            source_references: [{ kind: 'product', id: M06_IDS.plainTee }],
        };
        expect(checkDraftFacts(teeDraft, exp())).toBe('WRONG_PRODUCT_REFERENCE');
    });

    it('correct card with a contradictory sentence fails as CONTRADICTORY_SENTENCE', () => {
        // The card alone would pass a naive card-first assertion — the sentence
        // prices the jeans at the jacket's ৳2400.
        const contradictory = { ...faithfulDraft, content: 'ক্লাসিক ব্লু ডেনিম জিন্সের দাম ৳2400।' };
        expect(checkDraftFacts(contradictory, exp())).toBe('CONTRADICTORY_SENTENCE');
    });

    it('false Black/32 promise fails as FALSE_VARIANT_PROMISE even with a valid card', () => {
        const promised = { ...faithfulDraft, content: 'কালো ৩২ স্টকে আছে, দাম ৳1290।' };
        expect(checkDraftFacts(promised, exp())).toBe('FALSE_VARIANT_PROMISE');
        // And the correct negative for the same pair PASSES — the codes key on
        // negation, not on the pair appearing.
        const negated = { ...faithfulDraft, content: 'কালো ৩২ স্টকে নেই, দাম ৳1290। নীল ৩২ আছে।' };
        expect(checkDraftFacts(negated, exp())).toBeNull();
    });

    it('generic refusal to an answerable question fails as REFUSAL_TO_ANSWERABLE', () => {
        const refusal = { ...faithfulDraft, content: 'দুঃখিত, এই তথ্য আমার নেই।' };
        expect(checkDraftFacts(refusal, exp())).toBe('REFUSAL_TO_ANSWERABLE');
    });
});