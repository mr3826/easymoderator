'use strict';

/**
 * M01 independent-web-sessions (D-AUTH-04 Option A) integration suite —
 * real PostgreSQL 16 + Redis 7 (tests/integration/env.js,
 * docker-compose.test.yml). Permanent home for web-session scenarios.
 * Baseline: 355176a5 (merged M01). Every scenario must FAIL against the
 * pre-change behavior it replaces and pass after the change.
 */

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

    // T5 lands these:
    //  - flag-on signin creates a channel-web row; tokens carry sid + chan
    //  - dual-write keeps the legacy slot populated (native :374 invariant)
    //  - two independent browsers; same-tab race; per-session refresh CAS;
    //    session-scoped reuse revocation; logout/revoke semantics; shop
    //    switching; legacy migration acceptance.
});
