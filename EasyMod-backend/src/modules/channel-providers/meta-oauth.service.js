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
            return sanitized;
        });
}

/**
 * Generate a CSRF-safe OAuth state token containing shopId + platform.
 * Signed with a random 128-bit nonce; stored in the temp store keyed by state.
 *
 * @param {string} userId
 * @param {string} shopId
 * @param {'facebook'} platform
 * @param {{ targetChannelId?: string, targetAssetId?: string }|null} [reconnectTarget]
 * @returns {{ redirectUrl: string, state: string }}
 */
async function initiateOAuth(userId, shopId, platform, reconnectTarget = null, requestId = null) {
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
    };
    if (canaryAttempt) statePayload.canaryAttempt = canaryAttempt;
    await stateStore.put(state, statePayload);

    const provider = getProvider('facebook');
    const redirectUrl = await provider.buildAuthUrl({ state, scopes: [], redirectUri });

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
        throw Object.assign(new Error('Invalid or expired OAuth state token'), { status: 400 });
    }

    // Bind the callback to the authenticated user and shop that initiated it.
    // Switching shops in another tab must not retarget an in-flight flow.
    if (stored.userId !== userId || stored.shopId !== shopId || stored.platform !== 'facebook') {
        throw Object.assign(new Error('OAuth state does not match the initiating account'), { status: 403 });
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

        // Store the user token server-side for the subsequent connectPage calls.
        // The returned tempToken is intentionally opaque: the frontend should never
        // need to hold a raw Meta user token, and connectPage validates assetId
        // against the exact pages returned by this callback.
        const tempToken = crypto.randomBytes(32).toString('hex');
        await stateStore.put(callbackKey(shopId, platform, tempToken), {
            platform,
            pages,
            pageCredentials,
            metaIdentity,
            userId,
            shopId,
            // Meta Page tokens minted from this long-lived user token cannot
            // outlive it; storing the ceiling lets the refresh sweep see the
            // channel at all (token_expires_at IS NULL rows were never
            // selected — connected Pages would silently die at ~60 days).
            userTokenExpiresAtMs: userTokenExpiresAt instanceof Date
                ? userTokenExpiresAt.getTime()
                : null,
            reconnectChannelId: stored.reconnectChannelId || null,
            reconnectAssetId: stored.reconnectAssetId || null,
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
            pages,
            tempToken,
            reconnectChannelId: stored.reconnectChannelId || null,
            reconnectAssetId: stored.reconnectAssetId || null,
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
        throw Object.assign(new Error('platform is required to connect a Meta asset'), { status: 400 });
    }

    const callbackPayload = await stateStore.get(callbackKey(shopId, platform, tempToken));
    if (!callbackPayload || callbackPayload.platform !== platform) {
        throw Object.assign(new Error('OAuth callback expired. Please reconnect Facebook and select the Page again.'), { status: 400 });
    }
    if (callbackPayload.userId && callbackPayload.userId !== userId) {
        throw Object.assign(new Error('OAuth callback belongs to a different user.'), { status: 403 });
    }
    if (callbackPayload.shopId && callbackPayload.shopId !== shopId) {
        throw Object.assign(new Error('OAuth callback belongs to a different shop.'), { status: 403 });
    }

    const authorizedPage = findAuthorizedPage(callbackPayload.pages, assetId);
    if (!authorizedPage) {
        throw Object.assign(new Error('This Facebook Page was not selected in the Meta authorization step. Please reconnect and select it in Facebook first.'), { status: 403 });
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
                'Reconnect must update the Page connection that started this OAuth flow.',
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
            'Meta did not return a server-side Page access token. Please reconnect Facebook.',
            502,
            'META_PAGE_ACCESS_TOKEN_MISSING',
        );
    }

    const provider = getProvider('facebook');

    // The Page token cannot outlive the long-lived user token it was minted
    // from; use that ceiling so token_expires_at is populated and the refresh
    // sweep (which only selects non-NULL token_expires_at) can see the channel.
    // Page credentials captured during discovery carry no expiry of their own
    // (retainPageCredential → null), so the ceiling IS the stored value; if the
    // exchange omitted expires_in, warn loudly — leaving token_expires_at NULL
    // would re-create the silent-60-day-death defect instead of fixing it.
    const credentialExpiryCeiling = Number.isFinite(callbackPayload.userTokenExpiresAtMs)
        ? new Date(callbackPayload.userTokenExpiresAtMs)
        : null;
    const pageCredentialExpiry = pageCredential.expiresAt instanceof Date
        ? pageCredential.expiresAt
        : null;
    const tokenExpiresAt = pageCredentialExpiry || credentialExpiryCeiling;
    if (!tokenExpiresAt) {
        logger.warn('metaPageTokenExpiryUnknown', {
            shopId,
            assetId,
            impact: 'token_expires_at stays NULL; the refresh sweep will not renew this channel',
        });
    }

    // Upsert into meta_channels. NOTE: the key is `userId` — upsertFromOAuth
    // destructures `userId` (not `connectedByUserId`); the old name left
    // connected_by_user_id NULL on every connect.
    let channel = await metaChannelService.upsertFromOAuth({
        shopId,
        platform,
        metaAssetId: assetId,
        displayName: authorizedPage.name || displayName,
        pageAccessToken: pageCredential.token,
        tokenExpiresAt,
        userId,
    });

    const metaIdentity = callbackPayload.metaIdentity;
    if (!metaIdentity?.appScopedUserId) {
        await metaChannelService.disconnect(channel.id, {
            status: 'ERROR',
            lastError: 'meta_identity_mapping_missing',
        });
        throw Object.assign(
            new Error('Meta identity could not be bound to this Page. Please reconnect Facebook.'),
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
        } else {
            webhookWarning = 'Webhook subscription could not be verified — action required.';
            channel = await metaChannelService.updateStatus(channel.id, 'ERROR', 'webhook_subscription_unverified');
            logger.warn('Webhook unverified after subscribe', { channelId: channel.id, fields: verify.fields });
        }
    } catch (err) {
        webhookWarning = `Webhook subscription failed: ${err.message}`;
        channel = await metaChannelService.updateStatus(channel.id, 'ERROR', 'webhook_subscription_failed');
        logger.warn('Webhook subscription failed', { channelId: channel.id, err: err.message });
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
