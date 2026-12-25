'use strict';

/**
 * meta-oauth.service.js
 *
 * Phase 5: replaces the deleted channel/channel.oauth.service.js.
 *
 * Implements the Meta OAuth lifecycle using the provider registry:
 *   - initiateOAuth()   — builds the OAuth redirect URL + CSRF state token
 *   - handleCallback()  — exchanges code → long-lived user token + lists pages
 *   - connectPage()     — connects the chosen page/IG account to the shop
 *
 * All channel writes go to meta_channels only (legacy dual-write removed).
 */

const crypto = require('crypto');
const metaChannelService = require('./meta-channel.service');
const MetaUserIdentity = require('./meta-user-identity.entity');
const { sequelize } = require('../../utils/database/database-setup');
const { getProvider } = require('./provider.registry');
const { createLogger } = require('../../utils/structured-logger');
const { serializeChannel } = require('./meta-channel.serializer');
const stateStore = require('./oauth-state.store');
const config = require('../../config/config');
const { AppError } = require('../../utils/AppError');
const {
    META_PAGE_TASKS_REQUIRED,
    evaluatePageEligibility,
} = require('./meta-page-eligibility');
const {
    createCanaryAttempt,
    resumeCanaryAttempt,
    createDiagnostics,
    snapshotDiagnostics,
    safeRequestId,
} = require('./meta-discovery-canary');
const {
    isPortfolioDiscoveryAvailable,
    isHistoryImportAvailable,
    discoverPortfolioPages,
    hydratePortfolioOwnedPages,
    PORTFOLIO_DISCOVERY_STATUS,
    PORTFOLIO_DISCOVERY_REASON,
    PORTFOLIO_DISCOVERY_STATUS_REASONS,
    PORTFOLIO_ELAPSED_BUDGET_MS,
} = require('./meta-portfolio-discovery.service');

const logger = createLogger('MetaOAuthService');

function callbackKey(shopId, platform, token) {
    return `callback:${shopId}:${platform}:${token}`;
}

function findAuthorizedPage(pages, assetId) {
    return (Array.isArray(pages) ? pages : [])
        .find((page) => String(page.id) === String(assetId));
}

const DISCOVERY_REASON_PATTERN = /^[A-Z][A-Z0-9_]{3,63}$/;

/**
 * Contract-safe discovery reason: the provider enum names are stable and
 * non-secret; anything unexpected (or absent, e.g. an older provider mock)
 * collapses to AUTHORIZATION_INCONCLUSIVE so the frontend can never receive a
 * raw Graph string.
 */
function sanitizeDiscoveryReason(discoveryMeta) {
    const reason = typeof discoveryMeta?.failureReason === 'string'
        ? discoveryMeta.failureReason
        : null;
    return reason && DISCOVERY_REASON_PATTERN.test(reason)
        ? reason
        : 'AUTHORIZATION_INCONCLUSIVE';
}

function findAuthorizedPageCredential(pageCredentials, assetId) {
    const pageId = String(assetId);
    const credential = pageCredentials && typeof pageCredentials === 'object'
        ? pageCredentials[pageId]
        : null;

    if (String(credential?.pageId || '') !== pageId) return null;
    if (typeof credential.token !== 'string' || credential.token.trim() === '') return null;
    return credential;
}

function sanitizeManagedAssets(pages) {
    return (Array.isArray(pages) ? pages : [])
        .filter((page) => page && page.id !== null && page.id !== undefined)
        .map((page) => {
            const sanitized = {
                id: String(page.id),
                name: typeof page.name === 'string' ? page.name : '',
                category: typeof page.category === 'string' ? page.category : null,
                pictureUrl: typeof page.pictureUrl === 'string' ? page.pictureUrl : null,
                tasks: Array.isArray(page.tasks) ? page.tasks.filter((task) => typeof task === 'string') : [],
                connectable: page.connectable === true,
                reason: typeof page.reason === 'string' ? page.reason : null,
            };
            // This is provenance, not authorization input from the browser:
            // GRANULAR_PERMISSIONS means the provider used verified Page
            // grants plus the exact Page token because optional task metadata
            // was unavailable.
            if (['META_TASKS', 'GRANULAR_PERMISSIONS'].includes(page.eligibilitySource)) {
                sanitized.eligibilitySource = page.eligibilitySource;
            }
            if (['PRESENT', 'UNAVAILABLE'].includes(page.taskAvailability)) {
                sanitized.taskAvailability = page.taskAvailability;
            }
            // M02 §5.2: portfolio-discovered Pages carry this discovery
            // provenance (whitelisted value only — never a raw Graph string).
            if (page.source === 'PORTFOLIO_DISCOVERY') {
                sanitized.source = 'PORTFOLIO_DISCOVERY';
            }
            return sanitized;
        });
}

// ---------------------------------------------------------------------------
// M02 Task 4 — callback-time portfolio discovery wiring (design §5.2/§5.2.1)
// ---------------------------------------------------------------------------

/**
 * Whitelist guard for the discovery result: only §5.2.1 status→reason pairs
 * (PORTFOLIO_DISCOVERY_STATUS_REASONS — the single contract) may be emitted;
 * reason null is valid only on COMPLETE. Anything unexpected — including a
 * whitelisted reason paired with the wrong status — collapses to
 * UNAVAILABLE/PORTFOLIO_READ_FAILED, never a raw Graph string.
 */
function sanitizePortfolioDiscovery(result) {
    const status = result?.status;
    const reason = result?.reason === undefined ? null : result.reason;
    const allowedReasons = PORTFOLIO_DISCOVERY_STATUS_REASONS[status];
    if (allowedReasons && allowedReasons.includes(reason)) return { status, reason };
    return {
        status: PORTFOLIO_DISCOVERY_STATUS.UNAVAILABLE,
        reason: PORTFOLIO_DISCOVERY_REASON.READ_FAILED,
    };
}

/** Sanitized `portfolios` projection (design §5.2): business/page {id,name} only. */
function sanitizePortfolios(businesses) {
    return (Array.isArray(businesses) ? businesses : [])
        .filter((business) => business && business.id !== null && business.id !== undefined)
        .map((business) => ({
            businessId: String(business.id),
            businessName: typeof business.name === 'string' ? business.name : '',
            pages: (Array.isArray(business.pages) ? business.pages : [])
                .filter((page) => page && page.id !== null && page.id !== undefined)
                .map((page) => ({
                    id: String(page.id),
                    name: typeof page.name === 'string' ? page.name : '',
                })),
        }));
}

/**
 * Merge hydrated portfolio assets into the authorized Page set. Hydration only
 * returns assets for IDs that were absent from base discovery or lacked
 * explicit evidence, so overwriting those entries mirrors the existing
 * strict-fallback byId semantics; explicit base evidence is never replaced.
 */
function mergePortfolioPages(basePages, portfolioAssets) {
    if (!Array.isArray(portfolioAssets) || portfolioAssets.length === 0) return basePages;
    const byId = new Map(basePages.map((page) => [String(page.id), page]));
    for (const asset of portfolioAssets) byId.set(String(asset.id), asset);
    return [...byId.values()];
}

/**
 * The portfolio pass, invoked ONLY when stored.connectionPath==='portfolio'.
 * The stored loginConfigId is audit binding, NOT authorization: effective
 * availability is RE-CHECKED here (configuration may have changed since
 * initiate), then the debug_token grant snapshot must prove
 * business_management before any business edge is read. Fail-closed outcomes
 * are recorded as sanitized status/reason; ordinary results are always
 * preserved (FU-MD-02). The raw user token stays inside this call chain —
 * never stored, never logged, never returned.
 */
async function runPortfolioDiscovery({ provider, userToken, pages, pageCredentials, diagnostics, shopId }) {
    const failClosed = (status, reason) => ({ portfolios: [], discovery: { status, reason }, pages });
    try {
        const availability = await isPortfolioDiscoveryAvailable(shopId);
        if (!availability.available) {
            // Gate OFF or config missing/invalid/identical at callback time:
            // zero discovery calls, sanitized UNAVAILABLE record (§5.2).
            return failClosed(
                PORTFOLIO_DISCOVERY_STATUS.UNAVAILABLE,
                PORTFOLIO_DISCOVERY_REASON.CONFIG_UNAVAILABLE,
            );
        }

        // One shared elapsed budget for the WHOLE portfolio pass (§5.2 ≤10s):
        // established BEFORE the grant probe so the probe, the discovery reads
        // and credential hydration all inherit the same deadline — a hung
        // debug_token connection can never stall the callback past the budget.
        const deadlineMs = Date.now() + PORTFOLIO_ELAPSED_BUDGET_MS;
        const grantSnapshot = await provider.getPortfolioGrantSnapshot({
            userToken,
            diagnostics,
            timeoutMs: Math.max(1, deadlineMs - Date.now()),
        });
        if (grantSnapshot?.tokenStatus === 'VALID' && grantSnapshot.businessManagementGranted !== true) {
            // §5.2.1 DENIED row: consented path but business_management is
            // absent from the debug_token scopes of a VALID token. Zero
            // business Graph calls (negative control, pinned).
            return failClosed(
                PORTFOLIO_DISCOVERY_STATUS.DENIED,
                PORTFOLIO_DISCOVERY_REASON.PERMISSION_MISSING,
            );
        }
        if (grantSnapshot?.tokenStatus !== 'VALID') {
            // Dead token (INVALID: 190/463, HTTP-200 is_valid:false) or a
            // technical probe failure (UNKNOWN): nothing could be read —
            // UNAVAILABLE/READ_FAILED per §5.2.1 (a dead token is NOT the
            // absent-scopes DENIED row). Never a guessed grant.
            return failClosed(
                PORTFOLIO_DISCOVERY_STATUS.UNAVAILABLE,
                PORTFOLIO_DISCOVERY_REASON.READ_FAILED,
            );
        }

        // Discovery reads + hydration inherit the remaining shared budget.
        const result = await discoverPortfolioPages(userToken, { grantSnapshot, diagnostics, deadlineMs });
        const discovery = sanitizePortfolioDiscovery(result);
        if (discovery.status === PORTFOLIO_DISCOVERY_STATUS.DENIED
            || discovery.status === PORTFOLIO_DISCOVERY_STATUS.UNAVAILABLE) {
            return { portfolios: [], discovery, pages };
        }
        const portfolios = sanitizePortfolios(result?.businesses);
        const hydration = await hydratePortfolioOwnedPages({
            provider,
            userToken,
            businesses: Array.isArray(result?.businesses) ? result.businesses : [],
            basePages: pages,
            pageCredentials,
            strictPageGrant: grantSnapshot.strictPageGrant,
            diagnostics,
            deadlineMs,
        });
        const finalPages = mergePortfolioPages(
            pages,
            sanitizeManagedAssets([...(hydration.assets || []), ...(hydration.unconnectable || [])]),
        );
        const hydrationFailed = hydration.budgetExhausted
            || Number(hydration.failed) > 0
            || (Array.isArray(hydration.unconnectable) && hydration.unconnectable.length > 0);
        const finalDiscovery = hydrationFailed
            && discovery.status === PORTFOLIO_DISCOVERY_STATUS.COMPLETE
            ? {
                status: PORTFOLIO_DISCOVERY_STATUS.PARTIAL,
                reason: hydration.budgetExhausted
                    ? PORTFOLIO_DISCOVERY_REASON.DISCOVERY_PARTIAL
                    : PORTFOLIO_DISCOVERY_REASON.READ_FAILED,
            }
            : discovery;
        return { portfolios, discovery: finalDiscovery, pages: finalPages };
    } catch (err) {
        // An unexpected portfolio failure must never destroy the ordinary
        // callback result. Numeric-only log: the raw error can embed the user
        // token or provider paging URLs, so it is never serialized.
        logger.warn('metaPortfolioDiscoveryFailed', {
            httpStatus: Number.isInteger(err?.response?.status) ? err.response.status : null,
        });
        return failClosed(
            PORTFOLIO_DISCOVERY_STATUS.UNAVAILABLE,
            PORTFOLIO_DISCOVERY_REASON.READ_FAILED,
        );
    }
}

/**
 * Generate a CSRF-safe OAuth state token containing shopId + platform.
 * Signed with a random 128-bit nonce; stored in the temp store keyed by state.
 *
 * @param {string} userId
 * @param {string} shopId
 * @param {'facebook'} platform
 * @param {{ targetChannelId?: string, targetAssetId?: string }|null} [reconnectTarget]
 * @param {string|null} [requestId]
 * @param {'ordinary'|'portfolio'} [connectionPath] — M02 §5.1 consent selector;
 *   the browser never supplies a configuration ID. Reconnect resolves the
 *   ordinary configuration (D1 ruling), EXCEPT for a shop with past-chat
 *   history import enabled: an ordinary reconnect would silently drop the
 *   pages_read_engagement grant, so reconnect uses the portfolio consent.
 * @returns {{ redirectUrl: string, state: string }}
 */
async function initiateOAuth(userId, shopId, platform, reconnectTarget = null, requestId = null, connectionPath = 'ordinary') {
    // M02 §5.1: resolve the Login configuration ID server-side. Only an
    // explicit, recognized 'portfolio' selector (new connect) or a reconnect
    // for a history-import-enabled shop can reach the portfolio configuration,
    // and only after the SAME effective-availability predicate the UI uses
    // passes — re-checked here independently of the UI. Fail closed with 409
    // rather than silently downgrading to a different consent.
    const reconnectNeedsPortfolioGrant = Boolean(reconnectTarget)
        && await isHistoryImportAvailable(shopId);
    const effectiveConnectionPath = connectionPath === 'portfolio' && !reconnectTarget
        ? 'portfolio'
        : (reconnectNeedsPortfolioGrant ? 'portfolio' : 'ordinary');
    let loginConfigId;
    if (effectiveConnectionPath === 'portfolio') {
        const availability = await isPortfolioDiscoveryAvailable(shopId);
        if (!availability.available) {
            if (reconnectNeedsPortfolioGrant) {
                throw new AppError(
                    'To reconnect without losing access to past chats, reconnect this Page through Business Portfolio.',
                    409,
                    'PORTFOLIO_CONFIG_UNAVAILABLE',
                );
            }
            throw availability.reason === 'PORTFOLIO_CONFIG_UNAVAILABLE'
                ? new AppError(
                    'Portfolio connection is not available right now. Please connect your Page the usual way.',
                    409,
                    'PORTFOLIO_CONFIG_UNAVAILABLE',
                )
                : new AppError(
                    'Portfolio connection is not enabled. Please connect your Page the usual way.',
                    409,
                    'FEATURE_DISABLED',
                );
        }
        loginConfigId = config.metaLoginConfigIdPortfolio;
    } else {
        loginConfigId = config.metaLoginConfigId;
    }

    const nonce = crypto.randomBytes(16).toString('hex');
    const state = `${platform}:${shopId}:${userId}:${nonce}`;

    // Bind the exact redirect URI to this single-use state. This keeps OAuth
    // exchanges valid if configuration changes while a Facebook dialog is open.
    const redirectUri = config.metaOAuthRedirectUri;
    const canaryAttempt = createCanaryAttempt({
        authenticatedShopId: shopId,
        stateShopId: shopId,
        requestId,
    });
    const statePayload = {
        userId,
        shopId,
        platform,
        redirectUri,
        reconnectChannelId: reconnectTarget?.targetChannelId || null,
        reconnectAssetId: reconnectTarget?.targetAssetId || null,
        // M02 §5.1 server-only audit binding: which consent path was initiated
        // and the exact configuration ID the server resolved for it. Consumed
        // by the callback guard (Task 4); never returned to the browser.
        connectionPath: effectiveConnectionPath,
        loginConfigId: loginConfigId ?? null,
    };
    if (canaryAttempt) statePayload.canaryAttempt = canaryAttempt;
    await stateStore.put(state, statePayload);

    const provider = getProvider('facebook');
    const redirectUrl = await provider.buildAuthUrl({ state, scopes: [], redirectUri, configId: loginConfigId });

    logger.info('OAuth initiated', { shopId, platform });
    return { redirectUrl, state };
}

/**
 * Exchange the OAuth code for a long-lived user token + list the pages/IG
 * accounts the user manages.
 *
 * @param {string} code
 * @param {string} state  — must match a previously stored initiateOAuth state
 * @param {string} userId
 * @param {string} shopId
 * @returns {{ pages: Asset[], tempToken: string, reconnectChannelId: string|null,
 *   reconnectAssetId: string|null, discoveryReason: string|null, supportRef: string|null }}
 */
async function handleCallback(code, state, userId, shopId, requestId = null) {
    // Recover state (validates CSRF nonce)
    const stored = await stateStore.take(state);
    if (!stored) {
        throw Object.assign(new Error('This sign-in step has expired. Please try connecting again.'), { status: 400 });
    }

    // Bind the callback to the authenticated user and shop that initiated it.
    // Switching shops in another tab must not retarget an in-flight flow.
    if (stored.userId !== userId || stored.shopId !== shopId || stored.platform !== 'facebook') {
        throw Object.assign(new Error('This sign-in does not match the shop it was started from. Please start the connection again.'), { status: 403 });
    }

    const platform = stored.platform;
    const provider = getProvider('facebook');
    const canaryAttempt = resumeCanaryAttempt({
        authenticatedShopId: shopId,
        stateShopId: stored.shopId,
        storedAttempt: stored.canaryAttempt,
        requestId,
    });
    const diagnostics = createDiagnostics(canaryAttempt);

    try {
        // Exchange code for long-lived user token
        const exchangeOptions = {
            code,
            redirectUri: stored.redirectUri,
        };
        if (diagnostics) exchangeOptions.diagnostics = diagnostics;
        const { userToken, expiresAt: userTokenExpiresAt } = await provider.exchangeCode(exchangeOptions);

        // List pages/IG accounts this user manages. The provider writes raw Page
        // credentials into this server-only sink while returning sanitized metadata.
        // The sink is stored with the existing callback TTL and is never returned.
        const pageCredentials = Object.create(null);
        // discoveryMeta: server-only classification sink. The provider records
        // WHICH discovery stage produced the empty (or non-empty) result so the
        // merchant-facing UI can state an evidence-backed cause instead of a
        // guessed attribution (Workstream E). Never a secret, never raw Graph.
        const discoveryMeta = Object.create(null);
        const [discoveredPages, metaIdentity] = await Promise.all([
            provider.listManagedAssets({ userToken, pageCredentials, diagnostics, discoveryMeta }),
            provider.getOAuthIdentity({ userToken }),
        ]);
        const pages = sanitizeManagedAssets(discoveredPages);
        if (diagnostics) {
            diagnostics.metaIdentityAvailable = metaIdentity?.appScopedUserId ? 'YES' : 'NO';
            diagnostics.callbackPageCount = pages.length;
            diagnostics.callbackConnectablePageCount = pages.filter((page) => page.connectable === true).length;
        }

        // M02 §5.2 — portfolio path ONLY (the ordinary/legacy path makes zero
        // new provider calls and its payload/response shape is unchanged).
        // The raw userToken is in scope here and nowhere else; the portfolio
        // pass retains only sanitized mappings + status/reason.
        let finalPages = pages;
        let portfolios = null;
        let portfolioDiscovery = null;
        if (stored.connectionPath === 'portfolio') {
            const portfolioOutcome = await runPortfolioDiscovery({
                provider, userToken, pages, pageCredentials, diagnostics, shopId,
            });
            portfolios = portfolioOutcome.portfolios;
            portfolioDiscovery = portfolioOutcome.discovery;
            finalPages = portfolioOutcome.pages;
            if (diagnostics) {
                diagnostics.callbackPageCount = finalPages.length;
                diagnostics.callbackConnectablePageCount = finalPages.filter((page) => page.connectable === true).length;
            }
            logger.info('metaPortfolioCallbackRecorded', {
                shopId,
                status: portfolioDiscovery.status,
                reason: portfolioDiscovery.reason,
                businessCount: portfolios.length,
                portfolioPageCount: portfolios.reduce((count, business) => count + business.pages.length, 0),
            });
        }

        // Store the user token server-side for the subsequent connectPage calls.
        // The returned tempToken is intentionally opaque: the frontend should never
        // need to hold a raw Meta user token, and connectPage validates assetId
        // against the exact pages returned by this callback.
        const tempToken = crypto.randomBytes(32).toString('hex');
        await stateStore.put(callbackKey(shopId, platform, tempToken), {
            platform,
            pages: finalPages,
            pageCredentials,
            metaIdentity,
            userId,
            shopId,
            // M02 §5.2 — portfolio path only: sanitized `portfolios`
            // business→Page mapping ({id,name} only) + the §5.2.1
            // status/reason pair. This existing short-lived entry IS the
            // protected continuation; no new store, no raw user token, no
            // paging URLs.
            ...(portfolioDiscovery ? { portfolios, portfolioDiscovery } : {}),
            // Informational-only for now: the long-lived USER token's expiry.
            // Deliberately NOT written as the Page credential's
            // token_expires_at (long-lived Page tokens have no scheduled
            // expiry — see connectPage above); kept server-side for the
            // separately scoped token-lifecycle follow-up.
            userTokenExpiresAtMs: userTokenExpiresAt instanceof Date
                ? userTokenExpiresAt.getTime()
                : null,
            reconnectChannelId: stored.reconnectChannelId || null,
            reconnectAssetId: stored.reconnectAssetId || null,
            // Which consent configuration minted this callback's Page tokens.
            // Persisted on the channel row at connectPage so history import
            // only runs for Pages connected through the portfolio config.
            connectionPath: stored.connectionPath === 'portfolio' ? 'portfolio' : 'ordinary',
        });

        const discoveryEmpty = pages.length === 0;
        logger.info('OAuth callback processed', {
            shopId,
            platform,
            pageCount: pages.length,
            ...(discoveryEmpty
                ? { discoveryReason: sanitizeDiscoveryReason(discoveryMeta) }
                : {}),
        });
        if (diagnostics) {
            logger.info('metaDiscoveryCanaryCompleted', snapshotDiagnostics(diagnostics));
        }
        return {
            pages: finalPages,
            tempToken,
            reconnectChannelId: stored.reconnectChannelId || null,
            reconnectAssetId: stored.reconnectAssetId || null,
            // M02 §5.2 additive `portfolios` + `portfolioDiscovery` fields —
            // present ONLY on the portfolio path (id/name + enum status/reason;
            // never tokens).
            ...(portfolioDiscovery ? { portfolios, portfolioDiscovery } : {}),
            // Sanitized stage classification (enum names only — never Graph
            // payloads) so the UI distinguishes "nothing listed" from "read
            // refused" from "permission missing" instead of guessing.
            discoveryReason: discoveryEmpty ? sanitizeDiscoveryReason(discoveryMeta) : null,
            // Server-authoritative correlation only: req.requestId can be a
            // client-supplied X-Request-Id header, so a non-UUID value is
            // dropped rather than echoed to the merchant as a "reference".
            supportRef: discoveryEmpty ? (safeRequestId(requestId) || null) : null,
        };
    } catch (err) {
        if (diagnostics) {
            diagnostics.applicationErrorCode = typeof err?.code === 'string'
                && /^[A-Z0-9_:-]{1,80}$/.test(err.code)
                ? err.code
                : 'UNKNOWN';
            logger.warn('metaDiscoveryCanaryFailed', snapshotDiagnostics(diagnostics));
        }
        throw err;
    }
}

/**
 * Connect a chosen page/IG asset to the shop.
 * Upserts a meta_channels row, subscribes webhook, returns the channel.
 *
 * @param {string} assetId
 * @param {string} displayName
 * @param {string} tempToken    — opaque callback token from handleCallback
 * @param {string} userId
 * @param {string} shopId
 * @param {'facebook'} platform — required; the temp-store callback entry is
 *   keyed by platform so the caller must say which one to consume.
 * @returns {MetaChannel}
 */
async function connectPage(assetId, displayName, tempToken, userId, shopId, platform) {
    if (!platform) {
        throw Object.assign(new Error('Please choose a Facebook Page to connect.'), { status: 400 });
    }

    const callbackPayload = await stateStore.get(callbackKey(shopId, platform, tempToken));
    if (!callbackPayload || callbackPayload.platform !== platform) {
        throw Object.assign(new Error('The Facebook sign-in timed out. Please connect again and select the Page.'), { status: 400 });
    }
    if (callbackPayload.userId && callbackPayload.userId !== userId) {
        throw Object.assign(new Error('This sign-in belongs to a different account. Please reconnect with the same account.'), { status: 403 });
    }
    if (callbackPayload.shopId && callbackPayload.shopId !== shopId) {
        throw Object.assign(new Error('This sign-in belongs to a different shop. Please reconnect from the shop you want to use.'), { status: 403 });
    }

    const authorizedPage = findAuthorizedPage(callbackPayload.pages, assetId);
    if (!authorizedPage) {
        throw Object.assign(new Error('This Page was not selected during the Facebook sign-in. Please connect again and choose the Page.'), { status: 403 });
    }

    if (callbackPayload.reconnectChannelId || callbackPayload.reconnectAssetId) {
        const targetMatches = callbackPayload.reconnectChannelId
            && callbackPayload.reconnectAssetId
            && String(callbackPayload.reconnectAssetId) === String(assetId);
        const targetChannel = targetMatches
            ? await metaChannelService.findByShopAndAsset(shopId, callbackPayload.reconnectAssetId)
            : null;
        if (!targetChannel || String(targetChannel.id) !== String(callbackPayload.reconnectChannelId)) {
            throw new AppError(
                'This reconnect no longer matches the Page it started from. Close the popup and reconnect from that Page\u2019s card.',
                409,
                'META_RECONNECT_TARGET_MISMATCH',
            );
        }
    }

    const eligibility = evaluatePageEligibility(authorizedPage.tasks);
    const hasVerifiedGranularPermissionEvidence = authorizedPage.connectable === true
        && authorizedPage.eligibilitySource === 'GRANULAR_PERMISSIONS'
        && authorizedPage.taskAvailability === 'UNAVAILABLE';
    if (!eligibility.connectable && !hasVerifiedGranularPermissionEvidence) {
        throw new AppError(
            'This Facebook Page does not have the required Messenger and Page management tasks.',
            403,
            META_PAGE_TASKS_REQUIRED,
        );
    }

    const pageCredential = findAuthorizedPageCredential(
        callbackPayload.pageCredentials,
        authorizedPage.id,
    );
    if (!pageCredential) {
        throw new AppError(
            'Facebook did not finish granting access to this Page. Please connect again, or contact support.',
            502,
            'META_PAGE_ACCESS_TOKEN_MISSING',
        );
    }

    const provider = getProvider('facebook');

    // Meta Page tokens obtained from a long-lived User token are long-lived by
    // construction, and current official docs state they have NO scheduled
    // expiry ("Long-lived Page access token do not have an expiration date and
    // only expire or are invalidated under certain conditions"). Writing a
    // fabricated expiry — e.g. the minting user token's ~60-day ceiling — was
    // reverted from this PR: `meta-token-refresh.job.js` selects rows with a
    // non-NULL token_expires_at and marks TOKEN_EXPIRED + clears the webhook
    // verification stamp on ANY caught exchange failure, including network
    // errors or an unsupported `fb_exchange_token` call on a Page token. That
    // would convert a missing expiry field into a delayed merchant
    // disconnection. Invalidation is detected at send time instead; the
    // proactive lifecycle model is a separately scoped follow-up (the user
    // token expiry is kept in the callback payload as informational-only
    // metadata for that work). Do NOT reintroduce a substituted expiry without
    // provider evidence.
    const connectionPath = callbackPayload.connectionPath === 'portfolio' ? 'portfolio' : 'ordinary';
    let channel = await metaChannelService.upsertFromOAuth({
        shopId,
        platform,
        metaAssetId: assetId,
        displayName: authorizedPage.name || displayName,
        pageAccessToken: pageCredential.token,
        tokenExpiresAt: pageCredential.expiresAt || null,
        userId,
        connectionPath,
    });

    const metaIdentity = callbackPayload.metaIdentity;
    if (!metaIdentity?.appScopedUserId) {
        await metaChannelService.disconnect(channel.id, {
            status: 'ERROR',
            lastError: 'meta_identity_mapping_missing',
        });
        throw Object.assign(
            new Error('Your Facebook account could not be linked to this Page. Please connect again.'),
            { status: 502, code: 'META_IDENTITY_MAPPING_REQUIRED' },
        );
    }

    const pageIdentity = (metaIdentity.pageScopedIdentities || [])
        .find((identity) => String(identity.pageId) === String(assetId));
    try {
        await sequelize.transaction(async (transaction) => {
            await MetaUserIdentity.update({
                is_current_connection: false,
            }, {
                where: { channel_id: channel.id },
                transaction,
            });
            const [identityRow] = await MetaUserIdentity.findOrCreate({
                where: {
                    app_scoped_user_id: String(metaIdentity.appScopedUserId),
                    channel_id: channel.id,
                },
                defaults: {
                    app_scoped_user_id: String(metaIdentity.appScopedUserId),
                    page_scoped_user_id: pageIdentity?.pageScopedUserId || null,
                    internal_user_id: userId,
                    shop_id: shopId,
                    channel_id: channel.id,
                    source: 'facebook_oauth',
                    is_current_connection: true,
                    last_verified_at: new Date(),
                },
                transaction,
            });
            await identityRow.update({
                page_scoped_user_id: pageIdentity?.pageScopedUserId || null,
                internal_user_id: userId,
                shop_id: shopId,
                is_current_connection: true,
                last_verified_at: new Date(),
            }, { transaction });
        });
    } catch (identityErr) {
        await metaChannelService.disconnect(channel.id, {
            status: 'ERROR',
            lastError: 'meta_identity_mapping_failed',
        });
        logger.error('Meta identity mapping failed', {
            channelId: channel.id,
            shopId,
            error: identityErr.message,
        });
        throw identityErr;
    }

    // Subscribe, then HARD-VERIFY. A page can report success on subscribe yet not
    // actually deliver — so we re-read subscribed_apps and only keep CONNECTED if
    // the app is really subscribed for `messages`.
    let webhookWarning = null;
    try {
        await provider.subscribeWebhook({ channel });
        const verify = await provider.verifyWebhookSubscription({ channel });
        if (verify.ok) {
            channel = await metaChannelService.confirmWebhookActive(channel.id, verify.fields);
            logger.info('Webhook subscribed + verified', { channelId: channel.id, platform });

            // Coexistence (additive, fail-soft): subscribe `message_echoes` so
            // human replies made OUTSIDE EasyModerator (Business Suite / Page
            // inbox / other apps) become visible and pause the AI instead of
            // colliding with it. Core `messages` subscription is never replaced
            // and a blocked echo field must NEVER change channel status — the
            // handler treats flag-off behavior exactly as before.
            if (String(process.env.META_ECHO_COEXISTENCE_ENABLED ?? 'false') === 'true'
                && typeof provider.probeInteractionWebhookFields === 'function') {
                try {
                    const echoProbe = await provider.probeInteractionWebhookFields({
                        channel,
                        fields: ['message_echoes'],
                    });
                    logger.info('message_echoes coexistence probe', {
                        channelId: channel.id,
                        code: echoProbe.code,
                        coreMessagesIntact: echoProbe.coreMessagesIntact,
                        blocked: echoProbe.ok !== true,
                    });
                } catch (echoProbeErr) {
                    logger.warn('message_echoes coexistence probe failed (non-fatal)', {
                        channelId: channel.id,
                        error: echoProbeErr.message,
                    });
                }
            }

            // FU-4: persist the PROVIDER-REPORTED Page token expiry from
            // debug_token. Null/absent stays null (Meta documents long-lived
            // Page tokens as non-expiring); the refresh job's selector only
            // acts on real evidence. Read-only probe, never fails connect.
            if (typeof provider.inspectPageTokenLifecycle === 'function') {
                try {
                    const lifecycle = await provider.inspectPageTokenLifecycle({ channel });
                    if (lifecycle.ok && lifecycle.expiresAt) {
                        await metaChannelService.stampTokenLifecycle(channel.id, {
                            tokenExpiresAt: lifecycle.expiresAt,
                        });
                        logger.info('Page token lifecycle stamped from provider evidence', {
                            channelId: channel.id,
                            expiresAt: lifecycle.expiresAt.toISOString(),
                        });
                    }
                } catch (lifecycleErr) {
                    logger.warn('Page token lifecycle stamp skipped (non-fatal)', {
                        channelId: channel.id,
                        error: lifecycleErr.message,
                    });
                }
            }
        } else {
            // Sentinel, not prose: frontend maps to localized copy.
            webhookWarning = 'webhook_subscription_unverified';
            channel = await metaChannelService.updateStatus(channel.id, 'ERROR', 'webhook_subscription_unverified');
            logger.warn('Webhook unverified after subscribe', { channelId: channel.id, fields: verify.fields });
        }
    } catch (err) {
        // Raw provider text stays in the logger below; the client gets a sentinel.
        webhookWarning = 'webhook_subscription_failed';
        channel = await metaChannelService.updateStatus(channel.id, 'ERROR', 'webhook_subscription_failed');
        logger.warn('Webhook subscription failed', { channelId: channel.id, err: err.message });
    }

    // Past-chat import runs automatically after a portfolio connection when
    // both server gates are on. Non-fatal: never blocks or fails connect.
    if (channel.status === 'CONNECTED' && connectionPath === 'portfolio') {
        try {
            const historyImportService = require('./meta-history-import.service');
            const auto = await historyImportService.autoEnqueueAfterConnect({ channel, shopId });
            logger.info('History import auto-enqueue checked after connect', {
                channelId: channel.id,
                shopId,
                enqueued: auto?.enqueued === true,
                reason: auto?.reason || null,
            });
        } catch (autoErr) {
            logger.warn('History import auto-enqueue failed (non-fatal)', {
                channelId: channel.id,
                shopId,
                error: autoErr?.message,
            });
        }
    }

    logger.info('Asset connected', { shopId, assetId, channelId: channel.id, webhookWarning: !!webhookWarning });
    return serializeChannel(channel, { webhookWarning });
}

module.exports = {
    initiateOAuth,
    handleCallback,
    connectPage,
    _private: { callbackKey, findAuthorizedPage, findAuthorizedPageCredential },
};
