'use strict';

/**
 * M08 ORD-04 — invoices.subscription_id becomes nullable.
 *
 * The entity declared NOT NULL while every order-confirmation invoice was
 * created with subscription_id null (order invoices belong to the SHOP, not a
 * subscription period). The insert therefore ALWAYS failed — invisibly,
 * because confirmOrder swallowed the error into a console.error. Merchants
 * confirmng manual orders never got invoices and no one could see the failure.
 *
 * The fix is to make the constraint match the real, intended usage: relax to
 * nullable (the original squash-drift note 20260522_004 already documented
 * that most invoice drift was being normalised toward VARCHAR/nullable
 * reality). No backfill needed — existing rows already have a value or a
 * legitimate null after this migration.
 */

module.exports = {
    name: '20261216_001_invoice_subscription_nullable',

    up: async (sequelize) => {
        const dialect = sequelize.getDialect();
        if (dialect === 'postgres') {
            await sequelize.query(`
                ALTER TABLE invoices
                ALTER COLUMN subscription_id DROP NOT NULL;
            `);
            return;
        }
        // SQLite catalogs in this repo are sync-built from entities (the
        // disposable test DB is PostgreSQL); nothing to relax at DDL level
        // without a table rebuild, and the entity now carries the truth.
    },

    down: async () => {
        // No-op: re-imposing NOT NULL would recreate the silent-invoice-loss
        // bug and cannot be validated against historical nulls anyway.
    },
};
