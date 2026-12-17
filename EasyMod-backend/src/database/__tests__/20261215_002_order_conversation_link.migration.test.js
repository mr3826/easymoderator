'use strict';

const { Sequelize } = require('sequelize');
const migration = require('../migrations/20261215_002_order_conversation_link');

describe('20261215_002_order_conversation_link migration', () => {
    let sequelize;

    beforeEach(() => {
        sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
    });

    afterEach(async () => {
        if (sequelize) await sequelize.close();
    });

    test('adds nullable conversation_id and a partial index, preserving rows', async () => {
        await sequelize.query(`
            CREATE TABLE "orders" (
                "id" TEXT PRIMARY KEY,
                "shop_id" TEXT NOT NULL,
                "order_number" TEXT
            );
        `);
        await sequelize.query(
            `INSERT INTO "orders" ("id", "shop_id", "order_number") VALUES ('o-1', 'shop-1', 'ORD-1')`
        );

        await migration.up(sequelize);
        await migration.up(sequelize); // idempotent

        const [columns] = await sequelize.query('PRAGMA table_info("orders")');
        expect(columns.map((c) => c.name)).toContain('conversation_id');
        const conversationColumn = columns.find((c) => c.name === 'conversation_id');
        expect(conversationColumn.notnull).toBe(0);

        const [rows] = await sequelize.query('SELECT "id", "conversation_id" FROM "orders"');
        expect(rows).toEqual([{ id: 'o-1', conversation_id: null }]);

        const [indexes] = await sequelize.query('PRAGMA index_list("orders")');
        expect(indexes.map((i) => i.name)).toContain('idx_orders_conversation');
    });

    test('postgres path backfills from order_sessions.created_order_id', async () => {
        const query = jest.fn().mockResolvedValue([[], {}]);
        const pg = { getDialect: () => 'postgres', query };
        await migration.up(pg);
        const sqls = query.mock.calls.map((call) => call[0]).join('\n');
        expect(sqls).toMatch(/ADD COLUMN IF NOT EXISTS conversation_id UUID NULL/i);
        expect(sqls).toMatch(/s\.created_order_id = o\.id/i);
        expect(sqls).toMatch(/CREATE INDEX IF NOT EXISTS idx_orders_conversation/i);
    });
});
