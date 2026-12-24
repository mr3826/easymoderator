'use strict';

/**
 * M02 — Meta portfolio-path Page discovery gates + bounded callback-time
 * discovery (design docs/meta-portfolio-onboarding-20261221/01-design.md
 * §4, §5.2, §5.2.1).
 *
 * One predicate, three enforcement points: the capabilities endpoint (Task 5),
 * the initiate guard (§5.1) and the callback guard (§5.2) all call
 * isPortfolioDiscoveryAvailable() — the UI is never trusted and the raw
 * configuration value is never returned or logged.
 *
 * Contract (effective availability, not the raw flag):
 *   available = META_PORTFOLIO_DISCOVERY_ENABLED gate ON
 *     AND the portfolio Login configuration id is present
 *     AND it matches the same fail-closed /^[0-9]{6,32}$/ pattern as
 *         MetaMessengerProvider (LOGIN_CONFIG_ID_PATTERN)
 *     AND it is distinct from the standard META_LOGIN_CONFIG_ID.
 * Gate ON with a missing/invalid/identical configuration resolves to
 * { available: false, reason: 'PORTFOLIO_CONFIG_UNAVAILABLE' } (§5.2.1 REASON
 * whitelist); gate OFF resolves to { available: false, reason: null } so no new
 * control is rendered at all.
 *
 * Task 4 — discoverPortfolioPages(): the bounded, server-side portfolio read
 * pass that runs ONLY inside handleCallback, ONLY after the callback re-check
 * and a debug_token-proven business_management grant (the grant snapshot is
 * produced by MetaPortfolioMessengerProvider.getPortfolioGrantSnapshot).
 * The raw user token is passed in, used on the wire, and never stored,
 * logged or returned. Output is sanitized {id,name} mappings plus the §5.2.1
 * status/reason pair — never raw Graph payloads, never paging URLs.
 *
 * Bounded traversal (§5.2, controller-ruled values — the brief's ≤10 requests
 * / ≤15s / 2 retries are superseded): ≤5 businesses, ≤50 pages per business,
 * ≤100 unique pages total, page size 25, concurrency ≤2, ≤1 transient retry
 * (429/5xx/network only) with backoff, ≤10s elapsed budget, stop on a repeated
 * cursor, and NEVER follow a returned paging URL (cursor-only against the
 * allowlisted Graph base). The provider's paginateGraphCollection is
 * UNBOUNDED (no limit/early-stop hook), so this module implements the
 * design-sanctioned bounded variant with its own diagnostics stages
 * (portfolio_businesses / portfolio_owned_pages) — the /me/accounts-specific
 * diagnostics.meAccounts stages are never overloaded.
 */

const axios = require('axios');
const crypto = require('crypto');
const config = require('../../config/config');
const { createLogger } = require('../../utils/structured-logger');
const { graphErrorSummary, recordGraphError } = require('./meta-discovery-canary');
const { grantAllowsPage } = require('./meta-page-grants');

const logger = createLogger('MetaPortfolioDiscovery');
const pilotFeatures = require('../pilot-features/pilot-features.service');

// Per-file Graph version pattern (same as both providers) — never hardcode.
const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || 'v22.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

// Same fail-closed numeric pattern as LOGIN_CONFIG_ID_PATTERN in
// providers/MetaMessengerProvider.js — a malformed id never reaches the wire.
const LOGIN_CONFIG_ID_PATTERN = /^[0-9]{6,32}$/;

// §5.2.1 STATUS whitelist — nothing outside it may be emitted.
const PORTFOLIO_DISCOVERY_STATUS = Object.freeze({
    COMPLETE: 'COMPLETE',
    PARTIAL: 'PARTIAL',
    UNAVAILABLE: 'UNAVAILABLE',
    DENIED: 'DENIED',
});

// §5.2.1 REASON whitelist (sanitized enums; every value satisfies the
// discovery-reason pattern /^[A-Z][A-Z0-9_]{3,63}$/).
const PORTFOLIO_DISCOVERY_REASON = Object.freeze({
    CONFIG_UNAVAILABLE: 'PORTFOLIO_CONFIG_UNAVAILABLE',
    PERMISSION_MISSING: 'PORTFOLIO_PERMISSION_MISSING',
    DISCOVERY_PARTIAL: 'PORTFOLIO_DISCOVERY_PARTIAL',
    NO_BUSINESSES: 'PORTFOLIO_NO_BUSINESSES',
    NO_OWNED_PAGES: 'PORTFOLIO_NO_OWNED_PAGES',
    READ_FAILED: 'PORTFOLIO_READ_FAILED',
});

// §5.2.1 status→reason matrix — the single contract (design lines 221–232).
// PORTFOLIO_PERMISSION_MISSING maps ONLY to DENIED (consented path but
// business_management absent from debug_token scopes); PORTFOLIO_READ_FAILED
// is the ONE dual-mapping reason (PARTIAL when other reads completed,
// UNAVAILABLE when nothing could be read). null is valid only on COMPLETE.
const PORTFOLIO_DISCOVERY_STATUS_REASONS = Object.freeze({
    COMPLETE: Object.freeze([
        null,
        PORTFOLIO_DISCOVERY_REASON.NO_BUSINESSES,
        PORTFOLIO_DISCOVERY_REASON.NO_OWNED_PAGES,
    ]),
    PARTIAL: Object.freeze([
        PORTFOLIO_DISCOVERY_REASON.DISCOVERY_PARTIAL,
        PORTFOLIO_DISCOVERY_REASON.READ_FAILED,
    ]),
    UNAVAILABLE: Object.freeze([
        PORTFOLIO_DISCOVERY_REASON.CONFIG_UNAVAILABLE,
        PORTFOLIO_DISCOVERY_REASON.READ_FAILED,
    ]),
    DENIED: Object.freeze([
        PORTFOLIO_DISCOVERY_REASON.PERMISSION_MISSING,
    ]),
});

// Named bounds (§5.2, pinned in tests).
const PORTFOLIO_MAX_BUSINESSES = 5;
const PORTFOLIO_MAX_PAGES_PER_BUSINESS = 50;
const PORTFOLIO_MAX_TOTAL_PAGES = 100;
const PORTFOLIO_PAGE_SIZE = 25;
const PORTFOLIO_MAX_TRANSIENT_RETRIES = 1;
const PORTFOLIO_ELAPSED_BUDGET_MS = 10_000;
const PORTFOLIO_GRAPH_CONCURRENCY = 2;
const PORTFOLIO_RETRY_BACKOFF_MS = 250;

// Meta business/Page IDs are numeric. Anything else is dropped before it can
// reach a URL path (allowlist, not escape-only).
const NUMERIC_ID_PATTERN = /^\d{1,32}$/;

// Same token-invalid classification as the strict probe in
// MetaPortfolioMessengerProvider — a revoked/expired token fails closed as
// UNAVAILABLE/PORTFOLIO_READ_FAILED (§5.2.1: DENIED/PERMISSION_MISSING is
// reserved for a VALID token whose scopes lack business_management), and is
// never retried as transient.
const TOKEN_INVALID_CODES = new Set([190, 463]);
const TOKEN_INVALID_SUBCODES = new Set([458, 460, 462, 463, 464, 467]);
const NETWORK_ERROR_CODES = new Set([
    'ECONNABORTED',
    'ECONNRESET',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'ENETUNREACH',
    'ENOTFOUND',
    'ERR_NETWORK',
]);

/** Raw gate helper — read the portfolio-discovery switch from config only. */
function isPortfolioDiscoveryGateEnabled() {
    return config.metaPortfolioDiscoveryEnabled === true;
}

/** Raw gate helper for the history-preview switch (no config dependency). */
function isHistoryPreviewGateEnabled() {
    return config.metaHistoryPreviewEnabled === true;
}

/** Raw gate helper for the read-only Page post reference switch. */
function isPagePostReferenceGateEnabled() {
    return config.metaPagePostReferenceEnabled === true;
}

/**
 * Read the per-shop allowlist flags from the existing platform-controlled
 * pilot-features store. A missing row or a failed lookup resolves to all off
 * (getPilotFeatures never throws), so an unlisted shop sees no new feature.
 */
async function readShopPilotFeatures(shopId) {
    if (!shopId) return null;
    try {
        return await pilotFeatures.getPilotFeatures(shopId);
    } catch (_) {
        return null;
    }
}

/**
 * Effective Page post reference availability for one shop: the env master
 * switch must be ON and the shop must be on the per-shop allowlist
 * (shop_pilot_features.meta_page_post_reference). Unlisted shops keep the
 * pre-feature UI/API with no reconnect requirement.
 *
 * @param {string} shopId
 * @returns {Promise<boolean>}
 */
async function isPagePostReferenceAvailable(shopId) {
    if (!isPagePostReferenceGateEnabled()) return false;
    const features = await readShopPilotFeatures(shopId);
    return features?.metaPagePostReference === true;
}

/**
 * Effective portfolio availability (design §4) for one shop. Never returns
 * the raw configuration value.
 *
 * The env switch is the global master switch; the per-shop allowlist flag
 * (shop_pilot_features.meta_portfolio_discovery) must also be on. Unlisted
 * shops resolve to { available:false, reason:null } — exactly the pre-feature
 * response, so their UI does not change and they are not asked to reconnect.
 *
 * @param {string} shopId
 * @returns {Promise<{ available: boolean, reason: string|null }>}
 */
async function isPortfolioDiscoveryAvailable(shopId) {
    if (!isPortfolioDiscoveryGateEnabled()) {
        return { available: false, reason: null };
    }
    const features = await readShopPilotFeatures(shopId);
    if (features?.metaPortfolioDiscovery !== true) {
        return { available: false, reason: null };
    }
    const portfolioConfigId = config.metaLoginConfigIdPortfolio;
    const validAndDistinct =
        typeof portfolioConfigId === 'string' &&
        LOGIN_CONFIG_ID_PATTERN.test(portfolioConfigId) &&
        portfolioConfigId !== config.metaLoginConfigId;
    if (!validAndDistinct) {
        return { available: false, reason: PORTFOLIO_DISCOVERY_REASON.CONFIG_UNAVAILABLE };
    }
    return { available: true, reason: null };
}

// ---------------------------------------------------------------------------
// Task 4 — bounded discovery internals
// ---------------------------------------------------------------------------

function appsecretProof(token) {
    const secret = config.metaAppSecret || process.env.META_APP_SECRET;
    if (!secret || !token) return null;
    return crypto.createHmac('sha256', secret).update(token).digest('hex');
}

function defaultSleep(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * Classify a Graph failure WITHOUT retaining the raw error (its message and
 * request config can embed the user token / paging URLs). Only the numeric
 * classification survives.
 */
function classifyGraphFailure(err) {
    const graphError = err?.response?.data?.error || {};
    const status = Number(err?.response?.status);
    if (TOKEN_INVALID_CODES.has(Number(graphError.code))
        || TOKEN_INVALID_SUBCODES.has(Number(graphError.error_subcode))) {
        return 'token-invalid';
    }
    if (graphError.is_transient === true || status === 429 || status >= 500) return 'transient';
    if (!err?.response && NETWORK_ERROR_CODES.has(err?.code)) return 'transient';
    return 'failed';
}

/** Numeric-only failure sentinel — never carries message text or config. */
function readFailureSentinel(kind, err) {
    const graphError = err?.response?.data?.error || {};
    const status = Number(err?.response?.status);
    return {
        kind,
        httpStatus: Number.isInteger(status) ? status : null,
        metaCode: Number.isInteger(graphError.code) ? graphError.code : null,
        metaSubcode: Number.isInteger(graphError.error_subcode) ? graphError.error_subcode : null,
        budgetExhausted: false,
    };
}

/**
 * One Graph GET with at most PORTFOLIO_MAX_TRANSIENT_RETRIES retries of
 * transient failures (429/5xx/network) after a backoff. Token-invalid and
 * other permanent failures are never retried. Every log line is a scrubbed
 * numeric/enum summary — the raw error is never logged or rethrown.
 */
async function graphRequest(url, requestConfig, ctx) {
    const { now, sleep, retryBackoffMs, deadlineMs, diagnostics, stage, secrets } = ctx;
    let failure = null;
    let attempts = 0;
    for (let attempt = 1; attempt <= PORTFOLIO_MAX_TRANSIENT_RETRIES + 1; attempt += 1) {
        attempts = attempt;
        try {
            const response = await axios.get(url, requestConfig);
            return { response, attempts, failure: null };
        } catch (err) {
            const kind = classifyGraphFailure(err);
            failure = readFailureSentinel(kind, err);
            if (diagnostics) recordGraphError(diagnostics, stage, err);
            // FU-MD-01 scrub contract: pass every secret on this request plus
            // any paging URL/cursor Meta returned, so an echoed message can
            // never smuggle the token or a provider URL into the logs. On top
            // of the shared scrub, strip whole URL-shaped substrings: the
            // param scrub can break an exact-URL match and leave cursor
            // fragments behind, and no provider URL may ever reach the logs.
            const summary = graphErrorSummary(err, secrets);
            if (typeof summary.metaMsg === 'string') {
                summary.metaMsg = summary.metaMsg.replace(/https?:\/\/[^\s"']+/gi, '[REDACTED_URL]');
            }
            logger.warn('metaPortfolioReadFailed', {
                stage,
                attempt,
                ...summary,
            });
            if (kind !== 'transient' || attempt === PORTFOLIO_MAX_TRANSIENT_RETRIES + 1) break;
            if (now() >= deadlineMs) {
                failure.budgetExhausted = true;
                break;
            }
            await sleep(retryBackoffMs);
            if (now() >= deadlineMs) {
                failure.budgetExhausted = true;
                break;
            }
        }
    }
    return { response: null, attempts, failure };
}

function isEmptyCursor(value) {
    return value === null || value === undefined || String(value).length === 0;
}

/**
 * Bounded cursor-only paginator (the §5.2 bounded variant of the provider's
 * UNBOUNDED paginateGraphCollection). Never reads paging.next; stops on a
 * repeated cursor, on the item cap, or on the elapsed budget. `maxItems` may
 * be a function so a shared global cap can stop traversal early.
 */
async function paginateBoundedCollection(url, params, ctx) {
    const { now, deadlineMs, maxItems, secrets, diagnostics, stage } = ctx;
    const cap = typeof maxItems === 'function' ? maxItems : () => maxItems;
    const items = [];
    const seenCursors = new Set();
    let after = null;
    let requestCount = 0;
    let lastHttpStatus = null;
    let complete = false;
    let truncated = false;
    let budgetExhausted = false;
    let failure = null;

    while (true) {
        if (now() >= deadlineMs) {
            budgetExhausted = true;
            truncated = true;
            break;
        }
        const limit = cap();
        if (limit <= 0 || items.length >= limit) {
            // Cap hit — honest partial unless the collection already exhausted.
            truncated = items.length > limit || !complete;
            break;
        }
        const baseParams = typeof params === 'function' ? params() : params;
        const requestConfig = {
            params: after !== null ? { ...baseParams, after } : { ...baseParams },
            timeout: Math.max(1, deadlineMs - now()),
        };
        const outcome = await graphRequest(url, requestConfig, ctx);
        requestCount += outcome.attempts;
        if (outcome.failure) {
            failure = outcome.failure;
            if (failure.budgetExhausted) budgetExhausted = true;
            truncated = true;
            break;
        }
        const response = outcome.response;
        lastHttpStatus = Number.isInteger(response?.status) ? response.status : 200;
        if (!Array.isArray(response?.data?.data)) {
            // A valid empty collection is { data: [] }. A 200 without an array
            // body is malformed — never treat it as an honestly empty pass.
            failure = {
                kind: 'malformed',
                httpStatus: lastHttpStatus,
                metaCode: null,
                metaSubcode: null,
                budgetExhausted: false,
            };
            truncated = true;
            logger.warn('metaPortfolioReadMalformed', { stage, httpStatus: lastHttpStatus });
            break;
        }
        const batch = response.data.data;
        const remaining = Math.max(0, cap() - items.length);
        if (batch.length > remaining) truncated = true;
        items.push(...batch.slice(0, remaining));

        // Collect returned paging URLs/cursors as redaction secrets only —
        // they are NEVER followed (Meta embeds the user token in paging.next).
        const paging = response.data?.paging;
        if (typeof paging?.next === 'string' && paging.next.length >= 8) secrets.push(paging.next);
        if (typeof paging?.previous === 'string' && paging.previous.length >= 8) secrets.push(paging.previous);
        const nextAfter = paging?.cursors?.after;
        if (typeof nextAfter === 'string' && nextAfter.length >= 8) secrets.push(nextAfter);

        if (isEmptyCursor(nextAfter)) {
            complete = true;
            if (items.length > cap()) truncated = true;
            break;
        }
        const cursor = String(nextAfter);
        if (cursor === String(after) || seenCursors.has(cursor)) {
            // Repeated cursor: stop early — completeness cannot be proven.
            truncated = true;
            break;
        }
        seenCursors.add(cursor);
        after = cursor;
        if (items.length >= cap()) {
            truncated = true;
            break;
        }
    }

    if (diagnostics) {
        // owned_pages runs once per business — accumulate counts and keep the
        // worst status so the stage reflects the whole pass, not the last read.
        const record = stageRecord(diagnostics, stage);
        const status = failure ? 'FAIL' : (truncated ? 'PARTIAL' : 'PASS');
        const rank = { NOT_ATTEMPTED: 0, PASS: 1, PARTIAL: 2, FAIL: 3 };
        if (rank[status] >= rank[record.status]) record.status = status;
        record.httpStatus = lastHttpStatus;
        record.requestCount += requestCount;
        record.itemCount += items.length;
        if (record.paginationCompleted !== 'NO') record.paginationCompleted = complete ? 'YES' : 'NO';
    }
    return { items, complete, truncated, budgetExhausted, requestCount, failure };
}

/** Lazily create a portfolio diagnostics stage (numeric/enum fields only). */
function stageRecord(diagnostics, name) {
    if (!diagnostics[name]) {
        diagnostics[name] = {
            status: 'NOT_ATTEMPTED',
            httpStatus: null,
            requestCount: 0,
            itemCount: 0,
            paginationCompleted: 'UNKNOWN',
        };
    }
    return diagnostics[name];
}

function sanitizeEntity(row) {
    if (!row || row.id === null || row.id === undefined) return null;
    const id = String(row.id);
    if (!NUMERIC_ID_PATTERN.test(id)) return null;
    return { id, name: typeof row.name === 'string' ? row.name : '' };
}

/** Small worker pool — Graph concurrency is bounded by §5.2 (≤2). */
async function mapWithBoundedConcurrency(values, concurrency, mapper) {
    const results = new Array(values.length);
    let nextIndex = 0;
    const worker = async () => {
        while (true) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= values.length) return;
            results[index] = await mapper(values[index], index);
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
    return results;
}

/**
 * Bounded portfolio discovery pass (design §5.2). Runs ONLY with a
 * debug_token-proven business_management grant — the callback is the primary
 * gate; this defensive re-gate guarantees ZERO Graph calls without proof.
 *
 * Status/reason mapping (§5.2.1 table — the single contract):
 *   - VALID token whose scopes lack business_management ⇒ DENIED / PERMISSION_MISSING
 *   - grant unprovable (snapshot INVALID/UNKNOWN/absent — dead token or
 *     technical probe failure before any read)    ⇒ UNAVAILABLE / READ_FAILED
 *   - token-invalid Graph error during a read     ⇒ UNAVAILABLE / READ_FAILED
 *     (authorization died mid-pass; nothing can be read — fail-closed, empty)
 *   - businesses read failed with zero usable results (refusal, timeout,
 *     throttling, 5xx or malformed HTTP 200)      ⇒ UNAVAILABLE / READ_FAILED
 *   - businesses read failed after some usable businesses were returned
 *     (transient/partial recovery)                 ⇒ PARTIAL / READ_FAILED
 *   - an owned_pages read failed while other reads completed
 *                                                  ⇒ PARTIAL / READ_FAILED
 *   - cap/budget/repeated-cursor early stop       ⇒ PARTIAL / DISCOVERY_PARTIAL
 *   - finished, honestly empty                    ⇒ COMPLETE / NO_BUSINESSES
 *                                                   or NO_OWNED_PAGES
 *   - finished with ≥1 page                       ⇒ COMPLETE / null
 * A PARTIAL pass is NEVER an empty-as-complete claim and never collapses into
 * the honestly-empty reasons. PERMISSION_MISSING maps ONLY to DENIED;
 * READ_FAILED is the only dual-mapping reason (PORTFOLIO_DISCOVERY_STATUS_REASONS).
 *
 * @param {string} userToken — raw short-lived User token; never stored/logged
 * @param {{ grantSnapshot: object, diagnostics?: object|null,
 *   deadlineMs?: number, now?: function, sleep?: function }} options
 * @returns {Promise<{ status: string, reason: string|null,
 *   businesses: Array<{ id: string, name: string,
 *     pages: Array<{ id: string, name: string }>, partial: boolean }> }>}
 */
async function discoverPortfolioPages(userToken, options = {}) {
    const {
        grantSnapshot = null,
        diagnostics = null,
        deadlineMs = null,
        now = Date.now,
        sleep = defaultSleep,
        retryBackoffMs = PORTFOLIO_RETRY_BACKOFF_MS,
    } = options;

    const empty = (status, reason) => ({ status, reason, businesses: [] });

    // Defensive grant gate — the callback must have proven the grant already.
    // §5.2.1: DENIED/PERMISSION_MISSING is reserved for a VALID token whose
    // debug_token scopes lack business_management. A dead token (INVALID) or
    // an unprovable probe (UNKNOWN/absent) is a technical failure before any
    // read → UNAVAILABLE/READ_FAILED. Every branch makes ZERO Graph calls.
    if (grantSnapshot?.tokenStatus === 'VALID' && grantSnapshot.businessManagementGranted !== true) {
        return empty(PORTFOLIO_DISCOVERY_STATUS.DENIED, PORTFOLIO_DISCOVERY_REASON.PERMISSION_MISSING);
    }
    if (grantSnapshot?.tokenStatus !== 'VALID') {
        return empty(PORTFOLIO_DISCOVERY_STATUS.UNAVAILABLE, PORTFOLIO_DISCOVERY_REASON.READ_FAILED);
    }
    if (typeof userToken !== 'string' || userToken.trim() === '') {
        return empty(PORTFOLIO_DISCOVERY_STATUS.UNAVAILABLE, PORTFOLIO_DISCOVERY_REASON.READ_FAILED);
    }

    const startedAt = now();
    const deadline = Number.isFinite(deadlineMs) ? deadlineMs : startedAt + PORTFOLIO_ELAPSED_BUDGET_MS;
    // Redaction secrets: the token, its proof, and every paging URL/cursor
    // Meta returns (collected as responses arrive).
    const secrets = [userToken, appsecretProof(userToken)].filter((s) => typeof s === 'string' && s.length >= 8);
    const ctx = { now, sleep, retryBackoffMs, deadlineMs: deadline, secrets, diagnostics };

    // Stage 1 — GET /me/businesses?fields=id,name (authorized set only).
    const businessesRead = await paginateBoundedCollection(`${GRAPH_BASE}/me/businesses`, () => ({
        fields: 'id,name',
        limit: Math.min(PORTFOLIO_PAGE_SIZE, PORTFOLIO_MAX_BUSINESSES),
        access_token: userToken,
        appsecret_proof: appsecretProof(userToken),
    }), { ...ctx, stage: 'portfolio_businesses', maxItems: PORTFOLIO_MAX_BUSINESSES });

    if (businessesRead.failure) {
        // T-04: if retrieval failed before any usable result, the pass is
        // UNAVAILABLE (refusal, timeout, throttling, 5xx after retry, or a
        // malformed HTTP 200). PARTIAL is reserved for a pass that preserved
        // useful results that remained incomplete — e.g. a transient failure
        // after some businesses were already usable, or a permanent failure
        // with usable businesses already returned. Never empty-as-complete.
        const partialBusinesses = businessesRead.items
            .map(sanitizeEntity)
            .filter(Boolean)
            .map((business) => ({ ...business, pages: [], partial: true }));
        return {
            status: partialBusinesses.length > 0
                ? PORTFOLIO_DISCOVERY_STATUS.PARTIAL
                : PORTFOLIO_DISCOVERY_STATUS.UNAVAILABLE,
            reason: PORTFOLIO_DISCOVERY_REASON.READ_FAILED,
            businesses: partialBusinesses,
        };
    }

    const businessesById = new Map();
    let droppedMalformed = false;
    for (const row of businessesRead.items) {
        const sanitized = sanitizeEntity(row);
        if (!sanitized) { droppedMalformed = true; continue; }
        if (!businessesById.has(sanitized.id)) businessesById.set(sanitized.id, sanitized);
    }
    const businesses = [...businessesById.values()].slice(0, PORTFOLIO_MAX_BUSINESSES);
    let truncated = businessesRead.truncated || droppedMalformed
        || businessesById.size > PORTFOLIO_MAX_BUSINESSES;
    let budgetExhausted = businessesRead.budgetExhausted;
    let readFailed = false;
    let tokenInvalid = false;

    if (businesses.length === 0 && !truncated && !budgetExhausted) {
        logger.info('metaPortfolioDiscoveryCompleted', {
            status: PORTFOLIO_DISCOVERY_STATUS.COMPLETE,
            reason: PORTFOLIO_DISCOVERY_REASON.NO_BUSINESSES,
            businessCount: 0,
            pageCount: 0,
            elapsedMs: now() - startedAt,
        });
        return empty(PORTFOLIO_DISCOVERY_STATUS.COMPLETE, PORTFOLIO_DISCOVERY_REASON.NO_BUSINESSES);
    }

    // Stage 2 — GET /{business-id}/owned_pages?fields=id,name per business,
    // concurrency ≤2, owned only (shared/client assets are out of scope).
    const uniquePages = new Map();
    const ownedReads = await mapWithBoundedConcurrency(
        businesses,
        PORTFOLIO_GRAPH_CONCURRENCY,
        async (business) => {
            if (tokenInvalid || budgetExhausted || now() >= deadline || uniquePages.size >= PORTFOLIO_MAX_TOTAL_PAGES) {
                // A skipped business is an honest partial — record WHY so the
                // overall status can never claim a complete pass.
                if (budgetExhausted || now() >= deadline) budgetExhausted = true;
                if (uniquePages.size >= PORTFOLIO_MAX_TOTAL_PAGES) truncated = true;
                return { business, pages: [], partial: true, skipped: true };
            }
            const read = await paginateBoundedCollection(
                `${GRAPH_BASE}/${encodeURIComponent(business.id)}/owned_pages`,
                () => ({
                    fields: 'id,name',
                    limit: Math.min(
                        PORTFOLIO_PAGE_SIZE,
                        PORTFOLIO_MAX_PAGES_PER_BUSINESS,
                        Math.max(1, PORTFOLIO_MAX_TOTAL_PAGES - uniquePages.size),
                    ),
                    access_token: userToken,
                    appsecret_proof: appsecretProof(userToken),
                }),
                {
                    ...ctx,
                    stage: 'portfolio_owned_pages',
                    // Shared global cap stops traversal early across workers.
                    maxItems: () => Math.min(
                        PORTFOLIO_MAX_PAGES_PER_BUSINESS,
                        Math.max(0, PORTFOLIO_MAX_TOTAL_PAGES - uniquePages.size),
                    ),
                },
            );
            if (read.failure?.kind === 'token-invalid') {
                tokenInvalid = true;
                return { business, pages: [], partial: true, failure: read.failure };
            }
            const pages = [];
            let malformed = false;
            let droppedForCap = false;
            for (const row of read.items) {
                const sanitized = sanitizeEntity(row);
                if (!sanitized) { malformed = true; continue; }
                if (uniquePages.has(sanitized.id)) {
                    // Already counted globally (another business listed it) —
                    // keep the membership evidence without growing the total.
                    if (!pages.some((p) => p.id === sanitized.id)) pages.push(sanitized);
                    continue;
                }
                if (uniquePages.size >= PORTFOLIO_MAX_TOTAL_PAGES) {
                    droppedForCap = true;
                    continue;
                }
                uniquePages.set(sanitized.id, sanitized);
                pages.push(sanitized);
            }
            const partial = read.truncated || read.budgetExhausted || malformed
                || droppedForCap || !!read.failure;
            if (read.budgetExhausted) budgetExhausted = true;
            if (read.failure) readFailed = true;
            if (read.truncated || malformed || droppedForCap) truncated = true;
            return { business, pages, partial, failure: read.failure || null };
        },
    );

    if (tokenInvalid) {
        // Authorization died mid-pass — nothing can be read any more. Fail
        // closed with nothing surfaced: UNAVAILABLE/READ_FAILED (§5.2.1 —
        // a dead token is not the absent-scopes DENIED row).
        return empty(PORTFOLIO_DISCOVERY_STATUS.UNAVAILABLE, PORTFOLIO_DISCOVERY_REASON.READ_FAILED);
    }

    const resultBusinesses = ownedReads.map(({ business, pages, partial }) => ({
        id: business.id,
        name: business.name,
        pages,
        partial: partial === true,
    }));

    let status = PORTFOLIO_DISCOVERY_STATUS.COMPLETE;
    let reason = null;
    if (readFailed) {
        status = PORTFOLIO_DISCOVERY_STATUS.PARTIAL;
        reason = PORTFOLIO_DISCOVERY_REASON.READ_FAILED;
    } else if (truncated || budgetExhausted) {
        status = PORTFOLIO_DISCOVERY_STATUS.PARTIAL;
        reason = PORTFOLIO_DISCOVERY_REASON.DISCOVERY_PARTIAL;
    } else if (uniquePages.size === 0) {
        reason = PORTFOLIO_DISCOVERY_REASON.NO_OWNED_PAGES;
    }

    logger.info('metaPortfolioDiscoveryCompleted', {
        status,
        reason,
        businessCount: resultBusinesses.length,
        pageCount: uniquePages.size,
        elapsedMs: now() - startedAt,
    });
    return { status, reason, businesses: resultBusinesses };
}

/**
 * Credential minting for portfolio-discovered Pages — REUSE, don't reinvent
 * (design §5.2): a portfolio Page enters the connectable set only through the
 * existing strict three-grant gate (grantAllowsPage) plus the existing
 * minimal-triplet hydration (provider.hydrateStrictGrantedPage), which writes
 * the Page credential into the existing server-only callback sink and returns
 * GRANULAR_PERMISSIONS / taskAvailability:UNAVAILABLE provenance. No new
 * credential path exists here.
 *
 * Explicit base evidence is never overwritten: a base Page that is already
 * connectable, or carries PRESENT task evidence (including an explicit
 * rejection), is skipped (preservePageTaskEvidence doctrine).
 *
 * @returns {Promise<{ assets: object[], unconnectable: object[], attempted: number,
 *   succeeded: number, failed: number, skipped: number, budgetExhausted: boolean }>}
 */
async function hydratePortfolioOwnedPages(options = {}) {
    const {
        provider = null,
        userToken,
        businesses = [],
        basePages = [],
        pageCredentials = null,
        strictPageGrant = null,
        diagnostics = null,
        deadlineMs = null,
        now = Date.now,
    } = options;
    const result = {
        assets: [],
        unconnectable: [],
        attempted: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
        budgetExhausted: false,
    };
    if (!provider || typeof provider.hydrateStrictGrantedPage !== 'function') return result;

    const deadline = Number.isFinite(deadlineMs) ? deadlineMs : now() + PORTFOLIO_ELAPSED_BUDGET_MS;
    const baseById = new Map(
        (Array.isArray(basePages) ? basePages : [])
            .filter((page) => page && page.id !== null && page.id !== undefined)
            .map((page) => [String(page.id), page]),
    );
    const uniqueIds = [...new Set(
        (Array.isArray(businesses) ? businesses : [])
            .flatMap((business) => (Array.isArray(business?.pages) ? business.pages : []))
            .map((page) => (page && page.id !== null && page.id !== undefined ? String(page.id) : null))
            .filter((id) => id !== null && NUMERIC_ID_PATTERN.test(id)),
    )];
    const candidateNames = new Map(
        (Array.isArray(businesses) ? businesses : [])
            .flatMap((business) => (Array.isArray(business?.pages) ? business.pages : []))
            .filter((page) => page && page.id !== null && page.id !== undefined)
            .map((page) => [String(page.id), typeof page.name === 'string' ? page.name : '']),
    );

    const candidates = [];
    for (const pageId of uniqueIds) {
        const base = baseById.get(pageId);
        const hasExplicitEvidence = base
            && (base.connectable === true || base.taskAvailability === 'PRESENT');
        if (hasExplicitEvidence || !grantAllowsPage(strictPageGrant, pageId)) {
            result.skipped += 1;
            continue;
        }
        candidates.push(pageId);
    }

    let nextIndex = 0;
    const worker = async () => {
        while (true) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= candidates.length) return;
            if (now() >= deadline) {
                result.budgetExhausted = true;
                continue;
            }
            const pageId = candidates[index];
            result.attempted += 1;
            let asset = null;
            try {
                // The existing mechanism validates ID match + non-empty token
                // and retains the credential in the server-only sink itself.
                asset = await provider.hydrateStrictGrantedPage(
                    pageId,
                    userToken,
                    pageCredentials,
                    diagnostics,
                    Math.max(1, deadline - now()),
                );
            } catch (_) {
                asset = null;
            }
            if (asset && String(asset.id) === pageId) {
                if (asset.connectable === true) {
                    result.assets.push({ ...asset, source: 'PORTFOLIO_DISCOVERY' });
                    result.succeeded += 1;
                } else {
                    result.unconnectable.push({
                        ...asset,
                        id: pageId,
                        name: typeof asset.name === 'string' ? asset.name : (candidateNames.get(pageId) || ''),
                        connectable: false,
                        reason: typeof asset.reason === 'string' ? asset.reason : 'AUTHORIZED_PAGE_HYDRATION_FAILED',
                        source: 'PORTFOLIO_DISCOVERY',
                    });
                    result.failed += 1;
                }
            } else {
                result.unconnectable.push({
                    id: pageId,
                    name: candidateNames.get(pageId) || '',
                    category: null,
                    pictureUrl: null,
                    tasks: [],
                    connectable: false,
                    reason: 'AUTHORIZED_PAGE_HYDRATION_FAILED',
                    eligibilitySource: 'GRANULAR_PERMISSIONS',
                    taskAvailability: 'UNAVAILABLE',
                    source: 'PORTFOLIO_DISCOVERY',
                });
                result.failed += 1;
            }
        }
    };
    await Promise.all(Array.from(
        { length: Math.min(PORTFOLIO_GRAPH_CONCURRENCY, candidates.length) },
        () => worker(),
    ));

    logger.info('metaPortfolioHydrationCompleted', {
        attempted: result.attempted,
        succeeded: result.succeeded,
        failed: result.failed,
        skipped: result.skipped,
        budgetExhausted: result.budgetExhausted,
    });
    return result;
}

module.exports = {
    LOGIN_CONFIG_ID_PATTERN,
    PORTFOLIO_DISCOVERY_REASON,
    PORTFOLIO_DISCOVERY_STATUS,
    PORTFOLIO_DISCOVERY_STATUS_REASONS,
    PORTFOLIO_MAX_BUSINESSES,
    PORTFOLIO_MAX_PAGES_PER_BUSINESS,
    PORTFOLIO_MAX_TOTAL_PAGES,
    PORTFOLIO_PAGE_SIZE,
    PORTFOLIO_MAX_TRANSIENT_RETRIES,
    PORTFOLIO_ELAPSED_BUDGET_MS,
    PORTFOLIO_GRAPH_CONCURRENCY,
    PORTFOLIO_RETRY_BACKOFF_MS,
    isPortfolioDiscoveryGateEnabled,
    isHistoryPreviewGateEnabled,
    isPagePostReferenceGateEnabled,
    isPagePostReferenceAvailable,
    isPortfolioDiscoveryAvailable,
    discoverPortfolioPages,
    hydratePortfolioOwnedPages,
};
