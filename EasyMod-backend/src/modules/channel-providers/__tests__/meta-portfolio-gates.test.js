'use strict';

/**
 * M02 Task 2 — portfolio-discovery gates + portfolio login configuration.
 *
 * Pins the design §4 contract (docs/meta-portfolio-onboarding-20261221/01-design.md):
 *   - both gate flags default OFF at config load and at every render site
 *     (.env.example, render-production-env.js, BOTH ci-cd.yml default blocks);
 *   - isPortfolioDiscoveryAvailable() effective-availability truth table
 *     (gate AND present AND 6–32-digit AND distinct from the standard config),
 *     with the sanitized reason PORTFOLIO_CONFIG_UNAVAILABLE — never the raw
 *     config value;
 *   - the production baseline still boots with ZERO new required secrets
 *     (CORE_REQUIRED unchanged for these vars).
 *
 * All configuration IDs here are fictitious.
 */

const fs = require('fs');
const path = require('path');

const ENV_KEYS = [
    'META_PORTFOLIO_DISCOVERY_ENABLED',
    'META_HISTORY_PREVIEW_ENABLED',
    'META_LOGIN_CONFIG_ID_PORTFOLIO',
    'META_LOGIN_CONFIG_ID',
];

const CONFIG_UNAVAILABLE = 'PORTFOLIO_CONFIG_UNAVAILABLE';

const envExamplePath = path.resolve(__dirname, '../../../../.env.example');
const rendererPath = path.resolve(__dirname, '../../../../scripts/render-production-env.js');
const workflowPath = path.resolve(__dirname, '../../../../../.github/workflows/ci-cd.yml');

function loadFresh(env = {}) {
    jest.resetModules();
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, env);
    // eslint-disable-next-line global-require
    const service = require('../meta-portfolio-discovery.service');
    // eslint-disable-next-line global-require
    const config = require('../../../config/config');
    return { service, config };
}

afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
});

describe('M02 gate config defaults (fail-closed)', () => {
    test('both flags are false and the portfolio config id is null when env is absent', () => {
        const { config } = loadFresh();
        expect(config.metaPortfolioDiscoveryEnabled).toBe(false);
        expect(config.metaHistoryPreviewEnabled).toBe(false);
        expect(config.metaPagePostReferenceEnabled).toBe(false);
        expect(config.metaLoginConfigIdPortfolio).toBeNull();
    });

    test('anything other than the literal string "true" stays off (Pattern A)', () => {
        const { config } = loadFresh({
            META_PORTFOLIO_DISCOVERY_ENABLED: 'TRUE',
            META_HISTORY_PREVIEW_ENABLED: '1',
            META_PAGE_POST_REFERENCE_ENABLED: 'TRUE',
            META_LOGIN_CONFIG_ID_PORTFOLIO: '',
        });
        expect(config.metaPortfolioDiscoveryEnabled).toBe(false);
        expect(config.metaHistoryPreviewEnabled).toBe(false);
        expect(config.metaPagePostReferenceEnabled).toBe(false);
        expect(config.metaLoginConfigIdPortfolio).toBeNull();
    });

    test('exact "true" values and the portfolio id are read through', () => {
        const { config } = loadFresh({
            META_PORTFOLIO_DISCOVERY_ENABLED: 'true',
            META_HISTORY_PREVIEW_ENABLED: 'true',
            META_PAGE_POST_REFERENCE_ENABLED: 'true',
            META_LOGIN_CONFIG_ID_PORTFOLIO: '123456',
            META_LOGIN_CONFIG_ID: '999999999999',
        });
        expect(config.metaPortfolioDiscoveryEnabled).toBe(true);
        expect(config.metaHistoryPreviewEnabled).toBe(true);
        expect(config.metaPagePostReferenceEnabled).toBe(true);
        expect(config.metaLoginConfigIdPortfolio).toBe('123456');
    });
});

describe('isPortfolioDiscoveryAvailable() — effective availability (design §4)', () => {
    test('gate OFF ⇒ { available:false, reason:null } regardless of config state', () => {
        for (const portfolio of [undefined, '', '123456', 'not-an-id']) {
            const { service } = loadFresh({
                META_PORTFOLIO_DISCOVERY_ENABLED: 'false',
                META_LOGIN_CONFIG_ID: '999999999999',
                ...(portfolio === undefined ? {} : { META_LOGIN_CONFIG_ID_PORTFOLIO: portfolio }),
            });
            expect(service.isPortfolioDiscoveryAvailable()).toEqual({ available: false, reason: null });
        }
    });

    test('gate ON + valid portfolio id distinct from the standard id ⇒ available', () => {
        const { service } = loadFresh({
            META_PORTFOLIO_DISCOVERY_ENABLED: 'true',
            META_LOGIN_CONFIG_ID: '999999999999',
            META_LOGIN_CONFIG_ID_PORTFOLIO: '123456',
        });
        expect(service.isPortfolioDiscoveryAvailable()).toEqual({ available: true, reason: null });
    });

    test('gate ON + portfolio id missing ⇒ unavailable, sanitized reason', () => {
        const { service } = loadFresh({
            META_PORTFOLIO_DISCOVERY_ENABLED: 'true',
            META_LOGIN_CONFIG_ID: '999999999999',
        });
        expect(service.isPortfolioDiscoveryAvailable()).toEqual({
            available: false,
            reason: CONFIG_UNAVAILABLE,
        });
    });

    test('gate ON + portfolio id fails the 6–32-digit pattern ⇒ unavailable (never echoed back)', () => {
        for (const invalid of ['12345', '123456789012345678901234567890123', '12a456', '-123456', ' 123456']) {
            const { service } = loadFresh({
                META_PORTFOLIO_DISCOVERY_ENABLED: 'true',
                META_LOGIN_CONFIG_ID: '999999999999',
                META_LOGIN_CONFIG_ID_PORTFOLIO: invalid,
            });
            const result = service.isPortfolioDiscoveryAvailable();
            expect(result).toEqual({ available: false, reason: CONFIG_UNAVAILABLE });
            expect(JSON.stringify(result)).not.toContain(invalid.trim());
        }
    });

    test('gate ON + portfolio id identical to the standard id ⇒ unavailable (distinct-config required)', () => {
        const { service } = loadFresh({
            META_PORTFOLIO_DISCOVERY_ENABLED: 'true',
            META_LOGIN_CONFIG_ID: '123456',
            META_LOGIN_CONFIG_ID_PORTFOLIO: '123456',
        });
        expect(service.isPortfolioDiscoveryAvailable()).toEqual({
            available: false,
            reason: CONFIG_UNAVAILABLE,
        });
    });

    test('reason is always from the §5.2.1 REASON whitelist (sanitized enum shape)', () => {
        const { service } = loadFresh({ META_PORTFOLIO_DISCOVERY_ENABLED: 'true' });
        const { reason } = service.isPortfolioDiscoveryAvailable();
        expect(reason).toMatch(/^[A-Z][A-Z0-9_]{3,63}$/);
    });

    test('history preview gate is raw config (no portfolio-config dependency)', () => {
        const off = loadFresh({ META_HISTORY_PREVIEW_ENABLED: 'false' });
        expect(off.service.isHistoryPreviewGateEnabled()).toBe(false);
        const on = loadFresh({ META_HISTORY_PREVIEW_ENABLED: 'true' });
        expect(on.service.isHistoryPreviewGateEnabled()).toBe(true);
    });

    test('page post reference gate is raw config, default off (no portfolio-config dependency)', () => {
        const off = loadFresh({ META_PAGE_POST_REFERENCE_ENABLED: 'false' });
        expect(off.service.isPagePostReferenceGateEnabled()).toBe(false);
        const on = loadFresh({ META_PAGE_POST_REFERENCE_ENABLED: 'true' });
        expect(on.service.isPagePostReferenceGateEnabled()).toBe(true);
    });
});

describe('render sites default every new knob OFF / empty', () => {
    test('.env.example ships all gates false and documents the portfolio id', () => {
        const text = fs.readFileSync(envExamplePath, 'utf8');
        expect(text).toMatch(/^META_PORTFOLIO_DISCOVERY_ENABLED=false$/m);
        expect(text).toMatch(/^META_HISTORY_PREVIEW_ENABLED=false$/m);
        expect(text).toMatch(/^META_PAGE_POST_REFERENCE_ENABLED=false$/m);
        expect(text).toMatch(/^#?\s*META_LOGIN_CONFIG_ID_PORTFOLIO=/m);
    });

    test('render-production-env.js defaults the flags to "false" and the id to empty', () => {
        const text = fs.readFileSync(rendererPath, 'utf8');
        expect(text).toMatch(/META_PORTFOLIO_DISCOVERY_ENABLED:\s*source\.META_PORTFOLIO_DISCOVERY_ENABLED \|\| 'false'/);
        expect(text).toMatch(/META_HISTORY_PREVIEW_ENABLED:\s*source\.META_HISTORY_PREVIEW_ENABLED \|\| 'false'/);
        expect(text).toMatch(/META_PAGE_POST_REFERENCE_ENABLED:\s*source\.META_PAGE_POST_REFERENCE_ENABLED \|\| 'false'/);
        expect(text).toMatch(/META_LOGIN_CONFIG_ID_PORTFOLIO:\s*source\.META_LOGIN_CONFIG_ID_PORTFOLIO \|\| ''/);
    });

    test('both ci-cd.yml default blocks render each gate from vars with an explicit false fallback', () => {
        const text = fs.readFileSync(workflowPath, 'utf8');
        const discoveryLines = text.match(/META_PORTFOLIO_DISCOVERY_ENABLED: \$\{\{ vars\.META_PORTFOLIO_DISCOVERY_ENABLED \|\| 'false' \}\}/g) || [];
        const historyLines = text.match(/META_HISTORY_PREVIEW_ENABLED: \$\{\{ vars\.META_HISTORY_PREVIEW_ENABLED \|\| 'false' \}\}/g) || [];
        const pagePostLines = text.match(/META_PAGE_POST_REFERENCE_ENABLED: \$\{\{ vars\.META_PAGE_POST_REFERENCE_ENABLED \|\| 'false' \}\}/g) || [];
        const portfolioIdLines = text.match(/META_LOGIN_CONFIG_ID_PORTFOLIO: \$\{\{ vars\.META_LOGIN_CONFIG_ID_PORTFOLIO( \|\| '')? \}\}/g) || [];
        // The workflow has exactly two backend-env render blocks (release + deploy).
        expect(discoveryLines).toHaveLength(2);
        expect(historyLines).toHaveLength(2);
        expect(pagePostLines).toHaveLength(2);
        expect(portfolioIdLines).toHaveLength(2);
    });
});

describe('production baseline requires no new secrets (mission §9.2)', () => {
    test('CORE_REQUIRED does not grow for the M02 vars', () => {
        // eslint-disable-next-line global-require
        const { _private } = require('../../../config/production-config.validator');
        expect(_private.CORE_REQUIRED).not.toContain('META_PORTFOLIO_DISCOVERY_ENABLED');
        expect(_private.CORE_REQUIRED).not.toContain('META_HISTORY_PREVIEW_ENABLED');
        expect(_private.CORE_REQUIRED).not.toContain('META_PAGE_POST_REFERENCE_ENABLED');
        expect(_private.CORE_REQUIRED).not.toContain('META_LOGIN_CONFIG_ID_PORTFOLIO');
    });

    test('the validator source never mentions the new env names', () => {
        const text = fs.readFileSync(path.resolve(__dirname, '../../../config/production-config.validator.js'), 'utf8');
        expect(text).not.toContain('META_PORTFOLIO_DISCOVERY_ENABLED');
        expect(text).not.toContain('META_HISTORY_PREVIEW_ENABLED');
        expect(text).not.toContain('META_PAGE_POST_REFERENCE_ENABLED');
        expect(text).not.toContain('META_LOGIN_CONFIG_ID_PORTFOLIO');
    });
});
