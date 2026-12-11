'use strict';

/**
 * storefront-receipt-cipher.js
 *
 * AES-256-GCM encrypt/decrypt for the receipt capability token stored on a
 * committed storefront order (M12 D1, SF-01/SF-13).
 *
 * The token is a random per-order capability. Only SHA-256(token) is indexed
 * for lookup; this ciphertext is what lets an idempotent replay return the
 * ORIGINAL token — even after key rotation — instead of deriving a new one
 * that no longer matches the stored hash.
 *
 * Format:  v1:<iv_hex>:<authTag_hex>:<ciphertext_hex>
 *
 * Key derivation matches webhook-payload-cipher.js / meta-token-cipher.js
 * (CHANNEL_ENCRYPTION_KEY, raw when 64-hex, SHA-256 of the string otherwise,
 * rotation via CHANNEL_ENCRYPTION_KEY_PREVIOUS) so operators have one key to
 * manage, but the AAD differs so a receipt ciphertext can never be replayed
 * as a webhook payload or Meta token ciphertext, or vice versa.
 */

const crypto = require('crypto');
const { getKeys } = require('../../utils/channel-encryption-key');

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const AAD = Buffer.from('storefront-receipt-token');

/**
 * @param {string} token the plaintext receipt capability token.
 * @returns {string} "v1:iv:authTag:ct"
 */
function encryptToken(token) {
    if (typeof token !== 'string' || !token) {
        throw new Error('storefront-receipt-cipher: token must be a non-empty string');
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGORITHM, getKeys()[0], iv);
    cipher.setAAD(AAD);
    let encrypted = cipher.update(token, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    return [VERSION, iv.toString('hex'), cipher.getAuthTag().toString('hex'), encrypted].join(':');
}

/**
 * @param {string} ciphertext
 * @returns {string} the original token
 * @throws on tampering, wrong key, or malformed input
 */
function decryptToken(ciphertext) {
    if (typeof ciphertext !== 'string' || !ciphertext) {
        throw new Error('storefront-receipt-cipher: ciphertext must be a non-empty string');
    }
    const parts = ciphertext.split(':');
    if (parts.length !== 4 || parts[0] !== VERSION) {
        throw new Error('storefront-receipt-cipher: unrecognised ciphertext format');
    }
    const [, ivHex, authTagHex, encryptedHex] = parts;
    let lastError = null;
    for (const key of getKeys()) {
        try {
            const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
            decipher.setAAD(AAD);
            decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
            let plaintext = decipher.update(encryptedHex, 'hex', 'utf8');
            plaintext += decipher.final('utf8');
            return plaintext;
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError || new Error('storefront-receipt-cipher: unable to decrypt token');
}

module.exports = { encryptToken, decryptToken, VERSION };