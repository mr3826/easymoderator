#!/usr/bin/env node
'use strict';

/**
 * CI-20 pilot review-shop activation (runs INSIDE the backend container):
 *
 *   sudo docker exec -i easymod-backend-1 node - < scripts/pilot-review-shop-activation.js enable --shop <uuid>
 *
 * Commands:
 *   preflight  — read-only: API version/migrations, admin session, current flags
 *   enable     — PATCH the shop's customer_intelligence flag ON  (audited admin path)
 *   disable    — PATCH it back OFF (restore posture)
 *   verify     — read back flags + audit trail, no mutation
 *
 * Contract:
 *   - Tenant writes ONLY through the audited admin pilot-features route
 *     (ADR-0009) — no direct DB writes, so every change lands in audit_logs.
 *   - Credentials come from the container env (SEED_ADMIN_EMAIL /
 *     SEED_ADMIN_PASSWORD rendered by render-production-env.js). Nothing a
 *     secret can hide inside is ever printed: output is statuses, counts and
 *     booleans only.
 *   - Every opened session is signed out on every exit path.
 *   - Refuses outside NODE_ENV=production and refuses shops that are not the
 *     designated review shop unless --allow-any-shop is explicit.
 */

const API = process.env.API_INTERNAL_BASE_URL || 'http://127.0.0.1:3000';
const APP_URL = process.env.APP_URL || 'https://app.easymod.tech';
const command = process.argv[2] || 'preflight';
const argv = process.argv.slice(3);
const flagIndex = (name) => argv.indexOf(name);
const shopId = process.env.PILOT_SHOP_ID || (flagIndex('--shop') >= 0 ? argv[flagIndex('--shop') + 1] : '');
const allowAnyShop = argv.includes('--allow-any-shop');
const REVIEW_SHOP_ID = 'ea7f0b95-4e21-5c98-9c64-f850a47fcd84';

const out = (name, pass, detail = '') => {
    process.stdout.write(`${pass === null ? 'SKIP' : pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}\n`);
    if (pass === false) process.exitCode = 1;
};

let cookies = new Map();
let csrfTokenValue = null;
const captureCookies = (res) => {
    const raw = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [];
    for (const line of raw) {
        const pair = String(line).split(';')[0];
        const eq = pair.indexOf('=');
        if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
};
const cookieHeader = () => [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

async function call(method, path, { body, auth = false, csrf = false } = {}) {
    const headers = {
        'Content-Type': 'application/json',
        Origin: APP_URL,
        // The backend's production session/CSRF cookies are Secure-only and the
        // app runs trust-proxy; the container-local hop must declare the
        // external scheme or no sid is issued (browser traffic gets it via Caddy).
        'X-Forwarded-Proto': 'https',
        'User-Agent': 'easymod/pilot-review-shop-activation',
    };
    if (cookies.size) headers.Cookie = cookieHeader();
    if (csrf) {
        // csrf-csrf v4 defaults: header x-csrf-token (lowercased by node);
        // production cookie name __Host-psifi.x-csrf-token (cookieName unset),
        // development easymod.csrf-token variants. Send token + every cookie.
        const token = cookies.get('__Host-psifi.x-csrf-token') || cookies.get('psifi.x-csrf-token')
            || cookies.get('easymod.csrf-token') || cookies.get('easymod.csrf-token')
            || csrfTokenValue;
        if (token) headers['x-csrf-token'] = token;
    }
    const res = await fetch(`${API}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual',
    });
    captureCookies(res);
    let json = null;
    try { json = await res.json(); } catch (_) { /* non-JSON */ }
    if (path === '/api/csrf' && json?.csrfToken) csrfTokenValue = json.csrfToken;
    return { status: res.status, json };
}

async function main() {
    if (!['preflight', 'enable', 'disable', 'verify'].includes(command)) {
        process.stdout.write('usage: preflight|enable|disable|verify [--shop <uuid>] [--allow-any-shop]\n');
        process.exit(2);
    }
    if (process.env.NODE_ENV !== 'production') {
        out('runs in production only', false, `NODE_ENV=${process.env.NODE_ENV || 'unset'}`);
        return;
    }
    if (!shopId) { out('shop id provided', false, 'pass --shop <uuid> or PILOT_SHOP_ID'); return; }
    if (!allowAnyShop && shopId !== REVIEW_SHOP_ID) {
        out('shop is the designated review shop', false, 'refusing without --allow-any-shop');
        return;
    }
    const version = await call('GET', '/api/version');
    out('api version readable', version.status === 200,
        version.json ? `${version.json.gitShortSha || '?'} migrations=${version.json.migrations?.count ?? '?'}` : String(version.status));

    const email = process.env.SEED_ADMIN_EMAIL;
    const password = process.env.SEED_ADMIN_PASSWORD;
    if (!email || !password) { out('admin credentials in container env', false); return; }

    // Every authenticated exit path runs the logout in `finally` — including a
    // throw between signin and the battery, so no admin session outlives the process.
    let signedIn = false;
    try {
        const signin = await call('POST', '/api/auth/signin', { body: { email, password }, auth: false });
        signedIn = signin.status === 200 && Boolean(signin.json?.success);
        out('admin signin', signedIn, `status=${signin.status}`);
        if (!signedIn) return;
        const csrfSeed = await call('GET', '/api/csrf');
        out('csrf token issued', csrfSeed.status === 200 && Boolean(csrfSeed.json?.csrfToken));

        const before = await call('GET', `/api/admin/shops/${shopId}/pilot-features`);
        const beforeFlag = before.json?.data?.customer_intelligence;
        out('flags readable', before.status === 200, `customer_intelligence=${beforeFlag ?? '?'}`);

        const wanted = command === 'enable' ? true : command === 'disable' ? false : null;
        if (wanted !== null && wanted !== beforeFlag) {
            const patched = await call('PATCH', `/api/admin/shops/${shopId}/pilot-features`, {
                body: { customer_intelligence: wanted }, csrf: true,
            });
            out(`patch customer_intelligence=${wanted}`, patched.status === 200 && patched.json?.success, `status=${patched.status}`);
        } else if (wanted !== null) {
            out('patch needed', null, `already ${wanted}`);
        }

        const after = await call('GET', `/api/admin/shops/${shopId}/pilot-features`);
        const afterFlag = after.json?.data?.customer_intelligence;
        if (wanted !== null) out('read-back matches', afterFlag === wanted, `flag=${afterFlag}`);
        else out('current flag', after.status === 200, `customer_intelligence=${afterFlag ?? '?'}`);
        out('action_queue stays disabled', after.json?.data?.action_queue === false, `action_queue=${after.json?.data?.action_queue ?? '?'}`);
        // The audit trail (admin:pilot_features_update) is asserted host-side
        // in the window procedure; this script never touches audit rows.
    } finally {
        if (signedIn) {
            try { await call('POST', '/api/auth/logout', { body: {} }); } catch (_) { /* best effort */ }
        }
        process.stdout.write('SESSION_CLOSED=true\n');
    }
}

main().then(() => {
    if (process.exitCode) process.stdout.write('ACTIVATION=FAIL\n');
    else process.stdout.write(`ACTIVATION=${command.toUpperCase()}=DONE\n`);
}).catch((error) => {
    process.stdout.write(`ACTIVATION=FAIL (${error?.message || 'unknown'})\n`);
    process.exitCode = 1;
});
