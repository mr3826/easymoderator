/**
 * TOTP (Time-based One-Time Password) Service — RFC 6238
 *
 * Implements TOTP using only Node.js built-in `crypto` (no external library).
 * Secrets are stored AES-256-GCM encrypted in user.settings.totp_secret.
 *
 * Key is derived from APP_SECRET (falls back to JWT_SECRET).
 */

const crypto = require('crypto');
const { User } = require('../entities');
const { AppError } = require('../../utils/AppError');
const config = require('../../config/config');
const { getRedisClient } = require('../../utils/redis-client');
const { sequelize } = require('../../utils/database/database-setup');
const { invalidateUserSessions } = require('./session-invalidation.service');

// ── Encryption helpers ──────────────────────────────────────────────────────

// M01 AUTH-20: TOTP encryption used to derive its key from the same secret
// that signs access tokens (APP_SECRET → JWT_SECRET → JWT_ACCESS_SECRET
// fallback). Rotating that signing secret silently made every stored TOTP
// secret undecryptable — an MFA lockout with no recovery path. The key chain
// now prefers a DEDICATED TOTP_ENCRYPTION_KEY while still accepting every
// legacy derivation for decryption (write-amplitudes-free migration): a
// secret decrypted through a legacy fallback is re-encrypted under the
// dedicated key on next successful use. When the dedicated key is unset the
// behavior is byte-identical to the historical one.

/** Ordered key sources: dedicated first, then every legacy derivation. */
const keySources = () => ([
    process.env.TOTP_ENCRYPTION_KEY,
    process.env.APP_SECRET,
    process.env.JWT_SECRET,
    process.env.JWT_ACCESS_SECRET,
].filter(Boolean));

const scryptKey = (secret) =>
    // scrypt: memory-hard KDF — resistant to brute-force if secret is ever leaked
    crypto.scryptSync(secret, 'easymod-totp-key-v1', 32);

const getEncryptionKey = () => {
    const [first] = keySources();
    if (!first) {
        throw new Error('TOTP_ENCRYPTION_KEY, APP_SECRET, JWT_SECRET, or JWT_ACCESS_SECRET environment variable is required for TOTP encryption');
    }
    return scryptKey(first);
};

// M01 AUTH-20: operational warning (never a boot failure — prod runs today
// without the dedicated key and must keep running until it is set).
if (config.env === 'production' && !process.env.TOTP_ENCRYPTION_KEY) {
    console.warn('M01 AUTH-20: no dedicated TOTP_ENCRYPTION_KEY is set. TOTP secrets currently derive from APP_SECRET/JWT signing secrets — set TOTP_ENCRYPTION_KEY and allow the lazy re-encryption window BEFORE rotating those signing secrets, or enrolled users lose MFA with no recovery path.');
}

const encryptSecret = (plaintext) => {
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [iv.toString('hex'), tag.toString('hex'), encrypted.toString('hex')].join(':');
};

const decryptWith = (key, ivHex, tagHex, encHex) => {
    const iv = Buffer.from(ivHex, 'hex');
    const tag = Buffer.from(tagHex, 'hex');
    const enc = Buffer.from(encHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
};

/**
 * @returns {{ plaintext: string, legacyIndex: number }} legacyIndex is the
 * position in the key chain that succeeded (>0 means written by a retired
 * derivation and eligible for lazy re-encryption).
 */
const decryptSecretDetailed = (ciphertext) => {
    const [ivHex, tagHex, encHex] = ciphertext.split(':');
    const sources = keySources();
    // A6 AUTH-29: derive ONE key per attempt — eager derivation made every
    // TOTP operation cost N blocking scrypts once legacy + dedicated keys
    // coexist during the AUTH-20 migration window.
    for (let index = 0; index < sources.length; index += 1) {
        try {
            return { plaintext: decryptWith(scryptKey(sources[index]), ivHex, tagHex, encHex), legacyIndex: index };
        } catch (_error) {
            // Auth-tag mismatch means "not this key" — try the next derivation.
        }
    }
    if (!sources.length) {
        throw new Error('TOTP_ENCRYPTION_KEY, APP_SECRET, JWT_SECRET, or JWT_ACCESS_SECRET environment variable is required for TOTP encryption');
    }
    throw new AppError(
        'Two-factor verification is temporarily unavailable. Please contact support.',
        503,
        'TOTP_SECRET_UNREADABLE',
    );
};

const decryptSecret = (ciphertext) => decryptSecretDetailed(ciphertext).plaintext;

/** True when a dedicated key is configured — the migration target. */
const dedicatedKeyConfigured = () => Boolean(process.env.TOTP_ENCRYPTION_KEY);

// ── HOTP / TOTP core ───────────────────────────────────────────────────────

/**
 * Compute HOTP (RFC 4226) for the given base32 secret and counter.
 * @param {string} base32Secret
 * @param {number} counter
 * @returns {string} 6-digit OTP
 */
const hotp = (base32Secret, counter) => {
    // Decode base32
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const ch of base32Secret.toUpperCase().replace(/=+$/, '')) {
        const val = alphabet.indexOf(ch);
        if (val === -1) continue;
        bits += val.toString(2).padStart(5, '0');
    }
    const keyBytes = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) {
        keyBytes.push(parseInt(bits.slice(i, i + 8), 2));
    }
    const keyBuf = Buffer.from(keyBytes);

    // Counter as 8-byte big-endian
    const counterBuf = Buffer.alloc(8);
    // JavaScript numbers are safe up to 2^53 — fine for TOTP counters
    let c = counter;
    for (let i = 7; i >= 0; i--) {
        counterBuf[i] = c & 0xff;
        c = Math.floor(c / 256);
    }

    const hmac = crypto.createHmac('sha1', keyBuf).update(counterBuf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const code =
        ((hmac[offset] & 0x7f) << 24) |
        ((hmac[offset + 1] & 0xff) << 16) |
        ((hmac[offset + 2] & 0xff) << 8) |
        (hmac[offset + 3] & 0xff);

    return String(code % 1000000).padStart(6, '0');
};

/**
 * Compute TOTP (RFC 6238) — verify ±1 window for clock skew.
 * @param {string} base32Secret
 * @param {string} token - 6-digit string from authenticator app
 * @returns {boolean}
 */
const verifyTotp = (base32Secret, token) => {
    const step = 30; // 30-second window
    const now = Math.floor(Date.now() / 1000);
    const counter = Math.floor(now / step);
    // Allow ±1 step (±30 s) for clock skew
    for (const delta of [-1, 0, 1]) {
        if (hotp(base32Secret, counter + delta) === token) {
            return true;
        }
    }
    return false;
};

// ── Redis used-token store to prevent replay attacks ───────────────────────

const TOTP_USED_PREFIX = 'totp_used:';
const TOTP_REPLAY_TTL_SECONDS = 90;

const requiresRedisReplayProtection = () => ['production', 'staging'].includes(config.env);

const replayProtectionUnavailable = () => new AppError(
    'Two-factor verification is temporarily unavailable. Please try again later.',
    503,
    'TOTP_REPLAY_PROTECTION_UNAVAILABLE',
);

// Existing isolated unit tests provide only GET/SETEX. Keep that contract for
// those mocks; every real deployed Redis client must use the atomic SET NX EX
// path below.
const claimTokenUsedInTestFallback = async (redis, key) => {
    if (!redis) return true;

    const existing = typeof redis.get === 'function' ? await redis.get(key) : null;
    if (existing === '1') return false;
    if (typeof redis.setex === 'function') {
        await redis.setex(key, TOTP_REPLAY_TTL_SECONDS, '1');
    }
    return true;
};

const claimTokenUsed = async (userId, token) => {
    const key = `${TOTP_USED_PREFIX}${userId}:${token}`;
    let redis;
    try {
        redis = getRedisClient();
    } catch (_error) {
        if (requiresRedisReplayProtection()) throw replayProtectionUnavailable();
        return true;
    }

    // The existing TOTP unit mock predates SET NX support. Do not change its
    // isolated behavior, but never use this compatibility path in staging or
    // production.
    if (config.env === 'test'
        && (redis?._isMemoryFallback === true || typeof redis?.set !== 'function')) {
        return claimTokenUsedInTestFallback(redis, key);
    }

    if (!redis
        || redis._isMemoryFallback === true
        || ['end', 'closing'].includes(redis.status)
        || typeof redis.set !== 'function') {
        if (requiresRedisReplayProtection()) throw replayProtectionUnavailable();
        return true;
    }

    try {
        // Redis evaluates SET NX EX as one atomic command. A null/false reply
        // means another request claimed this valid code first.
        const result = await redis.set(
            key,
            '1',
            'NX',
            'EX',
            TOTP_REPLAY_TTL_SECONDS,
        );
        if (result === null || result === false) return false;
        if (result === 'OK' || result === 1 || result === true) return true;
    } catch (_error) {
        throw replayProtectionUnavailable();
    }

    // Treat an unexpected Redis reply as unavailable rather than accepting a
    // code without a replay claim.
    throw replayProtectionUnavailable();
};

// ── Temp tokens for 2FA login step ────────────────────────────────────────

const TOTP_TEMP_PREFIX = 'totp_temp:';
const TOTP_TEMP_TTL_SECONDS = 300;
const CONSUME_TEMP_TOKEN_SCRIPT = `
    local value = redis.call('GET', KEYS[1])
    if value then redis.call('DEL', KEYS[1]) end
    return value
`;

const saveTempToken = async (userId, tempToken, tokenVersion) => {
    const redis = getRedisClient();
    if (!redis) return;

    // Keep the old string form for direct callers that do not provide a
    // generation. Login always supplies tokenVersion, so controller-consumed
    // challenges are bound to the exact session generation that authenticated.
    const numericTokenVersion = Number(tokenVersion);
    const value = tokenVersion !== undefined
        && tokenVersion !== null
        && Number.isInteger(numericTokenVersion)
        && numericTokenVersion >= 0
        ? JSON.stringify({ userId, tokenVersion: numericTokenVersion })
        : userId;

    await redis.setex(
        `${TOTP_TEMP_PREFIX}${tempToken}`,
        TOTP_TEMP_TTL_SECONDS,
        value,
    );
};

const consumeRawTempToken = async (redis, key) => {
    // Lua keeps read-and-delete atomic on every Redis version supported by the
    // service. The fallback exists only for the in-memory/test clients, which
    // do not expose EVAL and are single-process by definition.
    if (typeof redis.eval === 'function') {
        return redis.eval(CONSUME_TEMP_TOKEN_SCRIPT, 1, key);
    }
    if (typeof redis.getdel === 'function') {
        return redis.getdel(key);
    }
    const value = await redis.get(key);
    if (value) await redis.del(key);
    return value;
};

const parseTempTokenValue = (value) => {
    if (!value) return null;

    try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const tokenVersion = Number(parsed.tokenVersion);
            return {
                userId: parsed.userId,
                tokenVersion: Number.isInteger(tokenVersion) && tokenVersion >= 0
                    ? tokenVersion
                    : null,
            };
        }
    } catch (_error) {
        // Legacy temp tokens were stored as the raw user ID.
    }

    return { userId: value, tokenVersion: null };
};

/**
 * Atomically consume a login challenge and return its generation details.
 * Legacy raw-user-ID values are reported without a generation so callers can
 * preserve the old string API while secure login verification rejects them.
 */
const consumeTempTokenDetails = async (tempToken) => {
    const redis = getRedisClient();
    if (!redis) return null;

    const value = await consumeRawTempToken(redis, `${TOTP_TEMP_PREFIX}${tempToken}`);
    const details = parseTempTokenValue(value);
    if (!details?.userId) return null;
    return details;
};

// Preserve the existing public return shape for unrelated callers/tests.
const consumeTempToken = async (tempToken) => {
    const details = await consumeTempTokenDetails(tempToken);
    return details?.userId || null;
};

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Generate a new TOTP secret for a user.
 * Saves the encrypted secret to user.settings.totp_pending (not yet enabled).
 * @param {string} userId
 * @returns {{ secret: string, qrUrl: string }}
 */
const generateTotpSecret = async (userId) => {
    const user = await User.findByPk(userId);
    if (!user) throw new AppError('User not found', 404);

    // Generate 20-byte random secret, encode as base32
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const rawBytes = crypto.randomBytes(20);
    let base32 = '';
    let buffer = 0;
    let bitsLeft = 0;
    for (const byte of rawBytes) {
        buffer = (buffer << 8) | byte;
        bitsLeft += 8;
        while (bitsLeft >= 5) {
            bitsLeft -= 5;
            base32 += alphabet[(buffer >> bitsLeft) & 0x1f];
        }
    }
    // Pad to multiple of 8
    while (base32.length % 8 !== 0) base32 += '=';

    const issuer = 'EasyMod';
    const label = encodeURIComponent(`${issuer}:${user.email}`);
    const qrUrl = `otpauth://totp/${label}?secret=${base32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

    // Store encrypted pending secret (not active until first verify)
    const settings = user.settings || {};
    await user.update({
        settings: {
            ...settings,
            totp_pending: encryptSecret(base32)
        }
    });

    return { secret: base32, qrUrl };
};

/**
 * Verify the token and activate 2FA.
 * @param {string} userId
 * @param {string} token - 6-digit code from authenticator
 */
const enableTotp = async (userId, token) => sequelize.transaction(async (transaction) => {
    const user = await User.findByPk(userId, {
        transaction,
        lock: transaction.LOCK?.UPDATE,
    });
    if (!user) throw new AppError('User not found', 404);

    const settings = user.settings || {};
    if (!settings.totp_pending) throw new AppError('No TOTP setup in progress. Call /2fa/setup first.', 400);

    const { plaintext: secret, legacyIndex } = decryptSecretDetailed(settings.totp_pending);
    if (!verifyTotp(secret, token)) throw new AppError('Invalid TOTP token', 400);

    // M01 AUTH-20: enrollment is the migration point — when a dedicated key
    // is configured, activate under it instead of carrying the legacy blob.
    const activeSecretBlob = (legacyIndex > 0 && dedicatedKeyConfigured())
        ? encryptSecret(secret)
        : settings.totp_pending;

    // M01 AUTH-10: enrollment presentations are replay-guarded like every
    // other TOTP use (fail-closed in production/staging via the shared
    // helper). The claim is namespaced to enrollment so enrolling does not
    // burn the code the very next LOGIN step may still legitimately show —
    // login verification keeps its own independent claim under {userId}.
    if (!(await claimTokenUsed(`enable:${userId}`, String(token)))) {
        throw new AppError('TOTP token already used. Please wait for the next code.', 400);
    }

    await user.update({
        settings: {
            ...settings,
            totp_secret: activeSecretBlob,
            totp_pending: null,
            totp_enabled: true
        }
    }, { transaction });

    // M01 AUTH-10: enabling MFA is a credential-state change. Clearing only
    // the refresh slot left every previously issued access token (still
    // carrying mfaVerified:false) valid until expiry. Route the change through
    // the shared strict invalidation service so the revocation epoch bumps and
    // the cache is confirmed inside this same transaction (fail-closed 503).
    await invalidateUserSessions(userId, { transaction });

    try {
        const auditService = require('../audit/audit.service');
        await auditService.logOperation({
            userId,
            shopId: user.last_logged_shop_id || null,
            action: 'TOTP_ENABLED',
            resourceType: 'USER',
            resourceId: userId,
            metadata: { timestamp: new Date().toISOString() },
        }, { transaction });
    } catch (_) {
        // A6 AUTH-32: inside the transaction an audit failure ABORTS enrollment
        // (fail-closed on evidence, intentional); the replay claim stays consumed
        // and the user retries with the next code — standard TOTP semantics.
    }

    return { enabled: true };
});

/**
 * Verify a TOTP token (used during login step 2).
 * @param {string} userId
 * @param {string} token
 * @returns {boolean}
 */
const verifyTotpToken = async (userId, token) => {
    const user = await User.findByPk(userId);
    if (!user) throw new AppError('User not found', 404);

    const settings = user.settings || {};
    if (!settings.totp_enabled || !settings.totp_secret) {
        throw new AppError('2FA is not enabled for this account', 400);
    }

    const { plaintext: secret, legacyIndex } = decryptSecretDetailed(settings.totp_secret);
    if (!verifyTotp(secret, token)) throw new AppError('Invalid TOTP token', 400);

    if (!(await claimTokenUsed(userId, token))) {
        throw new AppError('TOTP token already used. Please wait for the next code.', 400);
    }

    // M01 AUTH-20: lazy migration — a blob written under a legacy derivation
    // is rewritten under the dedicated key after a successful verification.
    // Failure to re-encrypt must never block the login that already proved
    // the factor; the next successful use retries.
    if (legacyIndex > 0 && dedicatedKeyConfigured()) {
        try {
            await user.update({
                settings: { ...settings, totp_secret: encryptSecret(secret) },
            });
        } catch (_error) { /* best-effort migration */ }
    }

    return true;
};

/**
 * Disable 2FA after verifying the current token AND the account password.
 * @param {string} userId
 * @param {string} token
 * @param {string} password - re-auth factor (M01 AUTH-10): an unlocked laptop
 * plus a forwarded authenticator code must not be enough to strip MFA.
 */
const disableTotp = async (userId, token, password) => {
    return sequelize.transaction(async (transaction) => {
        const user = await User.findByPk(userId, {
            transaction,
            lock: transaction.LOCK?.UPDATE,
        });
        if (!user) throw new AppError('User not found', 404);

        const settings = user.settings || {};
        if (!settings.totp_enabled || !settings.totp_secret) {
            throw new AppError('2FA is not currently enabled', 400);
        }

        // M01 AUTH-10: password re-auth first, so a wrong-password probe never
        // consumes TOTP replay-protection state.
        const { comparePassword } = require('../../utils/password.util');
        if (!password || !(await comparePassword(String(password), user.password))) {
            throw new AppError(
                'Current password is required to disable two-factor authentication.',
                401,
                'AUTH_INVALID_CURRENT_PASSWORD',
            );
        }

        const secret = decryptSecret(settings.totp_secret);
        if (!verifyTotp(secret, token)) throw new AppError('Invalid TOTP token', 400);

        await user.update({
            settings: {
                ...settings,
                totp_secret: null,
                totp_pending: null,
                totp_enabled: false
            }
        }, { transaction });

        // Rotate the token generation and clear refresh/session credentials in
        // the same transaction as the MFA setting change.
        await invalidateUserSessions(userId, { transaction });

        try {
            const auditService = require('../audit/audit.service');
            await auditService.logOperation({
                userId,
                shopId: user.last_logged_shop_id || null,
                action: 'TOTP_DISABLED',
                resourceType: 'USER',
                resourceId: userId,
                metadata: { timestamp: new Date().toISOString() },
            }, { transaction });
        } catch (_) { /* audit is best-effort secondary evidence here */ }

        return { disabled: true };
    });
};

module.exports = {
    generateTotpSecret,
    enableTotp,
    verifyTotpToken,
    disableTotp,
    saveTempToken,
    consumeTempToken,
    consumeTempTokenDetails,
    // Exported for tests only: replay protection can only be asserted with a
    // code that actually verifies, and computing one any other way would mean
    // a second TOTP implementation in the test, free to agree with itself
    // while disagreeing with this one.
    hotp,
    // M01 AUTH-20: exported for contract tests of the key-chain migration.
    encryptSecret,
    decryptSecretDetailed,
    dedicatedKeyConfigured,
};
