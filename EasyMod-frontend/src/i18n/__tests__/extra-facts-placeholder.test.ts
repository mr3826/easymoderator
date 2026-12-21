import { describe, expect, it } from 'vitest';
import enApp from '../locales/en.json';
import bnApp from '../locales/bn.json';
import { combineLocale } from '../combineLocale';
import enPublic from '../locales/public/en.json';
import bnPublic from '../locales/public/bn.json';

/**
 * Mission line (EasyModerator-Business-and-Chat-Settings-Agent.md §3B):
 * "Remove tone/setup instructions from extra-facts placeholder copy without
 * rewriting saved content." The extra-facts textarea (BusinessInfoForm +
 * business-faq ProfileTab) must invite shop FACTS only — the old copy asked
 * for "tone guidance … EasyModerator should use in replies", i.e. tone/setup
 * instructions. Saved data and every other key are untouched; this pins the
 * placeholder strings themselves.
 */
const KEY = 'manageShop.businessInfo.additionalInfoPlaceholder';

const en = combineLocale(enApp, enPublic);
const bn = combineLocale(bnApp, bnPublic);

const read = (locale: unknown): string =>
  KEY.split('.').reduce<any>((o, k) => (o == null ? o : o[k]), locale);

const TONE_OR_SETUP_PATTERNS: Array<[string, RegExp]> = [
  ['tone', /\btone\b/i],
  ['tone guidance', /tone\s+guidance/i],
  ['reply-like instruction', /repl(?:y|ies)\s+like/i],
  ['bot-usage instruction', /should\s+use\s+in\s+repl/i],
];

describe('extra-facts placeholder copy (mission §3B)', () => {
  it('EN placeholder is the facts-only copy', () => {
    expect(read(en)).toBe('e.g. products, prices, delivery times, return and warranty policies.');
  });

  it('BN placeholder is the facts-only copy', () => {
    expect(read(bn)).toBe('যেমন: পণ্য, দাম, ডেলিভারির সময়, রিটার্ন ও ওয়ারেন্টির নিয়ম।');
  });

  it.each(['en', 'bn'] as const)('%s placeholder contains no tone/setup instruction wording', (name) => {
    const value = read(name === 'en' ? en : bn);
    expect(typeof value).toBe('string');
    for (const [label, pattern] of TONE_OR_SETUP_PATTERNS) {
      expect(value, `placeholder must not contain ${label}: ${value}`).not.toMatch(pattern);
    }
  });

  it.each([
    ['en', ['products', 'prices', 'delivery', 'polic']],
    ['bn', ['পণ্য', 'দাম', 'ডেলিভারি', 'নিয়ম']],
  ] as const)('%s placeholder positively invites facts', (name, expected) => {
    const value = read(name === 'en' ? en : bn);
    for (const fragment of expected) {
      expect(value, `placeholder must mention ${fragment}: ${value}`).toContain(fragment);
    }
  });
});
