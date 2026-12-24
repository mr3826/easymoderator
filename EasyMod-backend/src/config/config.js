// Do NOT use override:true — if NODE_ENV (or other vars) are already set in the
// process environment (e.g. by test runners or CI), they should take precedence
// over the .env file.
require('dotenv').config();

const { normalizeRenderedEnvironment } = require('./rendered-env');
const { isRuntimeFlagEnabled } = require('./ai-runtime-flags');

// Docker's --env-file parser can preserve the literal JSON quote delimiters
// emitted by older production renderers. Decode that legacy representation
// before validation and before any module reads process.env. Malformed values
// remain unchanged so the production validator still fails closed.
Object.assign(process.env, normalizeRenderedEnvironment(process.env));

const env = process.env.NODE_ENV || 'development';
const { assertProductionConfig } = require('./production-config.validator');
const { getOrigins } = require('./origins');

assertProductionConfig(process.env);

module.exports = {
    port: process.env.PORT || 3000,
    env,
    databaseUrl: process.env.DATABASE_URL,
    redisUrl: process.env.REDIS_URL,
    redisPassword: process.env.REDIS_PASSWORD || '',
    redisHost: process.env.REDIS_HOST || 'localhost',
    redisPort: process.env.REDIS_PORT || 6379,
    redisSessionDb: process.env.REDIS_SESSION_DB || '0',
    redisCacheDb: process.env.REDIS_CACHE_DB || '1',
    redisRateLimitDb: process.env.REDIS_RATELIMIT_DB || '2',
    // Previously hardcoded to 0 / 3 in config/redis.js. Reading them here keeps
    // the existing defaults byte-identical while making isolated environments
    // able to separate legacy state and SSE pub/sub from the queue DB.
    redisLegacyDb: process.env.REDIS_LEGACY_DB || '0',
    redisSseDb: process.env.REDIS_SSE_DB || '3',
    bodySizeLimit: process.env.BODY_SIZE_LIMIT || '35mb',
    allowSelfSignedTls: process.env.ALLOW_SELF_SIGNED_TLS === 'true',
    growthOsEnabled: process.env.GROWTH_OS_ENABLED === 'true',
    domainAgentRuntimeEnabled: isRuntimeFlagEnabled('DOMAIN_AGENT_RUNTIME_ENABLED'),
    aiOrderMutationsEnabled: isRuntimeFlagEnabled('AI_ORDER_MUTATIONS_ENABLED'),
    aiCourierBookingEnabled: isRuntimeFlagEnabled('AI_COURIER_BOOKING_ENABLED'),
    // ADR M-010: five independent mobile-program flags, same pattern as
    // growthOsEnabled above — boolean, read once at config load, default
    // false when the env var is absent or anything other than the literal
    // string 'true'. Only mobileApiEnabled is consumed in Phase 1; the other
    // four are defined now so later phases don't need another config.js edit.
    mobileApiEnabled: process.env.MOBILE_API_ENABLED === 'true',
    mobilePushEnabled: process.env.MOBILE_PUSH_ENABLED === 'true',
    mobileOrderMutationsEnabled: process.env.MOBILE_ORDER_MUTATIONS_ENABLED === 'true' || process.env.NODE_ENV === 'test',
    mobileCourierActionsEnabled: process.env.MOBILE_COURIER_ACTIONS_ENABLED === 'true' || process.env.NODE_ENV === 'test',
    mobileAiDraftsEnabled: process.env.MOBILE_AI_DRAFTS_ENABLED === 'true',
    mobileInboxWritesEnabled: process.env.MOBILE_INBOX_WRITES_ENABLED === 'true' || process.env.NODE_ENV === 'test',
    mobileProductMutationsEnabled: process.env.MOBILE_PRODUCT_MUTATIONS_ENABLED === 'true' || process.env.NODE_ENV === 'test',
    // M01 D-AUTH-04 / ADR-0016: gates ISSUANCE of channel-aware web sessions
    // ONLY. Acceptance of web-sid tokens is unconditional in
    // auth.middleware.js so rollback to this image with the flag off still
    // honors already-issued browser sessions (no forced re-login).
    webSessionsEnabled: process.env.WEB_SESSIONS_ENABLED === 'true' || process.env.NODE_ENV === 'test',
    corsOrigins: process.env.CORS_ORIGINS
        ? process.env.CORS_ORIGINS.split(',').map(origin => origin.trim()).filter(Boolean)
        : [],
    jwtAccessSecret: process.env.JWT_ACCESS_SECRET,
    jwtRefreshSecret: process.env.JWT_REFRESH_SECRET,
    jwtResetSecret: process.env.JWT_RESET_SECRET || process.env.JWT_ACCESS_SECRET,
    jwtAccessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN || '1d',
    jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d',
    sessionSecret: process.env.SESSION_SECRET,
    csrfSecret: process.env.CSRF_SECRET || process.env.SESSION_SECRET,
    // Meta signs webhook POST bodies and signed_request payloads with the app secret.
    // Keep this alias for older call sites/tests, but do not require a second secret.
    metaWebhookAppSecret: process.env.META_APP_SECRET,
    // Global verify token used by Meta App Dashboard when configuring the webhook
    // subscription (the single GET /webhooks/meta?hub.challenge handshake at
    // dashboard-config time). Per-channel webhook_verify_token rows in
    // meta_channels are unrelated — they were a Phase-1 artefact and don't match
    // what the App Dashboard sends. Without this fallback, App Review fails the
    // webhook setup step.
    metaWebhookVerifyToken: process.env.META_WEBHOOK_VERIFY_TOKEN,
    metaAppId: process.env.META_APP_ID,
    metaAppSecret: process.env.META_APP_SECRET,
    // Meta Login Configuration ID for Facebook Login for Business. The dashboard
    // configuration — not the runtime `scope` parameter — owns which Page
    // permissions the login dialog requests, and `config_id` is what selects it.
    // Not a secret (it travels in the authorization URL), but environment-
    // specific: production must not inherit a developer's configuration.
    // Production boot refuses to start without it, so it is never defaulted here.
    metaLoginConfigId: process.env.META_LOGIN_CONFIG_ID,
    // M02 (design docs/meta-portfolio-onboarding-20261221/01-design.md §4): the
    // only two new switches. Both default OFF — a missing env exposes no new
    // control or data (fail-closed). Pattern A reads, same as the mobile flags.
    metaPortfolioDiscoveryEnabled: String(process.env.META_PORTFOLIO_DISCOVERY_ENABLED ?? 'false') === 'true',
    metaHistoryPreviewEnabled: String(process.env.META_HISTORY_PREVIEW_ENABLED ?? 'false') === 'true',
    // Read-only Page post reference (pages_read_engagement). Default OFF: with
    // the gate off the endpoint returns 409 FEATURE_DISABLED, the capabilities
    // endpoint reports false and the Inbox panel renders nothing. No writes,
    // no catalog mutation and no post storage exist behind this gate.
    metaPagePostReferenceEnabled: String(process.env.META_PAGE_POST_REFERENCE_ENABLED ?? 'false') === 'true',
    // Distinct, allowlisted Facebook Login for Business configuration used ONLY
    // for portfolio-path Page discovery. Not a secret (it travels in the
    // authorization URL) and deliberately NOT required on the production
    // baseline (mission §9.2): gate ON + missing/invalid/identical config must
    // resolve to unavailable through isPortfolioDiscoveryAvailable(), never boot.
    metaLoginConfigIdPortfolio: process.env.META_LOGIN_CONFIG_ID_PORTFOLIO || null,
    metaOAuthRedirectUri: process.env.META_OAUTH_REDIRECT_URI
        || (process.env.FRONTEND_URL && `${process.env.FRONTEND_URL}/channels/oauth-callback`),
    origins: getOrigins(process.env),
    // Cookie config for httpOnly token storage
    cookieDomain: process.env.COOKIE_DOMAIN || undefined,
    legacyCookieDomain: process.env.LEGACY_COOKIE_DOMAIN || undefined,
    // Account lockout
    maxLoginAttempts: parseInt(process.env.MAX_LOGIN_ATTEMPTS, 10) || 5,
    loginLockoutMinutes: parseInt(process.env.LOGIN_LOCKOUT_MINUTES, 10) || 15,
    // Payment callback security (P0-4)
    paymentGatewayIpAllowlist: process.env.PAYMENT_GATEWAY_IP_ALLOWLIST
        ? process.env.PAYMENT_GATEWAY_IP_ALLOWLIST.split(',').map(ip => ip.trim()).filter(Boolean)
        : [],
    paymentCallbackHmacSecret: process.env.PAYMENT_CALLBACK_HMAC_SECRET || '',
    channelEncryptionKey: process.env.CHANNEL_ENCRYPTION_KEY,

};
