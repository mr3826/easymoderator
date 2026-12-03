'use strict';

/**
 * Commerce OS (Agent C) — customer receipt access + bounded handoff refs.
 *
 * Neither table holds commercial state. Order/price/stock truth stays in the
 * existing authorities (orders, order_items, products, product_variants).
 *
 *  - storefront_receipts: maps an unguessable 192-bit checkout receipt token
 *    (SHA-256 hash stored, plaintext never) to a committed order so a buyer can
 *    reopen their receipt/status after leaving the confirmation page. Order
 *    numbers are per-shop sequential (order.service.generateOrderNumber) and
 *    therefore NOT a capability — predictable-order-number exposure is exactly
 *    what this table prevents. Revocable by deleting the row.
 *  - storefront_handoff_refs: opaque, short-lived references a merchant mints
 *    from their own inbox conversation so a returning Messenger customer who
 *    opens the shopping link can have their purchase context restored. It is
 *    NOT authentication (checkout still requires the buyer's own phone + consent
 *    and only links when the phone matches) and it carries no raw Messenger
 *    identifiers (interaction contract: Messenger and storefront identities are
 *    never merged — interaction.entity.js header).
 *
 * Idempotent CREATE TABLE IF NOT EXISTS on both paths; down() drops only these
 * two storefront artifacts.
 */

module.exports = {
    name: '20261203_001_storefront_receipts_and_refs',

    up: async (sequelize) => {
        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS storefront_receipts (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                token_hash CHAR(64) NOT NULL UNIQUE,
                order_id UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
                shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await sequelize.query(`
            CREATE INDEX IF NOT EXISTS idx_storefront_receipts_shop
                ON storefront_receipts(shop_id);
        `);
        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS storefront_handoff_refs (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                code_hash CHAR(64) NOT NULL UNIQUE,
                shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
                conversation_id UUID REFERENCES conversations(id) ON DELETE CASCADE,
                customer_id UUID REFERENCES customers(id) ON DELETE CASCADE,
                expires_at TIMESTAMPTZ NOT NULL,
                uses INTEGER NOT NULL DEFAULT 0,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await sequelize.query(`
            CREATE INDEX IF NOT EXISTS idx_storefront_handoff_refs_shop
                ON storefront_handoff_refs(shop_id);
        `);
    },

    down: async (sequelize) => {
        await sequelize.query(`DROP TABLE IF EXISTS storefront_handoff_refs;`);
        await sequelize.query(`DROP TABLE IF EXISTS storefront_receipts;`);
    },
};
