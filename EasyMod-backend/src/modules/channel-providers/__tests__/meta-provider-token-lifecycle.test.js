'use strict';

/**
 * FU-4 — provider-evidenced Page token lifecycle probe (inspectPageTokenLifecycle).
 * debug_token is the ONLY supported way to learn a Page token's real expiry;
 * the probe must be read-only, never throw, and never invent a value.
 */

process.env.NODE_ENV = 'test';

const axios = require('axios');
jest.mock('axios');

const config = require('../../../config/config');
const MetaMessengerProvider = require('../providers/MetaMessengerProvider');

describe('inspectPageTokenLifecycle', () => {
    let provider;
    beforeEach(() => {
        jest.clearAllMocks();
        config.metaAppId = 'test-app-id';
        config.metaAppSecret = 'test-secret';
        provider = new MetaMessengerProvider();
    });

    test('absent token short-circuits without any Graph call', async () => {
        const outcome = await provider.inspectPageTokenLifecycle({ channel: { id: 'ch-1' } });
        expect(outcome).toEqual({ ok: false, valid: null, expiresAt: null, reason: 'NO_TOKEN' });
        expect(axios.get).not.toHaveBeenCalled();
    });

    test('reports the provider-supplied expiry as a Date', async () => {
        const epoch = Math.floor(Date.now() / 1000) + 3600;
        axios.get.mockResolvedValueOnce({ data: { data: { is_valid: true, expires_at: epoch } } });
        const outcome = await provider.inspectPageTokenLifecycle({
            channel: { id: 'ch-1', page_access_token_ct: 'page-token' },
        });
        expect(outcome.ok).toBe(true);
        expect(outcome.valid).toBe(true);
        expect(outcome.expiresAt).toBeInstanceOf(Date);
        expect(outcome.expiresAt.getTime()).toBe(epoch * 1000);
        const [url, request] = axios.get.mock.calls[0];
        expect(url).toContain('/debug_token');
        expect(request.params.input_token).toBe('page-token');
        expect(request.params.access_token).toBe('test-app-id|test-secret');
    });

    test('expires_at 0 is honored as NON-expiring (null), not fabricated', async () => {
        axios.get.mockResolvedValueOnce({ data: { data: { is_valid: true, expires_at: 0 } } });
        const outcome = await provider.inspectPageTokenLifecycle({
            channel: { id: 'ch-1', page_access_token_ct: 'page-token' },
        });
        expect(outcome).toMatchObject({ ok: true, valid: true, expiresAt: null });
    });

    test('Graph failure degrades to ok:false and never throws', async () => {
        axios.get.mockRejectedValueOnce({ response: { data: { error: { code: 190 } } } });
        const outcome = await provider.inspectPageTokenLifecycle({
            channel: { id: 'ch-1', page_access_token_ct: 'page-token' },
        });
        expect(outcome.ok).toBe(false);
        expect(outcome.reason).toBe('DEBUG_TOKEN_FAILED');
        expect(outcome.metaCode).toBe(190);
    });
});
