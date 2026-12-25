'use strict';

/**
 * Past Messenger chat import (2026-12-25).
 *
 * Adds:
 *  - per-shop pilot flag `shop_pilot_features.meta_history_import` (default off)
 *  - `meta_channels.connection_path` so import only runs for Pages connected
 *    through the portfolio Login configuration (five-permission config)
 *  - import markers on conversations/messages (view-only context) and
 *  - `meta_history_imports` progress/state row (one per channel) for the
 *    resumable background import job.
 *
 * Existing migrations and columns are intentionally left untouched.
 */
module.exports = {
    name: '20261225_001_meta_history_import',

    up: async (sequelize) => {
        await sequelize.query(`
            ALTER TABLE shop_pilot_features
                ADD COLUMN IF NOT EXISTS meta_history_import BOOLEAN NOT NULL DEFAULT FALSE;
        `);

        await sequelize.query(`
            ALTER TABLE meta_channels
                ADD COLUMN IF NOT EXISTS connection_path VARCHAR(16);
        `);

        await sequelize.query(`
            ALTER TABLE conversations
                ADD COLUMN IF NOT EXISTS is_history_import BOOLEAN NOT NULL DEFAULT FALSE,
                ADD COLUMN IF NOT EXISTS provider_conversation_id VARCHAR(64);
        `);
        await sequelize.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_provider_thread
                ON conversations(shop_id, meta_channel_id, provider_conversation_id)
                WHERE provider_conversation_id IS NOT NULL;
        `);
        await sequelize.query(`
            CREATE INDEX IF NOT EXISTS idx_conversations_history_import_customer
                ON conversations(shop_id, customer_id, meta_channel_id, is_history_import);
        `);

        await sequelize.query(`
            ALTER TABLE messages
                ADD COLUMN IF NOT EXISTS is_history_import BOOLEAN NOT NULL DEFAULT FALSE;
        `);
        await sequelize.query(`
            CREATE INDEX IF NOT EXISTS idx_messages_history_import
                ON messages(conversation_id, is_history_import);
        `);

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS meta_history_imports (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
                channel_id UUID NOT NULL REFERENCES meta_channels(id) ON DELETE CASCADE,
                status VARCHAR(20) NOT NULL DEFAULT 'QUEUED',
                next_cursor TEXT,
                -- Fetched conversations page awaiting per-conversation processing
                -- ({ nextCursor, hasMore, conversations:[{id,updatedTime}] }).
                -- Persisted before processing and shrunk after each conversation
                -- so a retry resumes mid-page without re-counting conversations
                -- towards the 200 cap.
                pending_page JSONB,
                pages_fetched INTEGER NOT NULL DEFAULT 0,
                conversations_seen INTEGER NOT NULL DEFAULT 0,
                conversations_imported INTEGER NOT NULL DEFAULT 0,
                conversations_skipped INTEGER NOT NULL DEFAULT 0,
                messages_seen INTEGER NOT NULL DEFAULT 0,
                messages_imported INTEGER NOT NULL DEFAULT 0,
                messages_skipped INTEGER NOT NULL DEFAULT 0,
                partial BOOLEAN NOT NULL DEFAULT TRUE,
                error_code VARCHAR(64),
                error_kind VARCHAR(32),
                started_at TIMESTAMPTZ,
                completed_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await sequelize.query(`
            ALTER TABLE meta_history_imports
                ADD COLUMN IF NOT EXISTS pending_page JSONB;
        `);
        await sequelize.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_history_imports_channel
                ON meta_history_imports(channel_id);
        `);
        await sequelize.query(`
            CREATE INDEX IF NOT EXISTS idx_meta_history_imports_shop_status
                ON meta_history_imports(shop_id, status);
        `);
    },

    down: async (sequelize) => {
        await sequelize.query('DROP TABLE IF EXISTS meta_history_imports;');
        await sequelize.query('DROP INDEX IF EXISTS idx_messages_history_import;');
        await sequelize.query('ALTER TABLE messages DROP COLUMN IF EXISTS is_history_import;');
        await sequelize.query('DROP INDEX IF EXISTS idx_conversations_history_import_customer;');
        await sequelize.query('DROP INDEX IF EXISTS idx_conversations_provider_thread;');
        await sequelize.query(`
            ALTER TABLE conversations
                DROP COLUMN IF EXISTS provider_conversation_id,
                DROP COLUMN IF EXISTS is_history_import;
        `);
        await sequelize.query('ALTER TABLE meta_channels DROP COLUMN IF EXISTS connection_path;');
        await sequelize.query('ALTER TABLE shop_pilot_features DROP COLUMN IF EXISTS meta_history_import;');
    },
};
