'use strict';

const migration = require('../migrations/20261203_001_storefront_receipts_and_refs');

describe('20261203_001_storefront_receipts_and_refs migration', () => {
    test('creates receipt and handoff capability tables idempotently with hash columns', async () => {
        const query = jest.fn().mockResolvedValue([[], {}]);

        await migration.up({ query });

        const statements = query.mock.calls.map(([sql]) => sql).join('\n');
        expect(statements).toContain('CREATE TABLE IF NOT EXISTS storefront_receipts');
        expect(statements).toContain('token_hash CHAR(64) NOT NULL UNIQUE');
        expect(statements).toContain('order_id UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE');
        expect(statements).toContain('CREATE TABLE IF NOT EXISTS storefront_handoff_refs');
        expect(statements).toContain('code_hash CHAR(64) NOT NULL UNIQUE');
        expect(statements).toContain('expires_at TIMESTAMPTZ NOT NULL');
        // Access-capability tables: never a second commercial ledger.
        expect(statements).not.toMatch(/ADD COLUMN.*(price|quantity|total)/i);
    });

    test('down removes only the two storefront capability tables', async () => {
        const query = jest.fn().mockResolvedValue([[], {}]);

        await migration.down({ query });

        const statements = query.mock.calls.map(([sql]) => sql).join('\n');
        expect(statements).toContain('DROP TABLE IF EXISTS storefront_handoff_refs');
        expect(statements).toContain('DROP TABLE IF EXISTS storefront_receipts');
        expect(statements).not.toContain('DROP TABLE IF EXISTS storefronts');
        expect(statements).not.toContain('DROP TABLE IF EXISTS orders');
    });
});
