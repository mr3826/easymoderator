/**
 * meta-oauth.controller.test.js
 *
 * Verifies the canonical OAuth controller forwards req.body / req.user shape
 * correctly to the underlying oauthService and wraps the response in the
 * standard { success, data } envelope.
 *
 * These are pure contract tests — we mock the service layer so they don't
 * need a database, Redis, or live Meta credentials.
 */

'use strict';

process.env.NODE_ENV = 'test';

jest.mock('src/modules/channel-providers/meta-oauth.service', () => ({
    initiateOAuth: jest.fn(),
    handleCallback: jest.fn(),
    connectPage: jest.fn(),
}));

jest.mock('src/modules/channel-providers/meta-portfolio-discovery.service', () => ({
    isPortfolioDiscoveryAvailable: jest.fn(),
    isHistoryPreviewGateEnabled: jest.fn(),
    isPagePostReferenceAvailable: jest.fn(),
}));

const oauthService = require('src/modules/channel-providers/meta-oauth.service');
const portfolioDiscovery = require('src/modules/channel-providers/meta-portfolio-discovery.service');
const controller = require('src/modules/channel-providers/meta-oauth.controller');
const { serializeChannel } = require('../meta-channel.serializer');

function mkRes() {
    const res = {};
    res.json = jest.fn().mockReturnValue(res);
    res.status = jest.fn().mockReturnValue(res);
    return res;
}

beforeEach(() => jest.clearAllMocks());

describe('meta-oauth.controller', () => {
    describe('capabilities', () => {
        test('returns shop-scoped effective flags and never exposes the raw portfolio configuration', async () => {
            portfolioDiscovery.isPortfolioDiscoveryAvailable.mockResolvedValue({
                available: false,
                reason: 'PORTFOLIO_CONFIG_UNAVAILABLE',
            });
            portfolioDiscovery.isHistoryPreviewGateEnabled.mockReturnValue(true);
            portfolioDiscovery.isPagePostReferenceAvailable.mockResolvedValue(true);
            const res = mkRes();
            const next = jest.fn();

            await controller.capabilities({ user: { shopId: 'shop-allow' } }, res, next);

            expect(portfolioDiscovery.isPortfolioDiscoveryAvailable).toHaveBeenCalledWith('shop-allow');
            expect(portfolioDiscovery.isPagePostReferenceAvailable).toHaveBeenCalledWith('shop-allow');
            expect(res.json).toHaveBeenCalledWith({
                success: true,
                data: {
                    portfolioDiscoveryEnabled: false,
                    portfolioReason: 'PORTFOLIO_CONFIG_UNAVAILABLE',
                    historyPreviewEnabled: true,
                    pagePostReferenceEnabled: true,
                },
            });
            expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain('654321');
            expect(next).not.toHaveBeenCalled();
        });

        test('returns null portfolioReason when the portfolio gate is off', async () => {
            portfolioDiscovery.isPortfolioDiscoveryAvailable.mockResolvedValue({ available: false, reason: null });
            portfolioDiscovery.isHistoryPreviewGateEnabled.mockReturnValue(false);
            portfolioDiscovery.isPagePostReferenceAvailable.mockResolvedValue(false);
            const res = mkRes();

            await controller.capabilities({ user: { shopId: 'shop-other' } }, res, jest.fn());

            expect(portfolioDiscovery.isPortfolioDiscoveryAvailable).toHaveBeenCalledWith('shop-other');
            expect(portfolioDiscovery.isPagePostReferenceAvailable).toHaveBeenCalledWith('shop-other');
            expect(res.json).toHaveBeenCalledWith({
                success: true,
                data: {
                    portfolioDiscoveryEnabled: false,
                    portfolioReason: null,
                    historyPreviewEnabled: false,
                    pagePostReferenceEnabled: false,
                },
            });
        });

        test('forwards unexpected configuration failures to next()', async () => {
            const err = new Error('configuration unavailable');
            portfolioDiscovery.isPortfolioDiscoveryAvailable.mockRejectedValue(err);
            portfolioDiscovery.isPagePostReferenceAvailable.mockResolvedValue(false);
            const res = mkRes();
            const next = jest.fn();

            await controller.capabilities({ user: { shopId: 'shop-1' } }, res, next);

            expect(next).toHaveBeenCalledWith(err);
            expect(res.json).not.toHaveBeenCalled();
        });
    });

    describe('initiate', () => {
        test('forwards (userId, shopId, platform) and returns redirectUrl/state', async () => {
            oauthService.initiateOAuth.mockResolvedValue({ redirectUrl: 'https://x', state: 'st' });
            const req = { user: { userId: 'u1', shopId: 's1' }, body: { platform: 'facebook' } };
            const res = mkRes();
            const next = jest.fn();

            await controller.initiate(req, res, next);

            // M02 §5.1: connectionPath defaults to 'ordinary' for old clients.
            expect(oauthService.initiateOAuth).toHaveBeenCalledWith('u1', 's1', 'facebook', null, null, 'ordinary');
            expect(res.json).toHaveBeenCalledWith({
                success: true,
                data: { redirectUrl: 'https://x', state: 'st' },
            });
            expect(next).not.toHaveBeenCalled();
        });

        test('forwards errors to next()', async () => {
            const err = new Error('boom');
            oauthService.initiateOAuth.mockRejectedValue(err);
            const req = { user: { userId: 'u1', shopId: 's1' }, body: { platform: 'facebook' } };
            const res = mkRes();
            const next = jest.fn();

            await controller.initiate(req, res, next);

            expect(next).toHaveBeenCalledWith(err);
            expect(res.json).not.toHaveBeenCalled();
        });

        test('forwards the server request ID for canary correlation when middleware provides one', async () => {
            oauthService.initiateOAuth.mockResolvedValue({ redirectUrl: 'https://x', state: 'st' });
            const req = {
                requestId: 'init-request-1',
                user: { userId: 'u1', shopId: 's1' },
                body: { platform: 'facebook' },
            };
            const res = mkRes();
            const next = jest.fn();

            await controller.initiate(req, res, next);

            expect(oauthService.initiateOAuth).toHaveBeenCalledWith(
                'u1',
                's1',
                'facebook',
                null,
                'init-request-1',
                'ordinary',
            );
        });

        // M02 §5.1: the validated body's connectionPath is the ONLY consent
        // selector the browser controls; the server resolves the config ID.
        test('forwards connectionPath portfolio from the validated body', async () => {
            oauthService.initiateOAuth.mockResolvedValue({ redirectUrl: 'https://x', state: 'st' });
            const req = {
                user: { userId: 'u1', shopId: 's1' },
                body: { platform: 'facebook', connectionPath: 'portfolio' },
            };
            const res = mkRes();
            const next = jest.fn();

            await controller.initiate(req, res, next);

            expect(oauthService.initiateOAuth).toHaveBeenCalledWith('u1', 's1', 'facebook', null, null, 'portfolio');
            expect(next).not.toHaveBeenCalled();
        });

        test.each([
            ['FEATURE_DISABLED'],
            ['PORTFOLIO_CONFIG_UNAVAILABLE'],
        ])('surfaces the fail-closed 409 %s to the error middleware unchanged', async (code) => {
            const err = Object.assign(new Error('Portfolio connection is unavailable.'), { status: 409, code });
            oauthService.initiateOAuth.mockRejectedValue(err);
            const req = {
                user: { userId: 'u1', shopId: 's1' },
                body: { platform: 'facebook', connectionPath: 'portfolio' },
            };
            const res = mkRes();
            const next = jest.fn();

            await controller.initiate(req, res, next);

            expect(next).toHaveBeenCalledWith(err);
            expect(res.json).not.toHaveBeenCalled();
        });

    });

    // M02 §5.1 initiate body contract: optional connectionPath enum with an
    // ordinary default; every other unknown key (browser-supplied configId,
    // scope, tenant, token, provider URL, Graph version, the superseded `path`
    // field) is rejected by Joi's closed object schema.
    describe('initiate validator connectionPath (M02 §5.1)', () => {
        const { initiate } = require('../meta-oauth.validator');
        const validateBody = (body) => initiate.body.validate(body, { abortEarly: false });

        test('defaults connectionPath to ordinary when the field is absent (old clients)', () => {
            const { error, value } = validateBody({ platform: 'facebook' });
            expect(error).toBeUndefined();
            expect(value).toEqual({ platform: 'facebook', connectionPath: 'ordinary' });
        });

        test.each(['ordinary', 'portfolio'])('accepts connectionPath %s', (connectionPath) => {
            const { error, value } = validateBody({ platform: 'facebook', connectionPath });
            expect(error).toBeUndefined();
            expect(value.connectionPath).toBe(connectionPath);
        });

        test.each([
            ['the superseded brief value', 'standard'],
            ['wrong case', 'PORTFOLIO'],
            ['empty string', ''],
            ['a number', 1],
        ])('rejects connectionPath %s', (_label, connectionPath) => {
            const { error } = validateBody({ platform: 'facebook', connectionPath });
            expect(error).toBeDefined();
        });

        test.each([
            ['configId', '654321'],
            ['loginConfigId', '654321'],
            ['scope', 'business_management'],
            ['scopes', ['business_management']],
            ['tenant', 'evil-tenant'],
            ['token', 'evil-token'],
            ['redirectUri', 'https://evil.example/callback'],
            ['providerUrl', 'https://evil.example/dialog/oauth'],
            ['graphVersion', 'v1.0'],
            ['path', 'portfolio'],
        ])('rejects a browser-supplied %s field outright', (key, value) => {
            const { error } = validateBody({ platform: 'facebook', [key]: value });
            expect(error).toBeDefined();
            expect(error.details.some((detail) => detail.type === 'object.unknown')).toBe(true);
        });
    });

    describe('callback', () => {
        test('forwards (code, state, userId, shopId) and returns pages/tempToken', async () => {
            oauthService.handleCallback.mockResolvedValue({ pages: [{ id: 'P1' }], tempToken: 'tt' });
            const req = {
                user: { userId: 'u1', shopId: 's1' },
                body: { code: 'abcdefghij', state: 'x'.repeat(64) },
            };
            const res = mkRes();
            const next = jest.fn();

            await controller.callback(req, res, next);

            expect(oauthService.handleCallback).toHaveBeenCalledWith(
                'abcdefghij',
                'x'.repeat(64),
                'u1',
                's1'
            );
            expect(res.json).toHaveBeenCalledWith({
                success: true,
                data: { pages: [{ id: 'P1' }], tempToken: 'tt' },
            });

            const responseData = res.json.mock.calls[0][0].data;
            expect(JSON.stringify(responseData)).not.toMatch(/access_token|accessToken|pageAccessToken|page_access_token/);
            expect(responseData).not.toHaveProperty('token');
            expect(responseData).toHaveProperty('tempToken', 'tt');
        });

        test('forwards the server request ID for canary correlation when middleware provides one', async () => {
            oauthService.handleCallback.mockResolvedValue({ pages: [], tempToken: 'tt' });
            const req = {
                requestId: 'callback-request-1',
                user: { userId: 'u1', shopId: 's1' },
                body: { code: 'abcdefghij', state: 'x'.repeat(64) },
            };
            const res = mkRes();
            const next = jest.fn();

            await controller.callback(req, res, next);

            expect(oauthService.handleCallback).toHaveBeenCalledWith(
                'abcdefghij',
                'x'.repeat(64),
                'u1',
                's1',
                'callback-request-1',
            );
        });
    });

    describe('connectAsset', () => {
        test('forwards (assetId, displayName, tempToken, userId, shopId, platform) → connectPage', async () => {
            oauthService.connectPage.mockResolvedValue({
                id: 'ch-1',
                webhookWarning: null,
                webhookSubscribed: true,
                page_access_token_ct: 'page-secret-token',
                access_token: 'oauth-user-token',
                pageAccessToken: 'page-secret-alias',
            });
            const req = {
                user: { userId: 'u1', shopId: 's1' },
                body: {
                    assetId: 'PAGE_42',
                    displayName: 'My Page',
                    tempToken: 't'.repeat(64),
                    platform: 'facebook',
                },
            };
            const res = mkRes();
            const next = jest.fn();

            await controller.connectAsset(req, res, next);

            expect(oauthService.connectPage).toHaveBeenCalledWith(
                'PAGE_42',
                'My Page',
                't'.repeat(64),
                'u1',
                's1',
                'facebook'
            );
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
                success: true,
                data: expect.objectContaining({
                    id: 'ch-1',
                    webhookWarning: null,
                    webhookSubscribed: true,
                }),
            }));

            const responseData = res.json.mock.calls[0][0].data;
            expect(responseData).not.toHaveProperty('page_access_token_ct');
            expect(responseData).not.toHaveProperty('access_token');
            expect(responseData).not.toHaveProperty('pageAccessToken');
        });
    });

    test('the shared serializer excludes token and credential fields from toJSON output', () => {
        const serialized = serializeChannel({
            toJSON: () => ({
                id: 'channel-1',
                shop_id: 'shop-1',
                page_access_token_ct: 'secret-page-token',
                access_token: 'secret-oauth-token',
                credentials: { app_secret: 'secret' },
                settings: { purpose_label: 'Sales' },
            }),
        }, { webhookWarning: null });

        expect(serialized).toEqual(expect.objectContaining({
            id: 'channel-1',
            shopId: 'shop-1',
            purposeLabel: 'Sales',
            webhookWarning: null,
        }));
        expect(serialized).not.toHaveProperty('page_access_token_ct');
        expect(serialized).not.toHaveProperty('access_token');
        expect(serialized).not.toHaveProperty('credentials');
    });

    test('Meta settings PATCH rejects a foreign channel before the service mutation', async () => {
        const channelModel = { findByPk: jest.fn().mockResolvedValue({ id: 'channel-1', shop_id: 'shop-2' }) };
        const channelService = { updateSettings: jest.fn(), getSettings: jest.fn() };

        await jest.isolateModulesAsync(async () => {
            jest.doMock('../meta-channel.entity', () => channelModel);
            jest.doMock('../meta-channel.service', () => channelService);
            jest.doMock('../meta-channel-settings.entity', () => ({ findOne: jest.fn() }));
            jest.doMock('../meta-channel-consent-event.entity', () => ({ count: jest.fn(), findAll: jest.fn() }));
            jest.doMock('../provider.registry', () => ({ getProvider: jest.fn() }));

            const channelController = require('../meta-channel.controller');
            const next = jest.fn();
            await channelController.updateChannelSettings({
                params: { channelId: 'channel-1' },
                user: { shopId: 'shop-1' },
                body: { aiAutoReply: false },
            }, mkRes(), next);

            // API_CONTRACT §2 / ADR-0013: cross-shop is a 404 (never reveal another
            // shop's channel exists); rejection still precedes any service mutation.
            expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }));
            expect(channelService.updateSettings).not.toHaveBeenCalled();
        });
    });

    test('Meta settings GET omits deprecated Page AI fields and keeps supported settings', async () => {
        const channelModel = { findByPk: jest.fn().mockResolvedValue({ id: 'channel-1', shop_id: 'shop-1' }) };
        const channelService = {
            getSettings: jest.fn().mockResolvedValue({
                ai_auto_reply: false,
                automation_mode: 'AUTO',
                confidence_threshold_send: '0.80',
                confidence_threshold_suggest: '0.50',
                business_hours: { mon: { open: '09:00', close: '18:00' } },
                allow_order_creation: false,
                purpose_label: 'Sales',
            }),
        };

        await jest.isolateModulesAsync(async () => {
            jest.doMock('../meta-channel.entity', () => channelModel);
            jest.doMock('../meta-channel.service', () => channelService);
            jest.doMock('../meta-channel-settings.entity', () => ({}));
            jest.doMock('../meta-channel-consent-event.entity', () => ({}));
            jest.doMock('../provider.registry', () => ({ getProvider: jest.fn() }));

            const channelController = require('../meta-channel.controller');
            const res = mkRes();
            const next = jest.fn();

            await channelController.getSettings({
                params: { channelId: 'channel-1' },
                user: { shopId: 'shop-1' },
            }, res, next);

            expect(res.json).toHaveBeenCalledWith({
                success: true,
                data: expect.objectContaining({
                    confidenceThresholdSend: 0.8,
                    confidenceThresholdSuggest: 0.5,
                    businessHours: { mon: { open: '09:00', close: '18:00' } },
                    allowOrderCreation: false,
                    purposeLabel: 'Sales',
                    // ADR-0013 / API_CONTRACT §2 additive effective-config fields.
                    overrides: {},
                    effective: expect.objectContaining({
                        automation_mode: 'MANUAL',
                        confidence_threshold: 75,
                        greeting: expect.objectContaining({ enabled: true }),
                        business_hours: { mon: { open: '09:00', close: '18:00' } },
                        allow_order_creation: false,
                        purpose_label: 'Sales',
                    }),
                    // The display loader is unavailable in this isolated harness;
                    // it must degrade to the fail-closed source, never a send.
                    mode_source: 'fail_closed',
                    warnings: [],
                    emergency_stop: {
                        active: false, at: null, by: null, source: null, prior_mode: null,
                    },
                    billing_ai_active: false,
                    deprecated_fields: [
                        'confidenceThresholdSend',
                        'confidenceThresholdSuggest',
                    ],
                }),
            });
            // The deprecated Page-level automation fields stay omitted (the
            // intent of this test); only the dead legacy thresholds remain, and
            // they are explicitly marked deprecated.
            const payload = res.json.mock.calls[0][0].data;
            expect(payload).not.toHaveProperty('automationMode');
            expect(payload).not.toHaveProperty('aiAutoReply');
            expect(payload).not.toHaveProperty('automation_mode');
            expect(payload).not.toHaveProperty('ai_auto_reply');
            // The service call is tenant-scoped (ADR-0013 §2).
            expect(channelService.getSettings).toHaveBeenCalledWith('channel-1', { shopId: 'shop-1' });
            expect(next).not.toHaveBeenCalled();
        });
    });
});
