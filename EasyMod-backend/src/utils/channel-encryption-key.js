'use strict';

/**
 * channel-encryption-key.js
 *
 * Single authority for the CHANNEL_ENCRYPTION_KEY contract shared by every
 * channel cipher (webhook payload, Meta token, storefront receipt). Extracted
 * by M12 review F12 so a derivation/rotation fix lands in ONE place: a fix
 * applied to only one copy would make stored ciphertext undecryptable and
 * silently break replay.
 *
 * Key derivation: raw 32 bytes when the value is 64-hex, otherwise SHA-256 of
 * the string. Rotation: CHANNEL_ENCRYPTION_KEY_PREVIOUS is a comma list of
 * prior keys tried on decrypt (new writes always use the primary). Results are
 * cached keyed on the combined env string so a rotation is observed without a
 * restart. Each cipher keeps its own AAD for domain separation.
 */

const crypto = require('crypto');

let _cachedKeys = null;
let _cachedKeyEnv = null;

function deriveKey(raw) {
    return /^[a-f0-9]{64}$/i.test(raw)
        ? Buffer.from(raw, 'hex')
        : crypto.createHash('sha256').update(raw).digest();
}

function getKeys() {
    const primary = process.env.CHANNEL_ENCRYPTION_KEY;
    if (!primary) throw new Error('CHANNEL_ENCRYPTION_KEY is not set');
    const previous = String(process.env.CHANNEL_ENCRYPTION_KEY_PREVIOUS || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
    const envValue = [primary, ...previous].join(',');
    if (_cachedKeys && envValue === _cachedKeyEnv) return _cachedKeys;
    _cachedKeys = [...new Set([primary, ...previous])].map(deriveKey);
    _cachedKeyEnv = envValue;
    return _cachedKeys;
}

module.exports = { deriveKey, getKeys };