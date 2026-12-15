'use strict';

/**
 * CI-20 post-seed merchant verification battery. Runs INSIDE the backend
 * container immediately after the meta-review seed (see
 * seed-meta-review-merchant.js main()), so the designated review-shop owner
 * gets a real authenticated, feature-shaped API pass with zero new accounts
 * and zero credential exposure.
 *
 * Flow: POST /api/auth/native/signin (body credentials, MOBILE_API sessions)
 * → Bearer GETs over the whole Customer Intelligence surface → native logout.
 *
 * Output contract: PASS/FAIL lines with statuses and COUNTS only. Never prints
 * a token, a password, a phone, or a merchant record. Any FAIL exits non-zero
 * so the seed workflow fails honestly.
 *
 * Adapts to the flag: customer_intelligence=true → full data battery (the
 * production window run); false → contract walls (409 FEATURE_DISABLED on
 * gated routes, which is itself the pass condition off-window).
 */

const env = process.env;
// The seed workflow executes this inside a fresh `docker run` container where
// 127.0.0.1 has no API — the battery must ride the real production edge, same
// as the browser does. Local/lab runs can still override explicitly.
const API = env.PILOT_VERIFY_API_URL || env.API_URL || 'http://127.0.0.1:3000';
const APP_URL = env.APP_URL || 'https://app.easymod.tech';
const MERCHANT_EMAIL = 'merchant@easymod.tech';

const results = [];
function record(name, pass, detail = '') {
    results.push({ name, pass, detail });
    process.stdout.write(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}\n`);
}

async function api(path, { token = null, expect } = {}) {
    const headers = { Accept: 'application/json', Origin: APP_URL };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${API}${path}`, { headers, redirect: 'manual' });
    let json = null;
    try { json = await res.json(); } catch (_) { /* non-JSON */ }
    const okStatus = expect ? res.status === expect : res.status < 400;
    record(`GET ${path} → ${res.status}${expect ? ` (want ${expect})` : ''}`, okStatus,
        json && !okStatus ? String(json.error?.code || json.message || '').slice(0, 40) : '');
    return { status: res.status, json };
}

async function runPilotReviewShopVerification({ log = console } = {}) {
    results.length = 0;
    const password = env.META_REVIEW_MERCHANT_PASSWORD;
    if (!password) {
        record('merchant password available', false);
        return false;
    }
    const signinRes = await fetch(`${API}/api/auth/native/signin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: APP_URL },
        body: JSON.stringify({ email: MERCHANT_EMAIL, password }),
    });
    const signin = await signinRes.json().catch(() => null);
    const token = signin?.data?.accessToken || null;
    record('native signin (review merchant)', signinRes.status === 200 && Boolean(token), `status=${signinRes.status}`);
    if (!token) return false;

    try {
        const status = await api('/api/customer-intelligence/status', { token });
        const flagOn = status.json?.data?.customer_intelligence === true;
        // Both flag states are valid battery targets: ON runs the data battery,
        // OFF proves the documented 409 walls. Record which mode ran.
        record(`status readable (mode=${flagOn ? 'feature-ON' : 'feature-OFF'})`,
            status.json?.data?.customer_intelligence === true || status.json?.data?.customer_intelligence === false,
            `customer_intelligence=${status.json?.data?.customer_intelligence}`);

        if (!flagOn) {
            // Off-window contract: every gated route answers 409, /status does not.
            await api('/api/customer-intelligence/overview', { token, expect: 409 });
            await api('/api/customer-intelligence/opportunities', { token, expect: 409 });
            await api('/api/customer-intelligence/product-demand', { token, expect: 409 });
        } else {
            const overview = await api('/api/customer-intelligence/overview', { token });
            record('overview counts present', typeof overview.json?.data?.total_records === 'number',
                `records=${overview.json?.data?.total_records ?? '?'} open=${overview.json?.data?.open_opportunities ?? '?'}`);

            const customers = await api('/api/customer-intelligence/customers?page=1&pageSize=20', { token });
            record('customers list shape', Array.isArray(customers.json?.data),
                `rows=${customers.json?.data?.length ?? 0} total=${customers.json?.total ?? '?'}`);
            const first = customers.json?.data?.[0] || {};
            record('list rows carry CI-06/CI-10 additions',
                Object.prototype.hasOwnProperty.call(first, 'first_delivered_at')
                && Object.prototype.hasOwnProperty.call(first, 'contact_window_open')
                && Object.prototype.hasOwnProperty.call(first, 'last_delivered_at_approximate')
                || !customers.json?.data?.length, `probe=${Object.keys(first).length} fields`);

            for (const segment of ['repeat_buyer', 'new_buyer', 'interested', 'inactive', 'follow_up_due', 'returned_history']) {
                const seg = await api(`/api/customer-intelligence/customers?segment=${segment}`, { token });
                record(`segment ${segment} echo + coverage`,
                    seg.json?.segment === segment && Boolean(seg.json?.segment_coverage),
                    `n=${seg.json?.data?.length ?? 0}/${seg.json?.total ?? 0} complete=${seg.json?.segment_coverage?.complete ?? '?'}`);
            }
            await api('/api/customer-intelligence/customers?view=opportunities&segment=inactive', { token, expect: 400 });

            const opps = await api('/api/customer-intelligence/opportunities?status=RESOLVED&sort=recent', { token });
            record('opportunities RESOLVED alias + sort echo',
                opps.json?.sort === 'recent' && typeof opps.json?.sort_definition === 'string',
                `rows=${opps.json?.data?.length ?? 0}`);
            const firstOpp = opps.json?.data?.[0] || {};
            record('opportunity contract additions',
                !opps.json?.data?.length
                || (Object.prototype.hasOwnProperty.call(firstOpp, 'expires_at')
                    && Object.prototype.hasOwnProperty.call(firstOpp, 'contactability')
                    && Object.prototype.hasOwnProperty.call(firstOpp, 'resolved_by')),
                `probe=${Object.keys(firstOpp).length} fields`);

            const summary = await api('/api/customer-intelligence/opportunities/summary?days=90', { token });
            record('summary has converted_outcomes + dismissed_by_reason',
                Boolean(summary.json?.data?.converted_outcomes) && Boolean(summary.json?.data?.dismissed_by_reason),
                `converted=${summary.json?.data?.converted_outcomes?.delivered ?? '?'}`);

            const demand = await api('/api/customer-intelligence/product-demand?days=90', { token });
            record('product-demand three-denominator shape',
                Array.isArray(demand.json?.data?.top) && Boolean(demand.json?.data?.coverage)
                && typeof demand.json?.data?.variant_questions?.linked_to_products === 'boolean'
                && demand.json?.data?.variant_questions?.linked_to_products === false,
                `products=${demand.json?.data?.top?.length ?? 0}`);

            await api(`/api/customer-intelligence/customers/${'0'.repeat(8)}-0000-4000-8000-000000000000`, { token, expect: 404 });
        }

        // Tenant walls hold regardless of the flag. When the flag is OFF the
        // router gate answers 409 BEFORE the controller's tenant-scoped 404 —
        // the expected status follows the mode.
        const anon = await fetch(`${API}/api/customer-intelligence/overview`, { headers: { Origin: APP_URL } });
        record('unauthenticated gated read → 401', anon.status === 401, `status=${anon.status}`);
        await api(`/api/customer-intelligence/customers/${'1'.repeat(8)}-1111-4111-8111-111111111111`, { token, expect: flagOn ? 404 : 409 });
        return results.every((r) => r.pass);
    } finally {
        try {
            await fetch(`${API}/api/auth/native/logout`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Origin: APP_URL, Authorization: `Bearer ${token}` },
                body: '{}',
            });
            log.log('PILOT_VERIFY_SESSION_CLOSED=true');
        } catch (_) { /* best effort */ }
    }
}

module.exports = { runPilotReviewShopVerification };

/* istanbul ignore next — executed only via the seed script inside the container */
if (require.main === module) {
    runPilotReviewShopVerification()
        .then((allPass) => {
            process.stdout.write(`PILOT_REVIEW_VERIFY=${allPass ? 'PASS' : 'FAIL'}\n`);
            process.exitCode = allPass ? 0 : 1;
        })
        .catch((error) => {
            process.stdout.write(`PILOT_REVIEW_VERIFY=FAIL (${error?.message || 'unknown'})\n`);
            process.exitCode = 1;
        });
}
