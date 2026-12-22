'use strict';

/**
 * Scope-safe Facebook Page discovery hardening.
 *
 * Meta can omit Business Portfolio-owned Pages from /me/accounts even when
 * the user explicitly selected those Pages in the OAuth dialog. The base
 * provider already attempts a rich direct-Page hydration, but Meta can reject
 * that request when optional Page metadata/task fields are unavailable while
 * still allowing the documented Page-token lookup.
 *
 * This provider keeps the existing three-permission App Review surface. It
 * only falls back for Page IDs that the token debugger proves were granted to
 * BOTH pages_messaging and pages_manage_metadata, then asks Meta for the
 * minimal id/name/access_token fields. No Business Portfolio edge and no
 * business_management permission is used.
 */

const axios = require('axios');
const crypto = require('crypto');
const MetaMessengerProvider = require('./MetaMessengerProvider');
const config = require('../../../config/config');
const { createLogger } = require('../../../utils/structured-logger');
const { recordGraphError, graphErrorSummary } = require('../meta-discovery-canary');
const {
    PAGE_GRANT_MODE,
    interpretPageGrants,
    intersectPageGrants,
    grantAllowsPage,
    createGrant,
    debugTokenValidation,
} = require('../meta-page-grants');
// §5.2 portfolio-pass elapsed budget — the grant probe is part of that pass
// and must never outlive it. Single source of truth (no cycle: the discovery
// service requires no provider).
const { PORTFOLIO_ELAPSED_BUDGET_MS } = require('../meta-portfolio-discovery.service');
const PAGE_TASK_AVAILABILITY = Object.freeze({ PRESENT: 'PRESENT', UNAVAILABLE: 'UNAVAILABLE' });

const logger = createLogger('MetaPortfolioMessengerProvider');
const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || 'v22.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

function appsecretProof(token) {
    const secret = config.metaAppSecret || process.env.META_APP_SECRET;
    if (!secret || !token) return null;
    return crypto.createHmac('sha256', secret).update(token).digest('hex');
}

function canPreserveBaseAfterStrictProbeFailure(err) {
    const status = Number(err?.response?.status);
    const graphError = err?.response?.data?.error || {};
    if (graphError.is_transient === true || status === 429 || status >= 500) return true;
    if (err?.response) return false;
    return [
        'ECONNABORTED',
        'ECONNRESET',
        'ECONNREFUSED',
        'EHOSTUNREACH',
        'ETIMEDOUT',
        'EAI_AGAIN',
        'ENETUNREACH',
        'ENOTFOUND',
        'ERR_NETWORK',
    ].includes(err?.code);
}

// A strict-probe error that specifically means "this user token is no longer
// valid" (expired/revoked/app-removed) is the ONE case where hiding already
// discovered Pages is correct — the authorization itself is gone. Every other
// probe failure (network, rate limit, 5xx, our own app-secret blip) is a
// technical ambiguity that must NOT discard Pages the base provider already
// authorized (FU-MD-02, and this preserves the P0-02 auth-error fail-closed
// contract).
const STRICT_PROBE_TOKEN_INVALID_CODES = new Set([190, 463]);
const STRICT_PROBE_TOKEN_INVALID_SUBCODES = new Set([458, 460, 462, 463, 464, 467]);

function isStrictProbeTokenInvalid(err) {
    const graphError = err?.response?.data?.error || {};
    return STRICT_PROBE_TOKEN_INVALID_CODES.has(Number(graphError.code))
        || STRICT_PROBE_TOKEN_INVALID_SUBCODES.has(Number(graphError.error_subcode));
}

function retainPageCredential(pageCredentials, page) {
    if (!pageCredentials || typeof pageCredentials !== 'object') return;
    if (page?.id === null || page?.id === undefined) return;
    if (typeof page.access_token !== 'string' || page.access_token.trim() === '') return;

    const pageId = String(page.id);
    pageCredentials[pageId] = {
        pageId,
        token: page.access_token,
        expiresAt: null,
    };
}

class MetaPortfolioMessengerProvider extends MetaMessengerProvider {
    async getStrictGrantedPageIds({ userToken, diagnostics = null }) {
        const appId = config.metaAppId || process.env.META_APP_ID;
        const appSecret = config.metaAppSecret || process.env.META_APP_SECRET;
        const appAccessToken = `${appId}|${appSecret}`;

        try {
            const response = await axios.get(`${GRAPH_BASE}/debug_token`, {
                params: {
                    input_token: userToken,
                    access_token: appAccessToken,
                    appsecret_proof: appsecretProof(appAccessToken),
                },
            });
            const debugData = response.data?.data || {};
            // F3: debug_token reports an expired/revoked input token as HTTP
            // 200 with data.is_valid:false — no exception — so the throw-path
            // token-invalid check never sees it. Treat that shape as token-
            // invalid so the UNKNOWN branch fails closed (the pre-fix code
            // `mode !== EXPLICIT → []` did) instead of preserving base, which
            // would keep advertising Pages whose authorization has just died.
            if (debugData?.is_valid === false) {
                return createGrant(
                    PAGE_GRANT_MODE.UNKNOWN,
                    [],
                    'STRICT_PROBE_TOKEN_INVALID',
                );
            }
            const pageGrants = interpretPageGrants(debugData, appId);
            const operationalPageGrant = intersectPageGrants(
                pageGrants.pages_messaging,
                pageGrants.pages_manage_metadata,
            );
            const strictPageGrant = intersectPageGrants(
                operationalPageGrant,
                pageGrants.pages_show_list,
            );
            if (diagnostics) {
                diagnostics.portfolioGrantMode = strictPageGrant.mode;
                diagnostics.portfolioOperationalGrantMode = operationalPageGrant.mode;
                diagnostics.portfolioMessagingGrantMode = pageGrants.pages_messaging.mode;
                diagnostics.portfolioMetadataGrantMode = pageGrants.pages_manage_metadata.mode;
            }
            return strictPageGrant;
        } catch (err) {
            if (diagnostics) recordGraphError(diagnostics, 'portfolio_strict_debug_token', err);
            // The base provider has already completed its normal discovery. A
            // fallback diagnostic failure must never hide Pages that are valid
            // through /me/accounts (enforced below in listManagedAssets —
            // FU-MD-02: this used to contradict its own comment and wipe them).
            logger.warn('metaPortfolioGrantProbeFailed', {
                ...graphErrorSummary(err, [
                    userToken,
                    appAccessToken,
                    appsecretProof(appAccessToken),
                    appSecret,
                    config.metaAppSecret,
                ]),
                token_invalid: isStrictProbeTokenInvalid(err),
            });
            return createGrant(
                PAGE_GRANT_MODE.UNKNOWN,
                [],
                isStrictProbeTokenInvalid(err)
                    ? 'STRICT_PROBE_TOKEN_INVALID'
                    : canPreserveBaseAfterStrictProbeFailure(err)
                        ? 'DEBUG_TOKEN_UNAVAILABLE'
                        : 'STRICT_PROBE_TECHNICAL',
            );
        }
    }

    /**
     * M02 Task 4 (design §5.2): ONE debug_token read that produces the
     * callback's portfolio grant evidence — does this user token prove the
     * business_management grant, and what is the strict three-grant
     * intersection for hydration reuse? Same app-token authentication and
     * fail-closed classification as getStrictGrantedPageIds; never throws and
     * never returns raw Graph data.
     *
     * tokenStatus (downstream §5.2.1 mapping):
     *   VALID   — is_valid:true AND app_id matches THIS app (debugTokenValidation);
     *             VALID without business_management ⇒ DENIED/PERMISSION_MISSING
     *   INVALID — proven dead: HTTP-200 is_valid:false, or Graph 190/463 /
     *             token-invalid subcodes on the throw path (⇒ UNAVAILABLE/READ_FAILED)
     *   UNKNOWN — technical failure / app-id mismatch: the grant is not
     *             provable, so the caller must fail closed without guessing
     *             (⇒ UNAVAILABLE/READ_FAILED)
     *
     * The probe is part of the bounded portfolio pass (§5.2): it always carries
     * a request timeout — the caller's remaining shared budget, defaulting to
     * the full PORTFOLIO_ELAPSED_BUDGET_MS — so a hung debug_token connection
     * can never stall the merchant's callback.
     *
     * @returns {Promise<{ tokenStatus: 'VALID'|'INVALID'|'UNKNOWN',
     *   businessManagementGranted: boolean, strictPageGrant: object }>}
     */
    async getPortfolioGrantSnapshot({ userToken, diagnostics = null, timeoutMs = PORTFOLIO_ELAPSED_BUDGET_MS }) {
        const appId = config.metaAppId || process.env.META_APP_ID;
        const appSecret = config.metaAppSecret || process.env.META_APP_SECRET;
        const appAccessToken = `${appId}|${appSecret}`;
        const probeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
            ? timeoutMs
            : PORTFOLIO_ELAPSED_BUDGET_MS;
        const invalid = (reason) => ({
            tokenStatus: 'INVALID',
            businessManagementGranted: false,
            strictPageGrant: createGrant(PAGE_GRANT_MODE.UNKNOWN, [], reason),
        });
        const unknown = (reason) => ({
            tokenStatus: 'UNKNOWN',
            businessManagementGranted: false,
            strictPageGrant: createGrant(PAGE_GRANT_MODE.UNKNOWN, [], reason),
        });

        try {
            const response = await axios.get(`${GRAPH_BASE}/debug_token`, {
                params: {
                    input_token: userToken,
                    access_token: appAccessToken,
                    appsecret_proof: appsecretProof(appAccessToken),
                },
                timeout: probeTimeoutMs,
            });
            const debugData = response.data?.data || {};
            // Same F3 shape as getStrictGrantedPageIds: a revoked/expired input
            // token arrives as HTTP 200 with is_valid:false — no exception.
            if (debugData?.is_valid === false) {
                if (diagnostics) diagnostics.portfolioGrantTokenStatus = 'INVALID';
                return invalid('STRICT_PROBE_TOKEN_INVALID');
            }
            const validation = debugTokenValidation(debugData, appId);
            if (!validation.valid) {
                // App-id mismatch / missing expected app: not a proven
                // revocation, but the grant is not provable for THIS app.
                if (diagnostics) diagnostics.portfolioGrantTokenStatus = 'UNKNOWN';
                return unknown(validation.reason);
            }
            const scopes = Array.isArray(debugData.scopes) ? debugData.scopes : [];
            const businessManagementGranted = scopes.includes('business_management');
            const pageGrants = interpretPageGrants(debugData, appId);
            const strictPageGrant = intersectPageGrants(
                intersectPageGrants(pageGrants.pages_messaging, pageGrants.pages_manage_metadata),
                pageGrants.pages_show_list,
            );
            if (diagnostics) {
                diagnostics.portfolioGrantTokenStatus = 'VALID';
                diagnostics.portfolioBusinessManagementGranted = businessManagementGranted ? 'YES' : 'NO';
                diagnostics.portfolioStrictGrantMode = strictPageGrant.mode;
            }
            return { tokenStatus: 'VALID', businessManagementGranted, strictPageGrant };
        } catch (err) {
            if (diagnostics) recordGraphError(diagnostics, 'portfolio_grant_snapshot', err);
            const tokenInvalid = isStrictProbeTokenInvalid(err);
            if (diagnostics) diagnostics.portfolioGrantTokenStatus = tokenInvalid ? 'INVALID' : 'UNKNOWN';
            logger.warn('metaPortfolioGrantSnapshotFailed', {
                ...graphErrorSummary(err, [
                    userToken,
                    appAccessToken,
                    appsecretProof(appAccessToken),
                    appSecret,
                    config.metaAppSecret,
                ]),
                token_invalid: tokenInvalid,
            });
            return tokenInvalid
                ? invalid('STRICT_PROBE_TOKEN_INVALID')
                : unknown('DEBUG_TOKEN_UNAVAILABLE');
        }
    }

    async hydrateStrictGrantedPage(pageId, userToken, pageCredentials, diagnostics = null, timeoutMs = null) {
        try {
            const requestTimeout = Number.isFinite(timeoutMs) ? Math.max(1, Math.floor(timeoutMs)) : null;
            const response = await axios.get(`${GRAPH_BASE}/${encodeURIComponent(pageId)}`, {
                params: {
                    fields: 'id,name,access_token',
                    access_token: userToken,
                    appsecret_proof: appsecretProof(userToken),
                },
                ...(requestTimeout ? { timeout: requestTimeout } : {}),
            });
            const page = response.data || {};
            if (String(page.id || '') !== String(pageId)) {
                logger.warn('metaPortfolioMinimalHydrationRejected', {
                    pageId: String(pageId),
                    reason: 'ID_MISMATCH',
                });
                return null;
            }
            if (typeof page.access_token !== 'string' || page.access_token.trim() === '') {
                logger.warn('metaPortfolioMinimalHydrationRejected', {
                    pageId: String(pageId),
                    reason: 'ACCESS_TOKEN_MISSING',
                });
                return null;
            }
            retainPageCredential(pageCredentials, page);
            if (diagnostics && String(pageId) === diagnostics.expectedPageId) {
                diagnostics.hydration.minimal.httpStatus = Number.isInteger(response.status) ? response.status : 200;
                diagnostics.hydration.minimal.status = 'PASS';
                diagnostics.hydration.minimal.expectedPageToken = 'YES';
            }

            // Tasks are unavailable in the minimal request. The provider
            // returns explicit provenance so connectPage can use the verified
            // granular permissions and exact Page token without fabricating a
            // Meta `tasks` response.
            return {
                id: String(page.id),
                name: page.name || `Facebook Page ${page.id}`,
                category: null,
                pictureUrl: null,
                tasks: [],
                connectable: true,
                reason: null,
                eligibilitySource: 'GRANULAR_PERMISSIONS',
                taskAvailability: PAGE_TASK_AVAILABILITY.UNAVAILABLE,
            };
        } catch (err) {
            if (diagnostics && String(pageId) === diagnostics.expectedPageId) {
                diagnostics.hydration.minimal.status = 'FAIL';
                recordGraphError(diagnostics, 'portfolio_minimal_hydration', err);
            }
            logger.warn('metaPortfolioMinimalHydrationFailed', {
                pageId: String(pageId),
                ...graphErrorSummary(err, [userToken, appsecretProof(userToken)]),
            });
            return null;
        }
    }

    async listManagedAssets({ userToken, pageCredentials, diagnostics = null, discoveryMeta = null }) {
        const baseAssets = await super.listManagedAssets({
            userToken,
            pageCredentials,
            diagnostics,
            discoveryMeta,
        });
        const strictPageGrant = await this.getStrictGrantedPageIds({ userToken, diagnostics });
        const basePageCount = Array.isArray(baseAssets) ? baseAssets.length : 0;
        // ALL is already bounded by the base provider's authorized
        // /me/accounts response. Only EXPLICIT grants can add exact IDs that
        // were omitted from that response through direct hydration.
        if (strictPageGrant.mode === PAGE_GRANT_MODE.ALL) return baseAssets;
        if (strictPageGrant.mode === PAGE_GRANT_MODE.UNKNOWN) {
            // The token itself is proven dead — no page can operate. Correct
            // fail-closed (preserves the P0-02 auth-error contract).
            if (strictPageGrant.reason === 'STRICT_PROBE_TOKEN_INVALID') {
                logger.warn('metaPortfolioStrictProbeTokenInvalidFailsClosed', {
                    base_page_count: basePageCount,
                });
                if (discoveryMeta && basePageCount > 0) {
                    discoveryMeta.failureReason = 'STRICT_PROBE_TOKEN_INVALID';
                }
                return [];
            }
            // FU-MD-02: the redundant second debug_token probe could fail for
            // purely technical reasons (4xx/5xx blips, malformed-but-200
            // payloads). The base discovery already intersected the same three
            // grants against its own successful debug_token read, so an
            // inconclusive probe here must NEVER hide those Pages — that wipe
            // is exactly what turned a Meta hiccup into "no Pages available"
            // for merchants. Preserve base and record the ambiguity honestly.
            logger.warn('metaPortfolioProbeInconclusivePreservedBase', {
                reason: strictPageGrant.reason || null,
                base_page_count: basePageCount,
            });
            if (diagnostics) diagnostics.portfolioProbeInconclusivePreserved = true;
            return baseAssets;
        }
        if (strictPageGrant.mode === PAGE_GRANT_MODE.NONE) {
            // Explicit absence dominates (NONE outranks everything in
            // intersectPageGrants). Base discovery already fails closed on a
            // NONE strict intersection, so this only fires on a contradictory
            // second snapshot; the safer reading is no pages.
            logger.warn('metaPortfolioStrictGrantNoneFailsClosed', {
                base_page_count: basePageCount,
            });
            if (discoveryMeta && basePageCount > 0) {
                discoveryMeta.failureReason = 'STRICT_GRANT_NONE';
            }
            return [];
        }

        const byId = new Map(
            (Array.isArray(baseAssets) ? baseAssets : [])
                .filter((asset) => asset?.id !== null && asset?.id !== undefined)
                .filter((asset) => grantAllowsPage(strictPageGrant, asset.id))
                .map((asset) => [String(asset.id), asset]),
        );

        const fallbackIds = [...strictPageGrant.pageIds]
            .filter((pageId) => grantAllowsPage(strictPageGrant, pageId))
            .filter((pageId) => {
                const baseAsset = byId.get(pageId);
                if (!baseAsset) return true;
                if (baseAsset.connectable === true) return false;
                // A base result marked PRESENT is explicit eligibility
                // evidence, including an empty task array. Never replace an
                // explicit rejection with permission-only minimal hydration.
                return baseAsset.taskAvailability === PAGE_TASK_AVAILABILITY.UNAVAILABLE;
            });
        if (!fallbackIds.length) return [...byId.values()];

        if (diagnostics) diagnostics.portfolioFallbackAttempted = fallbackIds.length;

        const hydrated = await Promise.all(
            fallbackIds.map((pageId) => this.hydrateStrictGrantedPage(pageId, userToken, pageCredentials, diagnostics)),
        );
        let recovered = 0;
        hydrated.forEach((asset) => {
            if (!asset) return;
            byId.set(String(asset.id), asset);
            recovered += 1;
        });
        if (diagnostics) diagnostics.portfolioFallbackRecovered = recovered;

        logger.info('metaPortfolioPagesRecovered', {
            strict_granted_pages: strictPageGrant.pageIds.size,
            fallback_attempted: fallbackIds.length,
            fallback_recovered: recovered,
            total_pages: byId.size,
        });
        return [...byId.values()];
    }
}

module.exports = MetaPortfolioMessengerProvider;
