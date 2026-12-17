const { DataTypes } = require('sequelize');
const { sequelize } = require('../../utils/database/database-setup');

const Invoice = sequelize.define('Invoice', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    subscription_id: {
        type: DataTypes.UUID,
        // M08 ORD-04: order-based invoices (manual order confirm) belong to a
        // SHOP, not to a subscription. This column was allowNull:false while
        // the confirm path passed null — and because that failure was caught
        // and logged into the void, NO ORDER INVOICE was ever actually created
        // in production. The constraint is the bug, not the data.
        allowNull: true,
        references: {
            model: 'subscriptions',
            key: 'id'
        },
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE'
    },
    shop_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: {
            model: 'shops',
            key: 'id'
        },
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE'
    },
    invoice_number: {
        type: DataTypes.STRING,
        allowNull: false,
        unique: true
    },
    billing_period: {
        type: DataTypes.STRING,
        allowNull: false
    },
    // Explicit date range used by checkExistingInvoice() to prevent duplicate generation.
    // billing_period (STRING) is kept for display; these columns drive dedup logic.
    billing_period_start: {
        type: DataTypes.DATE,
        allowNull: true
    },
    billing_period_end: {
        type: DataTypes.DATE,
        allowNull: true
    },
    invoice_type: {
        type: DataTypes.STRING,
        allowNull: false,
        defaultValue: 'Monthly subscription'
    },
    amount: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0
    },
    base_amount: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0
    },
    extra_usage_amount: {
        type: DataTypes.DECIMAL(10, 2),
        defaultValue: 0
    },
    addon_amount: {
        type: DataTypes.DECIMAL(10, 2),
        defaultValue: 0
    },
    status: {
        type: DataTypes.ENUM('pending', 'paid', 'cancelled', 'overdue'),
        allowNull: false,
        defaultValue: 'pending'
    },
    due_date: {
        type: DataTypes.DATE,
        allowNull: false
    },
    paid_at: {
        type: DataTypes.DATE,
        allowNull: true
    },
    payment_method: {
        type: DataTypes.STRING,
        allowNull: true
    },
    payment_id: {
        type: DataTypes.STRING,
        allowNull: true
    },
    bkash_url: {
        type: DataTypes.STRING,
        allowNull: true
    },
    checkout_lease_id: {
        type: DataTypes.STRING,
        allowNull: true
    },
    checkout_lease_expires_at: {
        type: DataTypes.DATE,
        allowNull: true
    },
    transaction_id: {
        type: DataTypes.STRING,
        allowNull: true
    },
    notes: {
        type: DataTypes.TEXT,
        allowNull: true
    },
    metadata: {
        type: DataTypes.JSON,
        allowNull: true,
        defaultValue: {}
    },
    created_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW
    },
    updated_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW
    }
}, {
    tableName: 'invoices',
    timestamps: true,
    underscored: true,
    indexes: [
        {
            fields: ['shop_id']
        },
        {
            fields: ['subscription_id']
        },
        {
            fields: ['status']
        },
        {
            fields: ['invoice_number']
        },
        // Composite index for checkExistingInvoice() duplicate detection query
        {
            fields: ['subscription_id', 'billing_period_start'],
            name: 'idx_invoices_subscription_period'
        }
    ]
});

module.exports = Invoice;
