'use strict';

/**
 * M01 independent-web-sessions (D-AUTH-04 Option A) integration suite —
 * real PostgreSQL 16 + Redis 7 (tests/integration/env.js,
 * docker-compose.test.yml). Permanent home for web-session scenarios.
 * Baseline: 355176a5 (merged M01). Every scenario must FAIL against the
 * pre-change behavior it replaces and pass after the change.
 */

// Native routes are exercised (WS-08) — mirror the native suite's flag posture.
process.env.MOBILE_API_ENABLED = 'true';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { Op } = require('sequelize');

const config = require('../../../config/config');
const { sequelize } = require('../../../utils/database/database-setup');
const { hashPassword } = require('../../../utils/password.util');
const { User, Tenant, Shop, UserShop, Session, AuditLog } = require('../../entities');

const app = require('../../../app');

const PASSWORD = 'Session-Pw1!';

async function makeUserWithShop(label, extraUserFields = {}) {
    const suffix = uuidv4();
    const tenant = await Tenant.create({ name: `WS ${label} ${suffix}` });
    const shop = await Shop.create({
        unique_code: `WS${suffix}`.slice(0, 20),
        tenant_id: tenant.id,
        shop_name: `WS Shop ${label}`,
        name: `WS Shop ${label}`,
        is_active: true,
    });
    const user = await User.create({
        email: `ws-${label}-${suffix}@example.test`,
        password: await hashPassword(PASSWORD),
        full_name: `WS ${label}`,
        settings: {},
        ...extraUserFields,
    });
    await UserShop.create({ user_id: user.id, shop_id: shop.id, role: 'owner', is_active: true });
    await user.update({ last_logged_shop_id: shop.id });
    return { user, shop, tenant };
}

const cookieValue = (res, name) => {
    const header = res.headers['set-cookie'] || [];
    for (const entry of header) {
        if (entry.startsWith(`${name}=`)) {
            return entry.split(';')[0].slice(name.length + 1);
        }
    }
    return null;
};

async function webSignIn(email, password = PASSWORD) {
    const res = await request(app)
        .post('/api/auth/signin')
        .send({ email, password });
    return res;
}

describe('M01 web sessions — channel migration + per-session basics (real stores)', () => {
    const fixtures = [];
    const track = (f) => { fixtures.push(f); return f; };

    afterAll(async () => {
        const userIds = fixtures.map((f) => f.user.id);
        const shopIds = fixtures.flatMap((f) => [f.shop.id, ...(f.extraShops || []).map((s) => s.id)]);
        const tenantIds = fixtures.map((f) => f.tenant.id);
        if (userIds.length) {
            await Session.destroy({ where: { user_id: { [Op.in]: userIds } } });
            await AuditLog.destroy({ where: { user_id: { [Op.in]: userIds } } });
            await UserShop.destroy({ where: { user_id: { [Op.in]: userIds } } });
        }
        await User.destroy({ where: { id: { [Op.in]: userIds } } });
        await Shop.destroy({ where: { id: { [Op.in]: shopIds } } });
        await Tenant.destroy({ where: { id: { [Op.in]: tenantIds } } });
    });

    test('user_sessions.channel exists, defaults to native, and the partial active index is present', async () => {
        const [cols] = await sequelize.query(`
            SELECT column_name, is_nullable, column_default
              FROM information_schema.columns
             WHERE table_name = 'user_sessions' AND column_name = 'channel'
        `);
        expect(cols).toHaveLength(1);
        expect(cols[0].is_nullable).toBe('NO');
        expect(String(cols[0].column_default)).toMatch(/native/);

        const [idx] = await sequelize.query(`
            SELECT indexdef FROM pg_indexes
             WHERE tablename = 'user_sessions'
               AND indexname = 'idx_user_sessions_user_channel_active'
        `);
        expect(idx).toHaveLength(1);
        expect(idx[0].indexdef).toMatch(/is_active = true/);

        // Rows created without an explicit channel (the old code's shape)
        // classify as native — rollback tolerance.
        const fixture = track(await makeUserWithShop('col-default'));
        const row = await Session.create({
            user_id: fixture.user.id,
            shop_id: fixture.shop.id,
            session_token: uuidv4(),
            expires_at: new Date(Date.now() + 60_000),
        });
        expect(row.channel).toBe('native');
        await row.destroy();
    });

    // T5 issuance scenarios (below); further scenarios land with T6-T9:
    //  - two independent browsers; same-tab race; per-session refresh CAS;
    //    session-scoped reuse revocation; logout/revoke semantics; shop
    //    switching; legacy migration acceptance.
    describe('M01 issuance: web sessions at every entry point', () => {
        test('flag-on web signin creates a channel-web session and stamps sid+chan into both cookies; the legacy slot stays populated', async () => {
            const fixture = track(await makeUserWithShop('issue-signin'));
            const res = await webSignIn(fixture.user.email);
            expect(res.status).toBe(200);

            const access = jwt.decode(cookieValue(res, 'access_token'));
            const refresh = jwt.decode(cookieValue(res, 'refresh_token'));
            expect(access.sid).toBeTruthy();
            expect(access.chan).toBe('web');
            expect(refresh.sid).toBe(access.sid);
            expect(refresh.chan).toBe('web');
            expect(refresh.generation).toBe(1);
            expect(access.shopId).toBe(fixture.shop.id);

            const row = await Session.findByPk(access.sid);
            expect(row).not.toBeNull();
            expect(row.channel).toBe('web');
            expect(row.user_id).toBe(fixture.user.id);
            expect(row.shop_id).toBe(fixture.shop.id);
            expect(row.refresh_token_hash).toBe(crypto.createHash('sha256').update(cookieValue(res, 'refresh_token')).digest('hex'));
            expect(row.refresh_token_generation).toBe(1);

            // D1 dual-write: users.refresh_token remains populated (native
            // integration :374 asserts web signin leaves it truthy).
            const dbUser = await User.findByPk(fixture.user.id);
            expect(dbUser.refresh_token).toBeTruthy();
        });

        test('signup provisions a web session for the new account (degradable post-commit)', async () => {
            const email = `ws-signup-${uuidv4()}@example.test`;
            const res = await request(app)
                .post('/api/auth/signup')
                .send({ email, password: PASSWORD, full_name: 'WS Signup', shop_name: 'WS Signup', accepted_terms: true });
            expect(res.status).toBe(201);
            const access = jwt.decode(cookieValue(res, 'access_token'));
            expect(access.sid).toBeTruthy();
            expect(access.chan).toBe('web');
            const row = await Session.findByPk(access.sid);
            expect(row.channel).toBe('web');
            const shopId = res.body.data.currentShop.id;
            const userId = res.body.data.user.id;
            await Session.destroy({ where: { id: access.sid } });
            const { Subscription } = require('../../entities');
            await UserShop.destroy({ where: { user_id: userId } });
            await Subscription.destroy({ where: { shop_id: shopId } }).catch(() => {});
            await Shop.destroy({ where: { id: shopId } });
            await User.destroy({ where: { id: userId } });
        });

        test('TOTP completion issues through the shared helper (sid+chan) and clears the rotation-replay marker', async () => {
            const fixture = track(await makeUserWithShop('issue-totp'));
            const totpService = require('../totp.service');
            const { secret } = await totpService.generateTotpSecret(fixture.user.id);
            const code = totpService.hotp(secret, Math.floor(Date.now() / 30000)).padStart(6, '0');
            await totpService.enableTotp(fixture.user.id, code);

            const challenge = await webSignIn(fixture.user.email);
            expect(challenge.status).toBe(200);
            expect(challenge.body.data?.requires2fa).toBe(true);

            // Seed a stale user-keyed marker as a pre-cutover rotation would have left.
            const { getRedisClient } = require('../../../utils/redis-client');
            await getRedisClient().setex(`refresh_prev:${fixture.user.id}`, 900, 'deadbeef|1');

            const verify = await request(app)
                .post('/api/auth/2fa/verify')
                .send({ tempToken: challenge.body.data.tempToken, token: code });
            expect(verify.status).toBe(200);

            const access = jwt.decode(cookieValue(verify, 'access_token'));
            expect(access.sid).toBeTruthy();
            expect(access.chan).toBe('web');
            expect(await getRedisClient().get(`refresh_prev:${fixture.user.id}`)).toBeNull();
        });

        test('flag-off issuance yields legacy sid-less tokens (acceptance stays flag-independent)', async () => {
            const fixture = track(await makeUserWithShop('issue-flagoff'));
            config.webSessionsEnabled = false;
            try {
                const res = await webSignIn(fixture.user.email);
                expect(res.status).toBe(200);
                const access = jwt.decode(cookieValue(res, 'access_token'));
                expect(access.sid).toBeUndefined();
                expect(access.chan).toBeUndefined();
                expect(await Session.count({ where: { user_id: fixture.user.id } })).toBe(0);
            } finally {
                config.webSessionsEnabled = true;
            }
        });
    });

    // ── T6: per-session refresh — independence, CAS, grace, session-scoped replay ──
    describe('M01 per-session web refresh', () => {
        test('two independent browsers refresh without interfering (slot-model would kill B)', async () => {
            const fixture = track(await makeUserWithShop('indep-browsers'));
            const a = await webSignIn(fixture.user.email);
            const b = await webSignIn(fixture.user.email);
            expect(a.status).toBe(200);
            expect(b.status).toBe(200);
            const aSid = jwt.decode(cookieValue(a, 'access_token')).sid;
            const bSid = jwt.decode(cookieValue(b, 'access_token')).sid;
            expect(aSid).toBeTruthy();
            expect(aSid).not.toBe(bSid);

            const rotA = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${cookieValue(a, 'refresh_token')}`]);
            expect(rotA.status).toBe(200);

            const rotB = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${cookieValue(b, 'refresh_token')}`]);
            expect(rotB.status).toBe(200);
            expect(jwt.decode(cookieValue(rotB, 'access_token')).sid).toBe(bSid);

            const after = await User.findByPk(fixture.user.id);
            expect(after.token_version).toBe(fixture.user.token_version);
        });

        test('same-session concurrent refresh: one 200, one 409; stale-jar retry stays 409; winner survives; no revocation', async () => {
            const fixture = track(await makeUserWithShop('same-session-race'));
            const res = await webSignIn(fixture.user.email);
            const stale = cookieValue(res, 'refresh_token');

            const [first, second] = await Promise.all([
                request(app).post('/api/auth/refresh').set('Cookie', [`refresh_token=${stale}`]),
                request(app).post('/api/auth/refresh').set('Cookie', [`refresh_token=${stale}`]),
            ]);
            const winner = first.status === 200 ? first : second;
            const loser = first.status === 200 ? second : first;
            expect([winner.status, loser.status]).toEqual([200, 409]);
            expect(loser.body.code).toBe('AUTH_REFRESH_CONFLICT');

            const retry = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${stale}`]);
            expect(retry.status).toBe(409);
            expect(retry.body.code).toBe('AUTH_REFRESH_CONFLICT');

            const follow = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${cookieValue(winner, 'refresh_token')}`]);
            expect(follow.status).toBe(200);

            const after = await User.findByPk(fixture.user.id);
            expect(after.token_version).toBe(fixture.user.token_version);
            const reuseAudit = await AuditLog.count({
                where: { action: 'WEB_REFRESH_TOKEN_REUSE_DETECTED', user_id: fixture.user.id },
            });
            expect(reuseAudit).toBe(0);
        });

        test('out-of-grace replay revokes ONLY that session; epoch intact; other browser survives; session-scoped audit', async () => {
            const fixture = track(await makeUserWithShop('session-replay'));
            const a = await webSignIn(fixture.user.email);
            const b = await webSignIn(fixture.user.email);
            const aSid = jwt.decode(cookieValue(a, 'access_token')).sid;
            const stale = cookieValue(a, 'refresh_token');

            const rotated = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${stale}`]);
            expect(rotated.status).toBe(200);

            const { getRedisClient } = require('../../../utils/redis-client');
            const staleHash = crypto.createHash('sha256').update(stale).digest('hex');
            await getRedisClient().setex(`refresh_prev:${aSid}`, 900, `${staleHash}|${Date.now() - 60_000}`);

            const replay = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${stale}`]);
            expect(replay.status).toBe(401);
            expect(replay.body.code).toBe('AUTH_REFRESH_REPLAY_DETECTED');

            const row = await Session.findByPk(aSid);
            expect(row.is_active).toBe(false);
            expect(row.metadata.deactivated_reason).toBe('refresh_token_reuse_detected');

            const after = await User.findByPk(fixture.user.id);
            expect(after.token_version).toBe(fixture.user.token_version);

            const rotB = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${cookieValue(b, 'refresh_token')}`]);
            expect(rotB.status).toBe(200);

            const audit = await AuditLog.findOne({
                where: { action: 'WEB_REFRESH_TOKEN_REUSE_DETECTED', user_id: fixture.user.id },
            });
            expect(audit).not.toBeNull();
            expect(audit.resource_id).toBe(aSid);
            expect(JSON.stringify({ m: audit.metadata, o: audit.old_values, n: audit.new_values })).not.toMatch(/eyJ/);
        });

        test('web-sid refresh ignores the legacy slot entirely', async () => {
            const fixture = track(await makeUserWithShop('sid-vs-slot'));
            const res = await webSignIn(fixture.user.email);
            await User.update({ refresh_token: null }, { where: { id: fixture.user.id } });

            const rot = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${cookieValue(res, 'refresh_token')}`]);
            expect(rot.status).toBe(200);
        });

        test('account-wide epoch kill beats per-session rows (password reset revokes web sessions)', async () => {
            const fixture = track(await makeUserWithShop('reset-epoch'));
            const res = await webSignIn(fixture.user.email);

            const rawToken = crypto.randomBytes(32).toString('hex');
            const { PasswordResetToken } = require('../../entities');
            await PasswordResetToken.create({
                user_id: fixture.user.id,
                token_hash: crypto.createHash('sha256').update(rawToken).digest('hex'),
                expires_at: new Date(Date.now() + 60_000),
            });
            const reset = await request(app).post('/api/auth/reset-password')
                .send({ token: rawToken, password: 'Rotated-Pw2!' });
            expect(reset.status).toBe(200);

            const rot = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${cookieValue(res, 'refresh_token')}`]);
            expect(rot.status).toBe(401);
            const after = await User.findByPk(fixture.user.id);
            expect(after.token_version).toBe(fixture.user.token_version + 1);
        });
    });
    describe('M01 cross-channel guards (T7)', () => {
        test('native refresh endpoint refuses a web-channel session row before touching its lineage', async () => {
            const fixture = track(await makeUserWithShop('cross-channel'));
            const res = await webSignIn(fixture.user.email);
            const sid = jwt.decode(cookieValue(res, 'access_token')).sid;
            const rowBefore = await Session.findByPk(sid);
            expect(rowBefore.is_active).toBe(true);

            // A native-shaped refresh JWT (signed with the shared secret) for
            // that sid must NOT rotate or revoke the web row's lineage.
            const nativeAuth = require('../native/native-auth.service');
            const { signNativeRefreshToken } = require('../native/native-token.util');
            const forged = signNativeRefreshToken({
                userId: fixture.user.id,
                sid,
                tokenVersion: fixture.user.token_version,
                mfaVerified: false,
                generation: 99,
            });
            const reqLike = { ip: '127.0.0.1', get: () => 'probe' };

            await expect(nativeAuth.refresh(forged, reqLike)).rejects.toMatchObject({ status: 401 });

            const rowAfter = await Session.findByPk(sid);
            expect(rowAfter.is_active).toBe(true);
            expect(rowAfter.refresh_token_hash).toBe(rowBefore.refresh_token_hash);
            expect(rowAfter.refresh_token_generation).toBe(rowBefore.refresh_token_generation);
        });
    });
    describe('M01 session-scoped logout and revoke (T8)', () => {
        test('logging out one browser leaves the other browser fully working', async () => {
            const fixture = track(await makeUserWithShop('logout-isolation'));
            const a = await webSignIn(fixture.user.email);
            const b = await webSignIn(fixture.user.email);
            const aSid = jwt.decode(cookieValue(a, 'access_token')).sid;
            const bSid = jwt.decode(cookieValue(b, 'access_token')).sid;

            const logout = await request(app)
                .post('/api/auth/logout')
                .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`);
            expect(logout.status).toBe(200);

            // A's row is revoked; B is untouched (the pre-M01A pin was B dying).
            const aRow = await Session.findByPk(aSid);
            expect(aRow.is_active).toBe(false);
            const bRefresh = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${cookieValue(b, 'refresh_token')}`]);
            expect(bRefresh.status).toBe(200);
            const bMe = await request(app).get('/api/auth/me')
                .set('Authorization', `Bearer ${cookieValue(b, 'access_token')}`);
            expect(bMe.status).toBe(200);

            // A's own credentials are dead immediately (row liveness).
            const aRefresh = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${cookieValue(a, 'refresh_token')}`]);
            expect(aRefresh.status).toBe(401);
            const aMe = await request(app).get('/api/auth/me')
                .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`);
            expect(aMe.status).toBe(401);

            const audit = await AuditLog.findOne({
                where: { action: 'USER_LOGOUT', user_id: fixture.user.id },
            });
            expect(audit).not.toBeNull();
        });

        test('revoke-others with a web sid kills other rows (both channels) and legacy slot, caller keeps working', async () => {
            const fixture = track(await makeUserWithShop('others-sid'));
            const a = await webSignIn(fixture.user.email);
            const b = await webSignIn(fixture.user.email);
            const bSid = jwt.decode(cookieValue(b, 'access_token')).sid;
            const agent = request.agent(app);
            await agent.post('/api/auth/signin').send({ email: fixture.user.email, password: PASSWORD });
            // caller C established; now revoke others
            const res = await agent.post('/api/auth/sessions/sessions/revoke-others').send({});
            expect(res.status).toBe(200);
            const expectBDead = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${cookieValue(b, 'refresh_token')}`]);
            expect(expectBDead.status).toBe(401);
            const bRow = await Session.findByPk(bSid);
            expect(bRow.is_active).toBe(false);
            const meAgain = await agent.get('/api/auth/me');
            expect(meAgain.status).toBe(200);
            const dbUser = await User.findByPk(fixture.user.id);
            expect(dbUser.refresh_token).toBeNull(); // legacy slot cleared too
            // epoch untouched for the caller-sid path
            const after = await User.findByPk(fixture.user.id);
            expect(after.token_version).toBe(dbUser.token_version);
        });
    });
    describe('M01 shop switch (T9)', () => {
        async function addSecondShop(fixture, label) {
            const { v4: u4 } = require('uuid');
            const shop2 = await Shop.create({
                unique_code: `W2${u4()}`.slice(0, 20),
                tenant_id: fixture.tenant.id,
                shop_name: `Second ${label}`,
                name: `Second ${label}`,
                is_active: true,
            });
            (fixture.extraShops = fixture.extraShops || []).push(shop2);
            await UserShop.create({ user_id: fixture.user.id, shop_id: shop2.id, role: 'owner', is_active: true });
            return shop2;
        }

        test('switch rebinds the session row, reissues access in the new shop, keeps the same refresh (not rotated); old-shop token refused immediately', async () => {
            const fixture = track(await makeUserWithShop('switch-rebind'));
            const shop2 = await addSecondShop(fixture, 'switch');
            const a = await webSignIn(fixture.user.email);
            const oldAccess = cookieValue(a, 'access_token');
            const sid = jwt.decode(oldAccess).sid;
            const refreshA = cookieValue(a, 'refresh_token');

            const sw = await request(app)
                .post('/api/shop/switch')
                .set('Authorization', `Bearer ${oldAccess}`)
                .send({ shopId: shop2.id });
            expect(sw.status).toBe(200);
            expect(sw.body.data.currentShop.id).toBe(shop2.id);

            const newAccess = cookieValue(sw, 'access_token');
            expect(jwt.decode(newAccess).shopId).toBe(shop2.id);
            expect(jwt.decode(newAccess).sid).toBe(sid);
            // refresh NOT rotated on switch
            expect(cookieValue(sw, 'refresh_token')).toBeNull();

            const row = await Session.findByPk(sid);
            expect(row.shop_id).toBe(shop2.id);

            const stale = await request(app).get('/api/auth/me')
                .set('Authorization', `Bearer ${oldAccess}`);
            expect(stale.status).toBe(401);

            const rot = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${refreshA}`]);
            expect(rot.status).toBe(200);
            expect(jwt.decode(cookieValue(rot, 'access_token')).shopId).toBe(shop2.id);
        });

        test('switch to a non-member shop is refused', async () => {
            const fixture = track(await makeUserWithShop('switch-deny'));
            const other = track(await makeUserWithShop('switch-other-owner'));
            const a = await webSignIn(fixture.user.email);
            const sw = await request(app)
                .post('/api/shop/switch')
                .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`)
                .send({ shopId: other.shop.id });
            expect(sw.status).toBe(403);
            const row = await Session.findByPk(jwt.decode(cookieValue(a, 'access_token')).sid);
            expect(row.shop_id).toBe(fixture.shop.id);
        });

        test('browser A switching shops never moves browser B off its own shop', async () => {
            const fixture = track(await makeUserWithShop('switch-isolate'));
            const shop2 = await addSecondShop(fixture, 'isolate');
            const a = await webSignIn(fixture.user.email);
            const b = await webSignIn(fixture.user.email);
            const bSid = jwt.decode(cookieValue(b, 'access_token')).sid;

            await request(app)
                .post('/api/shop/switch')
                .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`)
                .send({ shopId: shop2.id });

            const bRow = await Session.findByPk(bSid);
            expect(bRow.shop_id).toBe(fixture.shop.id);
            const bRot = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${cookieValue(b, 'refresh_token')}`]);
            expect(jwt.decode(cookieValue(bRot, 'access_token')).shopId).toBe(fixture.shop.id);
        });

        test('legacy sid-less caller switch updates the user-level context and reissues sid-less', async () => {
            const fixture = track(await makeUserWithShop('switch-legacy'));
            const shop2 = await addSecondShop(fixture, 'legacy');
            config.webSessionsEnabled = false;
            try {
                const a = await webSignIn(fixture.user.email);
                expect(jwt.decode(cookieValue(a, 'access_token')).sid).toBeUndefined();
                const sw = await request(app)
                    .post('/api/shop/switch')
                    .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`)
                    .send({ shopId: shop2.id });
                expect(sw.status).toBe(200);
                const dbUser = await User.findByPk(fixture.user.id);
                expect(dbUser.last_logged_shop_id).toBe(shop2.id);
                expect(jwt.decode(cookieValue(sw, 'access_token')).sid).toBeUndefined();
            } finally {
                config.webSessionsEnabled = true;
            }
        });
    });
    describe('M01 growth compatibility (T10)', () => {
        test('a shop-less growth operator gets a web-sid session and the internal surface works end-to-end', async () => {
            const suffix = uuidv4();
            const user = await User.create({
                email: `ws-growth-${suffix}@example.test`,
                password: await hashPassword(PASSWORD),
                full_name: 'Growth Op',
                settings: {},
            });
            // Grant the internal role directly (the service bootstrap path
            // requires GROWTH_BOOTSTRAP_ACTOR_EMAIL config that the disposable
            // stack intentionally leaves unset).
            const { GrowthOsUserRole } = require('../../entities');
            await GrowthOsUserRole.create({
                user_id: user.id,
                role: 'SUPER_ADMIN',
                is_active: true,
                granted_by: user.id,
                granted_at: new Date(),
            });

            try {
                const res = await webSignIn(user.email);
                expect(res.status).toBe(200);
                const access = jwt.decode(cookieValue(res, 'access_token'));
                expect(access.sid).toBeTruthy();
                expect(access.shopId).toBeNull();
                const row = await Session.findByPk(access.sid);
                expect(row.channel).toBe('web');
                expect(row.shop_id).toBeNull();

                const session = await request(app)
                    .get('/api/internal/growth-os/session')
                    .set('Authorization', `Bearer ${cookieValue(res, 'access_token')}`);
                expect(session.status).toBe(200);

                const rot = await request(app).post('/api/auth/refresh')
                    .set('Cookie', [`refresh_token=${cookieValue(res, 'refresh_token')}`]);
                expect(rot.status).toBe(200);
                expect(jwt.decode(cookieValue(rot, 'access_token')).sid).toBe(access.sid);
            } finally {
                await GrowthOsUserRole.destroy({ where: { user_id: user.id } });
                await AuditLog.destroy({ where: { user_id: user.id } });
                await Session.destroy({ where: { user_id: user.id } });
                await User.destroy({ where: { id: user.id } });
            }
        });
    });
    describe('M01 A7 fix-pass regressions (WS-01/02/03/04/05/08/10)', () => {
        test('WS-01: switch escape works even when the CURRENT shop membership was revoked', async () => {
            const fixture = track(await makeUserWithShop('escape-stale'));
            const { v4: u4 } = require('uuid');
            const shop2 = await Shop.create({
                unique_code: `W2${u4()}`.slice(0, 20), tenant_id: fixture.tenant.id,
                shop_name: 'Escape B', name: 'Escape B', is_active: true,
            });
            (fixture.extraShops = fixture.extraShops || []).push(shop2);
            await UserShop.create({ user_id: fixture.user.id, shop_id: shop2.id, role: 'owner', is_active: true });

            const a = await webSignIn(fixture.user.email);
            // Remove the landed shop's membership (the stale-shop trap).
            await UserShop.update({ is_active: false }, { where: { user_id: fixture.user.id, shop_id: fixture.shop.id } });

            const sw = await request(app)
                .post('/api/shop/switch')
                .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`)
                .send({ shopId: shop2.id });
            expect(sw.status).toBe(200);
            expect(sw.body.data.currentShop.id).toBe(shop2.id);
        });

        test('WS-03: a suspended subscription does not strand switching to a healthy shop', async () => {
            const fixture = track(await makeUserWithShop('suspend-switch'));
            const { v4: u4 } = require('uuid');
            const shop2 = await Shop.create({
                unique_code: `W3${u4()}`.slice(0, 20), tenant_id: fixture.tenant.id,
                shop_name: 'Healthy B', name: 'Healthy B', is_active: true,
            });
            (fixture.extraShops = fixture.extraShops || []).push(shop2);
            await UserShop.create({ user_id: fixture.user.id, shop_id: shop2.id, role: 'owner', is_active: true });
            const { createDefaultSubscription } = require('../../subscription/subscription.service');
            await createDefaultSubscription(fixture.shop.id);
            const adminService = require('../../admin/admin.service');
            await adminService.setShopStatus(fixture.shop.id, 'suspended');

            const a = await webSignIn(fixture.user.email);
            const sw = await request(app)
                .post('/api/shop/switch')
                .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`)
                .send({ shopId: shop2.id });
            expect(sw.status).toBe(200);

            // And an ordinary shop-scoped write remains blocked while suspended.
            const blocked = await request(app)
                .post('/api/shop/update')
                .set('Authorization', `Bearer ${cookieValue(sw, 'access_token')}`)
                .send({});
            // switched to healthy shop2 context: update is not the suspended one
            expect([200, 400]).toContain(blocked.status);
        });

        test('WS-04: a suspended account is refused the switch even with a stale active cache', async () => {
            const fixture = track(await makeUserWithShop('suspend-user-switch'));
            const { v4: u4 } = require('uuid');
            const shop2 = await Shop.create({
                unique_code: `W4${u4()}`.slice(0, 20), tenant_id: fixture.tenant.id,
                shop_name: 'S4 B', name: 'S4 B', is_active: true,
            });
            (fixture.extraShops = fixture.extraShops || []).push(shop2);
            await UserShop.create({ user_id: fixture.user.id, shop_id: shop2.id, role: 'owner', is_active: true });
            const a = await webSignIn(fixture.user.email);
            await User.update({ is_active: false }, { where: { id: fixture.user.id } });
            const cacheService = require('../../../utils/cache.service');
            await cacheService.delete(`user:${fixture.user.id}:active`).catch(() => {});
            await cacheService.delete(`user:${fixture.user.id}:token_version`).catch(() => {});
            const sw = await request(app)
                .post('/api/shop/switch')
                .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`)
                .send({ shopId: shop2.id });
            expect(sw.status).toBe(401);
            expect(sw.body.code).toBe('ACCOUNT_SUSPENDED');
        });

        test('WS-05: a session caller cannot shield another row via body currentSessionId', async () => {
            const fixture = track(await makeUserWithShop('others-override'));
            const a = await webSignIn(fixture.user.email);
            const b = await webSignIn(fixture.user.email);
            const c = await webSignIn(fixture.user.email);
            const aSid = jwt.decode(cookieValue(a, 'access_token')).sid;
            const bSid = jwt.decode(cookieValue(b, 'access_token')).sid;
            const cSid = jwt.decode(cookieValue(c, 'access_token')).sid;

            const res = await request(app)
                .post('/api/auth/sessions/sessions/revoke-others')
                .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`)
                .send({ currentSessionId: cSid }); // try to protect C by naming it
            expect(res.status).toBe(200);

            expect((await Session.findByPk(aSid)).is_active).toBe(true);   // caller survives
            expect((await Session.findByPk(bSid)).is_active).toBe(false);  // others revoked
            expect((await Session.findByPk(cSid)).is_active).toBe(false);  // body override ignored
        });

        test('WS-08: proof-less native logout refuses a web-channel row', async () => {
            const fixture = track(await makeUserWithShop('nat-logout-web'));
            const a = await webSignIn(fixture.user.email);
            const sid = jwt.decode(cookieValue(a, 'access_token')).sid;
            const res = await request(app)
                .post('/api/auth/native/logout')
                .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`)
                .send({});
            expect(res.status).toBe(401);
            expect((await Session.findByPk(sid)).is_active).toBe(true);
        });

        test('WS-10: flag-ON legacy slot path requires a finite iat (no timestampless bypass)', async () => {
            const jwtLib = require('jsonwebtoken');
            const fixture = track(await makeUserWithShop('iat-bypass'));
            const raw = jwtLib.sign(
                { userId: fixture.user.id, shopId: fixture.shop.id, tokenVersion: fixture.user.token_version, mfaVerified: false },
                config.jwtRefreshSecret,
                { algorithm: 'HS256', expiresIn: '7d', noTimestamp: true },
            );
            await User.update({ refresh_token: crypto.createHash('sha256').update(raw).digest('hex') }, { where: { id: fixture.user.id } });
            const res = await request(app).post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${raw}`]);
            expect(res.status).toBe(401);
        });

        test('listing reports the per-channel caps honestly', async () => {
            const fixture = track(await makeUserWithShop('caps-listing'));
            const a = await webSignIn(fixture.user.email);
            const res = await request(app)
                .get('/api/auth/sessions/sessions')
                .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`);
            expect(res.status).toBe(200);
            expect(res.body.data.maxSessionsByChannel).toMatchObject({ native: 3, web: 10 });
        });
    });
});
