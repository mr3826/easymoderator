'use strict';

const migration = require('../migrations/20261224_001_meta_review_pilot_flags');

describe('20261224_001_meta_review_pilot_flags migration', () => {
    test('adds both per-shop Meta review allowlist columns as additive default-false flags', async () => {
        const query = jest.fn().mockResolvedValue([[], {}]);
        await migration.up({ query });
        await migration.up({ query });
        expect(query).toHaveBeenCalledTimes(2);
        const sql = query.mock.calls[0][0];
        expect(sql).toMatch(/ALTER TABLE shop_pilot_features/);
        expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS meta_portfolio_discovery BOOLEAN NOT NULL DEFAULT FALSE/);
        expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS meta_page_post_reference BOOLEAN NOT NULL DEFAULT FALSE/);
    });

    test('down drops only the two new columns', async () => {
        const query = jest.fn().mockResolvedValue([[], {}]);
        await migration.down({ query });
        const sql = query.mock.calls[0][0];
        expect(sql).toMatch(/DROP COLUMN IF EXISTS meta_portfolio_discovery/);
        expect(sql).toMatch(/DROP COLUMN IF EXISTS meta_page_post_reference/);
    });
});
