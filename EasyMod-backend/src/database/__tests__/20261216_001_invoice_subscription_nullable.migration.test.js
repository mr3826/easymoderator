'use strict';

const migration = require('../migrations/20261216_001_invoice_subscription_nullable');

describe('20261216_001_invoice_subscription_nullable migration', () => {
    test('postgres relaxes the constraint that silently killed every order invoice', async () => {
        const query = jest.fn().mockResolvedValue([[], {}]);
        const pg = { getDialect: () => 'postgres', query };
        await migration.up(pg);
        await migration.up(pg); // idempotent DDL (DROP NOT NULL is a no-op second time)
        expect(query).toHaveBeenCalledTimes(2);
        expect(query.mock.calls[0][0]).toMatch(/ALTER COLUMN subscription_id DROP NOT NULL/i);
    });

    test('down is a documented no-op (re-adding NOT NULL recreates the bug)', async () => {
        const query = jest.fn();
        await expect(migration.down({ getDialect: () => 'postgres', query })).resolves.toBeUndefined();
        expect(query).not.toHaveBeenCalled();
    });
});
