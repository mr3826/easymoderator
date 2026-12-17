const { DataTypes } = require('sequelize');
const { sequelize } = require('../../utils/database/database-setup');

/**
 * M08 ORD-14 — the single authoritative return lifecycle row.
 *
 * History: this table had no shop_id (so it was invisible to the merchant
 * returns surface, which read order.metadata instead) and `customer_id` was
 * written from an unvalidated request body. Migration
 * 20261215_003_order_returns_lifecycle adds shop_id/reference/received_at/
 * processed_by and normalizes status to VARCHAR — the production column is
 * already VARCHAR (20260522_004 squash note), and service code validates the
 * legal set ['pending_approval','approved','rejected','received','refunded']
 * so approval (decision) stays distinct from receipt (goods back) — restock
 * happens on RECEIVED, exactly once, via order deduction provenance.
 */
const RETURN_STATUSES = ['pending_approval', 'approved', 'rejected', 'received', 'refunded'];

const OrderReturn = sequelize.define('OrderReturn', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    shop_id: {
        type: DataTypes.UUID,
        allowNull: true,
        references: {
            model: 'shops',
            key: 'id'
        },
        onDelete: 'CASCADE'
    },
    order_id: {
        type: DataTypes.UUID,
        allowNull: false
    },
    customer_id: {
        type: DataTypes.UUID,
        allowNull: true
    },
    reference: {
        type: DataTypes.STRING(60),
        allowNull: true
    },
    reason: {
        type: DataTypes.STRING(100),
        allowNull: true
    },
    items: {
        type: DataTypes.JSON,
        defaultValue: []
    },
    description: {
        type: DataTypes.TEXT,
        allowNull: true
    },
    status: {
        type: DataTypes.STRING(30),
        defaultValue: 'pending_approval'
    },
    received_at: {
        type: DataTypes.DATE,
        allowNull: true
    },
    processed_by: {
        type: DataTypes.UUID,
        allowNull: true
    }
}, {
    tableName: 'order_returns',
    underscored: true,
    timestamps: true,
    indexes: [
        { fields: ['shop_id', 'status'] },
        { fields: ['order_id'] }
    ]
});

module.exports = OrderReturn;
module.exports.RETURN_STATUSES = RETURN_STATUSES;
