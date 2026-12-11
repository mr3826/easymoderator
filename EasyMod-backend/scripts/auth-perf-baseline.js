'use strict';

/**
 * M01 AUTH-18 — reproducible auth performance baseline on the DISPOSABLE
 * docker stack only (never production). Run via:
 *   node scripts/auth-perf-baseline.js
 * with DATABASE_URL/REDIS_URL pointed at docker-compose.test.yml services.
 * Writes JSON + markdown next to the M01 deliverables.
 */

process.env.NODE_ENV = 'test';
require('../tests/integration/env.js'); // disposable-DB guard + defaults

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { performance, monitorEventLoopDelay } = require('perf_hooks');
const request = require('supertest');
const { v4: uuidv4 } = require('uuid');

const app = require('../src/app');
const { sequelize } = require('../src/utils/database/database-setup');
const bcrypt = require('bcryptjs');
const { User, Tenant, Shop, UserShop, Session, AuditLog, PasswordResetToken, Subscription } = require('../src/modules/entities');
const cacheService = require('../src/utils/cache.service');

const PASSWORD = 'Baseline-Pw1!';
const OUT_DIR = path.join(__dirname, '..', '..', 'docs', 'auth-pilot-readiness-v1', 'C-verification');

const pct = (sortedArr, p) => sortedArr[Math.min(sortedArr.length - 1, Math.floor((p / 100) * sortedArr.length))] ?? null;
const stats = (samples) => {
    const s = [...samples].sort((a, b) => a - b);
    return {
        n: s.length,
        p50_ms: Number(pct(s, 50)?.toFixed(2)),
        p95_ms: Number(pct(s, 95)?.toFixed(2)),
        max_ms: Number((s[s.length - 1] ?? 0).toFixed(2)),
    };
};

async function timeIt(fn) {
    const t0 = performance.now();
    const result = await fn();
    return { ms: performance.now() - t0, result };
}

async function makeFixture(label) {
    const suffix = uuidv4();
    const tenant = await Tenant.create({ name: `perf-${label}-${suffix}` });
    const shop = await Shop.create({
        unique_code: `PF${suffix}`.slice(0, 20), tenant_id: tenant.id,
        shop_name: 'Perf Shop', name: 'Perf Shop', is_active: true,
    });
    const user = await User.create({
        email: `perf-${label}-${suffix}@example.test`,
        password: await bcrypt.hash(PASSWORD, 4), // fixtures hash cheap; hashing cost measured separately
        full_name: 'Perf', settings: {},
    });
    await UserShop.create({ user_id: user.id, shop_id: shop.id, role: 'owner', is_active: true });
    await user.update({ last_logged_shop_id: shop.id });
    return { user, shop, tenant };
}

async function destroyFixture({ user, shop, tenant }) {
    await PasswordResetToken.destroy({ where: { user_id: user.id } });
    await Session.destroy({ where: { user_id: user.id } });
    await AuditLog.destroy({ where: { user_id: user.id } });
    await Subscription.destroy({ where: { shop_id: shop.id } }).catch(() => {});
    await UserShop.destroy({ where: { user_id: user.id } });
    await User.destroy({ where: { id: user.id } });
    await Shop.destroy({ where: { id: shop.id } });
    await Tenant.destroy({ where: { id: tenant.id } });
}

async function main() {
    const startedAt = new Date().toISOString();
    const out = { startedAt, env: {}, results: {} };

    const f = await makeFixture('core');
    try {
        // ── standalone bcryptjs cost (pure JS, 12 rounds) ──────────────────
        const hashSamples = [];
        for (let i = 0; i < 10; i += 1) {
            const { ms } = await timeIt(() => bcrypt.hash(`Baseline-Pw1!${i}`, 12));
            hashSamples.push(ms);
        }
        out.results.bcryptjs_hash_rounds12 = stats(hashSamples);
        const cmpSamples = [];
        const h = await bcrypt.hash(PASSWORD, 12);
        for (let i = 0; i < 10; i += 1) cmpSamples.push((await timeIt(() => bcrypt.compare(PASSWORD, h))).ms);
        out.results.bcryptjs_compare_rounds12 = stats(cmpSamples);

        // ── signup (bcrypt-bound; users distinct so uniqueness is real) ────
        const signupSamples = [];
        const signupFixtures = [];
        for (let i = 0; i < 20; i += 1) {
            const email = `perf-signup-${i}-${crypto.randomBytes(4).toString('hex')}@example.test`;
            const { ms, result } = await timeIt(() => request(app)
                .post('/api/auth/signup')
                .send({ email, password: PASSWORD, full_name: 'Perf Signup', shop_name: 'Perf Signup', accepted_terms: true }));
            signupSamples.push(ms);
            if (result.body?.data?.user?.id) {
                signupFixtures.push({
                    user: { id: result.body.data.user.id },
                    shop: { id: result.body.data.currentShop?.id },
                    tenant: { id: null },
                });
            }
        }
        out.results.signup = stats(signupSamples);

        // ── signin ─────────────────────────────────────────────────────────
        const signinSamples = [];
        let lastAuth = null;
        for (let i = 0; i < 50; i += 1) {
            const { ms, result } = await timeIt(() => request(app)
                .post('/api/auth/signin')
                .send({ email: f.user.email, password: PASSWORD }));
            if (result.status !== 200) throw new Error(`signin ${i} -> ${result.status}`);
            lastAuth = result;
            signinSamples.push(ms);
        }
        out.results.signin = stats(signinSamples);

        // ── refresh (CAS rotation path) ────────────────────────────────────
        const refreshSamples = [];
        let cookie = (lastAuth.headers['set-cookie'] || []).find((c) => c.startsWith('refresh_token='))?.split(';')[0];
        for (let i = 0; i < 50; i += 1) {
            const { ms, result } = await timeIt(() => request(app)
                .post('/api/auth/refresh')
                .set('Cookie', [cookie]));
            if (result.status !== 200) throw new Error(`refresh ${i} -> ${result.status}`);
            cookie = (result.headers['set-cookie'] || []).find((c) => c.startsWith('refresh_token='))?.split(';')[0];
            refreshSamples.push(ms);
        }
        out.results.refresh = stats(refreshSamples);

        // ── concurrent signins + event-loop pressure ───────────────────────
        const histogram = monitorEventLoopDelay({ resolution: 10 });
        histogram.enable();
        const wall0 = performance.now();
        const concurrent = await Promise.all(Array.from({ length: 10 }, () => request(app)
            .post('/api/auth/signin')
            .send({ email: f.user.email, password: PASSWORD })));
        const wallMs = performance.now() - wall0;
        histogram.disable();
        out.results.concurrent_10_signins = {
            wall_ms: Number(wallMs.toFixed(2)),
            statuses: concurrent.map((r) => r.status),
            event_loop_delay_ms: {
                mean: Number((histogram.mean / 1e6).toFixed(2)),
                p99: Number((histogram.percentile(99) / 1e6).toFixed(2)),
                max: Number((histogram.max / 1e6).toFixed(2)),
            },
        };

        // ── middleware overhead: authenticated /me, cold vs warm cache ─────
        // Re-signin for a clean access cookie (post-rotation state).
        const fresh = await request(app).post('/api/auth/signin').send({ email: f.user.email, password: PASSWORD });
        const access = (fresh.headers['set-cookie'] || []).find((c) => c.startsWith('access_token='))?.split(';')[0]?.replace('access_token=', '');
        const coldSamples = [];
        await cacheService.delete(`user:${f.user.id}:token_version`).catch(() => {});
        await cacheService.delete(`user:${f.user.id}:active`).catch(() => {});
        {
            const { ms } = await timeIt(() => request(app).get('/api/auth/me').set('Authorization', `Bearer ${access}`));
            coldSamples.push(ms);
        }
        const warmSamples = [];
        for (let i = 0; i < 100; i += 1) {
            warmSamples.push((await timeIt(() => request(app).get('/api/auth/me').set('Authorization', `Bearer ${access}`))).ms);
        }
        out.results.middleware_cold_cache = { n: 1, p50_ms: Number(coldSamples[0].toFixed(2)) };
        out.results.middleware_warm_cache = stats(warmSamples);

        // baseline: unauthenticated 401 on same route for delta context
        const anonSamples = [];
        for (let i = 0; i < 20; i += 1) {
            anonSamples.push((await timeIt(() => request(app).get('/api/auth/me'))).ms);
        }
        out.results.anonymous_401_baseline = stats(anonSamples);

        for (const s of signupFixtures) {
            await Subscription.destroy({ where: { shop_id: s.shop.id } }).catch(() => {});
            await UserShop.destroy({ where: { user_id: s.user.id } }).catch(() => {});
            await User.destroy({ where: { id: s.user.id } }).catch(() => {});
            await Shop.destroy({ where: { id: s.shop.id } }).catch(() => {});
        }
    } finally {
        await destroyFixture(f);
    }

    out.env = {
        node: process.version,
        platform: process.platform,
        pg: '16-alpine (docker-compose.test.yml)',
        redis: '7-alpine (docker-compose.test.yml)',
        git: require('child_process').execSync('git rev-parse HEAD', { cwd: path.join(__dirname, '..') }).toString().trim(),
        bcryptjs: '3.0.3',
        measured_at: new Date().toISOString(),
    };

    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'perf-baseline.json'), JSON.stringify(out, null, 2));
    const md = [
        '# M01 AUTH-18 — auth performance baseline (disposable stack)', '',
        '```', JSON.stringify(out, null, 2), '```', '',
    ].join('\n');
    fs.writeFileSync(path.join(OUT_DIR, 'perf-baseline.md'), md);
    console.log(JSON.stringify(out.results, null, 2));
    await sequelize.close();
    process.exit(0);
}

main().catch((error) => {
    console.error('PERF BASELINE FAILED:', error);
    process.exit(1);
});
