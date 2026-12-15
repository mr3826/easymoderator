'use strict';

const { Sequelize } = require('sequelize');
const migration = require('../migrations/20261212_001_storefront_receipt_capability');

describe('20261212_001_storefront_receipt_capability migration', () => {
    let sequelize;

    beforeEach(() => {
        sequelize = new Sequelize({
            dialect: 'sqlite',
            storage: ':memory:',
            logging: false,
        });
    });

    afterEach(async () => {
        if (sequelize) await sequelize.close();
    });

    test('adds token_encrypted to an existing SQLite receipts table without changing rows', async () => {
        await sequelize.query(`
            CREATE TABLE "storefront_receipts" (
                "id" TEXT PRIMARY KEY,
                "token_hash" CHAR(64) NOT NULL UNIQUE,
                "order_id" TEXT NOT NULL UNIQUE,
                "shop_id" TEXT NOT NULL,
                "created_at" DATETIME NOT NULL
            );
        `);
        await sequelize.query(
            `INSERT INTO "storefront_receipts" ("id", "token_hash", "order_id", "shop_id", "created_at")
             VALUES ('receipt-1', 'hash-1', 'order-1', 'shop-1', CURRENT_TIMESTAMP)`
        );

        await migration.up(sequelize);
        await migration.up(sequelize);

        const [columns] = await sequelize.query('PRAGMA table_info("storefront_receipts")');
        expect(columns.map((column) => column.name)).toContain('token_encrypted');
        expect(columns.find((column) => column.name === 'token_encrypted')).toMatchObject({
            type: 'TEXT',
            notnull: 0,
        });

        const [rows] = await sequelize.query(
            'SELECT "id", "token_hash", "token_encrypted" FROM "storefront_receipts"'
        );
        expect(rows).toEqual([
            { id: 'receipt-1', token_hash: 'hash-1', token_encrypted: null },
        ]);

        // Ciphertext safety: rollback intentionally retains the additive column.
        await migration.down(sequelize);
        const [afterDown] = await sequelize.query('PRAGMA table_info("storefront_receipts")');
        expect(afterDown.map((column) => column.name)).toContain('token_encrypted');
    });

    test('keeps the PostgreSQL DDL guarded and idempotent', async () => {
        const query = jest.fn().mockResolvedValue([[], {}]);
        const postgres = { getDialect: () => 'postgres', query };

        await migration.up(postgres);
        await migration.up(postgres);

        expect(query).toHaveBeenCalledTimes(2);
        expect(query.mock.calls[0][0]).toMatch(
            /ALTER TABLE storefront_receipts\s+ADD COLUMN IF NOT EXISTS token_encrypted TEXT NULL/i,
        );
    });
});
