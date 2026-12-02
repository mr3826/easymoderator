'use strict';

/**
 * P0 merchant-activation fixes (2026-12-01) — each test pins one
 * evidence-backed correction from the Meta activation mission:
 *  FU-MD-01  sanitized Graph message/fbtrace captured UNGATED (code only before)
 *  FU-MD-02  inconclusive strict probe preserves base; token-invalid still fails closed
 *  FU-MD-04  accurate DISCOVERY_FAILURE_REASON + NOT_ATTEMPTED vs 0 conflation
 *  token ceiling: token_expires_at populated from the long-lived user token
 */

const axios = require('axios');
const config = require('../../../config/config');

jest.mock('axios');

const MetaMessengerProvider = require('../providers/MetaMessengerProvider');
const MetaPortfolioMessengerProvider = require('../providers/MetaPortfolioMessengerProvider');
const { graphErrorSummary, sanitizeGraphMessage } = require('../meta-discovery-canary');

function debugToken(messagingIds, metadataIds = messagingIds, showListIds = messagingIds) {
    const entry = (scope, ids) => ({ scope, ...(ids === undefined ? {} : { target_ids: ids }) });
    return {
        data: {
            data: {
                is_valid: true,
                app_id: 'test-app-id',
                scopes: ['pages_show_list', 'pages_messaging', 'pages_manage_metadata'],
                granular_scopes: [
                    entry('pages_messaging', messagingIds),
                    entry('pages_manage_metadata', metadataIds),
                    entry('pages_show_list', showListIds),
                ],
            },
        },
    };
}

function graphHttpError({ status = 400, code = 100, subcode, message, fbtrace } = {}) {
    const error = new Error(message || 'Graph request failed');
    error.response = {
        status,
        data: { error: { code, ...(subcode ? { error_subcode: subcode } : {}), message } },
        headers: fbtrace ? { fbtrace_id: fbtrace } : {},
    };
    return error;
}

describe('sanitizeGraphMessage + graphErrorSummary (FU-MD-01 safety)', () => {
    test('strips credential query params and exact secret values', () => {
        const userToken = 'USER_TOK_abcdefghij';
        const encoded = encodeURIComponent(userToken);
        const message = `Unsupported get request. Please read the Graph API docs at https://graph.facebook.com/me/accounts?access_token=${userToken}&appsecret_proof=deadbeef and (token ${encoded})`;
        const sanitized = sanitizeGraphMessage(message, [userToken]);
        expect(sanitized).not.toContain(userToken);
        expect(sanitized).not.toContain(encoded);
        expect(sanitized).not.toContain('deadbeef');
        expect(sanitized).toContain('[REDACTED]');
    });

    test('length-caps and collapses whitespace; null stays null', () => {
        expect(sanitizeGraphMessage('   ')).toBeNull();
        expect(sanitizeGraphMessage('x'.repeat(5000), ['secretsecret'])).toHaveLength(400);
    });

    test('summary carries metaMsg + fbtraceId from the response (never the raw object)', () => {
        const summary = graphErrorSummary(
            graphHttpError({ status: 400, code: 100, message: 'Unsupported get request', fbtrace: 'AXYZtrace123' }),
            [],
        );
        expect(summary).toEqual({
            httpStatus: 400,
            metaCode: 100,
            metaSubcode: null,
            metaMsg: 'Unsupported get request',
            fbtraceId: 'AXYZtrace123',
        });
    });
});

describe('MetaMessengerProvider discovery truth (FU-MD-01/04)', () => {
    let provider;
    let warnSpy;

    beforeEach(() => {
        process.env.META_APP_ID = 'test-app-id';
        process.env.META_APP_SECRET = 'test-app-secret';
        config.metaAppId = 'test-app-id';
        config.metaAppSecret = 'test-app-secret';
        provider = new MetaMessengerProvider();
        warnSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetAllMocks();
    });

    function loggedEvents(name) {
        return warnSpy.mock.calls
            .map(([line]) => { try { return JSON.parse(line); } catch { return null; } })
            .filter((entry) => entry && entry.message === name);
    }

    test('grant-gated early return distinguishes NOT_ATTEMPTED from zero pages', async () => {
        const discoveryMeta = {};
        axios.get.mockResolvedValueOnce(debugToken(undefined, undefined, []));

        await expect(
            provider.listManagedAssets({
                userToken: 'user-token',
                pageCredentials: {},
                discoveryMeta,
            }),
        ).resolves.toEqual([]);

        expect(discoveryMeta.meAccountsAttempted).toBe(false);
        expect(discoveryMeta.failureReason).toBe('SHOW_LIST_PERMISSION_MISSING_OR_AMBIGUOUS');
        expect(loggedEvents('metaAssetsListed')[0].ME_ACCOUNTS_PAGE_COUNT).toBeNull();
    });

    test('EXPLICIT grant, zero /me/accounts rows, rejected id-read reports GRANTED_PAGE_NOT_PERSONALLY_ACCESSIBLE (2026-11-28 + Niloy 2026-12-02 shape)', async () => {
        const discoveryMeta = {};
        axios.get
            .mockResolvedValueOnce(debugToken(['9007199254740993']))
            .mockResolvedValueOnce({ data: { data: [], paging: {} } })
            .mockRejectedValueOnce(graphHttpError({
                status: 400,
                code: 100,
                message: 'Unsupported get request. Please read the Page API documentation.',
                fbtrace: 'APhYtrace',
            }));

        await expect(
            provider.listManagedAssets({
                userToken: 'user-token',
                pageCredentials: {},
                discoveryMeta,
            }),
        ).resolves.toEqual([]);

        // Zero listed Pages while an EXPLICIT target exists is a person-task
        // gap (docs: app User must own/perform a Task on the Page), not a
        // hydration retry failure — the more precise reason must win while the
        // sanitized #100 capture stays in the log.
        expect(discoveryMeta.failureReason).toBe('GRANTED_PAGE_NOT_PERSONALLY_ACCESSIBLE');
        expect(discoveryMeta.meAccountsPageCount).toBe(0);
        const [hydrationWarn] = loggedEvents('metaPageHydrationFailed');
        expect(hydrationWarn).toMatchObject({
            pageId: '9007199254740993',
            stage: 'RICH',
            metaCode: 100,
            metaMsg: 'Unsupported get request. Please read the Page API documentation.',
            fbtraceId: 'APhYtrace',
        });
    });

    test('listed rows entirely outside the grant with NO failing target read reports the scope reason, not a token problem', async () => {
        const discoveryMeta = {};
        // EXPLICIT grant targets 111; /me/accounts lists 222 WITH a token but
        // out of grant scope. 111 is listed (with token) so it is NOT
        // re-hydrated → hydration not attempted → distinct from read-refused.
        axios.get
            .mockResolvedValueOnce(debugToken(['111']))
            .mockResolvedValueOnce({
                data: {
                    data: [
                        { id: '111', name: 'Granted', access_token: 'tok-111', tasks: ['MESSAGING', 'MANAGE'] },
                        { id: '222', name: 'Other', access_token: 'tok-222', tasks: ['MESSAGING', 'MANAGE'] },
                    ],
                    paging: {},
                },
            });

        const result = await provider.listManagedAssets({
            userToken: 'user-token',
            pageCredentials: {},
            discoveryMeta,
        });

        // 111 is in scope with a token → connected. Reason null (usable page).
        expect(result.map((p) => p.id)).toEqual(['111']);
        expect(discoveryMeta.failureReason).toBeNull();
        expect(discoveryMeta.grantedListedPageCount).toBe(1);
    });

    test('listed rows outside scope whose granted target read FAILS reports read-refused, not a login-blaming scope label (A5-F4)', async () => {
        const discoveryMeta = {};
        axios.get
            .mockResolvedValueOnce(debugToken(['9007199254740994']))
            .mockResolvedValueOnce({
                data: { data: [{ id: '222', name: 'Other', access_token: 'tok-222', tasks: ['MESSAGING', 'MANAGE'] }], paging: {} },
            })
            .mockRejectedValueOnce(graphHttpError({ status: 400, code: 100 }));

        await expect(
            provider.listManagedAssets({ userToken: 'user-token', pageCredentials: {}, discoveryMeta }),
        ).resolves.toEqual([]);

        expect(discoveryMeta.failureReason).toBe('AUTHORIZED_PAGE_HYDRATION_FAILED');
    });
});

describe('MetaPortfolioMessengerProvider base preservation (FU-MD-02)', () => {
    let provider;
    let baseListSpy;

    beforeEach(() => {
        process.env.META_APP_ID = 'test-app-id';
        process.env.META_APP_SECRET = 'test-app-secret';
        config.metaAppId = 'test-app-id';
        config.metaAppSecret = 'test-app-secret';
        provider = new MetaPortfolioMessengerProvider();
        baseListSpy = jest.spyOn(MetaMessengerProvider.prototype, 'listManagedAssets');
        jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetAllMocks();
    });

    test('preserves base Pages when the redundant strict probe fails with a non-auth 4xx', async () => {
        const basePage = { id: 'P_DIRECT', name: 'Direct Page', connectable: true, tasks: ['MESSAGING', 'MANAGE'] };
        baseListSpy.mockResolvedValue([basePage]);
        axios.get.mockRejectedValueOnce(graphHttpError({ status: 400, code: 100 }));

        await expect(provider.listManagedAssets({ userToken: 'user-token' })).resolves.toEqual([basePage]);
    });

    test('preserves base Pages when the probe answers 200 with an ambiguous grant shape', async () => {
        const basePage = { id: 'P_DIRECT', name: 'Direct Page', connectable: true, tasks: ['MESSAGING', 'MANAGE'] };
        baseListSpy.mockResolvedValue([basePage]);
        // target_ids present but EMPTY → UNKNOWN (never ALL) — must not wipe base.
        axios.get.mockResolvedValueOnce(debugToken([]));

        await expect(provider.listManagedAssets({ userToken: 'user-token' })).resolves.toEqual([basePage]);
    });

    test('still fails closed when the strict probe reports the token itself invalid (190/463)', async () => {
        baseListSpy.mockResolvedValue([
            { id: 'P_DIRECT', name: 'Direct Page', connectable: true, tasks: ['MESSAGING', 'MANAGE'] },
        ]);
        axios.get.mockRejectedValueOnce(graphHttpError({ status: 400, code: 190, subcode: 463 }));

        await expect(provider.listManagedAssets({ userToken: 'user-token' })).resolves.toEqual([]);
    });

    test('fails closed when the strict probe answers 200 with data.is_valid:false (revoked token, no throw) (A5-F3)', async () => {
        baseListSpy.mockResolvedValue([
            { id: 'P_DIRECT', name: 'Direct Page', connectable: true, tasks: ['MESSAGING', 'MANAGE'] },
        ]);
        axios.get.mockResolvedValueOnce({
            data: { data: { is_valid: false, app_id: 'test-app-id' } },
        });

        await expect(provider.listManagedAssets({ userToken: 'user-token' })).resolves.toEqual([]);
    });
});
