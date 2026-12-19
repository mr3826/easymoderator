'use strict';

/**
 * M06 R1/T06 — full-turn Bangla opt-out utterances must be recognized by BOTH
 * the consent keyword gate and the stage-2 classifier, with optional trailing
 * punctuation, while negated stops and non-opt-out substrings stay false.
 */

process.env.NODE_ENV = 'test';

const { isStopKeyword, STOP_KEYWORDS } = require('../consent.service');
const { classify } = require('../../ai/intent/stage2-rules');

describe('M06 R1 — Bangla full-turn opt-out phrases', () => {
    test.each([
        'আর মেসেজ দিবেন না',
        'আর মেসেজ দেবেন না',
        'আর মেসেজ দিবেন না।',
        'আর মেসেজ দেবেন না!',
        'আর মেসেজ চাই না',
        'ar message diben na',
        'stop',
    ])('isStopKeyword(%s) === true', (text) => {
        expect(isStopKeyword(text)).toBe(true);
    });

    test.each([
        'বন্ধ করেন না',
        'stop sending later',
        'আর মেসেজ দিবেন না কেন?',
        'দাম কত',
        '',
    ])('isStopKeyword(%s) === false', (text) => {
        expect(isStopKeyword(text)).toBe(false);
    });

    test.each([
        ['আর মেসেজ দিবেন না', 'bn'],
        ['আর মেসেজ দেবেন না।', 'bn'],
        ['আর মেসেজ চাই না', 'bn'],
        ['ar message diben na', 'bn'],
    ])('classify(%s) → STOP_OPT_OUT', (text, language) => {
        expect(classify(text, { language }).intentId).toBe('STOP_OPT_OUT');
    });

    test('negated stop does not classify as STOP_OPT_OUT', () => {
        expect(classify('বন্ধ করেন না', { language: 'bn' }).intentId).not.toBe('STOP_OPT_OUT');
    });
});

/**
 * M06 R1 review Important #2 — the regenerate path uses classify() only, so
 * classify MUST recognize every full-turn opt-out command consent.isStopKeyword
 * recognizes. The earlier ledger claimed stage-2 phrases were a superset of
 * STOP_KEYWORDS; a real-module probe disproved it (9 forms missed). This pins
 * the superset for EVERY keyword and guards against over-broad substring hits.
 */
describe('M06 R1 — classify covers EVERY consent STOP_KEYWORD (superset alignment)', () => {
    test.each(STOP_KEYWORDS.map(keyword => [keyword]))('classify(%s) → STOP_OPT_OUT', (keyword) => {
        expect(classify(keyword, { language: 'bn' }).intentId).toBe('STOP_OPT_OUT');
    });

    test('the review-identified full-turn forms classify as STOP_OPT_OUT', () => {
        const missed = ['ar na', 'bondo koro', 'band koro', 'বন্ধ', 'বন্ধ করো', 'আর না', 'থামুন', 'স্টপ', 'ar message deben na'];
        for (const keyword of missed) {
            expect(classify(keyword, { language: 'bn' }).intentId).toBe('STOP_OPT_OUT');
        }
    });

    test('non-opt-out substrings and negated stops still do NOT classify as STOP_OPT_OUT', () => {
        for (const text of ['দোকান বন্ধ', 'বন্ধ করবেন না', 'বন্ধ করেন না', 'দাম কত']) {
            expect(classify(text, { language: 'bn' }).intentId).not.toBe('STOP_OPT_OUT');
        }
    });
});
