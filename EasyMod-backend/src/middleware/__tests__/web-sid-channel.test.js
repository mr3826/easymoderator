'use strict';

/**
 * M01 D-AUTH-04 (ADR-0016): the sid branch becomes CHANNEL-AWARE. A web
 * session token (row.channel='web' + chan:'web' claim) keeps the full web
 * method surface and is unaffected by MOBILE_API_ENABLED; native tokens
 * (row.channel='native' or absent, no chan claim) keep the ADR M-004/M-010
 * treatment byte-for-byte. Claim/row mismatch is refused. Acceptance is
 * unconditional (no webSessionsEnabled check here) so rollback with the
 * issuance flag off still honors issued web sessions.
 */

process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access-secret-key-32-chars!!';
process.env.MOBILE_API_ENABLED = 'true';

jest.mock('src/utils/cache.service', () => ({
    get: jest.fn(async () => null),
    set: jest.fn(async () => true),
    getForShop: jest.fn(async () => 'active'),
    setForShop: jest.fn(async () => true),
}));

const mockUserShopFindOne = jest.fn();
jest.mock('src/modules/entities', () => ({
    User: { findByPk: jest.fn(async () => ({ token_version: 1, is_active: true })) },
    UserShop: { findOne: (...args) => mockUserShopFindOne(...args) },
    Subscription: { findOne: jest.fn(async () => ({ status: 'active' })) },
}));

jest.mock('src/modules/auth/auth.service', () => ({
    isTokenBlacklisted: jest.fn(async () => false),
}));

const mockSessionFindByPk = jest.fn();
jest.mock('src/modules/auth/session.entity', () => ({
    findByPk: (...args) => mockSessionFindByPk(...args),
}));

const jwt = require('jsonwebtoken');
const config = require('src/config/config');
const { authenticate } = require('src/middleware/auth.middleware');

const sign = (payload) =>
    jwt.sign(payload, config.jwtAccessSecret, { algorithm: 'HS256', expiresIn: '15m' });

const runMiddleware = (token, overrides = {}) =>
    new Promise((resolve) => {
        const req = {
            headers: { authorization: `Bearer ${token}` },
            cookies: {},
            method: 'GET',
            path: '/api/auth/me',
            ...overrides,
        };
        const next = (err) => resolve({ req, err });
        authenticate(req, {}, next);
    });

const webClaims = { userId: 'user-1', shopId: 'shop-1', tokenVersion: 1, mfaVerified: false, sid: 'sid-web-1', chan: 'web' };
const webRow = {
    id: 'sid-web-1', user_id: 'user-1', shop_id: 'shop-1',
    is_active: true, expires_at: new Date(Date.now() + 60_000), channel: 'web',
};

describe('M01 channel-aware sid branch (ADR-0016)', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockSessionFindByPk.mockResolvedValue({ ...webRow });
        mockUserShopFindOne.mockResolvedValue({ id: 'membership-1', role: 'owner', shop: { id: 'shop-1', is_active: true } });
        config.mobileApiEnabled = true;
    });

    it('web-sid token keeps the full mutation surface on web routes', async () => {
        const { err, req } = await runMiddleware(sign(webClaims), {
            method: 'POST',
            path: '/api/order/create',
            originalUrl: '/api/order/create',
        });
        expect(err).toBeUndefined();
        expect(req.user.sid).toBe('sid-web-1');
    });

    it('web-sid token is unaffected by MOBILE_API_ENABLED=false', async () => {
        config.mobileApiEnabled = false;
        const { err } = await runMiddleware(sign(webClaims), {
            method: 'POST',
            path: '/api/order/create',
            originalUrl: '/api/order/create',
        });
        expect(err).toBeUndefined();
    });

    it('chan:web claim on a NATIVE row is refused', async () => {
        mockSessionFindByPk.mockResolvedValue({ ...webRow, channel: 'native' });
        const { err } = await runMiddleware(sign(webClaims));
        expect(err).toMatchObject({ status: 401 });
    });

    it('native-shaped sid token (no chan claim) on a WEB row is refused', async () => {
        const { err } = await runMiddleware(sign({ ...webClaims, chan: undefined }), {
            method: 'POST',
            path: '/api/order/create',
            originalUrl: '/api/order/create',
        });
        expect(err).toMatchObject({ status: 401 });
    });

    it('web-sid membership loss uses the WEB 403 semantics, not the native 401', async () => {
        mockUserShopFindOne.mockResolvedValue(null);
        const { err } = await runMiddleware(sign(webClaims));
        expect(err).toMatchObject({ status: 403, code: 'GROWTH_OS_FORBIDDEN' });
    });

    it('sid-less web tokens still skip the session lookup entirely', async () => {
        const { err } = await runMiddleware(sign({ userId: 'user-1', shopId: 'shop-1', tokenVersion: 1, mfaVerified: false }));
        expect(err).toBeUndefined();
        expect(mockSessionFindByPk).not.toHaveBeenCalled();
    });

    it('legacy native classification unchanged: no-chan sid row (channel native) still gets the read-only perimeter', async () => {
        mockSessionFindByPk.mockResolvedValue({ ...webRow, channel: 'native' });
        const { err } = await runMiddleware(sign({ userId: 'user-1', shopId: 'shop-1', tokenVersion: 1, mfaVerified: false, sid: 'sid-web-1' }), {
            method: 'POST',
            path: '/api/order/create',
            originalUrl: '/api/order/create',
        });
        // native row + no chan claim = consistent native pair; native read-only gate applies
        expect(err).toMatchObject({ status: 403, code: 'NATIVE_READ_ONLY' });
    });
});
