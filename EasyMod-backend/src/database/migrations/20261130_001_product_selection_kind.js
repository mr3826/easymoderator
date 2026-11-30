'use strict';

/**
 * Product Engine Batch 1b (PE-06/07/10) — PRODUCT_SELECTION interaction kind.
 *
 * ONE additive schema change: the closed `customer_interactions_kind_check`
 * CHECK (migration 20261025_001:40-41) gains a fifth value, 'PRODUCT_SELECTION'
 * — extending interaction KINDS is the only wall the interaction kernel has that
 * requires a migration; the select:1..select:13 / product.info / variant.info
 * OPERATIONS live in the closed JS registry (allowed_operation_ids/options JSONB)
 * and need none (contract 03 §2.1/§2.2).
 *
 * Deliberately NOT changed:
 *   - kind VARCHAR(40): 'PRODUCT_SELECTION' is 17 chars (interaction.entity.js:25);
 *   - the live-proposal UNIQUE partial index (conversation_id, kind)
 *     WHERE status IN (GENERATED,SENT,EXECUTING) (20261025_001:56-58): a new
 *     PRODUCT_SELECTION row supersedes the previous one per conversation —
 *     exactly the intended "a newer offer replaces the older" semantics;
 *   - shop_pilot_features: NO new column. PRODUCT_SELECTION reuses the existing
 *     `interaction_choices` kill switch, enforced by the resolver's
 *     dispatch-boundary re-read (interactions.service.js).
 *
 * Replace-in-place (DROP + ADD) keeps the constraint name stable. ADD validates
 * existing rows: the widened set is a strict superset of the old one, so up() can
 * never fail on live data and re-running it is idempotent. down() RE-FUSES when
 * PRODUCT_SELECTION rows would violate the restored 4-kind CHECK (states honestly
 * instead of destroying audit rows — 20261127_002 down() honesty pattern).
 *
 * Non-Postgres dialects (unit/sqlite sync path) have no such table CHECK from the
 * ORM entity; the kind gate there is the JS registry. Skip, like sibling
 * Postgres-specific constraint migrations.
 */
const CONSTRAINT = 'customer_interactions_kind_check';
const OLD_KINDS = "'CLARIFY_NEEDS', 'CHECKOUT_DECISION', 'HUMAN_SUPPORT', 'CHECKOUT_RESUME'";
const NEW_KINDS = `${OLD_KINDS}, 'PRODUCT_SELECTION'`;

const dropCheck = `
            ALTER TABLE customer_interactions
                DROP CONSTRAINT IF EXISTS ${CONSTRAINT};
        `;
const addCheck = (list) => `
            ALTER TABLE customer_interactions
                ADD CONSTRAINT ${CONSTRAINT} CHECK (kind IN (${list}));
        `;

module.exports = {
    name: '20261130_001_product_selection_kind',

    up: async (sequelize) => {
        if (sequelize.getDialect && sequelize.getDialect() !== 'postgres') return;
        await sequelize.query(dropCheck);
        await sequelize.query(addCheck(NEW_KINDS));
    },

    down: async (sequelize) => {
        if (sequelize.getDialect && sequelize.getDialect() !== 'postgres') return;
        // Honest refusal: PRODUCT_SELECTION rows already recorded customer
        // selections — the restored 4-kind CHECK cannot legally hold them.
        // Never silently delete audit rows to make a rollback "succeed".
        const [selectionRows] = await sequelize.query(`
            SELECT COUNT(*)::int AS total FROM customer_interactions
             WHERE kind = 'PRODUCT_SELECTION';
        `);
        const count = Array.isArray(selectionRows) && selectionRows[0] ? Number(selectionRows[0].total) : 0;
        if (count > 0) {
            throw new Error(
                `Cannot roll back 20261130_001: ${count} PRODUCT_SELECTION interaction row(s) exist and `
                + 'the pre-Batch-1b 4-kind CHECK would reject them. Expire/void those rows first — no data will be deleted.',
            );
        }
        await sequelize.query(dropCheck);
        await sequelize.query(addCheck(OLD_KINDS));
    },
};
