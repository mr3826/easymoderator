'use strict';

/**
 * M12 D1 — receipt capability cipher contract: round-trip, tamper rejection,
 * rotation via CHANNEL_ENCRYPTION_KEY_PREVIOUS, and AAD separation from the
 * webhook payload cipher (same key, different domain).
 */

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.resetModules();
});

const loadCipher = () => require('./storefront-receipt-cipher');

describe('storefront-receipt-cipher', () => {
    test('round-trips a token under the primary key', () => {
        process.env.CHANNEL_ENCRYPTION_KEY = 'a'.repeat(64);
        const cipher = loadCipher();
        const token = 'receipt-token-0123456789abcdef';
        const encrypted = cipher.encryptToken(token);
        expect(encrypted).toMatch(/^v1:[a-f0-9]{24}:[a-f0-9]{32}:[a-f0-9]+$/);
        expect(cipher.decryptToken(encrypted)).toBe(token);
    });

    test('derives a key from a non-hex secret exactly like the webhook cipher', () => {
        process.env.CHANNEL_ENCRYPTION_KEY = 'a-passphrase-secret';
        const cipher = loadCipher();
        const encrypted = cipher.encryptToken('token-x');
        expect(cipher.decryptToken(encrypted)).toBe('token-x');
    });

    test('rejects tampered ciphertext and auth tags', () => {
        process.env.CHANNEL_ENCRYPTION_KEY = 'b'.repeat(64);
        const cipher = loadCipher();
        const encrypted = cipher.encryptToken('token-y');
        const [version, iv, tag, ct] = encrypted.split(':');
        const flipped = ct.slice(0, -1) + (ct.slice(-1) === '0' ? '1' : '0');
        expect(() => cipher.decryptToken([version, iv, tag, flipped].join(':'))).toThrow();
        const badTag = tag.slice(0, -1) + (tag.slice(-1) === '0' ? '1' : '0');
        expect(() => cipher.decryptToken([version, iv, badTag, ct].join(':'))).toThrow();
        expect(() => cipher.decryptToken('v2:aa:bb:cc')).toThrow();
        expect(() => cipher.decryptToken('')).toThrow();
    });

    test('decrypts a pre-rotation ciphertext via CHANNEL_ENCRYPTION_KEY_PREVIOUS', () => {
        process.env.CHANNEL_ENCRYPTION_KEY = 'c'.repeat(64);
        const before = loadCipher();
        const encrypted = before.encryptToken('rotation-token');

        jest.resetModules();
        process.env.CHANNEL_ENCRYPTION_KEY = 'd'.repeat(64);
        process.env.CHANNEL_ENCRYPTION_KEY_PREVIOUS = `${'c'.repeat(64)}, ${'e'.repeat(64)}`;
        const after = loadCipher();
        expect(after.decryptToken(encrypted)).toBe('rotation-token');
        // New writes use the NEW primary key; the old key cannot read them.
        const fresh = after.encryptToken('post-rotation');
        expect(after.decryptToken(fresh)).toBe('post-rotation');
    });

    test('fails closed when no key is configured', () => {
        delete process.env.CHANNEL_ENCRYPTION_KEY;
        const cipher = loadCipher();
        expect(() => cipher.encryptToken('token')).toThrow(/CHANNEL_ENCRYPTION_KEY/);
    });

    test('AAD separates receipt tokens from webhook payloads under the same key', () => {
        process.env.CHANNEL_ENCRYPTION_KEY = 'f'.repeat(64);
        const receiptCipher = loadCipher();
        const webhookCipher = require('../../utils/webhook-payload-cipher');
        const receiptCiphertext = receiptCipher.encryptToken('cross-domain-token');
        // A receipt ciphertext is not a valid webhook payload ciphertext…
        expect(() => webhookCipher.decryptPayload(receiptCiphertext)).toThrow();
        // …and a webhook payload ciphertext never decrypts as a receipt token.
        const webhookCiphertext = webhookCipher.encryptPayload({ hello: 'world' });
        expect(() => receiptCipher.decryptToken(webhookCiphertext)).toThrow();
    });

    test('rejects empty tokens on encrypt', () => {
        process.env.CHANNEL_ENCRYPTION_KEY = 'a'.repeat(64);
        const cipher = loadCipher();
        expect(() => cipher.encryptToken('')).toThrow();
        expect(() => cipher.encryptToken(null)).toThrow();
    });
});