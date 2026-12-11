'use strict';

/**
 * M01 independent web sessions (D-AUTH-04 Option A, ADR-0016): additive
 * channel partition on user_sessions so web browser sessions and native
 * device sessions share ONE session authority without cross-channel
 * eviction. Purely additive (runs from the candidate image while the old
 * backend still serves; rollback never downs the schema):
 *  - channel VARCHAR(10) NOT NULL DEFAULT 'native' — every pre-existing row
 *    (and every row an old backend could create) stays 'native', so old code
 *    ignores the column and new code classifies correctly.
 *  - partial index on (user_id, channel) WHERE is_active = true backs the
 *    per-channel active-session counts (native 3 / web 10).
 */
module.exports = {
    name: '20261211_001_web_session_channel',

    up: async (sequelize) => {
        await sequelize.query(`
            ALTER TABLE user_sessions
                ADD COLUMN IF NOT EXISTS channel VARCHAR(10) NOT NULL DEFAULT 'native';
        `);
        await sequelize.query(`
            CREATE INDEX IF NOT EXISTS idx_user_sessions_user_channel_active
                ON user_sessions(user_id, channel)
                WHERE is_active = true;
        `);
    },

    down: async (sequelize) => {
        await sequelize.query('DROP INDEX IF EXISTS idx_user_sessions_user_channel_active;');
        await sequelize.query('ALTER TABLE user_sessions DROP COLUMN IF EXISTS channel;');
    },
};
