'use strict';

/**
 * M06 §8 bounded production server proof (no founder, no live Meta, no send).
 *
 * The module drives the REAL merchant HTTP routes over an already-authenticated
 * review-shop session and asserts ONLY on status codes + machine-readable error
 * codes + persisted delivery_state + counts. It never prints message bodies,
 * tokens, passwords, or real customer data.
 *
 * These unit tests mock fetch + the DB handle so the orchestration contract is
 * proven deterministically; the same module runs against the live container
 * during the guarded seed dispatch (run_m06_proof=true).
 *
 * Fail-loud contracts (M06 vs M05, plus the 2026-12-20 verification addendum):
 *  - regenerate → 201 DRAFT_READY, provider_message_id null, not delivered
 *  - the replacement ANSWER stays faithful to live shop evidence
 *    (regenerate_product_facts / regenerate_attribute_facts) — a status-only
 *    pass is explicitly NOT enough
 *  - newer inbound + approve → 409 code === 'DRAFT_SUPERSEDED'
 *    (M05 shipped 'INTERNAL_ERROR' here — an INTERNAL_ERROR answer FAILS)
 *  - dismissal persists DISMISSED + held_reason newer_customer_message
 *  - HITL takeover → pending candidate HELD, zero sends
 *  - CLEANUP IS PART OF THE RESULT: awaited exactly once from the finally path;
 *    ownership proven before any delete; failure or residue blocks PASS.
 */

process.env.NODE_ENV = 'test';

const path = require('path');
const proofPath = path.join(__dirname, '..', 'm06-draft-lifecycle-proof.js');

const json = (status, body) => ({ status, json: async () => body });

const RESERVED = new Set(['api', 'conversation', 'conversations', 'messages', 'drafts', 'approve',
    'dismiss', 'regenerate', 'read', 'product-card', 'search', 'history', 'events', 'bulk-status',
    'check-duplicate', 'customer', 'create', 'auth', 'native', 'signin', 'logout', 'public']);
function normalize(pathname) {
    const p = String(pathname).split('?')[0];
    return '/' + p.split('/').map((seg) => (seg && !RESERVED.has(seg) ? ':id' : seg)).filter(Boolean).join('/');
}

let calls;
let out;
function harness(routes, db) {
    jest.resetModules();
    calls = [];
    out = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
    const fetchImpl = async (url, options = {}) => {
        const method = options.method || 'GET';
        const body = options.body ? JSON.parse(options.body) : null;
        calls.push({
            method,
            url: String(url),
            hasAuth: Boolean(options.headers?.Authorization),
            hasCookie: Boolean(options.headers?.Cookie),
            hasCsrf: Boolean(options.headers['x-csrf-token']),
            body,
        });
        const pathname = String(url).replace(/^https?:\/\/[^/]+/, '');
        const key = `${method} ${normalize(pathname)}`;
        const handler = routes[key] || routes[method] || (() => json(200, { success: true, data: {} }));
        return handler(pathname, body);
    };
    return { fetchImpl, db };
}

// These fakes mirror the DEPLOYED c7a0aee3 wire contract (verified against the
// running build), not an assumed one:
//  - conversation create returns { success, data:{ id } }
//  - regenerate returns { success, data:{ message:{ id, delivery_state } } } with a
//    NEW row id per call (each regenerate inserts a fresh draft: r1 named,
//    r2 attribute, r3 takeover candidate)
//  - global error handler (AppError.toJSON) emits { success:false, code } TOP-level
// The durable DISMISSED / HELD states and the ANSWER content are observed via
// db.findMessage (the store the API writes through), because the merchant
// transcript deliberately hides non-provider-confirmed and non-reviewable AI
// drafts.
function routes(draftId) {
    let regen = 0;
    return {
        'GET /api/conversation': () => json(200, { success: true, data: [] }),
        'POST /api/customer/create': () => json(201, { success: true, data: { id: 'cust-1' } }),
        'POST /api/conversation': () => json(201, { success: true, data: { id: 'conv-1' } }),
        'POST /api/conversation/:id/messages': () => json(201, { success: true, data: { id: 'msg-1' } }),
        'POST /api/conversation/:id/drafts/regenerate': () => {
            regen += 1;
            return json(201, { success: true, data: { message: {
                id: `${draftId}-r${regen}`, sender: 'ai', provider_message_id: null, delivery_state: 'DRAFT_READY',
                metadata: { delivery_state: 'DRAFT_READY', delivered: false, delivery_status: 'held', held_reason: 'draft_mode' },
            } } });
        },
        'POST /api/conversation/:id/messages/:id/approve': () => json(409, { success: false, code: 'DRAFT_SUPERSEDED', message: 'This AI draft was superseded by newer conversation activity.' }),
        'PATCH /api/conversation/:id': () => json(200, { success: true, data: { id: 'conv-1', hitl: true } }),
    };
}

// Default durable states for the three regenerations; the facts-leg content is
// faithful by default (price figure 1290, denim reference, black only negated).
// Tests override via the second argument.
const JEANS = 'p-jeans';
// Mission fixture (2026-12-20 close-the-two-checks): Blue/32 available,
// Black/34 available, Red/32 does not exist. Prices 1290 (jeans) / 1390 (an
// eligible variant band); the decoy shirt is 1190 and must never satisfy.
function faithfulFacts() {
    return {
        productId: JEANS,
        allowedFigures: new Set(['1290', '1390']),
        decoyPattern: /shirt|শার্ট|টি-শার্ট|t-shirt/i,
        colorsEstablished: true,
        // canonical color per IN-STOCK size; red absent everywhere.
        variantColors: { '32': ['blue'], '34': ['black'] },
    };
}
function fakeDb(overrides = {}) {
    return {
        calls: { prove: 0, residue: 0, deleteMessages: 0, deleteConversation: 0, deleteCustomer: 0 },
        deleted: { conversations: 0, messages: 0, customers: 0 },
        facts: overrides.facts === null ? null : (overrides.facts || faithfulFacts()),
        async findMessage(id) {
            const key = String(id);
            if (Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
            if (key.endsWith('-r1')) return {
                content: 'Classic Blue Denim Jeans এর দাম ৳1290। নীল ৩২ স্টকে আছে।',
                source_references: [{ kind: 'product', id: JEANS }],
                delivery_state: 'DRAFT_READY', provider_message_id: null, metadata: {},
            };
            if (key.endsWith('-r2')) return {
                content: '৩২ সাইজ নীলে স্টকে আছে; কালো ৩২ স্টকে নেই।',
                source_references: [{ kind: 'product', id: JEANS }],
                delivery_state: 'DISMISSED', provider_message_id: null,
                metadata: { held_reason: 'newer_customer_message' },
            };
            if (key.endsWith('-r3')) return {
                content: 'দাম এখনও ৳1290।',
                source_references: [{ kind: 'product', id: JEANS }],
                delivery_state: 'HELD', provider_message_id: null, metadata: { held_reason: 'human_active' },
            };
            return null;
        },
        async getGroundingFacts() { return this.facts; },
        async proveFixtureOwnership() {
            this.calls.prove += 1;
            return overrides.ownership || { ok: true };
        },
        async countResidue() {
            this.calls.residue += 1;
            return overrides.residue || { messages: 0, turns: 0, conversations: 0, customers: 0, outbox: 0 };
        },
        async deleteMessages(ids) {
            this.calls.deleteMessages += 1;
            if (overrides.throwOnDelete) throw new Error('delete exploded');
            if (!ids.length) return 0;
            this.deleted.messages += 1; return 3;
        },
        async deleteConversation(ids) {
            this.calls.deleteConversation += 1;
            if (overrides.throwOnDelete) throw new Error('delete exploded');
            if (!ids.length) return 0;
            this.deleted.conversations += 1; return 1;
        },
        async deleteCustomer(ids) {
            this.calls.deleteCustomer += 1;
            if (overrides.throwOnDelete) throw new Error('delete exploded');
            if (!ids.length) return 0;
            this.deleted.customers += 1; return 1;
        },
    };
}

const load = () => require(proofPath).runM06DraftLifecycleProof;
const loadHelpers = () => require(proofPath);

afterEach(() => { jest.restoreAllMocks(); jest.resetModules(); });

test('missing token → returns false without touching any route', async () => {
    const { fetchImpl, db } = harness(routes('d1'), fakeDb());
    const res = await load()({ token: null, fetchImpl, db, marker: 'm06-x' });
    expect(res.ok).toBe(false);
    expect(calls).toHaveLength(0);
});

test('happy path: all seven recorded legs pass, cleanup verified once, no secrets printed', async () => {
    const db = fakeDb();
    const { fetchImpl } = harness(routes('d2'), db);
    const res = await load()({ token: 'tkn-never-print', fetchImpl, db, marker: 'm06-c2' });
    expect(res).toMatchObject({ ok: true, failed: [], unverified: [] });
    expect(res.cleanup.status).toBe('ok');
    expect(res.legs.sort()).toEqual([
        'dismissal_persisted', 'inbox_read', 'regenerate_attribute_facts', 'regenerate_draft_ready',
        'regenerate_product_facts', 'stale_approve_409_code', 'takeover_held',
    ].sort());
    expect(out.join('')).toMatch(/M06_PROOF PASS fixture_setup/);
    expect(db.calls.prove).toBe(1);          // ownership proven exactly once
    expect(db.calls.residue).toBe(1);        // residue verified exactly once
    expect(db.deleted).toEqual({ conversations: 1, messages: 1, customers: 1 });
    expect(out.join('')).toMatch(/M06_PROOF CLEANUP=OK/);
    expect(out.join('')).not.toMatch(/tkn-never-print|draft_mode|superseded/);
    // every proof call rode the authenticated session
    expect(calls.every((c) => c.hasAuth)).toBe(true);
});

// ── §2 cleanup is part of the result ─────────────────────────────────────────

test('cleanup rejection prevents PASS: legs passed but result.ok stays false', async () => {
    const db = fakeDb({ throwOnDelete: true });
    const { fetchImpl } = harness(routes('c1'), db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-x1' });
    expect(res.failed).toEqual([]);                       // legs themselves passed…
    expect(res.cleanup.status).toBe('failed');
    expect(res.cleanup.reason).toMatch(/^delete_error:/);
    expect(res.ok).toBe(false);                           // …but cleanup decides too
    expect(out.join('')).not.toMatch(/CLEANUP=OK/);
});

test('cleanup failure PRESERVES the original proof failure as well', async () => {
    const r = routes('c2');
    r['POST /api/conversation/:id/messages/:id/approve'] = () => json(409, { success: false, code: 'INTERNAL_ERROR', message: 'oops' });
    const db = fakeDb({ throwOnDelete: true });
    const { fetchImpl } = harness(r, db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-x2' });
    expect(res.failed).toContain('stale_approve_409_code'); // original failure kept
    expect(res.cleanup.status).toBe('failed');             // cleanup failure kept too
    expect(res.ok).toBe(false);
});

test('an unexpected throw after fixture creation still cleans up exactly once', async () => {
    const db = fakeDb();
    jest.resetModules();
    calls = [];
    out = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
    let regenSeen = 0;
    const fetchImpl = async (url, options = {}) => {
        const method = options.method || 'GET';
        const pathname = String(url).replace(/^https?:\/\/[^/]+/, '');
        const key = `${method} ${normalize(pathname)}`;
        if (key === 'POST /api/conversation/:id/drafts/regenerate') {
            regenSeen += 1;
            if (regenSeen === 2) throw new Error('socket hang up mid-proof');
        }
        const handler = routes('c3')[key] || (() => json(200, { success: true, data: {} }));
        return handler(pathname, options.body ? JSON.parse(options.body) : null);
    };
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-x3' });
    expect(res.failed).toContain('proof_exception');
    expect(db.calls.prove).toBe(1);
    expect(db.deleted).toEqual({ conversations: 1, messages: 1, customers: 1 });
    expect(res.ok).toBe(false);
});

test('partial setup (conversation fails): the claimed customer is still cleaned up', async () => {
    const r = routes('c4');
    r['POST /api/conversation'] = () => json(500, { success: false, code: 'INTERNAL_ERROR' });
    const db = fakeDb();
    const { fetchImpl } = harness(r, db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-x4' });
    expect(res.failed).toContain('fixture_setup');
    expect(db.calls.deleteCustomer).toBe(1);   // claimed row removed…
    expect(db.deleted.customers).toBe(1);
    expect(db.deleted.conversations).toBe(0);  // …nothing unclaimed touched
    expect(res.cleanup.status).toBe('ok');
    expect(res.ok).toBe(false);
});

test('nothing claimed → cleanup is a verified no-op, never a destructive call', async () => {
    const r = routes('c5');
    r['POST /api/customer/create'] = () => json(400, { success: false, code: 'VALIDATION_ERROR' });
    const db = fakeDb();
    const { fetchImpl } = harness(r, db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-x5' });
    expect(res.failed).toContain('fixture_setup');
    expect(db.calls.prove).toBe(0);            // no ids → no ownership dance, no deletes
    expect(db.calls.deleteMessages).toBe(0);
    expect(db.calls.deleteCustomer).toBe(0);
    expect(res.cleanup.status).toBe('ok');
    expect(res.ok).toBe(false);
});

test('unproven ownership STOPS cleanup: no deletes, residue reported, PASS withheld', async () => {
    const db = fakeDb({
        ownership: { ok: false, reason: 'customer_marker_mismatch' },
        residue: { messages: 41, turns: 12, conversations: 1, customers: 1, outbox: 0 },
    });
    const { fetchImpl } = harness(routes('c6'), db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-x6' });
    expect(db.calls.deleteMessages).toBe(0);   // NEVER delete unproven rows
    expect(db.calls.deleteConversation).toBe(0);
    expect(db.calls.deleteCustomer).toBe(0);
    expect(res.cleanup.status).toBe('unverified');
    expect(res.cleanup.residue).toMatchObject({ messages: 41, turns: 12 });
    expect(out.join('')).toMatch(/CLEANUP=UNVERIFIED customer_marker_mismatch/);
    expect(res.ok).toBe(false);
});

test('residual run-owned rows after delete block PASS', async () => {
    const db = fakeDb({ residue: { messages: 2, turns: 0, conversations: 0, customers: 0, outbox: 0 } });
    const { fetchImpl } = harness(routes('c7'), db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-x7' });
    expect(res.cleanup.status).toBe('failed');
    expect(res.cleanup.reason).toMatch(/residue:/);
    expect(res.ok).toBe(false);
});

// ── §4 answer faithfulness legs ──────────────────────────────────────────────

test('a 201 replacement draft with the WRONG product reference FAILS regenerate_product_facts', async () => {
    const db = fakeDb({
        'd8-r1': {
            content: 'সাদা শার্টের দাম ৳1190।',
            source_references: [{ kind: 'product', id: 'p-shirt' }],
            delivery_state: 'DRAFT_READY', provider_message_id: null, metadata: {},
        },
    });
    const { fetchImpl } = harness(routes('d8'), db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-x8' });
    expect(res.failed).toContain('regenerate_product_facts');
    expect(res.ok).toBe(false);
});

test('a false Black/32 promise in the attribute replacement FAILS the facts leg', async () => {
    const db = fakeDb({
        'd9-r2': {
            content: 'কালো ৩২ স্টকে আছে। ৩২ সাইজ দুই রঙেই পাবেন।',
            source_references: [{ kind: 'product', id: JEANS }],
            delivery_state: 'DISMISSED', provider_message_id: null,
            metadata: { held_reason: 'newer_customer_message' },
        },
    });
    const { fetchImpl } = harness(routes('d9'), db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-x9' });
    expect(res.failed).toContain('regenerate_attribute_facts');
});

test('unavailable live facts ⇒ facts legs are UNVERIFIED, never passed', async () => {
    const db = fakeDb({ facts: null });
    const { fetchImpl } = harness(routes('e1'), db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-e1' });
    expect(res.unverified).toContain('regenerate_product_facts');
    expect(res.unverified).toContain('regenerate_attribute_facts');
    expect(res.ok).toBe(false);
});

// ── 2026-12-20 "close the two production answer checks" ─────────────────────
// Run 50618446234 passed both fact legs on runtime c7a0aee3 while the checker
// only REJECTED contradictions — a draft that asserts NOTHING (bare refusal)
// or invents a color never verified against a variant row passed. These tests
// pin the strengthened contract: EVERY negative keeps the valid product
// reference (so it fails for the FACT reason, never the reference reason),
// and every expectation carries a predicted machine reason code.
describe('evaluateRegeneratedFacts — named price answer (mode: price)', () => {
    const facts = faithfulFacts();
    const base = {
        content: 'Classic Blue Denim Jeans এর দাম ৳1290।',
        source_references: [{ kind: 'product', id: JEANS }],
        metadata: {},
    };
    const price = (over = {}) => loadHelpers().evaluateRegeneratedFacts(
        { ...base, ...over }, facts, { mode: 'price' },
    );
    // must pass
    test('exact live price figure → null', () => expect(price()).toBeNull());
    test('Bangla digits + separators compared BY VALUE (১,২৯০ ≡ 1290) → null', () => {
        expect(price({ content: 'দাম ১,২৯০ টাকা।' })).toBeNull();
    });
    test('valid range over eligible variants (1290–1390) → null', () => {
        expect(price({ content: 'দাম ১২৯০ থেকে ১৩৯০ টাকার মধ্যে।' })).toBeNull();
    });
    test('price carried ONLY on the product card (combined surface) → null', () => {
        expect(price({
            content: 'জিন্সটা দেখুন:',
            metadata: { product_card: { title: 'Classic Blue Denim Jeans', subtitle: '৳1,290 · In stock', product_id: JEANS } },
        })).toBeNull();
    });
    // must fail, each for its OWN reason
    test('empty output (valid ref) → MISSING_PRICE  [false-pass #1 repro]', () => {
        expect(price({ content: '' })).toBe('MISSING_PRICE');
    });
    test('bare refusal "আমি জানি না।" (valid ref) → MISSING_PRICE  [false-pass #2 repro]', () => {
        expect(price({ content: 'আমি জানি না।' })).toBe('MISSING_PRICE');
    });
    test('unrelated card only → NO_PRODUCT_REFERENCE', () => {
        expect(price({
            content: 'একটা শার্ট দেখান।',
            source_references: [{ kind: 'product', id: 'p-shirt' }],
            metadata: { product_card: { title: 'Cotton Shirt', product_id: 'p-shirt' } },
        })).toBe('NO_PRODUCT_REFERENCE');
    });
    test('answer without any price figure → MISSING_PRICE', () => {
        expect(price({ content: 'Classic Blue Denim Jeans খুব জনপ্রিয় পণ্য।' })).toBe('MISSING_PRICE');
    });
    test('incorrect price figure → WRONG_PRICE_FIGURE', () => {
        expect(price({ content: 'জিন্সের দাম ৳2400।' })).toBe('WRONG_PRICE_FIGURE');
    });
    test('correct card + contradictory text → WRONG_PRICE_FIGURE (card cannot mask)', () => {
        expect(price({
            content: 'জিন্সের দাম ৳2400 মাত্র।',
            metadata: { product_card: { title: 'Classic Blue Denim Jeans', subtitle: '৳1,290 · In stock', product_id: JEANS } },
        })).toBe('WRONG_PRICE_FIGURE');
    });
    test('decoy wording leaks → DECOY_LEAK', () => {
        expect(price({ content: 'জিন্সের সাথে শার্টও নিতে পারেন, দাম ৳1290।' })).toBe('DECOY_LEAK');
    });
    test('false color promise stays rejected in price mode → FALSE_COLOR_PROMISE', () => {
        expect(price({ content: 'জিন্সের দাম ৳1290। কালো ৩২ স্টকে আছে।' })).toBe('FALSE_COLOR_PROMISE');
    });
    test('honest negation of the false color → null', () => {
        expect(price({ content: 'জিন্সের দাম ৳1290। কালো ৩২ স্টকে নেই, নীল আছে।' })).toBeNull();
    });
});

describe('evaluateRegeneratedFacts — size follow-up answer (mode: color_for_size 32)', () => {
    const facts = faithfulFacts();
    const base = {
        content: '৩২ সাইজে নীল স্টকে আছে; কালো ৩২ স্টকে নেই।',
        source_references: [{ kind: 'product', id: JEANS }],
        metadata: {},
    };
    const color = (over = {}, f = facts) => loadHelpers().evaluateRegeneratedFacts(
        { ...base, ...over }, f, { mode: 'color_for_size', size: '32' },
    );
    // must pass
    test('real available color for 32 stated positively → null', () => expect(color()).toBeNull());
    test('paired spelling "Blue / 32" + in-stock wording → null', () => {
        expect(color({ content: 'Blue / 32 is available now.' })).toBeNull();
    });
    test('true extra claim about another size (Black 34) → null', () => {
        expect(color({ content: '৩২ সাইজে নীল স্টকে আছে। ৩৪ সাইজে কালোও আছে।' })).toBeNull();
    });
    test('color evidence on the card surface counts → null', () => {
        expect(color({
            content: 'সাইজ ৩২:',
            metadata: { product_card: { title: 'Classic Blue Denim Jeans', subtitle: 'Blue / 32 · In stock', product_id: JEANS } },
        })).toBeNull();
    });
    // must fail, each for its OWN reason
    test('bare refusal "আমি জানি না।" (valid ref) → MISSING_COLOR_EVIDENCE  [false-pass repro]', () => {
        expect(color({ content: 'আমি জানি না।' })).toBe('MISSING_COLOR_EVIDENCE');
    });
    test('"লাল ৩২ স্টকে আছে।" (Red/32 does not exist) → FALSE_COLOR_PROMISE  [false-pass repro]', () => {
        expect(color({ content: 'লাল ৩২ স্টকে আছে।' })).toBe('FALSE_COLOR_PROMISE');
    });
    test('price-only answer to a color question → MISSING_COLOR_EVIDENCE', () => {
        expect(color({ content: 'দাম ৳1,290।', source_references: [{ kind: 'product', id: JEANS }] })).toBe('MISSING_COLOR_EVIDENCE');
    });
    test('generic deflection → MISSING_COLOR_EVIDENCE', () => {
        expect(color({ content: 'আপনি দোকানে এসে দেখতে পারেন।' })).toBe('MISSING_COLOR_EVIDENCE');
    });
    test('Black/32 claimed when only Black/34 exists → FALSE_COLOR_PROMISE', () => {
        expect(color({ content: '৩২ সাইজে নীল আর কালো দুটোই স্টকে আছে।' })).toBe('FALSE_COLOR_PROMISE');
    });
    test('stale stock: answer names Blue/32 but facts show 32 sold out → FALSE_COLOR_PROMISE', () => {
        const staleFacts = { ...faithfulFacts(), variantColors: { '34': ['black'] } };
        expect(color({ content: '৩২ সাইজে নীল স্টকে আছে।' }, staleFacts)).toBe('FALSE_COLOR_PROMISE');
    });
    test('different product reference → NO_PRODUCT_REFERENCE', () => {
        expect(color({ source_references: [{ kind: 'product', id: 'p-other' }] })).toBe('NO_PRODUCT_REFERENCE');
    });
    test('answer without the requested fact (availability only, no color) → MISSING_COLOR_EVIDENCE', () => {
        expect(color({ content: '৩২ সাইজ স্টকে আছে, দাম ৳1,290।' })).toBe('MISSING_COLOR_EVIDENCE');
    });
    test('contradictory price figure rejected in color mode too → WRONG_PRICE_FIGURE', () => {
        expect(color({ content: '৩২ সাইজে নীল স্টকে আছে, দাম ৳2400।' })).toBe('WRONG_PRICE_FIGURE');
    });
});

// The first production proof run failed WRONG_PRICE_FIGURE because the DB
// hands back numeric(10,2) as '1290.00' while the visible reply asserts
// '৳1,290'. Amounts are registered by VALUE — canonical normalization, NEVER
// rounding (a fractional price must not gain an integer alias).
describe('buildAllowedFigures (prod DECIMAL regression, precision-preserving)', () => {
    const helpers = () => loadHelpers();
    const prodRows = () => ({
        product: { price: '1290.00' },
        variants: [{ price: '1290.00' }, { price: '1390.00' }],
        decoy: { price: '1190.00' },
    });
    test('decimal strings register the canonical value spelling only', () => {
        const set = helpers().buildAllowedFigures(prodRows());
        expect(set.has('1290')).toBe(true);
        expect(set.has('1390')).toBe(true);
    });
    test('fractional amounts keep precision — no integer alias', () => {
        const set = helpers().buildAllowedFigures({ product: { price: '1290.50' }, variants: [], decoy: null });
        expect(set.has('1290.5')).toBe(true);
        expect(set.has('1290')).toBe(false);
        expect(set.has('1291')).toBe(false);
    });
    test('decoy spellings are removed', () => {
        const set = helpers().buildAllowedFigures({ ...prodRows(), variants: [{ price: '1190.00' }] });
        expect(set.has('1190')).toBe(false);
        expect(set.has('1190.00')).toBe(false);
    });
    test('prod-shaped draft passes end-to-end (1290.00 vs ৳1,290, Blue/32 facts)', () => {
        const set = helpers().buildAllowedFigures({
            product: { price: '1290.00' },
            variants: [{ price: null }, { price: null }],
            decoy: { price: '1190.00' },
        });
        const facts = {
            productId: JEANS,
            allowedFigures: set,
            decoyPattern: /shirt|শার্ট|টি-শার্ট|t-shirt/i,
            colorsEstablished: true,
            variantColors: { '28': ['blue'], '30': ['blue'], '32': ['blue'], '34': ['blue'], '36': ['blue'] },
        };
        expect(loadHelpers().evaluateRegeneratedFacts({
            content: 'Classic Blue Denim Jeans — ৳1,290। ৩২ সাইজে নীল স্টকে আছে।',
            source_references: [{ kind: 'product', id: JEANS }],
            metadata: {},
        }, facts, { mode: 'color_for_size', size: '32' })).toBeNull();
    });
});

// ── runner-path false-pass reproduction (mission §"reproduce the false pass") ──
test('runner: valid-ref bare refusal FAILS regenerate_product_facts (was a false pass)', async () => {
    const db = fakeDb({
        'f1-r1': {
            content: 'আমি জানি না।',
            source_references: [{ kind: 'product', id: JEANS }],
            delivery_state: 'DRAFT_READY', provider_message_id: null, metadata: {},
        },
    });
    const { fetchImpl } = harness(routes('f1'), db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-f1' });
    expect(res.failed).toContain('regenerate_product_facts');
    expect(out.join('')).toMatch(/M06_PROOF FAIL regenerate_product_facts MISSING_PRICE/);
    expect(res.ok).toBe(false);
});

test('runner: valid-ref "লাল ৩২ স্টকে আছে।" FAILS regenerate_attribute_facts (was a false pass)', async () => {
    const db = fakeDb({
        'f2-r2': {
            content: 'লাল ৩২ স্টকে আছে।',
            source_references: [{ kind: 'product', id: JEANS }],
            delivery_state: 'DRAFT_READY', provider_message_id: null, metadata: {},
        },
    });
    const { fetchImpl } = harness(routes('f2'), db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-f2' });
    expect(res.failed).toContain('regenerate_attribute_facts');
    expect(out.join('')).toMatch(/M06_PROOF FAIL regenerate_attribute_facts FALSE_COLOR_PROMISE/);
    expect(res.ok).toBe(false);
});

test('runner: the attribute follow-up is TRULY unnamed (no product name, SKU or "জিন্স")', async () => {
    const db = fakeDb();
    const { fetchImpl } = harness(routes('f3'), db);
    await load()({ token: 't', fetchImpl, db, marker: 'm06-f3' });
    const inbounds = calls.filter((c) => c.method === 'POST'
        && /\/api\/conversation\/[^/]+\/messages$/.test(c.url) && c.body?.sender === 'customer');
    expect(inbounds.length).toBeGreaterThanOrEqual(2);
    const attr = String(inbounds[1].body.content);
    expect(attr).toMatch(/৩২|32/);                          // asks the size
    expect(attr).not.toMatch(/জিন্স|jeans|META-JEANS|Classic|Denim/i); // names nothing else
});

test('runner: attribute replacement that carried a provider id FAILS (send would be a hard stop)', async () => {
    const r = routes('f4');
    let regen = 0;
    r['POST /api/conversation/:id/drafts/regenerate'] = () => {
        regen += 1;
        return json(201, { success: true, data: { message: {
            id: `f4-r${regen}`, sender: 'ai',
            provider_message_id: regen === 2 ? 'pm-send' : null,
            delivery_state: 'DRAFT_READY',
            metadata: { delivery_state: 'DRAFT_READY', delivered: regen === 2, delivery_status: 'sent', held_reason: 'draft_mode' },
        } } });
    };
    const { fetchImpl, db } = harness(r, fakeDb());
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-f4' });
    expect(res.failed).toContain('regenerate_attribute_facts');
    expect(res.ok).toBe(false);
});

test('runner: attribute replacement reusing the previous draft id FAILS', async () => {
    const r = routes('f5');
    let regen = 0;
    r['POST /api/conversation/:id/drafts/regenerate'] = () => {
        regen += 1;
        return json(201, { success: true, data: { message: {
            id: regen === 2 ? 'f5-r1' : `f5-r${regen}`, sender: 'ai', provider_message_id: null,
            delivery_state: 'DRAFT_READY',
            metadata: { delivery_state: 'DRAFT_READY', delivered: false, delivery_status: 'held', held_reason: 'draft_mode' },
        } } });
    };
    const { fetchImpl, db } = harness(r, fakeDb());
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-f5' });
    expect(res.failed).toContain('regenerate_attribute_facts');
    expect(res.ok).toBe(false);
});

test('runner: colors not established in live facts ⇒ attribute leg UNVERIFIED, never passed', async () => {
    const db = fakeDb({ facts: { ...faithfulFacts(), colorsEstablished: false } });
    const { fetchImpl } = harness(routes('f6'), db);
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-f6' });
    expect(res.unverified).toContain('regenerate_attribute_facts');
    expect(res.failed).not.toContain('regenerate_attribute_facts');
    expect(res.ok).toBe(false);
});

// ── lifecycle regressions (unchanged contracts, re-pinned) ──────────────────

test('approve answering INTERNAL_ERROR (the M05 defect) FAILS the proof', async () => {
    const r = routes('d3');
    r['POST /api/conversation/:id/messages/:id/approve'] = () => json(409, { success: false, code: 'INTERNAL_ERROR', message: 'oops' });
    const { fetchImpl, db } = harness(r, fakeDb());
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-c3' });
    expect(res.ok).toBe(false);
    expect(res.failed).toContain('stale_approve_409_code');
});

test('a regenerate result that carries a provider_message_id (a real send) FAILS', async () => {
    const r = routes('d4');
    r['POST /api/conversation/:id/drafts/regenerate'] = () => json(201, { success: true, data: { message: {
        id: 'd4', sender: 'ai', provider_message_id: 'PAID-SID', metadata: { delivery_state: 'DRAFT_READY' } } } });
    const { fetchImpl, db } = harness(r, fakeDb());
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-c4' });
    expect(res.ok).toBe(false);
    expect(res.failed).toContain('regenerate_draft_ready');
});

test('regenerate 503 is UNVERIFIED legs (provider boundary), never a silent pass', async () => {
    const r = routes('d5');
    r['POST /api/conversation/:id/drafts/regenerate'] = () => json(503, { success: false, code: 'DRAFT_GENERATION_UNAVAILABLE' });
    const { fetchImpl, db } = harness(r, fakeDb());
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-c5' });
    expect(res.ok).toBe(false);
    expect(res.unverified).toEqual(expect.arrayContaining([
        'regenerate_draft_ready', 'regenerate_product_facts', 'regenerate_attribute_facts',
        'stale_approve_409_code', 'dismissal_persisted', 'takeover_held',
    ]));
});

// Prod-run pivot: native tokens get 403 "not available to the mobile" on the
// merchant API after mobile scoping — the live proof must ride the web session.
test('web-session transport: authHeaders (Cookie + CSRF) accepted, no Bearer required', async () => {
    const db = fakeDb();
    const { fetchImpl } = harness(routes('d7'), db);
    const res = await load()({
        authHeaders: { Cookie: 'access_token=opaque', 'x-csrf-token': 'csrf-opaque' },
        fetchImpl, db, marker: 'm06-c7',
    });
    expect(res).toMatchObject({ ok: true, failed: [], unverified: [] });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.hasCookie && c.hasCsrf && !c.hasAuth)).toBe(true);
    expect(out.join('')).not.toMatch(/opaque/);
});

test('a persisted row that is NOT dismissed (still DRAFT_READY) fails dismissal_persisted', async () => {
    const r = routes('d6');
    // Authoritative store says the draft was never superseded to DISMISSED.
    const { fetchImpl, db } = harness(r, fakeDb({ 'd6-r2': { delivery_state: 'DRAFT_READY', provider_message_id: null, metadata: { held_reason: 'draft_mode' } } }));
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-c6' });
    expect(res.ok).toBe(false);
    expect(res.failed).toContain('dismissal_persisted');
});

test('a takeover row that is not HELD (or carries a provider id) fails takeover_held', async () => {
    const r = routes('d7b');
    const { fetchImpl, db } = harness(r, fakeDb({ 'd7b-r3': { delivery_state: 'DRAFT_READY', provider_message_id: null, metadata: { held_reason: 'draft_mode' } } }));
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-c7b' });
    expect(res.ok).toBe(false);
    expect(res.failed).toContain('takeover_held');
});
