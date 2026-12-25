const { DataTypes } = require('sequelize');
const { sequelize } = require('../../utils/database/database-setup');

const Conversation = sequelize.define('Conversation', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    shop_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: {
            model: 'shops',
            key: 'id'
        },
        onDelete: 'CASCADE'
    },
    customer_id: {
        type: DataTypes.UUID,
        allowNull: true
    },
    channel: {
        type: DataTypes.STRING(20),
        allowNull: false
    },
    // Explicit FK to the specific Meta Page this conversation belongs to.
    // Nullable for legacy rows; an inbound event with a known Page must never
    // adopt an unpinned row.
    meta_channel_id: {
        type: DataTypes.UUID,
        allowNull: true,
        references: { model: 'meta_channels', key: 'id' },
        onDelete: 'SET NULL'
    },
    // Provider thread id (Graph Page conversations edge `t_*`) for imported past
    // chats. Null for live webhook conversations; unique per shop+Page when set.
    provider_conversation_id: {
        type: DataTypes.STRING(64),
        allowNull: true,
    },
    // True when this conversation was created by (or contains) the read-only
    // past-chat import. Imported messages are view-only context for AI/orders,
    // unread and scanners; see messages.is_history_import.
    is_history_import: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
    },
    title: {
        type: DataTypes.STRING(255),
        allowNull: true
    },
    status: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'active'
    },
    role: {
        type: DataTypes.ENUM('user', 'assistant', 'system'),
        allowNull: false
    },
    message: {
        type: DataTypes.TEXT,
        allowNull: false
    },
    intent: {
        type: DataTypes.STRING(50),
        allowNull: true
    },
    confidence: {
        type: DataTypes.INTEGER,
        allowNull: true
    },
    llm_used: {
        type: DataTypes.BOOLEAN,
        defaultValue: false
    },
    cache_hit: {
        type: DataTypes.BOOLEAN,
        defaultValue: false
    },
    keyword_match: {
        type: DataTypes.BOOLEAN,
        defaultValue: false
    },
    hitl: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
        comment: 'Human-in-the-loop: true = agent handling, AI auto-replies paused'
    },
    assignee_id: {
        type: DataTypes.UUID,
        allowNull: true,
        comment: 'Shop team member assigned to this conversation'
    },
    resolution_note: {
        type: DataTypes.TEXT,
        allowNull: true
    },
    resolved_at: {
        type: DataTypes.DATE,
        allowNull: true
    },
    metadata: {
        type: DataTypes.JSON,
        defaultValue: {}
    }
}, {
    tableName: 'conversations',
    underscored: true,
    timestamps: true,
    indexes: [
        {
            // Inbox list query: filter by shop + channel + status
            fields: ['shop_id', 'channel', 'status']
        },
        {
            // 24h window lookup on every inbound webhook: most recent conv for a customer
            fields: ['shop_id', 'customer_id', 'channel', 'created_at']
        },
        {
            // Phase 2: per-channel inbox filtering and routing
            fields: ['meta_channel_id']
        }
    ]
});

const Message = sequelize.define('Message', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    conversation_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: {
            model: 'conversations',
            key: 'id'
        },
        onDelete: 'CASCADE'
    },
    content: {
        type: DataTypes.TEXT,
        allowNull: false
    },
    sender: {
        type: DataTypes.ENUM('customer', 'ai', 'business'),
        allowNull: false
    },
    external_id: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: 'External platform message ID'
    },
    // Imported past-chat rows (read-only context). Excluded from AI/order
    // context, unread/needs-reply, usage, analytics, scanners and live events.
    is_history_import: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
    },
    ai_suggestion: {
        type: DataTypes.TEXT,
        allowNull: true
    },
    ai_confidence: {
        type: DataTypes.DECIMAL(3, 2),
        allowNull: true
    },
    // Provider-send truth is separate from authorship/content. Inbound and
    // legacy rows may remain NULL; outbound AI rows use this lifecycle.
    delivery_state: {
        type: DataTypes.STRING(32),
        allowNull: true,
    },
    provider_message_id: {
        type: DataTypes.STRING(255),
        allowNull: true,
    },
    delivery_source: {
        type: DataTypes.STRING(32),
        allowNull: true,
    },
    send_idempotency_key: {
        type: DataTypes.STRING(128),
        allowNull: true,
    },
    // Architect §16 — source references that grounded the AI reply.
    // Shape: [{ kind: 'rag'|'faq'|'product', id?, title?, score? }, ...]
    // NULL for non-AI messages or AI replies with no grounding (cache / greeting).
    source_references: {
        type: DataTypes.JSONB,
        allowNull: true
    },
    message_tag: {
        type: DataTypes.STRING(50),
        allowNull: true,
        comment: 'Meta message tag for out-of-24h-window messages'
    },
    metadata: {
        type: DataTypes.JSON,
        allowNull: true,
        defaultValue: {}
    },
    created_at: {
        type: DataTypes.DATE,
        defaultValue: DataTypes.NOW
    },
}, {
    tableName: 'messages',
    underscored: true,
    timestamps: true,
    createdAt: 'created_at',
    updatedAt: false,
    indexes: [
        {
            // Message list for a conversation (most common query)
            fields: ['conversation_id', 'created_at']
        },
        {
            // Idempotency: fast lookup by external platform message ID
            fields: ['external_id'],
            where: { external_id: { [require('sequelize').Op.ne]: null } }
        },
        {
            fields: ['conversation_id', 'delivery_state']
        },
        {
            fields: ['provider_message_id']
        },
        {
            unique: true,
            fields: ['conversation_id', 'send_idempotency_key'],
            where: { send_idempotency_key: { [require('sequelize').Op.ne]: null } }
        }
    ]
});

module.exports = {
    Conversation,
    Message
};
