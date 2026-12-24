'use strict';

/**
 * Per-shop allowlist for the Main App App Review Meta features.
 *
 * Reuses the existing platform-controlled shop_pilot_features table (ADR-0009)
 * so the two new Meta feature gates can be limited to an explicit allowlist of
 * shops without enabling them for existing merchants:
 *   - meta_portfolio_discovery — opt-in Business Portfolio discovery flow
 *   - meta_page_post_reference — read-only Page post reference in the Inbox
 *
 * Both default FALSE. A missing row reads as every feature off. The env
 * switches (META_PORTFOLIO_DISCOVERY_ENABLED, META_PAGE_POST_REFERENCE_ENABLED)
 * remain global master switches; effective availability requires both the env
 * switch and the per-shop flag.
 *
 * Reversal: drop the two columns. No existing data touched.
 */
module.exports = {
    name: '20261224_001_meta_review_pilot_flags',

    async up(sequelize) {
        await sequelize.query(`
            ALTER TABLE shop_pilot_features
                ADD COLUMN IF NOT EXISTS meta_portfolio_discovery BOOLEAN NOT NULL DEFAULT FALSE,
                ADD COLUMN IF NOT EXISTS meta_page_post_reference BOOLEAN NOT NULL DEFAULT FALSE;
        `);
    },

    async down(sequelize) {
        await sequelize.query(`
            ALTER TABLE shop_pilot_features
                DROP COLUMN IF EXISTS meta_portfolio_discovery,
                DROP COLUMN IF EXISTS meta_page_post_reference;
        `);
    },
};
