'use strict';

const { Sequelize, DataTypes } = require('sequelize');
const migration = require('../migrations/20261215_001_product_backorder');

const createSchema = async (sequelize) => {
    await sequelize.query(`
        CREATE TABLE "products" (
            "id" TEXT PRIMARY KEY,
            "shop_id" TEXT NOT NULL,
            "quantity" INTEGER DEFAULT 0,
            "track_quantity" BOOLEAN DEFAULT 0
        );
    `);
    await sequelize.query(
        `INSERT INTO "products" ("id", "shop_id", "quantity", "track_quantity")
         VALUES ('p-1', 'shop-1', 4, 1)`
    );
};

const columnsOf = async (sequelize) => {
    const [columns] = await sequelize.query('PRAGMA table_info("products")');
    return columns.map((column) => column.name);
};

describe('20261215_001_product_backorder migration', () => {
    let sequelize;

    beforeEach(() => {
        sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
    });

    afterEach(async () => {
        if (sequelize) await sequelize.close();
    });

    test('adds allow_backorder defaulting false without touching existing rows', async () => {
        await createSchema(sequelize);
        await migration.up(sequelize);
        await migration.up(sequelize); // idempotent

        expect(await columnsOf(sequelize)).toContain('allow_backorder');
        const [rows] = await sequelize.query(
            'SELECT "id", "quantity", "allow_backorder" FROM "products"'
        );
        expect(rows).toEqual([{ id: 'p-1', quantity: 4, allow_backorder: 0 }]);
    });

    test('keeps the PostgreSQL DDL guarded and idempotent', async () => {
        const query = jest.fn().mockResolvedValue([[], {}]);
        const pg = { getDialect: () => 'postgres', query };
        await migration.up(pg);
        expect(query).toHaveBeenCalledTimes(1);
        const sql = query.mock.calls[0][0];
        expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS allow_backorder BOOLEAN NOT NULL DEFAULT false/i);
    });
});
