'use strict';

/**
 * Product Engine Batch 1b — B6-1 (verify-A3 a3c15 Gap-2): supersession scope.
 *
 * The Pilot+ live-proposal uniqueness wall was keyed (conversation_id, kind)
 * (20261025_001:56-58). Because a Messenger conversation row space can be
 * shared by more than one customer identity (PSID), that key let a proposal
 * created for one customer_channel_id silently SUPERSEDE another customer's
 * live proposal — last writer wins, and the first customer's quick replies
 * point at a SUPERSEDED row. interactions.service.createProposal now scopes its
 * supersession UPDATE to (conversation_id, customer_channel_id, kind); the
 * index must match that key or two legitimately coexisting proposals of the
 * same kind would collide on insert.
 *
 * The column is `customer_channel_id` (VARCHAR(255) NOT NULL, migration
 * 20261025_001:24 / interaction.entity.js:22) — verified against both the
 * table definition and the entity; it is the same field the resolver's scope
 * check compares (interactions.service.js resolveInteraction).
 *
 * UP is always safe: (conversation_id, customer_channel_id, kind) is a STRICT
 * SUPERSET of the old key columns, so the new uniqueness is WEAKER — any row
 * set legal under the old index is legal under the new one, and re-creating
 * with the same name keeps every future reference stable.
 *
 * DOWN is NOT always safe: rows created after this migration may legitimately
 * hold two LIVE proposals sharing (conversation_id, kind) with DIFFERENT
 * customer_channel_ids. Restoring the old index would violate them. Following
 * the 20261130_001 down()-honesty pattern, down() pre-flights for exactly
 * those duplicate groups and THROWS (touching no DDL) while any exist —
 * supersede/expire the older rows first; never delete customer interaction
 * history to make a rollback "succeed".
 *
 * Non-Postgres dialects (unit/sqlite sync path) never created this index —
 * skip, like sibling Postgres-specific constraint migrations.
 */
const OLD_INDEX = 'idx_customer_interactions_live';
const LIVE_STATUSES = "'GENERATED', 'SENT', 'EXECUTING'";

const dropLiveIndex = `
            DROP INDEX IF EXISTS ${OLD_INDEX};
        `;
const createScopedIndex = `
            CREATE UNIQUE INDEX IF NOT EXISTS ${OLD_INDEX}
                ON customer_interactions(conversation_id, customer_channel_id, kind)
                WHERE status IN (${LIVE_STATUSES});
        `;
const createLegacyIndex = `
            CREATE UNIQUE INDEX IF NOT EXISTS ${OLD_INDEX}
                ON customer_interactions(conversation_id, kind)
                WHERE status IN (${LIVE_STATUSES});
        `;

module.exports = {
    name: '20261130_002_live_index_customer_scope',

    up: async (sequelize) => {
        if (sequelize.getDialect && sequelize.getDialect() !== 'postgres') return;
        await sequelize.query(dropLiveIndex);
        await sequelize.query(createScopedIndex);
    },

    down: async (sequelize) => {
        if (sequelize.getDialect && sequelize.getDialect() !== 'postgres') return;
        // Honest refusal: count (conversation_id, kind) groups whose LIVE rows
        // legitimately span more than one customer_channel_id under the scoped
        // key. Those rows violate the pre-Batch-1b (conversation_id, kind)
        // uniqueness, so restoring it is illegal while they exist.
        const [dupGroups] = await sequelize.query(`
            SELECT COUNT(*)::int AS total FROM (
                SELECT conversation_id, kind
                  FROM customer_interactions
                 WHERE status IN (${LIVE_STATUSES})
                 GROUP BY conversation_id, kind
                HAVING COUNT(DISTINCT customer_channel_id) > 1
            ) live_dupes;
        `);
        const count = Array.isArray(dupGroups) && dupGroups[0] ? Number(dupGroups[0].total) : 0;
        if (count > 0) {
            throw new Error(
                `Cannot roll back 20261130_002: ${count} (conversation_id, kind) group(s) currently keep `
                + 'more than one live proposal across different customer_channel_ids — the pre-Batch-1b '
                + '(conversation_id, kind) unique index would violate them. Expire/supersede those rows '
                + 'first — no data will be deleted.',
            );
        }
        await sequelize.query(dropLiveIndex);
        await sequelize.query(createLegacyIndex);
    },
};
