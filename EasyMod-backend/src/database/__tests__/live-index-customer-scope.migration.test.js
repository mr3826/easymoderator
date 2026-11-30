'use strict';

/**
 * 20261130_002_live_index_customer_scope — fake-sequelize replay (pattern of
 * product-selection-kind.migration.test.js / faq-question-lifecycle.migration.test.js).
 * Pins the Batch 1b B6-1 contract:
 *  - up() RE-KEYS the live partial UNIQUE index from (conversation_id, kind) to
 *    (conversation_id, customer_channel_id, kind) WHERE status IN
 *    (GENERATED, SENT, EXECUTING) under the SAME index name, and is always safe
 *    (weaker uniqueness — it never pre-checks data and never throws);
 *  - down() PRE-FLIGHTS for rows that would violate the old narrower key
 *    (two live proposals sharing conversation+kind across different
 *    customer_channel_ids) and THROWS without touching DDL when they exist
 *    (20261130_001 down-honesty pattern — never deletes customer history);
 *  - down() with no duplicates restores the original (conversation_id, kind)
 *    index exactly as 20261025_001:56-58 created it;
 *  - only the one named index and SELECTs are ever touched;
 *  - non-Postgres dialects are no-ops.
 */

process.env.NODE_ENV = 'test';

const path = require('path');
const migration = require(path.join(__dirname, '../migrations/20261130_002_live_index_customer_scope.js'));

const LIVE = ['GENERATED', 'SENT', 'EXECUTING'];

const createFakeDb = ({ dialect = 'postgres', duplicateGroups = 0 } = {}) => {
    const state = {
        indexes: {},              // name -> { columns: [...], statuses: [...] }
        executed: [],
        duplicateGroups,
        getDialect: () => dialect,
    };
    state.query = async (sql) => {
        const text = String(sql);
        state.executed.push(text);
        const drop = text.match(/DROP INDEX IF EXISTS\s+([a-z_]+)/i);
        if (drop) { delete state.indexes[drop[1]]; return [[], {}]; }
        const create = text.match(
            /CREATE UNIQUE INDEX IF NOT EXISTS\s+([a-z_]+)\s+ON\s+customer_interactions\s*\(([^)]*)\)(?:\s+WHERE\s+status\s+IN\s*\(([^)]*)\))?/i,
        );
        if (create) {
            state.indexes[create[1]] = {
                columns: create[2].split(',').map((c) => c.trim()),
                statuses: create[3]
                    ? create[3].split(',').map((s) => s.trim().replace(/'/g, ''))
                    : null,
            };
            return [[], {}];
        }
        if (/FROM\s+customer_interactions/i.test(text) && /GROUP BY/i.test(text)) {
            return [[{ total: state.duplicateGroups }], {}];
        }
        if (/^SELECT/i.test(text.trim())) return [[], {}];
        // Attack surface: this migration may only re-key the one named index.
        if (/ALTER TABLE|CREATE TABLE|DROP TABLE|ADD COLUMN|DROP COLUMN|TRUNCATE|DELETE FROM|UPDATE customer_interactions\s+SET|DROP CONSTRAINT|ADD CONSTRAINT/i.test(text)) {
            throw new Error(`migration touches more than the live index: ${text}`);
        }
        if (/CREATE (?:UNIQUE )?INDEX|DROP INDEX/i.test(text) && !/idx_customer_interactions_live/i.test(text)) {
            throw new Error(`migration touches another index: ${text}`);
        }
        return [[], {}];
    };
    return state;
};

describe('20261130_002_live_index_customer_scope', () => {
    test('exports the custom-runner contract { name, up, down }', () => {
        expect(migration.name).toBe('20261130_002_live_index_customer_scope');
        expect(typeof migration.up).toBe('function');
        expect(typeof migration.down).toBe('function');
    });

    test('up re-keys the live partial index to include customer_channel_id, same name, same status set', async () => {
        const db = createFakeDb();
        await migration.up(db);
        const idx = db.indexes.idx_customer_interactions_live;
        expect(idx).toBeDefined();
        expect(idx.columns).toEqual(['conversation_id', 'customer_channel_id', 'kind']);
        expect(idx.statuses).toEqual(LIVE);
    });

    test('up is always safe: it runs even while cross-channel duplicates exist and never reads data first', async () => {
        const db = createFakeDb({ duplicateGroups: 7 });
        await migration.up(db); // must not throw: the new key is WEAKER uniqueness
        expect(db.indexes.idx_customer_interactions_live.columns).toContain('customer_channel_id');
        expect(db.executed.every((s) => !/SELECT/i.test(s))).toBe(true); // no pre-flight needed on the safe direction
    });

    test('up is idempotent', async () => {
        const db = createFakeDb();
        await migration.up(db);
        await migration.up(db);
        expect(db.indexes.idx_customer_interactions_live.columns).toEqual(['conversation_id', 'customer_channel_id', 'kind']);
    });

    test('down restores the ORIGINAL (conversation_id, kind) index when no cross-channel duplicates exist', async () => {
        const db = createFakeDb({ duplicateGroups: 0 });
        await migration.up(db);
        await migration.down(db);
        const idx = db.indexes.idx_customer_interactions_live;
        expect(idx.columns).toEqual(['conversation_id', 'kind']);
        expect(idx.statuses).toEqual(LIVE);
    });

    test('down REFUSES (throws, touches no DDL) while live cross-channel duplicates exist — never deletes rows', async () => {
        const db = createFakeDb({ duplicateGroups: 2 });
        await migration.up(db);
        const before = db.executed.length;
        await expect(migration.down(db)).rejects.toThrow(/Cannot roll back 20261130_002/);
        const after = db.executed.slice(before);
        expect(after.length).toBe(1); // only the pre-flight count ran
        expect(/SELECT/i.test(after[0])).toBe(true);
        // scoped index still in place (DDL untouched)
        expect(db.indexes.idx_customer_interactions_live.columns).toEqual(['conversation_id', 'customer_channel_id', 'kind']);
    });

    test('down→up cycle (rollback window / paired-promotion floor) converges back to the scoped index', async () => {
        const db = createFakeDb({ duplicateGroups: 0 });
        await migration.up(db);
        await migration.down(db);
        await migration.down(db); // idempotent second down: legacy index already in place
        await migration.up(db);
        expect(db.indexes.idx_customer_interactions_live.columns).toEqual(['conversation_id', 'customer_channel_id', 'kind']);
    });

    test('non-Postgres dialects are no-ops', async () => {
        const db = createFakeDb({ dialect: 'sqlite' });
        await migration.up(db);
        await migration.down(db);
        expect(db.executed).toHaveLength(0);
    });
});
