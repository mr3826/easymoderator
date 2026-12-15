'use strict';

/**
 * M12 Storefront Excellence (SF-01/SF-13) — receipt capability ciphertext.
 *
 * Receipt tokens become random per-COMMITTED-order capabilities instead of a
 * deterministic HMAC of the checkout payload. Two deliberate repeat purchases
 * with identical payloads therefore get DISTINCT receipt links (the old
 * derivation collided on the token_hash UNIQUE index and silently returned a
 * link to the FIRST order), and a replay returns the ORIGINAL token even after
 * secret rotation because the token is recoverable from this column.
 *
 * Additive only: token_encrypted holds the AES-256-GCM ciphertext of the token
 * (storefront-receipt-cipher, CHANNEL_ENCRYPTION_KEY + _PREVIOUS rotation, AAD
 * "storefront-receipt-token"). Legacy rows keep NULL here and stay resolvable
 * forever via their existing token_hash; their replay path re-derives the
 * legacy payload-HMAC token and verifies it against the stored hash.
 *
 * down() is a deliberate NO-OP (review F6): dropping the column would destroy
 * the only ciphertext copy of M12-window receipt tokens and break their replay
 * after an app rollback. The additive column is harmless to retain; prefer
 * forward-fix over down-migration in production.
 */

module.exports = {
    name: '20261212_001_storefront_receipt_capability',

    up: async (sequelize) => {
        const dialect = sequelize.getDialect();
        if (dialect === 'postgres') {
            await sequelize.query(`
                ALTER TABLE storefront_receipts
                ADD COLUMN IF NOT EXISTS token_encrypted TEXT NULL;
            `);
            return;
        }

        // SQLite has no portable ADD COLUMN IF NOT EXISTS form. Inspect the
        // existing table instead so plain sequelize.sync() can remain non-
        // destructive and existing receipt rows are preserved.
        if (dialect !== 'sqlite') return;
        const [columns] = await sequelize.query('PRAGMA table_info("storefront_receipts")');
        const names = new Set(columns.map((column) => column.name));
        if (!names.has('token_encrypted')) {
            await sequelize.query(
                'ALTER TABLE "storefront_receipts" ADD COLUMN "token_encrypted" TEXT NULL'
            );
        }
    },

    down: async () => {
        // No-op: retain the additive column so M12-window receipt tokens stay
        // recoverable across an app rollback (review F6).
    },
};
