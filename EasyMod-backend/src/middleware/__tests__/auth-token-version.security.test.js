'use strict';

const mockVerifyAccessToken = jest.fn();
const mockIsTokenBlacklisted = jest.fn();
const mockUserFindByPk = jest.fn();
const mockUserShopFindOne = jest.fn();
const mockCacheGet = jest.fn();
const mockCacheSet = jest.fn();
const mockCacheGetForShop = jest.fn();
const mockCacheSetForShop = jest.fn();
const mockSubscriptionFindOne = jest.fn();

jest.mock('../../utils/jwt.util', () => ({
    verifyAccessToken: mockVerifyAccessToken,
}));
jest.mock('../../modules/auth/auth.service', () => ({
    isTokenBlacklisted: mockIsTokenBlacklisted,
}));
jest.mock('../../modules/entities', () => ({
    User: { findByPk: mockUserFindByPk },
    Shop: {},
    UserShop: { findOne: mockUserShopFindOne },
    Subscription: { findOne: mockSubscriptionFindOne },
}));
jest.mock('../../utils/cache.service', () => ({
    get: mockCacheGet,
    set: mockCacheSet,
    getForShop: mockCacheGetForShop,
    setForShop: mockCacheSetForShop,
}));

const { authenticate, checkSubscriptionStatus } = require('../auth.middleware');

function runAuthenticate(options, reqExtra = {}) {
    const req = {
        headers: { authorization: 'Bearer signed-access-token' },
        cookies: {},
        ...reqExtra,
    };
    return new Promise((resolve) => {
        const middleware = options ? authenticate(options) : authenticate;
        middleware(req, {}, (error) => resolve({ error, req }));
    });
}

describe('access-token revocation state', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockIsTokenBlacklisted.mockResolvedValue(false);
        mockCacheGet.mockResolvedValue(null);
        mockCacheSet.mockResolvedValue(undefined);
        mockCacheGetForShop.mockResolvedValue(null);
        mockCacheSetForShop.mockResolvedValue(undefined);
        mockUserShopFindOne.mockResolvedValue({
            user_id: 'user-1',
            shop_id: 'shop-1',
            role: 'owner',
            is_active: true,
            shop: { id: 'shop-1', is_active: true },
        });
    });

    test('rejects a signed token that omits tokenVersion instead of bypassing revocation', async () => {
        mockVerifyAccessToken.mockReturnValue({
            userId: 'user-1',
            shopId: 'shop-1',
            email: 'owner@example.test',
        });

        const { error } = await runAuthenticate();

        expect(error).toMatchObject({ status: 401 });
        expect(error.message).toMatch(/revocation state/);
        expect(mockUserFindByPk).not.toHaveBeenCalled();
    });

    test('validates tokenVersion zero rather than treating it as absent', async () => {
        mockVerifyAccessToken.mockReturnValue({
            userId: 'user-1',
            shopId: 'shop-1',
            email: 'owner@example.test',
            tokenVersion: 0,
            exp: 123,
        });
        mockUserFindByPk.mockResolvedValue({ token_version: 0, is_active: true });

        const { error, req } = await runAuthenticate();

        expect(error).toBeUndefined();
        expect(mockUserFindByPk).toHaveBeenCalledWith('user-1', {
            attributes: ['token_version', 'is_active'],
        });
        expect(req.user).toMatchObject({ userId: 'user-1', shopId: 'shop-1' });
        expect(req.user.mfaVerified).toBe(false);
    });

    test('M01 AUTH-01: a suspended account is refused at the perimeter and seeds both cache entries in one read', async () => {
        mockVerifyAccessToken.mockReturnValue({
            userId: 'user-1',
            shopId: 'shop-1',
            email: 'owner@example.test',
            tokenVersion: 0,
            exp: 123,
        });
        mockUserFindByPk.mockResolvedValue({ token_version: 0, is_active: false });

        const { error } = await runAuthenticate();

        expect(error).toMatchObject({ status: 401, code: 'ACCOUNT_SUSPENDED' });
        expect(mockUserFindByPk).toHaveBeenCalledTimes(1);
        expect(mockCacheSet).toHaveBeenCalledWith('user:user-1:active', 'suspended', 60);
    });

    test('M01 AUTH-01: a cached suspension is enforced without a second DB read', async () => {
        mockVerifyAccessToken.mockReturnValue({
            userId: 'user-1',
            shopId: 'shop-1',
            email: 'owner@example.test',
            tokenVersion: 0,
            exp: 123,
        });
        mockCacheGet.mockImplementation(async (key) => {
            if (key === 'user:user-1:token_version') return 0;
            if (key === 'user:user-1:active') return 'suspended';
            return null;
        });

        const { error } = await runAuthenticate();

        expect(error).toMatchObject({ status: 401, code: 'ACCOUNT_SUSPENDED' });
        expect(mockUserFindByPk).not.toHaveBeenCalled();
    });

    test('M01 AUTH-01: the parallel active-cache key never disturbs the token_version cache value shape', async () => {
        mockVerifyAccessToken.mockReturnValue({
            userId: 'user-1',
            shopId: 'shop-1',
            email: 'owner@example.test',
            tokenVersion: 4,
            exp: 123,
        });
        mockUserFindByPk.mockResolvedValue({ token_version: 4, is_active: true });

        const { error } = await runAuthenticate();

        expect(error).toBeUndefined();
        expect(mockCacheSet).toHaveBeenCalledWith('user:user-1:token_version', 4, 60);
        expect(mockCacheSet).toHaveBeenCalledWith('user:user-1:active', 'active', 60);
    });

    test('rejects a signed token after its shop membership is deactivated', async () => {
        mockVerifyAccessToken.mockReturnValue({
            userId: 'user-1',
            shopId: 'shop-1',
            email: 'owner@example.test',
            tokenVersion: 0,
            exp: 123,
        });
        mockUserFindByPk.mockResolvedValue({ token_version: 0 });
        mockUserShopFindOne.mockResolvedValue(null);

        const { error } = await runAuthenticate();

        expect(error).toMatchObject({ status: 403, code: 'GROWTH_OS_FORBIDDEN' });
        expect(error.message).toMatch(/not authorized/);
    });

    test('allows explicitly opted-out recovery middleware to run without shop membership', async () => {
        mockVerifyAccessToken.mockReturnValue({
            userId: 'user-1',
            shopId: 'shop-1',
            email: 'owner@example.test',
            tokenVersion: 0,
            exp: 123,
        });
        mockUserFindByPk.mockResolvedValue({ token_version: 0 });
        mockUserShopFindOne.mockResolvedValue(null);

        const { error, req } = await runAuthenticate({ requireShopMembership: false });

        expect(error).toBeUndefined();
        expect(req.user).toMatchObject({ userId: 'user-1', shopId: 'shop-1' });
        expect(req.activeMembership).toBeNull();
    });

    test('propagates the server-issued MFA assurance claim', async () => {
        mockVerifyAccessToken.mockReturnValue({
            userId: 'user-1',
            shopId: 'shop-1',
            email: 'operator@example.test',
            tokenVersion: 0,
            mfaVerified: true,
            bootstrapOperator: true,
            exp: 123,
        });
        mockUserFindByPk.mockResolvedValue({ token_version: 0 });

        const { error, req } = await runAuthenticate();

        expect(error).toBeUndefined();
        expect(req.user.mfaVerified).toBe(true);
        expect(req.user.bootstrapOperator).toBe(true);
    });

    test('returns a temporary authentication failure when the revocation store is unavailable', async () => {
        mockVerifyAccessToken.mockReturnValue({
            userId: 'user-1',
            shopId: 'shop-1',
            email: 'operator@example.test',
            tokenVersion: 0,
            exp: 123,
        });
        mockIsTokenBlacklisted.mockRejectedValue(new Error('redis unavailable'));

        const { error } = await runAuthenticate();

        expect(error).toMatchObject({ status: 503, code: 'AUTH_SERVICE_UNAVAILABLE' });
        expect(error.message).not.toContain('redis unavailable');
    });

    test('fails closed when subscription state cannot be read', async () => {
        mockCacheGetForShop.mockRejectedValue(new Error('redis unavailable'));

        const result = await new Promise((resolve) => {
            checkSubscriptionStatus(
                { user: { shopId: 'shop-1' } },
                {},
                (error) => resolve({ error }),
            );
        });

        expect(result.error).toMatchObject({ status: 503 });
        expect(result.error.message).toMatch(/temporarily unavailable/);
    });

    // ── M01 AUTH-11: suspension perimeter inside authenticate ──────────────
    const shopTokenClaims = {
        userId: 'user-1',
        shopId: 'shop-1',
        email: 'owner@example.test',
        tokenVersion: 0,
        exp: 123,
    };

    test('M01 AUTH-11: a shop-scoped write is 402 while the subscription is suspended', async () => {
        mockVerifyAccessToken.mockReturnValue(shopTokenClaims);
        mockUserFindByPk.mockResolvedValue({ token_version: 0, is_active: true });
        mockCacheGetForShop.mockResolvedValue('suspended');

        const { error } = await runAuthenticate(null, {
            method: 'POST',
            originalUrl: '/api/order/create',
        });

        expect(error).toMatchObject({ status: 402 });
        expect(mockCacheGetForShop).toHaveBeenCalledWith('shop-1', 'subscription:status');
    });

    test('M01 AUTH-11: reads never pay the status lookup', async () => {
        mockVerifyAccessToken.mockReturnValue(shopTokenClaims);
        mockUserFindByPk.mockResolvedValue({ token_version: 0, is_active: true });
        mockCacheGetForShop.mockResolvedValue('suspended');

        const { error } = await runAuthenticate(null, {
            method: 'GET',
            originalUrl: '/api/order/list',
        });

        expect(error).toBeUndefined();
        expect(mockCacheGetForShop).not.toHaveBeenCalled();
    });

    test('M01 AUTH-11: billing, auth, and admin surfaces stay writable while suspended (self-serve out)', async () => {
        mockVerifyAccessToken.mockReturnValue(shopTokenClaims);
        mockUserFindByPk.mockResolvedValue({ token_version: 0, is_active: true });
        mockCacheGetForShop.mockResolvedValue('suspended');

        for (const originalUrl of [
            '/api/subscription/topup/purchase',
            '/api/payment/initiate',
            '/api/auth/logout',
            '/api/admin/anything',
        ]) {
            const { error } = await runAuthenticate(null, { method: 'POST', originalUrl });
            expect({ originalUrl, status: error?.status }).toMatchObject({ originalUrl, status: undefined });
        }
        expect(mockCacheGetForShop).not.toHaveBeenCalled();
    });

    test('M01 AUTH-11: tokens without a shop (Growth identities) are unaffected', async () => {
        mockVerifyAccessToken.mockReturnValue({
            userId: 'user-1', email: 'op@example.test', tokenVersion: 0, exp: 123,
        });
        mockUserFindByPk.mockResolvedValue({ token_version: 0, is_active: true });

        const { error } = await runAuthenticate(
            { requireShopMembership: false },
            { method: 'POST', originalUrl: '/api/internal/growth-os/prospects' },
        );

        expect(error).toBeUndefined();
        expect(mockCacheGetForShop).not.toHaveBeenCalled();
    });

    test('M01 AUTH-11: status store failure blocks the write fail-closed (503)', async () => {
        mockVerifyAccessToken.mockReturnValue(shopTokenClaims);
        mockUserFindByPk.mockResolvedValue({ token_version: 0, is_active: true });
        mockCacheGetForShop.mockRejectedValue(new Error('redis unavailable'));

        const { error } = await runAuthenticate(null, {
            method: 'POST',
            originalUrl: '/api/order/create',
        });

        expect(error).toMatchObject({ status: 503 });
    });

    test('M01 AUTH-11: the temporary-password change path is exempt from the status gate', async () => {
        mockVerifyAccessToken.mockReturnValue({
            ...shopTokenClaims,
            passwordChangeRequired: true,
            temporaryPasswordExpiresAt: new Date(Date.now() + 60000).toISOString(),
        });
        mockUserFindByPk.mockResolvedValue({ token_version: 0, is_active: true });
        mockCacheGetForShop.mockResolvedValue('suspended');

        const { error } = await runAuthenticate(
            { allowPasswordChange: true },
            { method: 'POST', originalUrl: '/api/auth/change-password' },
        );

        expect(error).toBeUndefined();
        expect(mockCacheGetForShop).not.toHaveBeenCalled();
    });
});
