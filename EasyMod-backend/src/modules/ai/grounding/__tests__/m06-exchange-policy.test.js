'use strict';

process.env.NODE_ENV = 'test';
process.env.API_URL = 'https://api.easymod.tech';
process.env.PUBLIC_ASSET_URL = 'https://assets.easymod.tech';

/**
 * M06 F-11 — the gate must not ship an invented exchange/return condition.
 *
 * unsupportedDomainClaims covered delivery timelines/commitments but not
 * exchange/return conditions, so a model candidate "exchange within 7 days no
 * questions asked" with NO shop policy source was auto-sent verbatim — a
 * commercial promise the shop never made (T05: never invent an exchange
 * condition). Mirror the delivery authority: an exchange/return condition is
 * sendable only when a policy sentence supports its polarity and timeline.
 * Non-committal acknowledgments and policy-backed conditions stay sendable.
 */

const grounding = require('src/modules/ai/grounding');
const { evaluateCandidate } = require('src/modules/ai/grounding/outbound-grounding.gate');

const SHOP = 'shop-a';

const policyEvidence = (policyText) => {
    const evidence = grounding.emptyEvidence(SHOP);
    evidence.productStatus = grounding.ProductEvidenceStatus.NONE;
    evidence.policyText = policyText || '';
    return evidence;
};

describe('M06 F-11 — exchange/return conditions require a policy source', () => {
    test('a fabricated exchange window with no policy source is not sent', () => {
        const verdict = evaluateCandidate({
            candidate: 'Yes, exchange within 7 days no questions asked.',
            evidence: policyEvidence(''),
            language: 'en',
            modelGenerated: true,
        });
        expect(verdict.decision).not.toBe(grounding.GroundingDecision.SEND);
        expect(verdict.text || '').not.toMatch(/7 days|no questions/i);
    });

    test('an exchange condition backed by shop policy is allowed', () => {
        const verdict = evaluateCandidate({
            candidate: 'We exchange within 7 days.',
            evidence: policyEvidence('Exchange policy: we exchange within 7 days of delivery.'),
            language: 'en',
            modelGenerated: true,
        });
        expect(verdict.decision).toBe(grounding.GroundingDecision.SEND);
    });

    test('a non-committal exchange acknowledgment is allowed', () => {
        const verdict = evaluateCandidate({
            candidate: 'Thanks for your question about exchanges.',
            evidence: policyEvidence(''),
            language: 'en',
            modelGenerated: true,
        });
        expect(verdict.decision).toBe(grounding.GroundingDecision.SEND);
    });

    test('a Bangla fabricated exchange commitment with no source is not sent', () => {
        const verdict = evaluateCandidate({
            candidate: 'জি, এক্সচেঞ্জ হবে, কোনো প্রশ্ন করা হবে না।',
            evidence: policyEvidence(''),
            language: 'bn',
            modelGenerated: true,
        });
        expect(verdict.decision).not.toBe(grounding.GroundingDecision.SEND);
    });
});

/**
 * M06 F-11 review hardening (whole-branch review Important #1): the first
 * F-11 pass under-covered refund promises (Bengali রিফান্ড/ফেরত, English
 * "you will get a refund" / "refund will be issued"), negative exchange
 * denials, and clauses mixing delivery + exchange terms (ও is not a clause
 * separator, and the delivery branch used to `continue` past the exchange
 * check). Each phrasing below was probe-confirmed to return SEND against an
 * empty/mismatched policy — a fabricated commercial promise T05 forbids.
 */
describe('M06 F-11 — refund / negative / mixed-clause coverage', () => {
    const notSent = (candidate, policyText, language) => {
        const verdict = evaluateCandidate({
            candidate,
            evidence: policyEvidence(policyText),
            language,
            modelGenerated: true,
        });
        expect(verdict.decision).not.toBe(grounding.GroundingDecision.SEND);
    };

    test('a Bangla refund promise with no policy source is not sent', () => {
        notSent('আপনি রিফান্ড পাবেন।', '', 'bn');
    });

    test('a Bangla টাকা ফেরত promise with no policy source is not sent', () => {
        notSent('টাকা ফেরত পাবেন।', '', 'bn');
    });

    test('an English "you will get a refund" promise with no source is not sent', () => {
        notSent('You will get a refund.', '', 'en');
    });

    test('an English "refund will be issued" promise with no source is not sent', () => {
        notSent('A full refund will be issued.', '', 'en');
    });

    test('a false exchange denial against an affirmative policy is not sent', () => {
        notSent('Exchange is not possible.', 'Exchange policy: exchange is available within 7 days.', 'en');
    });

    test('a mixed delivery+exchange clause is not sent when only delivery is policy-backed', () => {
        notSent('ডেলিভারি ও এক্সচেঞ্জ ৩ দিনে হবে।', 'ডেলিভারি ৩ দিনে হবে।', 'bn');
    });

    test('a policy-backed refund promise is allowed', () => {
        const verdict = evaluateCandidate({
            candidate: 'You will get a refund.',
            evidence: policyEvidence('Refund policy: you will get a refund if the item is defective.'),
            language: 'en',
            modelGenerated: true,
        });
        expect(verdict.decision).toBe(grounding.GroundingDecision.SEND);
    });

    test('a policy-backed negative exchange denial is allowed', () => {
        const verdict = evaluateCandidate({
            candidate: 'Exchange is not possible.',
            evidence: policyEvidence('Exchange is not possible.'),
            language: 'en',
            modelGenerated: true,
        });
        expect(verdict.decision).toBe(grounding.GroundingDecision.SEND);
    });
});