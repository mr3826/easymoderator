'use strict';

/**
 * M01 D-AUTH-04 (ADR-0016): WEB_SESSIONS_ENABLED gates ISSUANCE of
 * channel-aware web sessions only — acceptance of web-sid tokens is
 * unconditional in the middleware so rollback to this image keeps honoring
 * issued cookies. Same strict-'true'-plus-test-auto-on convention as the
 * ADR M-010 mobile write flags.
 */
const loadConfig = (env) => {
    jest.resetModules();
    const saved = {};
    for (const [key, value] of Object.entries(env)) {
        saved[key] = process.env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        return require('../config');
    } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

describe('WEB_SESSIONS_ENABLED flag', () => {
    it('defaults off outside tests and turns on only for the literal true', () => {
        const off = loadConfig({ NODE_ENV: 'development', WEB_SESSIONS_ENABLED: undefined });
        expect(off.webSessionsEnabled).toBe(false);

        ['1', 'TRUE', 'yes', ''].forEach((value) => {
            expect(loadConfig({ NODE_ENV: 'development', WEB_SESSIONS_ENABLED: value }).webSessionsEnabled).toBe(false);
        });

        expect(loadConfig({ NODE_ENV: 'development', WEB_SESSIONS_ENABLED: 'true' }).webSessionsEnabled).toBe(true);
    });

    it('is auto-on under NODE_ENV=test like the mobile write flags', () => {
        expect(loadConfig({ NODE_ENV: 'test', WEB_SESSIONS_ENABLED: undefined }).webSessionsEnabled).toBe(true);
    });
});
