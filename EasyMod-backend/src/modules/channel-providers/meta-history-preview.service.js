'use strict';

const crypto = require('crypto');
const { Op } = require('sequelize');
const { AppError } = require('../../utils/AppError');
const { getProvider } = require('./provider.registry');

const HISTORY_PREVIEW_BUDGET_MS = 10_000;
const MAX_THREADS = 10;
const MAX_MESSAGES = 20;
const GENERIC_PARTICIPANT_LABEL = 'Customer';

function opaqueKey() {
    return crypto.randomBytes(18).toString('base64url');
}

function referenceId(reference) {
    if (typeof reference === 'string' || typeof reference === 'number') return String(reference);
    if (reference && (typeof reference.id === 'string' || typeof reference.id === 'number')) {
        return String(reference.id);
    }
    return null;
}

function isPageScopedUserReference(reference, participantId, pageId) {
    if (!validProviderId(participantId) || participantId === pageId) return false;
    const type = typeof reference?.type === 'string' ? reference.type.toLowerCase() : null;
    return !type || ['user', 'person', 'customer', 'page_scoped_user'].includes(type);
}

function validProviderId(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/\s/.test(value);
}

function safeIsoTime(value) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function loadParticipantLabels(shopId, channelId, participantIds) {
    if (participantIds.size === 0) return new Map();
    // Load the model only when the read path is used. This keeps route/service
    // contract tests that replace Sequelize with a narrow mock isolated.
    const Customer = require('../customer/customer.entity');
    let customers;
    try {
        customers = await Customer.findAll({
            where: {
                shop_id: shopId,
                channel_type: 'messenger',
                meta_channel_id: channelId,
                channel_user_id: { [Op.in]: [...participantIds] },
            },
            attributes: ['channel_user_id', 'name'],
            limit: participantIds.size,
        });
    } catch (_) {
        throw new AppError('History preview is unavailable for this Page', 502, 'HISTORY_PREVIEW_UNAVAILABLE');
    }

    return new Map(
        (customers || [])
            .filter((customer) => validProviderId(String(customer.channel_user_id || '')))
            .map((customer) => [
                String(customer.channel_user_id),
                typeof customer.name === 'string' && customer.name.trim()
                    ? customer.name.trim().slice(0, 160)
                    : GENERIC_PARTICIPANT_LABEL,
            ]),
    );
}

/**
 * Read-only, tenant-scoped history preview. Provider IDs are used only for
 * ownership and deduplication inside this function and never leave the DTO.
 */
async function previewHistory({ channel, shopId }) {
    const provider = getProvider(channel?.platform);
    if (!provider || typeof provider.previewHistory !== 'function') {
        throw new AppError('History preview is unavailable for this Page', 502, 'HISTORY_PREVIEW_UNAVAILABLE');
    }

    const raw = await provider.previewHistory({
        channel,
        timeoutMs: HISTORY_PREVIEW_BUDGET_MS,
        maxThreads: MAX_THREADS,
        maxMessages: MAX_MESSAGES,
    });
    // A malformed provider result is unavailable, never an empty history.
    if (!raw || !Array.isArray(raw.threads)) {
        throw new AppError('History preview is unavailable for this Page', 502, 'HISTORY_PREVIEW_UNAVAILABLE');
    }
    const allRawThreads = raw.threads;
    const rawThreads = allRawThreads.slice(0, MAX_THREADS);
    const pageId = String(channel.meta_asset_id);
    const participantIds = new Set();
    const seenMessageIds = new Set();
    let partial = raw?.hasMoreThreads === true || allRawThreads.length > MAX_THREADS;

    for (const thread of rawThreads) {
        const threadMessages = Array.isArray(thread?.messages) ? thread.messages : [];
        for (const message of threadMessages) {
            const fromId = referenceId(message?.from);
            const toId = referenceId(message?.to);
            if (validProviderId(fromId) && validProviderId(toId)
                && (fromId === pageId || toId === pageId)) {
                participantIds.add(fromId === pageId ? toId : fromId);
            }
        }
    }
    participantIds.delete(pageId);
    const participantLabels = await loadParticipantLabels(shopId, channel.id, participantIds);

    const threads = [];
    for (const rawThread of rawThreads) {
        if (!validProviderId(String(rawThread?.id || ''))) continue;
        const messages = [];
        const threadParticipantIds = new Set();
        if (rawThread.hasMore === true) partial = true;
        // Defensive truncation disclosure: even if the adapter ignored the
        // requested cap without setting hasMore, the DTO is partial.
        const allThreadMessages = Array.isArray(rawThread.messages) ? rawThread.messages : [];
        if (allThreadMessages.length > MAX_MESSAGES) partial = true;

        for (const rawMessage of allThreadMessages.slice(0, MAX_MESSAGES)) {
            const providerMessageId = referenceId(rawMessage?.id);
            const fromId = referenceId(rawMessage?.from);
            const toId = referenceId(rawMessage?.to);
            if (!validProviderId(providerMessageId)
                || !validProviderId(fromId)
                || !validProviderId(toId)
                || (fromId !== pageId && toId !== pageId)
                || !isPageScopedUserReference(
                    fromId === pageId ? rawMessage?.to : rawMessage?.from,
                    fromId === pageId ? toId : fromId,
                    pageId,
                )
                || !participantLabels.has(fromId === pageId ? toId : fromId)
                || seenMessageIds.has(providerMessageId)) {
                partial = true;
                continue;
            }
            seenMessageIds.add(providerMessageId);
            threadParticipantIds.add(fromId === pageId ? toId : fromId);

            if (typeof rawMessage.message !== 'string' || rawMessage.message.length === 0) {
                partial = true;
                continue;
            }
            const createdTime = safeIsoTime(rawMessage.created_time);
            if (!createdTime) {
                partial = true;
                continue;
            }
            messages.push({
                messageKey: opaqueKey(),
                direction: fromId === pageId ? 'outbound' : 'inbound',
                text: rawMessage.message.slice(0, 4000),
                createdTime,
            });
        }

        messages.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
        if (threadParticipantIds.size !== 1) {
            partial = true;
            continue;
        }
        const participantId = [...threadParticipantIds][0];
        const updatedTime = safeIsoTime(rawThread.updated_time) || messages.at(-1)?.createdTime || null;
        if (messages.length === 0) continue;
        threads.push({
            threadKey: opaqueKey(),
            updatedTime,
            participantLabel: participantLabels.get(participantId) || GENERIC_PARTICIPANT_LABEL,
            partial: rawThread.hasMore === true || allThreadMessages.length > MAX_MESSAGES,
            messages,
        });
    }

    threads.sort((a, b) => String(b.updatedTime || '').localeCompare(String(a.updatedTime || '')));
    return {
        threads,
        partial,
        reason: partial ? 'HISTORY_PREVIEW_PARTIAL' : null,
    };
}

module.exports = {
    previewHistory,
    _private: {
        referenceId,
        safeIsoTime,
        validProviderId,
        isPageScopedUserReference,
    },
};
