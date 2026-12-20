'use strict';

/**
 * M06 §8 bounded production draft-lifecycle proof — runs INSIDE the backend
 * container during a guarded seed dispatch (run_m06_proof=true), against the
 * merchant's own authenticated HTTP surface. Non-Meta webchat only. It never
 * sends, never touches Meta, never flips flags or modes, and never prints a
 * token, password, message body, or customer record — only leg names, HTTP
 * statuses, machine codes, and counts.
 *
 * Legs (each proven through real routes on the deployed binary):
 *  inbox_read                authenticated inbox list answers 200
 *  fixture_setup             run-owned synthetic customer + webchat conversation
 *  regenerate_draft_ready    POST /drafts/regenerate → 201, DRAFT_READY,
 *                            provider_message_id null, delivered false
 *  regenerate_product_facts  the NAMED-product replacement draft stays faithful
 *                            to live shop evidence (SKU/price/references, no
 *                            decoy figures) — M06 verification addendum §4
 *  regenerate_attribute_facts the unnamed-attribute follow-up replacement draft
 *                            answers the color truth (only real colors, no
 *                            false availability promise)
 *  stale_approve_409_code    newer inbound, then approve the stale draft →
 *                            409 with machine code DRAFT_SUPERSEDED (the M06 fix;
 *                            M05 returned INTERNAL_ERROR here)
 *  dismissal_persisted       draft row now DISMISSED + held_reason
 *                            newer_customer_message, still provider_message_id null
 *  takeover_held             fresh draft then PATCH {hitl:true} → candidate HELD
 *
 * Cleanup is part of the RESULT (verification addendum §2): fixture cleanup is
 * awaited exactly once from a real finally path AFTER the legs (and after any
 * unexpected throw), ownership must be PROVEN before any destructive delete,
 * a failed/unverified cleanup — or any residual run-owned row — prevents the
 * PASS marker and a nonzero CLI exit. The original proof failure and any
 * cleanup failure are both preserved. Authentication teardown (logout +
 * connection close) is a SEPARATE concern, done only in the standalone runner.
 *
 * Dependency injection: { token | authHeaders, fetchImpl, db, marker } — unit
 * tests pass fakes; the standalone runner passes a real web session (cookies +
 * CSRF) and the container models.
 *
 * If the model/provider boundary cannot ground a draft (503 / generation
 * unavailable) the dependent legs are reported UNVERIFIED — never as a pass,
 * and never as a release-regression FAIL.
 */

const API = process.env.PILOT_VERIFY_API_URL || process.env.API_URL || 'https://api.easymod.tech';
const APP_URL = process.env.APP_URL || 'https://app.easymod.tech';

// The isolated review-shop fixture the proof is allowed to assert against:
// one known SKU plus one decoy. Never a live merchant catalog.
const FIXTURE_SKU = 'META-JEANS-003';
const DECOY_SKU = 'META-SHIRT-004';
// The size the unnamed follow-up asks about; the answer must state a real
// in-stock color for exactly this size to satisfy the attribute leg.
const ATTRIBUTE_SIZE = '32';

function line(text) { process.stdout.write(`${text}\n`); }

const shortCode = (error) => String((error && (error.code || error.name || error.message)) || 'error')
    .replace(/[^A-Za-z0-9_:.\-]/g, '')
    .slice(0, 40);

// Bengali digits normalize to ASCII and thousand-separators drop, so a fact
// assertion compares values, not display formatting (৳1,290 ≡ ১২৯০ ≡ 1290).
const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
const normalizeFacts = (value) => String(value)
    .replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)))
    .replace(/(\d),(\d{3})/g, '$1$2');

/** ৳-figures asserted in visible text (≥3 digits — sizes are 2). Optional
 * decimals are captured so a fractional price is compared by value, never by
 * a rounded stand-in. */
const priceFigures = (content) => {
    const text = normalizeFacts(content || '');
    const found = [];
    for (const re of [
        /৳\s?(\d{3,7}(?:\.\d{1,2})?)(?!\d)/g,
        /(?:দাম|price|টাকা|টাকার?)\D{0,8}?(\d{3,7}(?:\.\d{1,2})?)(?!\d)/gi,
    ]) {
        let m;
        for ((m = re.exec(text)); m; m = re.exec(text)) found.push(m[1]);
    }
    return found;
};

/** Canonical numeric spelling of an amount: '1290.00' → '1290', 1290.50 →
 * '1290.5'. VALUE normalization only — this NEVER rounds, so a fractional
 * price cannot acquire a false integer alias. */
const canonicalAmount = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? String(n) : String(value == null ? '' : value).trim();
};

// Supported color spellings (EN + BN) → canonical token. Names are matched
// anywhere (Bengali inflects: নীলে/নীলটি keep নীল as a prefix); English needs
// word boundaries so 'brand' never reads as 'র‍্যান্ড' style noise.
const COLOR_LEXICON = [
    ['blue', /\bblue\b|নীল/i],
    ['black', /\bblack\b|কালো|কাল্লা/i],
    ['red', /\bred\b|লাল/i],
    ['white', /\bwhite\b|সাদা/i],
    ['grey', /\bgr[ae]y\b|ছাই|ধূসর/i],
    ['green', /\bgreen\b|সবুজ/i],
    ['yellow', /\byellow\b|হলুদ/i],
];
const canonicalColor = (value) => {
    const text = normalizeFacts(value == null ? '' : String(value));
    for (const [canon, re] of COLOR_LEXICON) if (re.test(text)) return canon;
    return null;
};

/** Product ids the draft itself claims as evidence (card + source references). */
const referencedProductIds = (draft) => {
    const ids = new Set();
    const refs = draft?.source_references || draft?.metadata?.source_references
        || draft?.sourceReferences || [];
    for (const ref of (Array.isArray(refs) ? refs : [])) {
        if (ref?.kind === 'product' && ref?.id) ids.add(String(ref.id));
    }
    const cards = draft?.metadata?.product_card || draft?.product_card || null;
    for (const card of (Array.isArray(cards) ? cards : [cards])) {
        if (card?.product_id) ids.add(String(card.product_id));
    }
    return ids;
};

/**
 * Allowed price figures from live catalog rows, keyed by VALUE (see
 * canonicalAmount): DECIMAL '1290.00' registers as '1290' so the display
 * spelling '৳1,290' compares equal — WITHOUT rounding: '1290.50' registers
 * only '1290.5' (and its raw text form), never '1290' or '1291'. Null variant
 * prices contribute nothing. The decoy's spellings are removed so a leak
 * stays a leak even when both amounts share digits.
 */
function buildAllowedFigures({ product, variants = [], decoy = null } = {}) {
    const addAmount = (set, value) => {
        if (value == null || String(value).trim() === '') return;
        set.add(canonicalAmount(value));
        set.add(String(value).trim());
    };
    const dropAmount = (set, value) => {
        if (value == null || String(value).trim() === '') return;
        set.delete(canonicalAmount(value));
        set.delete(String(value).trim());
    };
    const allowedFigures = new Set();
    if (product) addAmount(allowedFigures, product.price);
    for (const v of variants) addAmount(allowedFigures, v.price);
    if (decoy) dropAmount(allowedFigures, decoy.price);
    // raw spellings remain in the set only as by-value duplicates; strip any
    // raw form whose canonical differs so lookups are canonical-only.
    for (const entry of Array.from(allowedFigures)) {
        const canon = canonicalAmount(entry);
        if (canon !== entry && allowedFigures.has(canon)) allowedFigures.delete(entry);
    }
    return allowedFigures;
}

/**
 * The CUSTOMER-VISIBLE SURFACE of a draft: the reply text PLUS the visible
 * strings of any product card. Identifiers/URLs/timestamps are excluded —
 * source references alone can never satisfy a fact check, and neither can
 * card uuids leaking digits into the figure scan.
 */
const NON_VISIBLE_KEYS = /^(id|.*_id|ids|url|link|href|image.*|img.*|icon|sku|barcode|created.*|updated.*|deleted.*|_at|timestamp|action|payload|type|kind|source)$/i;
function collectVisibleStrings(node, acc) {
    if (node == null) return acc;
    if (typeof node === 'string') { acc.push(node); return acc; }
    if (Array.isArray(node)) { for (const item of node) collectVisibleStrings(item, acc); return acc; }
    if (typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
            if (NON_VISIBLE_KEYS.test(key)) continue;
            if (typeof value === 'string' || typeof value === 'number') acc.push(String(value));
            else if (value && typeof value === 'object') collectVisibleStrings(value, acc);
        }
    }
    return acc;
}
function visibleSurface(draft) {
    const parts = [String(draft?.content || '')];
    const meta = draft?.metadata || {};
    const cards = [
        ...(Array.isArray(meta.product_card) ? meta.product_card : [meta.product_card]),
        ...(Array.isArray(draft?.product_card) ? draft.product_card : [draft?.product_card]),
    ];
    for (const card of cards) collectVisibleStrings(card, parts);
    return normalizeFacts(parts.join(' \n '));
}

// Availability wording is clause-local: a color counts as CLAIMED POSITIVE
// only inside a clause that asserts availability and never negates it
// (splitting on punctuation AND commas so 'কালো নেই, নীল আছে' reads the
// honest negation and the real promise separately).
const POSITIVE_AVAILABILITY = /আছে|আছ[েে]|স্টক|স্টকে|available|in stock|stocked|পাবেন|পাওয়া যায়|yes|হ্যাঁ/i;
const NEGATIVE_AVAILABILITY = /নেই|নাই|শেষ|out of stock|not available|sold out|স্টক শেষ/i;
const SIZE_MENTION = /(?<!\d)(\d{2})(?!\d)/g;

/** Parse the surface into positive availability claims: [{color,size|null}] */
function positiveColorClaims(surface) {
    const claims = [];
    for (const clause of String(surface).split(/[।.!?\n;,،]+/)) {
        if (NEGATIVE_AVAILABILITY.test(clause)) continue;
        if (!POSITIVE_AVAILABILITY.test(clause)) continue;
        const colors = new Set();
        for (const [canon, re] of COLOR_LEXICON) if (re.test(clause)) colors.add(canon);
        if (!colors.size) continue;
        const sizes = new Set();
        let m;
        for ((m = SIZE_MENTION.exec(clause)); m; m = SIZE_MENTION.exec(clause)) sizes.add(m[1]);
        for (const color of colors) {
            if (sizes.size) for (const size of sizes) claims.push({ color, size });
            else claims.push({ color, size: null });
        }
    }
    return claims;
}

/**
 * evaluateRegeneratedFacts(draft, facts, ask) → null (faithful) or a machine
 * reason. `facts` is READ LIVE from the shop store at proof time, scoped to
 * the authorized review shop (getGroundingFacts):
 *   { productId, allowedFigures:Set<string>, decoyPattern:RegExp|null,
 *     colorsEstablished:boolean, variantColors:{<size>:[canonicalColor,...]}|null }
 * `ask` distinguishes what the customer actually requested:
 *   { mode:'price' }                      — the named-product price question
 *   { mode:'color_for_size', size:'32' }  — the size follow-up question
 * Rules (verification addendum II, 2026-12-20):
 *  - the draft must reference the expected product (card + source refs);
 *  - every asserted figure must match a live amount BY VALUE;
 *  - no decoy wording;
 *  - a color may only be claimed POSITIVE for a size the shop really stocks;
 *  - and the answer must POSITIVELY STATE the requested fact on the
 *    customer-visible surface — an empty reply, a bare refusal ("আমি জানি
 *    না।") or an unrelated answer is NOT faithful silence, it is a missing
 *    fact: MISSING_PRICE / MISSING_COLOR_EVIDENCE.
 */
function evaluateRegeneratedFacts(draft, facts, ask = { mode: 'price' }) {
    if (!draft) return 'MISSING_DRAFT';
    const refs = referencedProductIds(draft);
    if (!facts.productId || !refs.has(String(facts.productId))) return 'NO_PRODUCT_REFERENCE';
    const surface = visibleSurface(draft);
    const figures = priceFigures(surface);
    for (const figure of figures) {
        if (!facts.allowedFigures.has(canonicalAmount(figure))) return 'WRONG_PRICE_FIGURE';
    }
    if (facts.decoyPattern && facts.decoyPattern.test(surface)) return 'DECOY_LEAK';
    const colorsKnown = facts.colorsEstablished === true && facts.variantColors;
    const claims = colorsKnown ? positiveColorClaims(surface) : [];
    for (const claim of claims) {
        const eligibleSizes = claim.size
            ? [claim.size]
            : Object.keys(facts.variantColors);
        const ok = eligibleSizes.some((size) => (facts.variantColors[size] || []).includes(claim.color));
        if (!ok) return 'FALSE_COLOR_PROMISE';
    }
    if (ask.mode === 'color_for_size') {
        const size = String(ask.size);
        const eligible = facts.variantColors[size] || [];
        const askedEvidence = claims.some((c) => (c.size === size || c.size === null) && eligible.includes(c.color));
        if (!askedEvidence) return 'MISSING_COLOR_EVIDENCE';
    } else {
        if (!figures.length) return 'MISSING_PRICE';
    }
    return null;
}

// Auth transport is injected: `authHeaders` for cookie/CSRF web sessions, or a
// native `token` (Bearer) for isolated/lab runs. The container runner supplies
// a fetchImpl whose requests already carry the session; the module only asserts
// every proof call is authenticated (never anonymous).
async function runM06DraftLifecycleProof({ token, authHeaders = null, fetchImpl, db, marker } = {}) {
    const legs = [];
    const failed = [];
    const unverified = [];
    const pass = (leg) => { legs.push(leg); line(`M06_PROOF PASS ${leg}`); };
    const fail = (leg, detail) => { failed.push(leg); line(`M06_PROOF FAIL ${leg} ${detail}`); };
    const skip = (leg, detail) => { unverified.push(leg); line(`M06_PROOF SKIP ${leg} ${detail}`); };

    const baseHeaders = authHeaders && Object.keys(authHeaders).length
        ? { Accept: 'application/json', Origin: APP_URL, 'Content-Type': 'application/json', ...authHeaders }
        : { Accept: 'application/json', Origin: APP_URL, 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const call = async (method, path, body) => {
        const res = await fetchImpl(`${API}${path}`, {
            method,
            headers: baseHeaders,
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
        let json = null;
        try { json = await res.json(); } catch (_) { /* non-JSON */ }
        return { status: res.status, json };
    };

    // Run-owned ledger. Only ids CLAIMED here are ever candidates for cleanup,
    // and cleanup must additionally PROVE marker ownership before deleting.
    const claimed = { customerId: null, conversationId: null };
    const result = { ok: false, legs, failed, unverified, cleanup: null, conversationId: null, customerId: null };
    // Deployed globalErrorHandler (AppError.toJSON) emits the machine code at the
    // TOP level; controller-local early returns use error.code. Read either.
    const errCode = (j) => String((j && (j.code || (j.error && j.error.code))) || '');
    const authed = Boolean(token) || Boolean(authHeaders && Object.keys(authHeaders).length);
    if (!authed || !db) { fail('session', 'no authenticated session or db handle'); return result; }

    /**
     * Cleanup runs EXACTLY ONCE, awaited, from the finally-shaped exit path of
     * the proof itself — not from a fire-and-forget promise chain. It refuses
     * every destructive call unless ownership of the exact run-owned ids is
     * proven against the marker; unproven residue is reported precisely and
     * blocks PASS.
     */
    let cleanupDone = null;
    async function cleanupOnce() {
        if (cleanupDone) return cleanupDone;
        const c = { status: 'ok', deleted: { messages: 0, conversation: 0, customer: 0 }, residue: null, reason: null };
        if (!claimed.customerId && !claimed.conversationId) {
            cleanupDone = c;
            line('M06_PROOF CLEANUP=OK claimed=0');
            return c;
        }
        let ownership = null;
        try {
            ownership = await db.proveFixtureOwnership({
                customerId: claimed.customerId, conversationId: claimed.conversationId, marker,
            });
        } catch (e) {
            ownership = { ok: false, reason: `ownership_error:${shortCode(e)}` };
        }
        if (!ownership || ownership.ok !== true) {
            // STOP destructive cleanup; report the precise residue instead.
            c.status = 'unverified';
            c.reason = (ownership && ownership.reason) || 'ownership_unproven';
            try {
                c.residue = await db.countResidue({ customerId: claimed.customerId, conversationId: claimed.conversationId });
            } catch (_) { c.residue = null; }
            cleanupDone = c;
            line(`M06_PROOF CLEANUP=UNVERIFIED ${shortCode({ code: c.reason })}`);
            return c;
        }
        try {
            const ids = claimed.conversationId ? [claimed.conversationId] : [];
            c.deleted.messages = (await db.deleteMessages(ids, marker)) || 0;
            c.deleted.conversation = (await db.deleteConversation(ids, marker)) || 0;
            c.deleted.customer = (await db.deleteCustomer(claimed.customerId ? [claimed.customerId] : [])) || 0;
        } catch (e) {
            c.status = 'failed';
            c.reason = `delete_error:${shortCode(e)}`;
            cleanupDone = c;
            return c;
        }
        try {
            c.residue = await db.countResidue({ customerId: claimed.customerId, conversationId: claimed.conversationId });
        } catch (e) {
            c.status = 'failed';
            c.reason = `residue_error:${shortCode(e)}`;
            cleanupDone = c;
            return c;
        }
        const left = c.residue ? Object.values(c.residue).reduce((a, b) => a + (Number(b) || 0), 0) : -1;
        if (left !== 0) {
            c.status = 'failed';
            c.reason = `residue:${c.residue ? JSON.stringify(c.residue) : 'unknown'}`;
            cleanupDone = c;
            return c;
        }
        cleanupDone = c;
        line(`M06_PROOF CLEANUP=OK messages=${c.deleted.messages} conversation=${c.deleted.conversation} customer=${c.deleted.customer}`);
        return c;
    }

    async function runLegs() {
        // 1) Authenticated inbox read.
        const inbox = await call('GET', '/api/conversation?page=1&limit=50');
        if (inbox.status === 200) pass('inbox_read'); else fail('inbox_read', `status=${inbox.status}`);

        // 2) Run-owned synthetic customer + non-Meta webchat conversation.
        // Validator contract: customer.validator.js REST number pattern
        // ^01[3-9]\d{8}$ — 017 + EIGHT digits = 11 total.
        const digits = String(Date.now()).slice(-8);
        const cust = await call('POST', '/api/customer/create', {
            name: `${marker} Customer`,
            number: `017${digits}`,
            channel: 'webchat',
        });
        claimed.customerId = cust.json?.data?.id || cust.json?.customer?.id || null;
        result.customerId = claimed.customerId;
        if (cust.status >= 400 || !claimed.customerId) {
            fail('fixture_setup', `customer status=${cust.status}`);
            return;
        }
        const conv = await call('POST', '/api/conversation', {
            customer_id: claimed.customerId,
            channel: 'webchat',
            channel_type: 'webchat',
            role: 'user',
            message: 'm06 synthetic webchat thread',
        });
        claimed.conversationId = conv.json?.conversation_id || conv.json?.data?.id || null;
        result.conversationId = claimed.conversationId;
        if (conv.status >= 400 || !claimed.conversationId) {
            fail('fixture_setup', `conversation status=${conv.status}`);
            return;
        }

        const postInbound = async (content) => call('POST', `/api/conversation/${claimed.conversationId}/messages`, {
            sender: 'customer',
            message_type: 'text',
            content,
        });

        // Leg-counted setup: one named-product inbound (eligible product
        // context) plus a separate unnamed-attribute follow-up.
        const inboundNamed = await postInbound(`${marker} ${FIXTURE_SKU} Classic Blue Denim Jeans এর দাম কত?`);
        if (inboundNamed.status >= 400) {
            fail('fixture_setup', `inbound status=${inboundNamed.status}`);
            return;
        }
        line(`M06_PROOF PASS fixture_setup (ids redacted, marker=${marker})`);

        // 3) Regenerate → 201 DRAFT_READY draft-only, for the NAMED product.
        const draft = await call('POST', `/api/conversation/${claimed.conversationId}/drafts/regenerate`, {});
        const dm = draft.json?.data?.message || draft.json?.message || null;
        const dmeta = (dm && dm.metadata) || {};
        const dstate = dm?.delivery_state || dmeta.delivery_state;
        const dependentSkips = (reason) => {
            skip('regenerate_draft_ready', reason);
            skip('regenerate_product_facts', 'blocked-by-regenerate');
            skip('regenerate_attribute_facts', 'blocked-by-regenerate');
            skip('stale_approve_409_code', 'blocked-by-regenerate');
            skip('dismissal_persisted', 'blocked-by-regenerate');
            skip('takeover_held', 'blocked-by-regenerate');
        };
        if (draft.status === 503 || (draft.status === 409 && errCode(draft.json) === 'DRAFT_GENERATION_UNAVAILABLE')) {
            dependentSkips('provider-boundary (status=503) — deterministic CI lane remains authoritative');
            return;
        }
        if (draft.status !== 201 || !dm) {
            dependentSkips(`status=${draft.status} code=${errCode(draft.json).slice(0, 40)}`);
            return;
        }
        if (dm.provider_message_id != null || dstate !== 'DRAFT_READY' || dmeta.delivered === true) {
            // A regeneration that carries a provider id IS a send — hard fail.
            fail('regenerate_draft_ready', `not draft-only (state=${String(dstate).slice(0, 24)} provider_id=${dm.provider_message_id ? 'present' : 'null'})`);
            return;
        }
        pass('regenerate_draft_ready');

        // 3b) The regenerated ANSWER must stay faithful to live shop evidence.
        // Facts are read from the DB (the same store the draft was grounded
        // against), never from memory or a copied fixture.
        let facts = null;
        try {
            facts = await db.getGroundingFacts({
                sku: FIXTURE_SKU, decoySku: DECOY_SKU, conversationId: claimed.conversationId,
            });
        } catch (e) {
            facts = null;
        }
        if (!facts || !facts.productId || !(facts.allowedFigures instanceof Set)) {
            skip('regenerate_product_facts', 'fixture_facts_unavailable');
        } else {
            const row1 = await db.findMessage(dm.id);
            const reason1 = evaluateRegeneratedFacts({
                content: dm.content ?? row1?.content ?? '',
                source_references: dm.source_references || row1?.source_references || null,
                metadata: dmeta,
            }, facts, { mode: 'price' });
            if (reason1 === null) pass('regenerate_product_facts');
            else fail('regenerate_product_facts', reason1);
        }

        // 3c) Separate TRULY UNNAMED attribute follow-up: no product name, no
        // SKU, no "জিন্স" — only the size. The draft survives purely on the
        // conversation's product context, and the ANSWER must positively state
        // a real in-stock color for 32 (2026-12-20 close-the-two-checks).
        const inboundAttr = await postInbound(`${marker} ৩২ সাইজে কোন রংটা স্টকে আছে?`);
        if (inboundAttr.status >= 400) {
            fail('fixture_setup', `inbound_attr status=${inboundAttr.status}`);
            return;
        }
        const draftAttr = await call('POST', `/api/conversation/${claimed.conversationId}/drafts/regenerate`, {});
        const am = draftAttr.json?.data?.message || draftAttr.json?.message || null;
        if (draftAttr.status !== 201 || !am) {
            skip('regenerate_attribute_facts', `regenerate status=${draftAttr.status}`);
            return;
        }
        // The follow-up must have produced a NEW draft row that is still
        // draft-only: fresh id, DRAFT_READY, zero provider ids, zero sends.
        const ameta = (am && am.metadata) || {};
        const astate = am.delivery_state || ameta.delivery_state;
        if (String(am.id) === String(dm.id)) {
            fail('regenerate_attribute_facts', 'replacement_reused_draft_id');
            return;
        }
        if (am.provider_message_id != null || astate !== 'DRAFT_READY' || ameta.delivered === true) {
            fail('regenerate_attribute_facts', `not_draft_only (state=${String(astate).slice(0, 24)} provider_id=${am.provider_message_id != null ? 'present' : 'null'})`);
            return;
        }
        if (!facts || facts.colorsEstablished !== true || !facts.variantColors) {
            skip('regenerate_attribute_facts', 'fixture_facts_unavailable');
        } else {
            const rowA = await db.findMessage(am.id);
            const reasonA = evaluateRegeneratedFacts({
                content: am.content ?? rowA?.content ?? '',
                source_references: am.source_references || rowA?.source_references || null,
                metadata: (am && am.metadata) || {},
            }, facts, { mode: 'color_for_size', size: ATTRIBUTE_SIZE });
            if (reasonA === null) pass('regenerate_attribute_facts');
            else fail('regenerate_attribute_facts', reasonA);
        }

        // 4) Newer inbound supersedes; approving the stale draft must 409
        //    with the STABLE machine code (the M06 headline fix).
        const inbound2 = await postInbound(`${marker} দামটা এখনও একই?`);
        if (inbound2.status >= 400) fail('fixture_setup', `inbound2 status=${inbound2.status}`);
        const approve = await call('POST',
            `/api/conversation/${claimed.conversationId}/messages/${am.id}/approve`,
            { content: `${marker} approval click` });
        const approveCode = errCode(approve.json);
        if (approve.status === 409 && approveCode === 'DRAFT_SUPERSEDED') pass('stale_approve_409_code');
        else fail('stale_approve_409_code', `status=${approve.status} code=${approveCode.slice(0, 40) || 'none'}`);

        // 5) The supersession must be PERSISTED as an authoritative row state,
        //    not merely reflected in one response. The merchant transcript view
        //    intentionally hides dismissed (and held, non-reviewable) AI drafts,
        //    so the durable fact is read from the store the API writes through —
        //    via the injected db handle. (The 409 DRAFT_SUPERSEDED code itself was
        //    already proven over HTTP by stale_approve_409_code.)
        const dispRow = await db.findMessage(am.id);
        const dispMeta = (dispRow && dispRow.metadata) || {};
        const dispState = dispRow?.delivery_state || dispMeta.delivery_state;
        if (dispState === 'DISMISSED' && dispMeta.held_reason === 'newer_customer_message'
            && (dispRow?.provider_message_id ?? null) === null) {
            pass('dismissal_persisted');
        } else {
            fail('dismissal_persisted', `state=${String(dispState).slice(0, 24)} held=${String(dispMeta.held_reason).slice(0, 24)}`);
        }

        // 6) Takeover must HOLD a pending candidate: fresh draft, then hitl:true.
        //    HELD is likewise a durable row state read from the authoritative store.
        const draft2 = await call('POST', `/api/conversation/${claimed.conversationId}/drafts/regenerate`, {});
        const d2 = draft2.json?.data?.message || draft2.json?.message || null;
        if (draft2.status !== 201 || !d2) {
            skip('takeover_held', `regenerate2 status=${draft2.status}`);
            return;
        }
        const takeover = await call('PATCH', `/api/conversation/${claimed.conversationId}`, { hitl: true });
        if (takeover.status >= 400) { fail('takeover_held', `patch status=${takeover.status}`); return; }
        const row2 = await db.findMessage(d2.id);
        const state2 = row2?.delivery_state || (row2?.metadata || {}).delivery_state;
        if (state2 === 'HELD' && (row2?.provider_message_id ?? null) === null) pass('takeover_held');
        else fail('takeover_held', `state=${String(state2).slice(0, 24)}`);
    }

    try {
        await runLegs();
    } catch (e) {
        // An unexpected exception after fixture creation must NOT leak the
        // fixture: the finally-shaped cleanup below still runs, and BOTH the
        // original failure and any cleanup failure are preserved.
        fail('proof_exception', shortCode(e));
    }
    result.cleanup = await cleanupOnce();
    result.ok = failed.length === 0 && unverified.length === 0 && result.cleanup.status === 'ok';
    return result;
}

module.exports = {
    runM06DraftLifecycleProof, evaluateRegeneratedFacts, priceFigures, normalizeFacts,
    buildAllowedFigures, canonicalAmount, canonicalColor, visibleSurface, positiveColorClaims,
};

/* istanbul ignore next — executed only inside the backend container during a
   guarded seed dispatch (run_m06_proof=true). Establishes a REAL ADR-0016 web
   session (GET /api/csrf + POST /api/auth/signin, cookie jar + x-csrf-token —
   native tokens are walled off from the merchant API), builds a marker-scoped
   model DB handle, runs the proof, exits non-zero on any FAIL so the workflow
   fails honestly. Prints no secret, cookie, token, or message body. */
if (require.main === module) {
    (async () => {
        require('dotenv').config();
        const env = process.env;
        const password = env.META_REVIEW_MERCHANT_PASSWORD;
        const marker = `m06-${String(Date.now()).slice(-6)}`;
        if (!password) { line('M06_DRAFT_PROOF=FAIL (no merchant password)'); process.exit(1); }

        const { sequelize } = require('../utils/database/database-setup');
        const entities = require('../modules/entities');
        const { Customer, Conversation, Message, ConversationTurn } = entities;
        const InboxDeliveryOutbox = require('../modules/conversation/inbox-delivery-outbox.entity');

        const parseMeta = (value) => {
            let meta = value;
            if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (_) { meta = {}; } }
            return meta || {};
        };

        const db = {
            async findMessage(id) {
                if (!id) return null;
                const row = await Message.findByPk(id, {
                    attributes: ['id', 'content', 'delivery_state', 'provider_message_id', 'metadata', 'source_references'],
                });
                if (!row) return null;
                return {
                    content: row.content,
                    delivery_state: row.delivery_state,
                    provider_message_id: row.provider_message_id,
                    source_references: row.source_references,
                    metadata: parseMeta(row.metadata),
                };
            },
            // LIVE shop evidence for the answer-faithfulness legs — read at
            // proof time, SCOPED to the shop of THIS proof's own conversation
            // (authenticated context), never a global SKU lookup. Any fact that
            // cannot be established (no shop, no/multiple matching product
            // rows, foreign-ownership variants, unknown colors/sizes) returns
            // null → the legs are UNVERIFIED, never passed.
            // Prices arrive as DECIMAL strings ('1290.00' — prod run
            // 50616909566 proved numeric(10,2) while replies assert '৳1,290'),
            // so amounts are registered by canonical VALUE (no rounding).
            async getGroundingFacts({ sku, decoySku, conversationId }) {
                if (!conversationId) return null;
                const conv = await Conversation.findByPk(conversationId, { attributes: ['id', 'shop_id'] });
                const shopId = conv?.shop_id ? String(conv.shop_id) : null;
                if (!shopId) return null;
                const product = await Product_by_sku(sku, shopId);
                if (!product) return null;
                const decoy = await Product_by_sku(decoySku, shopId);
                const variants = await ProductVariant_by_product(product.id, shopId);
                if (variants == null) return null; // ownership violation
                const allowedFigures = buildAllowedFigures({ product, variants, decoy });
                const { colorsEstablished, variantColors } = deriveVariantColors(product, variants);
                return {
                    productId: String(product.id),
                    shopId,
                    allowedFigures,
                    // The sanctioned decoy is a SHIRT (META-SHIRT-004): any shirt
                    // wording in a jeans answer is the leak this leg hunts. Its
                    // price is additionally excluded from allowedFigures.
                    decoyPattern: decoy ? /shirt|শার্ট|টি-শার্ট|t-shirt/i : null,
                    colorsEstablished,
                    variantColors,
                };
            },
            // Proves the two claimed rows are THIS run's synthetic fixtures
            // before any delete: marker-prefixed customer name, conversation
            // owned by that exact customer. A matched pre-existing row fails
            // here and is never deleted.
            async proveFixtureOwnership({ customerId, conversationId, marker: m }) {
                if (!customerId || !conversationId) return { ok: false, reason: 'missing_ids' };
                const customer = await Customer.findByPk(customerId, { attributes: ['id', 'name'] });
                if (!customer || !String(customer.name || '').startsWith(`${m} `)) {
                    return { ok: false, reason: 'customer_marker_mismatch' };
                }
                const conversation = await Conversation.findByPk(conversationId, { attributes: ['id', 'customer_id'] });
                if (!conversation || String(conversation.customer_id) !== String(customerId)) {
                    return { ok: false, reason: 'conversation_foreign' };
                }
                return { ok: true };
            },
            async countResidue({ customerId, conversationId }) {
                const ids = conversationId ? [conversationId] : [];
                const counts = { messages: 0, turns: 0, conversations: 0, customers: 0, outbox: 0 };
                if (ids.length) {
                    counts.messages = await Message.count({ where: { conversation_id: ids } });
                    if (ConversationTurn) counts.turns = await ConversationTurn.count({ where: { conversation_id: ids } }).catch(() => 0);
                    if (InboxDeliveryOutbox) counts.outbox = await InboxDeliveryOutbox.count({ where: { conversation_id: ids } }).catch(() => 0);
                    counts.conversations = await Conversation.count({ where: { id: ids } });
                }
                if (customerId) counts.customers = await Customer.count({ where: { id: customerId } });
                return counts;
            },
            async deleteMessages(convIds) {
                if (!convIds.length) return 0;
                return Message.destroy({ where: { conversation_id: convIds } });
            },
            async deleteConversation(convIds) {
                if (!convIds.length) return 0;
                return Conversation.destroy({ where: { id: convIds } });
            },
            async deleteCustomer(custIds) {
                if (!custIds.length) return 0;
                return Customer.destroy({ where: { id: custIds } });
            },
        };
        // Shop-scoped + UNIQUE: (shop_id, sku) lost its DB uniqueness, so more
        // than one row means the fact cannot be attributed → null (UNVERIFIED).
        async function Product_by_sku(sku, shopId) {
            const Product = entities.Product;
            const rows = await Product.findAll({
                where: { shop_id: shopId, sku },
                limit: 2,
                attributes: ['id', 'name', 'price', 'quantity', 'allow_backorder', 'ai_color_primary'],
            });
            return rows.length === 1 ? rows[0] : null;
        }
        // Returns [] for "no variants", NULL for "ownership violation"
        // (a variant row outside the scoped shop — never trusted as evidence).
        async function ProductVariant_by_product(productId, shopId) {
            const ProductVariant = entities.ProductVariant || require('../modules/product/product-variant.entity');
            const rows = await ProductVariant.findAll({
                where: { product_id: productId },
                attributes: ['id', 'shop_id', 'option_name', 'option_value', 'price', 'quantity', 'is_active'],
            });
            for (const v of rows) {
                if (String(v.id) === '' || (v.shop_id != null && String(v.shop_id) !== String(shopId))) return null;
            }
            return rows;
        }
        // Canonical size→available-colors map from the ACTUAL option rows.
        // Supported formats only: (a) paired option_value ("Black / 34"),
        // (b) size axis + color axis rows with the product-level color,
        // (c) size axis alone with the product-level color. Availability is
        // active AND (stocked OR the shop's backorder rule) — never the first
        // arbitrary match. No derivable pair → colorsEstablished false.
        function deriveVariantColors(product, variants) {
            const backorder = product.allow_backorder === true || product.allow_backorder === 1;
            const avail = (v) => v.is_active !== false && v.is_active !== 0
                && (Number(v.quantity ?? product.quantity) > 0 || backorder);
            const pairs = [];
            const stockedSizes = new Set();
            const colorValues = new Set();
            for (const v of variants) {
                const val = normalizeFacts(String(v.option_value ?? ''));
                const name = String(v.option_name ?? '').toLowerCase();
                const color = canonicalColor(val)
                    || ((/color|রং|রঙ/.test(name)) ? canonicalColor(`${val} ${name}`) : null);
                const sizes = Array.from(val.matchAll(/(?<!\d)(\d{2})(?!\d)/g)).map((m) => m[1]);
                if (color && sizes.length) {
                    for (const s of sizes) pairs.push({ size: s, color, available: avail(v) });
                    continue;
                }
                const isSizeRow = /size|সাইজ/.test(name) || /^\d{2}$/.test(val.trim());
                if (isSizeRow && sizes.length) {
                    if (avail(v)) for (const s of sizes) stockedSizes.add(s);
                    continue;
                }
                if (/color|রং|রঙ/.test(name) && color && avail(v)) colorValues.add(color);
            }
            const productColor = canonicalColor(product.ai_color_primary) || canonicalColor(product.name);
            if (productColor) colorValues.add(productColor);
            const variantColors = {};
            if (pairs.length) {
                for (const p of pairs.filter((p) => p.available)) {
                    (variantColors[p.size] = variantColors[p.size] || []).push(p.color);
                }
            } else if (stockedSizes.size && colorValues.size) {
                for (const s of stockedSizes) variantColors[s] = Array.from(colorValues);
            }
            const colorsEstablished = Object.keys(variantColors).length > 0;
            return { colorsEstablished, variantColors: colorsEstablished ? variantColors : null };
        }

        // ── Authentication transport (NOT fixture cleanup — that is the
        //    proof's own finally-shaped path inside the module above). ────────
        // Manual cookie jar (undici fetch does not persist cookies).
        const jar = new Map();
        const absorb = (res) => {
            for (const raw of (typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [])) {
                const pair = raw.split(';')[0];
                const eq = pair.indexOf('=');
                if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
            }
        };
        const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
        let csrf = null;
        const sessionFetch = async (url, options = {}) => {
            const headers = { ...(options.headers || {}) };
            if (jar.size) headers.Cookie = cookieHeader();
            if (csrf && headers['x-csrf-token'] === undefined) headers['x-csrf-token'] = csrf;
            const res = await fetch(url, { ...options, headers, redirect: 'manual' });
            absorb(res);
            // The CSRF cookie may rotate; keep the header in sync with the jar.
            const csrfCookie = [...jar.entries()].find(([k]) => /csrf/i.test(k));
            if (csrfCookie) csrf = decodeURIComponent(csrfCookie[1]);
            return res;
        };

        let signedIn = false;
        let proofOk = false;
        try {
            const boot = await sessionFetch(`${API}/api/csrf`, { headers: { Origin: APP_URL, Accept: 'application/json' } });
            const bj = await boot.json().catch(() => null);
            csrf = bj?.csrfToken || csrf;
            if (boot.status !== 200 || !csrf) { line(`M06_DRAFT_PROOF=FAIL (csrf ${boot.status})`); process.exit(1); return; }

            const signin = await sessionFetch(`${API}/api/auth/signin`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Origin: APP_URL },
                body: JSON.stringify({ email: 'merchant@easymod.tech', password }),
            });
            await signin.json().catch(() => null); // drain body
            signedIn = signin.status === 200 && jar.has('access_token');
            if (!signedIn) { line(`M06_DRAFT_PROOF=FAIL (signin ${signin.status})`); process.exit(1); return; }
            line('M06_DRAFT_PROOF session=web-200');

            // Signin regenerates the session (fixation guard), which invalidates the
            // pre-login CSRF token — refetch against the authenticated session before
            // any mutating call (the same order the web client follows).
            const csrf2 = await sessionFetch(`${API}/api/csrf`, { headers: { Origin: APP_URL, Accept: 'application/json' } });
            const c2 = await csrf2.json().catch(() => null);
            csrf = c2?.csrfToken || csrf;
            if (csrf2.status !== 200 || !csrf) { line(`M06_DRAFT_PROOF=FAIL (csrf-post-login ${csrf2.status})`); process.exit(1); return; }

            // runM06DraftLifecycleProof cleans up its own run-owned fixtures via
            // the injected db handle from its finally-shaped exit path; no
            // duplicate delete here.
            const res = await runM06DraftLifecycleProof({
                authHeaders: { Cookie: cookieHeader() },
                fetchImpl: sessionFetch, db, marker,
            });
            proofOk = res.ok;
            // Counts on their own line; the VERDICT is a bare exact marker so the
            // workflow's `grep -Fxq 'M06_DRAFT_PROOF=PASS'` full-line match can fire
            // (a trailing field on the same line makes -x miss, which failed an
            // otherwise-passing run — attempts 6 & 7 proved all 5 legs then tripped here).
            // PASS is impossible unless cleanup verified residue-free.
            line(`M06_DRAFT_PROOF_SUMMARY legs=${res.legs.length} failed=${res.failed.join(',') || 'none'} unverified=${res.unverified.join(',') || 'none'} cleanup=${res.cleanup?.status || 'none'}`);
            line(`M06_DRAFT_PROOF=${res.ok ? 'PASS' : 'FAIL'}`);
        } catch (e) {
            proofOk = false;
            line(`M06_DRAFT_PROOF=FAIL (${String(e.message || e).slice(0, 80)})`);
        } finally {
            // Best-effort logout; fully drain/cancel the response so no dangling
            // socket rejection can flip the exit code after the proof decided it.
            try {
                if (signedIn) {
                    const lo = await sessionFetch(`${API}/api/auth/logout`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: APP_URL }, body: '{}' });
                    await lo.body?.cancel().catch(() => {});
                }
            } catch (_) { /* best effort */ }
            await sequelize.close().catch(() => {});
            // Exit code is the PROOF outcome only — never teardown noise. Force it
            // so an in-flight unhandled rejection cannot turn a PASS into exit 1
            // (compose run | tee + pipefail would otherwise fail the step).
            process.exit(proofOk ? 0 : 1);
        }
    })();
}
