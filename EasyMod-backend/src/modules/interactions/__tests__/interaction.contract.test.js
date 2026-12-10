'use strict';

/**
 * Interaction contract registry — Batch 1b PRODUCT_SELECTION extension tests.
 *
 * Two goals, both security-bearing:
 *  1. PRODUCT_SELECTION options render POSITIONALLY from row data
 *     (select:1..select:N, ≤20-char dynamic titles, ≤13 slots, closed-registry
 *     read-op pass-through) — the §2.1.1 escape hatch;
 *  2. EVERYTHING PRE-BATCH-1b is byte-identical: legacy kind option snapshots,
 *     parsePayload rejecting every previously-rejected shape, payload limits.
 */

process.env.NODE_ENV = 'test';

const contract = require('../interaction.contract');

const U = '44444444-4444-4444-4444-444444444444';

// ── Frozen snapshots of the ORIGINAL (Pilot+ P+02) option rendering ──────────
// These were captured from interaction.contract.js BEFORE Batch 1b and must not
// move: any drift here means the legacy kinds changed under their users.
const LEGACY_SNAPSHOTS = {
    CLARIFY_NEEDS: {
        bn: [
            { option_id: 'delivery.info', operation_id: 'delivery.info', title: 'ডেলিভারি তথ্য' },
            { option_id: 'support.human', operation_id: 'support.human', title: 'মানুষকে দিন' },
        ],
        en: [
            { option_id: 'delivery.info', operation_id: 'delivery.info', title: 'Delivery info' },
            { option_id: 'support.human', operation_id: 'support.human', title: 'Talk to a person' },
        ],
    },
    CHECKOUT_DECISION: {
        bn_unbound: [
            { option_id: 'checkout.review', operation_id: 'checkout.review', title: 'আবার দেখুন' },
            { option_id: 'checkout.change', operation_id: 'checkout.change', title: 'পরিবর্তন' },
            { option_id: 'checkout.cancel', operation_id: 'checkout.cancel', title: 'বাতিল করুন' },
        ],
        // interaction/1.1.0 (mission 2026-12-10): confirm title made explicit
        // ("অর্ডার নিশ্চিত করুন"); review/change/cancel byte-identical. Deliberate
        // amendment — persisted rows keep their authoring-time snapshots, op keys
        // stable, so deployed SENT rows stay resolvable.
        bn_bound: [
            { option_id: 'checkout.review', operation_id: 'checkout.review', title: 'আবার দেখুন' },
            { option_id: 'checkout.change', operation_id: 'checkout.change', title: 'পরিবর্তন' },
            { option_id: 'checkout.cancel', operation_id: 'checkout.cancel', title: 'বাতিল করুন' },
            { option_id: 'checkout.confirm', operation_id: 'checkout.confirm', title: 'অর্ডার নিশ্চিত করুন' },
        ],
        en_unbound: [
            { option_id: 'checkout.review', operation_id: 'checkout.review', title: 'Review order' },
            { option_id: 'checkout.change', operation_id: 'checkout.change', title: 'Change something' },
            { option_id: 'checkout.cancel', operation_id: 'checkout.cancel', title: 'Cancel checkout' },
        ],
        en_bound: [
            { option_id: 'checkout.review', operation_id: 'checkout.review', title: 'Review order' },
            { option_id: 'checkout.change', operation_id: 'checkout.change', title: 'Change something' },
            { option_id: 'checkout.cancel', operation_id: 'checkout.cancel', title: 'Cancel checkout' },
            { option_id: 'checkout.confirm', operation_id: 'checkout.confirm', title: 'Confirm order' },
        ],
    },
    HUMAN_SUPPORT: {
        bn: [
            { option_id: 'support.wait', operation_id: 'support.wait', title: 'অপেক্ষা করব' },
            { option_id: 'support.continue', operation_id: 'support.continue', title: 'AI-এর সাথেই' },
        ],
        en: [
            { option_id: 'support.wait', operation_id: 'support.wait', title: 'Wait for a person' },
            { option_id: 'support.continue', operation_id: 'support.continue', title: 'Continue now' },
        ],
    },
    CHECKOUT_RESUME: {
        bn: [
            { option_id: 'checkout.resume', operation_id: 'checkout.resume', title: 'অর্ডার চালান' },
            { option_id: 'checkout.later', operation_id: 'checkout.later', title: 'পরে করব' },
        ],
        en: [
            { option_id: 'checkout.resume', operation_id: 'checkout.resume', title: 'Continue order' },
            { option_id: 'checkout.later', operation_id: 'checkout.later', title: 'Later' },
        ],
    },
};

describe('legacy kinds — byte-identical rendering after Batch 1b', () => {
    test('all four original kinds render exactly the Pilot+ snapshot in both languages, with and without a bound session', () => {
        // rows is passed on purpose — non-PRODUCT_SELECTION kinds must ignore it entirely.
        const rows = [{ product_id: 'x', title: 'IGNORED' }, { option_id: 'select:1' }];
        expect(contract.optionsForKind('CLARIFY_NEEDS', 'bn', { rows })).toEqual(LEGACY_SNAPSHOTS.CLARIFY_NEEDS.bn);
        expect(contract.optionsForKind('CLARIFY_NEEDS', 'en', { rows })).toEqual(LEGACY_SNAPSHOTS.CLARIFY_NEEDS.en);
        expect(contract.optionsForKind('CHECKOUT_DECISION', 'bn')).toEqual(LEGACY_SNAPSHOTS.CHECKOUT_DECISION.bn_unbound);
        expect(contract.optionsForKind('CHECKOUT_DECISION', 'bn', { boundSession: true })).toEqual(LEGACY_SNAPSHOTS.CHECKOUT_DECISION.bn_bound);
        expect(contract.optionsForKind('CHECKOUT_DECISION', 'en')).toEqual(LEGACY_SNAPSHOTS.CHECKOUT_DECISION.en_unbound);
        expect(contract.optionsForKind('CHECKOUT_DECISION', 'en', { boundSession: true })).toEqual(LEGACY_SNAPSHOTS.CHECKOUT_DECISION.en_bound);
        expect(contract.optionsForKind('HUMAN_SUPPORT', 'bn', { rows })).toEqual(LEGACY_SNAPSHOTS.HUMAN_SUPPORT.bn);
        expect(contract.optionsForKind('HUMAN_SUPPORT', 'en', { rows })).toEqual(LEGACY_SNAPSHOTS.HUMAN_SUPPORT.en);
        expect(contract.optionsForKind('CHECKOUT_RESUME', 'bn', { rows })).toEqual(LEGACY_SNAPSHOTS.CHECKOUT_RESUME.bn);
        expect(contract.optionsForKind('CHECKOUT_RESUME', 'en', { rows })).toEqual(LEGACY_SNAPSHOTS.CHECKOUT_RESUME.en);
        // unknown kind stays empty, like before
        expect(contract.optionsForKind('NOT_A_KIND', 'bn')).toEqual([]);
    });

    test('titleFor keeps registry titles for legacy ops and now also the select family', () => {
        expect(contract.titleFor('checkout.confirm', 'en')).toBe('Confirm order');
        expect(contract.titleFor('select:1', 'en')).toBe('Product 1');
        expect(contract.titleFor('select:12', 'bn')).toBe('পণ্য ১২');
        expect(contract.titleFor('select:14', 'en')).toBeNull();   // outside the family
        expect(contract.titleFor('made.up', 'en')).toBeNull();
    });
});

describe('parsePayload — select:N is valid, every forged shape is not', () => {
    test.each(Object.keys(contract.OPERATIONS))('round-trips registered operation %s', (operationId) => {
        const payload = contract.buildPayload(U, operationId);
        expect(payload.startsWith('p1:' + U + ':')).toBe(true);
        expect(contract.parsePayload(payload)).toEqual({ interactionId: U, optionId: operationId });
    });

    test('select:1..select:13 parse; select:14 and select:0 do not', () => {
        expect(contract.parsePayload(`p1:${U}:select:1`)).toEqual({ interactionId: U, optionId: 'select:1' });
        expect(contract.parsePayload(`p1:${U}:select:13`)).toEqual({ interactionId: U, optionId: 'select:13' });
        expect(contract.parsePayload(`p1:${U}:select:14`)).toBeNull();
        expect(contract.parsePayload(`p1:${U}:select:0`)).toBeNull();
        expect(contract.parsePayload(`p1:${U}:select:99`)).toBeNull();
    });

    test('legacy + Batch 1b rejections stay rejected', () => {
        expect(contract.parsePayload('pay now')).toBeNull();
        expect(contract.parsePayload(null)).toBeNull();
        expect(contract.parsePayload(undefined)).toBeNull();
        expect(contract.parsePayload(42)).toBeNull();
        expect(contract.parsePayload('')).toBeNull();
        expect(contract.parsePayload(':')).toBeNull();
        expect(contract.parsePayload(`p1:${U}:not.an.operation`)).toBeNull();
        expect(contract.parsePayload('p1:not-a-uuid:checkout.confirm')).toBeNull();
        expect(contract.parsePayload('p1:not-a-uuid:select:1')).toBeNull();
        expect(contract.parsePayload('p2:' + U + ':select:1')).toBeNull();
        expect(contract.parsePayload(`p1:${U}`)).toBeNull();
        expect(contract.parsePayload(`p1:${U}:`)).toBeNull();          // empty option
        expect(contract.parsePayload('p1::select:1')).toBeNull();       // empty id
        expect(contract.parsePayload(`p1:${U}:select:1:junk`)).toBeNull(); // 4-part, not a registered id
        expect(contract.parsePayload(`p1:${U}:checkout.confirm:extra`)).toBeNull();
        expect(contract.parsePayload(`P1:${U}:select:1`)).toBeNull();    // case-sensitive prefix
    });

    test('payload stays within Meta MAX_PAYLOAD_CHARS for every operation', () => {
        for (const operationId of Object.keys(contract.OPERATIONS)) {
            expect(contract.buildPayload(U, operationId).length)
                .toBeLessThanOrEqual(contract.MAX_PAYLOAD_CHARS);
        }
    });
});

describe('PRODUCT_SELECTION registry', () => {
    test('kind is registered with a 30-minute TTL and the 13-slot + 2-read-op family', () => {
        expect(contract.KINDS.PRODUCT_SELECTION).toBe('PRODUCT_SELECTION');
        expect(contract.TTL_MS.PRODUCT_SELECTION).toBe(30 * 60 * 1000);
        const ids = contract.KIND_OPERATIONS[contract.KINDS.PRODUCT_SELECTION];
        expect(ids).toHaveLength(15); // select:1..13 + product.info + variant.info
        for (let n = 1; n <= 13; n += 1) {
            expect(ids).toContain(`select:${n}`);
            expect(contract.OPERATIONS[`select:${n}`].kind).toBe('PRODUCT_SELECTION');
        }
        expect(ids).toContain('product.info');
        expect(ids).toContain('variant.info');
    });

    test('every select-family title respects the 20-char cap in both languages', () => {
        for (let n = 1; n <= 13; n += 1) {
            for (const lang of ['bn', 'en']) {
                const title = contract.titleFor(`select:${n}`, lang);
                expect(title).toBeTruthy();
                expect(title.length).toBeLessThanOrEqual(contract.MAX_TITLE_CHARS);
            }
        }
    });

    test('optionsForKind renders catalog rows positionally as select:1..select:N', () => {
        const rows = [
            { product_id: 'p-1', title: 'Lawn Two Piece' },
            { product_id: 'p-2', variant_id: 'v-9', title: 'Jamdani (Red)' },
            { quantity: 3, title: '3 pieces' },
        ];
        const opts = contract.optionsForKind('PRODUCT_SELECTION', 'bn', { rows });
        expect(opts.map((o) => o.option_id)).toEqual(['select:1', 'select:2', 'select:3']);
        expect(opts.map((o) => o.title)).toEqual(['Lawn Two Piece', 'Jamdani (Red)', '3 pieces']);
        // bound catalog data travels ON the row option as DATA (never authority)
        expect(opts[0].product_id).toBe('p-1');
        expect(opts[1].variant_id).toBe('v-9');
        expect(opts[2].quantity).toBe(3);
        expect(contract.validateOptions(opts)).toBe(true);
    });

    test('dynamic titles are truncated to the Meta 20-char cap', () => {
        const opts = contract.optionsForKind('PRODUCT_SELECTION', 'bn', {
            rows: [{ product_id: 'p-1', title: 'EXTRA LONG HANDLOOM JAMDANI TWO PIECE WITH BLOUSE' }],
        });
        expect(opts[0].title).toHaveLength(contract.MAX_TITLE_CHARS);
        expect(opts[0].title).toBe('EXTRA LONG HANDLOOM '.slice(0, 20));
    });

    test('at most MAX_QUICK_REPLIES (13) slots; unbounded catalog input cannot leak', () => {
        const rows = Array.from({ length: 25 }, (_, i) => ({ product_id: `p-${i}`, title: `Item ${i + 1}` }));
        const opts = contract.optionsForKind('PRODUCT_SELECTION', 'en', { rows });
        expect(opts).toHaveLength(contract.MAX_QUICK_REPLIES);
        expect(opts[opts.length - 1].option_id).toBe('select:13');
    });

    test('registry read ops pass through, caller-invented operation ids never do', () => {
        const opts = contract.optionsForKind('PRODUCT_SELECTION', 'en', {
            rows: [
                { product_id: 'p-1', title: 'Lawn' },
                { option_id: 'product.info' },
                { option_id: 'variant.info', title: 'Sizes' },
                { option_id: 'checkout.confirm' },   // wrong kind — must be dropped
                { option_id: 'made.up.op' },         // not in registry — must be dropped
            ],
        });
        expect(opts.map((o) => o.option_id)).toEqual(['select:1', 'product.info', 'variant.info']);
        expect(opts[1].title).toBe('Product info'); // registry title fallback
        expect(opts[2].title).toBe('Sizes');        // caller title override ≤20
        expect(contract.validateOptions(opts)).toBe(true);
    });

    test('slot-less / empty catalog input renders nothing and fails validation', () => {
        expect(contract.optionsForKind('PRODUCT_SELECTION', 'bn', { rows: [] })).toEqual([]);
        expect(contract.optionsForKind('PRODUCT_SELECTION', 'bn', {})).toEqual([]);
        expect(contract.optionsForKind('PRODUCT_SELECTION', 'bn', { rows: [{ title: 'no binding' }] })).toEqual([]);
        expect(contract.optionsForKind('PRODUCT_SELECTION', 'bn', { rows: [{ product_id: 'p-1', title: '   ' }] })).toEqual([]);
    });

    test('isSelectOperation accepts only the positional family', () => {
        for (let n = 1; n <= 13; n += 1) expect(contract.isSelectOperation(`select:${n}`)).toBe(true);
        expect(contract.isSelectOperation('product.info')).toBe(false);
        expect(contract.isSelectOperation('checkout.confirm')).toBe(false);
        expect(contract.isSelectOperation('select:14')).toBe(false);
        expect(contract.isSelectOperation('select:0')).toBe(false);
        expect(contract.isSelectOperation(null)).toBe(false);
    });
});

describe('contextual-commerce §9 — state-appropriate CHECKOUT_DECISION', () => {
    test('the verified summary keeps its EXACT legacy four, in order (default confirmEligible)', () => {
        expect(contract.optionsForKind('CHECKOUT_DECISION', 'bn', { boundSession: true })
            .map((o) => o.option_id))
            .toEqual(['checkout.review', 'checkout.change', 'checkout.cancel', 'checkout.confirm']);
    });

    test('an INCOMPLETE checkout offers Checkout/Add-another/Change/Cancel — never Confirm or Review', () => {
        expect(contract.optionsForKind('CHECKOUT_DECISION', 'bn', { boundSession: true, confirmEligible: false })
            .map((o) => o.option_id))
            .toEqual(['checkout.continue', 'checkout.add_more', 'checkout.change', 'checkout.cancel']);
    });

    test('checkout.add_more renders ONLY on an incomplete checkout, never at the verified summary', () => {
        const summary = contract.optionsForKind('CHECKOUT_DECISION', 'bn', { boundSession: true })
            .map((o) => o.option_id);
        expect(summary).not.toContain('checkout.add_more');
        const incomplete = contract.optionsForKind('CHECKOUT_DECISION', 'bn', { boundSession: true, confirmEligible: false });
        expect(incomplete.map((o) => o.option_id)).toContain('checkout.add_more');
        for (const opt of incomplete) {
            expect(opt.title.length).toBeLessThanOrEqual(contract.MAX_TITLE_CHARS);
        }
        expect(contract.validateOptions(incomplete)).toBe(true);
    });

    test('add_more payload round-trips; forged sibling keys still rejected', () => {
        expect(contract.parsePayload(contract.buildPayload(U, 'checkout.add_more')))
            .toEqual({ interactionId: U, optionId: 'checkout.add_more' });
        expect(contract.parsePayload(`p1:${U}:checkout.addmore`)).toBeNull();
        expect(contract.parsePayload(`p1:${U}:checkout.add_more:junk`)).toBeNull();
    });

    test('Checkout titles stay inside the Meta 20-char cap and the payload parses as a registered op', () => {
        expect(contract.titleFor('checkout.continue', 'bn')).toBe('চেকআউট করুন');
        expect(contract.titleFor('checkout.continue', 'en')).toBe('Checkout');
        expect(contract.titleFor('checkout.add_more', 'bn')).toBe('আরও পণ্য যোগ করুন');
        expect(contract.titleFor('checkout.add_more', 'en')).toBe('Add another product');
        const id = '44444444-4444-4444-4444-444444444444';
        expect(contract.parsePayload(contract.buildPayload(id, 'checkout.continue')))
            .toEqual({ interactionId: id, optionId: 'checkout.continue' });
        expect(contract.validateOptions(
            contract.optionsForKind('CHECKOUT_DECISION', 'en', { boundSession: true, confirmEligible: false }),
        )).toBe(true);
    });
});
