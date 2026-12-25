'use strict';

/**
 * Shared Meta inbound identity/locking primitives used by BOTH the live webhook
 * handler and the separate past-chat history import path. Sharing these keeps
 * the customer 4-key lookup and the per-customer advisory lock identical so
 * concurrent webhook + import writes serialize on the same key.
 */

const { Customer } = require('../entities');
const { sequelize } = require('../../utils/database/database-setup');

/**
 * Serialize first-time customer creation for one Page-scoped identity.
 * The per-customer conversation lock needs an existing customer id, so two
 * concurrent writers (live webhook + history import) creating the same new
 * customer could otherwise race the unique index: PostgreSQL aborts the whole
 * transaction on that unique violation, breaking the import transaction.
 * Taking an identity-level transaction advisory lock BEFORE the lookup makes
 * the second writer wait, then find the customer committed by the first.
 */
async function lockCustomerIdentity({ shopId, channelType, metaChannelId, channelUserId, transaction }) {
    if (!transaction) return;
    if (sequelize?.getDialect?.() !== 'postgres' || typeof sequelize.query !== 'function') return;
    const key = [
        'customer-identity',
        shopId,
        channelType,
        metaChannelId || 'unbound',
        String(channelUserId),
    ].join(':');
    await sequelize.query(
        'SELECT pg_advisory_xact_lock(hashtextextended(:customer_identity_key, 0))',
        { replacements: { customer_identity_key: key }, transaction },
    );
}

/**
 * Resolve a customer without allowing a Page-scoped identifier to create a
 * duplicate of a pre-Page legacy row. The conditional adoption update is the
 * ownership fence when two Pages receive the same historical PSID at once.
 */
async function findOrAdoptCustomer({
    shopId,
    channelType,
    channelUserId,
    metaChannelId = null,
    defaults,
    transaction = null,
    createIfMissing = true,
}) {
    // Serialize first-time creation of this Page-scoped customer identity
    // across concurrent webhook/import/echo transactions.
    await lockCustomerIdentity({
        shopId,
        channelType,
        metaChannelId,
        channelUserId,
        transaction,
    });

    const baseWhere = {
        shop_id: shopId,
        channel_type: channelType,
        channel_user_id: String(channelUserId),
    };

    // Keep the fallback for narrow unit-test doubles and older callers. The
    // production Customer model has all three explicit methods below.
    if (typeof Customer.findOne !== 'function'
        || typeof Customer.update !== 'function'
        || (createIfMissing && typeof Customer.create !== 'function')) {
        if (!createIfMissing || typeof Customer.findOrCreate !== 'function') return null;
        const result = await Customer.findOrCreate({
            where: {
                ...baseWhere,
                ...(metaChannelId ? { meta_channel_id: metaChannelId } : {}),
            },
            defaults: {
                ...defaults,
                ...baseWhere,
                meta_channel_id: metaChannelId,
            },
            ...(transaction ? { transaction } : {}),
        });
        return Array.isArray(result) ? result[0] : result;
    }

    const findOptions = (where) => ({
        where,
        ...(transaction ? { transaction } : {}),
        ...(transaction?.LOCK?.UPDATE ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    const exactWhere = {
        ...baseWhere,
        meta_channel_id: metaChannelId || null,
    };

    let customer = await Customer.findOne(findOptions(exactWhere));
    if (customer || !metaChannelId) return customer;

    const legacyCustomer = await Customer.findOne(findOptions({
        ...baseWhere,
        meta_channel_id: null,
    }));
    if (legacyCustomer && !legacyCustomer.meta_channel_id) {
        const [adoptedCount] = await Customer.update(
            { meta_channel_id: metaChannelId },
            {
                where: {
                    id: legacyCustomer.id,
                    ...baseWhere,
                    meta_channel_id: null,
                },
                ...(transaction ? { transaction } : {}),
            },
        );
        if (adoptedCount === 1) {
            if (typeof legacyCustomer.set === 'function') legacyCustomer.set({ meta_channel_id: metaChannelId });
            else legacyCustomer.meta_channel_id = metaChannelId;
            return legacyCustomer;
        }

        // Another Page may have won the conditional adoption. Re-read only
        // the requested Page before deciding whether a new scoped row is safe.
        customer = await Customer.findOne(findOptions(exactWhere));
        if (customer) return customer;
    }

    if (!createIfMissing) return null;

    try {
        return await Customer.create({
            ...defaults,
            ...baseWhere,
            meta_channel_id: metaChannelId,
        }, transaction ? { transaction } : undefined);
    } catch (err) {
        // A concurrent create can win the Page-scoped unique index. Re-read
        // that exact Page row; never fall back to a different Page's customer.
        if (err?.name !== 'SequelizeUniqueConstraintError') throw err;
        customer = await Customer.findOne(findOptions(exactWhere));
        if (customer) return customer;
        throw err;
    }
}

const displayChannelForPlatform = (platform) => {
    if (platform === 'facebook' || platform === 'messenger') return 'Facebook';
    if (platform === 'instagram') return 'Instagram';
    return platform || 'Unknown';
};

const fallbackCustomerName = (platform, providerId = null) => {
    const prefix = platform === 'facebook' || platform === 'messenger'
        ? 'Facebook customer'
        : `${displayChannelForPlatform(platform)} customer`;
    const normalizedId = typeof providerId === 'string' ? providerId.trim() : '';
    const suffix = normalizedId.replace(/[^A-Za-z0-9]/g, '').slice(-4);
    return suffix ? `${prefix} · …${suffix}` : prefix;
};

const fallbackCustomerMetadata = ({ platform, source = 'webhook' }) => ({
    source,
    platform: platform === 'messenger' ? 'facebook' : platform,
    channel: displayChannelForPlatform(platform),
});

async function lockInboundConversationKey({ shopId, channelType, metaChannelId, customerId, transaction }) {
    if (sequelize?.getDialect?.() !== 'postgres' || typeof sequelize.query !== 'function') return;
    const key = [shopId, channelType, metaChannelId || 'unbound', customerId].join(':');
    // The 24-hour conversation window is intentionally not a unique index: a
    // shop may have multiple historical threads. Serialize only the
    // find-or-create key so two first messages cannot open two live threads.
    await sequelize.query(
        'SELECT pg_advisory_xact_lock(hashtextextended(:conversation_key, 0))',
        { replacements: { conversation_key: key }, transaction },
    );
}

module.exports = {
    findOrAdoptCustomer,
    displayChannelForPlatform,
    fallbackCustomerName,
    fallbackCustomerMetadata,
    lockInboundConversationKey,
};
