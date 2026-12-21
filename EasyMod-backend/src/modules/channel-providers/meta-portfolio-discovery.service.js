'use strict';

/**
 * M02 — Meta portfolio-path Page discovery gates (design
 * docs/meta-portfolio-onboarding-20261221/01-design.md §4).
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
 */

const config = require('../../config/config');

// Same fail-closed numeric pattern as LOGIN_CONFIG_ID_PATTERN in
// providers/MetaMessengerProvider.js — a malformed id never reaches the wire.
const LOGIN_CONFIG_ID_PATTERN = /^[0-9]{6,32}$/;

// Sanitized reasons this module may emit (§5.2.1 whitelist; the full enum is
// consumed by Task 4's discovery result shape).
const PORTFOLIO_DISCOVERY_REASON = Object.freeze({
    CONFIG_UNAVAILABLE: 'PORTFOLIO_CONFIG_UNAVAILABLE',
});

/** Raw gate helper — read the portfolio-discovery switch from config only. */
function isPortfolioDiscoveryGateEnabled() {
    return config.metaPortfolioDiscoveryEnabled === true;
}

/** Raw gate helper for the history-preview switch (no config dependency). */
function isHistoryPreviewGateEnabled() {
    return config.metaHistoryPreviewEnabled === true;
}

/**
 * Effective portfolio availability (design §4). Never returns the raw
 * configuration value.
 *
 * @returns {{ available: boolean, reason: string|null }}
 */
function isPortfolioDiscoveryAvailable() {
    if (!isPortfolioDiscoveryGateEnabled()) {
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

// Task 4 extends this module with discoverPortfolioPages() (bounded Graph
// traversal, §5.2) — keep this export shape additive, do not restructure.
module.exports = {
    LOGIN_CONFIG_ID_PATTERN,
    PORTFOLIO_DISCOVERY_REASON,
    isPortfolioDiscoveryGateEnabled,
    isHistoryPreviewGateEnabled,
    isPortfolioDiscoveryAvailable,
};
