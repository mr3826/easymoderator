'use strict';

/**
 * Customer profile enrichment (Meta Graph user-profile API).
 *
 * On a customer's FIRST inbound message we create the Customer row with a
 * generic `name: 'Customer'` placeholder (conversation-state-standalone.service)
 * because the webhook payload carries only the PSID/IGSID, not a name. That left
 * every conversation showing "Customer" — the founder's "app can't detect the
 * user info" report (2026-06-12).
 *
 * This service best-effort fetches the real name + profile picture from the
 * Graph user-profile API using the page/IG access token and stores them.
 *
 * NOTE on gender: Meta removed `gender` from the Messenger user-profile API
 * years ago. With pages_messaging we can reliably get first_name / last_name /
 * profile_pic (and `name`/`username` on Instagram), but NOT gender — so we do
 * not request or store it.
 *
 * Always fire-and-forget from the hot ingest path: this MUST never throw and
 * MUST never block message processing.
 *
 * Business Asset User Profile Access is outside the current Meta review scope,
 * so this integration remains opt-in via META_USER_PROFILE_ENABLED.
 */

const axios = require('axios');
const crypto = require('crypto');
const config = require('../../config/config');
const { createLogger } = require('../../utils/structured-logger');
const Customer = require('./customer.entity');
const metaChannelService = require('../channel-providers/meta-channel.service');
const sseManager = require('../../utils/sse-manager');

const logger = createLogger('CustomerProfile');

const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || 'v22.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

const COMPLETE_PROFILE_REFRESH_MS = 24 * 60 * 60 * 1000;
const PROFILE_RETRY_MS = 60 * 60 * 1000;
const inFlightEnrichments = new Map();

const appsecretProof = (token) => {
    const secret = config.metaAppSecret || process.env.META_APP_SECRET;
    if (!secret) return undefined;
    return crypto.createHmac('sha256', secret).update(token).digest('hex');
};

const isPlaceholderName = (name) => {
    if (!name) return true;
    const normalized = String(name).trim().toLowerCase();
    return normalized === 'customer'
        || normalized.startsWith('customer ')
        || normalized === 'facebook user'
        || normalized.startsWith('facebook customer ·')
        || normalized === 'messenger user'
        || normalized === 'instagram user';
};

const hasAllProfileFields = (metadata = {}) =>
    Boolean(metadata.first_name && metadata.last_name && metadata.profile_pic);

const parseMetadataTime = (value) => {
    if (typeof value !== 'string' || !value) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Decide whether a profile lookup is due. Complete records are refreshed after
 * a bounded TTL so expiring image URLs are renewed; incomplete/negative records
 * are retried at most once per retry window instead of on every inbound message.
 */
const needsProfileRefresh = (metadata = {}, now = Date.now()) => {
    const safeMetadata = metadata && typeof metadata === 'object' ? metadata : {};
    if (hasAllProfileFields(safeMetadata)) {
        const syncedAt = parseMetadataTime(safeMetadata.profile_synced_at);
        return syncedAt === null || now - syncedAt >= COMPLETE_PROFILE_REFRESH_MS;
    }
    const lastAttempt = Math.max(
        parseMetadataTime(safeMetadata.profile_last_attempt_at) ?? Number.NEGATIVE_INFINITY,
        parseMetadataTime(safeMetadata.profile_synced_at) ?? Number.NEGATIVE_INFINITY,
    );
    return !Number.isFinite(lastAttempt) || now - lastAttempt >= PROFILE_RETRY_MS;
};

const safeProfilePicUrl = (value) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!/^https:\/\//i.test(trimmed)) return null;
    return trimmed;
};

const normalizedChannelType = (platform) => (platform === 'facebook' ? 'messenger' : platform);

const channelTypeMatches = (customerChannelType, platform) => {
    if (!customerChannelType) return true;
    const normalized = normalizedChannelType(platform);
    const allowed = new Set([normalized, platform, normalized === 'messenger' ? 'facebook' : 'messenger'].filter(Boolean));
    return allowed.has(customerChannelType);
};

const customerScopeWhere = ({ customerId, shopId, metaChannelId }) => ({
    id: customerId,
    ...(shopId ? { shop_id: shopId } : {}),
    ...(metaChannelId ? { meta_channel_id: metaChannelId } : {}),
});

const identityMatches = (customer, { shopId, metaChannelId, platform, psid }) => {
    if (!customer) return false;
    if (shopId && customer.shop_id != null && String(customer.shop_id) !== String(shopId)) return false;
    if (!channelTypeMatches(customer.channel_type, platform)) return false;
    if (customer.channel_user_id && String(customer.channel_user_id) !== String(psid)) return false;
    if (metaChannelId && customer.meta_channel_id != null
        && String(customer.meta_channel_id) !== String(metaChannelId)) return false;
    return true;
};

async function loadScopedCustomer({ customerId, shopId, metaChannelId, options = {} }) {
    const where = customerScopeWhere({ customerId, shopId, metaChannelId });
    if (typeof Customer.findOne === 'function') {
        return Customer.findOne({ where, ...options });
    }
    if (!options.transaction && typeof Customer.findByPk === 'function') {
        return Customer.findByPk(customerId);
    }
    return null;
}

/**
 * Re-read and lock the customer row before writing. The Graph fetch can take
 * seconds, during which a merchant may edit the name/metadata or a data-deletion
 * request may remove the row. Merging onto a fresh row preserves those edits.
 */
async function commitProfileResult(scope, identity, apply) {
    const run = async (transaction = null) => {
        const fresh = await loadScopedCustomer({
            ...scope,
            options: transaction
                ? { transaction, lock: transaction.LOCK?.UPDATE ?? true }
                : {},
        });
        if (!fresh || !identityMatches(fresh, identity)) return null;
        return apply(fresh, transaction);
    };

    const sequelize = Customer.sequelize;
    if (sequelize && typeof sequelize.transaction === 'function') {
        return sequelize.transaction((transaction) => run(transaction));
    }
    return run(null);
}

// Resolve the exact Page channel, and therefore the token, for this customer.
async function resolveChannel({ metaChannelId, shopId, platform }) {
    const normalized = platform === 'messenger' ? 'facebook' : platform;
    if (metaChannelId) {
        return metaChannelService.findConnectedById(metaChannelId, {
            shopId,
            platform: normalized,
        });
    }
    if (shopId && normalized) {
        return metaChannelService.findUniqueConnectedByShopAndPlatform(shopId, normalized);
    }
    return null;
}

function normalizeGraphProfile(data = {}) {
    const firstName = typeof data.first_name === 'string' && data.first_name.trim()
        ? data.first_name.trim()
        : null;
    const lastName = typeof data.last_name === 'string' && data.last_name.trim()
        ? data.last_name.trim()
        : null;
    const fullName = (typeof data.name === 'string' && data.name.trim())
        || [firstName, lastName].filter(Boolean).join(' ').trim()
        || null;
    const profilePic = safeProfilePicUrl(data.profile_pic);
    return { firstName, lastName, fullName, profilePic };
}

/**
 * Fetch and persist the real customer name + profile picture from Meta.
 *
 * @param {object}  args
 * @param {string}  args.customerId    - Customer row id (already created)
 * @param {string}  [args.metaChannelId]
 * @param {string}  args.shopId        - tenant scope for the customer and channel
 * @param {string}  args.platform      - 'messenger' | 'facebook'; required with metaChannelId
 * @param {string}  args.psid          - platform user id (PSID / IGSID)
 * @returns {Promise<boolean>} true when profile data was persisted
 */
async function enrichCustomerNameFromMeta({ customerId, metaChannelId, shopId, platform, psid }) {
    if (process.env.META_USER_PROFILE_ENABLED !== 'true') return false;
    if (!customerId || !psid || !shopId) return false;

    const key = [shopId, metaChannelId || 'unbound', customerId, psid].join(':');
    const existing = inFlightEnrichments.get(key);
    if (existing) return existing;

    const task = runEnrichment({ customerId, metaChannelId, shopId, platform, psid })
        .finally(() => {
            if (inFlightEnrichments.get(key) === task) inFlightEnrichments.delete(key);
        });
    inFlightEnrichments.set(key, task);
    return task;
}

async function runEnrichment({ customerId, metaChannelId, shopId, platform, psid }) {
    try {
        const scope = { customerId, shopId, metaChannelId };
        const identity = { shopId, metaChannelId, platform, psid };
        const customer = await loadScopedCustomer(scope);
        if (!customer || !identityMatches(customer, identity)) return false;

        const now = Date.now();
        const nowIso = new Date(now).toISOString();
        if (!needsProfileRefresh(customer.metadata || {}, now)) return false;

        const channel = await resolveChannel({ metaChannelId, shopId, platform });
        const token = channel?.page_access_token_ct; // entity getter decrypts
        if (!token) return false;

        const params = {
            fields: 'first_name,last_name,name,profile_pic',
            access_token: token,
        };
        const proof = appsecretProof(token);
        if (proof) params.appsecret_proof = proof;

        let resp;
        try {
            resp = await axios.get(`${GRAPH_BASE}/${encodeURIComponent(psid)}`, {
                params,
                timeout: 5000,
            });
        } catch (err) {
            const status = err?.response?.status ?? null;
            const code = err?.response?.data?.error?.code ?? err?.code ?? 'REQUEST_FAILED';
            await commitProfileResult(scope, identity, async (fresh, transaction) => {
                const meta = { ...(fresh.metadata || {}) };
                meta.profile_last_attempt_at = nowIso;
                meta.profile_last_error = String(code).slice(0, 40);
                if (typeof meta.profile_complete !== 'boolean') meta.profile_complete = false;
                const update = { metadata: meta };
                if (transaction) await fresh.update(update, { transaction });
                else await fresh.update(update);
                return false;
            });
            logger.warn('Meta profile enrichment skipped', {
                customerId,
                status,
                code,
            });
            return false;
        }

        const profile = normalizeGraphProfile(resp?.data || {});
        const hasProfileFields = Boolean(profile.firstName || profile.lastName || profile.fullName || profile.profilePic);
        const result = await commitProfileResult(scope, identity, async (fresh, transaction) => {
            const meta = { ...(fresh.metadata || {}) };
            if (hasProfileFields) {
                if (profile.firstName) meta.first_name = profile.firstName;
                if (profile.lastName) meta.last_name = profile.lastName;
                if (profile.profilePic) meta.profile_pic = profile.profilePic;
                meta.profile_synced_at = nowIso;
                delete meta.profile_last_error;
            } else {
                meta.profile_last_error = 'EMPTY_PROFILE';
            }
            meta.profile_last_attempt_at = nowIso;
            meta.profile_complete = hasAllProfileFields(meta);

            const shouldUpdateName = hasProfileFields && isPlaceholderName(fresh.name) && profile.fullName;
            const update = { metadata: meta };
            if (shouldUpdateName) update.name = profile.fullName;

            if (transaction) await fresh.update(update, { transaction });
            else await fresh.update(update);
            return {
                updated: hasProfileFields,
                name: update.name || fresh.name,
                profilePic: meta.profile_pic || null,
                updatedName: Boolean(shouldUpdateName),
            };
        });

        if (!result || !result.updated) return false;

        if (shopId) {
            sseManager.emit(shopId, 'customer_updated', {
                customer_id: customerId,
                name: result.name,
                profile_pic: result.profilePic,
                meta_channel_id: metaChannelId || null,
            });
        }
        logger.info('Enriched customer profile from Meta', {
            customerId,
            updatedName: result.updatedName,
            hasPic: Boolean(profile.profilePic),
        });
        return true;
    } catch (err) {
        // The user-profile API commonly 403s without the right permission/role or
        // when the user never messaged the page from this token — never fatal.
        logger.warn('Meta profile enrichment skipped', {
            customerId,
            code: err?.response?.data?.error?.code || err?.code || 'UNEXPECTED',
        });
        return false;
    }
}

module.exports = {
    enrichCustomerNameFromMeta,
    isPlaceholderName,
    needsProfileRefresh,
    _private: {
        COMPLETE_PROFILE_REFRESH_MS,
        PROFILE_RETRY_MS,
        inFlightEnrichments,
    },
};
