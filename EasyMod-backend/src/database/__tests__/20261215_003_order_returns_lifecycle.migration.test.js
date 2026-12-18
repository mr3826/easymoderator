'use strict';

const { Sequelize } = require('sequelize');
const migration = require('../migrations/20261215_003_order_returns_lifecycle');

describe('20261215_003_order_returns_lifecycle migration', () => {
    let sequelize;

    beforeEach(async () => {
        sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
        await sequelize.query(`CREATE TABLE "orders" ("id" TEXT PRIMARY KEY, "shop_id" TEXT NOT NULL)`);
        await sequelize.query(`
            CREATE TABLE "order_returns" (
                "id" TEXT PRIMARY KEY,
                "order_id" TEXT NOT NULL,
                "customer_id" TEXT NOT NULL,
                "reason" TEXT,
                "items" TEXT,
                "description" TEXT,
                "status" TEXT DEFAULT 'pending_approval',
                "created_at" DATETIME,
                "updated_at" DATETIME
            )
        `);
        await sequelize.query(`INSERT INTO "orders" ("id", "shop_id") VALUES ('o-1', 'shop-9')`);
        await sequelize.query(`
            INSERT INTO "order_returns" ("id", "order_id", "customer_id", "status")
            VALUES ('r-1', 'o-1', 'c-1', 'approved')
        `);
    });

    afterEach(async () => {
        if (sequelize) await sequelize.close();
    });

    test('adds lifecycle columns, backfills shop_id, and stays idempotent', async () => {
        await migration.up(sequelize);
        await migration.up(sequelize);

        const [columns] = await sequelize.query('PRAGMA table_info("order_returns")');
        const names = columns.map((c) => c.name);
        for (const expected of ['shop_id', 'reference', 'received_at', 'processed_by']) {
            expect(names).toContain(expected);
        }
        const [rows] = await sequelize.query(
            'SELECT "id", "shop_id", "status" FROM "order_returns"'
        );
        expect(rows).toEqual([{ id: 'r-1', shop_id: 'shop-9', status: 'approved' }]);

        const [indexes] = await sequelize.query('PRAGMA index_list("order_returns")');
        expect(indexes.map((i) => i.name)).toContain('idx_order_returns_shop_status');
    });

    test('postgres path backfills via orders join and normalizes status typing', async () => {
        const query = jest.fn().mockResolvedValue([[], {}]);
        const pg = { getDialect: () => 'postgres', query };
        await migration.up(pg);
        const sqls = query.mock.calls.map((call) => call[0]).join('\n');
        expect(sqls).toMatch(/ADD COLUMN IF NOT EXISTS shop_id UUID NULL/i);
        expect(sqls).toMatch(/SET shop_id = o\.shop_id/i);
        expect(sqls).toMatch(/ALTER COLUMN status TYPE VARCHAR\(30\)/i);
    });
});
