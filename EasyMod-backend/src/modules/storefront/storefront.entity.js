'use strict';

const { DataTypes } = require('sequelize');
const { sequelize } = require('../../utils/database/database-setup');

const Storefront = sequelize.define('Storefront', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
    },
    shop_id: {
        type: DataTypes.UUID,
        allowNull: false,
        unique: true,
        references: { model: 'shops', key: 'id' },
        onDelete: 'CASCADE',
    },
    slug: {
        type: DataTypes.STRING(80),
        allowNull: false,
        unique: true,
    },
    title: {
        type: DataTypes.STRING(160),
        allowNull: false,
    },
    description: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    logo_url: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    settings: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: { delivery_fee: 0 },
    },
    is_published: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
    },
    published_at: {
        type: DataTypes.DATE,
        allowNull: true,
    },
}, {
    tableName: 'storefronts',
    underscored: true,
    timestamps: true,
});

const StorefrontProduct = sequelize.define('StorefrontProduct', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
    },
    storefront_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: 'storefronts', key: 'id' },
        onDelete: 'CASCADE',
    },
    product_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: 'products', key: 'id' },
        onDelete: 'CASCADE',
    },
    variant_ids: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    position: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
}, {
    tableName: 'storefront_products',
    underscored: true,
    timestamps: true,
    indexes: [
        { unique: true, fields: ['storefront_id', 'product_id'] },
        { fields: ['storefront_id', 'position'] },
    ],
});

// Customer receipt access capability (Commerce OS Stage I). Holds NO order
// data — it maps a checkout-issued unguessable token (hash only) to a
// committed order so the buyer can reopen their receipt. Revocable by delete.
const StorefrontReceipt = sequelize.define('StorefrontReceipt', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
    },
    token_hash: {
        type: DataTypes.CHAR(64),
        allowNull: false,
        unique: true,
    },
    // M12 D1 (SF-01/SF-13): AES-256-GCM ciphertext of the random per-order
    // receipt token, so an idempotent replay returns the ORIGINAL token even
    // after key rotation. NULL on legacy rows (hash-only lookup still resolves
    // their issued links forever; replay re-derives the legacy payload-HMAC).
    token_encrypted: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    order_id: {
        type: DataTypes.UUID,
        allowNull: false,
        unique: true,
        references: { model: 'orders', key: 'id' },
        onDelete: 'CASCADE',
    },
    shop_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: 'shops', key: 'id' },
        onDelete: 'CASCADE',
    },
}, {
    tableName: 'storefront_receipts',
    underscored: true,
    timestamps: true,
    updatedAt: false,
});

// Opaque bounded-lifetime handoff reference (Commerce OS Stage G, Journey B).
// NOT authentication: it only says "this buyer arrived from a conversation this
// merchant minted a link for". No raw Messenger identifiers are stored here.
const StorefrontHandoffRef = sequelize.define('StorefrontHandoffRef', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
    },
    code_hash: {
        type: DataTypes.CHAR(64),
        allowNull: false,
        unique: true,
    },
    shop_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: 'shops', key: 'id' },
        onDelete: 'CASCADE',
    },
    conversation_id: {
        type: DataTypes.UUID,
        allowNull: true,
        references: { model: 'conversations', key: 'id' },
        onDelete: 'CASCADE',
    },
    customer_id: {
        type: DataTypes.UUID,
        allowNull: true,
        references: { model: 'customers', key: 'id' },
        onDelete: 'CASCADE',
    },
    expires_at: {
        type: DataTypes.DATE,
        allowNull: false,
    },
    uses: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
}, {
    tableName: 'storefront_handoff_refs',
    underscored: true,
    timestamps: true,
    updatedAt: false,
});

module.exports = { Storefront, StorefrontProduct, StorefrontReceipt, StorefrontHandoffRef };
