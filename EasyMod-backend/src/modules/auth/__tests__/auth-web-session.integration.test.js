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
