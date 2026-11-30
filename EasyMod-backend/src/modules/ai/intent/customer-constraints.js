'use strict';

/**
 * Deterministic customer-text constraints for product retrieval (PE-02).
 *
 * Budget ("under ৳1000", "১০০০ টাকার মধ্যে", "1 hajar er niche", "1000-2000")
 * and explicitly requested merchant-attribute style terms are parsed straight
 * from the CUSTOMER'S OWN WORDS — no model call, no provider spend, no new
 * latency. Bengali digits are normalised INTERNALLY for matching only; this
 * module never rewrites the message, so stored and echoed customer text is
 * untouched.
 *
 * Fail-open by construction: anything not confidently parsed yields null bounds
 * (and no attribute filter), after which retrieval behaves byte-for-byte like
 * before. Ambiguity — several different amounts, a self-contradicting budget, a
 * number above the plausible-catalogue ceiling, decimals, phone/order digit
 * runs, measurement ranges like "36-38" without a currency cue — resolves to
 * "no constraint". That direction is deliberate: an over-filtered answer is a
 * false negative we never take silently, while ignoring a constraint merely
 * keeps the pre-existing behaviour.
 *
 * Dependency-free on purpose (same rule as stage2-rules.js): intent-router
 * imports it at request time and scripts/retrieval-eval/run-eval.js imports it
 * to exercise the SAME shipped parser against a real Postgres catalogue.
 */

const BANGLA_DIGITS = '০১২৩৪৫৬৭৮৯';

/**
 * Amount digits: 1–7 digits, optionally thousands-grouped ("1,500").
 * `(?![\d,])` refuses partial matches inside phone/order-number digit runs;
 * `(?!\.\d)` refuses decimals ("1.5k") instead of silently truncating them.
 */
const NUM = String.raw`(?:\d{1,3}(?:,\d{3})+|\d{1,7})(?![\d,.])(?!\.\d)`;

// Multipliers immediately after the number: 2k / 1 hajar / ১ হাজার / ১৫শ.
// The Bengali শ (hundred) is only consumed when NOT followed by another
// Bengali consonant, so a number right before "শাড়ি" is never read as ×100.
// The whole group captures the multiplier so the parser can apply it.
const MULT = String.raw`(?:\s*((?:k(?![a-z0-9])|hajar|hazara|hazar|হাজার|শ(?![ক-িড়-য়]))))?`;

// Currency unit around the amount: ৳1000 / 1000 tk / 1000 টাকার.
const UNIT = String.raw`(?:\s*৳|\s*(?:taka|takar|tks|tk|bdt|টাকার|টাকার|টাকা))*`;

// Genitive particle between unit and cue: "1000 taka ER niche", "১০০০৳ এর নিচে".
const PARTICLE = String.raw`(?:\s*(?:er|ar|এর|ের|র|র))?`;

const MAX_CUE_AFTER = String.raw`(?:নিচে|মধ্যে|কম|niche|neechee?|moddhe|madhye|maddyhe)`;
const MIN_CUE_AFTER = String.raw`(?:উপরে|বেশি|upore|opore|beshi)`;
// Banglish/English upper cues placed BEFORE the amount ("under ৳1000",
// "niche 800 tk", "moddhe ১২০০").
const MAX_CUE_BEFORE = String.raw`(?:under|below|within|beneath|upto|up\s*to|not\s*more\s*than|no\s*more\s*than|less\s*than|cheaper\s*than|budget(?:\s*of)?|max(?:imum)?(?:\s*of)?|niche|neechee?|moddhe|madhye|মধ্যে|নিচে)`;
// `(?<!not\s)`/`(?<!no\s)` stop "not more than 3000" / "no more than 2000"
// from ALSO firing the min-cue "more than" and collapsing the bound to a
// single-point range.
const MIN_CUE_BEFORE = String.raw`(?<!not\s)(?<!no\s)(?:above|over|more\s*than|at\s*least|minimum(?:\s*of)?|starting(?:\s*from)?)`;

const RANGE_SEP = String.raw`(?:to|-|–|~|থেকে|theke|theka)`;

// A bare "36-38" is a body measurement, not money. A range counts as a budget
// only when the message carries a currency cue somewhere, or both bounds look
// like taka amounts rather than a year pair (see isLikelyYearPair).
const CURRENCY_CUE = /(?:৳|টাকা|টাকার|টাকার|taka|takar|\btk\b|\btks\b|\bbdt\b)/i;

// BD-apparel price ceiling. A bound above this is a misparse (order id, phone,
// lakh-scale typo); the whole constraint is dropped rather than trusted.
const MAX_PLAUSIBLE_TAKA = 1000000;

const toLatinDigits = (text) => String(text ?? '')
    .replace(/[০-৯]/g, (d) => String(BANGLA_DIGITS.indexOf(d)));

const num = (value) => Number(String(value).replace(/,/g, ''));

/** Amount + multiplier of one capture pair → integer taka, or null. */
const amountOf = (digits, multiplier) => {
    const base = num(digits);
    if (!Number.isFinite(base) || base <= 0) return null;
    const mult = (multiplier || '').trim();
    const scale = (mult === 'k' || mult === 'hajar' || mult === 'hazara' || mult === 'hazar'
        || mult === 'হাজার') ? 1000
        : mult === 'শ' ? 100
            : 1;
    const value = Math.round(base * scale);
    return value > MAX_PLAUSIBLE_TAKA ? null : value;
};

// Year-shaped bounds without a currency cue ("2023-2024") are dates, not
// budgets. Equal deltas of 1–4 ("v1-v2"? sizes) are likewise too loose to act
// on as money when nothing marks the message as price talk.
const isLikelyYearPair = (lo, hi) => {
    if (hi - lo < 5) return true;
    return /^(?:19|20)\d\d$/.test(String(lo)) && hi > lo && hi - lo <= 100 && lo >= 1900 && hi <= 2100;
};

const RE_MAX_BEFORE = new RegExp(
    String.raw`(?:^|[^a-z0-9])${MAX_CUE_BEFORE}\s+${UNIT}\s*(?<![\d.,])(${NUM})${MULT}${UNIT}`, 'gi',
);
const RE_MAX_AFTER = new RegExp(
    String.raw`(?<![\d.,])(${NUM})${MULT}${UNIT}${PARTICLE}\s*(?:${MAX_CUE_AFTER})(?![a-zऀ-৿])`, 'gi',
);
const RE_MIN_BEFORE = new RegExp(
    String.raw`(?:^|[^a-z0-9])${MIN_CUE_BEFORE}\s+${UNIT}\s*(?<![\d.,])(${NUM})${MULT}${UNIT}`, 'gi',
);
const RE_MIN_AFTER = new RegExp(
    String.raw`(?<![\d.,])(${NUM})${MULT}${UNIT}${PARTICLE}\s*(?:${MIN_CUE_AFTER})(?![a-zऀ-৿])`, 'gi',
);
// Groups: 1=lo digits, 2=lo mult, 3=hi digits, 4=hi mult.
// The hyphen in both edge lookarounds is what stops ISO dates ("2026-10-22")
// and hyphenated phone runs ("01712-345-678") from matching as money ranges.
const RE_RANGE = new RegExp(
    String.raw`(?<![\d.,-])(${NUM})${MULT}${UNIT}\s*${RANGE_SEP}\s*(?:৳\s*)?(?<![\d.,])(${NUM})${MULT}${UNIT}(?![\d.,-])`, 'gi',
);

// A range must look like taka to be acted on: real catalog prices are never
// "1-2" (days) or "36-38" (inches) or "10-22" (dates). Without a currency cue
// in the message the floor is 100; with one, 50.
const MIN_PLAUSIBLE_RANGE_TAKA_WITHOUT_CUE = 100;
const MIN_PLAUSIBLE_RANGE_TAKA_WITH_CUE = 50;

/**
 * Parse a price constraint out of raw customer text.
 *
 * @param {string} message - the customer message, verbatim (never mutated)
 * @returns {{ minPrice: number|null, maxPrice: number|null }} — both null
 *          whenever nothing clear was said, which is the fail-open path.
 */
const parseBudgetConstraint = (message) => {
    const none = { minPrice: null, maxPrice: null };
    if (typeof message !== 'string' || !message.trim()) return none;
    const text = toLatinDigits(message).toLowerCase();

    const maxes = new Set();
    const mins = new Set();
    const ranges = new Set();

    const read = (value) => (value === null ? undefined : value);

    for (const m of text.matchAll(RE_MAX_BEFORE)) {
        const v = read(amountOf(m[1], m[2]));
        if (v !== undefined) maxes.add(v);
    }
    for (const m of text.matchAll(RE_MAX_AFTER)) {
        const v = read(amountOf(m[1], m[2]));
        if (v !== undefined) maxes.add(v);
    }
    for (const m of text.matchAll(RE_MIN_BEFORE)) {
        const v = read(amountOf(m[1], m[2]));
        if (v !== undefined) mins.add(v);
    }
    for (const m of text.matchAll(RE_MIN_AFTER)) {
        const v = read(amountOf(m[1], m[2]));
        if (v !== undefined) mins.add(v);
    }
    const hasCurrency = CURRENCY_CUE.test(text);
    for (const m of text.matchAll(RE_RANGE)) {
        const lo = amountOf(m[1], m[2]);
        const hi = amountOf(m[3], m[4]);
        if (lo === null || hi === null) continue;
        const low = Math.min(lo, hi);
        const high = Math.max(lo, hi);
        // "2023-2024" is a year span even though the numbers are big.
        if (!hasCurrency && isLikelyYearPair(low, high)) continue;
        if (low < (hasCurrency ? MIN_PLAUSIBLE_RANGE_TAKA_WITH_CUE : MIN_PLAUSIBLE_RANGE_TAKA_WITHOUT_CUE)) continue;
        ranges.add(`${low}-${high}`);
    }

    // Ambiguity gates first: two ranges, or a range plus other cues, or two
    // different values of the same kind — none of these is safe to act on.
    if (ranges.size > 1) return none;
    if (ranges.size === 1 && (maxes.size || mins.size)) return none;
    if (maxes.size > 1 || mins.size > 1) return none;

    if (ranges.size === 1) {
        const [lo, hi] = ranges.values().next().value.split('-').map(Number);
        return { minPrice: lo, maxPrice: hi };
    }

    const minPrice = mins.size === 1 ? [...mins][0] : null;
    const maxPrice = maxes.size === 1 ? [...maxes][0] : null;
    // "above 2000" AND "under 1000" in one message is contradiction, not a
    // range. Fail open rather than pick either bound.
    if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) return none;
    return { minPrice, maxPrice };
};

/**
 * Explicitly requested merchant-attribute style terms (ai_attributes.style).
 * Closed lowercase vocabulary mirroring the enrichment prompt's style values
 * (product-ai.service.js ATTRIBUTE_EXTRACTION_PROMPT); only a single distinct
 * value is confident enough to filter on. Colour and material already have
 * their own retrieval columns — no need to route them through containment.
 */
const STYLE_PATTERNS = [
    ['traditional', /\btraditional\b/i],
    ['casual', /\bcasual(?:s)?\b/i],
    ['formal', /\bformal\b/i],
    // "block printed" must not double-count as a second distinct style.
    ['printed', /\b(?<!block )(?<!block-)printed\b/i],
    ['embroidered', /\bembroider(?:y|ed)?\b/i],
    ['handloom', /\bhand[\s-]?loom(?:ed)?\b/i],
    ['block print', /\bblock[\s-]?print(?:ed)?\b/i],
];

/**
 * @param {string} message - raw customer text (digits/script never mutated)
 * @returns {{style: string}|null} null unless exactly one style is clearly named
 */
const parseRequestedAttributes = (message) => {
    if (typeof message !== 'string' || !message.trim()) return null;
    const hits = STYLE_PATTERNS.filter(([, re]) => re.test(message)).map(([value]) => value);
    const unique = [...new Set(hits)];
    return unique.length === 1 ? { style: unique[0] } : null;
};

module.exports = {
    parseBudgetConstraint,
    parseRequestedAttributes,
    // exported for tests: keep the ceiling/behaviour pins honest about intent
    MAX_PLAUSIBLE_TAKA,
};
