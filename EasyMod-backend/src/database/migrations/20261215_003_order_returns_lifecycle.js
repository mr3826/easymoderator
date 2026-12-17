'use strict';

/**
 * M08 ORD-14 (D9) — one authoritative returns lifecycle.
 *
 * Two disjoint return systems existed: `order_returns` rows (no shop_id —
 * invisible to the merchant list, unvalidated customer references) and an
 * order.metadata workflow (returnRequested/returnRef/returnStatus). This
 * prepares the table to be the single authority:
 *   • shop_id (backfilled from orders, indexed with status),
 *   • reference (the RET-* handle the workflow exposed — merchants keep it),
 *   • received_at (approval ≠ physical receipt; restock happens on receive),
 *   • processed_by (owner/admin actor audit),
 *   • status normalized to VARCHAR(30) with 'received' added to the legal
 *     service-layer set — the production column is already VARCHAR (squash
 *     drift note in 20260522_004); the old entity ENUM is replaced in-model.
 *
 * The metadata workflow rows themselves are backfilled into order_returns by
 * the application migration step in return.service (idempotent, audit-logged),
 * not by SQL JSON parsing, so dialect differences in the JSON columns cannot
 * corrupt history. Existing rows keep their status; nothing is destroyed.
 */

module.exports = {
    name: '20261215_003_order_returns_lifecycle',

    up: async (sequelize) => {
        const dialect = sequelize.getDialect();
        if (dialect === 'postgres') {
            await sequelize.query(`
                ALTER TABLE order_returns
                ADD COLUMN IF NOT EXISTS shop_id UUID NULL,
                ADD COLUMN IF NOT EXISTS reference VARCHAR(60) NULL,
                ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NULL,
                ADD COLUMN IF NOT EXISTS processed_by UUID NULL;
            `);
            await sequelize.query(`
                UPDATE order_returns r
                SET shop_id = o.shop_id
                FROM orders o
                WHERE r.shop_id IS NULL AND o.id = r.order_id;
            `);
            await sequelize.query(`
                CREATE INDEX IF NOT EXISTS idx_order_returns_shop_status
                ON order_returns(shop_id, status);
            `);
            await sequelize.query(`
                ALTER TABLE order_returns
                ALTER COLUMN status TYPE VARCHAR(30) USING status::text;
            `);
            await sequelize.query(`
                ALTER TABLE order_returns
                ALTER COLUMN status SET DEFAULT 'pending_approval';
            `);
            // The original table required a customer_id; a merchant-recorded
            // return legitimately has none (walk-in/inbox orders). The row is
            // now shop-scoped, so customer_id is descriptive, not mandatory.
            await sequelize.query(`
                ALTER TABLE order_returns
                ALTER COLUMN customer_id DROP NOT NULL;
            `);
            return;
        }
        if (dialect !== 'sqlite') return;
        const [columns] = await sequelize.query('PRAGMA table_info("order_returns")');
        const names = new Set(columns.map((column) => column.name));
        const additions = [
            ['shop_id', 'TEXT NULL'],
            ['reference', 'VARCHAR(60) NULL'],
            ['received_at', 'DATETIME NULL'],
            ['processed_by', 'TEXT NULL'],
        ];
        for (const [column, type] of additions) {
            if (!names.has(column)) {
                await sequelize.query(`ALTER TABLE "order_returns" ADD COLUMN "${column}" ${type}`);
            }
        }
        await sequelize.query(
            'UPDATE order_returns SET shop_id = (SELECT o.shop_id FROM orders o WHERE o.id = order_returns.order_id) WHERE shop_id IS NULL'
        );
        await sequelize.query(
            'CREATE INDEX IF NOT EXISTS idx_order_returns_shop_status ON order_returns(shop_id, status)'
        );
    },

    down: async () => {
        // No-op: additive columns stay harmlessly NULL for older app versions;
        // dropping them would erase return provenance added after deploy.
    },
};
