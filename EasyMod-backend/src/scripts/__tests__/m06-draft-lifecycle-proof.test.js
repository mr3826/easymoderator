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
 * during the guarded seed dispatch (PILOT_VERIFY_M06=true).
 *
 * Fail-loud contracts (M06 vs M05):
 *  - regenerate → 201 DRAFT_READY, provider_message_id null, not delivered
 *  - newer inbound + approve → 409 code === 'DRAFT_SUPERSEDED'
 *    (M05 shipped 'INTERNAL_ERROR' here — an INTERNAL_ERROR answer FAILS)
 *  - dismissal persists DISMISSED + held_reason newer_customer_message
 *  - HITL takeover → pending candidate HELD, zero sends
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
//    NEW row id per call (each regenerate inserts a fresh draft)
//  - global error handler (AppError.toJSON) emits { success:false, code } TOP-level
// The durable DISMISSED / HELD states are observed via db.findMessage (the store
// the API writes through), because the merchant transcript deliberately hides
// non-provider-confirmed and non-reviewable AI drafts.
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

// Default durable states: first draft (-r1) dismissed by newer inbound, second
// (-r2) held by takeover. Tests override via the second argument.
function fakeDb(overrides = {}) {
    return {
        deleted: { conversations: 0, messages: 0, customers: 0 },
        async findMessage(id) {
            const key = String(id);
            if (Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
            if (key.endsWith('-r1')) return { delivery_state: 'DISMISSED', provider_message_id: null, metadata: { held_reason: 'newer_customer_message' } };
            if (key.endsWith('-r2')) return { delivery_state: 'HELD', provider_message_id: null, metadata: { held_reason: 'human_active' } };
            return null;
        },
        async deleteMessages() { this.deleted.messages += 1; return 1; },
        async deleteConversation() { this.deleted.conversations += 1; return 1; },
        async deleteCustomer() { this.deleted.customers += 1; return 1; },
    };
}

const load = () => require(proofPath).runM06DraftLifecycleProof;

afterEach(() => { jest.restoreAllMocks(); jest.resetModules(); });

test('missing token → returns false without touching any route', async () => {
    const { fetchImpl, db } = harness(routes('d1'), fakeDb());
    const res = await load()({ token: null, fetchImpl, db, marker: 'm06-x' });
    expect(res.ok).toBe(false);
    expect(calls).toHaveLength(0);
});

test('happy path: all five legs pass, cleanup runs, no secrets printed', async () => {
    const db = fakeDb();
    const { fetchImpl } = harness(routes('d2'), db);
    const res = await load()({ token: 'tkn-never-print', fetchImpl, db, marker: 'm06-c2' });
    expect(res).toMatchObject({ ok: true, failed: [], unverified: [] });
    expect(res.legs.sort()).toEqual([
        'dismissal_persisted', 'inbox_read', 'regenerate_draft_ready', 'stale_approve_409_code', 'takeover_held',
    ].sort());
    expect(db.deleted.conversations).toBe(1);
    expect(out.join('')).not.toMatch(/tkn-never-print|draft_mode|superseded/);
    // every proof call rode the authenticated session
    expect(calls.every((c) => c.hasAuth)).toBe(true);
});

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

test('regenerate 503 is an UNVERIFIED leg (provider boundary), never a silent pass', async () => {
    const r = routes('d5');
    r['POST /api/conversation/:id/drafts/regenerate'] = () => json(503, { success: false, code: 'DRAFT_GENERATION_UNAVAILABLE' });
    const { fetchImpl, db } = harness(r, fakeDb());
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-c5' });
    expect(res.ok).toBe(false);
    expect(res.unverified).toContain('regenerate_draft_ready');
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
    const { fetchImpl, db } = harness(r, fakeDb({ 'd6-r1': { delivery_state: 'DRAFT_READY', provider_message_id: null, metadata: { held_reason: 'draft_mode' } } }));
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-c6' });
    expect(res.ok).toBe(false);
    expect(res.failed).toContain('dismissal_persisted');
});

test('a takeover row that is not HELD (or carries a provider id) fails takeover_held', async () => {
    const r = routes('d7b');
    const { fetchImpl, db } = harness(r, fakeDb({ 'd7b-r2': { delivery_state: 'DRAFT_READY', provider_message_id: null, metadata: { held_reason: 'draft_mode' } } }));
    const res = await load()({ token: 't', fetchImpl, db, marker: 'm06-c7b' });
    expect(res.ok).toBe(false);
    expect(res.failed).toContain('takeover_held');
});
