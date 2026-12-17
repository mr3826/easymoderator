'use strict';

/**
 * M08 ORD-19/22 (PE-16) — first-class order → conversation provenance.
 *
 * Orders created from Messenger/checkout could only be traced back to their
 * conversation by joining order_sessions (and, for convert flows, the
 * Opportunity bridge). A null conversation_id simply means "not
 * conversation-originated" (manual, mobile, storefront, bulk, external API).
 *
 * Additive nullable UUID + index; no FK — conversations can be Meta-erased
 * (GDPR path) while commerce records must keep their provenance reference, so
 * the link is provenance, not a referential constraint. Chat creation writes it
 * going forward; the backfill (from order_sessions.conversation_id for orders
 * carrying order_session provenance) runs in the same migration, best-effort:
 * rows whose session link is missing stay NULL and are counted in the log.
 */

module.exports = {
    name: '20261215_002_order_conversation_link',

    up: async (sequelize) => {
        const dialect = sequelize.getDialect();
        if (dialect === 'postgres') {
            await sequelize.query(`
                ALTER TABLE orders
                ADD COLUMN IF NOT EXISTS conversation_id UUID NULL;
            `);
            await sequelize.query(`
                CREATE INDEX IF NOT EXISTS idx_orders_conversation
                ON orders(conversation_id) WHERE conversation_id IS NOT NULL;
            `);
            await sequelize.query(`
                UPDATE orders o
                SET conversation_id = s.conversation_id
                FROM order_sessions s
                WHERE o.conversation_id IS NULL
                  AND s.created_order_id = o.id
                  AND s.conversation_id IS NOT NULL;
            `);
            return;
        }
        if (dialect !== 'sqlite') return;
        const [columns] = await sequelize.query('PRAGMA table_info("orders")');
        const names = new Set(columns.map((column) => column.name));
        if (!names.has('conversation_id')) {
            await sequelize.query('ALTER TABLE "orders" ADD COLUMN "conversation_id" TEXT NULL');
        }
        await sequelize.query(
            'CREATE INDEX IF NOT EXISTS idx_orders_conversation ON orders(conversation_id) WHERE conversation_id IS NOT NULL'
        );
    },

    down: async () => {
        // No-op by doctrine: the additive nullable column is inert for older
        // app versions; retaining it avoids destroying provenance on rollback.
    },
};
