'use strict';

/**
 * M08 ORD-01 (S-4) — real allow_backorder authority.
 *
 * The product validator has accepted `allow_backorder` since its introduction,
 * but no column existed: Sequelize dropped the write, and order.service read
 * `undefined` so the creation gate was permanently fail-closed (a merchant
 * who opted into backorders silently never got one). This adds the column the
 * validator already promises; the read path (order.service) is unchanged.
 *
 * Additive, default false — every existing product keeps today's effective
 * behavior (no backorder). down() drops the column (no data semantics to
 * preserve beyond the flag itself).
 */

module.exports = {
    name: '20261215_001_product_backorder',

    up: async (sequelize) => {
        const dialect = sequelize.getDialect();
        if (dialect === 'postgres') {
            await sequelize.query(`
                ALTER TABLE products
                ADD COLUMN IF NOT EXISTS allow_backorder BOOLEAN NOT NULL DEFAULT false;
            `);
            return;
        }
        if (dialect !== 'sqlite') return;
        const [columns] = await sequelize.query('PRAGMA table_info("products")');
        const names = new Set(columns.map((column) => column.name));
        if (!names.has('allow_backorder')) {
            await sequelize.query(
                'ALTER TABLE "products" ADD COLUMN "allow_backorder" BOOLEAN NOT NULL DEFAULT 0'
            );
        }
    },

    down: async (sequelize) => {
        const dialect = sequelize.getDialect();
        if (dialect === 'postgres') {
            await sequelize.query('ALTER TABLE products DROP COLUMN IF EXISTS allow_backorder');
            return;
        }
        if (dialect !== 'sqlite') return;
        const [columns] = await sequelize.query('PRAGMA table_info("products")');
        if (columns.some((column) => column.name === 'allow_backorder')) {
            // SQLite predates DROP COLUMN in some builds; table rebuild is the
            // documented-safe path, but the column is inert on rollback —
            // retain it, matching the repo's additive-first doctrine.
            return;
        }
    },
};
