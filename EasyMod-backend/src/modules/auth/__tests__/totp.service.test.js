/**
 * TOTP Service Tests
 * Tests for 2FA/TOTP functionality including the security fixes
 */

const crypto = require('crypto');

// Set env vars before loading modules
process.env.NODE_ENV = 'test';
process.env.APP_SECRET = 'test-app-secret-32-chars-long!!';
process.env.JWT_SECRET = 'test-jwt-secret-32-chars-long!!';

// Mock Redis
const redisStore = {};
const mockRedis = {
    get: jest.fn((key) => Promise.resolve(redisStore[key] || null)),
    setex: jest.fn((key, ttl, val) => { redisStore[key] = val; return Promise.resolve('OK'); }),
    del: jest.fn((key) => { delete redisStore[key]; return Promise.resolve(1); }),
    // Real Redis executes SET ... NX and GETDEL atomically; the mock does the
    // same by resolving each synchronously at call time.
    set: jest.fn((key, val, ...args) => {
        if (args.includes('NX') && key in redisStore) return Promise.resolve(null);
        redisStore[key] = val;
        return Promise.resolve('OK');
    }),
    getdel: jest.fn((key) => {
        const value = key in redisStore ? redisStore[key] : null;
        delete redisStore[key];
        return Promise.resolve(value);
    }),
    status: 'ready'
};

const mockTransaction = { LOCK: { UPDATE: 'UPDATE' } };
const mockInvalidateUserSessions = jest.fn().mockResolvedValue(2);

jest.mock('src/utils/redis-client', () => ({
    getRedisClient: () => mockRedis
}));

jest.mock('src/utils/database/database-setup', () => ({
    sequelize: {
        transaction: jest.fn(async (callback) => callback(mockTransaction)),
    },
}));

jest.mock('src/modules/auth/session-invalidation.service', () => ({
    invalidateUserSessions: mockInvalidateUserSessions,
}));

// Mock User entity
const mockUser = {
    id: 'user-1',
    email: 'test@example.com',
    settings: {},
    password: 'valid-hash:correct-horse',
    update: jest.fn(function(data) {
        this.settings = { ...this.settings, ...data.settings };
        return Promise.resolve();
    })
};

const mockComparePassword = jest.fn(async (candidate, stored) => stored === `valid-hash:${candidate}`);
jest.mock('src/utils/password.util', () => ({
    comparePassword: (...args) => mockComparePassword(...args),
}));

const mockAuditLog = jest.fn(async () => {});
jest.mock('src/modules/audit/audit.service', () => ({
    logOperation: (...args) => mockAuditLog(...args),
}));

jest.mock('src/modules/entities', () => ({
    User: {
        findByPk: jest.fn(() => Promise.resolve(mockUser))
    }
}));

const { User } = require('src/modules/entities');
const totpService = require('src/modules/auth/totp.service');

const decodeBase32 = (base32Secret) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const character of base32Secret.toUpperCase().replace(/=+$/, '')) {
        const value = alphabet.indexOf(character);
        if (value >= 0) bits += value.toString(2).padStart(5, '0');
    }

    const bytes = [];
    for (let index = 0; index + 8 <= bits.length; index += 8) {
        bytes.push(parseInt(bits.slice(index, index + 8), 2));
    }
    return Buffer.from(bytes);
};

const currentTotpToken = (base32Secret, now = Date.now()) => {
    const counter = Math.floor(now / 1000 / 30);
    const counterBuffer = Buffer.alloc(8);
    counterBuffer.writeBigUInt64BE(BigInt(counter));
    const digest = crypto.createHmac('sha1', decodeBase32(base32Secret))
        .update(counterBuffer)
        .digest();
    const offset = digest[digest.length - 1] & 0x0f;
    const code = ((digest[offset] & 0x7f) << 24)
        | ((digest[offset + 1] & 0xff) << 16)
        | ((digest[offset + 2] & 0xff) << 8)
        | (digest[offset + 3] & 0xff);
    return String(code % 1000000).padStart(6, '0');
};

const enableTestTotp = async (userId = 'user-1') => {
    const { secret } = await totpService.generateTotpSecret(userId);
    const encryptedSecret = mockUser.settings.totp_pending;
    mockUser.settings = {
        ...mockUser.settings,
        totp_pending: null,
        totp_secret: encryptedSecret,
        totp_enabled: true
    };
    return secret;
};

describe('TOTP Service Security', () => {
    beforeEach(() => {
        Object.keys(redisStore).forEach(k => delete redisStore[k]);
        jest.clearAllMocks();
        mockUser.settings = {};
    });

    describe('Encryption Key', () => {
        it('should throw error when every encryption secret is missing', async () => {
            // JWT_ACCESS_SECRET is a third accepted source (totp.service.js:18).
            // Leaving it set meant the module resolved a key and did not throw.
            const saved = {
                APP_SECRET: process.env.APP_SECRET,
                JWT_SECRET: process.env.JWT_SECRET,
                JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
            };
            delete process.env.APP_SECRET;
            delete process.env.JWT_SECRET;
            delete process.env.JWT_ACCESS_SECRET;

            try {
                // The service reads the key lazily; reuse its existing instance
                // so module reload does not run dotenv and repopulate the secrets.
                await expect(totpService.generateTotpSecret('user-1'))
                    .rejects.toThrow(/required for TOTP encryption/);
            } finally {
                // Restore in a finally: a bare assignment after the assertion is
                // skipped when it fails, and every later test in this file then
                // dies on the missing secret instead of reporting its own result.
                Object.entries(saved).forEach(([k, v]) => {
                    if (v === undefined) delete process.env[k];
                    else process.env[k] = v;
                });
            }
        });
    });

    describe('TOTP Token Replay Protection', () => {
        it('should mark TOTP token as used after successful verification', async () => {
            const userId = 'user-1';
            // enableTestTotp drives the service's own setup path, so totp_secret
            // holds the encrypted iv:tag:ciphertext form rather than a raw base32
            // string that decryptSecret would split into an undefined tag.
            const secret = await enableTestTotp(userId);
            const token = currentTotpToken(secret);

            await totpService.verifyTotpToken(userId, token);

            // The code is recorded as used, so presenting it again is refused.
            expect(redisStore[`totp_used:${userId}:${token}`]).toBe('1');
            await expect(totpService.verifyTotpToken(userId, token))
                .rejects
                .toThrow('already used');
        });

        it('accepts a code exactly once when two verifications race', async () => {
            const userId = 'user-1';
            const secret = await enableTestTotp(userId);
            const token = currentTotpToken(secret);

            const results = await Promise.allSettled([
                totpService.verifyTotpToken(userId, token),
                totpService.verifyTotpToken(userId, token),
            ]);

            expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
            const rejected = results.filter((r) => r.status === 'rejected');
            expect(rejected).toHaveLength(1);
            expect(rejected[0].reason.message).toMatch(/already used/);
        });

        it('should reject reused TOTP tokens', async () => {
            const userId = 'user-1';
            const secret = await enableTestTotp(userId);
            const token = currentTotpToken(secret);

            // Mark token as already used
            redisStore[`totp_used:${userId}:${token}`] = '1';

            // Try to verify again - should throw
            await expect(totpService.verifyTotpToken(userId, token))
                .rejects
                .toThrow('already used');
        });
    });

    describe('TOTP Secret Encryption', () => {
        it('should encrypt TOTP secret when enabling 2FA', async () => {
            const userId = 'user-1';

            // Generate secret
            await totpService.generateTotpSecret(userId);

            // Check that settings were updated with encrypted pending secret
            const updateCall = mockUser.update.mock.calls[0];
            expect(updateCall[0].settings).toHaveProperty('totp_pending');

            // The pending secret should be encrypted (contains IV:TAG:ENCRYPTED format)
            const encryptedSecret = updateCall[0].settings.totp_pending;
            expect(encryptedSecret).toMatch(/^[a-f0-9]{24}:[a-f0-9]{32}:[a-f0-9]+$/);
        });

        it('disables TOTP and revokes the existing access/session generation atomically', async () => {
            const secret = await enableTestTotp();
            const token = currentTotpToken(secret);

            await expect(totpService.disableTotp('user-1', token, 'correct-horse'))
                .resolves.toEqual({ disabled: true });

            expect(mockUser.update).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    settings: expect.objectContaining({
                        totp_secret: null,
                        totp_pending: null,
                        totp_enabled: false,
                    }),
                }),
                { transaction: mockTransaction },
            );
            expect(mockInvalidateUserSessions).toHaveBeenCalledWith('user-1', {
                transaction: mockTransaction,
            });
        });
    });

    // ── M01 AUTH-10 engineering slice ──────────────────────────────────────
    describe('M01 enable hardening (replay claim + session invalidation)', () => {
        it('refuses to enroll with an already-claimed code (deterministic replay window)', async () => {
            const { secret } = await totpService.generateTotpSecret('user-1');
            const pending = mockUser.settings.totp_pending;
            const token = currentTotpToken(secret);

            await expect(totpService.enableTotp('user-1', token)).resolves.toEqual({ enabled: true });

            // Restore a pending setup that carries the SAME secret: without an
            // enrollment replay claim this second presentation would enroll
            // again; with the claim the already-used code is refused.
            mockUser.settings = { ...mockUser.settings, totp_enabled: false, totp_pending: pending };
            await expect(totpService.enableTotp('user-1', token))
                .rejects.toThrow(/already used/);
        });

        it('routes enable through invalidateUserSessions in the caller transaction and audits it', async () => {
            const { secret } = await totpService.generateTotpSecret('user-1');
            const token = currentTotpToken(secret);

            await totpService.enableTotp('user-1', token);

            expect(mockInvalidateUserSessions).toHaveBeenCalledWith('user-1', {
                transaction: mockTransaction,
            });
            expect(mockAuditLog).toHaveBeenCalledWith(
                expect.objectContaining({ action: 'TOTP_ENABLED', resourceType: 'USER' }),
                expect.anything(),
            );
            expect(mockUser.settings.totp_enabled).toBe(true);
        });

        it('enable no longer just nulls the refresh slot without bumping the revocation epoch', async () => {
            const { secret } = await totpService.generateTotpSecret('user-1');
            const token = currentTotpToken(secret);

            await totpService.enableTotp('user-1', token);

            const lastUpdate = mockUser.update.mock.calls.at(-1)[0];
            expect(lastUpdate.refresh_token).toBeUndefined();
        });
    });

    describe('M01 disable requires password re-auth', () => {
        it('refuses a disable that carries only a valid TOTP code', async () => {
            const secret = await enableTestTotp();
            const token = currentTotpToken(secret);

            await expect(totpService.disableTotp('user-1', token, 'wrong-password'))
                .rejects.toMatchObject({ status: 401, code: 'AUTH_INVALID_CURRENT_PASSWORD' });
            expect(mockUser.settings.totp_enabled).toBe(true);
            expect(mockInvalidateUserSessions).not.toHaveBeenCalled();
        });

        it('refuses a disable with no password at all', async () => {
            const secret = await enableTestTotp();
            const token = currentTotpToken(secret);

            await expect(totpService.disableTotp('user-1', token))
                .rejects.toMatchObject({ status: 401, code: 'AUTH_INVALID_CURRENT_PASSWORD' });
        });

        it('accepts password + code and still invalidates sessions and audits', async () => {
            const secret = await enableTestTotp();
            const token = currentTotpToken(secret);

            await expect(totpService.disableTotp('user-1', token, 'correct-horse'))
                .resolves.toEqual({ disabled: true });
            expect(mockInvalidateUserSessions).toHaveBeenCalledWith('user-1', {
                transaction: mockTransaction,
            });
            expect(mockAuditLog).toHaveBeenCalledWith(
                expect.objectContaining({ action: 'TOTP_DISABLED', resourceType: 'USER' }),
                expect.anything(),
            );
        });
    });

    // ── M01 AUTH-20: dedicated key chain + lazy migration ─────────────────
    describe('M01 AUTH-20 key chain', () => {
        const savedDedicated = process.env.TOTP_ENCRYPTION_KEY;
        afterEach(() => {
            if (savedDedicated === undefined) delete process.env.TOTP_ENCRYPTION_KEY;
            else process.env.TOTP_ENCRYPTION_KEY = savedDedicated;
        });

        it('decrypts a legacy APP_SECRET blob via the fallback chain (index > 0)', () => {
            delete process.env.TOTP_ENCRYPTION_KEY;
            const legacyBlob = totpService.encryptSecret('BASE32LEGACY');
            process.env.TOTP_ENCRYPTION_KEY = 'dedicated-totp-key-at-least-32-chars!';

            const { plaintext, legacyIndex } = totpService.decryptSecretDetailed(legacyBlob);
            expect(plaintext).toBe('BASE32LEGACY');
            expect(legacyIndex).toBeGreaterThan(0);
        });

        it('writes new blobs under the dedicated key (index 0)', () => {
            process.env.TOTP_ENCRYPTION_KEY = 'dedicated-totp-key-at-least-32-chars!';
            const blob = totpService.encryptSecret('BASE32NEW');
            const { plaintext, legacyIndex } = totpService.decryptSecretDetailed(blob);
            expect(plaintext).toBe('BASE32NEW');
            expect(legacyIndex).toBe(0);
        });

        it('verifyTotpToken migrates a legacy secret to the dedicated key after a successful verification', async () => {
            delete process.env.TOTP_ENCRYPTION_KEY;
            const secret = await enableTestTotp();
            const legacyStored = mockUser.settings.totp_secret;
            process.env.TOTP_ENCRYPTION_KEY = 'dedicated-totp-key-at-least-32-chars!';

            await expect(totpService.verifyTotpToken('user-1', currentTotpToken(secret)))
                .resolves.toBe(true);

            expect(mockUser.settings.totp_secret).not.toBe(legacyStored);
            expect(totpService.decryptSecretDetailed(mockUser.settings.totp_secret).legacyIndex).toBe(0);
        });

        it('a blob no configured key can open fails closed with a clean service error', () => {
            delete process.env.TOTP_ENCRYPTION_KEY;
            const blob = totpService.encryptSecret('BASE32X');
            // Corrupt the ciphertext so every derivation fails its auth-tag check.
            const [iv, tag, enc] = blob.split(':');
            const corrupted = [iv, tag, (enc[0] === 'a' ? 'b' : 'a') + enc.slice(1)].join(':');
            expect(corrupted).not.toBe(blob);

            expect(() => totpService.decryptSecretDetailed(corrupted))
                .toThrow(expect.objectContaining({ code: 'TOTP_SECRET_UNREADABLE', status: 503 }));
        });

        it('without a dedicated key the historical derivation is unchanged', () => {
            delete process.env.TOTP_ENCRYPTION_KEY;
            const blob = totpService.encryptSecret('BASE32Y');
            // Same APP_SECRET-derived key as before M01: round-trips at index 0.
            expect(totpService.decryptSecretDetailed(blob)).toEqual({
                plaintext: 'BASE32Y',
                legacyIndex: 0,
            });
        });
    });

    describe('TOTP Temp Token', () => {
        it('should save temp token with 5 minute TTL', async () => {
            const userId = 'user-1';
            const tempToken = 'temp-token-123';

            await totpService.saveTempToken(userId, tempToken);

            expect(mockRedis.setex).toHaveBeenCalledWith(
                `totp_temp:${tempToken}`,
                300, // 5 minutes
                userId
            );
        });

        it('should consume and delete temp token', async () => {
            const tempToken = 'temp-token-456';
            const userId = 'user-1';

            // Setup token in Redis
            redisStore[`totp_temp:${tempToken}`] = userId;

            const result = await totpService.consumeTempToken(tempToken);

            expect(result).toBe(userId);
            expect(redisStore[`totp_temp:${tempToken}`]).toBeUndefined();
            await expect(totpService.consumeTempToken(tempToken)).resolves.toBeNull();
        });

        it('hands a temp token to exactly one of two concurrent consumers', async () => {
            const tempToken = 'temp-token-race';
            redisStore[`totp_temp:${tempToken}`] = 'user-1';

            const results = await Promise.all([
                totpService.consumeTempToken(tempToken),
                totpService.consumeTempToken(tempToken),
            ]);

            expect(results.filter((r) => r === 'user-1')).toHaveLength(1);
            expect(results.filter((r) => r === null)).toHaveLength(1);
        });

        it('should return null for invalid temp token', async () => {
            const result = await totpService.consumeTempToken('invalid-token');
            expect(result).toBeNull();
        });
    });
});
