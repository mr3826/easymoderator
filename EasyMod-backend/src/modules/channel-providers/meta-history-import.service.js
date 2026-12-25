'use strict';

/**
 * Past Messenger chat import (separate from the live webhook ingest path).
 *
 * Scope (decision 1): conversations updated in the last 90 days, at most 200
 * per Page, latest 20 messages each. Everything is labelled partial.
 *
 * Side-effect rules (decision 2): imported rows are view-only context. This
 * module NEVER calls storeIncomingMessage, usage metering, consent opt-in/out
 * writers, SSE, analytics, notifications, queues or AI/order flows. It only
 * creates/updates Customer, Conversation and Message rows plus its own
 * progress row, and advances the existing 24h window clock (last_inbound_at)
 * from real customer message times without creating consent records.
 */

const { Op } = require('sequelize');
const { sequelize } = require('../../utils/database/database-setup');
const {
    Customer,
    MetaChannel,
    MetaHistoryImport,
    Conversation,
    Message,
} = require('../entities');
const { createLogger } = require('../../utils/structured-logger');
const { AppError } = require('../../utils/AppError');
const { getProvider } = require('./provider.registry');
const { isHistoryImportAvailable } = require('./meta-portfolio-discovery.service');
const { classifyMetaGraphError } = require('./meta-graph-errors');
const {
    findOrAdoptCustomer,
    fallbackCustomerName,
    fallbackCustomerMetadata,
    lockInboundConversationKey,
} = require('../integration/meta-inbound.shared');
const {
    HISTORY_IMPORT_LOOKBACK_DAYS,
    HISTORY_IMPORT_MAX_CONVERSATIONS,
    HISTORY_IMPORT_MAX_MESSAGES_PER_CONVERSATION,
    HISTORY_IMPORT_CONVERSATIONS_PAGE_SIZE,
    HISTORY_IMPORT_STATUSES,
    HISTORY_IMPORT_ERROR_CODES,
    historyImportGraphDelayMs,
} = require('./meta-history-import.constants');

const logger = createLogger('MetaHistoryImport');

const RECONNECT_ERROR_CODES = new Set([
    HISTORY_IMPORT_ERROR_CODES.PERMISSION_DENIED,
    HISTORY_IMPORT_ERROR_CODES.TOKEN_INVALID,
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeObject(value) {
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (_) {
            return {};
        }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return value;
}

function isEligibleChannel(channel) {
    return Boolean(
        channel
        && channel.platform === 'facebook'
        && channel.status === 'CONNECTED'
        && channel.page_access_token_ct
        && channel.connection_path === 'portfolio',
    );
}

function eligibilityReason(channel) {
    if (!channel) return 'CHANNEL_NOT_FOUND';
    if (channel.connection_path !== 'portfolio') return 'PORTFOLIO_CONNECTION_REQUIRED';
    if (channel.platform !== 'facebook' || channel.status !== 'CONNECTED' || !channel.page_access_token_ct) {
        return 'CHANNEL_NOT_CONNECTED';
    }
    return null;
}

function iso(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function serializeStatus(row, channel) {
    const status = row?.status || HISTORY_IMPORT_STATUSES.NOT_STARTED;
    const errorCode = row?.error_code || null;
    return {
        channelId: channel.id,
        eligible: isEligibleChannel(channel),
        reason: eligibilityReason(channel),
        status,
        partial: true,
        progress: {
            pagesFetched: Number(row?.pages_fetched) || 0,
            conversationsSeen: Number(row?.conversations_seen) || 0,
            conversationsImported: Number(row?.conversations_imported) || 0,
            conversationsSkipped: Number(row?.conversations_skipped) || 0,
            messagesSeen: Number(row?.messages_seen) || 0,
            messagesImported: Number(row?.messages_imported) || 0,
            messagesSkipped: Number(row?.messages_skipped) || 0,
        },
        error: errorCode
            ? {
                code: errorCode,
                kind: row?.error_kind || null,
                reconnectRequired: RECONNECT_ERROR_CODES.has(errorCode),
            }
            : null,
        limits: {
            lookbackDays: HISTORY_IMPORT_LOOKBACK_DAYS,
            maxConversations: HISTORY_IMPORT_MAX_CONVERSATIONS,
            maxMessagesPerConversation: HISTORY_IMPORT_MAX_MESSAGES_PER_CONVERSATION,
        },
        startedAt: iso(row?.started_at),
        completedAt: iso(row?.completed_at),
        updatedAt: iso(row?.updated_at),
    };
}

async function findRow(channel) {
    if (typeof MetaHistoryImport?.findOne !== 'function') return null;
    return MetaHistoryImport.findOne({ where: { channel_id: channel.id, shop_id: channel.shop_id } });
}

async function getStatus({ shopId, channel }) {
    const row = await findRow(channel);
    return serializeStatus(row, channel);
}

async function ensureQueuedRow({ shopId, channelId, allowResume }) {
    let row = await MetaHistoryImport.findOne({ where: { channel_id: channelId, shop_id: shopId } });
    if (!row) {
        try {
            row = await MetaHistoryImport.create({
                shop_id: shopId,
                channel_id: channelId,
                status: HISTORY_IMPORT_STATUSES.QUEUED,
                partial: true,
            });
        } catch (err) {
            if (err?.name !== 'SequelizeUniqueConstraintError') throw err;
            row = await MetaHistoryImport.findOne({ where: { channel_id: channelId, shop_id: shopId } });
        }
    }
    if (!row) return null;
    if (row.status === HISTORY_IMPORT_STATUSES.COMPLETED) return row;
    if (row.status === HISTORY_IMPORT_STATUSES.FAILED) {
        if (!allowResume) return row;
        if (row.error_kind === 'completed_elsewhere') return row;
        await row.update({
            status: HISTORY_IMPORT_STATUSES.QUEUED,
            error_code: null,
            error_kind: null,
            completed_at: null,
        });
    } else if (row.status !== HISTORY_IMPORT_STATUSES.QUEUED && row.status !== HISTORY_IMPORT_STATUSES.RUNNING) {
        await row.update({ status: HISTORY_IMPORT_STATUSES.QUEUED, error_code: null, error_kind: null });
    }
    return row;
}

async function enqueueRow(row, { delayMs = 0 } = {}) {
    const { enqueueHistoryImport } = require('../../jobs/meta-history-import.queue');
    await enqueueHistoryImport({
        shopId: row.shop_id,
        channelId: row.channel_id,
        delayMs,
    });
}

/**
 * User-initiated start/resume from the Inbox button. Enforces env + per-shop
 * gate and portfolio-connected Page eligibility on the server.
 */
async function startHistoryImport({ shopId, channel }) {
    if (!(await isHistoryImportAvailable(shopId))) {
        throw new AppError('Past chat import is not enabled for this shop', 409, 'FEATURE_DISABLED');
    }
    if (!isEligibleChannel(channel)) {
        throw new AppError(
            'Connect this Page through Business Portfolio to import past chats.',
            409,
            'HISTORY_IMPORT_PORTFOLIO_REQUIRED',
        );
    }
    const row = await ensureQueuedRow({ shopId, channelId: channel.id, allowResume: true });
    if (!row) throw new AppError('Past chat import is unavailable', 503, 'HISTORY_IMPORT_UNAVAILABLE');
    if (row.status !== HISTORY_IMPORT_STATUSES.COMPLETED) {
        try {
            await enqueueRow(row);
        } catch (err) {
            await row.update({
                status: HISTORY_IMPORT_STATUSES.FAILED,
                error_code: HISTORY_IMPORT_ERROR_CODES.TEMPORARILY_UNAVAILABLE,
                error_kind: 'temporary',
            }).catch(() => {});
            logger.warn('History import enqueue failed', { shopId, channelId: channel.id });
            throw new AppError('Past chat import is temporarily unavailable', 503, 'HISTORY_IMPORT_UNAVAILABLE');
        }
    }
    return serializeStatus(row, channel);
}

/**
 * Automatic enqueue after a portfolio connection is saved. Non-fatal for the
 * connect flow: never blocks or fails the connection.
 */
async function autoEnqueueAfterConnect({ channel, shopId }) {
    try {
        if (!(await isHistoryImportAvailable(shopId))) return { enqueued: false, reason: 'GATE_OFF' };
        if (!isEligibleChannel(channel)) return { enqueued: false, reason: 'NOT_ELIGIBLE' };
        const existing = await findRow(channel);
        if (existing?.status === HISTORY_IMPORT_STATUSES.COMPLETED) {
            return { enqueued: false, reason: 'COMPLETED' };
        }
        if (existing?.status === HISTORY_IMPORT_STATUSES.RUNNING
            || existing?.status === HISTORY_IMPORT_STATUSES.QUEUED) {
            await enqueueRow(existing);
            return { enqueued: true, resumed: false };
        }
        const resumableFailed = existing?.status === HISTORY_IMPORT_STATUSES.FAILED
            && ['reconnect_required', 'cancelled'].includes(existing.error_kind);
        const row = await ensureQueuedRow({
            shopId,
            channelId: channel.id,
            allowResume: resumableFailed,
        });
        if (!row || row.status === HISTORY_IMPORT_STATUSES.COMPLETED) {
            return { enqueued: false, reason: 'NOT_RESUMABLE' };
        }
        if (row.status !== HISTORY_IMPORT_STATUSES.QUEUED) {
            return { enqueued: false, reason: 'NOT_RESUMABLE' };
        }
        await enqueueRow(row);
        return { enqueued: true, resumed: Boolean(existing) };
    } catch (err) {
        logger.warn('History import auto-enqueue skipped', {
            shopId,
            channelId: channel?.id || null,
            error: err?.message,
        });
        return { enqueued: false, reason: 'ERROR' };
    }
}

/**
 * Disconnect/deauth cleanup: drop a queued job and mark an unfinished row as
 * cancelled (resumable after a portfolio reconnect). Imported inbox data is
 * retained, matching existing disconnect behaviour.
 */
async function cancelForChannel({ channelId, shopId, reason = 'CHANNEL_DISCONNECTED' }) {
    try {
        const { removeHistoryImportJob } = require('../../jobs/meta-history-import.queue');
        await removeHistoryImportJob(channelId);
    } catch (_) { /* non-fatal */ }
    try {
        const row = await MetaHistoryImport.findOne({ where: { channel_id: channelId, shop_id: shopId } });
        if (!row) return;
        if (row.status === HISTORY_IMPORT_STATUSES.QUEUED || row.status === HISTORY_IMPORT_STATUSES.RUNNING) {
            await row.update({
                status: HISTORY_IMPORT_STATUSES.FAILED,
                error_code: reason,
                error_kind: 'cancelled',
            });
        }
    } catch (err) {
        logger.warn('History import cancel failed (non-fatal)', { channelId, error: err?.message });
    }
}

/**
 * Advance the existing server 24h clock ONLY forward from a real customer
 * message timestamp. Never creates a consent record and never changes
 * opted_in / opted_out_at (STOP is preserved). Returns { allowed, at } so the
 * conversation metadata clock (UI) can stay in agreement with the policy clock.
 */
async function advanceConsentLastInboundAt({ customerId, shopId, atMs, transaction }) {
    if (!Number.isFinite(atMs)) return { allowed: false, at: null };
    const customer = await Customer.findOne({
        where: { id: customerId, shop_id: shopId },
        transaction,
        lock: transaction?.LOCK?.UPDATE,
    });
    if (!customer) return { allowed: false, at: null };
    const consent = normalizeObject(customer.messaging_consent);
    const facebook = consent.facebook;
    if (!facebook || typeof facebook !== 'object' || Array.isArray(facebook)) {
        // No consent record exists: never create opt-in/opt-out state here.
        return { allowed: false, at: null };
    }
    const existingMs = facebook.last_inbound_at ? Date.parse(facebook.last_inbound_at) : NaN;
    if (Number.isFinite(existingMs) && existingMs >= atMs) {
        return { allowed: true, at: new Date(existingMs).toISOString() };
    }
    const nextAt = new Date(atMs).toISOString();
    customer.messaging_consent = {
        ...consent,
        facebook: {
            ...facebook,
            last_inbound_at: nextAt,
        },
    };
    if (typeof customer.changed === 'function') customer.changed('messaging_consent', true);
    // Preserve the customer's real updated_at: saving consent must not stamp
    // import-time onto a row whose real timeline is historical.
    const previousCustomerUpdatedAt = customer.updatedAt || customer.updated_at;
    await customer.save({ transaction });
    if (previousCustomerUpdatedAt && Number.isFinite(new Date(previousCustomerUpdatedAt).getTime())) {
        await sequelize.query(
            'UPDATE customers SET updated_at = :updatedAt WHERE id = :id AND shop_id = :shopId',
            {
                replacements: {
                    updatedAt: new Date(previousCustomerUpdatedAt),
                    id: customer.id,
                    shopId,
                },
                transaction,
            },
        );
    }
    return { allowed: true, at: nextAt };
}

function sanitizeHistoryAttachments(attachments) {
    if (!Array.isArray(attachments)) return [];
    return attachments.slice(0, 10).map((attachment) => ({
        type: ['image', 'video', 'audio', 'file'].includes(attachment?.type) ? attachment.type : 'file',
        name: typeof attachment?.name === 'string' ? attachment.name.slice(0, 200) : null,
        mime_type: typeof attachment?.mime_type === 'string' ? attachment.mime_type.slice(0, 100) : null,
        placeholder: true,
    }));
}

function buildImportedMessageRow({ raw, psid, pageId }) {
    const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
    if (!id || id.length > 255) return { skip: 'INVALID_ID' };
    const createdMs = raw?.createdTime ? Date.parse(raw.createdTime) : NaN;
    if (!Number.isFinite(createdMs)) return { skip: 'INVALID_TIME' };
    let sender;
    if (raw.fromId && String(raw.fromId) === pageId) sender = 'business';
    else if (raw.fromId && String(raw.fromId) === psid) sender = 'customer';
    else return { skip: 'UNKNOWN_SENDER' };

    const text = typeof raw.text === 'string' ? raw.text : '';
    const attachments = sanitizeHistoryAttachments(raw.attachments);
    if (!text.trim() && attachments.length === 0) return { skip: 'EMPTY' };
    const messageType = attachments.length > 0 ? attachments[0].type : 'text';
    const metadata = {
        history_import: true,
        ...(attachments.length > 0 ? {
            attachments,
            message_type: messageType,
            media_kind: messageType,
        } : {}),
    };
    return {
        id,
        sender,
        createdMs,
        createdAt: new Date(createdMs),
        content: text,
        messageType,
        attachments,
        metadata,
    };
}

/**
 * Import one provider conversation inside a single transaction under the same
 * per-customer advisory lock as the live webhook. Idempotent: dedupes against
 * BOTH external_id and provider_message_id across every conversation of this
 * customer on this Page.
 */
async function importConversationThread({ shopId, channel, providerConversationId, rawMessages }) {
    const pageId = String(channel.meta_asset_id);
    const raw = Array.isArray(rawMessages) ? rawMessages : [];
    const messagesSeen = raw.length;
    const providerId = String(providerConversationId || '').trim();
    if (!providerId || providerId.length > 64) {
        return { createdConversation: false, skipped: 'INVALID_THREAD', messagesSeen, messagesImported: 0, messagesSkipped: messagesSeen };
    }

    const pageProfile = pageId;
    const fromIds = new Set();
    for (const item of raw) {
        if (item?.fromId && String(item.fromId) !== pageProfile) fromIds.add(String(item.fromId));
    }
    if (fromIds.size === 0) {
        return { createdConversation: false, skipped: 'NO_CUSTOMER', messagesSeen, messagesImported: 0, messagesSkipped: messagesSeen };
    }
    if (fromIds.size > 1) {
        return { createdConversation: false, skipped: 'AMBIGUOUS_PARTICIPANTS', messagesSeen, messagesImported: 0, messagesSkipped: messagesSeen };
    }
    const psid = [...fromIds][0];
    if (!psid || psid.length > 255) {
        return { createdConversation: false, skipped: 'INVALID_CUSTOMER', messagesSeen, messagesImported: 0, messagesSkipped: messagesSeen };
    }

    const validMessages = [];
    let invalidSkipped = 0;
    for (const item of raw) {
        const row = buildImportedMessageRow({ raw: item, psid, pageId: pageProfile });
        if (row.skip) invalidSkipped += 1;
        else validMessages.push(row);
    }
    validMessages.sort((a, b) => a.createdMs - b.createdMs);
    if (validMessages.length === 0) {
        return { createdConversation: false, skipped: 'NO_VALID_MESSAGES', messagesSeen, messagesImported: 0, messagesSkipped: messagesSeen };
    }

    const newestMessage = validMessages[validMessages.length - 1];
    const newestAtMs = newestMessage.createdMs;
    const latestCustomerMs = validMessages
        .filter((message) => message.sender === 'customer')
        .reduce((max, message) => Math.max(max, message.createdMs), -Infinity);
    const preview = newestMessage.content.trim()
        ? newestMessage.content
        : (newestMessage.attachments.length > 0 ? '[Attachment]' : '');
    const newestIso = new Date(newestAtMs).toISOString();

    return sequelize.transaction(async (transaction) => {
        const customer = await findOrAdoptCustomer({
            shopId,
            channelType: 'messenger',
            channelUserId: psid,
            metaChannelId: channel.id,
            defaults: {
                name: fallbackCustomerName('messenger', psid),
                metadata: fallbackCustomerMetadata({ platform: 'messenger', source: 'history_import' }),
            },
            transaction,
            createIfMissing: true,
        });
        if (!customer) {
            return { createdConversation: false, skipped: 'CUSTOMER_UNAVAILABLE', messagesSeen, messagesImported: 0, messagesSkipped: messagesSeen };
        }
        await lockInboundConversationKey({
            shopId,
            channelType: 'messenger',
            metaChannelId: channel.id,
            customerId: customer.id,
            transaction,
        });

        let conversation = await Conversation.findOne({
            where: {
                shop_id: shopId,
                meta_channel_id: channel.id,
                provider_conversation_id: providerId,
            },
            ...(transaction?.LOCK?.UPDATE ? { transaction, lock: transaction.LOCK.UPDATE } : { transaction }),
        });
        if (conversation && conversation.customer_id !== customer.id) {
            return { createdConversation: false, skipped: 'THREAD_CUSTOMER_MISMATCH', messagesSeen, messagesImported: 0, messagesSkipped: messagesSeen };
        }

        const customerConversations = await Conversation.findAll({
            where: {
                shop_id: shopId,
                customer_id: customer.id,
                channel: 'messenger',
                meta_channel_id: channel.id,
            },
            attributes: ['id'],
            transaction,
        });
        const conversationIds = customerConversations.map((row) => row.id);
        const mids = validMessages.map((message) => message.id);
        const existingByMid = conversationIds.length > 0
            ? await Message.findAll({
                where: {
                    conversation_id: { [Op.in]: conversationIds },
                    [Op.or]: [
                        { external_id: { [Op.in]: mids } },
                        { provider_message_id: { [Op.in]: mids } },
                    ],
                },
                attributes: ['id', 'conversation_id', 'external_id', 'provider_message_id'],
                transaction,
            })
            : [];
        const existingMidSet = new Set();
        for (const row of existingByMid) {
            if (row.external_id) existingMidSet.add(String(row.external_id));
            if (row.provider_message_id) existingMidSet.add(String(row.provider_message_id));
        }

        const createdConversation = !conversation;
        if (!conversation && existingByMid.length > 0) {
            // A live conversation already owns one of these provider messages
            // (e.g. a held webhook receipt replayed before import). Reuse it
            // and link the provider thread id without changing live fields.
            const owner = await Conversation.findOne({
                where: { id: existingByMid[0].conversation_id, shop_id: shopId, customer_id: customer.id },
                transaction,
                ...(transaction?.LOCK?.UPDATE ? { lock: transaction.LOCK.UPDATE } : {}),
            });
            if (owner) {
                conversation = owner;
                if (!conversation.provider_conversation_id) {
                    try {
                        await sequelize.query(
                            `UPDATE conversations
                                SET provider_conversation_id = :providerId
                              WHERE id = :id AND provider_conversation_id IS NULL`,
                            { replacements: { providerId, id: conversation.id }, transaction },
                        );
                        conversation.provider_conversation_id = providerId;
                    } catch (err) {
                        if (err?.name !== 'SequelizeUniqueConstraintError') {
                            // Unique violation surfaces as a database error code.
                            if (!/unique|duplicate/i.test(String(err?.message || ''))) throw err;
                        }
                    }
                }
            }
        }

        const newMessages = validMessages.filter((message) => !existingMidSet.has(message.id));
        const messagesImported = newMessages.length;
        const messagesSkipped = invalidSkipped + (validMessages.length - newMessages.length);
        const consentClock = Number.isFinite(latestCustomerMs)
            ? await advanceConsentLastInboundAt({
                customerId: customer.id,
                shopId,
                atMs: latestCustomerMs,
                transaction,
            })
            : { allowed: false, at: null };

        if (!conversation) {
            const oldestAtMs = validMessages[0].createdMs;
            const metadata = {
                source: 'history_import',
                platform: 'facebook',
                history_import: {
                    partial: true,
                    scope: {
                        lookbackDays: HISTORY_IMPORT_LOOKBACK_DAYS,
                        maxConversations: HISTORY_IMPORT_MAX_CONVERSATIONS,
                        maxMessagesPerConversation: HISTORY_IMPORT_MAX_MESSAGES_PER_CONVERSATION,
                    },
                },
                unreadCount: 0,
                last_message_at: newestIso,
                last_actual_message: preview,
                ...(consentClock.allowed && consentClock.at ? { last_inbound_at: consentClock.at } : {}),
            };
            conversation = await Conversation.create({
                shop_id: shopId,
                customer_id: customer.id,
                channel: 'messenger',
                meta_channel_id: channel.id,
                provider_conversation_id: providerId,
                is_history_import: true,
                role: 'user',
                status: 'closed',
                hitl: false,
                message: preview,
                metadata,
            }, { transaction });
            // Sequelize would stamp import-time NOW(); override with the real
            // oldest/newest message timestamps.
            await sequelize.query(
                `UPDATE conversations
                    SET created_at = :createdAt, updated_at = :updatedAt
                  WHERE id = :id`,
                {
                    replacements: {
                        createdAt: new Date(oldestAtMs),
                        updatedAt: new Date(newestAtMs),
                        id: conversation.id,
                    },
                    transaction,
                },
            );
            conversation.createdAt = new Date(oldestAtMs);
            conversation.updatedAt = new Date(newestAtMs);

            for (const message of newMessages) {
                await Message.create({
                    conversation_id: conversation.id,
                    content: message.content,
                    sender: message.sender,
                    external_id: message.id,
                    provider_message_id: message.sender === 'business' ? message.id : null,
                    is_history_import: true,
                    created_at: message.createdAt,
                    metadata: message.metadata,
                }, { transaction });
            }
            return {
                createdConversation: true,
                conversationId: conversation.id,
                messagesSeen,
                messagesImported,
                messagesSkipped,
            };
        }

        // Existing conversation: add only missing imported messages; never
        // move updated_at backwards and never change live unread/status/hitl.
        for (const message of newMessages) {
            await Message.create({
                conversation_id: conversation.id,
                content: message.content,
                sender: message.sender,
                external_id: message.id,
                provider_message_id: message.sender === 'business' ? message.id : null,
                is_history_import: true,
                created_at: message.createdAt,
                metadata: message.metadata,
            }, { transaction });
        }

        const currentMetadata = normalizeObject(conversation.metadata);
        const existingUpdatedAt = conversation.updatedAt || conversation.updated_at;
        const existingUpdatedMs = existingUpdatedAt ? new Date(existingUpdatedAt).getTime() : NaN;
        const existingLastMessageMs = currentMetadata.last_message_at
            ? Date.parse(currentMetadata.last_message_at)
            : NaN;
        const previewBaselineMs = Number.isFinite(existingLastMessageMs)
            ? existingLastMessageMs
            : existingUpdatedMs;
        const shouldAdvancePreview = !Number.isFinite(previewBaselineMs) || newestAtMs >= previewBaselineMs;
        const nextUpdatedMs = Number.isFinite(existingUpdatedMs)
            ? Math.max(existingUpdatedMs, newestAtMs)
            : newestAtMs;
        const currentInboundMs = currentMetadata.last_inbound_at
            ? Date.parse(currentMetadata.last_inbound_at)
            : NaN;
        const nextInboundAt = consentClock.allowed && consentClock.at
            && (!Number.isFinite(currentInboundMs) || Date.parse(consentClock.at) > currentInboundMs)
            ? consentClock.at
            : (currentMetadata.last_inbound_at || null);

        const nextMetadata = {
            ...currentMetadata,
            ...(currentMetadata.history_import
                ? {}
                : { history_import: { partial: true } }),
            ...(currentMetadata.last_message_at ? {} : { last_message_at: newestIso }),
            ...(shouldAdvancePreview
                ? {
                    last_message_at: newestIso,
                    last_actual_message: preview,
                }
                : {}),
            ...(nextInboundAt ? { last_inbound_at: nextInboundAt } : {}),
        };

        const patch = {
            is_history_import: true,
            metadata: nextMetadata,
            ...(shouldAdvancePreview ? { message: preview } : {}),
        };
        await Conversation.update(patch, {
            where: { id: conversation.id, shop_id: shopId },
            silent: true,
            transaction,
        });
        // Always pin updated_at to the real computed timestamp after the model
        // update, so even an ORM that ignores `silent` can never leave
        // import-time NOW() on the conversation row.
        await sequelize.query(
            'UPDATE conversations SET updated_at = :updatedAt WHERE id = :id AND shop_id = :shopId',
            {
                replacements: {
                    updatedAt: new Date(nextUpdatedMs),
                    id: conversation.id,
                    shopId,
                },
                transaction,
            },
        );

        return {
            createdConversation: false,
            conversationId: conversation.id,
            messagesSeen,
            messagesImported,
            messagesSkipped,
        };
    });
}

function updateCounters(rowPatch, counts) {
    return {
        ...rowPatch,
        pages_fetched: counts.pagesFetched,
        conversations_seen: counts.conversationsSeen,
        conversations_imported: counts.conversationsImported,
        conversations_skipped: counts.conversationsSkipped,
        messages_seen: counts.messagesSeen,
        messages_imported: counts.messagesImported,
        messages_skipped: counts.messagesSkipped,
    };
}

function normalizePendingPage(value) {
    let raw = value;
    if (typeof raw === 'string') {
        try {
            raw = JSON.parse(raw);
        } catch (_) {
            return null;
        }
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.conversations)) {
        return null;
    }
    const conversations = raw.conversations
        .filter((item) => item && typeof item === 'object')
        .slice(0, 500)
        .map((item) => ({
            id: item.id ? String(item.id) : null,
            updatedTime: typeof item.updatedTime === 'string' ? item.updatedTime : null,
        }));
    return {
        nextCursor: typeof raw.nextCursor === 'string' && raw.nextCursor.trim() !== ''
            ? raw.nextCursor
            : null,
        hasMore: raw.hasMore === true,
        conversations,
    };
}

function clonePendingPage(pendingPage) {
    return {
        nextCursor: pendingPage.nextCursor || null,
        hasMore: pendingPage.hasMore === true,
        conversations: pendingPage.conversations.map((item) => ({
            id: item.id,
            updatedTime: item.updatedTime,
        })),
    };
}

/**
 * BullMQ processor for `meta-history-import`. One job per channel walks the
 * conversations edge page-by-page (cursor persisted in meta_history_imports),
 * calls the provider sequentially with pacing, and records progress after
 * every conversation so a crash/retry resumes safely.
 */
async function processHistoryImportJob(job) {
    const shopId = job?.data?.shopId;
    const channelId = job?.data?.channelId;
    if (!shopId || !channelId) return { skipped: 'INVALID_JOB' };

    const channel = await MetaChannel.findOne({ where: { id: channelId, shop_id: shopId } }).catch(() => null);
    if (!channel) return { skipped: 'CHANNEL_NOT_FOUND' };
    const row = await findRow(channel);
    if (!row) return { skipped: 'NO_STATE_ROW' };
    if (row.status === HISTORY_IMPORT_STATUSES.COMPLETED) return { skipped: 'ALREADY_COMPLETED' };

    const gateOpen = await isHistoryImportAvailable(shopId);
    if (!gateOpen) {
        await row.update({
            status: HISTORY_IMPORT_STATUSES.FAILED,
            error_code: HISTORY_IMPORT_ERROR_CODES.FEATURE_DISABLED,
            error_kind: 'disabled',
        });
        return { skipped: 'GATE_OFF' };
    }
    if (!isEligibleChannel(channel)) {
        await row.update({
            status: HISTORY_IMPORT_STATUSES.FAILED,
            error_code: HISTORY_IMPORT_ERROR_CODES.CHANNEL_NOT_CONNECTED,
            error_kind: 'reconnect_required',
        });
        return { skipped: 'CHANNEL_NOT_ELIGIBLE' };
    }

    const provider = getProvider('facebook');
    if (!provider || typeof provider.readHistoryConversationsPage !== 'function'
        || typeof provider.readHistoryMessages !== 'function') {
        await row.update({
            status: HISTORY_IMPORT_STATUSES.FAILED,
            error_code: HISTORY_IMPORT_ERROR_CODES.TEMPORARILY_UNAVAILABLE,
            error_kind: 'temporary',
        });
        return { skipped: 'PROVIDER_UNAVAILABLE' };
    }

    await row.update({
        status: HISTORY_IMPORT_STATUSES.RUNNING,
        started_at: row.started_at || new Date(),
        completed_at: null,
        error_code: null,
        error_kind: null,
    });

    const counts = {
        pagesFetched: Number(row.pages_fetched) || 0,
        conversationsSeen: Number(row.conversations_seen) || 0,
        conversationsImported: Number(row.conversations_imported) || 0,
        conversationsSkipped: Number(row.conversations_skipped) || 0,
        messagesSeen: Number(row.messages_seen) || 0,
        messagesImported: Number(row.messages_imported) || 0,
        messagesSkipped: Number(row.messages_skipped) || 0,
    };
    let cursor = row.next_cursor || null;
    // A fetched page is persisted before processing and shrunk after each
    // conversation. A retry mid-page resumes from the remaining conversations
    // instead of refetching the page and counting the same conversations again
    // towards the 200 cap.
    let pendingPage = normalizePendingPage(row.pending_page);
    const delayMs = historyImportGraphDelayMs();
    let firstGraphCall = true;
    const pace = async () => {
        if (firstGraphCall) {
            firstGraphCall = false;
            return;
        }
        if (delayMs > 0) await sleep(delayMs);
    };
    const cutoffMs = Date.now() - HISTORY_IMPORT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
    let done = false;

    try {
        while (!done) {
            // Abort promptly if the channel was disconnected/revoked mid-run.
            const freshChannel = await MetaChannel.findOne({ where: { id: channelId, shop_id: shopId } }).catch(() => null);
            if (!freshChannel || !isEligibleChannel(freshChannel)) {
                await row.update({
                    status: HISTORY_IMPORT_STATUSES.FAILED,
                    error_code: HISTORY_IMPORT_ERROR_CODES.CHANNEL_NOT_CONNECTED,
                    error_kind: 'reconnect_required',
                });
                return { skipped: 'CHANNEL_NOT_CONNECTED', counts };
            }

            if (!pendingPage) {
                await pace();
                const page = await provider.readHistoryConversationsPage({
                    channel: freshChannel,
                    after: cursor,
                    limit: HISTORY_IMPORT_CONVERSATIONS_PAGE_SIZE,
                });
                const pageConversations = Array.isArray(page?.conversations) ? page.conversations : [];
                counts.pagesFetched += 1;
                if (pageConversations.length === 0) {
                    done = true;
                    break;
                }
                pendingPage = normalizePendingPage({
                    nextCursor: page?.nextCursor || null,
                    hasMore: page?.hasMore === true,
                    conversations: pageConversations,
                });
                if (!pendingPage || pendingPage.conversations.length === 0) {
                    done = true;
                    break;
                }
                // Persist the fetched page (and pages_fetched) BEFORE processing
                // its conversations so a failure on any conversation resumes
                // from this saved page without fetching or counting it again.
                await row.update(updateCounters({ pending_page: clonePendingPage(pendingPage) }, counts));
            }

            while (pendingPage.conversations.length > 0 && !done) {
                const conversation = pendingPage.conversations[0];
                if (counts.conversationsSeen >= HISTORY_IMPORT_MAX_CONVERSATIONS) {
                    done = true;
                    break;
                }
                const updatedMs = conversation?.updatedTime ? Date.parse(conversation.updatedTime) : NaN;
                if (Number.isFinite(updatedMs) && updatedMs < cutoffMs) {
                    done = true;
                    break;
                }
                if (!conversation?.id) {
                    counts.conversationsSkipped += 1;
                    pendingPage.conversations.shift();
                    await row.update(updateCounters({ pending_page: clonePendingPage(pendingPage) }, counts));
                    continue;
                }
                counts.conversationsSeen += 1;

                await pace();
                const fetchedMessages = await provider.readHistoryMessages({
                    channel: freshChannel,
                    conversationId: conversation.id,
                    limit: HISTORY_IMPORT_MAX_MESSAGES_PER_CONVERSATION,
                });
                // Defense in depth: never import more than the latest 20 even
                // if a provider returns more rows than requested.
                const rawMessages = (Array.isArray(fetchedMessages) ? fetchedMessages : [])
                    .slice(0, HISTORY_IMPORT_MAX_MESSAGES_PER_CONVERSATION);
                const result = await importConversationThread({
                    shopId,
                    channel: freshChannel,
                    providerConversationId: conversation.id,
                    rawMessages,
                });
                if (result.createdConversation) counts.conversationsImported += 1;
                if (result.skipped) counts.conversationsSkipped += 1;
                counts.messagesSeen += Number(result.messagesSeen) || 0;
                counts.messagesImported += Number(result.messagesImported) || 0;
                counts.messagesSkipped += Number(result.messagesSkipped) || 0;
                pendingPage.conversations.shift();
                await row.update(updateCounters({ pending_page: clonePendingPage(pendingPage) }, counts));
            }

            if (done) break;
            if (!pendingPage.hasMore || !pendingPage.nextCursor) {
                done = true;
                break;
            }
            cursor = pendingPage.nextCursor;
            pendingPage = null;
            await row.update(updateCounters({ next_cursor: cursor, pending_page: null }, counts));
        }

        await row.update(updateCounters({
            status: HISTORY_IMPORT_STATUSES.COMPLETED,
            next_cursor: null,
            pending_page: null,
            completed_at: new Date(),
            error_code: null,
            error_kind: null,
            partial: true,
        }, counts));
        logger.info('History import completed', {
            shopId,
            channelId,
            pagesFetched: counts.pagesFetched,
            conversationsSeen: counts.conversationsSeen,
            conversationsImported: counts.conversationsImported,
            messagesImported: counts.messagesImported,
            messagesSkipped: counts.messagesSkipped,
        });
        return { status: HISTORY_IMPORT_STATUSES.COMPLETED, counts };
    } catch (err) {
        const permanentReconnect = ['HISTORY_IMPORT_PERMISSION_DENIED', 'HISTORY_IMPORT_TOKEN_INVALID'].includes(err?.code)
            || ['permission', 'token_invalid'].includes(err?.details?.kind);
        const attempts = Number(job?.opts?.attempts) || 1;
        const attemptsMade = Number(job?.attemptsMade) || 0;
        const finalAttempt = attemptsMade + 1 >= attempts;
        if (permanentReconnect) {
            const code = err?.code === 'HISTORY_IMPORT_TOKEN_INVALID' || err?.details?.kind === 'token_invalid'
                ? HISTORY_IMPORT_ERROR_CODES.TOKEN_INVALID
                : HISTORY_IMPORT_ERROR_CODES.PERMISSION_DENIED;
            await row.update({
                status: HISTORY_IMPORT_STATUSES.FAILED,
                error_code: code,
                error_kind: 'reconnect_required',
            });
            logger.warn('History import requires portfolio reconnect', { shopId, channelId, code });
            return { status: HISTORY_IMPORT_STATUSES.FAILED, errorCode: code };
        }
        const nonRetryableDbError = Boolean(err?.code && String(err.code).startsWith('22'));
        if (finalAttempt || nonRetryableDbError) {
            await row.update({
                status: HISTORY_IMPORT_STATUSES.FAILED,
                error_code: HISTORY_IMPORT_ERROR_CODES.TEMPORARILY_UNAVAILABLE,
                error_kind: 'temporary',
            }).catch(() => {});
            logger.warn('History import failed permanently for this run', {
                shopId,
                channelId,
                errorName: err?.name,
                errorCode: err?.code,
            });
            return { status: HISTORY_IMPORT_STATUSES.FAILED, errorCode: HISTORY_IMPORT_ERROR_CODES.TEMPORARILY_UNAVAILABLE };
        }
        await row.update({
            error_code: HISTORY_IMPORT_ERROR_CODES.TEMPORARILY_UNAVAILABLE,
            error_kind: 'temporary',
        }).catch(() => {});
        logger.warn('History import retrying after transient failure', {
            shopId,
            channelId,
            attemptsMade,
            kind: classifyMetaGraphError(err),
        });
        throw err;
    }
}

module.exports = {
    isEligibleChannel,
    serializeStatus,
    getStatus,
    startHistoryImport,
    autoEnqueueAfterConnect,
    cancelForChannel,
    processHistoryImportJob,
    importConversationThread,
    advanceConsentLastInboundAt,
    // exported for focused tests
    _private: {
        buildImportedMessageRow,
        normalizeObject,
    },
};
