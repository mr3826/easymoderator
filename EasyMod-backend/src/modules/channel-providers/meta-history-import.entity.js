'use strict';

const { DataTypes } = require('sequelize');
const { sequelize } = require('../../utils/database/database-setup');

/**
 * One resumable past-Messenger-import state row per Meta channel. The row is
 * platform-owned operational state; counters are informational progress for
 * the merchant UI and `next_cursor` is the Graph conversations-edge `after`
 * cursor so a crashed/retried job resumes from the last completed page.
 */
const MetaHistoryImport = sequelize.define('MetaHistoryImport', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
    },
    shop_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: 'shops', key: 'id' },
        onDelete: 'CASCADE',
    },
    channel_id: {
        type: DataTypes.UUID,
        allowNull: false,
        unique: true,
        references: { model: 'meta_channels', key: 'id' },
        onDelete: 'CASCADE',
    },
    status: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'QUEUED',
    },
    next_cursor: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    // Fetched conversations page awaiting processing: { nextCursor, hasMore,
    // conversations: [{ id, updatedTime }] }. Cleared on page completion so a
    // mid-page retry never refetches/recounts already counted conversations.
    pending_page: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
    pages_fetched: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    conversations_seen: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    conversations_imported: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    conversations_skipped: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    messages_seen: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    messages_imported: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    messages_skipped: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    partial: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
    },
    error_code: {
        type: DataTypes.STRING(64),
        allowNull: true,
    },
    error_kind: {
        type: DataTypes.STRING(32),
        allowNull: true,
    },
    started_at: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    completed_at: {
        type: DataTypes.DATE,
        allowNull: true,
    },
}, {
    tableName: 'meta_history_imports',
    underscored: true,
    timestamps: true,
    createdAt: 'created_at',
    updatedAt: 'updated_at',
});

module.exports = MetaHistoryImport;
