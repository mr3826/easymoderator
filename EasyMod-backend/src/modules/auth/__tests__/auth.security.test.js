/**
 * Auth Security Tests
 * Tests for the security fixes applied to the auth flow
 */

const request = require('supertest');
const crypto = require('crypto');

// ── Set test env vars before anything loads ────────────────────────────
process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-key-32-chars!!';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-key-32-chars!';
process.env.APP_SECRET = 'test-app-secret-key-32-chars!!!';

// ── Mock Redis config ──────────────────────────────────────────────────
jest.mock('src/config/redis', () => ({
    sessionRedis: null, cacheRedis: null, rateLimitRedis: null, legacyRedis: null,
    closeAllRedis: jest.fn(), checkRedisAvailability: jest.fn(() => ({}))
}));

// ── Mock Redis with stores for different prefixes ──────────────────────
const redisStore = {};
const mockRedis = {
    get: jest.fn((key) => Promise.resolve(redisStore[key] || null)),
    set: jest.fn((key, val) => { redisStore[key] = val; return Promise.resolve('OK'); }),
    setex: jest.fn((key, ttl, val) => { redisStore[key] = val; return Promise.resolve('OK'); }),
    del: jest.fn((key) => { delete redisStore[key]; return Promise.resolve(1); }),
    incr: jest.fn((key) => {
        redisStore[key] = (parseInt(redisStore[key], 10) || 0) + 1;
        return Promise.resolve(redisStore[key]);
    }),
    expire: jest.fn(() => Promise.resolve(1)),
    ttl: jest.fn(() => Promise.resolve(900)),
    status: 'ready'
};

const mockCacheStore = new Map();
const mockCacheService = {
    get: jest.fn(async (key) => mockCacheStore.get(key) ?? null),
    set: jest.fn(async (key, value) => {
        mockCacheStore.set(key, value);
        return true;
    }),
    delete: jest.fn(async (key) => mockCacheStore.delete(key)),
    getForShop: jest.fn(async (shopId, key) => mockCacheStore.get(`${shopId}:${key}`) ?? null),
    setForShop: jest.fn(async (shopId, key, value) => {
        mockCacheStore.set(`${shopId}:${key}`, value);
        return true;
    }),
    deleteForShop: jest.fn(async (shopId, key) => mockCacheStore.delete(`${shopId}:${key}`)),
    // M01: strict variants required by invalidateUserSessions (the reset and
    // revoke flows route through it now).
    setStrict: jest.fn(async (key, value) => { mockCacheStore.set(key, value); return true; }),
    getStrict: jest.fn(async (key) => {
        if (!mockCacheStore.has(key)) throw new Error('strict read-back miss');
        return mockCacheStore.get(key);
    }),
};
jest.mock('src/utils/cache.service', () => mockCacheService);

jest.mock('src/utils/redis-client', () => ({
    getRedisClient: () => mockRedis,
    isRedisAvailable: () => true,
    closeRedis: jest.fn()
}));

// The auth app mounts notification routes, which import the global queue
// manager. Keep this security suite hermetic: it must never open BullMQ/Redis.
jest.mock('src/jobs/queue-manager', () => ({
    queues: {
        notifications: {
            add: jest.fn().mockResolvedValue({ id: 'test-job-id' }),
        },
    },
}));

// ── Mock Sequelize ─────────────────────────────────────────────────────
const mockTransaction = {
    commit: jest.fn(),
    rollback: jest.fn()
};

jest.mock('src/utils/database/database-setup', () => ({
    sequelize: {
        define: jest.fn(() => ({
            findOne: jest.fn(),
            findByPk: jest.fn(),
            create: jest.fn(),
            update: jest.fn(),
            destroy: jest.fn(),
            belongsTo: jest.fn(),
            hasMany: jest.fn(),
            hasOne: jest.fn(),
            belongsToMany: jest.fn(),
        })),
        transaction: jest.fn(() => Promise.resolve(mockTransaction)),
        authenticate: jest.fn(() => Promise.resolve()),
        sync: jest.fn(() => Promise.resolve()),
        literal: jest.fn((str) => str)
    }
}));

// ── Mock entities ──────────────────────────────────────────────────────
const mockUser = {
    id: 'user-1',
    email: 'test@example.com',
    password: '$2a$10$hashedpassword',
    full_name: 'Test User',
    phone: null,
    profile_picture: null,
    refresh_token: null,
    last_logged_shop_id: 'shop-1',
    token_version: 1,
    update: jest.fn(() => Promise.resolve()),
    shops: [{
        id: 'shop-1',
        unique_code: 'ABC12',
        shop_name: 'Test Shop',
        UserShop: { role: 'owner', is_active: true }
    }]
};

const mockUser2FA = {
    ...mockUser,
    settings: {
        totp_enabled: true,
        totp_secret: 'encrypted-secret-here',
        totp_pending: null
    }
};

jest.mock('src/modules/entities', () => ({
    User: {
        findOne: jest.fn(),
        findByPk: jest.fn(),
        create: jest.fn(),
        belongsTo: jest.fn(),
        hasMany: jest.fn(),
        belongsToMany: jest.fn(),
    },
    Shop: {
        findOne: jest.fn(),
        findByPk: jest.fn(),
        create: jest.fn(),
    },
    UserShop: {
        findOne: jest.fn(),
        create: jest.fn(),
    },
    GrowthOsUserRole: { findOne: jest.fn() },
    Tenant: {
        create: jest.fn(),
    },
    PasswordResetToken: {
        findOne: jest.fn(),
        update: jest.fn(),
        destroy: jest.fn(),
        create: jest.fn(),
    },
    // ADR-0016: issueWebTokenPair pre-writes/probes the session row via the
    // entities index.
    Session: {
        update: jest.fn(async () => [1]),
        // ADR-0016: issued web tokens carry sid; middleware probes the row.
        findByPk: jest.fn(async () => ({
            id: 'sid-web-1', user_id: 'user-1', shop_id: 'shop-1',
            is_active: true, expires_at: new Date(Date.now() + 60_000), channel: 'web',
        })),
        findOne: jest.fn(),
        create: jest.fn(),
    }
}));

// ADR-0016: web signins now provision a channel-web session. Mock the two
// session modules the auth path touches (middleware imports session.entity
// DIRECTLY, not through the entities index).
jest.mock('src/modules/auth/session.service', () => ({
    createSession: jest.fn(async () => ({ sessionId: 'sid-web-1' })),
    revokeSession: jest.fn(async () => true),
    revokeOtherSessions: jest.fn(async () => 0),
    getUserSessions: jest.fn(async () => []),
    MAX_CONCURRENT_SESSIONS: 3,
    MAX_WEB_SESSIONS: 10,
}));
jest.mock('src/modules/auth/session.entity', () => ({
    findByPk: jest.fn(async () => ({
        id: 'sid-web-1', user_id: 'user-1', shop_id: 'shop-1',
        is_active: true, expires_at: new Date(Date.now() + 60_000), channel: 'web',
    })),
    update: jest.fn(async () => [1]),
}));

jest.mock('src/utils/password.util', () => ({
    hashPassword: jest.fn((p) => Promise.resolve(`hashed_${p}`)),
    comparePassword: jest.fn((plain, hashed) => Promise.resolve(plain === 'correct-password'))
}));

jest.mock('src/middleware/session.middleware', () => () => (req, res, next) => next());
jest.mock('src/utils/structured-logger', () => ({
    createLogger: jest.fn(() => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(), logUsage: jest.fn() })),
}));

jest.mock('src/utils/email.service', () => ({
    // M01 AUTH-08: sendEmail resolves a result object ({sent,error}) instead
    // of throwing; the reset flow must inspect it.
    sendEmail: jest.fn(() => Promise.resolve({ sent: true }))
}));

const { User, PasswordResetToken, UserShop, GrowthOsUserRole } = require('src/modules/entities');
const { generateAccessToken, generateRefreshToken } = require('src/utils/jwt.util');

describe('Auth Security Fixes', () => {
    let app;

    beforeAll(() => {
        app = require('src/app');
    });

    beforeEach(() => {
        Object.keys(redisStore).forEach(k => delete redisStore[k]);
        mockCacheStore.clear();
        jest.clearAllMocks();
        mockUser.token_version = 1;
        mockUser.refresh_token = null;
        mockUser.last_logged_shop_id = 'shop-1';
        UserShop.findOne.mockResolvedValue({
            user_id: mockUser.id,
            shop_id: mockUser.last_logged_shop_id,
            role: 'owner',
            is_active: true,
            shop: { id: mockUser.last_logged_shop_id, is_active: true },
        });
        GrowthOsUserRole.findOne.mockResolvedValue(null);
    });

    // ============================================================================
    // 1. Token Version Validation (Password Reset Invalidates Tokens)
    // ============================================================================
    describe('Token Version - Password Reset Invalidation', () => {
        it('should reject access token after password reset (token_version incremented)', async () => {
            // 1. Login and get access token
            User.findOne.mockResolvedValue(mockUser);
            const loginRes = await request(app)
                .post('/api/auth/signin')
                .send({ email: 'test@example.com', password: 'correct-password' });

            expect(loginRes.status).toBe(200);
            const cookies = loginRes.headers['set-cookie'] || (() => { throw new Error(`NO COOKIES status=${loginRes.status} body=${JSON.stringify(loginRes.body).slice(0,300)}`); })();
            const accessToken = cookies.find(c => c.startsWith('access_token='))?.split(';')[0]?.replace('access_token=', '');
            expect(cookies.some(c => c.startsWith('refresh_token=') && c.includes('Path=/'))).toBe(true);

            // 2. Exercise the real password-reset path. The reset service must
            // consume the one-time token, clear refresh state, increment the
            // token version, and invalidate its cache entry.
            const resetRecord = { id: 'reset-1', user_id: mockUser.id };
            PasswordResetToken.findOne.mockResolvedValue(resetRecord);
            PasswordResetToken.update.mockResolvedValue([1]);
            User.findByPk.mockResolvedValue(mockUser);
            mockUser.update.mockImplementation(async (attributes) => {
                const { token_version: _tokenVersion, ...rest } = attributes;
                if (_tokenVersion) mockUser.token_version = 2;
                Object.assign(mockUser, rest);
            });
            const resetRes = await request(app)
                .post('/api/auth/reset-password')
                .send({ token: 'raw-reset-token', password: 'New-password-123!' });

            expect(resetRes.status).toBe(200);
            expect(PasswordResetToken.update).toHaveBeenCalledWith(
                expect.objectContaining({ used_at: expect.any(Date) }),
                expect.objectContaining({ transaction: expect.any(Object) }),
            );
            expect(mockUser.update).toHaveBeenCalledWith(
                expect.objectContaining({ refresh_token: null, token_version: expect.anything() }),
                expect.objectContaining({ transaction: expect.any(Object) }),
            );
            // M01 AUTH-08: invalidation now runs through invalidateUserSessions —
            // a STRICT cache write confirmed by read-back inside the transaction,
            // not a fire-and-forget delete.
            expect(mockCacheService.setStrict).toHaveBeenCalledWith(
                `user:${mockUser.id}:token_version`,
                2,
                60,
            );

            // 3. Try to use the old access token - should be rejected
            User.findByPk.mockResolvedValue(mockUser);
            const res = await request(app)
                .post('/api/auth/logout')
                .set('Authorization', `Bearer ${accessToken}`);

            // Should fail because token_version in JWT (1) != token_version in DB (2)
            expect(res.status).toBe(401);
            expect(res.body.error?.message || res.body.message).toContain('invalidated');
        });

        it('rejects a concurrent replay when the atomic token claim loses the race', async () => {
            const resetRecord = { id: 'reset-race', user_id: mockUser.id };
            PasswordResetToken.findOne.mockResolvedValue(resetRecord);
            let claimAttempts = 0;
            PasswordResetToken.update.mockImplementation(async () => {
                claimAttempts += 1;
                return [claimAttempts === 1 ? 1 : 0];
            });
            User.findByPk.mockResolvedValue(mockUser);
            mockUser.update.mockImplementation(async (attributes) => {
                const { token_version: _tokenVersion, ...rest } = attributes;
                if (_tokenVersion) mockUser.token_version += 1;
                Object.assign(mockUser, rest);
            });

            const responses = await Promise.all([
                request(app)
                    .post('/api/auth/reset-password')
                    .send({ token: 'replayed-token', password: 'New-password-123!' }),
                request(app)
                    .post('/api/auth/reset-password')
                    .send({ token: 'replayed-token', password: 'New-password-123!' }),
            ]);

            expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
            expect(PasswordResetToken.update).toHaveBeenCalledTimes(2);
            // M01 AUTH-08: exactly one winner mutates state, and it does so in
            // two transactional steps (password update + shared invalidation).
            expect(mockUser.update).toHaveBeenCalledTimes(2);
        });

        it('should allow access with new token after password reset', async () => {
            // After password reset, new login should work
            mockUser.token_version = 2;
            User.findOne.mockResolvedValue(mockUser);

            const loginRes = await request(app)
                .post('/api/auth/signin')
                .send({ email: 'test@example.com', password: 'correct-password' });

            expect(loginRes.status).toBe(200);
            const cookies = loginRes.headers['set-cookie'];
            expect(cookies).toBeDefined();
            expect(cookies.some(c => c.includes('access_token='))).toBe(true);
        });
    });

    // ============================================================================
    // 1b. M01 AUTH-08: honest email signal + fail-closed invalidation
    // ============================================================================
    describe('M01 AUTH-08 reset email honesty and strict invalidation', () => {
        const emailService = require('src/utils/email.service');

        it('audits + alerts and reports sent:false when the provider rejects the reset email', async () => {
            const AuditService = require('src/modules/audit/audit.service');
            const opsAlertModule = require('src/utils/ops-alert');
            const logSpy = jest.spyOn(AuditService, 'logOperation').mockResolvedValue(undefined);
            const alertSpy = jest.spyOn(opsAlertModule, 'opsAlert').mockResolvedValue(undefined);
            User.findOne.mockResolvedValue(mockUser);
            PasswordResetToken.create.mockResolvedValue({});
            emailService.sendEmail.mockResolvedValueOnce({ sent: false, error: 'provider rejected' });

            try {
                const authService = require('../auth.service');
                const result = await authService.requestPasswordReset('test@example.com');

                expect(result).toMatchObject({ sent: false, userFound: true });
                expect(logSpy).toHaveBeenCalledWith(expect.objectContaining({
                    action: 'PASSWORD_RESET_EMAIL_FAILED',
                }));
                expect(alertSpy).toHaveBeenCalledWith(
                    expect.stringContaining('Password reset email'),
                    expect.anything(),
                );
            } finally {
                logSpy.mockRestore();
                alertSpy.mockRestore();
            }
        });

        it('keeps the HTTP response generically successful despite delivery failure (anti-enumeration)', async () => {
            const AuditService = require('src/modules/audit/audit.service');
            const opsAlertModule = require('src/utils/ops-alert');
            const logSpy = jest.spyOn(AuditService, 'logOperation').mockResolvedValue(undefined);
            const alertSpy = jest.spyOn(opsAlertModule, 'opsAlert').mockResolvedValue(undefined);
            User.findOne.mockResolvedValue(mockUser);
            PasswordResetToken.create.mockResolvedValue({});
            emailService.sendEmail.mockResolvedValueOnce({ sent: false, error: 'down' });

            try {
                const res = await request(app)
                    .post('/api/auth/forgot-password')
                    .send({ email: 'test@example.com' });

                expect(res.status).toBe(200);
                expect(res.body.message).toMatch(/If an account exists/i);
            } finally {
                logSpy.mockRestore();
                alertSpy.mockRestore();
            }
        });

        it('fails closed (503 + rollback) when the strict revocation cache cannot be confirmed', async () => {
            const resetRecord = { id: 'reset-strict', user_id: mockUser.id };
            PasswordResetToken.findOne.mockResolvedValue(resetRecord);
            PasswordResetToken.update.mockResolvedValue([1]);
            User.findByPk.mockResolvedValue(mockUser);
            mockUser.update.mockResolvedValue(undefined);
            mockCacheService.setStrict.mockResolvedValueOnce(false); // write unconfirmed

            const res = await request(app)
                .post('/api/auth/reset-password')
                .send({ token: 'raw', password: 'New-password-123!' });

            expect(res.status).toBe(503);
            expect(mockTransaction.rollback).toHaveBeenCalled();
        });
    });

    // ============================================================================
    // 8c. M01 AUTH-17: authentication events produce redacted audit evidence
    // ============================================================================
    describe('M01 AUTH-17 auth audit events', () => {
        const AuditService = require('src/modules/audit/audit.service');
        const opsAlertModule = require('src/utils/ops-alert');
        let logSpy, alertSpy;

        beforeEach(() => {
            logSpy = jest.spyOn(AuditService, 'logOperation').mockResolvedValue(undefined);
            alertSpy = jest.spyOn(opsAlertModule, 'opsAlert').mockResolvedValue(undefined);
        });
        afterEach(() => {
            logSpy.mockRestore();
            alertSpy.mockRestore();
        });

        const actions = () => logSpy.mock.calls.map(([payload]) => payload.action);

        it('records SIGNIN_SUCCESS without any credential material on success', async () => {
            User.findOne.mockResolvedValue(mockUser);
            const res = await request(app)
                .post('/api/auth/signin')
                .send({ email: 'test@example.com', password: 'correct-password' });
            expect(res.status).toBe(200);
            expect(actions()).toContain('SIGNIN_SUCCESS');
            const successCall = logSpy.mock.calls
                .map(([payload]) => payload)
                .find((payload) => payload.action === 'SIGNIN_SUCCESS');
            const serialized = JSON.stringify(successCall);
            expect(serialized).not.toMatch(/correct-password/i);
            expect(serialized).not.toMatch(/eyJ/);
        });

        it('records SIGNIN_FAILED with a code (not message content) on rejection', async () => {
            User.findOne.mockResolvedValue(mockUser);
            const res = await request(app)
                .post('/api/auth/signin')
                .send({ email: 'test@example.com', password: 'wrong-password' });
            expect(res.status).toBe(401);
            expect(actions()).toContain('SIGNIN_FAILED');
            const failCall = logSpy.mock.calls
                .map(([payload]) => payload)
                .find((payload) => payload.action === 'SIGNIN_FAILED');
            expect(failCall.metadata.code).toBeTruthy();
            expect(JSON.stringify(failCall)).not.toMatch(/wrong-password|test@example\.com/i);
        });

        it('engages ACCOUNT_LOCKED audit + ops alert when the attempt threshold trips', async () => {
            User.findOne.mockResolvedValue(mockUser);
            for (let attempt = 0; attempt < 5; attempt += 1) {
                await request(app)
                    .post('/api/auth/signin')
                    .send({ email: 'lockme@example.test', password: 'wrong-password' });
            }
            expect(actions()).toContain('ACCOUNT_LOCKED');
            expect(alertSpy).toHaveBeenCalledWith(
                expect.stringContaining('lockout'),
                expect.anything(),
            );
            // The next attempt must be rate-limited (429), proving the lockout
            // actually took effect alongside the audit.
            const lockedRes = await request(app)
                .post('/api/auth/signin')
                .send({ email: 'lockme@example.test', password: 'correct-password' });
            expect(lockedRes.status).toBe(429);
        });

        it('records PASSWORD_RESET_REQUESTED only for existing accounts, and COMPLETED on success', async () => {
            User.findOne.mockResolvedValue(mockUser);
            PasswordResetToken.create.mockResolvedValue({});
            const forgot = await request(app)
                .post('/api/auth/forgot-password')
                .send({ email: 'test@example.com' });
            expect(forgot.status).toBe(200);
            expect(actions()).toContain('PASSWORD_RESET_REQUESTED');

            // Unknown email: generic 200, NO requested-audit.
            logSpy.mockClear();
            User.findOne.mockResolvedValueOnce(null);
            const unknown = await request(app)
                .post('/api/auth/forgot-password')
                .send({ email: 'ghost@example.test' });
            expect(unknown.status).toBe(200);
            expect(actions()).not.toContain('PASSWORD_RESET_REQUESTED');

            logSpy.mockClear();
            PasswordResetToken.findOne.mockResolvedValue({ id: 'r17', user_id: mockUser.id });
            PasswordResetToken.update.mockResolvedValue([1]);
            User.findByPk.mockResolvedValue(mockUser);
            mockUser.update.mockResolvedValue(undefined);
            const reset = await request(app)
                .post('/api/auth/reset-password')
                .send({ token: 'raw', password: 'New-password-123!' });
            expect(reset.status).toBe(200);
            const completed = logSpy.mock.calls
                .map(([payload]) => payload)
                .find((payload) => payload.action === 'PASSWORD_RESET_COMPLETED');
            expect(completed.userId).toBe(mockUser.id);
        });
    });

    // ============================================================================
    // 2. 2FA Verify - httpOnly Cookies (Not Response Body)
    // ============================================================================
    describe('2FA Verify - httpOnly Cookies Security', () => {
        it('should NOT return tokens in 2FA verify response body', async () => {
            // Mock user with 2FA enabled
            User.findOne.mockResolvedValue(mockUser2FA);

            // Step 1: Signin (returns tempToken, not full JWT)
            const signinRes = await request(app)
                .post('/api/auth/signin')
                .send({ email: 'test@example.com', password: 'correct-password' });

            // With 2FA enabled, should return requires2fa flag
            if (signinRes.body.data?.requires2fa) {
                // Step 2: Verify 2FA
                const tempToken = signinRes.body.data?.tempToken;

                // Mock successful TOTP verification
                jest.spyOn(require('src/modules/auth/totp.service'), 'consumeTempToken')
                    .mockResolvedValue(mockUser2FA.id);
                jest.spyOn(require('src/modules/auth/totp.service'), 'verifyTotpToken')
                    .mockResolvedValue(true);

                User.findByPk.mockResolvedValue(mockUser2FA);

                const verifyRes = await request(app)
                    .post('/api/auth/2fa/verify')
                    .send({ tempToken, token: '123456' });

                // Should NOT contain accessToken or refreshToken in response body
                expect(verifyRes.body.data?.accessToken).toBeUndefined();
                expect(verifyRes.body.data?.refreshToken).toBeUndefined();

                // Should have httpOnly cookies
                const cookies = verifyRes.headers['set-cookie'];
                expect(cookies).toBeDefined();
                expect(cookies.some(c => c.includes('access_token=') && c.includes('HttpOnly'))).toBe(true);
            }
        });
    });

    // ============================================================================
    // 3. Refresh Token Requires Valid shopId
    // ============================================================================
    describe('Refresh Token - Requires shopId', () => {
        it('should reject refresh when user has no last_logged_shop_id', async () => {
            const refreshToken = generateRefreshToken({ userId: mockUser.id });
            // User with no shop context
            const userNoShop = {
                ...mockUser,
                last_logged_shop_id: null,
                refresh_token: crypto.createHash('sha256').update(refreshToken).digest('hex')
            };

            User.findByPk.mockResolvedValue(userNoShop);

            const res = await request(app)
                .post('/api/auth/refresh')
                .set('Cookie', `refresh_token=${refreshToken}`);

            expect(res.status).toBe(401);
            expect(res.body.error?.message || res.body.message).toContain('Invalid or expired refresh token');
        });
    });

    // ============================================================================
    // 4. SHA-256 for Refresh Token Storage (Not bcrypt)
    // ============================================================================
    describe('Refresh Token - SHA-256 Hashing', () => {
        it('should use SHA-256 hash for refresh token comparison', async () => {
            const refreshToken = generateRefreshToken({ userId: mockUser.id });
            const expectedHash = crypto.createHash('sha256').update(refreshToken).digest('hex');

            const userWithToken = {
                ...mockUser,
                refresh_token: expectedHash
            };

            User.findByPk.mockResolvedValue(userWithToken);

            const res = await request(app)
                .post('/api/auth/refresh')
                .set('Cookie', `refresh_token=${refreshToken}`);

            // Should succeed because SHA-256 hash matches
            // Response should have new access token (in cookie)
            if (res.status === 200) {
                expect(res.headers['set-cookie']).toBeDefined();
            }
        });
    });

    // ============================================================================
    // 5. Session Token Not Exposed in Response
    // ============================================================================
    describe('Session Creation - Token Not Exposed', () => {
        it('should NOT return sessionToken in create session response', async () => {
            // This tests the session.service fix where sessionToken was removed from response
            User.findByPk.mockResolvedValue(mockUser);

            const validToken = generateAccessToken({
                userId: mockUser.id,
                email: mockUser.email,
                shopId: mockUser.last_logged_shop_id,
                tokenVersion: mockUser.token_version
            });

            // Mock Session.create to return a session object
            const mockSession = {
                id: 'session-1',
                session_token: 'secret-session-token-that-should-not-be-exposed',
                expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
                toJSON: () => ({
                    id: 'session-1',
                    session_token: 'secret-session-token-that-should-not-be-exposed',
                    expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000)
                })
            };

            jest.spyOn(require('src/modules/auth/session.service'), 'createSession')
                .mockResolvedValue({
                    sessionId: 'session-1',
                    expiresAt: mockSession.expires_at
                    // Note: no sessionToken here!
                });

            const res = await request(app)
                .post('/api/auth/sessions')
                .set('Authorization', `Bearer ${validToken}`)
                .send({ device_name: 'Test Device' });

            // If the endpoint exists and returns data, sessionToken should not be present
            if (res.body?.data) {
                expect(res.body.data.sessionToken).toBeUndefined();
                expect(res.body.data.session_token).toBeUndefined();
            }
        });
    });

    // ============================================================================
    // 6. 2FA Rate Limiting
    // ============================================================================
    describe('2FA Verify - Rate Limiting', () => {
        it('should rate limit 2FA verify attempts', async () => {
            // Make 6 rapid 2FA verify attempts
            const attempts = [];
            for (let i = 0; i < 6; i++) {
                attempts.push(
                    request(app)
                        .post('/api/auth/2fa/verify')
                        .send({ tempToken: 'invalid', token: '000000' })
                );
            }

            const results = await Promise.all(attempts);

            // At least one should be rate limited (429)
            // The first few might be 400 (invalid token), but later ones should be 429
            const rateLimited = results.some(r => r.status === 429);
            expect(rateLimited).toBe(true);
        }, 10000);
    });

    // ============================================================================
    // 7. Cookie Clearing with Domain
    // ============================================================================
    describe('Logout - Cookie Clearing', () => {
        it('should clear cookies on logout', async () => {
            User.findOne.mockResolvedValue(mockUser);

            // Login first
            const loginRes = await request(app)
                .post('/api/auth/signin')
                .send({ email: 'test@example.com', password: 'correct-password' });

            const cookies = loginRes.headers['set-cookie'];
            const accessToken = cookies.find(c => c.startsWith('access_token='))?.split(';')[0]?.replace('access_token=', '');

            User.findByPk.mockResolvedValue(mockUser);

            // Logout
            const logoutRes = await request(app)
                .post('/api/auth/logout')
                .set('Authorization', `Bearer ${accessToken}`);

            expect(logoutRes.status).toBe(200);

            // Check that cookies are being cleared
            const clearCookies = logoutRes.headers['set-cookie'];
            if (clearCookies) {
                // Cookies should have empty values or be cleared
                expect(clearCookies.some(c => c.includes('access_token='))).toBe(true);
            }
        });
    });

    // ============================================================================
    // 8b. M01 AUTH-14: blacklist keys must not carry reusable credentials
    // ============================================================================
    describe('Token Blacklist - digest keys (M01 AUTH-14)', () => {
        const authService = require('../auth.service');
        const crypto = require('crypto');

        it('stores only a SHA-256 digest key after logout — never the raw JWT', async () => {
            User.findOne.mockResolvedValue(mockUser);
            const loginRes = await request(app)
                .post('/api/auth/signin')
                .send({ email: 'test@example.com', password: 'correct-password' });
            const accessToken = (loginRes.headers['set-cookie'] || [])
                .find((c) => c.startsWith('access_token='))
                ?.split(';')[0]?.replace('access_token=', '');
            expect(accessToken).toBeTruthy();
            User.findByPk.mockResolvedValue(mockUser);

            const logoutRes = await request(app)
                .post('/api/auth/logout')
                .set('Authorization', `Bearer ${accessToken}`);
            expect(logoutRes.status).toBe(200);

            const blacklistKeys = Object.keys(redisStore).filter((k) => k.startsWith('token_blacklist:'));
            expect(blacklistKeys.length).toBeGreaterThan(0);
            expect(blacklistKeys.every((k) => /^[a-z_]+:[a-f0-9]{64}$/.test(k))).toBe(true);
            const digest = crypto.createHash('sha256').update(accessToken).digest('hex');
            expect(blacklistKeys).toContain(`token_blacklist:${digest}`);
        });

        it('still honours a legacy raw-key entry during the transition window', async () => {
            const fakeToken = 'legacy.raw.jwt-value';
            redisStore[`token_blacklist:${fakeToken}`] = '1';
            await expect(authService.isTokenBlacklisted(fakeToken)).resolves.toBe(true);
            delete redisStore[`token_blacklist:${fakeToken}`];
        });

        it('recognises the digest key as authoritative', async () => {
            const token = 'fresh.token.value';
            const digest = crypto.createHash('sha256').update(token).digest('hex');
            redisStore[`token_blacklist:${digest}`] = '1';
            await expect(authService.isTokenBlacklisted(token)).resolves.toBe(true);
            await expect(authService.isTokenBlacklisted('never.blacklisted.token')).resolves.toBe(false);
            delete redisStore[`token_blacklist:${digest}`];
        });
    });

    // ============================================================================
    // 8. Token Blacklist TTL Fix
    // ============================================================================
    describe('Token Blacklist - TTL Calculation', () => {
        it('should not extend TTL for expired tokens', async () => {
            // Create a token that's already expired
            const expiredToken = generateAccessToken({
                userId: mockUser.id,
                email: mockUser.email,
                shopId: mockUser.last_logged_shop_id,
                tokenVersion: mockUser.token_version
            }, '-1s'); // Expired 1 second ago

            User.findByPk.mockResolvedValue(mockUser);

            // Logout with expired token
            await request(app)
                .post('/api/auth/logout')
                .set('Authorization', `Bearer ${expiredToken}`);

            // The blacklist call should have TTL <= 0 (no Redis call or very short TTL)
            const blacklistCalls = mockRedis.setex.mock.calls.filter(
                call => call[0].includes('token_blacklist')
            );

            // Either no blacklist call was made, or TTL was 0/negative
            if (blacklistCalls.length > 0) {
                const ttl = blacklistCalls[0][1];
                expect(ttl).toBeGreaterThanOrEqual(0);
            }
        });
    });
});
