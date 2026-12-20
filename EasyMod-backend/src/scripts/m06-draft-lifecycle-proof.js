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
 *  inbox_read              authenticated inbox list answers 200
 *  regenerate_draft_ready  POST /drafts/regenerate → 201, DRAFT_READY,
 *                          provider_message_id null, delivered false
 *  stale_approve_409_code  newer inbound, then approve the stale draft →
 *                          409 with machine code DRAFT_SUPERSEDED (the M06 fix;
 *                          M05 returned INTERNAL_ERROR here)
 *  dismissal_persisted     draft row now DISMISSED + held_reason
 *                          newer_customer_message, still provider_message_id null
 *  takeover_held           fresh draft then PATCH {hitl:true} → candidate HELD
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

function line(text) { process.stdout.write(`${text}\n`); }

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

    const result = { ok: false, legs, failed, unverified, conversationId: null, customerId: null };
    // Deployed globalErrorHandler (AppError.toJSON) emits the machine code at the
    // TOP level; controller-local early returns use error.code. Read either.
    const errCode = (j) => String((j && (j.code || (j.error && j.error.code))) || '');
    const authed = Boolean(token) || Boolean(authHeaders && Object.keys(authHeaders).length);
    if (!authed || !db) { fail('session', 'no authenticated session or db handle'); return result; }

    let conversationId = null;
    let customerId = null;
    try {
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
        customerId = cust.json?.data?.id || cust.json?.customer?.id || null;
        if (cust.status >= 400 || !customerId) {
            fail('fixture_setup', `customer status=${cust.status}`);
            return finish();
        }
        const conv = await call('POST', '/api/conversation', {
            customer_id: customerId,
            channel: 'webchat',
            channel_type: 'webchat',
            role: 'user',
            message: 'm06 synthetic webchat thread',
        });
        conversationId = conv.json?.conversation_id || conv.json?.data?.id || null;
        result.conversationId = conversationId;
        result.customerId = customerId;
        if (conv.status >= 400 || !conversationId) {
            fail('fixture_setup', `conversation status=${conv.status}`);
            return finish();
        }
        line(`M06_PROOF PASS fixture_setup (ids redacted, marker=${marker})`);

        // Known product turn with an unnamed-attribute follow-up (inbound tail).
        const inbound1 = await call('POST', `/api/conversation/${conversationId}/messages`, {
            sender: 'customer',
            message_type: 'text',
            content: `${marker} ৩২ সাইজের জিন্সটা আসলে কোন কালারের স্টকে আছে?`,
        });
        if (inbound1.status >= 400) {
            fail('fixture_setup', `inbound status=${inbound1.status}`);
            return finish();
        }

        // 3) Regenerate → 201 DRAFT_READY draft-only.
        const draft = await call('POST', `/api/conversation/${conversationId}/drafts/regenerate`, {});
        const dm = draft.json?.data?.message || draft.json?.message || null;
        const dmeta = (dm && dm.metadata) || {};
        const dstate = dm?.delivery_state || dmeta.delivery_state;
        if (draft.status === 503 || (draft.status === 409 && errCode(draft.json) === 'DRAFT_GENERATION_UNAVAILABLE')) {
            skip('regenerate_draft_ready', 'provider-boundary (status=503) — deterministic CI lane remains authoritative');
            skip('stale_approve_409_code', 'blocked-by-regenerate');
            skip('dismissal_persisted', 'blocked-by-regenerate');
            skip('takeover_held', 'blocked-by-regenerate');
            return finish();
        }
        if (draft.status !== 201 || !dm) {
            fail('regenerate_draft_ready', `status=${draft.status} code=${errCode(draft.json).slice(0, 40)}`);
            skip('stale_approve_409_code', 'blocked-by-regenerate');
            skip('dismissal_persisted', 'blocked-by-regenerate');
            skip('takeover_held', 'blocked-by-regenerate');
            return finish();
        }
        if (dm.provider_message_id != null || dstate !== 'DRAFT_READY' || dmeta.delivered === true) {
            // A regeneration that carries a provider id IS a send — hard fail.
            fail('regenerate_draft_ready', `not draft-only (state=${String(dstate).slice(0, 24)} provider_id=${dm.provider_message_id ? 'present' : 'null'})`);
            return finish();
        }
        pass('regenerate_draft_ready');

        // 4) Newer inbound supersedes; approving the stale draft must 409
        //    with the STABLE machine code (the M06 headline fix).
        const inbound2 = await call('POST', `/api/conversation/${conversationId}/messages`, {
            sender: 'customer',
            message_type: 'text',
            content: `${marker} দামটা এখনও একই?`,
        });
        if (inbound2.status >= 400) fail('fixture_setup', `inbound2 status=${inbound2.status}`);
        const approve = await call('POST',
            `/api/conversation/${conversationId}/messages/${dm.id}/approve`,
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
        const dispRow = await db.findMessage(dm.id);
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
        const draft2 = await call('POST', `/api/conversation/${conversationId}/drafts/regenerate`, {});
        const d2 = draft2.json?.data?.message || draft2.json?.message || null;
        if (draft2.status !== 201 || !d2) {
            skip('takeover_held', `regenerate2 status=${draft2.status}`);
            return finish();
        }
        const takeover = await call('PATCH', `/api/conversation/${conversationId}`, { hitl: true });
        if (takeover.status >= 400) { fail('takeover_held', `patch status=${takeover.status}`); return finish(); }
        const row2 = await db.findMessage(d2.id);
        const state2 = row2?.delivery_state || (row2?.metadata || {}).delivery_state;
        if (state2 === 'HELD' && (row2?.provider_message_id ?? null) === null) pass('takeover_held');
        else fail('takeover_held', `state=${String(state2).slice(0, 24)}`);
        return finish();
    } finally {
        if (!result.conversationId && !result.customerId) { /* nothing claimed */ }
    }

    function finish() {
        result.ok = failed.length === 0 && unverified.length === 0;
        const allConvIds = [conversationId].filter(Boolean);
        Promise.resolve()
            .then(() => db.deleteMessages(allConvIds, marker))
            .then(() => db.deleteConversation(allConvIds, marker))
            .then(() => db.deleteCustomer([customerId].filter(Boolean)))
            .then(() => line('M06_PROOF CLEANUP=OK'))
            .catch(() => line('M06_PROOF CLEANUP=FAIL'))
            .finally(() => { result.done = true; });
        // Await the cleanup chain so callers see final counts.
        return new Promise((resolve) => { const t = setInterval(() => { if (result.done) { clearInterval(t); resolve(result); } }, 5); });
    }
}

module.exports = { runM06DraftLifecycleProof };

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

        const db = {
            async findMessage(id) {
                if (!id) return null;
                const row = await Message.findByPk(id, { attributes: ['id', 'delivery_state', 'provider_message_id', 'metadata'] });
                if (!row) return null;
                let meta = row.metadata;
                if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (_) { meta = {}; } }
                return { delivery_state: row.delivery_state, provider_message_id: row.provider_message_id, metadata: meta || {} };
            },
            async deleteMessages(convIds) {
                if (!convIds.length) return 0;
                await Message.destroy({ where: { conversation_id: convIds } });
                if (ConversationTurn) await ConversationTurn.destroy({ where: { conversation_id: convIds } }).catch(() => {});
                return convIds.length;
            },
            async deleteConversation(convIds) {
                if (!convIds.length) return 0;
                await Conversation.destroy({ where: { id: convIds } });
                return convIds.length;
            },
            async deleteCustomer(custIds) {
                if (!custIds.length) return 0;
                await Customer.destroy({ where: { id: custIds } });
                return custIds.length;
            },
        };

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
            // the injected db handle in finish(); no duplicate delete here.
            const res = await runM06DraftLifecycleProof({
                authHeaders: { Cookie: cookieHeader() },
                fetchImpl: sessionFetch, db, marker,
            });
            proofOk = res.ok;
            // Counts on their own line; the VERDICT is a bare exact marker so the
            // workflow's `grep -Fxq 'M06_DRAFT_PROOF=PASS'` full-line match can fire
            // (a trailing field on the same line makes -x miss, which failed an
            // otherwise-passing run — attempts 6 & 7 proved all 5 legs then tripped here).
            line(`M06_DRAFT_PROOF_SUMMARY legs=${res.legs.length} failed=${res.failed.join(',') || 'none'} unverified=${res.unverified.join(',') || 'none'}`);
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
