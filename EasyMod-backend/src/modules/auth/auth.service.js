const { User, Shop, UserShop, Tenant, PasswordResetToken, Session } = require('../entities');
const { Op } = require('sequelize');
const { hashPassword, comparePassword } = require('../../utils/password.util');
const { generateAccessToken, generateRefreshToken } = require('../../utils/jwt.util');
const { sequelize } = require('../../utils/database/database-setup');
const { AppError } = require('../../utils/AppError');
const { getRedisClient } = require('../../utils/redis-client');
const config = require('../../config/config');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const emailService = require('../../utils/email.service');
const { passwordResetEmail } = require('../../utils/email-templates/password-reset');
const cacheService = require('../../utils/cache.service');
const { getOrigins, joinOrigin } = require('../../config/origins');
const { getTemporaryPasswordState } = require('./temporary-password');
const { invalidateUserSessions } = require('./session-invalidation.service');
const { WEB_SESSIONS_LEGACY_CUTOVER_MS } = require('./auth.constants');
const { findActiveMembership } = require('../../utils/active-membership');

const RESET_TOKEN_EXPIRY_MS = 60 * 60 * 1000; // 1 hour
// A6 AUTH-25: window in which a just-rotated token replaying is treated as
// the benign concurrent-refresh race (409) rather than credential theft.
const REFRESH_REPLAY_GRACE_MS = 5000;

const getTemporaryPasswordAuthData = (user) => {
    const state = getTemporaryPasswordState(user);
    if (state.expired) {
        throw new AppError(
            'Temporary password has expired. Request a new one.',
            401,
            'AUTH_TEMPORARY_PASSWORD_EXPIRED',
        );
    }
    if (!state.required) return null;

    return {
        requiresPasswordChange: true,
        temporaryPasswordExpiresAt: state.expiresAt.toISOString(),
    };
};

// ── Token blacklist (Redis) ────────────────────────────────────────────

const TOKEN_BLACKLIST_PREFIX = 'token_blacklist:';

/**
 * M01 AUTH-14: the blacklist key is a SHA-256 digest of the token, never the
 * raw JWT. Anyone able to read Redis keys (or a log/telemetry leak of keys)
 * must not obtain a still-reusable credential.
 */
const blacklistKeyFor = (token) =>
    `${TOKEN_BLACKLIST_PREFIX}${crypto.createHash('sha256').update(token).digest('hex')}`;

/**
 * Blacklist a JWT so it can no longer be used.
 * TTL is set to the token's remaining lifetime.
 */
const blacklistToken = async (token, decoded) => {
    const redis = getRedisClient();
    if (!redis) return; // graceful no-op if Redis unavailable in dev

    const now = Math.floor(Date.now() / 1000);
    const ttl = decoded.exp ? Math.max(300, decoded.exp - now) : 300;
    await redis.setex(blacklistKeyFor(token), ttl, '1');
};

/**
 * Check whether a token has been blacklisted.
 * Dual-read (M01 transition): digest first; a pre-deploy legacy raw-key
 * entry still revokes until it expires on its own (≤ token lifetime). Keep
 * the legacy read for at least 30 days after deploy — tracked in the M01
 * closure ledger as a follow-up removal item.
 */
const isTokenBlacklisted = async (token) => {
    const redis = getRedisClient();
    if (!redis) return false;

    const digestHit = await redis.get(blacklistKeyFor(token));
    if (digestHit === '1') return true;
    const legacyHit = await redis.get(`${TOKEN_BLACKLIST_PREFIX}${token}`);
    return legacyHit === '1';
};

// ── Account lockout (Redis) ────────────────────────────────────────────

const LOGIN_ATTEMPTS_PREFIX = 'login_attempts:';
const LOGIN_LOCKOUT_PREFIX = 'login_lockout:';

/**
 * Check if an account is currently locked out.
 */
const checkAccountLockout = async (email) => {
    const redis = getRedisClient();
    if (!redis) return; // no lockout enforcement without Redis

    const locked = await redis.get(`${LOGIN_LOCKOUT_PREFIX}${email}`);
    if (locked) {
        const ttl = await redis.ttl(`${LOGIN_LOCKOUT_PREFIX}${email}`);
        throw new AppError(
            `Account temporarily locked due to too many failed login attempts. Try again in ${Math.ceil(ttl / 60)} minute(s).`,
            429
        );
    }
};

const LOGIN_LOCKOUT_COUNT_PREFIX = 'login_lockout_count:';
const MAX_LOCKOUT_MINUTES = 240; // 4-hour ceiling

/**
 * Record a failed login attempt. Locks the account after maxLoginAttempts
 * with exponential backoff: 15m → 30m → 60m → 120m → 240m (cap).
 */
const recordFailedLogin = async (email) => {
    const redis = getRedisClient();
    if (!redis) return;

    const key = `${LOGIN_ATTEMPTS_PREFIX}${email}`;
    const attempts = await redis.incr(key);

    // Set expiry on first attempt
    if (attempts === 1) {
        await redis.expire(key, config.loginLockoutMinutes * 60);
    }

    if (attempts >= config.maxLoginAttempts) {
        // Read how many times this account has been locked before
        const countKey = `${LOGIN_LOCKOUT_COUNT_PREFIX}${email}`;
        const lockCount = parseInt(await redis.get(countKey) || '0', 10);

        // Exponential backoff: base * 2^lockCount, capped at MAX_LOCKOUT_MINUTES
        const lockSeconds = Math.min(
            config.loginLockoutMinutes * Math.pow(2, lockCount),
            MAX_LOCKOUT_MINUTES
        ) * 60;

        await redis.setex(`${LOGIN_LOCKOUT_PREFIX}${email}`, lockSeconds, '1');
        await redis.setex(countKey, lockSeconds * 2, String(lockCount + 1));
        await redis.del(key);

        // M01 AUTH-17: lockouts are operator-visible. The account is named by
        // a SHA-256 fragment only — no email PII enters the audit/log/alert
        // path — and this is deliberately NOT tied to any credential.
        const subjectRef = crypto.createHash('sha256').update(String(email).toLowerCase()).digest('hex').slice(0, 16);
        try {
            const auditService = require('../audit/audit.service');
            await auditService.logOperation({
                userId: null,
                shopId: null,
                action: 'ACCOUNT_LOCKED',
                resourceType: 'LOGIN_SUBJECT',
                resourceId: subjectRef,
                newValues: { lockout_minutes: Math.round(lockSeconds / 60), lock_count: lockCount + 1 },
                metadata: { timestamp: new Date().toISOString() },
            });
            const { opsAlert } = require('../../utils/ops-alert');
            await opsAlert('Account lockout engaged after repeated failed logins', {
                detail: `subject ${subjectRef} locked for ${Math.round(lockSeconds / 60)} min`,
                level: 'warning',
                context: { subjectRef },
            });
        } catch (_) { /* observability must never break the lockout itself */ }
    }
};

/**
 * Clear failed login attempts on successful login.
 */
const clearFailedLogins = async (email) => {
    const redis = getRedisClient();
    if (!redis) return;

    await redis.del(`${LOGIN_ATTEMPTS_PREFIX}${email}`);
    await redis.del(`${LOGIN_LOCKOUT_PREFIX}${email}`);
};

// ── Existing auth logic ────────────────────────────────────────────────

/**
 * Generate unique 5-6 character shop code — P2-10: crypto.randomBytes (not Math.random)
 */
const generateUniqueShopCode = async () => {
    const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

    let code;
    let isUnique = false;

    while (!isUnique) {
        const length = crypto.randomBytes(1)[0] % 2 === 0 ? 5 : 6;
        const bytes = crypto.randomBytes(length);
        code = '';
        for (let i = 0; i < length; i++) {
            code += characters.charAt(bytes[i] % characters.length);
        }

        const existingShop = await Shop.findOne({ where: { unique_code: code } });
        if (!existingShop) {
            isUnique = true;
        }
    }

    return code;
};

/**
 * Create user with first shop
 */
const createUserWithShop = async (userData, req = null) => {
    if (!Object.prototype.hasOwnProperty.call(userData, 'accepted_terms') || userData.accepted_terms !== true) {
        throw new AppError('You must accept the terms and conditions', 400);
    }

    const transaction = await sequelize.transaction();

    try {
        const { email, password, full_name, phone, shop_name, source, offer } = userData;

        // Check if user already exists
        const existingUser = await User.findOne({ where: { email } });
        if (existingUser) {
            throw new AppError('User with this email already exists', 400);
        }

        // Hash password
        const hashedPassword = await hashPassword(password);

        // M01 AUTH-16: consent is EVIDENCE, not just validation. The version,
        // timestamp, and account association are persisted inside the signup
        // transaction (JSONB settings — no schema change), so the record can
        // never disagree with account existence. A TERMS_ACCEPTED audit row
        // (below, after commit) is secondary trail.
        const { TERMS_VERSION } = require('./auth.constants');
        const termsAcceptedAt = new Date().toISOString();

        // Create user
        const user = await User.create({
            email,
            password: hashedPassword,
            full_name,
            phone,
            settings: {
                terms_acceptance: {
                    version: TERMS_VERSION,
                    accepted_at: termsAcceptedAt,
                    source: 'signup_form',
                },
            },
        }, { transaction });

        const tenantName = shop_name || full_name || email.split('@')[0] || 'Default Tenant';

        // Create tenant
        const tenant = await Tenant.create({
            name: tenantName
        }, { transaction });

        // Generate unique shop code
        const shopCode = await generateUniqueShopCode();

        const resolvedShopName = shop_name || full_name || 'My Shop';

        // Create shop
        const shop = await Shop.create({
            unique_code: shopCode,
            tenant_id: tenant.id,
            name: resolvedShopName,
            shop_name: resolvedShopName
        }, { transaction });

        // Create UserShop relationship with owner role
        await UserShop.create({
            user_id: user.id,
            shop_id: shop.id,
            role: 'owner',
            is_active: true
        }, { transaction });

        // Materialize the free entitlement with the account so the first
        // inbound conversation is metered instead of relying on a later lazy
        // read that could race or fail independently of signup.
        const { createDefaultSubscription } = require('../subscription/subscription.service');
        await createDefaultSubscription(shop.id, { transaction, emitEvent: false });

        await transaction.commit();

        // M01 AUTH-05: everything below runs AFTER the account/tenant/shop/
        // membership/subscription are durably committed. These steps are
        // persistence conveniences (last-selected shop, refresh slot) and
        // signing operations; a blip here must never (a) attempt to roll back
        // the committed transaction, nor (b) surface as a 500 for an account
        // that actually exists. Degradations are logged, audited, and alerted;
        // the client gets an honest success it can re-verify with.
        const degraded = [];
        const postCommit = async (label, fn) => {
            try {
                await fn();
                return { failed: false };
            } catch (error) {
                degraded.push(label);
                try {
                    const { createLogger } = require('../../utils/structured-logger');
                    createLogger('auth').error('Signup post-commit degradation', {
                        userId: user.id, step: label, reason: error.message,
                    });
                } catch (_) { /* logging never blocks signup */ }
                return { failed: true };
            }
        };

        // Set the first shop as last logged shop
        await postCommit('last_logged_shop', () => user.update({ last_logged_shop_id: shop.id }));

        // ADR-0016: provision the browser's own session row BEFORE signing,
        // degradable like every other post-commit step (AUTH-05): a row
        // failure yields a legacy-shaped pair, never a failed signup.
        let webSid = null;
        if (config.webSessionsEnabled && req) {
            await postCommit('web_session', async () => {
                const sessionService = require('./session.service');
                const created = await sessionService.createSession(user, shop.id, req, { channel: 'web' });
                webSid = created.sessionId;
            });
        }
        const sessionClaims = webSid ? { sid: webSid, chan: 'web' } : {};

        // Generate tokens with shopId and token_version included
        const accessToken = generateAccessToken({
            userId: user.id,
            email: user.email,
            shopId: shop.id,
            tokenVersion: user.token_version,
            mfaVerified: false,
            ...sessionClaims,
        });
        const refreshToken = generateRefreshToken({
            userId: user.id,
            shopId: shop.id, // M01 AUTH-04: per-cookie shop context
            tokenVersion: user.token_version,
            mfaVerified: false,
            ...(webSid ? { ...sessionClaims, generation: 1 } : {}),
        });

        // Hash and save refresh token using SHA-256 (not bcrypt - too expensive for high-entropy tokens)
        const hashedRefreshToken = crypto.createHash('sha256').update(refreshToken).digest('hex');
        if (webSid) {
            const lineage = await postCommit('session_lineage', () => Session.update(
                { refresh_token_hash: hashedRefreshToken, refresh_token_generation: 1 },
                { where: { id: webSid } },
            ));
            if (lineage && lineage.failed) {
                // A7 WS-07: a row we cannot finish provisioning must not linger
                // claiming a live lineage — deactivate it (the issued sid then
                // fails closed at refresh time, and the login stays honest).
                await Session.update(
                    { is_active: false, metadata: { deactivated_reason: 'lineage_write_failed' } },
                    { where: { id: webSid } },
                ).catch(() => {});
            }
        }
        await postCommit('refresh_slot', () => user.update({ refresh_token: hashedRefreshToken }));

        if (degraded.length) {
            try {
                const auditService = require('../audit/audit.service');
                await auditService.logOperation({
                    userId: user.id,
                    shopId: shop.id,
                    action: 'SIGNUP_POST_COMMIT_DEGRADED',
                    resourceType: 'USER',
                    resourceId: user.id,
                    newValues: { degraded_steps: degraded },
                    metadata: { timestamp: new Date().toISOString() },
                });
                const { opsAlert } = require('../../utils/ops-alert');
                await opsAlert('Signup completed with degraded post-commit state', {
                    detail: `Steps degraded: ${degraded.join(', ')}. Account and shop are committed and usable.`,
                    context: { userId: user.id },
                });
            } catch (_) { /* alert failure never blocks signup */ }
        }

        // Return user data without password
        const userResponse = {
            id: user.id,
            email: user.email,
            full_name: user.full_name,
            phone: user.phone,
            profile_picture: user.profile_picture
        };

        const currentShop = {
            id: shop.id,
            unique_code: shop.unique_code,
            shop_name: shop.shop_name,
            role: 'owner'
        };

        // Acquisition attribution forwarded by the signup form (landing CTA
        // source/offer). Falls back to the historical defaults when absent so
        // existing clients and direct API signups are unchanged.
        const attributionSource = source || 'backend_signup';
        const attributionMetadata = offer ? { source: attributionSource, offer } : { source: attributionSource };

        try {
            require('../analytics/funnel-events.service')
                .recordInternalFunnelEvent({
                    event: 'signup_completed',
                    userId: user.id,
                    shopId: shop.id,
                    onceKey: user.id,
                    metadata: attributionMetadata,
                })
                .catch(() => {});
            require('../analytics/crm-leads.service')
                .recordCrmLead({
                    source: 'signup',
                    userId: user.id,
                    shopId: shop.id,
                    resourceId: user.id,
                    leadSource: source || 'self_signup',
                    status: 'signup_completed',
                    nextAction: 'Day 1/3/7/12 founder activation follow-up sequence',
                    activationStage: 'signup_completed',
                    metadata: offer ? { shop_name: resolvedShopName, offer } : { shop_name: resolvedShopName },
                })
                .catch(() => {});
        } catch (_) { /* lead/funnel logging must never block signup */ }

        try {
            // Secondary consent trail; the durable record is the settings row.
            const auditService = require('../audit/audit.service');
            await auditService.logOperation({
                userId: user.id,
                shopId: shop.id,
                action: 'TERMS_ACCEPTED',
                resourceType: 'USER',
                resourceId: user.id,
                newValues: {
                    terms_version: TERMS_VERSION,
                    accepted_at: termsAcceptedAt,
                    source: attributionSource,
                },
                metadata: { timestamp: termsAcceptedAt },
            });
        } catch (_) { /* audit never blocks signup */ }

        return {
            user: userResponse,
            currentShop,
            allShops: [currentShop],
            accessToken,
            refreshToken
        };
    } catch (error) {
        // M01 AUTH-05: rollback ONLY while the transaction is still open.
        // Rolling back a finished (committed) transaction throws a confusing
        // Sequelize error that masks the real failure — and by then the
        // account/shop are durably committed anyway, so "rollback" would be
        // both impossible and wrong.
        if (!transaction.finished) {
            try {
                await transaction.rollback();
            } catch (rollbackError) {
                // Never replace the original error with a rollback failure.
                try {
                    const { createLogger } = require('../../utils/structured-logger');
                    createLogger('auth').error('Signup rollback failed', {
                        reason: rollbackError.message,
                    });
                } catch (_) { /* keep surfacing the original error */ }
            }
        }
        throw error;
    }
};

/**
 * True when the user currently holds an active Growth OS internal role.
 * Used solely to allow shop-less sign-in/refresh for internal staff accounts.
 * This is NOT an authorization decision: Growth OS API requests are still
 * authorized per-request by the strict Growth OS middleware. Failing any
 * lookup returns an unavailable state and never grants a session.
 */
const getActiveGrowthOsRole = async (userId) => {
    if (!userId) return false;
    try {
        const { GrowthOsUserRole } = require('../entities');
        return await GrowthOsUserRole.findOne({
            attributes: ['id'],
            where: {
                user_id: userId,
                is_active: true,
                revoked_at: { [Op.is]: null },
            },
        });
    } catch (_error) {
        return undefined;
    }
};

// The one-time seed account must be able to complete password rotation and MFA
// enrollment before it receives its first Growth OS role. This marker is set
// only by the protected seed workflow and cleared transactionally by the
// canonical first-role grant. It is not a Growth OS authorization decision.
const isInitialGrowthBootstrapUser = (user) => user?.settings?.internal_growth_bootstrap === true;

const hasActiveGrowthOsRole = async (userId) => Boolean(await getActiveGrowthOsRole(userId));

/**
 * Verify credentials (lockout + password + Growth OS role lookup + temporary
 * password state + TOTP gate) and resolve which shop a successful login lands
 * in. Extracted out of authenticateUser so a second caller (native auth, ADR
 * M-004) reuses the exact same password/lockout/2FA logic without inheriting
 * authenticateUser's token issuance and single web refresh-token slot.
 *
 * authenticateUser below calls it and then does exactly what it always did
 * with the result, so its external behaviour is unchanged.
 *
 * Returns either { requires2fa: true, tempToken, ...temporaryPasswordAuthData }
 * or { user, loggedShopId, isGrowthOsUser, temporaryPasswordAuthData }.
 */
const resolveAuthenticatedUser = async (email, password) => {
    // Check if account is locked
    await checkAccountLockout(email);

    // Find user
    const user = await User.findOne({
        where: { email },
        include: [{
            model: Shop,
            as: 'shops',
            through: {
                attributes: ['role', 'is_active'],
                where: { is_active: true }
            },
            where: { is_active: true },
            required: false,
        }]
    });

    if (!user) {
        await recordFailedLogin(email);
        throw new AppError('Invalid email or password', 401);
    }

    // Compare password
    const isPasswordValid = await comparePassword(password, user.password);
    if (!isPasswordValid) {
        await recordFailedLogin(email);
        throw new AppError('Invalid email or password', 401);
    }

    // Successful login — clear any failed attempt counters
    await clearFailedLogins(email);

    // M01 AUTH-01: an account-level suspension must stop credential issuance
    // before any challenge or session state is created. Checked after the
    // password comparison so the response cannot be used as an existence
    // oracle beyond what a wrong-password attempt already reveals.
    if (user.is_active === false) {
        throw new AppError('This account is suspended. Contact support.', 403, 'ACCOUNT_SUSPENDED');
    }

    const activeGrowthOsRole = await getActiveGrowthOsRole(user.id);
    if (activeGrowthOsRole === undefined) {
        throw new AppError('Unable to verify internal access role. Please retry.', 503, 'AUTH_ROLE_LOOKUP_UNAVAILABLE');
    }
    const isGrowthOsUser = Boolean(activeGrowthOsRole);
    const temporaryPasswordAuthData = getTemporaryPasswordAuthData(user);

    // Determine which shop to log into. Users with no active shop membership
    // may only obtain a session when they hold an active Growth OS internal
    // role; the token then carries a null shopId, which every shop-scoped
    // merchant route rejects on scope. Everyone else keeps the historical
    // 403 behaviour unchanged.
    // This boundary runs BEFORE the 2FA challenge: an account that can never
    // obtain a session (e.g. a suspended operator whose role was revoked)
    // must not receive a fresh temp token merely for knowing the password.
    if (!isGrowthOsUser
        && !isInitialGrowthBootstrapUser(user)
        && (!user.shops || user.shops.length === 0)) {
        const hasMembership = await UserShop.findOne({
            attributes: ['id'],
            where: { user_id: user.id },
        });
        if (hasMembership) {
            await recordFailedLogin(email);
            throw new AppError('Invalid email or password', 401);
        }
    }

    if (!isGrowthOsUser
        && !isInitialGrowthBootstrapUser(user)
        && (!user.shops || user.shops.length === 0)) {
        throw new AppError('User has no associated shops', 403);
    }

    // 2FA check — if enabled, return a short-lived temp token instead of full JWT
    if (user.settings?.totp_enabled) {
        const { saveTempToken } = require('./totp.service');
        const tempToken = crypto.randomBytes(32).toString('hex');
        await saveTempToken(user.id, tempToken, user.token_version);
        return {
            requires2fa: true,
            tempToken,
            ...(temporaryPasswordAuthData || {}),
        };
    }

    // If user has last_logged_shop_id and it's still accessible, use it
    let loggedShopId = null;
    if (!isGrowthOsUser && user.shops && user.shops.length > 0) {
        if (user.last_logged_shop_id) {
            const hasAccessToLastShop = user.shops.some(shop => shop.id === user.last_logged_shop_id);
            if (hasAccessToLastShop) {
                loggedShopId = user.last_logged_shop_id;
            }
        }

        // Otherwise, use the first shop (or first owner shop if available)
        if (!loggedShopId) {
            const ownerShop = user.shops.find(shop => shop.UserShop.role === 'owner');
            loggedShopId = ownerShop ? ownerShop.id : user.shops[0].id;
        }

        // Update last logged shop
        await user.update({ last_logged_shop_id: loggedShopId });
    }

    return { user, loggedShopId, isGrowthOsUser, temporaryPasswordAuthData };
};

/**
 * M01 AUTH-02/AUTH-08 as extended by ADR-0016: the shared web credential
 * issuance path. Creates a channel-web session row (degradable) when
 * WEB_SESSIONS_ENABLED and a request context are present, bakes sid/chan/
 * generation claims, writes the SHA-256 slot (dual-write during the bounded
 * legacy window), clears the legacy rotation marker, and returns the pair so
 * every caller (signin, 2FA verify, revoke-others reissue) produces the same
 * claim shape. Signup keeps its own degradable post-commit block (AUTH-05)
 * with identical claim semantics.
 */
const sessionMetaFor = async (sid) => {
    try {
        const row = await Session.findByPk(sid, { attributes: ['metadata'] });
        return row?.metadata || {};
    } catch (_) { return {}; }
};

const issueWebTokenPair = async (user, shopId, {
    mfaVerified = false,
    bootstrapOperator = false,
    temporaryPasswordAuthData = null,
    req = null,
} = {}) => {
    const temporaryClaims = temporaryPasswordAuthData
        ? {
            passwordChangeRequired: true,
            temporaryPasswordExpiresAt: temporaryPasswordAuthData.temporaryPasswordExpiresAt,
        }
        : {};

    // ADR-0016: create the channel-web session row FIRST so the lineage
    // claims are baked into both tokens. Row creation is degradable: a
    // failure yields a legacy-shaped (sid-less) pair — the login still
    // succeeds, and the next signin can complete the upgrade.
    let sid = null;
    if (config.webSessionsEnabled && req) {
        // BOTH the row creation and its initial lineage-hash write are one
        // guarded step: a partial row (no hash) would make the session's
        // FIRST refresh look like replay, so an incomplete upgrade falls
        // back to a fully legacy pair instead.
        try {
            const sessionService = require('./session.service');
            const created = await sessionService.createSession(user, shopId ?? null, req, { channel: 'web' });
            const probeToken = 'provisional';
            const [updated] = await Session.update(
                { refresh_token_hash: crypto.createHash('sha256').update(probeToken).digest('hex'), refresh_token_generation: 1 },
                { where: { id: created.sessionId } },
            );
            if (updated < 1) throw new Error('session row not updatable');
            sid = created.sessionId;
        } catch (error) {
            sid = null;
            try {
                const { createLogger } = require('../../utils/structured-logger');
                createLogger('auth').error('Web session creation failed; issued legacy pair', {
                    userId: user.id, reason: error.message,
                });
            } catch (_) { /* never block login on logging */ }
        }
    }

    const sessionClaims = sid ? { sid, chan: 'web' } : {};
    const accessToken = generateAccessToken({
        userId: user.id,
        email: user.email,
        shopId: shopId ?? null,
        tokenVersion: user.token_version,
        mfaVerified,
        bootstrapOperator,
        ...sessionClaims,
        ...temporaryClaims,
    });
    const refreshToken = generateRefreshToken({
        userId: user.id,
        // M01 AUTH-04 (Option B/A): the web refresh token carries the
        // browser's own shop context; legacy sid-less cookies fall back to
        // last_logged_shop_id (see validateRefreshToken).
        shopId: shopId ?? null,
        tokenVersion: user.token_version,
        mfaVerified,
        bootstrapOperator,
        ...(sid ? { ...sessionClaims, generation: 1 } : {}),
        ...temporaryClaims,
    });

    const hashedRefreshToken = crypto.createHash('sha256').update(refreshToken).digest('hex');

    if (sid) {
        // A7 WS-06: if the real lineage hash cannot be written the session is
        // unusable — deactivate the row (no orphan counting toward the cap)
        // and fail the login honestly rather than issue a doomed pair.
        let written = 0;
        try {
            [written] = await Session.update(
                { refresh_token_hash: hashedRefreshToken },
                { where: { id: sid, refresh_token_generation: 1 } },
            );
        } catch (_updateError) {
            written = 0;
        }
        if (written < 1) {
            await Session.update(
                { is_active: false, metadata: { ...(sessionMetaFor(sid) || {}), deactivated_reason: 'lineage_write_failed' } },
                { where: { id: sid } },
            ).catch(() => {});
            throw new AppError('Session service is temporarily unavailable. Please retry.', 503, 'AUTH_SESSION_INVALIDATION_UNAVAILABLE');
        }
    }

    // D1 dual-write (ADR-0016): the user-level slot STAYS populated while the
    // bounded legacy window is open — native integration invariant tests and
    // pre-flip browsers depend on it. Vestigial once the fallback is removed.
    await user.update({ refresh_token: hashedRefreshToken });

    // A6 AUTH-26: a fresh login supersedes the rotation lineage; clear the
    // (user-keyed, legacy-path) replay marker so an OLD token presented later
    // is benign supersession, not a false replay revocation.
    try {
        const redis = getRedisClient();
        if (redis) await redis.del(`refresh_prev:${user.id}`);
    } catch (_) { /* marker hygiene best-effort */ }

    return { accessToken, refreshToken, sid };
};

/**
 * Authenticate user (with lockout check)
 */
const authenticateUser = async (email, password, req = null) => {
    const resolved = await resolveAuthenticatedUser(email, password);
    if (resolved.requires2fa) {
        return resolved;
    }
    const { user, loggedShopId, temporaryPasswordAuthData } = resolved;

    const { accessToken, refreshToken } = await issueWebTokenPair(user, loggedShopId, {
        mfaVerified: false,
        bootstrapOperator: isInitialGrowthBootstrapUser(user),
        temporaryPasswordAuthData,
        req,
    });

    // Get the logged shop details
    const loggedShop = loggedShopId
        ? user.shops.find(shop => shop.id === loggedShopId)
        : null;

    // Return user data without password
    const userResponse = {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        phone: user.phone,
        profile_picture: user.profile_picture
    };

    const currentShop = loggedShop
        ? {
            id: loggedShop.id,
            unique_code: loggedShop.unique_code,
            shop_name: loggedShop.shop_name,
            role: loggedShop.UserShop.role
        }
        : null;

    return {
        user: userResponse,
        currentShop,
        allShops: user.shops.map(shop => ({
            id: shop.id,
            unique_code: shop.unique_code,
            shop_name: shop.shop_name,
            role: shop.UserShop.role
        })),
        accessToken,
        refreshToken,
        ...(temporaryPasswordAuthData || {}),
    };
};

/**
 * Complete the forced change for a temporary invite/reset password. The
 * authenticated temporary session is the only caller allowed to reach this
 * route; changing the password also invalidates every existing session.
 */
const changeTemporaryPassword = async (userId, currentPassword, newPassword) => {
    const t = await sequelize.transaction();
    try {
        const user = await User.findByPk(userId, {
            transaction: t,
            lock: t.LOCK?.UPDATE,
        });
        if (!user) {
            throw new AppError('Password change session is no longer valid.', 401, 'AUTH_PASSWORD_CHANGE_SESSION_INVALID');
        }

        const temporaryPasswordAuthData = getTemporaryPasswordAuthData(user);
        if (!temporaryPasswordAuthData) {
            throw new AppError(
                'Password change is not required for this account.',
                400,
                'AUTH_PASSWORD_CHANGE_NOT_REQUIRED',
            );
        }

        if (!(await comparePassword(currentPassword, user.password))) {
            throw new AppError('Current password is incorrect.', 401, 'AUTH_INVALID_CURRENT_PASSWORD');
        }
        if (await comparePassword(newPassword, user.password)) {
            throw new AppError('Choose a password different from the temporary password.', 400, 'AUTH_PASSWORD_MUST_DIFFER');
        }

        await user.update({
            password: await hashPassword(newPassword),
            must_change_password: false,
            temporary_password_expires_at: null,
        }, { transaction: t });

        await invalidateUserSessions(userId, { transaction: t });
        await t.commit();
    } catch (error) {
        await t.rollback();
        throw error;
    }

    return { success: true };
};

/**
 * Request a password reset email.
 * Generates a cryptographically random one-time token, stores its SHA-256 hash
 * in the database, and emails the raw token in a reset link.
 */
const requestPasswordReset = async (email) => {
    const user = await User.findOne({ where: { email } });
    if (!user) {
        // Simulate email-send latency to prevent timing-based email enumeration
        await new Promise(r => setTimeout(r, 200 + Math.random() * 300));
        // userFound lets the controller record PASSWORD_RESET_REQUESTED only
        // for real accounts; the HTTP response is identical either way.
        return { sent: false, userFound: false, userId: null };
    }

    // Invalidate any existing unused tokens for this user
    await PasswordResetToken.destroy({
        where: { user_id: user.id, used_at: null },
    });

    // Generate one-time token
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + RESET_TOKEN_EXPIRY_MS);

    await PasswordResetToken.create({
        user_id: user.id,
        token_hash: tokenHash,
        expires_at: expiresAt,
    });

    const resetUrl = joinOrigin(
        getOrigins().app,
        `/reset-password?token=${encodeURIComponent(rawToken)}`,
    );

    const { subject, html, text } = passwordResetEmail(resetUrl);
    // M01 AUTH-08: delivery failure is an operational event, never a silent
    // success. sendEmail resolves {sent:false,...} instead of throwing, so the
    // result must be checked; the HTTP response stays the generic 200
    // (anti-enumeration), but ops get an audit row + alert they can act on.
    const emailResult = await emailService.sendEmail({ to: user.email, subject, html, text });
    if (!emailResult || emailResult.sent === false) {
        try {
            const { createLogger } = require('../../utils/structured-logger');
            createLogger('auth').error('Password reset email delivery failed', {
                userId: user.id,
                reason: emailResult?.error || 'unknown',
            });
        } catch (_) { /* logging must not mask the signal below */ }
        try {
            const auditService = require('../audit/audit.service');
            await auditService.logOperation({
                userId: user.id,
                shopId: null,
                action: 'PASSWORD_RESET_EMAIL_FAILED',
                resourceType: 'USER',
                resourceId: user.id,
                metadata: { timestamp: new Date().toISOString() },
            });
            const { opsAlert } = require('../../utils/ops-alert');
            await opsAlert('Password reset email delivery failed', {
                detail: 'Reset token was created but the email was not accepted by the provider.',
                context: { userId: user.id },
            });
        } catch (_) { /* alert failure never blocks the flow */ }
        return { sent: false, userFound: true, userId: user.id };
    }

    return { sent: true, userFound: true, userId: user.id };
};

/**
 * Reset password using a one-time token.
 * Looks up by SHA-256 hash, verifies it is unused and not expired,
 * then atomically marks the token used and updates the password.
 */
const resetPassword = async (rawToken, newPassword) => {
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const hashedPassword = await hashPassword(newPassword);

    let resetUserId = null;
    const t = await sequelize.transaction();
    try {
        const record = await PasswordResetToken.findOne({
            where: {
                token_hash: tokenHash,
                used_at: null,
                expires_at: { [Op.gt]: new Date() },
            },
            transaction: t,
        });

        if (!record) {
            throw new AppError('Invalid or expired reset token', 400);
        }
        resetUserId = record.user_id;

        // The conditional UPDATE is the one-time claim. Two concurrent
        // requests may both read the unused row, but only one can change it
        // while used_at is still NULL; the other receives zero affected rows.
        const [claimedCount] = await PasswordResetToken.update(
            { used_at: new Date() },
            {
                where: {
                    id: record.id,
                    token_hash: tokenHash,
                    used_at: null,
                    expires_at: { [Op.gt]: new Date() },
                },
                transaction: t,
            },
        );
        if (claimedCount !== 1) {
            throw new AppError('Invalid or expired reset token', 400);
        }

        const user = await User.findByPk(record.user_id, { transaction: t });
        if (!user) {
            throw new AppError('Invalid or expired reset token', 400);
        }

        // Update the password in the same transaction as the one-time claim.
        // M01 AUTH-08: credential invalidation now runs through the shared
        // invalidateUserSessions service (row lock, token_version bump, slot
        // clear, STRICT Redis write + read-back confirmation) instead of a
        // literal bump plus a fire-and-forget cache delete. If the revocation
        // cache cannot be confirmed, the whole transaction fails closed with
        // 503: the token stays unconsumed and the password unchanged — no
        // ≤60 s window where old access tokens still pass on a stale cache.
        await user.update({
            password: hashedPassword,
            must_change_password: false,
            temporary_password_expires_at: null,
        }, { transaction: t });
        await invalidateUserSessions(record.user_id, { transaction: t });
        await t.commit();
    } catch (err) {
        await t.rollback();
        throw err;
    }

    return { success: true, userId: resetUserId };
};

/**
 * ADR-0016: per-session web refresh. Mirrors the proven native lineage model
 * (row-stored SHA-256 hash + generation, compare-and-swap rotation) with the
 * web-specific race accommodations: a per-session grace marker
 * (refresh_prev:{sid}) keeps the documented same-browser stale-jar retry a
 * benign 409 instead of a revocation, while an out-of-grace replay of a
 * rotated token revokes ONLY that session lineage. Epoch (account-wide)
 * invalidation remains owned by invalidateUserSessions callers.
 */
const validateWebSessionRefresh = async (refreshToken, decoded) => {
    const { verifyRefreshToken: _verify } = require('../../utils/jwt.util');
    void _verify;

    if (decoded.chan !== 'web') {
        // A native sid token presented to the web endpoint (or a forged-shape
        // web token): the web path refuses it; native refresh is unaffected.
        throw new AppError('Invalid or expired refresh token', 401);
    }

    const session = await Session.findByPk(decoded.sid);
    if (!session || session.channel !== 'web' || session.user_id !== decoded.userId) {
        throw new AppError('Session has been revoked. Please login again.', 401);
    }
    if (!session.is_active || new Date(session.expires_at).getTime() <= Date.now()) {
        throw new AppError('Session has been revoked. Please login again.', 401);
    }

    const user = await User.findByPk(decoded.userId);
    if (!user) {
        throw new AppError('Invalid refresh token', 401);
    }
    if (user.is_active === false) {
        throw new AppError('This account is suspended. Contact support.', 401, 'ACCOUNT_SUSPENDED');
    }
    if (decoded.tokenVersion !== user.token_version) {
        throw new AppError('Invalid refresh token', 401);
    }
    if (getTemporaryPasswordState(user).required) {
        throw new AppError('Invalid refresh token', 401);
    }

    const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const generation = Number(decoded.generation) || 0;
    const isCurrent = tokenHash === session.refresh_token_hash && generation === session.refresh_token_generation;

    if (!isCurrent) {
        // Signed + current-epoch but not this row's current token: either the
        // benign stale-jar retry of the just-rotated token (within grace) or
        // a replay outside the grace window (revokes THIS session only).
        let entry = null;
        try {
            const redis = getRedisClient();
            if (redis) entry = await redis.get(`refresh_prev:${session.id}`);
        } catch (_redisError) { /* detection best-effort */ }
        const [prevHash, prevIssuedAt] = String(entry || '').split('|');
        if (prevHash === tokenHash && Date.now() - Number(prevIssuedAt || 0) <= REFRESH_REPLAY_GRACE_MS) {
            throw new AppError('Refresh already in progress. Please retry.', 409, 'AUTH_REFRESH_CONFLICT');
        }
        if (prevHash === tokenHash) {
            try {
                await session.update({
                    is_active: false,
                    metadata: {
                        ...(session.metadata || {}),
                        deactivated_reason: 'refresh_token_reuse_detected',
                        deactivated_at: new Date().toISOString(),
                    },
                });
            } catch (_updateError) { /* stale token is refused regardless */ }
            const replayError = new AppError(
                'Refresh token reuse detected. This session has been revoked.',
                401,
                'AUTH_REFRESH_REPLAY_DETECTED',
            );
            replayError.userId = user.id;
            replayError.sid = session.id;
            replayError.sessionScoped = true;
            throw replayError;
        }
        throw new AppError('Invalid or expired refresh token', 401);
    }

    // Shop context is the ROW's — independent per browser session.
    const selectedShopId = session.shop_id || null;
    if (selectedShopId) {
        const activeMembership = await findActiveMembership(user.id, selectedShopId);
        if (!activeMembership) {
            // Session-scoped: membership for THIS shop is gone. Deactivate the
            // row; other sessions and the account epoch are untouched here —
            // account-wide removal already routes through invalidateUserSessions.
            try {
                await session.update({
                    is_active: false,
                    metadata: {
                        ...(session.metadata || {}),
                        deactivated_reason: 'stale_shop_session',
                        deactivated_at: new Date().toISOString(),
                    },
                });
            } catch (_updateError) { /* refusal stands */ }
            throw new AppError('Invalid or expired refresh token', 401);
        }
    } else {
        const activeGrowthOsRole = await getActiveGrowthOsRole(user.id);
        if (activeGrowthOsRole === undefined) {
            throw new AppError('Unable to verify internal access role. Please retry.', 503, 'AUTH_ROLE_LOOKUP_UNAVAILABLE');
        }
        if (!activeGrowthOsRole && !isInitialGrowthBootstrapUser(user)) {
            throw new AppError('No active shop session found. Please login again.', 401);
        }
    }

    const nextGeneration = generation + 1;
    const nextRefreshToken = generateRefreshToken({
        userId: user.id,
        shopId: selectedShopId,
        tokenVersion: user.token_version,
        mfaVerified: decoded.mfaVerified === true,
        sid: session.id,
        chan: 'web',
        generation: nextGeneration,
    });
    const nextRefreshTokenHash = crypto.createHash('sha256').update(nextRefreshToken).digest('hex');
    const [affected] = await Session.update(
        { refresh_token_hash: nextRefreshTokenHash, refresh_token_generation: nextGeneration, last_activity_at: new Date() },
        { where: { id: session.id, refresh_token_hash: tokenHash, refresh_token_generation: generation } },
    );
    if (affected === 0) {
        throw new AppError('Refresh already in progress. Please retry.', 409, 'AUTH_REFRESH_CONFLICT');
    }
    try {
        const redis = getRedisClient();
        if (redis) await redis.setex(`refresh_prev:${session.id}`, 900, `${tokenHash}|${Date.now()}`);
    } catch (_redisError) { /* marker best-effort */ }

    const accessToken = generateAccessToken({
        userId: user.id,
        email: user.email,
        shopId: selectedShopId,
        tokenVersion: user.token_version,
        mfaVerified: decoded.mfaVerified === true,
        bootstrapOperator: isInitialGrowthBootstrapUser(user),
        sid: session.id,
        chan: 'web',
    });

    return {
        accessToken,
        refreshToken: nextRefreshToken,
        userId: user.id,
        shopId: selectedShopId,
    };
};

/**
 * Validate refresh token and generate new access token
 */
const clearStaleShopSession = async (user) => {
    await sequelize.transaction(async (transaction) => {
        await invalidateUserSessions(user.id, { transaction });
        await user.update({ last_logged_shop_id: null }, { transaction });
    });
};

const validateRefreshToken = async (refreshToken) => {
    const { verifyRefreshToken } = require('../../utils/jwt.util');

    try {
        // Verify refresh token
        const decoded = verifyRefreshToken(refreshToken);

        // ADR-0016: web session tokens rotate through their OWN row lineage;
        // they never consult the user-level slot (which pre-M01 could not be
        // shared across browsers). Acceptance is flag-independent.
        if (decoded.sid) return await validateWebSessionRefresh(refreshToken, decoded);

        // Find user
        const user = await User.findByPk(decoded.userId);
        // ADR-0016 bounded migration: once web sessions are being issued, the
        // sid-less slot path only serves cookies minted before the cutover.
        if (config.webSessionsEnabled
            && (!Number.isFinite(Number(decoded.iat)) || Number(decoded.iat) * 1000 >= WEB_SESSIONS_LEGACY_CUTOVER_MS)) {
            throw new AppError('Invalid refresh token', 401);
        }
        if (!user || !user.refresh_token) {
            throw new AppError('Invalid refresh token', 401);
        }
        // M01 AUTH-01: a suspended account may not extend its credentials.
        if (user.is_active === false) {
            throw new AppError('This account is suspended. Contact support.', 401, 'ACCOUNT_SUSPENDED');
        }

        // Reject if token was issued before a password reset (tokenVersion mismatch)
        if (decoded.tokenVersion !== user.token_version) {
            throw new AppError('Invalid refresh token', 401);
        }

        // A temporary session may only be used to complete the forced change;
        // it must never be extended through the refresh-token path.
        if (getTemporaryPasswordState(user).required) {
            throw new AppError('Invalid refresh token', 401);
        }

        // Compare refresh token with stored hash using SHA-256 (not bcrypt - too expensive)
        const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
        if (tokenHash !== user.refresh_token) {
            // M01 AUTH-03 replay detection, conservative by construction.
            // A signed, current-version token whose hash is neither the slot
            // value NOR the marker written by the last successful rotation is
            // the ordinary case: a fresh login from another browser replaced
            // the slot. Revoking there would let one legit sign-out evict the
            // new session — false-positive blast radius. A marker match means
            // the ALREADY-ROTATED token came back: that is replay of a
            // just-issued credential, so every credential for the user is
            // revoked and the controller audits + alerts it. Redis absence
            // degrades detection (plain 401), never availability.
            let previousEntry = null;
            try {
                const redis = getRedisClient();
                if (redis) previousEntry = await redis.get(`refresh_prev:${user.id}`);
            } catch (_redisError) { /* detection best-effort */ }
            // A6 AUTH-25: the loser of a concurrent refresh retries with its
            // stale cookie BEFORE the browser jar applied the winner's
            // Set-Cookie. Within a short grace window that is the documented
            // benign race — answer 409 again (the client stops after one
            // retry; no credential leaks) instead of revoking every device on
            // a false theft signal. A marker match OUTSIDE the grace window is
            // a genuine replay of a rotated credential and still revokes.
            const [previousHash, previousIssuedAt] = String(previousEntry || '').split('|');
            if (previousHash === tokenHash
                && Date.now() - Number(previousIssuedAt || 0) <= REFRESH_REPLAY_GRACE_MS) {
                throw new AppError(
                    'Refresh already in progress. Please retry.',
                    409,
                    'AUTH_REFRESH_CONFLICT',
                );
            }
            if (previousHash === tokenHash) {
                try {
                    await invalidateUserSessions(user.id);
                } catch (_invalidateError) {
                    // Revocation store unavailable: the presented token is
                    // stale regardless, so deny; the alert below surfaces the
                    // undelittable revoke attempt.
                }
                const replayError = new AppError(
                    'Refresh token reuse detected. This session has been revoked.',
                    401,
                    'AUTH_REFRESH_REPLAY_DETECTED',
                );
                // Carry the identity for the controller's audit row; the raw
                // token never leaves this scope.
                replayError.userId = user.id;
                throw replayError;
            }
            throw new AppError('Invalid refresh token', 401);
        }

        // M01 AUTH-04 (Option B): prefer the shop context this very cookie was
        // issued for; legacy refresh tokens (no claim) keep using the
        // user-level last-selected shop. Either way the live membership check
        // below remains the authority.
        const selectedShopId = decoded.shopId ?? user.last_logged_shop_id ?? null;

        // Refresh tokens can outlive a UserShop deactivation. Merchant data
        // requires an active membership; an internal Growth OS role is not a
        // substitute for merchant scope. Clean stale context and credentials
        // atomically before rejecting the refresh.
        if (selectedShopId) {
            const activeMembership = await findActiveMembership(user.id, selectedShopId);

            if (!activeMembership) {
                await clearStaleShopSession(user);
                throw new AppError('Invalid refresh token', 401);
            }
        } else {
            const activeGrowthOsRole = await getActiveGrowthOsRole(user.id);
            if (activeGrowthOsRole === undefined) {
                throw new AppError('Unable to verify internal access role. Please retry.', 503, 'AUTH_ROLE_LOOKUP_UNAVAILABLE');
            }
            if (!activeGrowthOsRole && !isInitialGrowthBootstrapUser(user)) {
                throw new AppError('No active shop session found. Please login again.', 401);
            }
        }

        // Rotate the refresh token so a stolen token cannot be replayed after
        // a successful refresh.
        const nextRefreshToken = generateRefreshToken({
            userId: user.id,
            shopId: selectedShopId, // M01 AUTH-04: carry the browser's context through rotation
            tokenVersion: user.token_version,
            mfaVerified: decoded.mfaVerified === true,
        });
        const nextRefreshTokenHash = crypto
            .createHash('sha256')
            .update(nextRefreshToken)
            .digest('hex');
        // M01 AUTH-03: atomic compare-and-swap rotation — the same primitive
        // the native lineage (native-auth.service.js) and the reset-token
        // claim already use. Concurrent refreshes presenting the identical
        // cookie: exactly one UPDATE changes the row; the loser gets a 409
        // with no mutation, no audit-revocation, and the client's retry reads
        // the winner's cookie from the shared browser jar. Last-writer-wins
        // (silent dead token for the loser) is no longer possible.
        const [affected] = await User.update(
            { refresh_token: nextRefreshTokenHash },
            {
                where: {
                    id: user.id,
                    refresh_token: tokenHash,
                    token_version: user.token_version,
                },
            },
        );
        if (affected === 0) {
            throw new AppError(
                'Refresh already in progress. Please retry.',
                409,
                'AUTH_REFRESH_CONFLICT',
            );
        }
        // Replay-detection marker: this exact hash is now "one rotation old".
        // Best-effort — a Redis miss only narrows the detection window.
        try {
            const redis = getRedisClient();
            if (redis) await redis.setex(`refresh_prev:${user.id}`, 900, `${tokenHash}|${Date.now()}`);
        } catch (_redisError) { /* marker best-effort */ }

        // Generate new access token with shopId and token_version
        const accessToken = generateAccessToken({
            userId: user.id,
            email: user.email,
            shopId: selectedShopId,
            tokenVersion: user.token_version,
            mfaVerified: decoded.mfaVerified === true,
            bootstrapOperator: isInitialGrowthBootstrapUser(user),
        });

        return {
            accessToken,
            refreshToken: nextRefreshToken,
            userId: user.id,
            shopId: selectedShopId,
        };
    } catch (error) {
        // Revocation-state errors must surface with their own code so clients
        // (and the audit trail) can tell suspension/conflict from a plain bad
        // token. Everything else keeps the single generic 401.
        if (error?.code === 'AUTH_ROLE_LOOKUP_UNAVAILABLE'
            || error?.code === 'ACCOUNT_SUSPENDED'
            || error?.code === 'AUTH_REFRESH_CONFLICT'
            || error?.code === 'AUTH_REFRESH_REPLAY_DETECTED') {
            throw error;
        }
        throw new AppError('Invalid or expired refresh token', 401);
    }
};

/**
 * Get auth context for current user
 */
const getAuthContext = async (userId, shopIdFromToken) => {
    const user = await User.findOne({
        where: { id: userId },
        include: [{
            model: Shop,
            as: 'shops',
            through: {
                attributes: ['role', 'is_active'],
                where: { is_active: true }
            },
            where: { is_active: true },
            required: false,
        }]
    });

    if (!user) throw new AppError('User has no associated shops', 403);

    const userResponse = {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        phone: user.phone,
        profile_picture: user.profile_picture,
        // EasyModerator operator role (null for normal merchants). Read by the
        // frontend PlatformAdminRoute guard to gate the /admin section.
        platform_role: user.platform_role || null
    };

    // Internal Growth users intentionally have no merchant shop membership.
    // Preserve the legacy auth shape while returning a null shop context.
    const activeGrowthOsRole = await getActiveGrowthOsRole(user.id);
    if (activeGrowthOsRole === undefined) {
        throw new AppError('Unable to verify internal access role. Please retry.', 503, 'AUTH_ROLE_LOOKUP_UNAVAILABLE');
    }
    if (activeGrowthOsRole) {
        return { user: userResponse, currentShop: null, allShops: [] };
    }
    if (!user.shops || user.shops.length === 0) {
        if (isInitialGrowthBootstrapUser(user)) {
            return { user: userResponse, currentShop: null, allShops: [] };
        }
        throw new AppError('User has no associated shops', 403);
    }

    let resolvedShopId = shopIdFromToken || user.last_logged_shop_id;
    if (resolvedShopId && !user.shops.some(shop => shop.id === resolvedShopId)) {
        resolvedShopId = null;
    }

    if (!resolvedShopId) {
        const ownerShop = user.shops.find(shop => shop.UserShop.role === 'owner');
        resolvedShopId = ownerShop ? ownerShop.id : user.shops[0].id;
    }

    const currentShop = user.shops.find(shop => shop.id === resolvedShopId) || user.shops[0];

    return {
        user: userResponse,
        currentShop: {
            id: currentShop.id,
            unique_code: currentShop.unique_code,
            shop_name: currentShop.shop_name,
            role: currentShop.UserShop.role
        },
        allShops: user.shops.map(shop => ({
            id: shop.id,
            unique_code: shop.unique_code,
            shop_name: shop.shop_name,
            role: shop.UserShop.role
        }))
    };
};

/**
 * Logout — blacklist the access token and clear the stored refresh token
 */
const logoutUser = async (accessToken, decoded) => {
    // Blacklist the access token so it cannot be reused (digest key — AUTH-14)
    await blacklistToken(accessToken, decoded);

    // ADR-0016: a web SESSION token logs out exactly its own lineage — the
    // channel-web row is deactivated and the shared legacy slot is left for
    // the browser sessions still living in it. Sid-less (legacy/pre-cutover)
    // logins keep the historical slot-null semantics, whose user-level blast
    // radius stays documented until the fallback's ledgered removal.
    // Account-wide kill remains invalidateUserSessions (revoke-all / reset /
    // suspension).
    if (decoded.sid) {
        try {
            const sessionService = require('./session.service');
            await sessionService.revokeSession(decoded.userId, decoded.sid);
        } catch (error) {
            // Row revocation failing must not leave a half-logged-out session
            // looking successful: fail closed.
            throw new AppError(
                'Logout could not be completed. Please retry.',
                503,
                'AUTH_SESSION_INVALIDATION_UNAVAILABLE',
            );
        }
    } else {
        const user = await User.findByPk(decoded.userId);
        if (user) {
            await user.update({ refresh_token: null });
        }
    }

    try {
        const auditService = require('../audit/audit.service');
        await auditService.logOperation({
            userId: decoded.userId,
            shopId: decoded.shopId ?? null,
            action: 'USER_LOGOUT',
            resourceType: 'USER',
            resourceId: decoded.userId,
            metadata: {
                timestamp: new Date().toISOString(),
                session_scoped: Boolean(decoded.sid),
            },
        });
    } catch (_) { /* audit never blocks logout */ }
};

module.exports = {
    createUserWithShop,
    authenticateUser,
    changeTemporaryPassword,
    getTemporaryPasswordAuthData,
    requestPasswordReset,
    resetPassword,
    validateRefreshToken,
    getAuthContext,
    logoutUser,
    isTokenBlacklisted,
    generateUniqueShopCode,
    hasActiveGrowthOsRole,
    getActiveGrowthOsRole,
    isInitialGrowthBootstrapUser,
    invalidateUserSessions,
    // ADR M-004: reused (not duplicated) by the native auth module.
    resolveAuthenticatedUser,
    blacklistToken,
    // M01 AUTH-02: shared web issuance (2FA verify + revoke-others reissue).
    issueWebTokenPair,
};
