'use strict';

/**
 * M01 independent-web-sessions (D-AUTH-04 Option A): the migration adding
 * user_sessions.channel must be purely additive (it runs from the CANDIDATE
 * image while the OLD backend is still serving, and rollback never downs the
 * schema), default existing rows to 'native', and carry the partial active
 * index the per-channel cap counts rely on.
 */
const migration = require('../migrations/20261211_001_web_session_channel');

const makeSequelize = () => {
    const queries = [];
    return {
        sequelize: {
            query: jest.fn(async (sql) => {
                queries.push(sql);
                return [[], { rowCount: 0 }];
            }),
        },
        queries,
    };
};

describe('20261211_001_web_session_channel', () => {
    it('has the runner contract (unique name, up, down)', () => {
        expect(typeof migration.up).toBe('function');
        expect(typeof migration.down).toBe('function');
        expect(migration.name).toBe('20261211_001_web_session_channel');
    });

    it('adds a NOT NULL defaulted-native channel column and the partial active index — additively only', async () => {
        const { sequelize, queries } = makeSequelize();
        await migration.up(sequelize);

        const sql = queries.join('\n');
        expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS channel VARCHAR\(10\) NOT NULL DEFAULT 'native'/);
        expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_user_sessions_user_channel_active/);
        expect(sql).toMatch(/user_sessions\(user_id,\s*channel\)/);
        expect(sql).toMatch(/WHERE is_active\s*=\s*true/i);

        // No destructive DDL: this runs against the live schema under the old backend.
        expect(sql).not.toMatch(/DROP TABLE/i);
        expect(sql).not.toMatch(/DROP COLUMN/i);
        expect(sql).not.toMatch(/ALTER COLUMN/i);
        expect(sql).not.toMatch(/DELETE /i);
        expect(sql).not.toMatch(/UPDATE /i);
    });

    it('is re-runnable (idempotent) — same guarded statements on a second up', async () => {
        const first = makeSequelize();
        await migration.up(first.sequelize);
        const second = makeSequelize();
        await migration.up(second.sequelize);
        expect(second.queries.join('\n')).toBe(first.queries.join('\n'));
    });

    it('down reverses index then column (never drops the table)', async () => {
        const { sequelize, queries } = makeSequelize();
        await migration.down(sequelize);
        const sql = queries.join('\n');
        expect(sql).toMatch(/DROP INDEX IF EXISTS idx_user_sessions_user_channel_active/);
        expect(sql).toMatch(/DROP COLUMN IF EXISTS channel/);
        expect(sql).not.toMatch(/DROP TABLE/i);
        expect(sql.indexOf('DROP INDEX')).toBeLessThan(sql.indexOf('DROP COLUMN'));
    });
});
