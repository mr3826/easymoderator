'use strict';

/**
 * 20261130_001_product_selection_kind — fake-sequelize replay (pattern of
 * faq-question-lifecycle.migration.test.js). Pins the Batch 1b contract:
 *  - the ONLY schema wall touched is customer_interactions_kind_check, widened
 *    from the four Pilot+ kinds to five (legacy values verbatim);
 *  - no column/index/table changes (kind VARCHAR(40) already fits; the live
 *    partial UNIQUE (conversation_id, kind) stays exactly as-is);
 *  - up/down are replace-in-place and idempotent;
 *  - down RESTORES the original constraint and REFUSES honestly when
 *    PRODUCT_SELECTION rows exist (never deletes customer selection data);
 *  - non-Postgres dialects are no-ops (entity-side JS gate only).
 */

process.env.NODE_ENV = 'test';

const path = require('path');
const migration = require(path.join(__dirname, '../migrations/20261130_001_product_selection_kind.js'));

const ORIGINAL_KINDS = ['CLARIFY_NEEDS', 'CHECKOUT_DECISION', 'HUMAN_SUPPORT', 'CHECKOUT_RESUME'];
const ALL_KINDS = [...ORIGINAL_KINDS, 'PRODUCT_SELECTION'];

const createFakeDb = ({ dialect = 'postgres', selectionRows = 0 } = {}) => {
    const state = {
        kindCheck: null,          // constraint value list currently in place
        executed: [],
        selectionRows,
    };
    state.getDialect = () => dialect;
    state.query = async (sql) => {
        const text = String(sql);
        state.executed.push(text);
        const add = text.match(/ADD CONSTRAINT\s+customer_interactions_kind_check\s+CHECK\s*\(kind IN \(([^)]*)\)\)/i);
        if (add) state.kindCheck = add[1].split(',').map((s) => s.trim().replace(/'/g, ''));
        if (/DROP CONSTRAINT IF EXISTS customer_interactions_kind_check/i.test(text)) state.kindCheck = null;
        if (/FROM customer_interactions\s+WHERE kind = 'PRODUCT_SELECTION'/i.test(text)) {
            return [[{ total: state.selectionRows }], {}];
        }
        // This migration may only touch the one named CHECK constraint.
        if (/ALTER TABLE/i.test(text) && !/customer_interactions/i.test(text)) {
            throw new Error(`migration touches another table: ${text}`);
        }
        if (/CREATE TABLE|DROP TABLE|CREATE .*INDEX|DROP .*INDEX|ADD COLUMN|DROP COLUMN|TRUNCATE|DELETE FROM|UPDATE customer_interactions\s+SET/i.test(text)) {
            throw new Error(`unexpected schema/DML statement: ${text}`);
        }
        return [[], {}];
    };
    return state;
};

describe('20261130_001_product_selection_kind', () => {
    test('exports the custom-runner contract { name, up, down }', () => {
        expect(migration.name).toBe('20261130_001_product_selection_kind');
        expect(typeof migration.up).toBe('function');
        expect(typeof migration.down).toBe('function');
    });

    test('up drops + re-adds the kind CHECK with all five kinds, legacy values verbatim', async () => {
        const db = createFakeDb();
        await migration.up(db);
        expect(db.kindCheck).toEqual(ALL_KINDS);
        const sql = db.executed.join('\n');
        expect(sql).toContain('DROP CONSTRAINT IF EXISTS customer_interactions_kind_check');
        expect(sql).toContain('ADD CONSTRAINT customer_interactions_kind_check');
        // the only new value is PRODUCT_SELECTION — no legacy rename/removal
        expect(ORIGINAL_KINDS.every((k) => db.kindCheck.includes(k))).toBe(true);
        expect(db.kindCheck.filter((k) => !ORIGINAL_KINDS.includes(k))).toEqual(['PRODUCT_SELECTION']);
    });

    test('up is idempotent: replaying converges to the same five-kind constraint', async () => {
        const db = createFakeDb();
        await migration.up(db);
        const first = db.kindCheck;
        await migration.up(db);
        expect(db.kindCheck).toEqual(first);
    });

    test('down restores the ORIGINAL four-kind constraint when no selections exist', async () => {
        const db = createFakeDb({ selectionRows: 0 });
        await migration.up(db);
        await migration.down(db);
        expect(db.kindCheck).toEqual(ORIGINAL_KINDS);
    });

    test('down REFUSES (throws, touches no DDL) while PRODUCT_SELECTION rows exist — never deletes customer data', async () => {
        const db = createFakeDb({ selectionRows: 3 });
        await migration.up(db);
        const before = db.executed.length;
        await expect(migration.down(db)).rejects.toThrow(/Cannot roll back 20261130_001/);
        // only the pre-flight COUNT read ran; no ALTER happened after it
        expect(db.executed.slice(before).every((s) => /SELECT/i.test(s))).toBe(true);
        expect(db.kindCheck).toEqual(ALL_KINDS); // widened constraint still in place
    });

    test('up/up/down/down converges back to the original schema state (rollback window)', async () => {
        const db = createFakeDb({ selectionRows: 0 });
        await migration.up(db);
        await migration.up(db);
        await migration.down(db);
        await migration.down(db); // second down: no rows, same restore, still legal
        expect(db.kindCheck).toEqual(ORIGINAL_KINDS);
        await migration.up(db);  // re-apply after rollback (paired-promotion floor)
        expect(db.kindCheck).toEqual(ALL_KINDS);
    });

    test('non-Postgres dialects are no-ops (ORM entity path has no table CHECK)', async () => {
        const db = createFakeDb({ dialect: 'sqlite' });
        await migration.up(db);
        await migration.down(db);
        expect(db.executed).toHaveLength(0);
    });
});
