'use strict';

/**
 * M01 Web-session integration suite (real PostgreSQL + Redis, see
 * tests/integration/env.js and docker-compose.test.yml). Permanent home for
 * web signup/signin/refresh/logout/revoke scenarios that mocks cannot prove
 * (atomicity, revocation effectiveness, concurrency).
 *
 * Mission: M01_AUTH_PILOT_READINESS. Baseline 6b4561ce.
 *
 * MOBILE_API_ENABLED is on for this file (native signin is one of the
 * enforcement entry points AUTH-01 must cover); web assertions never depend
 * on the flag. Web tokens live in httpOnly cookies only — the controllers
 * strip them from response bodies — so the Bearer-probe helper parses
 * Set-Cookie directly.
 */
process.env.MOBILE_API_ENABLED = 'true';

const request = require('supertest');
const { v4: uuidv4 } = require('uuid');
const { Op } = require('sequelize');
const { hashPassword } = require('../../../utils/password.util');
const cacheService = require('../../../utils/cache.service');
const { User, Tenant, Shop, UserShop, Session, AuditLog } = require('../../entities');

const app = require('../../../app');

const PASSWORD = 'Sup3r-Secret!234';

const cookieValue = (res, name) => {
    const header = res.headers['set-cookie'] || [];
    for (const entry of header) {
        if (entry.startsWith(`${name}=`)) {
            return entry.split(';')[0].slice(name.length + 1);
        }
    }
    return null;
};

async function makeUserWithShop(label, extraUserFields = {}) {
    const suffix = uuidv4();
    const tenant = await Tenant.create({ name: `M01 Web ${label} ${suffix}` });
    const shop = await Shop.create({
        unique_code: `MW-${suffix}`.slice(0, 20),
        tenant_id: tenant.id,
        shop_name: `M01 Web Shop ${label}`,
        name: `M01 Web Shop ${label}`,
    });
    const user = await User.create({
        email: `m01-${label}-${suffix}@example.test`,
        password: await hashPassword(PASSWORD),
        full_name: `M01 ${label}`,
        settings: {},
        ...extraUserFields,
    });
    await UserShop.create({ user_id: user.id, shop_id: shop.id, role: 'owner', is_active: true });
    await user.update({ last_logged_shop_id: shop.id });
    return { user, shop, tenant };
}

describe('M01 web session — AUTH-03 refresh rotation concurrency (PostgreSQL + Redis)', () => {
    // ADR-0016: this suite pins the BOUNDED LEGACY slot path (pre-cutover
    // browsers). Per-session lineage scenarios live in
    // web-sessions.integration.test.js and run with the flag on.
    const configRef = require('../../../config/config');
    beforeEach(() => { configRef.webSessionsEnabled = false; });
    afterEach(() => { configRef.webSessionsEnabled = true; });
    const userIds = [];
    const shopIds = [];
    const tenantIds = [];

    const track = ({ user, shop, tenant }) => {
        userIds.push(user.id);
        shopIds.push(shop.id);
        tenantIds.push(tenant.id);
    };

    afterAll(async () => {
        await Session.destroy({ where: { user_id: { [Op.in]: userIds } } });
        await AuditLog.destroy({ where: { user_id: { [Op.in]: userIds } } });
        await UserShop.destroy({ where: { user_id: { [Op.in]: userIds } } });
        await User.destroy({ where: { id: { [Op.in]: userIds } } });
        await Shop.destroy({ where: { id: { [Op.in]: shopIds } } });
        await Tenant.destroy({ where: { id: { [Op.in]: tenantIds } } });
    });

    async function signInRaw(label) {
        const fixture = await makeUserWithShop(label);
        track(fixture);
        const res = await request(app)
            .post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(res.status).toBe(200);
        return {
            fixture,
            refreshCookie: cookieValue(res, 'refresh_token'),
            accessCookie: cookieValue(res, 'access_token'),
        };
    }

    test('two concurrent refreshes with the identical cookie: one wins, one 409s, no revocation', async () => {
        const { fixture, refreshCookie } = await signInRaw('cas-race');
        expect(refreshCookie).toBeTruthy();

        const [first, second] = await Promise.all([
            request(app).post('/api/auth/refresh').set('Cookie', [`refresh_token=${refreshCookie}`]),
            request(app).post('/api/auth/refresh').set('Cookie', [`refresh_token=${refreshCookie}`]),
        ]);
        const winner = first.status === 200 ? first : second;
        const loser = first.status === 200 ? second : first;

        expect([winner.status, loser.status].sort()).toEqual([200, 409]);
        expect(loser.body.code).toBe('AUTH_REFRESH_CONFLICT');

        // Winner's rotated cookie works; the shared input cookie now fails as
        // a superseded token, but WITHOUT tripping replay revocation.
        const rotated = cookieValue(winner, 'refresh_token');
        const followUp = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${rotated}`]);
        expect(followUp.status).toBe(200);

        const replayed = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${refreshCookie}`]);
        expect(replayed.status).toBe(401);
        expect(replayed.body.code).not.toBe('AUTH_REFRESH_REPLAY_DETECTED');

        const refreshedUser = await User.findByPk(fixture.user.id);
        expect(refreshedUser.token_version).toBe(fixture.user.token_version);
        const reuseAudit = await AuditLog.count({
            where: { action: 'WEB_REFRESH_TOKEN_REUSE_DETECTED', user_id: fixture.user.id },
        });
        expect(reuseAudit).toBe(0);
    });

    test('replaying an already-rotated token revokes all credentials, audits, and is surfaced with its own code', async () => {
        const { fixture, refreshCookie } = await signInRaw('cas-replay');
        const stale = refreshCookie;

        const rotated = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${stale}`]);
        expect(rotated.status).toBe(200);

        // The marker (refresh_prev) is set synchronously after the winning
        // rotation; replay of the stale token now names a just-rotated
        // credential. Within the 5 s benign-race grace (A6 AUTH-25) this is a
        // 409; a theft replay arrives LATER — backdate the marker to test the
        // revocation branch.
        const backdate = (hash) => {
            const { getRedisClient } = require('../../../utils/redis-client');
            return getRedisClient().setex(`refresh_prev:${fixture.user.id}`, 900, `${hash}|${Date.now() - 60_000}`);
        };
        const crypto = require('crypto');
        await backdate(crypto.createHash('sha256').update(stale).digest('hex'));

        const replay = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${stale}`]);
        expect(replay.status).toBe(401);
        expect(replay.body.code).toBe('AUTH_REFRESH_REPLAY_DETECTED');

        // Revocation contract: version bumped, slot cleared — the token issued
        // in the successful rotation is dead too.
        const deadFollowUp = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${cookieValue(rotated, 'refresh_token')}`]);
        expect(deadFollowUp.status).toBe(401);

        const refreshedUser = await User.findByPk(fixture.user.id);
        expect(refreshedUser.token_version).toBe(fixture.user.token_version + 1);
        expect(refreshedUser.refresh_token).toBeNull();

        const reuseAudit = await AuditLog.findOne({
            where: { action: 'WEB_REFRESH_TOKEN_REUSE_DETECTED', user_id: fixture.user.id },
        });
        expect(reuseAudit).not.toBeNull();
        // No token material in the audit trail (the action name itself
        // mentions REFRESH_TOKEN, so check the payload columns only).
        const serialized = JSON.stringify({
            metadata: reuseAudit.metadata,
            oldValues: reuseAudit.old_values,
            newValues: reuseAudit.new_values,
            resourceId: reuseAudit.resource_id,
        });
        expect(serialized).not.toMatch(/eyJ/);
    });

    test('login-supersession is NOT replay: a fresh browser sign-in never revokes the new session', async () => {
        const { fixture, refreshCookie: oldCookie } = await signInRaw('cas-supersede');

        // Second browser signs in — this legitimately overwrites the single slot.
        const second = await request(app)
            .post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(second.status).toBe(200);
        const newCookie = cookieValue(second, 'refresh_token');

        // Browser A's stale cookie must fail WITHOUT revocation.
        const staleRefresh = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${oldCookie}`]);
        expect(staleRefresh.status).toBe(401);
        expect(staleRefresh.body.code).not.toBe('AUTH_REFRESH_REPLAY_DETECTED');

        // Browser B is untouched: its token still rotates and the epoch held.
        const bRefresh = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${newCookie}`]);
        expect(bRefresh.status).toBe(200);
        const refreshedUser = await User.findByPk(fixture.user.id);
        expect(refreshedUser.token_version).toBe(fixture.user.token_version);
        const reuseAudit = await AuditLog.count({
            where: { action: 'WEB_REFRESH_TOKEN_REUSE_DETECTED', user_id: fixture.user.id },
        });
        expect(reuseAudit).toBe(0);
    });

    // ADR-0016 restores the pin removed with the slot model's replacement:
    // WHILE THE LEGACY FALLBACK WINDOW IS OPEN (this describe runs the flag
    // off), sid-less logout semantics stay exactly as pinned by M01.
    test('legacy logout blast radius stays pinned while the fallback window is open', async () => {
        const fixture = await makeUserWithShop('logout-pinned-legacy');
        track(fixture);
        const aRes = await request(app).post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        const bRes = await request(app).post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(aRes.status).toBe(200);
        expect(bRes.status).toBe(200);
        const a = { access: cookieValue(aRes, 'access_token') };
        const b = { access: cookieValue(bRes, 'access_token'), refresh: cookieValue(bRes, 'refresh_token') };

        const logout = await request(app)
            .post('/api/auth/logout')
            .set('Authorization', `Bearer ${a.access}`);
        expect(logout.status).toBe(200);

        const bRefresh = await request(app).post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${b.refresh}`]);
        expect(bRefresh.status).toBe(401);

        const bAccess = await request(app).get('/api/auth/me')
            .set('Authorization', `Bearer ${b.access}`);
        expect(bAccess.status).toBe(200); // survives to its short expiry — documented

        const logoutAudit = await AuditLog.count({
            where: { action: 'USER_LOGOUT', user_id: fixture.user.id },
        });
        expect(logoutAudit).toBe(1);
    });

    test('WS-02 legacy: switch then refresh lands in the NEW shop', async () => {
        const fixture = await makeUserWithShop('legacy-switch-revert');
        track(fixture);
        const { v4: u4 } = require('uuid');
        const shop2 = await Shop.create({
            unique_code: `L2${u4()}`.slice(0, 20), tenant_id: fixture.tenant.id,
            shop_name: 'Legacy B', name: 'Legacy B', is_active: true,
        });
        shopIds.push(shop2.id);
        await UserShop.create({ user_id: fixture.user.id, shop_id: shop2.id, role: 'owner', is_active: true });

        const jwtLib = require('jsonwebtoken');
        const a = await request(app).post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(jwtLib.decode(cookieValue(a, 'access_token')).sid).toBeUndefined();

        const sw = await request(app)
            .post('/api/shop/switch')
            .set('Authorization', `Bearer ${cookieValue(a, 'access_token')}`)
            .send({ shopId: shop2.id });
        expect(sw.status).toBe(200);

        const rot = await request(app).post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${cookieValue(sw, 'refresh_token') || cookieValue(a, 'refresh_token')}`]);
        expect(rot.status).toBe(200);
        expect(jwtLib.decode(cookieValue(rot, 'access_token')).shopId).toBe(shop2.id);
    });

    test('WS-11 legacy revoke-others still bumps epoch and reissues for the caller', async () => {
        const fixture = await makeUserWithShop('legacy-revoke-others');
        track(fixture);
        const agentA = request.agent(app);
        await agentA.post('/api/auth/signin').send({ email: fixture.user.email, password: PASSWORD });
        const b = await request(app).post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });

        const res = await agentA.post('/api/auth/sessions/sessions/revoke-others').send({});
        expect(res.status).toBe(200);

        const after = await User.findByPk(fixture.user.id);
        expect(after.token_version).toBe(fixture.user.token_version + 1); // epoch kill retained

        const bAccess = await request(app).get('/api/auth/me')
            .set('Authorization', `Bearer ${cookieValue(b, 'access_token')}`);
        expect(bAccess.status).toBe(401);

        const meAgain = await agentA.get('/api/auth/me');
        expect(meAgain.status).toBe(200);
        const rot = await agentA.post('/api/auth/refresh');
        expect(rot.status).toBe(200);
    });

    test('sequential single-client rotation keeps working (happy path)', async () => {
        const agent = request.agent(app);
        const fixture = await makeUserWithShop('cas-happy');
        track(fixture);

        const signIn = await agent
            .post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(signIn.status).toBe(200);

        let cookie = cookieValue(signIn, 'refresh_token');
        for (let i = 0; i < 3; i += 1) {
            const refreshed = await request(app)
                .post('/api/auth/refresh')
                .set('Cookie', [`refresh_token=${cookie}`]);
            expect(refreshed.status).toBe(200);
            const nextCookie = cookieValue(refreshed, 'refresh_token');
            expect(nextCookie).toBeTruthy();
            expect(nextCookie).not.toBe(cookie);
            cookie = nextCookie;
        }
    });

    // A6 AUTH-25: the loser of a concurrent refresh retries BEFORE the
    // browser jar has processed the winner's Set-Cookie. That stale retry
    // must stay a benign conflict — never a global revocation.
    test('loser retry with a still-stale jar cookie after a 409 does NOT revoke the winner session', async () => {
        const { fixture, refreshCookie } = await signInRaw('cas-race-retry');

        const [first, second] = await Promise.all([
            request(app).post('/api/auth/refresh').set('Cookie', [`refresh_token=${refreshCookie}`]),
            request(app).post('/api/auth/refresh').set('Cookie', [`refresh_token=${refreshCookie}`]),
        ]);
        const winner = first.status === 200 ? first : second;
        const loser = first.status === 200 ? second : first;
        expect(winner.status).toBe(200);
        expect(loser.status).toBe(409);

        // The loser retries with the SAME stale cookie (jar not yet updated).
        const retry = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${refreshCookie}`]);
        expect(retry.status).toBe(409);
        expect(retry.body.code).toBe('AUTH_REFRESH_CONFLICT');
        expect(retry.body.code).not.toBe('AUTH_REFRESH_REPLAY_DETECTED');

        // No revocation happened: epoch intact, winner's cookie still rotates.
        const after = await User.findByPk(fixture.user.id);
        expect(after.token_version).toBe(fixture.user.token_version);
        const followUp = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${cookieValue(winner, 'refresh_token')}`]);
        expect(followUp.status).toBe(200);
        const reuseAudit = await AuditLog.count({
            where: { action: 'WEB_REFRESH_TOKEN_REUSE_DETECTED', user_id: fixture.user.id },
        });
        expect(reuseAudit).toBe(0);
    });

    // A6 AUTH-26: a fresh login supersedes the slot; replaying the old token
    // afterwards must stay benign (supersession is NOT replay) and must never
    // revoke the NEW session.
    test('replaying a pre-login token after a fresh sign-in is benign, not replay', async () => {
        const { fixture, refreshCookie: oldCookie } = await signInRaw('supersede-replay');
        const rotated = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${oldCookie}`]);
        expect(rotated.status).toBe(200);

        const newLogin = await request(app)
            .post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(newLogin.status).toBe(200);
        const newCookie = cookieValue(newLogin, 'refresh_token');

        const replay = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${oldCookie}`]);
        expect(replay.status).toBe(401);
        expect(replay.body.code).not.toBe('AUTH_REFRESH_REPLAY_DETECTED');

        const after = await User.findByPk(fixture.user.id);
        expect(after.token_version).toBe(fixture.user.token_version);
        const survivor = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${newCookie}`]);
        expect(survivor.status).toBe(200);
    });
});

describe('M01 web session — AUTH-02 honest revocation (PostgreSQL + Redis)', () => {
    const userIds = [];
    const shopIds = [];
    const tenantIds = [];

    const track = ({ user, shop, tenant }) => {
        userIds.push(user.id);
        shopIds.push(shop.id);
        tenantIds.push(tenant.id);
    };

    afterAll(async () => {
        await Session.destroy({ where: { user_id: { [Op.in]: userIds } } });
        await AuditLog.destroy({ where: { user_id: { [Op.in]: userIds } } });
        await UserShop.destroy({ where: { user_id: { [Op.in]: userIds } } });
        await User.destroy({ where: { id: { [Op.in]: userIds } } });
        await Shop.destroy({ where: { id: { [Op.in]: shopIds } } });
        await Tenant.destroy({ where: { id: { [Op.in]: tenantIds } } });
    });

    async function twoBrowserSetup(label) {
        const fixture = await makeUserWithShop(label);
        track(fixture);
        const a = await request(app).post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        const b = await request(app).post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
        return {
            fixture,
            a: { access: cookieValue(a, 'access_token'), refresh: cookieValue(a, 'refresh_token') },
            b: { access: cookieValue(b, 'access_token'), refresh: cookieValue(b, 'refresh_token') },
        };
    }

    test('revoke-all kills access + refresh for EVERY browser immediately', async () => {
        const { fixture, a, b } = await twoBrowserSetup('revoke-all');

        const res = await request(app)
            .post('/api/auth/sessions/sessions/revoke-all')
            .set('Cookie', [`access_token=${a.access}`, `refresh_token=${a.refresh}`])
                .set('Authorization', `Bearer ${a.access}`);
        expect(res.status).toBe(200);
        expect(res.body.data.web_revoked).toBe(true);

        const bAccess = await request(app).get('/api/auth/me')
            .set('Authorization', `Bearer ${b.access}`);
        expect(bAccess.status).toBe(401);

        const bRefresh = await request(app).post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${b.refresh}`]);
        expect(bRefresh.status).toBe(401);

        const aRefresh = await request(app).post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${a.refresh}`]);
        expect(aRefresh.status).toBe(401);

        const refreshedUser = await User.findByPk(fixture.user.id);
        expect(refreshedUser.token_version).toBe(fixture.user.token_version + 1);
        expect(refreshedUser.refresh_token).toBeNull();

        const audit = await AuditLog.findOne({
            where: { action: 'FORCE_LOGOUT', user_id: fixture.user.id },
        });
        expect(audit?.metadata).toMatchObject({ web_revoked: true });
    });

    test('revoke-others signs every other credential out and keeps the caller working', async () => {
        const fixture = await makeUserWithShop('revoke-others');
        track(fixture);

        const agentA = request.agent(app);
        const signInA = await agentA.post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(signInA.status).toBe(200);
        const b = await request(app).post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(b.status).toBe(200);

        const res = await agentA.post('/api/auth/sessions/sessions/revoke-others').send({});
        expect(res.status).toBe(200);

        // Caller survives — fresh cookies were issued in this same response.
        const meAgain = await agentA.get('/api/auth/me');
        expect(meAgain.status).toBe(200);

        // Browser B's access dies immediately (epoch bumped) and its refresh
        // slot was cleared by the same invalidation.
        const bAccess = await request(app).get('/api/auth/me')
            .set('Authorization', `Bearer ${cookieValue(b, 'access_token')}`);
        expect(bAccess.status).toBe(401);
        const bRefresh = await request(app).post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${cookieValue(b, 'refresh_token')}`]);
        expect(bRefresh.status).toBe(401);
    });

    test('GET sessions reports the per-session web model with an honest isCurrent', async () => {
        // ADR-0016: issuance now creates a channel-web row for the signing-in
        // browser; the listing shows it as current via the token's own sid.
        const fixture = await makeUserWithShop('sessions-list');
        track(fixture);
        const signIn = await request(app).post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        const access = cookieValue(signIn, 'access_token');

        const res = await request(app)
            .get('/api/auth/sessions/sessions')
            .set('Authorization', `Bearer ${access}`);
        expect(res.status).toBe(200);
        expect(res.body.data.webSessionModel).toBe('per_session');
        const jwt = require('jsonwebtoken');
        const current = jwt.decode(access);
        const listed = res.body.data.sessions.find((s) => s.id === current.sid);
        expect(listed).toMatchObject({ isCurrent: true, channel: 'web' });
    });

    test('M01 AUTH-05: signup creates one consistent account and the issued cookies refresh end-to-end', async () => {
        const { v4: uuidv4 } = require('uuid');
        const email = `m01-signup-${uuidv4()}@example.test`;
        const res = await request(app)
            .post('/api/auth/signup')
            .send({
                email,
                password: PASSWORD,
                full_name: 'M01 Signup',
                shop_name: 'M01 Signup Shop',
                accepted_terms: true,
            });
        expect(res.status).toBe(201);
        const userId = res.body.data.user.id;
        const shopId = res.body.data.currentShop.id;
        userIds.push(userId);
        shopIds.push(shopId);

        const refresh = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${cookieValue(res, 'refresh_token')}`]);
        expect(refresh.status).toBe(200);

        const membership = await UserShop.findOne({ where: { user_id: userId, shop_id: shopId } });
        expect(membership).toMatchObject({ role: 'owner', is_active: true });

        // M01 AUTH-16: consent evidence persisted with the account.
        const stored = await User.findByPk(userId, { attributes: ['settings'] });
        expect(stored.settings.terms_acceptance).toMatchObject({
            version: require('../auth.constants').TERMS_VERSION,
            source: 'signup_form',
        });
        const consentAudit = await AuditLog.findOne({
            where: { action: 'TERMS_ACCEPTED', user_id: userId },
        });
        expect(consentAudit).not.toBeNull();

        // Duplicate email signup is a clean conflict, not a partial state.
        const dup = await request(app)
            .post('/api/auth/signup')
            .send({ email, password: PASSWORD, full_name: 'Dup', shop_name: 'Dup', accepted_terms: true });
        expect([400, 409]).toContain(dup.status);

        const { Subscription } = require('../../entities');
        await Subscription.destroy({ where: { shop_id: shopId } });
        await UserShop.destroy({ where: { user_id: userId } });
        await Shop.destroy({ where: { id: shopId } });
        await User.destroy({ where: { id: userId } });
    });

    test('M01 AUTH-04: a shop switch in one browser does not drag another browser refresh context', async () => {
        const jwt = require('jsonwebtoken');
        const config = require('../../../config/config');
        const fixture = await makeUserWithShop('shop-claim');
        track(fixture);

        // Second shop membership for the same user.
        const { v4: uuidv4 } = require('uuid');
        const shop2 = await Shop.create({
            unique_code: `MW2-${uuidv4()}`.slice(0, 20),
            tenant_id: fixture.tenant.id,
            shop_name: 'M01 Second Shop',
            name: 'M01 Second Shop',
            is_active: true,
        });
        shopIds.push(shop2.id);
        await UserShop.create({ user_id: fixture.user.id, shop_id: shop2.id, role: 'owner', is_active: true });

        // Browser A signs in (lands on shop1) and holds its own cookie.
        const a = await request(app).post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(a.status).toBe(200);
        const aRefresh = cookieValue(a, 'refresh_token');

        // Browser B switches the account's last-selected shop to shop2.
        await User.update({ last_logged_shop_id: shop2.id }, { where: { id: fixture.user.id } });

        // A's refresh must stay in A's shop context (claim), not follow the
        // user-level switch.
        const aRotated = await request(app).post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${aRefresh}`]);
        expect(aRotated.status).toBe(200);
        const aAccess = cookieValue(aRotated, 'access_token');
        expect(jwt.decode(aAccess).shopId).toBe(fixture.shop.id);

        // Legacy token without a shopId claim still falls back to the
        // user-level last-selected shop.
        const legacy = jwt.sign(
            { userId: fixture.user.id, tokenVersion: (await User.findByPk(fixture.user.id)).token_version, mfaVerified: false },
            config.jwtRefreshSecret,
            { algorithm: 'HS256', expiresIn: '7d' },
        );
        await User.update({ refresh_token: require('crypto').createHash('sha256').update(legacy).digest('hex') }, { where: { id: fixture.user.id } });
        const legacyRefresh = await request(app).post('/api/auth/refresh')
            .set('Cookie', [`refresh_token=${legacy}`]);
        expect(legacyRefresh.status).toBe(200);
        expect(jwt.decode(cookieValue(legacyRefresh, 'access_token')).shopId).toBe(shop2.id);
    });
});

describe('M01 web session — AUTH-01 account suspension enforcement (PostgreSQL + Redis)', () => {
    const userIds = [];
    const shopIds = [];
    const tenantIds = [];

    const track = ({ user, shop, tenant }) => {
        userIds.push(user.id);
        shopIds.push(shop.id);
        tenantIds.push(tenant.id);
    };

    afterAll(async () => {
        await Session.destroy({ where: { user_id: { [Op.in]: userIds } } });
        await AuditLog.destroy({ where: { user_id: { [Op.in]: userIds } } });
        await UserShop.destroy({ where: { user_id: { [Op.in]: userIds } } });
        await User.destroy({ where: { id: { [Op.in]: userIds } } });
        await Shop.destroy({ where: { id: { [Op.in]: shopIds } } });
        await Tenant.destroy({ where: { id: { [Op.in]: tenantIds } } });
    });

    test('web signin rejects a suspended account with 403 ACCOUNT_SUSPENDED and issues no cookies', async () => {
        const fixture = await makeUserWithShop('suspend-signin', { is_active: false });
        track(fixture);

        const res = await request(app)
            .post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });

        expect(res.status).toBe(403);
        expect(res.body.code).toBe('ACCOUNT_SUSPENDED');
        expect(cookieValue(res, 'access_token')).toBeNull();
        expect(cookieValue(res, 'refresh_token')).toBeNull();
        expect(res.body.data?.requires2fa).toBeUndefined();
        expect(res.body.data?.tempToken).toBeUndefined();
    });

    test('native signin rejects a suspended account (shared resolver)', async () => {
        const fixture = await makeUserWithShop('suspend-native', { is_active: false });
        track(fixture);

        const res = await request(app)
            .post('/api/auth/native/signin')
            .send({ email: fixture.user.email, password: PASSWORD });

        expect(res.status).toBe(403);
        expect(res.body.code).toBe('ACCOUNT_SUSPENDED');
    });

    test('a suspended account cannot complete or restart a TOTP challenge', async () => {
        const fixture = await makeUserWithShop('suspend-totp');
        track(fixture);
        const totpService = require('../totp.service');

        const { secret } = await totpService.generateTotpSecret(fixture.user.id);
        const code = totpService.hotp(secret, Math.floor(Date.now() / 30000)).padStart(6, '0');
        await totpService.enableTotp(fixture.user.id, code);

        const activeSignIn = await request(app)
            .post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(activeSignIn.status).toBe(200);
        expect(activeSignIn.body.data?.tempToken).toBeTruthy();

        await User.update({ is_active: false }, { where: { id: fixture.user.id } });
        const res = await request(app)
            .post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('ACCOUNT_SUSPENDED');
        expect(res.body.data?.tempToken).toBeUndefined();
    });

    test('an in-flight web access token of a suspended account is refused at the perimeter', async () => {
        const fixture = await makeUserWithShop('suspend-token');
        track(fixture);

        const signIn = await request(app)
            .post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(signIn.status).toBe(200);
        const accessToken = cookieValue(signIn, 'access_token');
        expect(accessToken).toBeTruthy();

        // Simulate the operational state a DB-level suspension produces. The
        // 60 s auth cache window is proven separately in the middleware unit
        // suite; here we assert the enforcement point itself by invalidating
        // caches exactly as the revocation contract requires.
        await User.update({ is_active: false }, { where: { id: fixture.user.id } });
        await cacheService.delete(`user:${fixture.user.id}:active`).catch(() => {});
        await cacheService.delete(`user:${fixture.user.id}:token_version`).catch(() => {});

        const probe = await request(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${accessToken}`);
        expect(probe.status).toBe(401);
        expect(probe.body.code).toBe('ACCOUNT_SUSPENDED');
    });

    test('the web refresh cookie of a suspended account cannot rotate credentials', async () => {
        const fixture = await makeUserWithShop('suspend-refresh');
        track(fixture);
        const agent = request.agent(app);

        const signIn = await agent.post('/api/auth/signin').send({ email: fixture.user.email, password: PASSWORD });
        expect(signIn.status).toBe(200);

        await User.update({ is_active: false }, { where: { id: fixture.user.id } });

        const refreshed = await agent.post('/api/auth/refresh');
        expect(refreshed.status).toBe(401);
        expect(refreshed.body.code).toBe('ACCOUNT_SUSPENDED');
    });

    test('admin setUserStatus suspends immediately and reactivation restores sign-in', async () => {
        const fixture = await makeUserWithShop('suspend-api');
        track(fixture);

        const signIn = await request(app)
            .post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(signIn.status).toBe(200);
        const accessToken = cookieValue(signIn, 'access_token');

        const adminService = require('../../admin/admin.service');
        await adminService.setUserStatus(fixture.user.id, 'suspended');

        // Immediate kill without touching any cache by hand: the shared
        // invalidation service bumps token_version and confirms the strict
        // Redis write before commit. The version mismatch (401 "invalidated")
        // is the first perimeter defense; is_active then keeps the account
        // out even for tokens re-derived later (proven separately in the
        // DB-flip perimeter test above).
        const probe = await request(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${accessToken}`);
        expect(probe.status).toBe(401);
        expect(probe.body.message || '').toMatch(/invalidated|revoked|suspended/i);

        // A suspended account also cannot re-sign-in.
        const reSignin = await request(app)
            .post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(reSignin.status).toBe(403);
        expect(reSignin.body.code).toBe('ACCOUNT_SUSPENDED');

        await adminService.setUserStatus(fixture.user.id, 'active');
        const again = await request(app)
            .post('/api/auth/signin')
            .send({ email: fixture.user.email, password: PASSWORD });
        expect(again.status).toBe(200);
    });
});
