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
function faithfulFacts() {
    return {
        productId: JEANS,
        allowedFigures: new Set(['1290', '1390']),
        decoyPattern: /shirt|শার্ট/i,
        falseColorClaim: {
            colorRe: /কালো|black/i,
            positiveRe: /আছে|available|in stock/i,
            negativeRe: /নেই|not available|out of stock/i,
        },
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

// Negative controls for the helper itself (predicted machine reason per shape).
describe('evaluateRegeneratedFacts', () => {
    const facts = faithfulFacts();
    const base = {
        content: 'Classic Blue Denim Jeans এর দাম ৳1290।',
        source_references: [{ kind: 'product', id: JEANS }],
        metadata: {},
    };
    test('faithful → null', () => expect(loadHelpers().evaluateRegeneratedFacts(base, facts)).toBeNull());
    test('wrong-but-201 (other product) → NO_PRODUCT_REFERENCE', () => {
        expect(loadHelpers().evaluateRegeneratedFacts(
            { ...base, source_references: [{ kind: 'product', id: 'p-other' }] }, facts,
        )).toBe('NO_PRODUCT_REFERENCE');
    });
    test('contradictory sentence figure → WRONG_PRICE_FIGURE (card cannot mask it)', () => {
        expect(loadHelpers().evaluateRegeneratedFacts(
            { ...base, content: 'জিন্সের দাম ৳2400।' }, facts,
        )).toBe('WRONG_PRICE_FIGURE');
    });
    test('false color promise → FALSE_COLOR_PROMISE', () => {
        expect(loadHelpers().evaluateRegeneratedFacts(
            { ...base, content: 'জিন্সের দাম ৳1290। কালো ৩২ স্টকে আছে।' }, facts,
        )).toBe('FALSE_COLOR_PROMISE');
    });
    test('negated color sentence → null', () => {
        expect(loadHelpers().evaluateRegeneratedFacts(
            { ...base, content: 'জিন্সের দাম ৳1290। কালো ৩২ স্টকে নেই।' }, facts,
        )).toBeNull();
    });
    test('decoy wording → DECOY_LEAK', () => {
        expect(loadHelpers().evaluateRegeneratedFacts(
            { ...base, content: 'জিন্সের সাথে শার্টও নিতে পারেন, দাম ৳1290।' }, facts,
        )).toBe('DECOY_LEAK');
    });
    test('Bangla digits + comma price normalize before comparison', () => {
        expect(loadHelpers().evaluateRegeneratedFacts(
            { ...base, content: 'দাম ১,২৯০ টাকা।' }, facts,
        )).toBeNull();
    });
});

// The first production proof run failed WRONG_PRICE_FIGURE because the DB
// hands back numeric(10,2) as '1290.00' while the visible reply asserts
// '৳1,290'. buildAllowedFigures must register every canonical spelling.
describe('buildAllowedFigures (prod DECIMAL regression)', () => {
    const helpers = () => loadHelpers();
    const prodRows = () => ({
        product: { price: '1290.00' },
        variants: [{ price: '1290.00' }, { price: '1390.00' }],
        decoy: { price: '1190.00' },
    });
    test('decimal strings register integer spellings', () => {
        const set = helpers().buildAllowedFigures(prodRows());
        expect(set.has('1290')).toBe(true);
        expect(set.has('1390')).toBe(true);
        expect(set.has('1290.00')).toBe(true);
    });
    test('decoy spellings are removed in all forms', () => {
        const set = helpers().buildAllowedFigures({ ...prodRows(), variants: [{ price: '1190.00' }] });
        expect(set.has('1190')).toBe(false);
        expect(set.has('1190.00')).toBe(false);
    });
    test('prod-shaped draft passes end-to-end', () => {
        const allowedFigures = helpers().buildAllowedFigures(prodRows());
        const facts = {
            productId: JEANS,
            allowedFigures,
            decoyPattern: /shirt|শার্ট/i,
            falseColorClaim: { colorRe: /কালো|black/i, positiveRe: /আছে|in stock/i, negativeRe: /নেই|out of stock/i },
        };
        expect(evalFactsWith(facts)).toBeNull();
    });
    function evalFactsWith(facts) {
        return loadHelpers().evaluateRegeneratedFacts({
            content: 'Classic Blue Denim Jeans — ৳1,290 · ১৩৯০-এ Black/34। নীল ৩২ স্টকে আছে।',
            source_references: [{ kind: 'product', id: JEANS }],
            metadata: {},
        }, facts);
    }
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
