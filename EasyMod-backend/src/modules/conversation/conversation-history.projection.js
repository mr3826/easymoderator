'use strict';

const { Op } = require('sequelize');
const { isProviderConfirmed } = require('./message-lifecycle');

const PRODUCT_CONTEXT_TTL_MS = 24 * 60 * 60 * 1000;
const PRIVATE_MESSAGE_TYPES = new Set(['note', 'private_note', 'internal_note']);

function messageMetadata(message) {
    return message?.metadata && typeof message.metadata === 'object' && !Array.isArray(message.metadata)
        ? message.metadata
        : {};
}

function hasExplicitDeliveryLifecycle(message) {
    const metadata = messageMetadata(message);
    return message?.delivery_state != null
        || message?.provider_message_id != null
        || metadata.delivery_state != null
        || metadata.delivery_status != null
        || metadata.delivered !== undefined
        || metadata.suggestion_visibility != null;
}

function isPrivateNote(message) {
    const metadata = messageMetadata(message);
    const type = String(message?.message_type || metadata.message_type || '').toLowerCase();
    return metadata.private_note === true
        || metadata.is_private_note === true
        || PRIVATE_MESSAGE_TYPES.has(type);
}

function isHistoryEligibleMessage(message) {
    if (!message || isPrivateNote(message)) return false;
    // Imported past-chat rows are read-only view context: never part of AI or
    // order history/context, even after the thread receives live messages.
    if (message.is_history_import === true || messageMetadata(message).history_import === true) return false;
    const sender = message.sender === 'agent' ? 'business' : message.sender;
    if (!['customer', 'business', 'ai'].includes(sender)) return false;
    if (sender === 'ai' && hasExplicitDeliveryLifecycle(message) && !isProviderConfirmed(message)) return false;
    return true;
}

function timestampFor(message) {
    return message?.created_at ?? message?.createdAt ?? 0;
}

function compareDescending(left, right) {
    const leftTime = new Date(timestampFor(left)).getTime();
    const rightTime = new Date(timestampFor(right)).getTime();
    if (leftTime !== rightTime) return rightTime - leftTime;
    return String(right?.id || '').localeCompare(String(left?.id || ''));
}

function projectEligibleConversationHistory(rows = [], { excludeIds = [], limit = 10 } = {}) {
    const excluded = new Set((Array.isArray(excludeIds) ? excludeIds : [excludeIds]).filter(Boolean).map(String));
    const boundedLimit = Number.isFinite(Number(limit)) ? Math.max(0, Number(limit)) : 10;
    return (Array.isArray(rows) ? rows : [])
        .filter((message) => !excluded.has(String(message?.id || '')) && isHistoryEligibleMessage(message))
        .sort(compareDescending)
        .slice(0, boundedLimit)
        .reverse()
        .map((message) => {
            const metadata = messageMetadata(message);
            const sender = message.sender === 'agent' ? 'business' : message.sender;
            return {
                id: message.id,
                role: sender === 'customer' ? 'user' : 'assistant',
                sender,
                content: message.content || '',
                message: message.content || '',
                createdAt: timestampFor(message) || null,
                sourceReferences: message.source_references
                    || message.sourceReferences
                    || metadata.sourceReferences
                    || metadata.source_references
                    || null,
                productPresentation: metadata.product_presentation
                    || metadata.productPresentation
                    || null,
            };
        });
}

async function loadEligibleConversationHistory(conversationId, {
    Message,
    excludeIds = [],
    limit = 10,
    transaction = null,
} = {}) {
    if (!Message || typeof Message.findAll !== 'function' || !conversationId) return [];
    const rows = await Message.findAll({
        where: { conversation_id: conversationId, is_history_import: false },
        order: [['created_at', 'DESC'], ['id', 'DESC']],
        limit: Math.max(1, Number(limit) || 10) + (Array.isArray(excludeIds) ? excludeIds.length : 1),
        ...(transaction ? { transaction } : {}),
    });
    return projectEligibleConversationHistory(rows, { excludeIds, limit });
}

function productIdsFromReferences(references) {
    return (Array.isArray(references) ? references : [])
        .filter((reference) => reference?.kind === 'product' && reference?.id)
        .map((reference) => String(reference.id));
}

function selectedVariantsFromPresentation(presentation) {
    const selected = {};
    const products = Array.isArray(presentation?.products) ? presentation.products : [];
    for (const product of products) {
        if (!product?.id || !product?.selectedVariant?.id) continue;
        selected[String(product.id)] = {
            id: String(product.selectedVariant.id),
            option: product.selectedVariant.option || product.selectedVariant.optionName || null,
            value: product.selectedVariant.value || product.selectedVariant.optionValue || null,
        };
    }
    return selected;
}

function productIdsFromCards(productCard) {
    const cards = Array.isArray(productCard) ? productCard : [productCard];
    return cards.filter(Boolean).map((card) => card?.product_id).filter(Boolean).map(String);
}

function selectedVariantsFromCards(productCard) {
    const selected = {};
    const cards = Array.isArray(productCard) ? productCard : [productCard];
    for (const card of cards) {
        if (!card?.product_id || !card?.variant_id) continue;
        selected[String(card.product_id)] = {
            id: String(card.variant_id),
            option: card.variant_option || null,
            value: card.variant_label || null,
        };
    }
    return selected;
}

function providerMessageIdFor(message) {
    const metadata = messageMetadata(message);
    return message?.provider_message_id
        || metadata.provider_message_id
        || (Array.isArray(metadata.provider_message_ids) ? metadata.provider_message_ids[0] : null)
        || message?.external_id
        || null;
}

async function resolveEligibleReplyTarget({
    shopId,
    conversationId,
    replyContext,
    Message,
    Conversation,
    now = Date.now(),
    ttlMs = PRODUCT_CONTEXT_TTL_MS,
    transaction = null,
} = {}) {
    if (!replyContext || !Message || !Conversation || !shopId || !conversationId) return null;
    const internalId = replyContext.internal_message_id || replyContext.internalMessageId || null;
    const providerId = replyContext.provider_message_id || replyContext.providerMessageId || replyContext.mid || null;
    if (!internalId && !providerId) return null;

    const conversation = await Conversation.findOne({
        where: { id: conversationId, shop_id: shopId },
        attributes: ['id', 'shop_id'],
        ...(transaction ? { transaction } : {}),
    });
    if (!conversation) return null;

    const where = { conversation_id: conversationId };
    if (internalId) where.id = internalId;
    else {
        where[Op.or] = [
            { provider_message_id: providerId },
            { external_id: providerId },
        ];
    }
    const referenced = await Message.findOne({
        where,
        ...(transaction ? { transaction } : {}),
    });
    if (!referenced || !isHistoryEligibleMessage(referenced)) return null;

    const createdAt = new Date(timestampFor(referenced)).getTime();
    if (!Number.isFinite(createdAt) || createdAt > now + 5 * 60 * 1000 || now - createdAt > ttlMs) return null;
    if (referenced.sender === 'ai' && hasExplicitDeliveryLifecycle(referenced) && !isProviderConfirmed(referenced)) return null;

    const metadata = messageMetadata(referenced);
    const productPresentation = metadata.product_presentation || metadata.productPresentation || null;
    const productCard = metadata.product_card || null;
    const sourceReferences = referenced.source_references || referenced.sourceReferences
        || metadata.sourceReferences || metadata.source_references || [];
    const productIds = [...new Set([
        ...productIdsFromReferences(sourceReferences),
        ...productIdsFromPresentation(productPresentation),
        ...productIdsFromCards(productCard),
    ])];
    const selectedVariants = {
        ...selectedVariantsFromPresentation(productPresentation),
        ...selectedVariantsFromCards(productCard),
    };
    const productNames = [
        ...(Array.isArray(sourceReferences) ? sourceReferences : [])
            .map((reference) => reference?.title || reference?.name || reference?.productName)
            .filter(Boolean),
        ...(Array.isArray(productPresentation?.products) ? productPresentation.products : [])
            .map((product) => product?.title || product?.titleBn)
            .filter(Boolean),
        ...(Array.isArray(productCard) ? productCard : [productCard])
            .map((card) => card?.title)
            .filter(Boolean),
    ];
    return {
        internalMessageId: referenced.id,
        providerMessageId: providerMessageIdFor(referenced),
        productIds,
        selectedVariants,
        productNames,
        message: referenced,
    };
}

function productIdsFromPresentation(presentation) {
    return (Array.isArray(presentation?.products) ? presentation.products : [])
        .map((product) => product?.id)
        .filter(Boolean)
        .map(String);
}

module.exports = {
    PRODUCT_CONTEXT_TTL_MS,
    hasExplicitDeliveryLifecycle,
    isHistoryEligibleMessage,
    projectEligibleConversationHistory,
    loadEligibleConversationHistory,
    resolveEligibleReplyTarget,
};
