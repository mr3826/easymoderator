'use strict';

/**
 * BullMQ Message Processing Worker
 *
 * Consumes the 'message-processing' queue and runs the full AI pipeline for
 * each incoming customer message. Replaces the n8n → /api/ai-chatbot/process flow.
 *
 * Guards applied (in order):
 *   1. Redis idempotency  — drop duplicates via NX key (24 h TTL)
 *   2. HITL flag          — skip if a human agent has taken over the conversation
 *   3. AI pause           — skip if agent sent a manual message within the last 30 min
 *   4. Automation mode    — business mode controls send/draft/manual for all channels
 *   5. Meta rate limit    — delay job if the page has hit 170 sends/hr (leaky bucket)
 *
 * Fair queueing: each job is dispatched with group.id = shopId. BullMQ v5 processes
 * groups fairly so a viral shop cannot starve other shops.
 *
 * To start this worker as a standalone process:
 *   RUN_WORKER=true node src/jobs/message-worker.js
 */

const { Worker, Queue, UnrecoverableError, DelayedError } = require('bullmq');
const { connection } = require('./message-queue');
const { cacheRedis } = require('../config/redis');
const { opsAlert } = require('../utils/ops-alert');
const { createLogger } = require('../utils/structured-logger');
const { Conversation, Message } = require('../modules/conversation/conversation.entity');
const ConversationStateService = require('../modules/conversation/conversation-state-standalone.service');
const { getProvider } = require('../modules/channel-providers/provider.registry');
const sseManager = require('../utils/sse-manager');
const policyEngine = require('../modules/policy/policy.engine');
const metaChannelService = require('../modules/channel-providers/meta-channel.service');
const conversationLockService = require('../modules/conversation/conversation-lock.service');
const Customer = require('../modules/customer/customer.entity');
const grounding = require('../modules/ai/grounding');
const { faqContentHash, normalizeKnowledgeId } = require('../modules/ai/knowledge-snapshot');
const { Op, literal } = require('sequelize');
const { sequelize } = require('../utils/database/database-setup');
const {
    AI_REPLY_MODES,
    isAutoSendMode,
} = require('../modules/shop/ai-reply-mode');
const {
    resolveChannelAutomation,
    loadEffectiveChannelAutomation,
    readEmergencyStopState,
    buildEffectiveWorkerAiSettings,
} = require('../modules/channel-providers/channel-automation.resolver');
const { loadEligibleConversationHistory } = require('../modules/conversation/conversation-history.projection');
const {
    MESSAGE_DELIVERY_STATES,
    SUGGESTION_VISIBILITY,
    normalizeDeliveryState,
    isProviderConfirmed,
    providerAcknowledgementId,
    hasProviderAcknowledgement,
    deriveAutomaticSendIdempotencyKey,
    timestampStateFor,
    resumeBoundaryStateFor,
    candidateStartedAtStateFor,
    candidateStartedAtFor,
    isBeforeResumeBoundary,
} = require('../modules/conversation/message-lifecycle');
const lifecycleLogger = createLogger('InboxLifecycle');

async function recordAcceptedAiReplyShadow(shopId, message) {
    try {
        const { recordAcceptedAiReply } = require('../modules/subscription/ai-reply-shadow-ledger.service');
        const result = await recordAcceptedAiReply({
            shopId,
            message,
            acceptedAt: messageMetadata(message).provider_accepted_at,
        });
        if (['gate_unavailable', 'subscription_unavailable'].includes(result.reason)) {
            throw new Error('Shadow usage state is temporarily unavailable');
        }
    } catch (error) {
        const code = /^[A-Za-z0-9_-]{1,64}$/.test(String(error?.code || ''))
            ? error.code
            : 'UNKNOWN';
        lifecycleLogger.warn('ai_reply_shadow_record_failed', { code });
        // Provider acceptance and the outbound message are already durable. Retrying
        // this job reaches the provider-confirmed branch and retries only the ledger write.
        throw asRetryableDependencyError(error, 'AI_REPLY_SHADOW_LEDGER_FAILED');
    }
}

async function recoverAcceptedAutoReplyShadow(shopId, message, deliveryState) {
    if (![MESSAGE_DELIVERY_STATES.SENT, MESSAGE_DELIVERY_STATES.DELIVERED].includes(deliveryState)) return false;
    await recordAcceptedAiReplyShadow(shopId, message);
    return true;
}

async function finishAlreadyClaimedAutomaticSend(shopId, conversationId, message, deliveryState) {
    const sent = deliveryState === MESSAGE_DELIVERY_STATES.SENT
        || deliveryState === MESSAGE_DELIVERY_STATES.DELIVERED;
    if (sent) await recoverAcceptedAutoReplyShadow(shopId, message, deliveryState);
    return {
        success: true,
        conversationId,
        sent,
        reason: 'provider_send_already_claimed',
    };
}

const asRetryableDependencyError = (error, code) => {
    const normalized = error instanceof Error
        ? error
        : new Error(error == null ? code : String(error));
    if (!normalized.code) normalized.code = code;
    normalized.retryable = true;
    return normalized;
};

const providerSendSucceeded = hasProviderAcknowledgement;
const DELIVERY_LOCK_TIMEOUT_MS = 300_000;
const DELIVERY_LOCK_WAIT_MS = 10_000;

const revalidateProductEvidenceBeforeSend = async (evidence) => {
    const ids = [...new Set([
        ...(evidence?.verifiedProducts || []),
        ...(evidence?.relatedProducts || []),
    ].map(product => product?.id).filter(Boolean).map(String))];
    if (!ids.length) return { valid: true, changedProductIds: [] };
    try {
        const productSearch = require('../modules/product/product-search.service');
        const liveProducts = await productSearch.getProductsByIds(ids, evidence.shopId, { throwOnError: true });
        return grounding.revalidateEvidenceProducts(evidence, liveProducts);
    } catch (error) {
        error.code = error.code || 'PRODUCT_EVIDENCE_REVALIDATION_FAILED';
        error.retryable = true;
        throw error;
    }
};

const revalidateKnowledgeEvidenceBeforeSend = async (evidence) => {
    const knowledgeIds = [...new Set((evidence?.knowledgeIds || [])
        .filter(Boolean).map(normalizeKnowledgeId))];
    if (!evidence?.knowledgeFound && knowledgeIds.length === 0) {
        return { valid: true, changedKnowledgeIds: [] };
    }

    const snapshots = new Map((evidence?.knowledgeSnapshots || [])
        .filter(snapshot => snapshot?.type === 'faq' && snapshot.id && snapshot.contentHash)
        .map(snapshot => [normalizeKnowledgeId(snapshot.id), snapshot]));
    const untrackedIds = knowledgeIds.filter(id => !snapshots.has(id));
    if (untrackedIds.length || (evidence?.knowledgeFound && knowledgeIds.length === 0)) {
        return {
            valid: false,
            changedKnowledgeIds: untrackedIds.length ? untrackedIds : ['unattributed_knowledge'],
        };
    }

    try {
        const { FaqResponse } = require('../modules/entities');
        // A reply may only go out while its FAQ evidence is CURRENTLY eligible:
        // published (20261126_001 lifecycle) AND the is_active mirror
        // (rollback-window rows). The question column is fetched so the
        // content hash prefers it (knowledge-snapshot question||category).
        const currentFaqs = await FaqResponse.findAll({
            where: {
                id: { [Op.in]: knowledgeIds },
                shop_id: evidence.shopId,
                is_active: true,
                status: 'published',
            },
            attributes: ['id', 'question', 'category', 'template_en', 'template_bn'],
        });
        const currentById = new Map(currentFaqs.map(faq => [normalizeKnowledgeId(faq.id), faq]));
        const changedKnowledgeIds = knowledgeIds.filter(id => {
            const current = currentById.get(id);
            const snapshot = snapshots.get(id);
            return !current || faqContentHash(current) !== snapshot.contentHash;
        });
        return { valid: changedKnowledgeIds.length === 0, changedKnowledgeIds };
    } catch (error) {
        error.code = error.code || 'KNOWLEDGE_EVIDENCE_REVALIDATION_FAILED';
        error.retryable = true;
        throw error;
    }
};

const revalidateOperatingContextBeforeSend = async (evidence) => {
    if (!evidence?.operatingContextHash) {
        const hasKnowledgeEvidence = Boolean(evidence?.knowledgeFound)
            || (Array.isArray(evidence?.knowledgeIds) && evidence.knowledgeIds.length > 0);
        const hasOperatingPolicyEvidence = /\b(?:payment|delivery|shipping|courier|fee|charge)\b|পেমেন্ট|ডেলিভারি|চার্জ/i
            .test(String(evidence?.policyText || ''));
        return hasKnowledgeEvidence || hasOperatingPolicyEvidence
            ? { valid: false, changed: true }
            : { valid: true, changed: false };
    }
    try {
        const { getOperatingContext, hashOperatingContext } = require('../modules/ai/shop-operating-context.service');
        const currentContext = await getOperatingContext(evidence.shopId, { strict: true });
        const currentHash = hashOperatingContext(currentContext);
        return {
            valid: currentHash === evidence.operatingContextHash,
            changed: currentHash !== evidence.operatingContextHash,
        };
    } catch (error) {
        throw asRetryableDependencyError(error, 'OPERATING_CONTEXT_REVALIDATION_FAILED');
    }
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const messageMetadata = (message) => {
    if (typeof message?.metadata === 'string') {
        try {
            const parsed = JSON.parse(message.metadata);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (_) {
            return {};
        }
    }
    return message?.metadata && typeof message.metadata === 'object'
        ? message.metadata
        : {};
};

// Lazy imports to avoid circular dependency issues at module load
const getShopAISettings = async (shopId) => {
    const shopService = require('../modules/shop/shop.service');
    try {
        const settings = await shopService.getShopAiSettings(shopId);
        if (!settings
            || typeof settings !== 'object'
            || Array.isArray(settings)
            || Object.keys(settings).length === 0) {
            const error = new Error(`Shop AI settings are unavailable for shop ${shopId}`);
            error.code = 'SHOP_SETTINGS_UNAVAILABLE';
            error.retryable = true;
            throw error;
        }
        return settings;
    } catch (error) {
        throw asRetryableDependencyError(error, 'SHOP_SETTINGS_UNAVAILABLE');
    }
};

// Worker send paths are forbidden from reading the business mode directly
// (ADR-0013 §5 boundary test). These two helpers are the only seam: they load
// fresh committed state and hand it to the single resolver.

/**
 * Fresh safety state for the shop: emergency stop columns + `is_active`.
 * The Shop model is read directly so the provider-boundary transaction never
 * takes a Shop row lock (plain committed read).
 */
const loadShopSafetyState = async (shopId) => {
    const { Shop } = require('../modules/entities');
    if (!Shop || typeof Shop.findByPk !== 'function') {
        // Focused unit harnesses may stub the entity registry. Production always
        // exposes Shop; callers that need strict safety must supply it.
        return { emergencyStop: { active: false }, shopIsActive: true };
    }
    const shop = await Shop.findByPk(shopId, {
        attributes: [
            'id',
            'is_active',
            'timezone',
            'ai_emergency_stop',
            'ai_emergency_stop_at',
            'ai_emergency_stop_by',
            'ai_emergency_stop_source',
            'ai_emergency_stop_prior_mode',
        ],
    });
    if (!shop) {
        const error = new Error(`SHOP_SETTINGS_UNAVAILABLE: shop ${shopId}`);
        error.code = 'SHOP_SETTINGS_UNAVAILABLE';
        error.retryable = true;
        throw error;
    }
    return {
        emergencyStop: readEmergencyStopState(shop),
        shopIsActive: shop.is_active !== false,
        shopTimezone: shop.timezone || null,
    };
};

const resolveWorkerAutomation = ({
    shopAiSettings,
    channelSettings,
    emergencyStop,
    shopIsActive,
}) => resolveChannelAutomation({
    shopAiSettings,
    channelSettings,
    emergencyStop,
    shopIsActive,
});

/** Fail-closed skip reason for a manual-equivalent effective mode. */
const manualSkipReason = (resolved) => {
    if (!resolved) return 'fail_closed';
    if (resolved.modeSource === 'emergency_stop') return 'emergency_stop';
    if (resolved.modeSource === 'shop_inactive') return 'shop_inactive';
    return 'manual_mode';
};

const HUMAN_OWNED_STATUSES = Object.freeze(['closed', 'archived', 'needs_human']);

const getAutomaticSendGuard = async (shopId, conversationId) => {
    const [shopAISettings, conversation, manualPause, recentMessages] = await Promise.all([
        getShopAISettings(shopId),
        Conversation.findOne({
            where: { id: conversationId, shop_id: shopId },
            attributes: ['id', 'customer_id', 'channel', 'meta_channel_id', 'hitl', 'status'],
        }),
        cacheRedis.get(`ai:pause:${conversationId}`),
        typeof Message.findAll === 'function'
            ? Message.findAll({
                where: {
                    conversation_id: conversationId,
                    sender: { [Op.in]: ['customer', 'business'] },
                    // Imported past messages are view-only context and must
                    // never act as the latest live customer/business turn.
                    is_history_import: false,
                },
                order: [['created_at', 'DESC']],
                limit: 2,
            })
            : [],
    ]);

    let channelSettings = {};
    if (conversation?.meta_channel_id) {
        try {
            channelSettings = await getChannelAISettings({ id: conversation.meta_channel_id });
        } catch (_) {
            return { allowed: false, mode: AI_REPLY_MODES.MANUAL, reason: 'channel_settings_unavailable' };
        }
    }

    let resolved;
    try {
        const safety = await loadShopSafetyState(shopId);
        resolved = resolveWorkerAutomation({
            shopAiSettings: shopAISettings,
            channelSettings,
            emergencyStop: safety.emergencyStop,
            shopIsActive: safety.shopIsActive,
        });
    } catch (_) {
        // A safety read failure must never allow a send.
        return { allowed: false, mode: AI_REPLY_MODES.MANUAL, reason: 'channel_settings_unavailable' };
    }
    const mode = resolved.mode;

    if (resolved.modeSource === 'emergency_stop') {
        return { allowed: false, mode, reason: 'emergency_stop' };
    }
    if (resolved.modeSource === 'shop_inactive') {
        return { allowed: false, mode, reason: 'shop_inactive' };
    }
    if (!isAutoSendMode(mode)) {
        return { allowed: false, mode, reason: 'mode_changed' };
    }
    if (!conversation) {
        return { allowed: false, mode, reason: 'conversation_unavailable' };
    }
    if (conversation.hitl === true || conversation.status === 'needs_human') {
        return { allowed: false, mode, reason: 'human_active' };
    }
    if (HUMAN_OWNED_STATUSES.includes(conversation.status) && conversation.status !== 'needs_human') {
        return { allowed: false, mode, reason: 'conversation_closed' };
    }
    if (manualPause) {
        return { allowed: false, mode, reason: 'ai_paused' };
    }

    // STOP/opt-out can arrive while the LLM or policy engine is running. Read
    // the customer again at the irreversible boundary so an old in-memory
    // policy context cannot send after the latest consent change.
    const metaConversation = ['messenger', 'facebook', 'instagram'].includes(conversation.channel);
    if (metaConversation && conversation.customer_id && typeof Customer.findOne === 'function') {
        try {
            const customerWhere = {
                id: conversation.customer_id,
                shop_id: shopId,
            };
            const customer = await Customer.findOne({
                where: customerWhere,
                attributes: ['id', 'shop_id', 'channel_type', 'meta_channel_id', 'messaging_consent'],
            });
            if (!customer || String(customer.shop_id) !== String(shopId)) {
                return { allowed: false, mode, reason: 'customer_context_unavailable' };
            }
            const consentPlatform = conversation.channel === 'instagram' ? 'instagram' : 'facebook';
            if (customer.messaging_consent?.[consentPlatform]?.opted_out_at) {
                return { allowed: false, mode, reason: 'opted_out' };
            }
        } catch (_) {
            return { allowed: false, mode, reason: 'consent_state_unavailable' };
        }
    }

    const latestCustomer = recentMessages?.find((item) => item.sender === 'customer');
    const latestBusiness = recentMessages?.find((item) => item.sender === 'business');
    if (latestBusiness && (!latestCustomer
        || new Date(latestBusiness.created_at).getTime() > new Date(latestCustomer.created_at).getTime())) {
        return { allowed: false, mode, reason: 'human_active' };
    }

    return { allowed: true, mode, reason: null };
};

const matchesChannelScope = (channel, shopId, platform, metaAssetId = null) => (
    Boolean(channel)
    && channel.status === 'CONNECTED'
    && channel.shop_id != null
    && String(channel.shop_id) === String(shopId)
    && channel.platform === platform
    && (!metaAssetId
        || (channel.meta_asset_id != null && String(channel.meta_asset_id) === String(metaAssetId)))
);

function captureKnowledgeGap(params) {
    return Promise.resolve()
        .then(() => require('../modules/knowledge/knowledge-gap-capture.service').recordKnowledgeGap(params))
        .catch((err) => {
            console.warn(`[worker] Knowledge gap capture skipped: ${err.message}`);
        });
}

function buildOrderFlowFailureResponse(message, language = 'mixed') {
    const { hasPurchaseIntent } = require('../modules/conversation/order-flow.service');
    if (!hasPurchaseIntent(message)) return null;

    return {
        handled: true,
        response: language === 'en'
            ? 'I could not start the order system right now. Please send the product name or a photo again, and our team will help if it still does not start.'
            : 'অর্ডার সিস্টেমটি এখন শুরু করা যায়নি। প্রোডাক্টের নাম বা ছবি আবার পাঠান, না হলে আমাদের টিম আপনাকে সাহায্য করবে।',
        confidence: 1.0,
        sourceReferences: null,
        meta: { order_session: 'unavailable', reason: 'order_flow_error' },
    };
}

/**
 * B1 / OT-14 (Batch 2) — truthful post-create order confirmation.
 *
 * Previously this returned a single `Order #X | Status: confirmed` line built
 * from `orderFlow.meta.order`, which the standalone service TRIMS to just
 * `{ id, order_number, order_status }` (order-session-standalone.service.js
 * ~:1601-1605). The rich receipt the service already computed — success line +
 * TrxID claim reply + chat invoice + closing — was discarded on the live worker
 * path, and the `|| 'confirmed'` fallback printed a status that was never read
 * from the created row (verify-A4 a4c02 + extras 2-3; D1/D11).
 *
 * This now composes the customer's receipt FROM THE AUTHORITATIVE CREATED ROW
 * (mission §17): the caller loads the actual Order row by id/order_number and
 * passes it as `orderRow`; the meta projection is only a fallback when that read
 * is unavailable. Hard rules:
 *   - use the actual order identifier, real line items/quantities/prices, real
 *     delivery charge, real payment method, and an accurate payment state — a
 *     COD order reads "due on delivery", it is NEVER rendered as paid;
 *   - NEVER print a hardcoded status word: the `|| 'confirmed'` fallback is
 *     gone. If the row carries no `order_status` we are on a bug path and fail
 *     safe to a minimal line that cites only the order number (no status word);
 *   - text-safe for Messenger: no invented URLs, no order_url the row doesn't
 *     carry, and a length clamp so an oversized receipt can never crash the send
 *     into the HELD path (receipt-delivery independence, §17).
 */
const POST_CREATE_SOFT_LIMIT = 2000; // well under Meta's ~4000-char text ceiling

function buildPostMutationResponse(orderFlow, language = 'mixed', orderRow = null) {
    const isEn = language === 'en';
    const order = orderRow || orderFlow?.meta?.order || {};

    const rawNumber = order.order_number;
    const orderNumber = rawNumber == null
        ? ''
        : (typeof rawNumber === 'string' ? rawNumber.trim() : String(rawNumber));

    // Deepest fail-safe: nothing truthful to cite. Never fabricate a number.
    if (!orderNumber) {
        return isEn
            ? 'Your order has been received. Our team will confirm the details shortly.'
            : 'আপনার অর্ডারটি গ্রহণ করা হয়েছে। আমাদের টিম শীঘ্রই বিস্তারিত নিশ্চিত করবে।';
    }

    const status = typeof order.order_status === 'string' ? order.order_status.trim() : '';

    // §17 bug-path: no authoritative status on the row → minimal truthful line,
    // order number only, NO status word (the old `|| 'confirmed'` is gone).
    if (!status) {
        return isEn
            ? `✅ Order placed successfully! Order #${orderNumber}`
            : `✅ অর্ডার সফলভাবে সম্পন্ন হয়েছে! অর্ডার #${orderNumber}`;
    }

    const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

    // Payment truth read straight off the created row. GATEWAY_PAYMENT_STATUS
    // (order-session-standalone) stores cod→unpaid / self-mfs→pending; a freshly
    // created order is NEVER paid for COD, whatever any field claims.
    const rawMethod = typeof order.payment_method === 'string' ? order.payment_method.trim() : '';
    const methodKey = rawMethod.toLowerCase();
    const isCod = methodKey === 'cod' || methodKey.includes('cash on delivery');
    const rawPayStatus = typeof order.payment_status === 'string' ? order.payment_status.trim().toLowerCase() : '';
    const paid = !isCod && rawPayStatus === 'paid';

    const items = Array.isArray(order.items) ? order.items : [];
    const shopName = typeof order.shop_name === 'string' ? order.shop_name.trim() : '';

    const lines = [];
    lines.push(isEn ? '✅ Order placed successfully!' : '✅ অর্ডার সফলভাবে সম্পন্ন হয়েছে!');
    lines.push(isEn ? `Order #: ${orderNumber}` : `অর্ডার নং: #${orderNumber}`);
    lines.push(isEn ? `Status: ${status}` : `স্ট্যাটাস: ${status}`);

    if (items.length) {
        lines.push('');
        lines.push(isEn ? 'Items:' : 'পণ্যসমূহ:');
        const MAX_ITEM_LINES = 30;
        for (const it of items.slice(0, MAX_ITEM_LINES)) {
            const name = it?.productName || it?.product_name || it?.name || (isEn ? 'Product' : 'পণ্য');
            const qty = num(it?.quantity) ?? 1;
            const lineTotal = num(it?.total);
            const unit = num(it?.price);
            const show = lineTotal != null ? lineTotal : (unit != null ? unit * qty : null);
            const variant = it?.variant_name ? ` (${it.variant_name})` : '';
            lines.push(`🛍️ ${name}${variant} x${qty}${show != null ? ` — ৳${show}` : ''}`);
        }
        if (items.length > MAX_ITEM_LINES) {
            const more = items.length - MAX_ITEM_LINES;
            lines.push(isEn ? `…and ${more} more item(s)` : `…আরও ${more} টি পণ্য`);
        }
    }

    const subtotal = num(order.subtotal);
    const deliveryFee = num(order.delivery_fee);
    const total = num(order.total);
    lines.push('');
    if (subtotal != null) lines.push(isEn ? `Subtotal: ৳${subtotal}` : `পণ্যের মূল্য: ৳${subtotal}`);
    if (deliveryFee != null) lines.push(isEn ? `Delivery charge: ৳${deliveryFee}` : `ডেলিভারি চার্জ: ৳${deliveryFee}`);
    if (total != null) lines.push(isEn ? `Total: ৳${total}` : `সর্বমোট: ৳${total}`);

    // Actual method + accurate state, never "paid" for COD.
    if (rawMethod) {
        const methodLabel = isCod
            ? (isEn ? 'Cash on Delivery (COD)' : 'ক্যাশ অন ডেলিভারি (COD)')
            : methodKey === 'self-mfs'
                ? (isEn ? 'bKash/Nagad (MFS)' : 'বিকাশ/নগদ (MFS)')
                : rawMethod;
        const stateLabel = paid
            ? (isEn ? 'Paid ✅' : 'পরিশোধিত ✅')
            : isCod
                ? (isEn ? 'Due on delivery' : 'ডেলিভারিতে পরিশোধ')
                : rawPayStatus === 'pending'
                    ? (isEn ? 'Verification pending' : 'যাচাইয়ের অপেক্ষায়')
                    : (isEn ? 'Awaiting payment' : 'পেমেন্টের অপেক্ষায়');
        lines.push(isEn ? `Payment: ${methodLabel} — ${stateLabel}` : `পেমেন্ট: ${methodLabel} — ${stateLabel}`);
    }

    // TrxID reaches the customer only if the created row actually carries one.
    const md = order.metadata && typeof order.metadata === 'object' ? order.metadata : {};
    const trx = order.trx_id || order.payment_trx_id
        || md.trx_id || md.payment_claim_trx_id || (md.payment_claim && md.payment_claim.trx_id) || '';
    if (trx) {
        lines.push(isEn
            ? `TrxID: ${trx} — payment verification pending`
            : `TrxID: ${trx} — পেমেন্ট যাচাইয়ের অপেক্ষায়`);
    }

    lines.push('');
    lines.push(shopName
        ? (isEn ? `${shopName} — thank you for your order! 🙏` : `${shopName} — আপনার অর্ডারের জন্য ধন্যবাদ! 🙏`)
        : (isEn ? 'Thank you for your order! 🙏' : 'আপনার অর্ডারের জন্য ধন্যবাদ! 🙏'));

    const text = lines.join('\n');
    // §17 / length-safety: never emit a receipt long enough to trip the send and
    // be HELD. A very large cart degrades to a compact confirmation that still
    // cites the real order number and promises the merchant follow-up.
    if (text.length > POST_CREATE_SOFT_LIMIT) {
        return isEn
            ? `✅ Order placed successfully! Order #${orderNumber}. Our team will share the full receipt if it does not arrive.`
            : `✅ অর্ডার সফলভাবে সম্পন্ন হয়েছে! অর্ডার #${orderNumber}. পুরো রসিদ না পৌঁছালে আমাদের টিম তা জানাবে।`;
    }
    return text;
}

/**
 * Load the AUTHORITATIVE created Order row for a committed order. Read-only,
 * tenant-scoped, fail-safe: any miss/throw returns null so the receipt degrades
 * to the `orderFlow.meta.order` projection rather than crashing the send.
 */
async function loadCommittedOrderRow(orderFlow, shopId) {
    const meta = orderFlow?.meta?.order || {};
    const orderId = meta.id;
    const orderNumber = meta.order_number;
    if (orderId == null && orderNumber == null) return null;
    try {
        const { Order } = require('../modules/entities');
        if (!Order || typeof Order.findOne !== 'function') return null;
        const where = orderId != null ? { id: orderId } : { order_number: orderNumber };
        if (shopId) where.shop_id = String(shopId);
        const row = await Order.findOne({ where });
        if (!row) return null;
        return typeof row.toJSON === 'function' ? row.toJSON() : row;
    } catch (_) {
        return null;
    }
}

function isUnrecoverableJobError(error) {
    return error instanceof UnrecoverableError || error?.name === 'UnrecoverableError';
}

async function notifyExecutedMutationWithoutOutbound({ shopId, conversationId, orderFlow, reason }) {
    try {
        const merchantNotificationService = require('../modules/notification/merchant-notification.service');
        const { NOTIFICATION_EVENTS } = require('../modules/notification/notification-events');
        await merchantNotificationService.notifyShop(
            shopId,
            NOTIFICATION_EVENTS.AI_HITL,
            {
                reason: 'executed_mutation_without_outbound_send',
                orderId: orderFlow?.meta?.order?.id || null,
                orderNumber: orderFlow?.meta?.order?.order_number || null,
                conversationId,
                detail: reason,
            },
            {
                dedupeKey: `executed_mutation_without_outbound_send:${orderFlow?.meta?.order?.id || conversationId}`,
                dedupeTtlSeconds: 24 * 60 * 60,
            }
        );
    } catch (err) {
        console.error(`[worker] Failed to notify merchant about committed order without outbound send: ${err.message}`);
    }
}

/**
 * Resolve the MetaChannel row for this job. Prefers `metaChannelId` from the
 * job payload (set by the webhook dispatcher, unambiguous when a shop owns
 * multiple Pages of the same platform). A supplied Page asset is also an
 * exact routing constraint. Only jobs with neither exact value may use the
 * unique connected shop+platform fallback.
 */
const resolveChannelForJob = async (shopId, platform, metaChannelId, metaAssetId) => {
    const expectedPlatform = platform === 'facebook' || platform === 'messenger'
        ? 'facebook'
        : null;
    if (!expectedPlatform) return null;
    if (metaChannelId) {
        const channel = await metaChannelService.findConnectedById(metaChannelId, {
            shopId,
            platform: expectedPlatform,
            metaAssetId,
        });
        return matchesChannelScope(channel, shopId, expectedPlatform, metaAssetId) ? channel : null;
    }

    if (metaAssetId) {
        const channel = await metaChannelService.findByMetaAssetId(metaAssetId);
        return matchesChannelScope(channel, shopId, expectedPlatform, metaAssetId) ? channel : null;
    }

    const channel = await metaChannelService.findUniqueConnectedByShopAndPlatform(shopId, expectedPlatform);
    if (!matchesChannelScope(channel, shopId, expectedPlatform)) {
        return null;
    }
    return channel;
};

const getChannelAISettings = async (channel) => {
    if (!channel) {
        const error = new Error('Meta channel settings require a resolved channel');
        error.code = 'META_CHANNEL_UNAVAILABLE';
        error.retryable = true;
        throw error;
    }
    try {
        const settings = await metaChannelService.getSettings(channel.id);
        const normalized = typeof settings?.toJSON === 'function' ? settings.toJSON() : settings;
        if (!normalized
            || typeof normalized !== 'object'
            || Array.isArray(normalized)
            || Object.keys(normalized).length === 0) {
            const error = new Error(`Channel AI settings are unavailable for channel ${channel.id}`);
            error.code = 'CHANNEL_SETTINGS_UNAVAILABLE';
            error.retryable = true;
            throw error;
        }
        return normalized;
    } catch (error) {
        throw asRetryableDependencyError(error, 'CHANNEL_SETTINGS_UNAVAILABLE');
    }
};

/**
 * Mutations are allowed only while the EFFECTIVE automation mode is AUTO and the
 * channel's `allow_order_creation` is true.
 *
 * W3 (TOCTOU): the `guardEffectiveMode` captured early in the turn is only a fast
 * reject. Immediately before an irreversible side effect (order commit / cart edit
 * inside handleOrderFlow, or an interaction resolve) the business-wide STOP state
 * is re-asserted from the AUTHORITATIVE resolver — a fresh Shop safety read
 * (`loadShopSafetyState`, the same source the send gate uses) — plus a fresh
 * channel read, so a mid-turn emergency stop, shop deactivation, or an
 * allow_order_creation disable cannot commit an order against a stale in-memory
 * mode. Any read failure fails closed (no mutation). The business/channel MODE
 * narrow itself is re-checked by the post-generation send gate (unchanged), which
 * holds the reply; this boundary specifically stops the irreversible COMMIT.
 */
const resolveMutationsAllowed = async (shopId, channel, guardEffectiveMode) => {
    if (!isAutoSendMode(guardEffectiveMode)) return false;
    try {
        const [safety, latest] = await Promise.all([
            loadShopSafetyState(shopId),
            getChannelAISettings(channel),
        ]);
        // Fresh emergency stop / shop deactivation at the commit boundary.
        if (safety.emergencyStop?.active === true) return false;
        if (safety.shopIsActive === false) return false;
        return latest.allow_order_creation !== false;
    } catch (_) {
        return false;
    }
};

/**
 * Thin delegate to the single resolver (ADR-0013 §5). `businessMode` here is
 * already the resolved EFFECTIVE mode for the site. The resolver performs the
 * whitelist merge: only explicit DEFAULT_AI_SETTINGS keys are copied from the
 * business settings, so an unknown merchant JSON key such as
 * `settings.ai.business_hours` or `settings.ai.allow_order_creation` can never
 * shadow the channel-native value.
 */
const buildWorkerAiSettings = (shopSettings = {}, channelSettings = {}, businessMode, extra = {}) => {
    const settings = buildEffectiveWorkerAiSettings(shopSettings, channelSettings, businessMode);
    if (extra.shopTimezone) settings.shop_timezone = extra.shopTimezone;
    return settings;
};

/**
 * Load the last 10 messages prior to the current turn, as LLM conversation
 * history. `excludeIds` is the id (or ids, for a coalesced burst) of the message(s)
 * that make up the *current* turn — they must not appear in history as well.
 */
async function loadConversationHistory(conversationId, excludeIds) {
    return loadEligibleConversationHistory(conversationId, {
        Message,
        excludeIds,
        limit: 10,
    });
}

/**
 * Legacy helper kept for focused unit coverage around burst-flush customer-turn
 * detection. Customer-visible disclosure now uses hasPriorCustomerVisibleAiReply
 * so a held AI draft does not consume the customer's first visible AI identity.
 */
async function isFirstCustomerTurn(conversationId, currentTurnMessageIds) {
    const excludeIds = (Array.isArray(currentTurnMessageIds) ? currentTurnMessageIds : [currentTurnMessageIds]).filter(Boolean);
    const where = {
        conversation_id: conversationId,
        sender: 'customer',
        // Imported history never counts as a prior live customer turn.
        is_history_import: false,
    };
    if (excludeIds.length > 0) {
        where.id = { [Op.notIn]: excludeIds };
    }
    const customerCount = await Message.count({ where });
    return excludeIds.length > 0 ? customerCount === 0 : customerCount <= 1;
}

function wasAiMessageCustomerVisible(message) {
    return isProviderConfirmed(message);
}

function hasAiDisclosure(message) {
    const metadata = message?.metadata || {};
    if (metadata.ai_disclosure_applied === true) return true;

    const content = String(message?.content || '').toLowerCase();
    return content.includes('ai assistant') || content.includes('ai সহকার');
}

async function hasPriorCustomerVisibleAiDisclosure(conversationId) {
    const priorAiMessages = await Message.findAll({
        where: { conversation_id: conversationId, sender: 'ai' },
        attributes: ['id', 'content', 'metadata'],
        order: [['created_at', 'ASC']],
    });
    return priorAiMessages.some((message) => (
        wasAiMessageCustomerVisible(message) && hasAiDisclosure(message)
    ));
}

async function shouldApplyAiDisclosureGreeting({ conversationId, currentTurnMessageIds, aiSettings, channel } = {}) {
    if (!isAutoSendMode(aiSettings?.automation_mode)) return false;
    if (channel?.status !== 'CONNECTED') return false;
    if (!(await isFirstCustomerTurn(conversationId, currentTurnMessageIds))) return false;
    return !(await hasPriorCustomerVisibleAiDisclosure(conversationId));
}

/**
 * Atomic NX set with 24 h TTL. Returns true if the key was newly set (first time).
 * Falls back to a get+setex pattern for mock Redis clients in dev.
 */
async function claimDedupKey(key) {
    try {
        const result = await cacheRedis.set(key, '1', 'NX', 'EX', 86400);
        return result === 'OK' || result === 1;
    } catch {
        const exists = await cacheRedis.get(key);
        if (exists) return false;
        await cacheRedis.setex(key, 86400, '1');
        return true;
    }
}

const STALE_PROVIDER_CLAIM_MS = 10 * 60 * 1000;

/**
 * A crash between the candidate claim and the provider boundary can leave a row
 * claimed forever. Release the claim only while the send has not started, so the
 * reconciler still owns genuinely attempted deliveries.
 */
async function releaseStaleProviderClaim(message) {
    if (!message?.id || typeof Message.update !== 'function') return false;
    const metadata = messageMetadata(message);
    if (metadata.provider_send_attempted === true) return false;
    const releasedMetadata = { ...metadata };
    delete releasedMetadata.provider_send_claimed;
    delete releasedMetadata.provider_send_claimed_at;
    delete releasedMetadata.provider_send_claim_token;
    try {
        const result = await Message.update(
            { metadata: releasedMetadata },
            {
                where: {
                    id: message.id,
                    delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
                    provider_message_id: null,
                    [Op.and]: [literal(`(metadata->>'provider_send_attempted') IS DISTINCT FROM 'true'`)],
                },
            },
        );
        const updatedCount = Array.isArray(result) ? result[0] : 1;
        if (updatedCount !== 1) return false;
    } catch (error) {
        console.warn(`[worker] Unable to release stale provider claim for message ${message.id}: ${error.message}`);
        return false;
    }
    message.metadata = releasedMetadata;
    return true;
}

async function claimAutomaticCandidate(message, idempotencyKey, shopId) {
    if (!message?.id || !idempotencyKey) return false;
    const metadata = messageMetadata(message);
    const claimedMetadata = {
        ...metadata,
        delivered: false,
        delivery_status: 'pending',
        delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
        provider_send_claimed: true,
        provider_send_claimed_at: new Date().toISOString(),
        provider_send_attempted: false,
    };

    if (typeof Message.update === 'function') {
        const claim = async (transaction) => {
            if (typeof Conversation.findOne === 'function') {
                const conversation = await Conversation.findOne({
                    where: { id: message.conversation_id, shop_id: shopId },
                    attributes: ['id', 'customer_id', 'channel', 'hitl', 'status', 'metadata'],
                    ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}),
                });
                if (!conversation || conversation.hitl === true || ['closed', 'archived'].includes(conversation.status)) {
                    return false;
                }
                const resumeBoundaryState = resumeBoundaryStateFor(conversation);
                if (resumeBoundaryState.present && !resumeBoundaryState.valid) {
                    return false;
                }
                if (resumeBoundaryState.valid && !candidateStartedAtStateFor(message).valid) {
                    return false;
                }
                if (resumeBoundaryState.valid
                    && messageMetadata(message).provider_send_attempted !== true
                    && isBeforeResumeBoundary(message, resumeBoundaryState.timestamp)) {
                    return false;
                }
                if (typeof cacheRedis.get === 'function' && await cacheRedis.get(`ai:pause:${message.conversation_id}`)) {
                    return false;
                }
                if (typeof Message.findOne === 'function') {
                    const [latestBusiness, latestCustomer] = await Promise.all([
                        Message.findOne({
                            where: { conversation_id: message.conversation_id, sender: 'business', is_history_import: false },
                            order: [['created_at', 'DESC']],
                            attributes: ['created_at'],
                            ...(transaction ? { transaction } : {}),
                        }),
                        Message.findOne({
                            where: { conversation_id: message.conversation_id, sender: 'customer', is_history_import: false },
                            order: [['created_at', 'DESC']],
                            attributes: ['created_at'],
                            ...(transaction ? { transaction } : {}),
                        }),
                    ]);
                    if (latestBusiness && (!latestCustomer
                        || new Date(latestBusiness.created_at).getTime() >= new Date(latestCustomer.created_at).getTime())) {
                        return false;
                    }
                }
                if (conversation.customer_id && typeof Customer.findOne === 'function') {
                    const customer = await Customer.findOne({
                        where: { id: conversation.customer_id, shop_id: shopId },
                        attributes: ['id', 'messaging_consent'],
                        ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}),
                    });
                    const consentPlatform = conversation.channel === 'instagram' ? 'instagram' : 'facebook';
                    if (!customer || customer.messaging_consent?.[consentPlatform]?.opted_out_at) return false;
                }
            }
            const claimResult = await Message.update(
                {
                    metadata: claimedMetadata,
                    delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
                },
                {
                    where: {
                        id: message.id,
                        conversation_id: message.conversation_id,
                        sender: 'ai',
                        delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
                    provider_message_id: null,
                    send_idempotency_key: idempotencyKey,
                    [Op.and]: [
                        literal(`(metadata->>'provider_send_attempted') IS DISTINCT FROM 'true'`),
                        literal(`(metadata->>'provider_send_claimed') IS DISTINCT FROM 'true'`),
                    ],
                },
                    ...(transaction ? { transaction } : {}),
                },
            );
            const updatedCount = Array.isArray(claimResult) ? claimResult[0] : 1;
            if (updatedCount !== 1) return false;
            message.metadata = claimedMetadata;
            message.delivery_state = MESSAGE_DELIVERY_STATES.SEND_PENDING;
            return true;
        };

        // PostgreSQL is the production concurrency boundary. SQLite unit
        // fixtures lack the conversation table and use the Redis fallback.
        if (sequelize?.getDialect?.() === 'postgres' && typeof sequelize.transaction === 'function') {
            return sequelize.transaction((transaction) => claim(transaction));
        }
        return claim(null);
    }

    // Focused unit harnesses may not expose a static update method. Keep the
    // Redis claim as a compatibility fallback; production uses the row fence.
    return claimDedupKey(`provider-send:${idempotencyKey}`);
}

/**
 * Move the candidate across the irreversible provider boundary. This second
 * conditional update is deliberately separate from the candidate claim: a
 * merchant reply can cancel a claimed-but-not-started send, while a provider
 * call that has actually started remains reconciliation-visible.
 *
 * The automation decision is a fresh resolver read against the channel pinned
 * on the locked conversation. No INSERT/findOrCreate and no Shop row lock:
 * the transaction only upgrades the conversation row lock it already holds.
 * A resolver read failure holds the candidate (never a retry storm).
 */
async function claimProviderSendBoundary(message, idempotencyKey, shopId, fallbackChannelId = null) {
    if (!message?.id || !idempotencyKey) return { allowed: false, reason: 'candidate_invalidated' };
    if (typeof Message.update !== 'function') return { allowed: true, reason: null };

    const attempt = async (transaction) => {
        const conversation = typeof Conversation.findOne === 'function'
            ? await Conversation.findOne({
                where: { id: message.conversation_id, shop_id: shopId },
                attributes: ['id', 'customer_id', 'channel', 'meta_channel_id', 'hitl', 'status', 'metadata'],
                ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}),
            })
            : null;
        if (!conversation) return { allowed: false, reason: 'conversation_unavailable' };
        if (conversation.hitl === true || conversation.status === 'needs_human') {
            return { allowed: false, reason: 'human_active' };
        }
        if (['closed', 'archived'].includes(conversation.status)) {
            return { allowed: false, reason: 'conversation_closed' };
        }
        const resumeBoundaryState = resumeBoundaryStateFor(conversation);
        if (resumeBoundaryState.present && !resumeBoundaryState.valid) {
            return { allowed: false, reason: 'resume_boundary_invalid' };
        }
        if (resumeBoundaryState.valid && !candidateStartedAtStateFor(message).valid) {
            return { allowed: false, reason: 'resume_candidate_timestamp_invalid' };
        }
        if (resumeBoundaryState.valid
            && messageMetadata(message).provider_send_attempted !== true
            && isBeforeResumeBoundary(message, resumeBoundaryState.timestamp)) {
            return { allowed: false, reason: 'resume_obsolete' };
        }

        const pinnedChannelId = conversation.meta_channel_id || fallbackChannelId;
        if (!pinnedChannelId) {
            // Page-pinned conversations always carry a channel; a missing pin is
            // an unavailable configuration, not permission to use the business
            // default.
            return { allowed: false, reason: 'channel_settings_unavailable' };
        }
        let automation;
        try {
            automation = await loadEffectiveChannelAutomation(shopId, pinnedChannelId, { transaction });
        } catch (_) {
            return { allowed: false, reason: 'channel_settings_unavailable' };
        }
        if (!automation) return { allowed: false, reason: 'channel_settings_unavailable' };
        if (automation.modeSource === 'emergency_stop') {
            return { allowed: false, reason: 'emergency_stop' };
        }
        if (automation.modeSource === 'shop_inactive') {
            return { allowed: false, reason: 'shop_inactive' };
        }
        if (!isAutoSendMode(automation.mode)) {
            return { allowed: false, reason: 'mode_changed' };
        }
        if (typeof cacheRedis.get === 'function' && await cacheRedis.get(`ai:pause:${message.conversation_id}`)) {
            return { allowed: false, reason: 'ai_paused' };
        }

        if (typeof Message.findOne === 'function') {
            const [latestBusiness, latestCustomer] = await Promise.all([
                Message.findOne({
                    where: { conversation_id: message.conversation_id, sender: 'business', is_history_import: false },
                    order: [['created_at', 'DESC']],
                    attributes: ['created_at'],
                    ...(transaction ? { transaction } : {}),
                }),
                Message.findOne({
                    where: { conversation_id: message.conversation_id, sender: 'customer', is_history_import: false },
                    order: [['created_at', 'DESC']],
                    attributes: ['created_at'],
                    ...(transaction ? { transaction } : {}),
                }),
            ]);
            if (latestBusiness && (!latestCustomer
                || new Date(latestBusiness.created_at).getTime() >= new Date(latestCustomer.created_at).getTime())) {
                return { allowed: false, reason: 'human_active' };
            }
        }

        if (conversation.customer_id && typeof Customer.findOne === 'function') {
            const customer = await Customer.findOne({
                where: { id: conversation.customer_id, shop_id: shopId },
                attributes: ['id', 'messaging_consent'],
                ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}),
            });
            const consentPlatform = conversation.channel === 'instagram' ? 'instagram' : 'facebook';
            if (!customer || customer.messaging_consent?.[consentPlatform]?.opted_out_at) {
                return { allowed: false, reason: 'opted_out' };
            }
        }

        const metadata = messageMetadata(message);
        const attemptedMetadata = {
            ...metadata,
            provider_send_attempted: true,
            provider_send_claimed: true,
            delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
            delivery_status: 'pending',
            delivered: false,
        };
        const attemptResult = await Message.update(
            {
                metadata: attemptedMetadata,
                delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
            },
            {
                where: {
                    id: message.id,
                    conversation_id: message.conversation_id,
                    sender: 'ai',
                    delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
                    provider_message_id: null,
                    send_idempotency_key: idempotencyKey,
                    [Op.and]: [
                        literal(`(metadata->>'provider_send_claimed') = 'true'`),
                        literal(`(metadata->>'provider_send_attempted') IS DISTINCT FROM 'true'`),
                    ],
                },
                ...(transaction ? { transaction } : {}),
            },
        );
        const updatedCount = Array.isArray(attemptResult) ? attemptResult[0] : 1;
        if (updatedCount !== 1) return { allowed: false, reason: 'candidate_invalidated' };
        message.metadata = attemptedMetadata;
        message.delivery_state = MESSAGE_DELIVERY_STATES.SEND_PENDING;
        return { allowed: true, reason: null };
    };

    if (sequelize?.getDialect?.() === 'postgres' && typeof sequelize.transaction === 'function') {
        return sequelize.transaction((transaction) => attempt(transaction));
    }
    return attempt(null);
}

async function releaseAutomaticCandidate(message, idempotencyKey) {
    if (message?.id && typeof Message.update === 'function') {
        const metadata = messageMetadata(message);
        const retryMetadata = {
            ...metadata,
            delivered: false,
            delivery_status: 'pending',
            delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
            provider_send_claimed: false,
            provider_send_claimed_at: null,
            provider_send_attempted: false,
        };
        await Message.update(
            { metadata: retryMetadata, delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING },
            {
                where: {
                    id: message.id,
                    conversation_id: message.conversation_id,
                    delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
                    provider_message_id: null,
                },
            },
        );
        message.metadata = retryMetadata;
        return;
    }
    if (typeof cacheRedis.del === 'function') {
        await cacheRedis.del(`provider-send:${idempotencyKey}`).catch(() => {});
    }
}

/**
 * Recovery callers may opt into a durable provider-delay holding message. The
 * normal AI pipeline keeps that customer-facing message suppressed while
 * context, grounding, and model work are still in flight; it still records the
 * timeout state so stalled turns remain observable and recoverable.
 */
function createRecoveryControl({
    turnId,
    shopId,
    conversationId,
    platform,
    recipientId,
    channel,
    language = 'en',
    turnStartedAt = new Date(),
    initialState = 'RECEIVED',
    providerDelayRecovery = true,
}) {
    const recovery = require('../modules/ai/recovery/turn-recovery.service');
    const { getHoldingTemplate } = require('../modules/ai/recovery/holding-templates');
    let currentState = initialState;
    let closed = false;
    let holdingSent = false;
    let holdingMessage = null;
    let providerAccepted = false;
    let providerAttempted = false;
    let inFlight = null;
    let policySettings = null;
    let resolvePolicySettings;
    const policySettingsReady = new Promise((resolve) => { resolvePolicySettings = resolve; });
    let hardTimeoutTransition = null;
    let providerDelayTransition = null;
    const startedAtMs = new Date(turnStartedAt).getTime();
    const elapsedMs = Number.isFinite(startedAtMs) ? Math.max(0, Date.now() - startedAtMs) : 0;

    const transitionTo = async (state, metadata = {}) => {
        currentState = state;
        try {
            await recovery.transition({ turnId, conversationId }, state, metadata);
        } catch (_) { /* telemetry must not fail the customer turn */ }
    };

    const sendHolding = async (recoveryKind, { hardTimeout = false } = {}) => {
        const suppressed = hardTimeout
            ? recovery.isHardTimeoutSuppressed(currentState)
            : recovery.isHoldingSuppressed(currentState);
        if (closed || suppressed) return;
        try {
            const conversation = typeof Conversation.findOne === 'function'
                ? await Conversation.findOne({
                    where: { id: conversationId, shop_id: shopId },
                    attributes: ['id', 'metadata'],
                })
                : null;
            const resumeBoundaryState = resumeBoundaryStateFor(conversation);
            const turnStartedState = timestampStateFor(turnStartedAt);
            const turnIsObsolete = !turnStartedState.valid
                || (resumeBoundaryState.present && (!resumeBoundaryState.valid
                    || isBeforeResumeBoundary({
                        metadata: { turn_started_at: turnStartedState.timestamp },
                        created_at: turnStartedState.timestamp,
                    }, resumeBoundaryState.timestamp)));
            if (turnIsObsolete) {
                if (holdingMessage?.id && typeof Message.update === 'function') {
                    const metadata = {
                        ...messageMetadata(holdingMessage),
                        delivered: false,
                        delivery_status: 'dismissed',
                        delivery_state: MESSAGE_DELIVERY_STATES.DISMISSED,
                        suggestion_visibility: SUGGESTION_VISIBILITY.HIDDEN_DISMISSED,
                        held_reason: 'resume_obsolete',
                        dismissed_at: new Date().toISOString(),
                        dismissed_by_resume: true,
                    };
                    await Message.update({
                        delivery_state: MESSAGE_DELIVERY_STATES.DISMISSED,
                        metadata,
                    }, {
                        where: {
                            id: holdingMessage.id,
                            conversation_id: conversationId,
                            provider_message_id: null,
                            [Op.and]: [literal(`(metadata->>'provider_send_attempted') IS DISTINCT FROM 'true'`)],
                        },
                    }).catch(() => {});
                    sseManager.emit(shopId, 'message_delivery_updated', {
                        conversation_id: conversationId,
                        message_id: holdingMessage.id,
                        delivery_state: MESSAGE_DELIVERY_STATES.DISMISSED,
                        metadata,
                    });
                }
                await transitionTo('RETRY_PENDING', {
                    retryState: 'HOLDING_SEND_FAILED',
                    recoveryKind,
                    outboundStatus: 'BLOCKED',
                });
                return null;
            }
        } catch (_) {
            // A boundary read failure must not turn a held pre-resume turn into a send.
            return null;
        }
        if (hardTimeout) {
            await transitionTo('RETRY_PENDING', {
                recoveryKind,
                hardTimeoutAt: new Date().toISOString(),
            });
        }
        if (holdingSent) return;
        const holdingKey = `holding:${conversationId}:${turnId}:${recoveryKind}`;
        const providerName = platform === 'messenger' ? 'facebook' : platform;
        const normalizedMessage = {
            text: getHoldingTemplate(recoveryKind, language),
            attachments: [],
            platform: providerName,
            direction: 'outbound',
            senderRole: 'ai',
        };
        if (!channel) {
            await transitionTo('RETRY_PENDING', {
                retryState: 'HOLDING_SEND_FAILED',
                recoveryKind,
                outboundStatus: 'FAILED',
            });
            return null;
        }
        await policySettingsReady;
        if (!policySettings
            || typeof policySettings !== 'object'
            || Array.isArray(policySettings)
            || typeof policySettings.automation_mode !== 'string'
            || policySettings.automation_mode.trim() === '') {
            await transitionTo('RETRY_PENDING', {
                retryState: 'HOLDING_SEND_FAILED',
                recoveryKind,
                outboundStatus: 'BLOCKED',
            });
            return null;
        }
        // Recovery timers can outlive the initial Guard 4 read. Do not let a
        // holding message bypass a later mode change, emergency stop, or shop
        // shutdown. Fresh resolver read; a loader failure holds (no retry loop).
        let recoveryAutomation = null;
        try {
            recoveryAutomation = await loadEffectiveChannelAutomation(shopId, channel.id);
        } catch (_) {
            recoveryAutomation = null;
        }
        if (!recoveryAutomation) {
            await transitionTo('RETRY_PENDING', {
                retryState: 'HOLDING_SEND_FAILED',
                recoveryKind,
                outboundStatus: 'BLOCKED',
                heldReason: 'channel_settings_unavailable',
            });
            return null;
        }
        if (recoveryAutomation.modeSource === 'emergency_stop') {
            // Human agency is preserved: never touch hitl / conversation state.
            // An already-created holding row is stamped HELD, never sent.
            if (holdingMessage?.id && typeof Message.update === 'function') {
                const metadata = {
                    ...messageMetadata(holdingMessage),
                    delivered: false,
                    delivery_status: 'held',
                    delivery_state: MESSAGE_DELIVERY_STATES.HELD,
                    held_reason: 'emergency_stop',
                    suggestion_visibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                };
                await Message.update({ delivery_state: MESSAGE_DELIVERY_STATES.HELD, metadata }, {
                    where: {
                        id: holdingMessage.id,
                        conversation_id: conversationId,
                        provider_message_id: null,
                        [Op.and]: [literal(`(metadata->>'provider_send_attempted') IS DISTINCT FROM 'true'`)],
                    },
                }).catch(() => {});
                holdingMessage.metadata = metadata;
            }
            await transitionTo('RETRY_PENDING', {
                retryState: 'HOLDING_SEND_FAILED',
                recoveryKind,
                outboundStatus: 'BLOCKED',
                heldReason: 'emergency_stop',
            });
            return null;
        }
        if (!isAutoSendMode(recoveryAutomation.mode)) {
            await transitionTo('RETRY_PENDING', {
                retryState: 'HOLDING_SEND_FAILED',
                recoveryKind,
                outboundStatus: 'BLOCKED',
            });
            return null;
        }
        policySettings = {
            ...policySettings,
            automation_mode: recoveryAutomation.mode,
        };
        if (closed || (hardTimeout
            ? recovery.isHardTimeoutSuppressed(currentState)
            : recovery.isHoldingSuppressed(currentState))) return null;
        let decision;
        try {
            const customerWhere = {
                shop_id: shopId,
                channel_type: providerName === 'facebook' ? 'messenger' : providerName,
                channel_user_id: String(recipientId),
            };
            const channelIdForLookup = UUID_PATTERN.test(String(channel?.id || '')) ? channel.id : null;
            let customer = channelIdForLookup
                ? await Customer.findOne({ where: { ...customerWhere, meta_channel_id: channelIdForLookup } })
                : null;
            if (!customer) {
                customer = await Customer.findOne({
                    where: { ...customerWhere, ...(channel?.id ? { meta_channel_id: null } : {}) },
                });
            }
            const expectedCustomerChannel = providerName === 'facebook' ? 'messenger' : providerName;
            if (!customer
                || String(customer.shop_id) !== String(shopId)
                || customer.channel_type !== expectedCustomerChannel
                || (channel?.id && customer.meta_channel_id != null
                    && String(customer.meta_channel_id) !== String(channel.id))) {
                await transitionTo('RETRY_PENDING', {
                    retryState: 'HOLDING_SEND_FAILED',
                    recoveryKind,
                    outboundStatus: 'BLOCKED',
                });
                return null;
            }
            decision = await policyEngine.evaluateOutbound(normalizedMessage, {
                shopId,
                channelId: channel.id,
                conversationId,
                recipientId: String(recipientId),
                channel,
                customer,
                settings: policySettings,
                platform: providerName,
            });
            if (decision?.allow !== true) {
                await transitionTo('RETRY_PENDING', {
                    retryState: 'HOLDING_SEND_FAILED',
                    recoveryKind,
                    outboundStatus: 'BLOCKED',
                });
                return null;
            }
        } catch (error) {
            await transitionTo('RETRY_PENDING', {
                retryState: 'HOLDING_SEND_FAILED',
                recoveryKind,
                outboundStatus: 'FAILED',
            });
            opsAlert('holding_message_delivery_failed', {
                detail: `shop=${shopId} conv=${conversationId} turn=${turnId}\nerror: ${error.message}`,
                level: 'error',
                context: { shopId, conversationId, turnId, recoveryKind },
            }).catch(() => {});
            return null;
        }
        let holdingDeliveryLock = null;
        try {
            if (typeof conversationLockService?.acquireForDelivery === 'function') {
                const lock = await conversationLockService.acquireForDelivery(conversationId, {
                    lockTimeoutMs: DELIVERY_LOCK_TIMEOUT_MS,
                    maxWaitMs: DELIVERY_LOCK_WAIT_MS,
                });
                if (lock?.available === false || (lock && !lock.success)) {
                    if (process.env.NODE_ENV !== 'test') {
                        await transitionTo('RETRY_PENDING', {
                            retryState: 'HOLDING_SEND_FAILED',
                            recoveryKind,
                            outboundStatus: 'BLOCKED',
                        });
                        return null;
                    }
                } else {
                    holdingDeliveryLock = lock?.success ? lock : null;
                }
            } else if (process.env.NODE_ENV !== 'test') {
                await transitionTo('RETRY_PENDING', {
                    retryState: 'HOLDING_SEND_FAILED',
                    recoveryKind,
                    outboundStatus: 'BLOCKED',
                });
                return null;
            }

            // Re-read the boundary after taking the same delivery fence as
            // Resume. Either Resume wins and this turn is obsolete, or this
            // holding send owns the fence through the provider call.
            const latestConversation = typeof Conversation.findOne === 'function'
                ? await Conversation.findOne({
                    where: { id: conversationId, shop_id: shopId },
                    attributes: ['id', 'status', 'metadata'],
                })
                : null;
            const latestResumeBoundaryState = resumeBoundaryStateFor(latestConversation);
            const latestTurnStartedState = timestampStateFor(turnStartedAt);
            if (!latestTurnStartedState.valid
                || (latestResumeBoundaryState.present && (!latestResumeBoundaryState.valid
                    || isBeforeResumeBoundary({
                        metadata: { turn_started_at: latestTurnStartedState.timestamp },
                        created_at: latestTurnStartedState.timestamp,
                    }, latestResumeBoundaryState.timestamp)))) {
                await transitionTo('RETRY_PENDING', {
                    retryState: 'HOLDING_SEND_FAILED',
                    recoveryKind,
                    outboundStatus: 'BLOCKED',
                });
                return null;
            }

            const finalSendGuard = await getAutomaticSendGuard(shopId, conversationId);
            if (!finalSendGuard.allowed) {
                await transitionTo('RETRY_PENDING', {
                    retryState: 'HOLDING_SEND_FAILED',
                    recoveryKind,
                    outboundStatus: 'BLOCKED',
                });
                return null;
            }
            // ponytail: Redis-durable dedup; move to a DB unique constraint if a lost key ever double-sends.
            if (!(await claimDedupKey(holdingKey))) {
                holdingSent = true;
                return null;
            }
            if (closed || (hardTimeout
                ? recovery.isHardTimeoutSuppressed(currentState)
                : recovery.isHoldingSuppressed(currentState))) {
                holdingSent = false;
                if (typeof cacheRedis.del === 'function') await cacheRedis.del(holdingKey).catch(() => {});
                return null;
            }

            holdingSent = true;
            providerAccepted = false;
            const content = normalizedMessage.text;
            if (!holdingMessage) {
                holdingMessage = await Message.create({
                    conversation_id: conversationId,
                    content,
                    sender: 'ai',
                    external_id: null,
                    delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
                    delivery_source: 'HITL_ESCALATION',
                    provider_message_id: null,
                    send_idempotency_key: holdingKey.slice(0, 128),
                    metadata: {
                        type: 'recovery_holding',
                        recovery_kind: recoveryKind,
                        turn_id: turnId,
                        delivered: false,
                        delivery_status: 'pending',
                        delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
                        delivery_source: 'HITL_ESCALATION',
                        suggestion_visibility: SUGGESTION_VISIBILITY.HIDDEN_AUTO_PROCESSING,
                        logical_turn_id: turnId,
                        turn_started_at: turnStartedAt,
                    },
                });
                sseManager.emit(shopId, 'new_message', {
                    conversation_id: conversationId,
                    message: holdingMessage,
                });
            }
            const provider = getProvider(providerName);
            if (holdingMessage?.update) {
                await holdingMessage.update({
                    metadata: {
                        ...(holdingMessage.metadata || {}),
                        provider_send_attempted: true,
                        provider_send_claimed: true,
                    },
                    delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
                });
            }
            providerAttempted = true;
            const sendResult = await provider.sendMessage({
                channel,
                recipientId: String(recipientId),
                normalizedMessage: decision.transform || normalizedMessage,
                decision,
            });
            if (!providerSendSucceeded(sendResult)) {
                const error = new Error('Provider did not confirm the holding message send');
                error.code = 'PROVIDER_NO_SEND';
                if (Array.isArray(sendResult?.providerComponents)) error.providerComponents = sendResult.providerComponents;
                throw error;
            }
            providerAccepted = true;
            if (holdingMessage?.update) {
                const providerMessageId = providerAcknowledgementId(sendResult);
                const providerMessageIds = Array.isArray(sendResult.providerMessageIds)
                    ? [...new Set(sendResult.providerMessageIds.filter(Boolean).map(String))]
                    : (providerMessageId ? [providerMessageId] : []);
                const sentMetadata = {
                    ...(holdingMessage.metadata || {}),
                    delivered: true,
                    delivery_status: 'sent',
                    delivery_state: MESSAGE_DELIVERY_STATES.SENT,
                    delivery_source: 'HITL_ESCALATION',
                    suggestion_visibility: SUGGESTION_VISIBILITY.HIDDEN_SENT,
                    provider_send_confirmed: true,
                    provider_message_id: providerMessageId,
                    provider_message_ids: providerMessageIds,
                };
                holdingMessage.metadata = sentMetadata;
                holdingMessage.delivery_state = MESSAGE_DELIVERY_STATES.SENT;
                holdingMessage.provider_message_id = providerMessageId;
                holdingMessage.external_id = providerMessageId;
                await holdingMessage.update({
                    external_id: providerMessageId,
                    delivery_state: MESSAGE_DELIVERY_STATES.SENT,
                    delivery_source: 'HITL_ESCALATION',
                    provider_message_id: providerMessageId,
                    metadata: sentMetadata,
                });
                sseManager.emit(shopId, 'message_delivery_updated', {
                    conversation_id: conversationId,
                    message_id: holdingMessage.id,
                    delivery_state: MESSAGE_DELIVERY_STATES.SENT,
                    provider_message_id: providerMessageId,
                    metadata: holdingMessage.metadata,
                });
            }
            await transitionTo('RETRY_PENDING', {
                retryState: 'NOT_STARTED',
                recoveryKind,
                firstHoldingAt: new Date().toISOString(),
                outboundStatus: 'SENT',
            });
            return holdingMessage;
        } catch (error) {
            if (providerAccepted || providerAttempted) {
                holdingSent = true;
                await transitionTo('INDETERMINATE', {
                    retryState: 'HOLDING_SEND_FAILED',
                    recoveryKind,
                    firstHoldingAt: new Date().toISOString(),
                    outboundStatus: 'INDETERMINATE',
                });
            } else {
                holdingSent = false;
                if (typeof cacheRedis.del === 'function') await cacheRedis.del(holdingKey).catch(() => {});
                await transitionTo('RETRY_PENDING', {
                    retryState: 'HOLDING_SEND_FAILED',
                    recoveryKind,
                    firstHoldingAt: new Date().toISOString(),
                    outboundStatus: 'FAILED',
                });
            }
            opsAlert('holding_message_delivery_failed', {
                detail: `shop=${shopId} conv=${conversationId} turn=${turnId}\nerror: ${error.message}`,
                level: 'error',
                context: { shopId, conversationId, turnId, recoveryKind, providerAccepted },
            }).catch(() => {});
            return null;
        } finally {
            if (holdingDeliveryLock?.success && typeof conversationLockService?.releaseLock === 'function') {
                await conversationLockService.releaseLock(conversationId, holdingDeliveryLock.lockId).catch(() => {});
            }
        }
    };

    const scheduleHolding = (recoveryKind, options) => {
        if (inFlight) {
            if (options?.hardTimeout
                && !closed
                && !recovery.isHardTimeoutSuppressed(currentState)) {
                // Do not mutate currentState while the already-running holding
                // send is awaiting its provider/database work. That would make
                // the in-flight send observe its own hard-timeout state and
                // suppress itself. The durable timeout marker is written after
                // the in-flight attempt settles.
                hardTimeoutTransition = inFlight.then(() => recovery.transition(
                    { turnId, conversationId },
                    'RETRY_PENDING',
                    { recoveryKind, hardTimeoutAt: new Date().toISOString() },
                )).catch(() => {});
            }
            return inFlight;
        }
        inFlight = sendHolding(recoveryKind, options).finally(() => {
            inFlight = null;
        });
        return inFlight;
    };
    const recordProviderDelay = ({ hardTimeout = false } = {}) => {
        const transition = transitionTo('RETRY_PENDING', {
            recoveryKind: 'PROVIDER_DELAY',
            retryState: hardTimeout ? 'HARD_TIMEOUT' : 'PROVIDER_DELAY',
            outboundStatus: 'PENDING',
            ...(hardTimeout ? { hardTimeoutAt: new Date().toISOString() } : {}),
        });
        providerDelayTransition = transition;
        if (hardTimeout) hardTimeoutTransition = transition;
        return transition;
    };
    const scheduleProviderDelay = (options) => (
        providerDelayRecovery ? scheduleHolding('PROVIDER_DELAY', options) : recordProviderDelay(options)
    );
    const fiveSecondTimer = setTimeout(
        () => { void scheduleProviderDelay(); },
        Math.max(0, 5000 - elapsedMs),
    );
    const eightSecondTimer = setTimeout(
        () => { void scheduleProviderDelay({ hardTimeout: true }); },
        Math.max(0, 8000 - elapsedMs),
    );

    if (!providerDelayRecovery) {
        lifecycleLogger.info('ai_recovery_provider_delay_holding_suppressed', {
            shopId,
            conversationId,
            turnId,
            stage: 'AI_PIPELINE_BEFORE_PROVIDER_BOUNDARY',
            decision: 'RECORD_TIMEOUT_WITHOUT_PROVIDER_MESSAGE',
            reason: 'model_and_grounding_work_must_not_emit_a_provider_holding_message',
        });
    }

    return {
        transitionTo,
        complete: async (state, metadata = {}) => {
            if (state === 'SENT' && inFlight) await inFlight;
            if (state === 'SENT' && hardTimeoutTransition) await hardTimeoutTransition;
            if (state === 'SENT' && providerDelayTransition) await providerDelayTransition;
            closed = true;
            clearTimeout(fiveSecondTimer);
            clearTimeout(eightSecondTimer);
            resolvePolicySettings(policySettings);
            await transitionTo(state, metadata);
        },
        setPolicySettings: (settings) => {
            policySettings = settings && typeof settings === 'object' && !Array.isArray(settings)
                ? settings
                : null;
            resolvePolicySettings(policySettings);
        },
        flush: () => inFlight || Promise.resolve(),
        close: () => {
            closed = true;
            resolvePolicySettings(policySettings);
            clearTimeout(fiveSecondTimer);
            clearTimeout(eightSecondTimer);
            return Promise.all([inFlight, hardTimeoutTransition, providerDelayTransition].filter(Boolean));
        },
        sendHolding: scheduleHolding,
    };
}

async function requireHumanRecovery({
    turnId,
    traceId,
    turnStartedAt,
    recoveryAvailable,
    conversation,
    shopId,
    conversationId,
    platform,
    recipientId,
    channel,
    reason,
}) {
    try {
        const recovery = require('../modules/ai/recovery/turn-recovery.service');
        return await recovery.requireHuman({
            turnId,
            traceId: traceId || turnId,
            turnStartedAt,
            conversation,
            shopId,
            conversationId,
            platform,
            recipientId,
            channel,
            reason,
        });
    } catch (recoveryErr) {
        if (recoveryErr?.retryable) throw recoveryErr;
        if (recoveryAvailable || process.env.NODE_ENV !== 'test') {
            opsAlert('human_recovery_transaction_failed', {
                detail: `shop=${shopId} conv=${conversationId} turn=${turnId}\nerror: ${recoveryErr.message}`,
                level: 'error',
                context: { shopId, conversationId, turnId, reason },
            }).catch(() => {});
            return null;
        }
        // Unit-only compatibility fallback for harnesses that do not load the
        // recovery table. Production never flips HITL outside the transaction.
        const { escalateToHuman } = require('../modules/conversation/human-handoff.service');
        return escalateToHuman({ conversation, shopId, conversationId, platform, recipientId, channel, reason })
            .catch((handoffErr) => {
                console.error(`[worker] Human recovery failed for conv ${conversationId}: ${recoveryErr.message}; handoff: ${handoffErr.message}`);
                return null;
            });
    }
}

async function resolveStaticConfigAvailability(shopId, aiSettings = {}) {
    if (aiSettings.staticConfigAvailable !== undefined) return aiSettings.staticConfigAvailable;
    try {
        const { Shop } = require('../modules/entities');
        const shop = await Shop.findByPk(shopId, { attributes: ['settings'] });
        const settings = shop?.settings || {};
        const delivery = settings.delivery || {};
        const businessInfo = settings.businessInfo || {};
        const hasDeliveryPolicy = Boolean(
            delivery.policy
            || businessInfo.deliveryPolicy
            || (Array.isArray(businessInfo.deliveryAreas) && businessInfo.deliveryAreas.length > 0),
        );
        const hasDeliveryCharge = Boolean(
            (Array.isArray(delivery.area_pricing) && delivery.area_pricing.length > 0)
            || delivery.default_delivery_charge !== undefined,
        );
        return { DELIVERY_POLICY: hasDeliveryPolicy, DELIVERY_CHARGE: hasDeliveryCharge };
    } catch (_) {
        return false;
    }
}

/**
 * Stamp the delivery outcome on a stored AI message and emit it to agent tabs.
 *
 * `delivered:false` flags the message as a HELD suggestion the inbox should
 * surface (Use this / Edit / Ignore); `delivered:true` is a normal sent reply
 * and shows no suggestion panel. `held_reason` lets the UI distinguish a
 * low-confidence hold (shows an "AI wasn't sure" note) from a draft/policy hold.
 *
 * The SSE emit moved here (from immediately after storeAIResponse) so connected
 * agent tabs receive the message with its final delivery flag already set.
 */
async function finalizeAiMessage(
    aiMessage,
    shopId,
    conversationId,
    {
        delivered,
        heldReason = null,
        providerMessageId = null,
        providerMessageIds = [],
        providerComponents = [],
        providerFailure = null,
        deliveryState = null,
        deliverySource = 'AUTO',
        suggestionVisibility = null,
        observeAcknowledgedReply = null,
    },
) {
    const acknowledgedProviderIds = [
        ...(Array.isArray(providerMessageIds) ? providerMessageIds : []),
        providerMessageId,
    ].filter((id, index, ids) => id && ids.indexOf(id) === index).map(String);
    const primaryProviderMessageId = providerMessageId || acknowledgedProviderIds[acknowledgedProviderIds.length - 1] || null;
    if (delivered && !primaryProviderMessageId) {
        const error = new Error('Provider acknowledgement did not include a message ID');
        error.code = 'PROVIDER_NO_ACK';
        throw error;
    }

    let currentMessage = aiMessage;
    let lifecycleReadError = null;
    if (aiMessage?.id && typeof Message.findOne === 'function') {
        try {
            currentMessage = await Message.findOne({
                where: { id: aiMessage.id, conversation_id: conversationId, sender: 'ai' },
            }) || aiMessage;
        } catch (err) {
            console.warn(`[worker] Failed to re-read AI message lifecycle: ${err.message}`);
            lifecycleReadError = err;
        }
    }
    if (lifecycleReadError) {
        return { providerConfirmed: false, persisted: false, invalidated: true, message: currentMessage };
    }

    // Resume AI establishes a durable boundary, not just a boolean toggle. A
    // worker that started before Resume may finish generation afterward; it is
    // allowed to persist history, but it must never recreate reviewable work.
    if (currentMessage && !isProviderConfirmed(currentMessage)
        && messageMetadata(currentMessage).provider_send_attempted !== true
        && typeof Conversation.findOne === 'function') {
        try {
            const conversation = await Conversation.findOne({
                where: { id: conversationId },
                attributes: ['id', 'metadata'],
            });
            if (!conversation && process.env.NODE_ENV !== 'test') {
                return { providerConfirmed: false, persisted: false, invalidated: true, message: currentMessage };
            }
            const resumeBoundaryState = resumeBoundaryStateFor(conversation);
            const candidateStartedAt = candidateStartedAtFor(currentMessage);
            if (resumeBoundaryState.present && !resumeBoundaryState.valid) {
                return { providerConfirmed: false, persisted: false, invalidated: true, message: currentMessage };
            }
            if (resumeBoundaryState.valid && candidateStartedAt === null) {
                return { providerConfirmed: false, persisted: false, invalidated: true, message: currentMessage };
            }
            if (resumeBoundaryState.valid && isBeforeResumeBoundary(currentMessage, resumeBoundaryState.timestamp)) {
                const resumeMetadata = {
                    ...messageMetadata(currentMessage),
                    delivered: false,
                    delivery_status: 'dismissed',
                    delivery_state: MESSAGE_DELIVERY_STATES.DISMISSED,
                    suggestion_visibility: SUGGESTION_VISIBILITY.HIDDEN_DISMISSED,
                    held_reason: 'resume_obsolete',
                    dismissed_at: new Date().toISOString(),
                    dismissed_by_resume: true,
                    provider_message_id: null,
                };
                const result = typeof Message.update === 'function'
                    ? await Message.update({
                        delivery_state: MESSAGE_DELIVERY_STATES.DISMISSED,
                        delivery_source: currentMessage.delivery_source || resumeMetadata.delivery_source || 'AUTO',
                        provider_message_id: null,
                        metadata: resumeMetadata,
                    }, {
                        where: {
                            id: currentMessage.id,
                            conversation_id: conversationId,
                            sender: 'ai',
                            provider_message_id: null,
                            [Op.and]: [literal(`(metadata->>'provider_send_attempted') IS DISTINCT FROM 'true'`)],
                        },
                    })
                    : [1];
                const updatedCount = Array.isArray(result) ? result[0] : 1;
                if (updatedCount === 1 || normalizeDeliveryState(currentMessage) === MESSAGE_DELIVERY_STATES.DISMISSED) {
                    currentMessage.metadata = resumeMetadata;
                    currentMessage.delivery_state = MESSAGE_DELIVERY_STATES.DISMISSED;
                    currentMessage.provider_message_id = null;
                    sseManager.emit(shopId, 'message_delivery_updated', {
                        conversation_id: conversationId,
                        message_id: currentMessage.id,
                        metadata: resumeMetadata,
                        delivery_state: MESSAGE_DELIVERY_STATES.DISMISSED,
                        delivery_source: currentMessage.delivery_source || resumeMetadata.delivery_source || 'AUTO',
                        provider_message_id: null,
                    });
                    return { providerConfirmed: false, persisted: true, resumeObsolete: true, message: currentMessage };
                }
            }
        } catch (err) {
            console.warn(`[worker] Failed to enforce Resume boundary on AI message: ${err.message}`);
            return { providerConfirmed: false, persisted: false, invalidated: true, message: currentMessage };
        }
    }

    // A Meta echo can win the race with the original provider request. Never
    // downgrade that durable truth to FAILED, and never replace its MID with a
    // stale response from the request that timed out.
    if (isProviderConfirmed(currentMessage)) {
        if (delivered && acknowledgedProviderIds.length > 0 && typeof Message.update === 'function') {
            const mergeConfirmedProviderIds = async (transaction = null) => {
                const locked = typeof Message.findOne === 'function'
                    ? await Message.findOne({
                        where: { id: currentMessage.id, conversation_id: conversationId, sender: 'ai' },
                        ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}),
                    })
                    : currentMessage;
                if (!locked) return;
                const lockedMetadata = messageMetadata(locked);
                const mergedProviderIds = [
                    ...(Array.isArray(lockedMetadata.provider_message_ids) ? lockedMetadata.provider_message_ids : []),
                    locked.provider_message_id,
                    lockedMetadata.provider_message_id,
                    ...acknowledgedProviderIds,
                ].filter((id, index, ids) => id && ids.indexOf(id) === index);
                const mergedMetadata = {
                    ...lockedMetadata,
                    ...(observeAcknowledgedReply && isProviderConfirmed(locked)
                        && lockedMetadata.confidence_scope !== 'delivered'
                        && (locked.delivery_source || lockedMetadata.delivery_source) !== 'DRAFT_APPROVAL'
                        ? observeAcknowledgedReply(locked.content) : {}),
                    provider_message_ids: mergedProviderIds,
                    ...(delivered ? {
                        provider_accepted_at: lockedMetadata.provider_accepted_at || new Date().toISOString(),
                    } : {}),
                };
                await Message.update({ metadata: mergedMetadata }, {
                    where: { id: currentMessage.id, conversation_id: conversationId, sender: 'ai' },
                    ...(transaction ? { transaction } : {}),
                });
                currentMessage.metadata = mergedMetadata;
                currentMessage.provider_message_id = locked.provider_message_id
                    || lockedMetadata.provider_message_id
                    || primaryProviderMessageId;
            };
            if (sequelize?.getDialect?.() === 'postgres' && typeof sequelize.transaction === 'function') {
                await sequelize.transaction((transaction) => mergeConfirmedProviderIds(transaction));
            } else {
                await mergeConfirmedProviderIds();
            }
        }
        const confirmedMetadata = messageMetadata(currentMessage);
        const confirmedState = normalizeDeliveryState(currentMessage);
        const confirmedProviderMessageId = currentMessage.provider_message_id
            || confirmedMetadata.provider_message_id
            || null;
        sseManager.emit(shopId, 'message_delivery_updated', {
            conversation_id: conversationId,
            message_id: currentMessage.id,
            metadata: confirmedMetadata,
            delivery_state: confirmedState,
            provider_message_id: confirmedProviderMessageId,
            delivery_source: currentMessage.delivery_source || confirmedMetadata.delivery_source || null,
            content: currentMessage.content || null,
            sender: currentMessage.sender === 'business' ? 'agent' : currentMessage.sender || null,
            created_at: currentMessage.created_at || null,
        });
        await recordAcceptedAiReplyShadow(shopId, currentMessage);
        return { providerConfirmed: true, persisted: false, message: currentMessage };
    }

    const resolvedState = deliveryState || (delivered
        ? MESSAGE_DELIVERY_STATES.SENT
        : heldReason === 'draft_mode'
            ? MESSAGE_DELIVERY_STATES.DRAFT_READY
            : MESSAGE_DELIVERY_STATES.HELD);
    const resolvedVisibility = suggestionVisibility || (delivered
        ? SUGGESTION_VISIBILITY.HIDDEN_SENT
        : resolvedState === MESSAGE_DELIVERY_STATES.DRAFT_READY
            ? SUGGESTION_VISIBILITY.VISIBLE_DRAFT_REVIEW
            : SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW);
    const resolvedMetadata = {
        ...messageMetadata(currentMessage),
        // This branch already has a provider acknowledgement and uses the existing
        // conditional delivery update. An echo that wins the race keeps its state.
        ...(delivered && primaryProviderMessageId && observeAcknowledgedReply
            ? observeAcknowledgedReply(currentMessage?.content) : {}),
        delivered: Boolean(delivered),
        delivery_status: delivered ? 'sent' : resolvedState === MESSAGE_DELIVERY_STATES.DRAFT_READY ? 'pending' : 'held',
        delivery_state: resolvedState,
        delivery_source: deliverySource,
        held_reason: heldReason,
        suggestion_visibility: resolvedVisibility,
        // Meta's own mid for the reply — the only durable link between our row
        // and what the customer actually received.
        provider_message_id: primaryProviderMessageId,
        ...(acknowledgedProviderIds.length > 0 ? { provider_message_ids: acknowledgedProviderIds } : {}),
        ...(Array.isArray(providerComponents) && providerComponents.length > 0
            ? { provider_components: providerComponents }
            : {}),
        ...(providerFailure ? { provider_failure: providerFailure } : {}),
        provider_send_confirmed: Boolean(delivered),
        ...(delivered ? {
            provider_accepted_at: messageMetadata(currentMessage).provider_accepted_at || new Date().toISOString(),
        } : {}),
        ...(heldReason === 'provider_send_failed' ? { provider_send_attempted: true } : {}),
    };
    lifecycleLogger.info(
        resolvedState === MESSAGE_DELIVERY_STATES.DRAFT_READY
            ? 'ai_draft_ready'
            : delivered
                ? 'ai_provider_send_success'
                : 'ai_candidate_held',
        {
            shopId,
            conversationId,
            messageId: aiMessage?.id || null,
            deliveryState: resolvedState,
            providerMessageId: primaryProviderMessageId,
            providerMessageIds: acknowledgedProviderIds,
            heldReason,
        },
    );
    if (resolvedVisibility === SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW) {
        lifecycleLogger.info('ai_suggestion_shown_hitl', {
            shopId,
            conversationId,
            messageId: aiMessage?.id || null,
            heldReason,
        });
    }
    const updateValues = {
        ...(providerMessageId ? { external_id: providerMessageId } : {}),
        metadata: resolvedMetadata,
        delivery_state: resolvedState,
        delivery_source: deliverySource,
        provider_message_id: primaryProviderMessageId,
    };
    if (currentMessage) {
        const providerBoundaryFinalization = delivered || heldReason === 'provider_send_failed';
        let providerOutcomePersisted = false;
        try {
            if (providerBoundaryFinalization && typeof Message.update === 'function') {
                const finalizationResult = await Message.update(updateValues, {
                    where: {
                        id: currentMessage.id,
                        conversation_id: conversationId,
                        sender: 'ai',
                        delivery_state: MESSAGE_DELIVERY_STATES.SEND_PENDING,
                        provider_message_id: null,
                    },
                });
                const updatedCount = Array.isArray(finalizationResult) ? finalizationResult[0] : 1;
                if (updatedCount !== 1) {
                    const latest = typeof Message.findOne === 'function'
                        ? await Message.findOne({
                            where: { id: currentMessage.id, conversation_id: conversationId, sender: 'ai' },
                        })
                        : null;
                    if (latest && isProviderConfirmed(latest)) {
                        const latestMetadata = messageMetadata(latest);
                        const latestProviderMessageId = latest.provider_message_id
                            || latestMetadata.provider_message_id
                            || primaryProviderMessageId;
                        const latestProviderMessageIds = [
                            ...(Array.isArray(latestMetadata.provider_message_ids)
                                ? latestMetadata.provider_message_ids
                                : []),
                            ...acknowledgedProviderIds,
                            latestProviderMessageId,
                        ].filter((id, index, ids) => id && ids.indexOf(id) === index);
                        return finalizeAiMessage(latest, shopId, conversationId, {
                            delivered: true,
                            providerMessageId: latestProviderMessageId,
                            providerMessageIds: latestProviderMessageIds,
                            observeAcknowledgedReply,
                        });
                    }
                    const error = new Error('AI message lifecycle changed before provider outcome was persisted');
                    error.code = 'LIFECYCLE_CONFLICT';
                    throw error;
                }
                providerOutcomePersisted = Boolean(delivered);
            } else if (typeof Message.update === 'function') {
                const finalizationResult = await Message.update(updateValues, {
                    where: {
                        id: currentMessage.id,
                        conversation_id: conversationId,
                        sender: 'ai',
                        provider_message_id: null,
                        delivery_state: { [Op.ne]: MESSAGE_DELIVERY_STATES.DISMISSED },
                        [Op.and]: [literal(`(metadata->>'provider_send_attempted') IS DISTINCT FROM 'true'`)],
                    },
                });
                const updatedCount = Array.isArray(finalizationResult) ? finalizationResult[0] : 1;
                if (updatedCount !== 1) {
                    const latest = typeof Message.findOne === 'function'
                        ? await Message.findOne({
                            where: { id: currentMessage.id, conversation_id: conversationId, sender: 'ai' },
                        })
                        : null;
                    if (latest && isProviderConfirmed(latest)) {
                        return { providerConfirmed: true, persisted: false, message: latest };
                    }
                    if (latest && normalizeDeliveryState(latest) === MESSAGE_DELIVERY_STATES.DISMISSED) {
                        return { providerConfirmed: false, persisted: false, resumeObsolete: true, message: latest };
                    }
                    const error = new Error('AI message lifecycle changed before non-provider outcome was persisted');
                    error.code = 'LIFECYCLE_CONFLICT';
                    throw error;
                }
            } else if (typeof currentMessage.update === 'function') {
                // Focused unit harnesses may only expose the instance API. Production
                // always has the conditional static update above.
                await currentMessage.update(updateValues);
                providerOutcomePersisted = Boolean(delivered);
            }
            currentMessage.metadata = resolvedMetadata;
            currentMessage.delivery_state = resolvedState;
            currentMessage.delivery_source = deliverySource;
            currentMessage.provider_message_id = primaryProviderMessageId;
            if (delivered && providerOutcomePersisted) {
                await recordAcceptedAiReplyShadow(shopId, currentMessage);
            }
            if (delivered && typeof Conversation.update === 'function' && currentMessage.content) {
                await Conversation.update(
                    { message: currentMessage.content },
                    { where: { id: conversationId, shop_id: shopId } },
                );
            }
        } catch (err) {
            if (providerBoundaryFinalization) throw err;
            console.warn(`[worker] Failed to stamp delivery flag on AI message: ${err.message}`);
            return { providerConfirmed: false, persisted: false, invalidated: true, message: currentMessage };
        }
    }
    const message = currentMessage?.toJSON ? currentMessage.toJSON() : currentMessage;
    sseManager.emit(shopId, 'new_message', {
        conversation_id: conversationId,
        message: message
            ? {
                ...message,
                metadata: resolvedMetadata,
                delivery_state: resolvedState,
                delivery_source: deliverySource,
                provider_message_id: primaryProviderMessageId,
                is_transcript_message: Boolean(delivered),
            }
            : null,
    });
    return { providerConfirmed: Boolean(delivered), persisted: true, message: currentMessage };
}

/**
 * Make a billing pause visible to the merchant, without telling the customer.
 *
 * Pausing the AI when billing lapses is correct; leaving nobody aware of it is
 * not. The customer's message is stored and the inbox still works, but before
 * this the only trace was a console line: the merchant saw a message arrive and
 * no reply, with nothing anywhere saying why. The one job that alerts on a
 * waiting customer (customer-waiting-notifier) only scans conversations flagged
 * `hitl`, which these never are, so it could not see them either.
 *
 * Deliberately merchant-only. Nothing is sent to the customer: a suspended shop
 * may have churned, so an automated "the shop will reply shortly" is a promise
 * we cannot keep, and it would spend Send API calls on a shop that is not paying.
 * The customer is never told anything about the merchant's billing.
 *
 * Deliberately does NOT set `hitl`. The HITL guard runs *before* this one, so
 * flagging the conversation would outlive the pause — paying the invoice would
 * restore billing but the AI would stay silent on every conversation touched
 * while suspended, until a human cleared each one by hand.
 *
 * Best-effort throughout: the reply is already being withheld, and a failure to
 * announce that must not also fail the job and send it to the DLQ.
 */
async function signalBillingPause({ shopId, conversationId, messageId, status, platform }) {
    // Why the AI stayed silent, on the message itself — a container log rotates,
    // and "why did my customer get no answer on the 3rd?" is asked much later.
    try {
        if (messageId) {
            const inbound = await Message.findByPk(messageId);
            if (inbound) {
                await inbound.update({
                    metadata: {
                        ...(inbound.metadata || {}),
                        ai_skipped_reason: 'subscription_inactive',
                        ai_skipped_at: new Date().toISOString(),
                        subscription_status: status || null,
                    },
                });
            }
        }
    } catch (err) {
        console.warn(`[worker] Could not record billing pause on message ${messageId}: ${err.message}`);
    }

    // One alert per shop per day, however many customers write in. The merchant
    // needs to know they have customers waiting, not one notification each.
    try {
        const merchantNotificationService = require('../modules/notification/merchant-notification.service');
        const { NOTIFICATION_EVENTS } = require('../modules/notification/notification-events');
        await merchantNotificationService.notifyShop(
            shopId,
            NOTIFICATION_EVENTS.PAYMENT_SUBSCRIPTION_ISSUE,
            {
                issue: 'AI replies are paused because your billing needs attention. '
                    + 'Customer messages are arriving and waiting for a manual reply.',
                subscriptionStatus: status || 'unknown',
                conversationId,
                platform,
            },
            {
                dedupeKey: `billing_paused:${shopId}:${new Date().toISOString().split('T')[0]}`,
                dedupeTtlSeconds: 24 * 60 * 60,
            },
        );
    } catch (err) {
        console.warn(`[worker] Could not queue billing-pause alert for shop ${shopId}: ${err.message}`);
    }

    // Open dashboards reflect it immediately rather than at the next poll.
    try {
        sseManager.emit(shopId, 'ai_paused', {
            conversation_id: conversationId,
            reason: 'subscription_inactive',
        });
    } catch (_) { /* SSE is a convenience, never a requirement */ }
}

/**
 * Legacy conversation-quota decision — RETIRED by ADR-0011.
 *
 * The commercial contract sets `conversationEntitlement = null`: no conversation
 * is metered, capped or sold, and there is no monthly reset. Usage events
 * remain non-gating telemetry. Automated replies are gated solely by billing
 * status (Guard 4c / `isAiActive`), which runs before this decision.
 *
 * Kept as a function so pre-cutover jobs and callers keep resolving; it no
 * longer reads `within_allowance`, conversation metadata or quota fields, so an
 * exhausted historical counter can never silently withhold a reply again.
 *
 * @returns {boolean} true when the shop has a subscription row; false only when
 *          no row exists (entitlement cannot be proven — fail closed).
 */
function resolveAllowanceDecision({ subscription } = {}) {
    return Boolean(subscription);
}

/**
 * Core job handler. Called by the BullMQ worker for each message job.
 *
 * Expected job.data shape:
 *   shopId, conversationId, messageId, externalId, message,
 *   platform, recipientId, senderInfo, metaChannelId, metaAssetId, replyContext
 */
async function processMessageJob(job) {
    // ── Canary short-circuit ────────────────────────────────────────────────
    // Synthetic probe enqueued by pipeline-canary.job.js to prove the
    // enqueue → worker → complete loop is alive (the exact path the BullMQ jobId
    // bug silently broke). Sets a heartbeat and returns BEFORE any DB / AI / send
    // work, so it costs nothing and never messages a real customer.
    if (job.data && job.data.canary) {
        try { await cacheRedis.set('canary:msg:last_ok', String(Date.now())); } catch (_) { /* best-effort */ }
        return { canary: true, ok: true };
    }
    const workerJob = job;

    const {
        shopId,
        conversationId,
        messageId,
        externalId,
        message,
        platform,
        recipientId,
        senderInfo = {},
        metaChannelId = null,
        metaAssetId = null,
        traceId: jobTraceId = null,
        idempotencyKey: jobIdempotencyKey = null,
        turnId: requestedTurnId = null,
        within_allowance: jobWithinAllowance,
        replyContext: jobReplyContext = null,
    } = job.data;

    // ── Burst flush: coalesce a rapid-fire multi-message turn into ONE reply ──
    // A burst-flush job carries no single message — it stands in for every
    // unanswered customer message in the conversation. Load them, fold them into
    // one turn, and feed the rest of the pipeline as if they were one message.
    // See burst-coalescer.js for why this exists (multi-message → one answer).
    let effMessage = message;
    let effExternalId = externalId;
    let effImageUrls = [];
    let historyExcludeIds = messageId ? [messageId] : [];
    let replyContext = jobReplyContext;
    let logicalTurnId = null;
    let burstTurnMessages = null;
    if (job.data.burstFlush) {
        const burst = require('../jobs/burst-coalescer');
        await burst.clearBurstState(conversationId); // next inbound opens a fresh window
        const turn = await burst.loadPendingCustomerTurn(conversationId);
        if (!turn.messages.length) {
            return { skipped: true, reason: 'burst_already_handled' };
        }
        effMessage = turn.combinedText || '';
        // Dedup anchor for the coalesced reply — a retried flush won't double-send.
        effExternalId = `burst:${turn.lastMessageId}`;
        effImageUrls = turn.imageUrls;
        historyExcludeIds = turn.messageIds;
        replyContext = turn.messages.at(-1)?.metadata?.reply_to || null;
        logicalTurnId = turn.logicalTurnId;
        burstTurnMessages = turn.messages;
    }

    // P+02: an interactive choice tap arrives as an ordinary (text-empty)
    // inbound whose durable row carries quick_reply.payload — the ingress
    // already verified signature, persisted the receipt and deduped. Here we
    // only READ the reference; execution happens after the guards, through the
    // interaction kernel, which reloads all business state server-side.
    let tappedPayload = null;
    try {
        if (job.data.burstFlush) {
            // B6-2 (verify-A3 a3c15 Gap-1): a tap followed by a typed message
            // inside the same burst window used to read only the TAIL message's
            // quick_reply payload, so the tap was silently never resolved.
            // Semantics chosen — LAST parseable tap wins (scan newest→oldest,
            // first hit): byte-identical to the old behavior whenever the tail
            // carries a parseable payload (the only shape that ever resolved),
            // and consistent with kernel supersession (a later same-kind offer
            // supersedes the earlier one, so the newest tap is the live row).
            // Free-text/numbered resolution below is untouched; malformed
            // `p1:` shapes now stay free text (strict contract parse, the same
            // doctrine that rejects them in interactions.service) instead of
            // forcing a rejection reply for an unforgable-by-us payload.
            const { parsePayload } = require('../modules/interactions/interaction.contract');
            for (let i = (burstTurnMessages?.length || 0) - 1; i >= 0; i -= 1) {
                const candidate = burstTurnMessages[i]?.metadata?.quick_reply?.payload;
                if (candidate && parsePayload(String(candidate))) {
                    tappedPayload = String(candidate);
                    break;
                }
            }
        } else if (messageId && typeof Message.findByPk === 'function') {
            const inboundRow = await Message.findByPk(messageId, { attributes: ['metadata'] });
            tappedPayload = inboundRow?.metadata?.quick_reply?.payload || null;
        }
    } catch (_) { tappedPayload = null; }

    // P+05 hygiene: gap evidence stores the LAST customer utterance of a burst
    // turn, not the concatenated mini-transcript (PII surface reduction; the
    // capture service masks the rest).
    const gapUtterance = burstTurnMessages?.at(-1)?.content || effMessage;

    // Resolve the channel once and pass it to every step that needs it. With
    // multi-page shops (one shop owns N FB Pages), routing
    // every send back through the same channel the message arrived on is the
    // only correct behavior — see Phase 1-2 of the multi-channel rework.
    const jobChannel = await resolveChannelForJob(shopId, platform, metaChannelId, metaAssetId);
    if (!jobChannel) {
        const error = new Error(`Meta channel is unavailable for shop ${shopId} and platform ${platform}`);
        error.code = 'META_CHANNEL_UNAVAILABLE';
        error.retryable = true;
        throw error;
    }

    // ── Guard 1: Redis idempotency ──────────────────────────────────────────
    const dedupScope = metaChannelId || metaAssetId || platform || 'unknown';
    const dedupKey = effExternalId ? `msg:dedup:${shopId}:${dedupScope}:${effExternalId}` : null;
    const turnId = requestedTurnId || effExternalId || messageId || String(job.id);
    logicalTurnId = logicalTurnId || turnId;
    const automaticCandidateKey = deriveAutomaticSendIdempotencyKey({
        shopId,
        conversationId,
        turnId: logicalTurnId,
    });
    if (dedupKey) {
        const isNew = await claimDedupKey(dedupKey);
        if (!isNew) {
            const staleCandidate = typeof Message.findOne === 'function'
                ? await Message.findOne({
                    where: {
                        conversation_id: conversationId,
                        sender: 'ai',
                        send_idempotency_key: automaticCandidateKey,
                    },
                })
                : null;
            const staleMetadata = staleCandidate?.metadata && typeof staleCandidate.metadata === 'object'
                ? staleCandidate.metadata
                : {};
            const claimedAtMs = Date.parse(staleMetadata.provider_send_claimed_at || '');
            const staleClaim = staleCandidate
                && normalizeDeliveryState(staleCandidate) === MESSAGE_DELIVERY_STATES.SEND_PENDING
                && staleMetadata.provider_send_claimed === true
                && staleMetadata.provider_send_attempted !== true
                && (Number(workerJob.attemptsMade || 0) > 0
                    || !Number.isFinite(claimedAtMs)
                    || Date.now() - claimedAtMs > STALE_PROVIDER_CLAIM_MS);
            if (!staleClaim || !(await releaseStaleProviderClaim(staleCandidate))) {
                return { skipped: true, reason: 'duplicate', externalId: effExternalId };
            }
            await cacheRedis.del(dedupKey).catch(() => {});
        }
    }

    let recoveryControl = null;
    let recoveryStarted = false;
    let turnStartedAt = null;
    let deliveryLock = null;
    let stableTraceId = jobTraceId || job.id || effExternalId || conversationId;
    try {
        const recovery = require('../modules/ai/recovery/turn-recovery.service');
        const { deriveIdempotencyKey } = require('../modules/ai/contracts/action.contract');
        const started = await recovery.startTurn({
            turnId,
            traceId: stableTraceId,
            shopId,
            conversationId,
            idempotencyKey: jobIdempotencyKey || deriveIdempotencyKey(['turn', shopId, conversationId, turnId]),
        });
        const startedAtState = timestampStateFor(started?.turn?.turn_started_at);
        if (!startedAtState.valid) {
            const error = new Error(`Recovery returned an invalid durable turn start for ${turnId}`);
            error.code = 'TURN_START_UNAVAILABLE';
            error.retryable = true;
            throw error;
        }
        recoveryStarted = true;
        turnStartedAt = new Date(startedAtState.timestamp).toISOString();
        stableTraceId = started.turn.trace_id || stableTraceId;
        recoveryControl = createRecoveryControl({
            turnId,
            shopId,
            conversationId,
            platform,
            recipientId,
            channel: jobChannel,
            language: job.data.language || 'en',
            turnStartedAt: started.turn.turn_started_at,
            initialState: started.turn.state || 'RECEIVED',
            // A model can legitimately take longer than the recovery holding
            // threshold. Do not send a second provider message while the AI
            // pipeline is still before its irreversible send boundary.
            providerDelayRecovery: false,
        });
    } catch (recoveryErr) {
        console.warn(`[worker] Recovery state unavailable for turn ${turnId}: ${recoveryErr.message}`);
    }
    if (!turnStartedAt) {
        if (recoveryControl) await recoveryControl.close().catch(() => {});
        if (dedupKey) await cacheRedis.del(dedupKey).catch(() => {});
        const error = new Error(`Durable turn start is unavailable for ${turnId}`);
        error.code = 'TURN_START_UNAVAILABLE';
        error.retryable = true;
        throw error;
    }
    try {
    // ── Guard 2: HITL (human-in-the-loop) ──────────────────────────────────
    const conversation = await Conversation.findOne({
        where: { id: conversationId, shop_id: shopId },
        attributes: ['id', 'customer_id', 'channel', 'meta_channel_id', 'hitl', 'status', 'metadata'],
    });
    if (!conversation) {
        console.warn(`[worker] Conversation ${conversationId} not found for shop ${shopId} — skipping job`);
        return { skipped: true, reason: 'conversation_not_found' };
    }
    const resumeBoundaryState = resumeBoundaryStateFor(conversation);
    if (resumeBoundaryState.present && !resumeBoundaryState.valid) {
        const error = new Error(`Resume boundary is invalid for conversation ${conversationId}`);
        error.code = 'RESUME_BOUNDARY_INVALID';
        error.retryable = true;
        throw error;
    }
    await recoveryControl?.transitionTo('CONTEXT_BUILDING');
    if (conversation.hitl) return { skipped: true, reason: 'hitl_active' };
    if (conversation.status === 'needs_human') {
        // markForHumanHandoff (keyword fallback) historically set only the
        // status. It now also sets hitl; this is defense-in-depth for rows that
        // predate the fix.
        return { skipped: true, reason: 'needs_human' };
    }
    if (['closed', 'archived'].includes(conversation.status)) {
        return { skipped: true, reason: 'conversation_closed' };
    }

    // ── Guard 3: AI pause (30-min mute when agent sends manually) ──────────
    const paused = await cacheRedis.get(`ai:pause:${conversationId}`);
    if (paused) return { skipped: true, reason: 'ai_paused' };

    // ── Guard 4: Automation mode (single resolver, effective mode) ──────────
    // Emergency stop > shop inactive > effective channel configuration
    // (narrow-only clamped override else business default). Legacy Page mode
    // columns are storage-only and never read here.
    const [shopAISettings, channelAISettings, shopSafety] = await Promise.all([
        getShopAISettings(shopId),
        getChannelAISettings(jobChannel),
        loadShopSafetyState(shopId),
    ]);
    const resolvedAutomation = resolveWorkerAutomation({
        shopAiSettings: shopAISettings,
        channelSettings: channelAISettings,
        emergencyStop: shopSafety.emergencyStop,
        shopIsActive: shopSafety.shopIsActive,
    });
    const guardEffectiveMode = resolvedAutomation.mode;
    const aiSettings = buildWorkerAiSettings(
        shopAISettings,
        channelAISettings,
        guardEffectiveMode,
        { shopTimezone: shopSafety.shopTimezone },
    );
    recoveryControl?.setPolicySettings(aiSettings);
    if (guardEffectiveMode === AI_REPLY_MODES.MANUAL) {
        try {
            const merchantNotificationService = require('../modules/notification/merchant-notification.service');
            const { NOTIFICATION_EVENTS } = require('../modules/notification/notification-events');
            await merchantNotificationService.notifyShop(
                shopId,
                NOTIFICATION_EVENTS.AI_HITL,
                {
                    reason: 'manual_mode_inbound_message',
                    conversationId,
                    lastMessage: effMessage ? String(effMessage).slice(0, 180) : undefined,
                },
                {
                    dedupeKey: `manual_mode:${conversationId}`,
                    dedupeTtlSeconds: 120,
                }
            ).catch(() => {});
        } catch {
            // notification failure must not fail the job
        }
        return {
            skipped: true,
            reason: manualSkipReason(resolvedAutomation),
            scope: 'shop',
            mode_source: resolvedAutomation.modeSource,
        };
    }


    // Replays and prospective mode changes must reuse the candidate already
    // associated with this turn. In particular, a DRAFT candidate must not be
    // upgraded into an AUTO send when the business mode changes later.
    const automaticSendIdempotencyKey = deriveAutomaticSendIdempotencyKey({
        shopId,
        conversationId,
        turnId: logicalTurnId,
    });
    let existingAutomaticCandidate = null;
    if (typeof Message.findOne === 'function') {
        const foundAutomaticCandidate = await Message.findOne({
            where: {
                conversation_id: conversationId,
                sender: 'ai',
                send_idempotency_key: automaticSendIdempotencyKey,
            },
        });
        if (foundAutomaticCandidate) {
            const existingState = normalizeDeliveryState(foundAutomaticCandidate);
            const existingMetadata = foundAutomaticCandidate.metadata
                && typeof foundAutomaticCandidate.metadata === 'object'
                ? foundAutomaticCandidate.metadata
                : {};
            const claimedAtMs = Date.parse(existingMetadata.provider_send_claimed_at || '');
            const claimIsStale = existingMetadata.provider_send_claimed === true
                && (Number(workerJob.attemptsMade || 0) > 0
                    || !Number.isFinite(claimedAtMs)
                    || Date.now() - claimedAtMs > STALE_PROVIDER_CLAIM_MS);
            let reusable = existingState === MESSAGE_DELIVERY_STATES.SEND_PENDING
                && existingMetadata.provider_send_attempted !== true
                && isAutoSendMode(guardEffectiveMode)
                && (existingMetadata.provider_send_claimed !== true || claimIsStale);
            if (reusable && claimIsStale) {
                reusable = await releaseStaleProviderClaim(foundAutomaticCandidate);
            }
            if (reusable) {
                // A previous attempt was delayed before provider delivery (for
                // example by Meta rate limiting). Reuse the persisted candidate
                // instead of creating a second row.
                existingAutomaticCandidate = foundAutomaticCandidate;
            } else {
                // An earlier attempt may have durably saved provider acceptance
                // but exhausted retries before writing the shadow event.
                return finishAlreadyClaimedAutomaticSend(
                    shopId,
                    conversationId,
                    foundAutomaticCandidate,
                    existingState,
                );
            }
        }
    }

    // ── Guard 4b: Connected channel safety gate ─────────────────────────────
    // A missing/revoked token is represented by the channel status, not by the
    // deprecated Page AI settings fields.
    if (jobChannel.status !== 'CONNECTED') {
        return { skipped: true, reason: 'channel_disconnected' };
    }

    // ── Guard 4c: Subscription billing status ───────────────────────────────
    // Pause automated AI replies when the shop's plan is suspended/cancelled. The
    // inbound message is already persisted and
    // the manual inbox still works — we withhold only the *automated* reply, and
    // do so before the (LLM-costing) sentiment/AI steps below. Fails open: a
    // missing subscription row never blocks AI.
    let billingSub = null;
    {
        const { Subscription } = require('../modules/entities');
        const { isAiActive } = require('../modules/subscription/subscription.access');
        billingSub = await Subscription.findOne({
            where: { shop_id: shopId },
            attributes: ['status', 'conversations_limit', 'conversations_used', 'topup_balance'],
        }).catch(() => null);
        if (!isAiActive(billingSub)) {
            console.log(`[worker] AI paused for shop ${shopId}: subscription status=${billingSub?.status}`);
            await signalBillingPause({
                shopId,
                conversationId,
                messageId,
                status: billingSub?.status,
                platform,
            });
            return { skipped: true, reason: 'subscription_inactive', status: billingSub?.status || null };
        }
    }

    // ── Guard 4d: Conversation quota — RETIRED (ADR-0011) ───────────────────
    // conversationEntitlement is null; no conversation is metered, billed or
    // blocked. Usage events stay as non-gating telemetry. This decision is kept
    // only as a fail-closed "a shop must have a subscription row" check, and it
    // can never withhold a reply for an exhausted historical counter.
    const allowanceDecision = resolveAllowanceDecision({ subscription: billingSub });
    if (allowanceDecision === false) {
        return { skipped: true, reason: 'subscription_missing' };
    }

    // ── Guard 5: Sentiment — auto-escalate angry/frustrated customers ──────
    // Fast keyword pre-check first (no LLM cost); LLM used only for ambiguous cases.
    // On any failure, default to treating the customer as negative/escalation-needed (safe fallback).
    {
        let sentimentResult;
        try {
            const { analyzeSentiment } = require('../modules/ai/sentiment.service');
            sentimentResult = await analyzeSentiment(effMessage, shopId);
        } catch (sentimentErr) {
            console.error(`[worker] Sentiment analysis failed, defaulting to escalation`, { error: sentimentErr.message });
            sentimentResult = { sentiment: 'negative', score: -1, method: 'fallback' };
        }
        try {
            const { shouldAutoEscalate } = require('../modules/ai/sentiment.service');
            if (shouldAutoEscalate(sentimentResult.sentiment)) {
                console.log(`[worker] Auto-escalating conv ${conversationId}: sentiment=${sentimentResult.sentiment} (${sentimentResult.method})`);
                // Pause AI + reassure the customer + deliver on the same channel the
                // inbound arrived on (shared with the low-confidence handoff path).
                await requireHumanRecovery({
                    turnId,
                    traceId: stableTraceId,
                    turnStartedAt,
                    recoveryAvailable: recoveryStarted,
                    conversation, shopId, conversationId,
                    platform, recipientId, channel: jobChannel,
                    reason: `sentiment_${sentimentResult.sentiment}`,
                });
                return { skipped: true, reason: 'auto_escalated', sentiment: sentimentResult.sentiment };
            }
        } catch (escalateErr) {
            // If escalation itself fails, log and proceed with normal AI processing
            if (escalateErr?.retryable) throw escalateErr;
            console.error(`[worker] Auto-escalation handler failed (continuing)`, { error: escalateErr.message });
        }
    }

    // ── Run AI pipeline ─────────────────────────────────────────────────────
    const history = await loadConversationHistory(conversationId, historyExcludeIds);
    const detectedLanguage = ConversationStateService.detectLanguage(effMessage);
    const entities = ConversationStateService.extractEntities(effMessage);
    await recoveryControl?.transitionTo('AGENT_RUNNING');
    const staticConfigAvailable = await resolveStaticConfigAvailability(shopId, aiSettings);

    // Stage 2 is a read-only shadow. It records the deterministic proposal and
    // never decides routing, sends, or mutations; the existing order-flow and
    // conversational paths below remain authoritative.
    let shadowProposal = null;
    let shadowIntentRecord = null;
    let shadowTraceId = stableTraceId;
    try {
        const { classify } = require('../modules/ai/intent/stage2-rules');
        const { createIntentRecord } = require('../modules/ai/contracts/intent.contract');
        const OrderSessionService = require('../modules/order/order-session-standalone.service');
        const activeOrderSession = typeof OrderSessionService.getActiveSession === 'function'
            ? await OrderSessionService.getActiveSession(shopId, recipientId, metaChannelId, conversation.customer_id || null).catch(() => null)
            : null;
        shadowProposal = classify(effMessage, {
            language: detectedLanguage,
            hasAttachment: effImageUrls.length > 0,
            staticConfigAvailable,
            activeSession: activeOrderSession?.status === 'ACTIVE',
        });
        shadowTraceId = stableTraceId;
        shadowIntentRecord = {
            ...createIntentRecord({
                intentId: shadowProposal.intentId,
                domain: shadowProposal.domain,
                slots: shadowProposal.slots,
                confidence: shadowProposal.confidence,
                source: shadowProposal.source,
                evidenceIds: [],
                traceId: shadowTraceId,
            }),
            matchedRule: shadowProposal.matchedRule,
        };
        await ConversationStateService.updateConversationState(conversationId, {
            intent: shadowIntentRecord.intentId,
            language: detectedLanguage,
            confidence: Math.round(shadowIntentRecord.confidence * 100),
            intentConfidence: shadowIntentRecord.confidence,
            intentRecord: shadowIntentRecord,
        });
    } catch (shadowErr) {
        // Shadow telemetry must never make an inbound turn fail.
        console.warn(`[worker] Stage-2 shadow classification skipped for conv ${conversationId}: ${shadowErr.message}`);
    }

    const ingestionResult = {
        shop_id: shopId,
        customer_channel_id: recipientId,
        platform,
        conversation_id: conversationId,
        // A9 MF-1 (D-P2-01): the keyword-fallback tier seeds the order session via
        // this object, and getActiveSession matches meta_channel_id EXACTLY. These
        // two fields must carry the SAME values the worker's own resume path uses
        // just above (`metaChannelId`, `conversation.customer_id`) — otherwise a
        // session seeded during a provider outage lands under a null meta channel
        // and is orphaned on the next turn instead of resuming. Both are in scope.
        meta_channel_id: metaChannelId,
        customer_id: conversation.customer_id || null,
        sender_info: senderInfo,
        reply_context: replyContext,
    };

    // ── Order capture (deterministic step-machine) ─────────────────────────
    // Runs BEFORE the conversational LLM. Continues an active order session, or
    // starts one when the customer shows clear purchase intent for an identified
    // product. While a session is in progress the LLM is skipped so order data is
    // captured reliably and an Order row is actually created on confirmation.
    // (Without this, the bot collects name/phone/address as chat but never makes
    // an order — see order-flow.service.js.)
    let rawResponse, confidence, sourceReferences, productPresentation = null;
    // Card UX refinement (founder mission 2026-12-09 §1): the router offers a
    // SHORT form (echo suppressed because the card carries the facts). It is
    // applied ONLY after the gate confirms that card actually ships; otherwise
    // the full authoritative echo goes out. So suppression never outruns
    // delivery.
    let proposedResponseCondensed = null;
    let groundingEvidence = grounding.emptyEvidence(shopId);
    let replySource = null;
    let replyProvider = null;
    let knowledgeObservation;
    let fallbackUsed;
    let proposedAttachments = [];
    // PE-06: an AI product card reuses the normalizedMessage.product_card
    // carrier the merchant sendProductCard path established (conversation
    // controller -> provider generic template). Null until a presentation
    // render proposes one; the outbound gate re-authorizes its image either way.
    // Batch 1b: the same carrier holds ONE card (1a object) or a bounded
    // carousel (array, ≤3); this path is shape-agnostic — evaluateCandidate
    // re-authorizes every element and the provider serializes the array into
    // ONE generic-template message.
    let proposedProductCard = null;
    let humanRequired = false;
    let orderFlow = { handled: false };
    let knowledgeGapCaptured = false;
    let fallbackKnowledgeGapSource = null;

    // P+02: resolve a choice tap (opaque p1: reference, or a bare number that
    // matches a live registry proposal outside capture-steps) BEFORE the order
    // bridge. The kernel re-checks shop/customer/page/conversation scope,
    // expiry, single-use and the bound business context, and executes ONLY
    // through existing authoritative paths with the same mutationsAllowed
    // policy a typed answer gets. Replays are pure no-ops.
    let interactionTurn = false;
    {
        let payloadToResolve = tappedPayload && String(tappedPayload).startsWith('p1:')
            ? String(tappedPayload)
            : null;
        // Rollback contract (docs 03 §12): flag OFF must disable ALL interaction
        // execution — an in-flight SENT proposal must not act after a kill switch.
        if (payloadToResolve) {
            let choicesEnabled = false;
            try {
                const pilotFeatures = require('../modules/pilot-features/pilot-features.service');
                choicesEnabled = await pilotFeatures.isInteractionChoicesEnabled(shopId);
            } catch (_) { choicesEnabled = false; }
            if (!choicesEnabled) {
                return { skipped: true, reason: 'interactions_disabled', conversationId };
            }
        }
        // interaction/1.1.0: the registry renders up to 13 numbered slots and
        // findNumberedLivePayload accepts 1–13 — the typed equivalence covers
        // the same range (was 1–9, leaving slots 10–13 unreachable by digits).
        if (!payloadToResolve && /^(?:[1-9]|1[0-3])$/.test(String(effMessage || '').trim())) {
            try {
                const pilotFeatures = require('../modules/pilot-features/pilot-features.service');
                if (await pilotFeatures.isInteractionChoicesEnabled(shopId)) {
                    const interactions = require('../modules/interactions/interactions.service');
                    payloadToResolve = await interactions.findNumberedLivePayload({
                        shopId, conversationId, number: String(effMessage).trim(),
                    });
                }
            } catch (_) { payloadToResolve = null; }
        }
        if (payloadToResolve) {
            interactionTurn = true;
            try {
                const interactions = require('../modules/interactions/interactions.service');
                // W3: recompute the effective stop/mode via the authoritative
                // resolver immediately before the mutation boundary (no stale mode).
                const interactionsMutationsAllowed = await resolveMutationsAllowed(shopId, jobChannel, guardEffectiveMode);
                const outcome = await interactions.resolveInteraction({
                    payload: payloadToResolve,
                    shopId,
                    customerChannelId: recipientId,
                    metaChannelId,
                    conversationId,
                    conversation,
                    mutationsAllowed: interactionsMutationsAllowed,
                    platform,
                    recipientId,
                    turnId,
                    turnStartedAt,
                    traceId: stableTraceId,
                });
                if (!outcome.resolved && outcome.code === 'INTERACTION_ALREADY_HANDLED') {
                    return { skipped: true, reason: 'interaction_replay', conversationId };
                }
                if (!outcome.resolved && outcome.code === 'INTERACTION_CHOICES_DISABLED') {
                    return { skipped: true, reason: 'interactions_disabled', conversationId };
                }
                // Product continuity after a choice tap: a null reference set is
                // an INTENTIONAL context clear (product-evidence.service
                // contextProductIds — "a reply with no product references clears
                // an older selection"), so persisting null here ungrounded the
                // tapped product and broke follow-ups like "নীলটা"/"আগেরটা" right
                // after a PRODUCT_SELECTION tap. Re-attach the kernel's OWN
                // verified selection — but ONLY for PRODUCT_SELECTION taps whose
                // outcome did NOT reject the product: a selection_unavailable /
                // selection_unbound tap just told the customer that product is
                // gone/unidentified, and persisting it as grounded context would
                // write a fact the same turn contradicts.
                const tappedMeta = outcome.meta;
                const tappedSelection = tappedMeta
                    && tappedMeta.interaction === 'PRODUCT_SELECTION'
                    && !tappedMeta.selection_unbound
                    && !tappedMeta.selection_unavailable
                    ? tappedMeta.selection
                    : null;
                const tappedProductId = tappedSelection && tappedSelection.product_id
                    ? String(tappedSelection.product_id)
                    : null;
                orderFlow = outcome.resolved ? {
                    handled: true,
                    response: outcome.response,
                    confidence: 1.0,
                    sourceReferences: tappedProductId
                        ? [{ kind: 'product', id: tappedProductId, contextEligible: true }]
                        : null,
                    meta: { order_session: 'interaction_resolved', ...(outcome.meta || {}) },
                } : {
                    handled: true,
                    confidence: 1.0,
                    sourceReferences: null,
                    response: detectedLanguage === 'en'
                        ? 'That option is no longer active — just send me a message instead. 🙂'
                        : 'এই অপশনটি আর সক্রিয় নেই — সরাসরি বার্তা লিখুন। 🙂',
                    meta: { order_session: 'interaction_rejected', code: outcome.code },
                };
            } catch (interactionErr) {
                console.error(`[worker] interaction resolve failed for conv ${conversationId}:`, interactionErr.message);
                orderFlow = {
                    handled: true,
                    confidence: 1.0,
                    sourceReferences: null,
                    response: detectedLanguage === 'en'
                        ? 'Something went wrong — send me a message instead and I will help. 🙂'
                        : 'কিছু একটা সমস্যা হয়েছে — সরাসরি বার্তা লিখুন, সাহায্য করব। 🙂',
                    meta: { order_session: 'interaction_error' },
                };
            }
        }
    }

    // STOP is terminal for this turn. Webhooks handle the fast path, but a
    // queued/retried job must re-check consent before order-flow or LLM work so
    // an already-running job cannot create a session or send after opt-out.
    try {
        const { classify } = require('../modules/ai/intent/stage2-rules');
        const stopIntent = classify(effMessage, { language: detectedLanguage });
        if (stopIntent?.intentId === 'STOP_OPT_OUT') {
            try {
                const consentService = require('../modules/consent/consent.service');
                if (conversation.customer_id && metaChannelId) {
                    await consentService.recordOptOut({
                        shopId,
                        channelId: metaChannelId,
                        customerId: conversation.customer_id,
                        platform,
                        source: 'keyword_stop_worker',
                        metadata: { conversationId },
                    });
                }
            } catch (consentErr) {
                // M06 R1 review #6: a RETRYABLE consent-store failure must NOT be
                // swallowed — re-throw so the outer STOP guard re-throws to BullMQ
                // and the job retries until the opt-out is durably recorded.
                // Otherwise the next ordinary message resumes automation. A
                // non-retryable audit failure still fails closed for THIS turn
                // (no send) without forcing a retry.
                if (consentErr?.retryable) throw consentErr;
            }
            return {
                success: true,
                conversationId,
                confidence: 1.0,
                sent: false,
                reason: 'stop_opt_out',
            };
        }
    } catch (stopErr) {
        if (stopErr?.retryable) throw stopErr;
        console.error(`[worker] STOP guard failed for conv ${conversationId}:`, stopErr.message);
    }

    if (!interactionTurn) {
        try {
            const { handleOrderFlow } = require('../modules/conversation/order-flow.service');
        {
            // Preserve the original turn trace for the existing live call site;
            // retries may arrive as a new BullMQ job ID without mutating BullMQ's
            // own identity or delayed-job bookkeeping.
            const job = { ...workerJob, id: stableTraceId };
            // W3: recompute the effective stop/mode via the authoritative resolver
            // immediately before the order-commit boundary, so a mid-turn emergency
            // stop / shop deactivation / narrowing cannot commit an order while the
            // reply is only held, and honor a mid-turn allow_order_creation disable.
            const orderFlowMutationsAllowed = await resolveMutationsAllowed(shopId, jobChannel, guardEffectiveMode);
            orderFlow = await handleOrderFlow({
                shopId,
                customerChannelId: recipientId,
                platform,
                message: effMessage,
                entities,
                language: detectedLanguage,
                imageUrls: effImageUrls,
                mutationsAllowed: orderFlowMutationsAllowed,
                conversationId,
                traceId: job.id || effExternalId || conversationId,
                metaChannelId,
                customerId: conversation.customer_id || null,
            });
        }
    } catch (ofErr) {
        console.error(`[worker] handleOrderFlow failed for conv ${conversationId}:`, ofErr.message);
        const failureOrderFlow = buildOrderFlowFailureResponse(effMessage, detectedLanguage);
        if (failureOrderFlow) {
            orderFlow = failureOrderFlow;
            opsAlert('Order flow failed on purchase intent — sent safe fallback instead of LLM', {
                detail: `shop=${shopId} conv=${conversationId}\nerror: ${ofErr.message}`,
                level: 'warning',
                context: { shopId, conversationId, error: ofErr.message },
            }).catch(() => {});
        }
        // Non-purchase messages remain non-fatal and fall through to conversational AI.
    }
    } // if (!interactionTurn)

    // ── Guard 5b: explicit human-agent request (D-P2-06) ───────────────────
    // Deterministic, before any LLM call and before the keyword-fallback tier:
    // a customer asking for a human gets the live handoff machinery shared with
    // sentiment escalation (HITL marked transactionally + holding reply through
    // the policy engine), never a conversational answer. Also completes the
    // handoff the in-session order-flow branch only paused the cart for.
    if (!orderFlow.handled) {
        try {
            const { classify } = require('../modules/ai/intent/stage2-rules');
            const humanIntent = classify(effMessage, { language: detectedLanguage });
            if (humanIntent && humanIntent.intentId === 'HUMAN_HANDOFF_REQUEST') {
                console.log(`[worker] Human-agent request detected for conv ${conversationId} — handing off`);
                await requireHumanRecovery({
                    turnId,
                    traceId: stableTraceId,
                    turnStartedAt,
                    recoveryAvailable: recoveryStarted,
                    conversation, shopId, conversationId,
                    platform, recipientId, channel: jobChannel,
                    reason: 'human_requested',
                });
                return {
                    success: true,
                    conversationId,
                    confidence: 1.0,
                    sent: false,
                    reason: 'human_requested',
                    handoff: true,
                };
            }
        } catch (humanErr) {
            if (humanErr?.retryable) throw humanErr;
            console.error(`[worker] Human-request guard failed (continuing normally)`, { error: humanErr.message });
        }
    }

    if (shadowProposal?.intentId === 'PURCHASE_INTENT_START') {
        try {
            const { hasPurchaseIntent } = require('../modules/conversation/order-flow.service');
            const liveStartedSession = orderFlow.meta?.order_session === 'started';
            if (!hasPurchaseIntent(effMessage) && !liveStartedSession) {
                await ConversationStateService.updateConversationState(conversationId, {
                    unsafeShadowActions: 1,
                    shadowDivergence: {
                        proposedIntent: shadowProposal.intentId,
                        livePurchaseIntent: false,
                        liveOrderSessionStarted: liveStartedSession,
                        traceId: shadowTraceId,
                    },
                });
            }
        } catch (shadowDivergenceErr) {
            console.warn(`[worker] Stage-2 divergence record skipped for conv ${conversationId}: ${shadowDivergenceErr.message}`);
        }
    }

    // P+02: at verified friction points, attach a registry proposal to this
    // turn's reply so the customer can tap instead of type. Flag-gated
    // (interaction_choices, default off) and non-fatal: any failure means the
    // plain-text conversation continues exactly as before.
    let turnInteractionId = null;
    {
        const ofMeta = orderFlow.meta || {};
        let proposalKind = null;
        // §9 state-appropriate choices: the verified summary keeps Confirm;
        // an INCOMPLETE checkout (ADD_MORE) gets Continue/Edit/Cancel; the
        // numbered product picker gets the SAME PRODUCT_SELECTION taps the
        // discovery lane offers (handleSelectionTap already owns the
        // SELECTING_PRODUCT continuation — only the authoring was missing).
        let confirmEligible = true;
        // UAT M-A fix: a session-START turn ("Jeans টা 32 সাইজ, ২টা নিবো" →
        // straight to ADD_MORE, or 2+ matches → SELECTING_PRODUCT) is a decision
        // point too. Its meta carries no step, so the kind is finalized from the
        // LOADED session below (PENDING_STEP).
        if ((ofMeta.order_session === 'continue' || ofMeta.order_session === 'started') && ofMeta.session_id) {
            const step = ofMeta.order_session === 'started' ? 'PENDING_STEP' : ofMeta.step;
            if (step === 'ORDER_SUMMARY') {
                proposalKind = 'CHECKOUT_DECISION';
            } else if (step === 'ADD_MORE') {
                proposalKind = 'CHECKOUT_DECISION';
                confirmEligible = false;
            } else if (step === 'SELECTING_PRODUCT') {
                proposalKind = 'PRODUCT_SELECTION';
            } else if (step === 'PENDING_STEP') {
                proposalKind = 'PENDING_STEP';
            }
        }
        if (ofMeta.order_session === 'question_deferred' && ofMeta.session_id) {
            proposalKind = 'CHECKOUT_RESUME';
        } else if (ofMeta.order_session === 'suspended_for_handoff' && ofMeta.session_id) {
            proposalKind = 'HUMAN_SUPPORT';
        } else if (ofMeta.session_id) {
            // Mission 2026-12-10 §5: returning from an informational question or
            // a handover must RE-PRESENT the current choices. Both resume
            // shapes (typed "continue" → order_session 'resumed'; a resume/
            // support chip tap → interaction_resumed with resumed_step) land
            // here; only decision-bearing steps get a proposal.
            const resumeStep = ofMeta.resumed_step
                || (ofMeta.order_session === 'resumed' ? ofMeta.step : null);
            if (resumeStep === 'ORDER_SUMMARY' || resumeStep === 'ADD_MORE') {
                proposalKind = 'CHECKOUT_DECISION';
                if (resumeStep === 'ADD_MORE') confirmEligible = false;
            }
        }
        if (proposalKind) {
            try {
                const pilotFeatures = require('../modules/pilot-features/pilot-features.service');
                if (await pilotFeatures.isInteractionChoicesEnabled(shopId)) {
                    const interactions = require('../modules/interactions/interactions.service');
                    const OrderSessionService = require('../modules/order/order-session-standalone.service');
                    const boundSession = await OrderSessionService
                        .getSessionForInteraction(ofMeta.session_id, shopId)
                        .catch(() => null);
                    // M-A: finalize a START turn's kind from the loaded
                    // session's REAL step (the meta deliberately carries none);
                    // other steps own no bounded decision → no proposal.
                    if (proposalKind === 'PENDING_STEP') {
                        const startStep = boundSession && boundSession.current_step;
                        proposalKind = startStep === 'ORDER_SUMMARY' || startStep === 'ADD_MORE'
                            ? 'CHECKOUT_DECISION'
                            : startStep === 'SELECTING_PRODUCT' ? 'PRODUCT_SELECTION' : null;
                        if (startStep === 'ADD_MORE') confirmEligible = false;
                    }
                    // Without a reloadable bound session there is no honest
                    // context version — do NOT create a proposal whose confirm
                    // could fire against repriced state.
                    const proposal = (boundSession && proposalKind)
                        ? await interactions.createProposal({
                            shopId,
                            customerId: conversation.customer_id || null,
                            customerChannelId: recipientId,
                            metaChannelId,
                            conversationId,
                            kind: proposalKind,
                            language: detectedLanguage === 'en' ? 'en' : 'bn',
                            session: boundSession,
                            contextVersion: interactions.contextVersionFor(boundSession),
                            // Picker taps: the machine's OWN numbered candidates
                            // as catalog DATA (service re-validates every id live).
                            ...(proposalKind === 'PRODUCT_SELECTION'
                                ? { options: ((boundSession.step_data && boundSession.step_data.product_candidates) || [])
                                    .filter((c) => c && c.id)
                                    .map((c) => ({
                                        product_id: String(c.id),
                                        title: String(c.name_bn || c.name || '').trim().slice(0, 20),
                                    })) }
                                : { confirmEligible }),
                        })
                        : null;
                    turnInteractionId = proposal?.interactionId || null;
                    // Mission §5: option copy may advertise taps ONLY when a row
                    // was actually authored (and sent) on this turn — never a
                    // button that is not in the send.
                    // Mission §5 (revised): option copy must name the taps on EVERY
                    // turn that authors a decision/resume/support row and sends its
                    // chips — not just the confirmEligible-false DECISION. Summary,
                    // resume and support replies ship chips too; the copy that never
                    // mentioned them was the gap. PRODUCT_SELECTION keeps its own
                    // numbered picker framing, and a turn with no authored row stays
                    // byte-identical (flag-ON no-op below).
                    if (turnInteractionId && (proposalKind === 'CHECKOUT_DECISION'
                        || proposalKind === 'CHECKOUT_RESUME' || proposalKind === 'HUMAN_SUPPORT')) {
                        orderFlow = {
                            ...orderFlow,
                            response: `${orderFlow.response || ''}\n\n${detectedLanguage === 'en'
                                ? 'Or pick an option below.'
                                : 'অথবা নিচের অপশন থেকে বেছে নিন।'}`,
                        };
                    }
                }
            } catch (proposalErr) {
                // B6-3 (verify-A3 E1): a failure here used to be swallowed into
                // a console line, hiding the one shape that matters — a UNIQUE
                // collision on idx_customer_interactions_live means a stranded/
                // racing live sibling wedged this (conversation, kind) and the
                // kind silently degraded to text-only. Grep-able durable lines
                // distinguish it from every other failure; still non-fatal.
                const uniqueCollision = proposalErr?.name === 'SequelizeUniqueConstraintError'
                    || /idx_customer_interactions_live|duplicate key value/i.test(String(proposalErr?.message || ''));
                lifecycleLogger.error(uniqueCollision ? 'INTERACTION_PROPOSAL_UNIQUE_COLLISION' : 'INTERACTION_PROPOSAL_FAILED', proposalErr, {
                    shopId, conversationId, turnId, kind: proposalKind, site: 'of_meta',
                });
                console.error(`[worker] interaction proposal failed (non-fatal) conv ${conversationId}:`, proposalErr.message);
            }
        }
    }

    // AIChatbotController is loaded lazily to avoid circular requires
    const AIChatbotController = require('../modules/conversation/ai-chatbot.controller');
    if (orderFlow.handled) {
        rawResponse = orderFlow.response;
        confidence = orderFlow.confidence ?? 1.0;
        sourceReferences = orderFlow.sourceReferences || null;
    } else {
        try {
            const intentResult = await AIChatbotController.processNewIntent(
                effMessage,
                history,
                entities,
                detectedLanguage,
                aiSettings,
                ingestionResult,
                effImageUrls,
                replyContext,
            );
            ({ response: rawResponse, responseCondensed: proposedResponseCondensed = null, confidence, sourceReferences, humanRequired = false, productPresentation = null } = intentResult);
            groundingEvidence = intentResult.grounding || groundingEvidence;
            replySource = intentResult.source || null;
            replyProvider = intentResult.provider || null;
            knowledgeObservation = intentResult.knowledgeObservation;
            fallbackUsed = intentResult.fallbackUsed;
            proposedAttachments = intentResult.attachments || [];
            proposedProductCard = intentResult.productCard || null;
            if (humanRequired) {
                await requireHumanRecovery({
                    turnId,
                    traceId: stableTraceId,
                    turnStartedAt,
                    recoveryAvailable: recoveryStarted,
                    conversation, shopId, conversationId,
                    platform, recipientId, channel: jobChannel,
                    reason: 'order_status_customer_context_missing',
                });
                return {
                    success: true,
                    conversationId,
                    confidence,
                    sent: false,
                    reason: 'human_required',
                    handoff: true,
                };
            }
        } catch (aiErr) {
            if (aiErr?.retryable) throw aiErr;
            console.error(`[worker] processNewIntent failed for conv ${conversationId}:`, aiErr.message);
            // Stage alert (warning): the customer still gets a reply, but it's the
            // generic fallback — the AI pipeline (LLM/RAG/Gemini) is degraded. Throttled.
            opsAlert('AI reply degraded — LLM pipeline failed, sent fallback message', {
                detail: `shop=${shopId} conv=${conversationId}\nerror: ${aiErr.message}`,
                level: 'warning',
                context: { shopId, conversationId, error: aiErr.message },
            }).catch(() => {});
            rawResponse = detectedLanguage === 'bn'
                ? 'আপনার বার্তার জন্য ধন্যবাদ! আমরা শীঘ্রই সাড়া দেব।'
                : 'Thank you for your message! We will respond shortly.';
            confidence = 0;
            sourceReferences = null;
            knowledgeObservation = { knowledgeFailed: false, knowledgeOutcome: 'UNKNOWN' };
            fallbackKnowledgeGapSource = 'ai_pipeline_error';
        }
    }

    // M-B fix v2 (UAT re-run proof): reference supplementation for the
    // deterministic grounding replies is computed AT THE SINGLE STORE SITE
    // (below) from the very evidence object the row records — the earlier
    // mid-function attempt demonstrably did not survive to persistence on the
    // live turn. Nothing else changes.
    const committedOrder = orderFlow.meta?.completed && orderFlow.meta?.order
        ? orderFlow.meta.order
        : null;
    // B1/OT-14: the receipt composed from the created row. Cached so the
    // send-failure HELD path stores the SAME invoice-grade text (it must not
    // re-derive a thinner line, and it must never re-create the order).
    let committedReceiptText = null;
    if (committedOrder) {
        // meta.order is trimmed by the service to {id, order_number, order_status};
        // load the authoritative row so the receipt shows real items/total/charge/
        // payment method — every field from the row, never the model (§17).
        const committedOrderRow = await loadCommittedOrderRow(orderFlow, shopId);
        committedReceiptText = buildPostMutationResponse(orderFlow, detectedLanguage, committedOrderRow);
        rawResponse = committedReceiptText;
        confidence = 1.0;
        // Receipt-delivery is text-only here by design: a committed order must not
        // re-attach a raw product image (it would duplicate the receipt, and the
        // grounding of a just-placed order is the ROW, not a browse card). No
        // reusable product-card context survives post-create — the order already
        // exists, so nulling the card discards nothing the customer could act on.
        // The created-order truth is carried entirely by the receipt TEXT above.
        proposedAttachments = [];
        proposedProductCard = null;
        // Card-UX §1: the condensed echo belongs to the pre-receipt reply; a
        // committed-order receipt must never be re-condensed to a card pointer.
        proposedResponseCondensed = null;
        groundingEvidence = grounding.withSourceText(grounding.emptyEvidence(shopId), rawResponse);
    }

    // ── Batch 1b SELECTION GLUE (PE-06/07/10, 03 §2) ────────────────────────
    // A deterministic MULTIPLE-discovery reply renders a bounded productCard
    // carousel (≤3, card lane) — with the shop's interaction_choices flag ON,
    // offer a PRODUCT_SELECTION proposal over exactly those cards so the reply
    // goes out with quick replies (p1:<row-uuid>:select:N, titles = card
    // titles, card order). Same proposal-site conventions as the ofMeta block:
    // flag-gated, non-fatal, kill-switch/handoff/mode respected (an earlier
    // handoff returned before this line; the send stays gated downstream and
    // the resolver re-reads the flag at the dispatch boundary). Flag OFF,
    // createProposal failure/null, or zero eligible cards ⇒ proposedProductCard
    // and turnInteractionId are untouched — output byte-identical to Batch 1a.
    // The options are passed through the B seam renderMessengerProductPresentation
    // and then the GATE re-authorizes every element (options ride along the
    // spread and never reach the wire: the provider rebuilds elements from
    // title/subtitle/image_url only, the inbox projection strips them). NO
    // order/session writer is called here — selection authority begins and
    // ends at the interaction row + dispatch-time revalidation.
    if (!turnInteractionId && !orderFlow.handled
        && Array.isArray(proposedProductCard) && proposedProductCard.length
        && productPresentation?.selection === 'MULTIPLE') {
        try {
            const pilotFeatures = require('../modules/pilot-features/pilot-features.service');
            if (await pilotFeatures.isInteractionChoicesEnabled(shopId)) {
                const selectionRows = proposedProductCard
                    .filter((c) => c && c.product_id && typeof c.title === 'string' && c.title.trim())
                    .map((c) => ({ product_id: c.product_id, title: String(c.title).trim().slice(0, 20) }));
                const interactions = require('../modules/interactions/interactions.service');
                const proposal = selectionRows.length ? await interactions.createProposal({
                    shopId,
                    customerId: conversation.customer_id || null,
                    customerChannelId: recipientId,
                    metaChannelId,
                    conversationId,
                    kind: 'PRODUCT_SELECTION',
                    language: detectedLanguage === 'en' ? 'en' : 'bn',
                    options: selectionRows, // catalog ids are DATA — service re-validates against the shop
                }) : null;
                if (proposal?.interactionId) {
                    turnInteractionId = proposal.interactionId;
                    const byProduct = new Map();
                    for (const opt of proposal.options || []) {
                        if (!opt?.product_id || !opt.payload) continue;
                        const key = String(opt.product_id);
                        if (!byProduct.has(key)) byProduct.set(key, []);
                        byProduct.get(key).push({
                            option_id: opt.option_id, title: opt.title, payload: opt.payload,
                        });
                    }
                    if (byProduct.size) {
                        const { renderMessengerProductPresentation } = require('../modules/ai/product-experience/product-presentation');
                        const reRendered = renderMessengerProductPresentation(
                            productPresentation,
                            detectedLanguage,
                            { interactionOptions: [...byProduct.entries()]
                                .map(([product_id, options]) => ({ product_id, options })) },
                        );
                        // Adopt the seam output ONLY when it reproduces the exact
                        // approved card set (ids, order): the gate below stays the
                        // authority on every element; a drifted re-render is
                        // discarded and the plain Batch 1a cards ride on.
                        const drift = !Array.isArray(reRendered?.productCard)
                            || reRendered.productCard.length !== proposedProductCard.length
                            || reRendered.productCard.some((c, i) => String(c?.product_id) !== String(proposedProductCard[i]?.product_id));
                        if (!drift) proposedProductCard = reRendered.productCard;
                    }
                }
            }
        } catch (selectionErr) {
            const uniqueCollision = selectionErr?.name === 'SequelizeUniqueConstraintError'
                || /idx_customer_interactions_live|duplicate key value/i.test(String(selectionErr?.message || ''));
            lifecycleLogger.error(uniqueCollision ? 'INTERACTION_PROPOSAL_UNIQUE_COLLISION' : 'INTERACTION_PROPOSAL_FAILED', selectionErr, {
                shopId, conversationId, turnId, kind: 'PRODUCT_SELECTION', site: 'selection_glue',
            });
            turnInteractionId = null; // Batch 1a behavior: no proposal, no quick replies
        }
    }

    // ── Batch 3 (Lane B3) VARIANT GLUE (amendment §6C, founder §6/§9) ────────
    // The MULTIPLE glue above is product-level discovery ("which product?"). When
    // a turn focuses on EXACTLY ONE verified product that carries live in-stock
    // variants and the customer has not already chosen one, this authors a
    // PRODUCT_SELECTION proposal whose slots are the VARIANTS ("which size/colour?")
    // so the configure step is a tap, not typing. It reuses the SEAM EXACTLY as the
    // product glue does: the concrete catalog ids are passed as DATA and
    // interactions.createProposal re-validates every variant_id against the live,
    // active, shop-owned catalog and stamps the cat:v1 offer digest
    // (interactions.service.js buildCatalogSelectionOptions) — a foreign / inactive
    // / re-parented variant rejects the WHOLE proposal, so the LLM/card layer can
    // never author an operation id or smuggle a cross-tenant row. This is a
    // presentation-only seam: it calls NO order/session writer and creates NO order.
    // A variant tap is resolved by the existing kernel — handleSelectionTap
    // re-validates the variant live and collects it into the preorder cart ONLY
    // through the gated EDIT_PREORDER_CART path (OrderSessionService.bindVariant
    // with the caller's mutationsAllowed), so under the mutation kill-switch OFF the
    // tap records intent and answers with live facts (never a half-bind); a bare
    // variant slot with no live in-stock variant, or a product that already has a
    // selectedVariant carried in context, offers nothing. interaction_choices OFF,
    // an orderFlow turn (a checkout step owns the proposal), a proposal already made
    // this turn, createProposal failure/null, or zero eligible variants ⇒ output is
    // byte-identical to Batch 1a/1b (no turnInteractionId, no quick replies). The
    // quick replies ride the SAME existing send site (metadata.interaction_id →
    // renderQuickReplies); the single product card is not re-rendered (options never
    // reach the wire — the provider rebuilds the element from title/subtitle/image).
    if (!turnInteractionId && !orderFlow.handled
        && productPresentation?.selection === 'SINGLE') {
        try {
            const pilotFeatures = require('../modules/pilot-features/pilot-features.service');
            if (await pilotFeatures.isInteractionChoicesEnabled(shopId)) {
                const focus = (productPresentation.products || [])[0] || null;
                const alreadyChosen = Boolean(focus?.selectedVariant?.id);
                // Mirror the reply text's own bar (renderMessengerProductPresentation
                // lists only KNOWN IN_STOCK variants) so a tap can never bind an
                // offer the customer never saw as available.
                const variantSlots = (!focus || alreadyChosen) ? [] : (focus.variants || [])
                    .filter((v) => v && v.id
                        && v.availability?.state === 'KNOWN' && v.availability?.value === 'IN_STOCK'
                        && typeof v.value === 'string' && v.value.trim())
                    .slice(0, 13)
                    .map((v) => {
                        const valueLabel = String(v.value).trim();
                        const optionLabel = typeof v.option === 'string' ? v.option.trim() : '';
                        return {
                            product_id: String(focus.id),
                            variant_id: String(v.id),
                            title: (optionLabel ? `${optionLabel} ${valueLabel}` : valueLabel).trim(),
                        };
                    });
                const interactions = require('../modules/interactions/interactions.service');
                const proposal = variantSlots.length ? await interactions.createProposal({
                    shopId,
                    customerId: conversation.customer_id || null,
                    customerChannelId: recipientId,
                    metaChannelId,
                    conversationId,
                    kind: 'PRODUCT_SELECTION',
                    language: detectedLanguage === 'en' ? 'en' : 'bn',
                    options: variantSlots, // catalog ids are DATA — service re-validates against the shop
                }) : null;
                if (proposal?.interactionId) turnInteractionId = proposal.interactionId;
            }
        } catch (variantErr) {
            const uniqueCollision = variantErr?.name === 'SequelizeUniqueConstraintError'
                || /idx_customer_interactions_live|duplicate key value/i.test(String(variantErr?.message || ''));
            lifecycleLogger.error(uniqueCollision ? 'INTERACTION_PROPOSAL_UNIQUE_COLLISION' : 'INTERACTION_PROPOSAL_FAILED', variantErr, {
                shopId, conversationId, turnId, kind: 'PRODUCT_SELECTION', site: 'variant_glue',
            });
            turnInteractionId = turnInteractionId || null; // non-fatal: Batch 1a/1b behavior
        }
    }

    // ── Catalog-first §3E (founder mission 2026-12-03): the order machine's
    // SELECTING_PRODUCT picker is a verified-product presentation point.
    // Cards are built deterministically from LIVE catalog rows scoped to this
    // shop, through the shared productCardEntry bar — never LLM-authored, and
    // NEVER attached to address/zone/payment/notes/summary/receipt turns.
    if (orderFlow.handled && !proposedProductCard
        && ['started', 'continue'].includes(orderFlow.meta?.order_session)
        && orderFlow.meta?.step === 'SELECTING_PRODUCT' && orderFlow.meta?.session_id) {
        try {
            const OrderSessionService = require('../modules/order/order-session-standalone.service');
            const pickerSession = await OrderSessionService
                .getSessionForInteraction(orderFlow.meta.session_id, shopId).catch(() => null);
            const candidateIds = ((pickerSession && pickerSession.step_data && pickerSession.step_data.product_candidates) || [])
                .map((c) => c && c.id).filter(Boolean).slice(0, 3);
            if (candidateIds.length) {
                const Product = require('../modules/product/product.entity');
                const pickerRows = await Product.findAll({
                    where: { id: candidateIds, shop_id: shopId, is_active: true },
                });
                const byId = new Map((pickerRows || []).map((row) => [String(row.id), row]));
                const ordered = candidateIds.map((id) => byId.get(String(id))).filter(Boolean);
                if (ordered.length) {
                    const { buildCatalogCardsFromRows } = require('../modules/ai/product-experience/product-presentation');
                    // Card-UX §6 consistency: the picker cards get View details
                    // under the EXACT same storefront authorities (published +
                    // entitled + per-product inclusion) as the discovery lane.
                    const { buildStorefrontDetailUrlMap } = require('../modules/ai/product-experience/product-detail-links');
                    const detailUrlById = await buildStorefrontDetailUrlMap(shopId, ordered.map((row) => row.id));
                    const built = buildCatalogCardsFromRows(
                        ordered, shopId, detectedLanguage === 'en' ? 'en' : 'bn', detailUrlById,
                    );
                    if (built.cards.length) {
                        proposedProductCard = built.cards.length === 1 ? built.cards[0] : built.cards;
                        groundingEvidence = {
                            ...grounding.emptyEvidence(shopId),
                            productStatus: grounding.ProductEvidenceStatus
                                ? grounding.ProductEvidenceStatus.VERIFIED : 'VERIFIED',
                            verifiedProducts: built.verified,
                            allowedUrls: built.allowedUrls,
                        };
                    }
                }
            }
        } catch (pickerCardErr) {
            // Presentation is best-effort: a failure degrades to today's text.
            console.error(`[worker] picker catalog card skipped conv ${conversationId}: ${pickerCardErr.message}`);
        }
    }

    // ── Grounding gate: EasyModerator owns the SEND decision ────────────────
    // The last point at which merchant facts can still be withdrawn. Runs on
    // every reply regardless of which provider (or cache tier) produced it, so
    // a provider swap or a fallback cannot route around it.
    let groundingVerdict;
    try {
        groundingVerdict = grounding.evaluateCandidate({
            candidate: rawResponse,
            evidence: groundingEvidence,
            language: detectedLanguage,
            attachments: proposedAttachments,
            productCard: proposedProductCard,
            modelGenerated: !orderFlow.handled && grounding.isModelGenerated(replySource),
        });
    } catch (groundingErr) {
        if (!committedOrder) throw groundingErr;
        groundingVerdict = {
            decision: grounding.GroundingDecision.SUPPRESS,
            reasonCode: grounding.ReasonCode.RETRIEVAL_FAILED,
            text: null,
            attachments: [],
            productCard: null,
            violations: ['grounding_dependency_error'],
        };
    }
    grounding.logGroundingDecision({
        shopId,
        conversationId,
        messageId: effExternalId,
        provider: replyProvider,
        decision: groundingVerdict.decision,
        reasonCode: groundingVerdict.reasonCode,
        evidence: groundingEvidence,
        violations: groundingVerdict.violations,
    });

    let outboundAttachments = groundingVerdict.attachments || [];
    // Catalog-first §7 observability: one structured event per product-intent
    // turn making each stage's count distinguishable. A text-only fallback
    // caused by a technical failure reports its reason and NEVER counts as
    // catalog delivery. providerAccepted is finalized post-send via
    // ai_provider_send_success; here: proposed vs authorized.
    {
        const proposedCount = !proposedProductCard ? 0
            : Array.isArray(proposedProductCard) ? proposedProductCard.length : 1;
        const authorizedCount = !groundingVerdict.productCard ? 0
            : Array.isArray(groundingVerdict.productCard) ? groundingVerdict.productCard.length : 1;
        const isProductIntent = Boolean(proposedProductCard) || (groundingEvidence
            && groundingEvidence.productStatus && groundingEvidence.productStatus !== 'NONE')
            || (productPresentation && (productPresentation.products || []).length);
        if (isProductIntent) {
            lifecycleLogger.info('CATALOG_PRESENTATION', {
                shopId, conversationId, turnId,
                retrievalAttempted: !orderFlow.handled,
                candidateCount: (groundingEvidence?.verifiedProducts || []).length
                    + (groundingEvidence?.relatedProducts || []).length,
                verifiedCount: (groundingEvidence?.verifiedProducts || []).length,
                eligibleCards: proposedCount,
                proposedCards: proposedCount,
                authorizedCards: authorizedCount,
                fallbackReason: proposedCount && !authorizedCount
                    ? (groundingVerdict.violations || []).join('|') || groundingVerdict.reasonCode || 'card_unauthorized'
                    : (!proposedCount && groundingEvidence?.productStatus === 'NOT_FOUND' ? 'no_verified_product'
                        : (!proposedCount ? 'presentation_ineligible' : null)),
            });
        }
    }
    // PE-06: only a card the gate re-authorized survives; a rejected card
    // forfeits silently and the turn degrades to today's text (+/- the raw
    // image the attachment rule already governed).
    let outboundProductCard = groundingVerdict.productCard || null;
    // Card UX §1 (founder 2026-12-09): apply the condensed echo ONLY now that
    // the gate has DECIDED which cards ship. The router's short form is used
    // only if (a) it offered one, AND (b) re-checking against the AUTHORIZED
    // card still condenses (a partial forfeit → authorizedCore null → keep the
    // full echo). The full echo is remembered so the draft-approve rehydration
    // can restore it if the stored card later fails to revalidate — suppression
    // is keyed on delivery, never on proposal.
    let deliveredCardFullEcho = null;
    if (outboundProductCard && typeof proposedResponseCondensed === 'string'
        && proposedResponseCondensed && proposedResponseCondensed !== rawResponse) {
        const { condenseMessengerProductReply } = require('../modules/ai/product-experience/product-presentation');
        const authorizedCore = condenseMessengerProductReply(
            productPresentation, detectedLanguage, outboundProductCard,
        );
        if (authorizedCore) {
            deliveredCardFullEcho = rawResponse;
            rawResponse = proposedResponseCondensed;
        }
    }

    const observeConfidence = (text, scope) => {
        const start = process.hrtime.bigint();
        let observation;
        let wouldHold = null;
        let wouldHoldPolicyVersion = null;
        let wouldHoldSettingsScope = null;
        try {
            const { deriveReplyConfidence } = require('../modules/ai/reply-confidence.service');
            const {
                shouldHoldForLowConfidence,
                WOULD_HOLD_POLICY_VERSION,
                WOULD_HOLD_SETTINGS_SCOPE,
            } = require('../modules/ai/confidence-gate.service');
            wouldHoldPolicyVersion = WOULD_HOLD_POLICY_VERSION;
            wouldHoldSettingsScope = WOULD_HOLD_SETTINGS_SCOPE;
            observation = deriveReplyConfidence({
                groundingDecision: groundingVerdict.decision,
                groundingReason: groundingVerdict.reasonCode,
                violations: groundingVerdict.violations,
                evidence: { ...groundingEvidence, ...knowledgeObservation },
                replySource,
                provider: replyProvider,
                fallbackUsed,
                orderFlowHandled: orderFlow.handled,
                faqScore: replySource === 'faq' ? confidence : null,
                deliveredText: text,
                replyMode: aiSettings.automation_mode,
            });
            if (observation.score !== null) {
                if (!Number.isFinite(observation.score) || observation.score < 0 || observation.score > 1) {
                    throw new Error('Invalid shadow score');
                }
                // This is deliberately the generation-time prediction. The live
                // send gate re-resolves settings later and remains authoritative.
                wouldHold = !committedOrder && shouldHoldForLowConfidence({
                    confidence: observation.score,
                    automationMode: aiSettings.automation_mode,
                    confidenceThreshold: aiSettings.confidence_threshold,
                    orderFlowHandled: orderFlow.handled,
                });
            }
            // Force JSON validation at the observer boundary, not at the lifecycle write.
            observation = JSON.parse(JSON.stringify(observation));
        } catch {
            observation = { score: null, components: {}, reasonCodes: ['COMPUTATION_FAILED'], provenance: 'fallback' };
            wouldHold = null;
        }
        return {
            confidence_score: observation.score,
            confidence_components: observation.components,
            confidence_reason_codes: observation.reasonCodes,
            confidence_provenance: observation.provenance,
            confidence_would_hold: wouldHold,
            confidence_would_hold_policy_version: wouldHoldPolicyVersion,
            confidence_would_hold_settings_scope: wouldHoldSettingsScope,
            confidence_mode: 'shadow',
            confidence_scope: scope,
            confidence_turn_id: turnId,
            confidence_compute_ms: Number((process.hrtime.bigint() - start) / 1_000_000n),
        };
    };

    // Store the candidate before any branch that may need the deterministic
    // post-mutation response. The closure reads the final grounding verdict.
    const storeAiResponse = (content, aiDisclosureApplied, lifecycle = {}) => {
        const autoMode = isAutoSendMode(aiSettings.automation_mode);
        const suggestionVisibility = lifecycle.suggestionVisibility
            || (autoMode
                ? SUGGESTION_VISIBILITY.HIDDEN_AUTO_PROCESSING
                : SUGGESTION_VISIBILITY.VISIBLE_DRAFT_REVIEW);
        lifecycleLogger.info('ai_candidate_generated', {
            shopId,
            conversationId,
            turnId,
            deliveryState: lifecycle.deliveryState
                || (autoMode ? MESSAGE_DELIVERY_STATES.SEND_PENDING : MESSAGE_DELIVERY_STATES.DRAFT_READY),
            suggestionVisibility,
        });
        if (suggestionVisibility === SUGGESTION_VISIBILITY.HIDDEN_AUTO_PROCESSING) {
            lifecycleLogger.info('ai_suggestion_hidden_auto_processing', { shopId, conversationId, turnId });
        }
        // P+04: when an informational question interrupted a checkout step, the
        // grounded answer is followed by the DETERMINISTIC resume re-ask (fixed
        // service text, no model content) so the customer's cart visibly
        // continues right where it paused.
        const resumeHint = orderFlow.meta?.order_session === 'question_deferred'
            && typeof orderFlow.meta.resume_hint === 'string'
            ? orderFlow.meta.resume_hint
            : null;
        // `content` is the final delivered text: the condensed echo when a card
        // ships (rawResponse was set above only after the gate confirmed it), or
        // the full authoritative echo otherwise. The full echo is preserved
        // separately in presentation_text_fallback for the approve rehydration.
        const contentWithResume = resumeHint && String(content || '').trim()
            ? `${content}${resumeHint}`
            : content;
        // M-B fix v2: derive persisted context references HERE, from the same
        // evidence object grounding_verified_product_ids records — computed at
        // the single store site so it necessarily reflects the FINAL
        // post-gate evidence (the earlier mid-function supplement was proven
        // live-ineffective by the UAT re-run: price turn stored VERIFIED ids
        // but no source_references). Handled (bridge-owned) turns keep their
        // explicit refs (F1 tap grounding; committed turns null above).
        // Nothing verified → null → intentional-clear semantics unchanged.
        let storeSourceReferences = sourceReferences || null;
        if (!storeSourceReferences && !orderFlow.handled
            && Array.isArray(groundingEvidence?.verifiedProducts)) {
            const refs = groundingEvidence.verifiedProducts
                .filter((p) => p && p.id)
                .slice(0, 5)
                .map((p) => ({ kind: 'product', id: String(p.id), contextEligible: true }));
            if (refs.length) storeSourceReferences = refs;
        }
        return ConversationStateService.storeAIResponse(conversationId, contentWithResume, {
            platform,
            confidence,
            automation_mode: aiSettings.automation_mode,
            ai_disclosure_applied: aiDisclosureApplied,
            order_flow: orderFlow.meta || null,
            interaction_id: turnInteractionId || null,
            // M-B fix v2: when the reply carried no references, persist the
            // turn's VERIFIED product ids as context pointers from the same
            // evidence object grounding_verified_product_ids records below —
            // consistency guaranteed by construction, and the store site runs
            // after every evidence revalidation the gate performs.
            // Handled (bridge-owned) turns keep their explicit refs (F1 tap
            // grounding; receipt turns null out above). Nothing verified →
            // null → today's intentional-clear semantics byte-identical.
            sourceReferences: storeSourceReferences,
            product_presentation: productPresentation || null,
            grounding_decision: groundingVerdict?.decision || null,
            grounding_reason: groundingVerdict?.reasonCode || null,
            grounding_product_status: groundingEvidence.productStatus,
            grounding_media_status: groundingEvidence.mediaStatus,
            grounding_media_product_id: groundingEvidence.mediaProductId,
            grounding_verified_product_ids: groundingEvidence.verifiedProducts.map(p => p.id),
            grounding_knowledge_ids: groundingEvidence.knowledgeIds,
            grounding_violations: groundingVerdict?.violations || [],
            grounding_provider: replyProvider,
            grounding_attachment_urls: outboundAttachments.map(a => a.url),
            // PE-06: store the authorized card in the SAME metadata.product_card
            // shape the merchant sendProductCard path writes (product_id/title/
            // subtitle/image_url — already the allowlisted projectProductCard
            // contract), so the merchant inbox renders the AI-sent card with the
            // same sensible representation instead of corrupting the row; the
            // text line stays the grounded reply content. Batch 1b: a carousel
            // stores under this SAME key as an ordered array of the same
            // allowlisted card shape — no new metadata keys.
            ...(outboundProductCard ? { product_card: outboundProductCard } : {}),
            // §1: the FULL echo, remembered ONLY because the delivered text was
            // condensed, so the merchant-approved draft leg can restore it if
            // the stored card later fails rehydration (image dropped, etc.).
            ...(deliveredCardFullEcho ? { presentation_text_fallback: deliveredCardFullEcho } : {}),
            ...observeConfidence(contentWithResume, 'suggestion'),
            human_required: humanRequired,
            logical_turn_id: logicalTurnId,
            turn_started_at: turnStartedAt,
            delivery_state: lifecycle.deliveryState
                || (autoMode ? MESSAGE_DELIVERY_STATES.SEND_PENDING : MESSAGE_DELIVERY_STATES.DRAFT_READY),
            delivery_source: lifecycle.deliverySource || (autoMode ? 'AUTO' : 'AI_DRAFT'),
            suggestion_visibility: suggestionVisibility,
            send_idempotency_key: lifecycle.sendIdempotencyKey || deriveAutomaticSendIdempotencyKey({
                shopId,
                conversationId,
                turnId: logicalTurnId,
            }),
        });
    };

    const sendPostMutationTemplate = async (reason) => {
        // Reuse the row-composed receipt so a HELD post-mutation copy carries the
        // SAME invoice-grade truth as a delivered one (B1/OT-14); never re-derive
        // a thinner line, never re-run creation (§17 receipt-delivery independence).
        rawResponse = committedReceiptText
            ?? buildPostMutationResponse(orderFlow, detectedLanguage, await loadCommittedOrderRow(orderFlow, shopId));
        confidence = 1.0;
        proposedAttachments = [];
        proposedProductCard = null;
        groundingEvidence = grounding.withSourceText(grounding.emptyEvidence(shopId), rawResponse);
        groundingVerdict = {
            decision: grounding.GroundingDecision.SEND,
            reasonCode: grounding.ReasonCode.GROUNDED,
            text: rawResponse,
            attachments: [],
            productCard: null,
            violations: [],
        };
        outboundAttachments = [];
        outboundProductCard = null;

        let persistenceError = null;
        try {
            const aiMessage = (await storeAiResponse(rawResponse, false, {
                deliveryState: MESSAGE_DELIVERY_STATES.HELD,
                deliverySource: 'AUTO',
                suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
            })).message;
            await finalizeAiMessage(aiMessage, shopId, conversationId, {
                delivered: false,
                heldReason: 'executed_mutation_without_outbound_send',
                deliveryState: MESSAGE_DELIVERY_STATES.HELD,
                suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
            });
        } catch (error) {
            persistenceError = error;
        }
        await opsAlert('executed_mutation_without_outbound_send', {
            detail: `shop=${shopId} conv=${conversationId} order=${orderFlow.meta.order.order_number || 'unknown'}\nreason: ${reason}`
                + (persistenceError ? `\nerror: ${persistenceError.message}` : ''),
            level: 'error',
            context: {
                shopId,
                conversationId,
                orderId: orderFlow.meta.order.id || null,
                reason,
                error: persistenceError?.message || null,
            },
        }).catch(() => {});
        await notifyExecutedMutationWithoutOutbound({ shopId, conversationId, orderFlow, reason });
        if (persistenceError) throw persistenceError;
        return { sent: false, reason, held: true };
    };

    if (groundingVerdict.decision === grounding.GroundingDecision.SUPPRESS) {
        if (committedOrder) {
            await recoveryControl?.close();
            const templateResult = await sendPostMutationTemplate('grounding_suppressed');
            if (templateResult.sent) await recoveryControl?.transitionTo('SENT', { outboundStatus: 'SENT' });
            return {
                success: true,
                conversationId,
                sent: templateResult.sent,
                reason: 'post_mutation_template',
            };
        }
        // Nothing truthful can be said. Silence plus a human beats a guess.
        await requireHumanRecovery({
            turnId,
            traceId: stableTraceId,
            turnStartedAt,
            recoveryAvailable: recoveryStarted,
            conversation, shopId, conversationId,
            platform, recipientId, channel: jobChannel, reason: 'grounding_suppressed',
        });
        return {
            success: true, conversationId, sent: false,
            reason: 'grounding_suppressed', reasonCode: groundingVerdict.reasonCode, handoff: true,
        };
    }

    if (groundingVerdict.decision === grounding.GroundingDecision.SAFE_FALLBACK) {
        rawResponse = groundingVerdict.text;
        // A retrieval outage is not an answer: drop confidence so the existing
        // low-confidence gate below holds the turn and pulls in a human.
        if (groundingVerdict.reasonCode === grounding.ReasonCode.RETRIEVAL_FAILED) confidence = 0;
        // P+02 (safe clarification): when the grounded answer offers no path
        // forward, let the customer pick delivery info / a human instead of
        // typing. Non-session turns only; flag-gated; non-fatal.
        if (!orderFlow.handled && !turnInteractionId) {
            try {
                const pilotFeatures = require('../modules/pilot-features/pilot-features.service');
                if (await pilotFeatures.isInteractionChoicesEnabled(shopId)) {
                    const interactions = require('../modules/interactions/interactions.service');
                    const proposal = await interactions.createProposal({
                        shopId,
                        customerId: conversation.customer_id || null,
                        customerChannelId: recipientId,
                        metaChannelId,
                        conversationId,
                        kind: 'CLARIFY_NEEDS',
                        language: detectedLanguage === 'en' ? 'en' : 'bn',
                    });
                    turnInteractionId = proposal?.interactionId || null;
                }
            } catch (_) { turnInteractionId = turnInteractionId || null; }
        }
    }
    let repliedText = rawResponse;
    let disclosureApplied = false;

    // ── Confidence gate: hold + hand off when the AI is unsure ──────────────
    // In auto-send mode, an answer below the shop's confidence_threshold is NOT
    // delivered. We mark it as a held suggestion, pause AI, pull in a human (who
    // sees the held draft in the inbox), and send the customer one reassurance
    // message so they are not left in silence. Order-flow turns are deterministic
    // (confidence 1.0) and never held.
    const { shouldHoldForLowConfidence } = require('../modules/ai/confidence-gate.service');
    const holdForLowConfidence = !committedOrder && shouldHoldForLowConfidence({
        confidence,
        automationMode: aiSettings.automation_mode,
        confidenceThreshold: aiSettings.confidence_threshold,
        orderFlowHandled: orderFlow.handled,
    });
    {
        if (holdForLowConfidence) {
            if (!knowledgeGapCaptured) {
                knowledgeGapCaptured = true;
                void captureKnowledgeGap({
                    shopId,
                    question: gapUtterance,
                    platform,
                    language: detectedLanguage,
                    source: fallbackKnowledgeGapSource || 'low_confidence_handoff',
                });
            }
            const aiMessage = (await storeAiResponse(rawResponse, false, {
                deliveryState: MESSAGE_DELIVERY_STATES.HELD,
                deliverySource: 'AUTO',
                suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
            })).message;
            await finalizeAiMessage(aiMessage, shopId, conversationId, {
                delivered: false,
                heldReason: 'low_confidence',
                deliveryState: MESSAGE_DELIVERY_STATES.HELD,
                suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
            });
            await requireHumanRecovery({
                turnId,
                traceId: stableTraceId,
                turnStartedAt,
                recoveryAvailable: recoveryStarted,
                conversation, shopId, conversationId,
                platform, recipientId, channel: jobChannel, reason: 'low_confidence',
            });
            console.log(`[worker] Low-confidence handoff conv ${conversationId} (confidence=${confidence})`);
            return { success: true, conversationId, confidence, sent: false, reason: 'low_confidence_handoff', handoff: true };
        }
    }

    if (
        !knowledgeGapCaptured
        && !orderFlow.handled
        && (fallbackKnowledgeGapSource || Number(confidence) <= 0.3)
    ) {
        knowledgeGapCaptured = true;
        void captureKnowledgeGap({
            shopId,
            question: effMessage,
            platform,
            language: detectedLanguage,
            source: fallbackKnowledgeGapSource || 'ai_unknown_response',
        });
    }

    // ── First-turn AI-disclosure greeting ───────────────────────────────────
    // Apply only when this reply will be attempted as an auto-send on the
    // customer's first turn. Held draft/manual suggestions must stay as plain
    // suggested copy for the shop owner to review.
    try {
        if (rawResponse && await shouldApplyAiDisclosureGreeting({
            conversationId,
            currentTurnMessageIds: historyExcludeIds,
            aiSettings,
            channel: jobChannel,
        })) {
            const { buildGreeting } = require('../modules/shop/ai-messaging');
            const Shop = require('../modules/shop/shop.entity');
            const shopRow = await Shop.findByPk(shopId, { attributes: ['name', 'settings'] });
            const shopName = shopRow?.settings?.businessInfo?.shopName || shopRow?.name || '';
            const greetingText = buildGreeting({ shopName, language: detectedLanguage, greeting: aiSettings.greeting });
            if (greetingText) {
                repliedText = `${greetingText}\n\n${rawResponse}`;
                disclosureApplied = true;
            }
        }
    } catch (greetErr) {
        console.error(`[worker] AI-disclosure greeting failed for conv ${conversationId}:`, greetErr.message);
    }

    // ── AI disclosure ───────────────────────────────────────────────────────
    // Disclosure happens through a clear-text first-turn disclaimer only when
    // the automated reply is actually allowed to go out. No per-message icon.
    const response = repliedText;

    // ── Policy Engine: mandatory outbound gate ─────────────────────────────
    // Replaces the ad-hoc DRAFT/MANUAL/opt-out checks scattered through the
    // old guard list. Every send (including non-AI) flows through this gate.
    const policyChannelType = platform === 'messenger' ? 'facebook' : platform;
    // channel_type must be included because the same channel_user_id can exist
    // on legacy rows for different platforms. The tenant/platform predicate
    // keeps consent and window checks on the Messenger customer row.
    // Customers are stored with channel_type='messenger' for Facebook (mirrors
    // the webhook handler mapping: facebook→messenger). The job platform is
    // already normalised to 'facebook', so we reverse the mapping here.
    const customerChannelType = platform === 'facebook' ? 'messenger' : platform;
    let customer;
    try {
        const customerWhere = {
            shop_id: shopId,
            ...(conversation.customer_id
                ? { id: conversation.customer_id }
                : {
                    channel_type: customerChannelType,
                    channel_user_id: String(recipientId),
                }),
        };
        customer = await Customer.findOne({ where: customerWhere });
    } catch (customerErr) {
        if (committedOrder) {
            await recoveryControl?.close();
            await sendPostMutationTemplate('customer_context_error');
            return {
                success: true,
                conversationId,
                confidence,
                sent: false,
                reason: 'post_mutation_template',
            };
        }
        throw customerErr;
    }
    const customerContextAvailable = Boolean(customer)
        && String(customer.shop_id) === String(shopId)
        && customer.channel_type === customerChannelType
        && String(customer.channel_user_id) === String(recipientId)
        && (!metaChannelId || customer.meta_channel_id == null
            || String(customer.meta_channel_id) === String(metaChannelId));
    const channel = jobChannel;
    let channelSettings = aiSettings;
    let effectiveMode = guardEffectiveMode;
    let latestResolvedAutomation = resolvedAutomation;
    let latestEffectiveThreshold = aiSettings.confidence_threshold;
    if (channel) {
        let latestSettings;
        let latestShopSafety;
        let latestShopAISettings;
        try {
            [latestSettings, latestShopSafety, latestShopAISettings] = await Promise.all([
                getChannelAISettings(channel),
                loadShopSafetyState(shopId),
                getShopAISettings(shopId),
            ]);
        } catch (settingsErr) {
            if (committedOrder) {
                await recoveryControl?.close();
                await sendPostMutationTemplate('channel_settings_error');
                return {
                    success: true,
                    conversationId,
                    confidence,
                    sent: false,
                    reason: 'post_mutation_template',
                };
            }
            throw settingsErr;
        }
        latestResolvedAutomation = resolveWorkerAutomation({
            shopAiSettings: latestShopAISettings,
            channelSettings: latestSettings,
            emergencyStop: latestShopSafety.emergencyStop,
            shopIsActive: latestShopSafety.shopIsActive,
        });
        effectiveMode = latestResolvedAutomation.mode;
        latestEffectiveThreshold = latestResolvedAutomation.effective.confidence_threshold;
        channelSettings = buildWorkerAiSettings(
            latestShopAISettings,
            latestSettings,
            effectiveMode,
            { shopTimezone: latestShopSafety.shopTimezone },
        );
    }

    // The channel can lose its token while the LLM is running. Keep the
    // candidate visible to the merchant instead of attempting a send.
    if (channel.status !== 'CONNECTED') {
        if (committedOrder) {
            await recoveryControl?.close();
            await sendPostMutationTemplate('channel_disconnected');
            return {
                success: true,
                conversationId,
                confidence,
                sent: false,
                reason: 'post_mutation_template',
            };
        }
        const heldMessage = (await storeAiResponse(rawResponse, false, {
            deliveryState: MESSAGE_DELIVERY_STATES.HELD,
            deliverySource: 'AUTO',
            suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
        })).message;
        await finalizeAiMessage(heldMessage, shopId, conversationId, {
            delivered: false,
            heldReason: 'channel_disconnected',
            deliveryState: MESSAGE_DELIVERY_STATES.HELD,
            suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
        });
        return {
            success: true,
            conversationId,
            confidence,
            sent: false,
            reason: 'channel_disconnected',
        };
    }

    const normalizedOutbound = {
        text: response,
        platform: policyChannelType,
        senderRole: 'ai',
        direction: 'outbound',
    };

    // Re-read the effective mode after generation (fresh resolver pass). An AUTO
    // job must not send after the merchant narrows the channel/business mode,
    // engages the emergency stop, or deactivates the shop.
    if (!isAutoSendMode(guardEffectiveMode) || !isAutoSendMode(effectiveMode)) {
        let heldReason;
        if (!isAutoSendMode(guardEffectiveMode)) {
            heldReason = 'draft_mode';
        } else if (latestResolvedAutomation.modeSource === 'emergency_stop') {
            heldReason = 'emergency_stop';
        } else if (latestResolvedAutomation.modeSource === 'shop_inactive') {
            heldReason = 'shop_inactive';
        } else {
            heldReason = 'mode_changed';
        }
        const deliveryState = heldReason === 'draft_mode'
            ? MESSAGE_DELIVERY_STATES.DRAFT_READY
            : MESSAGE_DELIVERY_STATES.HELD;
        const deliverySource = heldReason === 'draft_mode' ? 'AI_DRAFT' : 'AUTO';
        const suggestionVisibility = heldReason === 'draft_mode'
            ? SUGGESTION_VISIBILITY.VISIBLE_DRAFT_REVIEW
            : SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW;
        const heldMessage = (await storeAiResponse(rawResponse, false, {
            deliveryState,
            deliverySource,
            suggestionVisibility,
        })).message;
        await finalizeAiMessage(heldMessage, shopId, conversationId, {
            delivered: false,
            heldReason,
            deliveryState,
            deliverySource,
            suggestionVisibility,
        });
        return {
            success: true,
            conversationId,
            confidence,
            sent: false,
            reason: heldReason,
        };
    }
    channelSettings = {
        ...channelSettings,
        automation_mode: effectiveMode,
    };

    // Last reversible point: re-check the confidence gate against the freshly
    // resolved EFFECTIVE threshold. No second escalation/holding message — the
    // candidate is simply held for human review.
    if (!committedOrder && shouldHoldForLowConfidence({
        confidence,
        automationMode: effectiveMode,
        confidenceThreshold: latestEffectiveThreshold,
        orderFlowHandled: orderFlow.handled,
    })) {
        const heldMessage = (await storeAiResponse(rawResponse, false, {
            deliveryState: MESSAGE_DELIVERY_STATES.HELD,
            deliverySource: 'AUTO',
            suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
        })).message;
        await finalizeAiMessage(heldMessage, shopId, conversationId, {
            delivered: false,
            heldReason: 'low_confidence',
            deliveryState: MESSAGE_DELIVERY_STATES.HELD,
            deliverySource: 'AUTO',
            suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
        });
        return {
            success: true,
            conversationId,
            confidence,
            sent: false,
            reason: 'low_confidence',
        };
    }

    let decision;
    try {
        decision = await policyEngine.evaluateOutbound(normalizedOutbound, {
            shopId,
            platform: policyChannelType,
            customer,
            channel,
            settings: channelSettings,
            conversationId,
        });
    } catch (policyErr) {
        if (committedOrder) {
            await recoveryControl?.close();
            const templateResult = await sendPostMutationTemplate('policy_error');
            if (templateResult.sent) await recoveryControl?.transitionTo('SENT', { outboundStatus: 'SENT' });
            return {
                success: true,
                conversationId,
                confidence,
                sent: false,
                reason: 'post_mutation_template',
            };
        }
        throw policyErr;
    }

    const policyAllows = decision?.allow === true && customerContextAvailable;
    if (!policyAllows) {
        const denialReason = customerContextAvailable
            ? (decision?.reason || 'POLICY_DENIED')
            : 'CUSTOMER_CONTEXT_UNAVAILABLE';
        if (committedOrder) {
            await recoveryControl?.close();
            const templateResult = await sendPostMutationTemplate(`policy_${denialReason}`);
            if (templateResult.sent) await recoveryControl?.transitionTo('SENT', { outboundStatus: 'SENT' });
            return {
                success: true,
                conversationId,
                confidence,
                sent: templateResult.sent,
                reason: 'post_mutation_template',
                decisionId: decision?.decisionId,
            };
        }
        // RATE_LIMIT: defer the job until the bucket clears.
        if (decision?.reason === 'RATE_LIMIT' && decision.retryAfterMs) {
            await job.moveToDelayed(Date.now() + decision.retryAfterMs, job.token);
            // BullMQ must not emit `completed` after the job was moved back to
            // delayed. The completion listener settles durable webhook receipts;
            // DelayedError tells BullMQ this is a state transition, not success.
            throw new DelayedError();
        }
        // DRAFT / SUGGEST_ONLY / MANUAL / OPTED_OUT / NO_CONSENT / OUTSIDE_24H:
        // Store the raw AI response as a held suggestion. Do not include the
        // automated-assistant disclosure in draft/manual suggestions.
        const aiMessage = (await storeAiResponse(rawResponse, false, {
            deliveryState: effectiveMode === AI_REPLY_MODES.DRAFT
                ? MESSAGE_DELIVERY_STATES.DRAFT_READY
                : MESSAGE_DELIVERY_STATES.HELD,
            deliverySource: effectiveMode === AI_REPLY_MODES.DRAFT ? 'AI_DRAFT' : 'AUTO',
            suggestionVisibility: effectiveMode === AI_REPLY_MODES.DRAFT
                ? SUGGESTION_VISIBILITY.VISIBLE_DRAFT_REVIEW
                : SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
        })).message;
        await finalizeAiMessage(aiMessage, shopId, conversationId, {
            delivered: false,
            heldReason: effectiveMode === AI_REPLY_MODES.DRAFT ? 'draft_mode' : 'policy_blocked',
            deliveryState: effectiveMode === AI_REPLY_MODES.DRAFT
                ? MESSAGE_DELIVERY_STATES.DRAFT_READY
                : MESSAGE_DELIVERY_STATES.HELD,
            deliverySource: effectiveMode === AI_REPLY_MODES.DRAFT ? 'AI_DRAFT' : 'AUTO',
            suggestionVisibility: effectiveMode === AI_REPLY_MODES.DRAFT
                ? SUGGESTION_VISIBILITY.VISIBLE_DRAFT_REVIEW
                : SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
        });
        return {
            success: true, conversationId, confidence,
            sent: false, reason: denialReason, decisionId: decision?.decisionId,
        };
    }

    // Policy evaluation can take long enough for a merchant reply or HITL
    // takeover to arrive. Re-read the business and conversation state at the
    // last reversible point so an in-flight AUTO turn cannot send after a
    // manual action or mode change. Provider calls remain the irreversible
    // boundary and are protected by the provider idempotency contract.
    const sendGuard = await getAutomaticSendGuard(shopId, conversationId);
    if (!sendGuard.allowed) {
        const heldReason = sendGuard.reason;
        lifecycleLogger.info('ai_auto_send_blocked', {
            shopId,
            conversationId,
            turnId,
            heldReason,
        });
        const heldMessage = (await storeAiResponse(rawResponse, false)).message;
        await finalizeAiMessage(heldMessage, shopId, conversationId, {
            delivered: false,
            heldReason,
        });
        return {
            success: true,
            conversationId,
            confidence,
            sent: false,
            reason: heldReason,
        };
    }

    // ── Store AI response ───────────────────────────────────────────────────
    const aiStoreResult = existingAutomaticCandidate
        ? { message: existingAutomaticCandidate }
        : await storeAiResponse(response, disclosureApplied, {
            deliveryState: MESSAGE_DELIVERY_STATES.SEND_PENDING,
            deliverySource: 'AUTO',
            suggestionVisibility: SUGGESTION_VISIBILITY.HIDDEN_AUTO_PROCESSING,
            sendIdempotencyKey: automaticSendIdempotencyKey,
        });
    let aiMessage = aiStoreResult.message;
    // NOTE: the new_message SSE is emitted later (finalizeAiMessage) once the
    // delivery outcome is known, so the inbox never shows a "suggestion" panel
    // for a reply that was actually auto-sent.

    if (!(await claimAutomaticCandidate(aiMessage, automaticSendIdempotencyKey, shopId))) {
        if (typeof Message.findOne === 'function') {
            const currentCandidate = await Message.findOne({
                where: { id: aiMessage?.id, conversation_id: conversationId, sender: 'ai' },
            }).catch(() => null);
            const candidateMetadata = messageMetadata(currentCandidate || aiMessage);
            if (currentCandidate
                && !isProviderConfirmed(currentCandidate)
                && candidateMetadata.provider_send_attempted !== true
                && candidateMetadata.provider_send_claimed !== true) {
                const guard = await getAutomaticSendGuard(shopId, conversationId).catch(() => ({
                    allowed: false,
                    reason: 'conversation_unavailable',
                }));
                const terminal = {
                    human_active: {
                        heldReason: 'human_active',
                        suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                    },
                    conversation_closed: {
                        heldReason: 'conversation_closed',
                        suggestionVisibility: SUGGESTION_VISIBILITY.HIDDEN_DISMISSED,
                    },
                    conversation_unavailable: {
                        heldReason: 'conversation_unavailable',
                        suggestionVisibility: SUGGESTION_VISIBILITY.HIDDEN_DISMISSED,
                    },
                    ai_paused: {
                        heldReason: 'ai_paused',
                        suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                    },
                    mode_changed: {
                        heldReason: 'mode_changed',
                        suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                    },
                    emergency_stop: {
                        heldReason: 'emergency_stop',
                        suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                    },
                    shop_inactive: {
                        heldReason: 'shop_inactive',
                        suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                    },
                    channel_settings_unavailable: {
                        heldReason: 'channel_settings_unavailable',
                        suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                    },
                }[guard.reason];
                if (terminal) {
                    await finalizeAiMessage(aiMessage, shopId, conversationId, {
                        delivered: false,
                        heldReason: terminal.heldReason,
                        deliveryState: MESSAGE_DELIVERY_STATES.HELD,
                        deliverySource: 'AUTO',
                        suggestionVisibility: terminal.suggestionVisibility,
                    });
                }
            }
        }
        return {
            success: true,
            conversationId,
            sent: false,
            reason: 'provider_send_already_claimed',
        };
    }

    // ── Send to Meta via provider registry ─────────────────────────────────
    const finalText = decision.transform?.text || aiMessage?.content || response;
    const policyChannelTypeForSend = platform === 'messenger' ? 'facebook' : platform;
    if (typeof Message.findOne === 'function') {
        const currentCandidate = await Message.findOne({
            where: { id: aiMessage?.id, conversation_id: conversationId, sender: 'ai' },
        });
        if (!currentCandidate || normalizeDeliveryState(currentCandidate) !== MESSAGE_DELIVERY_STATES.SEND_PENDING) {
            return {
                success: true,
                conversationId,
                sent: false,
                reason: 'candidate_invalidated',
            };
        }
    }
    // Mission §6 sequencing: bodies go out in order (text+QR first, then the
    // card). If the QR-carrying body was ACKed but a LATER body failed, the
    // chips are already visible in Messenger — stranding the row in GENERATED
    // made those visible taps honest-but-rejected (INTERACTION_NOT_SENT).
    // Mark it SENT (the GENERATED→SENT CAS is idempotent and never resurrects
    // SUPERSEDED/CONSUMED/VOID rows) so the delivered choice stays usable;
    // a later retry supersedes it and the old chip then rejects as stale.
    // The MESSAGE itself still finalizes FAILED with full component evidence.
    const markSentOnAckedQrComponent = async (errLike) => {
        const interactionId = aiMessage?.metadata?.interaction_id || null;
        if (!interactionId) return;
        const comps = Array.isArray(errLike?.providerComponents) ? errLike.providerComponents : [];
        if (!comps.some((c) => c && c.carriesQuickReplies && c.status === 'ACKNOWLEDGED')) return;
        try {
            const { markSent } = require('../modules/interactions/interactions.service');
            await markSent(interactionId);
            lifecycleLogger.info('INTERACTION_SENT_ON_PARTIAL_DELIVERY', {
                shopId, conversationId, turnId, interactionId,
                failedComponents: comps.filter((c) => c.status === 'FAILED').map((c) => c.index),
            });
        } catch (_) { /* text conversation unaffected */ }
    };
    let sendResult = null;
    let providerSendAttempted = false;
    try {
        if (typeof cacheRedis?.set === 'function'
            && typeof conversationLockService?.acquireForDelivery === 'function') {
            deliveryLock = await conversationLockService.acquireForDelivery(conversationId, {
                lockTimeoutMs: DELIVERY_LOCK_TIMEOUT_MS,
                maxWaitMs: DELIVERY_LOCK_WAIT_MS,
            });
            if ((deliveryLock?.available === false && process.env.NODE_ENV !== 'test')
                || (deliveryLock?.available !== false && !deliveryLock?.success)) {
                const error = new Error(deliveryLock?.error || 'delivery_lock_busy');
                error.code = deliveryLock?.error || 'DELIVERY_LOCK_BUSY';
                error.retryable = true;
                throw error;
            }
        }
        if (!channel) {
            throw new Error(`No MetaChannel found for shop ${shopId} platform ${policyChannelTypeForSend}`);
        }
        const providerBoundary = await claimProviderSendBoundary(
            aiMessage,
            automaticSendIdempotencyKey,
            shopId,
            channel?.id || null,
        );
        if (!providerBoundary.allowed) {
            const terminal = {
                human_active: {
                    heldReason: 'human_active',
                    suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                },
                ai_paused: {
                    heldReason: 'ai_paused',
                    suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                },
                conversation_closed: {
                    heldReason: 'conversation_closed',
                    suggestionVisibility: SUGGESTION_VISIBILITY.HIDDEN_DISMISSED,
                },
                conversation_unavailable: {
                    heldReason: 'conversation_unavailable',
                    suggestionVisibility: SUGGESTION_VISIBILITY.HIDDEN_DISMISSED,
                },
                opted_out: {
                    heldReason: 'opted_out',
                    suggestionVisibility: SUGGESTION_VISIBILITY.HIDDEN_DISMISSED,
                },
                mode_changed: {
                    heldReason: 'mode_changed',
                    suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                },
                emergency_stop: {
                    heldReason: 'emergency_stop',
                    suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                },
                shop_inactive: {
                    heldReason: 'shop_inactive',
                    suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                },
                channel_settings_unavailable: {
                    heldReason: 'channel_settings_unavailable',
                    suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
                },
            }[providerBoundary.reason];
            if (terminal) {
                await finalizeAiMessage(aiMessage, shopId, conversationId, {
                    delivered: false,
                    heldReason: terminal.heldReason,
                    deliveryState: MESSAGE_DELIVERY_STATES.HELD,
                    deliverySource: 'AUTO',
                    suggestionVisibility: terminal.suggestionVisibility,
                });
            }
            return {
                success: true,
                conversationId,
                confidence,
                sent: false,
                reason: providerBoundary.reason,
            };
        }
        const currentProductEvidence = await revalidateProductEvidenceBeforeSend(groundingEvidence);
        if (!currentProductEvidence.valid) {
            await releaseAutomaticCandidate(aiMessage, automaticSendIdempotencyKey);
            lifecycleLogger.warn('ai_auto_send_blocked', {
                shopId,
                conversationId,
                turnId,
                heldReason: 'product_evidence_stale',
                changedProductCount: currentProductEvidence.changedProductIds.length,
            });
            await finalizeAiMessage(aiMessage, shopId, conversationId, {
                delivered: false,
                heldReason: 'product_evidence_stale',
                deliveryState: MESSAGE_DELIVERY_STATES.HELD,
                deliverySource: 'AUTO',
                suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
            });
            return {
                success: true,
                conversationId,
                confidence,
                sent: false,
                reason: 'product_evidence_stale',
            };
        }
        const currentKnowledgeEvidence = await revalidateKnowledgeEvidenceBeforeSend(groundingEvidence);
        if (!currentKnowledgeEvidence.valid) {
            await releaseAutomaticCandidate(aiMessage, automaticSendIdempotencyKey);
            lifecycleLogger.warn('ai_auto_send_blocked', {
                shopId,
                conversationId,
                turnId,
                heldReason: 'knowledge_evidence_stale',
                changedKnowledgeCount: currentKnowledgeEvidence.changedKnowledgeIds.length,
            });
            await finalizeAiMessage(aiMessage, shopId, conversationId, {
                delivered: false,
                heldReason: 'knowledge_evidence_stale',
                deliveryState: MESSAGE_DELIVERY_STATES.HELD,
                deliverySource: 'AUTO',
                suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
            });
            return {
                success: true,
                conversationId,
                confidence,
                sent: false,
                reason: 'knowledge_evidence_stale',
            };
        }
        const currentOperatingContext = await revalidateOperatingContextBeforeSend(groundingEvidence);
        if (!currentOperatingContext.valid) {
            await releaseAutomaticCandidate(aiMessage, automaticSendIdempotencyKey);
            lifecycleLogger.warn('ai_auto_send_blocked', {
                shopId,
                conversationId,
                turnId,
                heldReason: 'operating_context_stale',
            });
            await finalizeAiMessage(aiMessage, shopId, conversationId, {
                delivered: false,
                heldReason: 'operating_context_stale',
                deliveryState: MESSAGE_DELIVERY_STATES.HELD,
                deliverySource: 'AUTO',
                suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
            });
            return {
                success: true,
                conversationId,
                confidence,
                sent: false,
                reason: 'operating_context_stale',
            };
        }
        const provider = getProvider(policyChannelTypeForSend);
        let turnQuickReplies = null;
        const turnInteractionIdForSend = aiMessage?.metadata?.interaction_id || null;
        if (turnInteractionIdForSend) {
            try {
                const interactions = require('../modules/interactions/interactions.service');
                const rendered = await interactions.renderQuickReplies(turnInteractionIdForSend);
                if (rendered?.quick_replies?.length) turnQuickReplies = rendered.quick_replies;
            } catch (_) { turnQuickReplies = null; }
        }
        providerSendAttempted = true;
        lifecycleLogger.info('ai_auto_send_attempt', {
            shopId,
            conversationId,
            turnId,
            messageId: aiMessage?.id || null,
        });
        sendResult = await provider.sendMessage({
            channel,
            recipientId: String(recipientId),
            normalizedMessage: {
                text: finalText,
                // P+02: server-rendered registry quick replies bound to THIS
                // message's interaction row (opaque payloads only). Sending
                // still went through the full policy chain above; render
                // failure degrades to plain text — the conversation never
                // depends on interactive capability.
                quick_replies: turnQuickReplies || undefined,
                // PE-06: the gate-reauthorized product card(s) ride the same
                // normalizedMessage.product_card carrier the merchant
                // sendProductCard path uses; the provider serializes ONE card
                // as a single-element generic message (Batch 1a) and a bounded
                // carousel array as one generic message with up to 3 elements
                // (title/subtitle ≤80, https image dropped if invalid, order
                // preserved). When a card goes out, its image is inside the
                // card body — no raw image attachment may duplicate it.
                product_card: outboundProductCard || undefined,
                // Only media the grounding gate accepted: a verified product of
                // THIS shop, owning this exact URL.
                attachments: outboundProductCard ? [] : outboundAttachments,
                platform: policyChannelTypeForSend,
                direction: 'outbound',
                senderRole: 'ai',
            },
            decision,
        });
        if (!providerSendSucceeded(sendResult)) {
            const error = new Error('Provider did not confirm the outbound send');
            error.code = 'PROVIDER_NO_SEND';
            throw error;
        }
        if (turnInteractionIdForSend) {
            // Delivery ack makes the proposal genuinely tappable (GENERATED->SENT).
            try {
                const { markSent } = require('../modules/interactions/interactions.service');
                await markSent(turnInteractionIdForSend);
            } catch (_) { /* text conversation unaffected */ }
        }
    } catch (err) {
        if (err?.retryable || err?.code === 'DELIVERY_LOCK_BUSY' || err?.code === 'DELIVERY_LOCK_UNAVAILABLE') {
            await releaseAutomaticCandidate(aiMessage, automaticSendIdempotencyKey).catch(() => {});
            if (dedupKey && typeof cacheRedis.del === 'function') {
                await cacheRedis.del(dedupKey).catch(() => {});
            }
            throw err;
        }
        // Check for rate limit signal from the provider
        if (err.retryAfterMs) {
            // A provider-side rate-limit response is a negative acknowledgement
            // before delivery. Release the turn claim so the delayed job can
            // make the one eventual attempt without creating a second message.
            await releaseAutomaticCandidate(aiMessage, automaticSendIdempotencyKey);
            if (typeof cacheRedis.del === 'function' && dedupKey) {
                await cacheRedis.del(dedupKey).catch(() => {});
            }
            await job.moveToDelayed(Date.now() + err.retryAfterMs, job.token);
            // The completed listener settles durable inbound receipts. Signal a
            // BullMQ state transition instead of successful processing.
            throw new DelayedError();
        }
        if (err.code === 'META_AUTHORIZATION_REQUIRED') {
            lifecycleLogger.info('ai_provider_send_failure', {
                shopId,
                conversationId,
                messageId: aiMessage?.id || null,
                errorCode: err.code,
            });
            await markSentOnAckedQrComponent(err);
            const finalized = await finalizeAiMessage(aiMessage, shopId, conversationId, {
                delivered: false,
                heldReason: 'provider_send_failed',
                providerMessageIds: Array.isArray(err.providerMessageIds) ? err.providerMessageIds : [],
                providerComponents: Array.isArray(err.providerComponents) ? err.providerComponents : [],
                providerFailure: err.providerFailure || null,
                deliveryState: MESSAGE_DELIVERY_STATES.FAILED,
                deliverySource: 'AUTO',
                suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
            });
            if (finalized?.providerConfirmed) {
                await recoveryControl?.complete('SENT', { outboundStatus: 'SENT' });
                return { success: true, conversationId, confidence, sent: true, reason: 'echo_reconciled' };
            }
            sseManager.emit(shopId, 'delivery_failed', {
                conversation_id: conversationId,
                message_id: aiMessage?.id,
                reason: err.message,
            });
            throw new UnrecoverableError(
                'Meta authorization is invalid; reconnect is required before delivery can resume',
            );
        }
        lifecycleLogger.info('ai_provider_send_failure', {
            shopId,
            conversationId,
            messageId: aiMessage?.id || null,
            errorCode: err.code || 'PROVIDER_SEND_FAILED',
        });
        await markSentOnAckedQrComponent(err);
        const finalized = await finalizeAiMessage(aiMessage, shopId, conversationId, {
            delivered: false,
            heldReason: 'provider_send_failed',
            providerMessageIds: Array.isArray(err.providerMessageIds) ? err.providerMessageIds : [],
            providerComponents: Array.isArray(err.providerComponents) ? err.providerComponents : [],
            providerFailure: err.providerFailure || null,
            deliveryState: MESSAGE_DELIVERY_STATES.FAILED,
            deliverySource: 'AUTO',
            suggestionVisibility: SUGGESTION_VISIBILITY.VISIBLE_HITL_REVIEW,
        });
        if (finalized?.providerConfirmed) {
            await recoveryControl?.complete('SENT', { outboundStatus: 'SENT' });
            return { success: true, conversationId, confidence, sent: true, reason: 'echo_reconciled' };
        }
        sseManager.emit(shopId, 'delivery_failed', {
            conversation_id: conversationId,
            message_id: aiMessage?.id,
            reason: err.message,
            provider_send_attempted: providerSendAttempted,
        });
        throw err; // Other send errors bubble up for normal retry/DLQ handling
    }

    // Mark the reply delivered (no suggestion panel) and emit to agent tabs.
    const finalized = await finalizeAiMessage(aiMessage, shopId, conversationId, {
        delivered: true,
        heldReason: null,
        providerMessageId: providerAcknowledgementId(sendResult),
        providerMessageIds: Array.isArray(sendResult.providerMessageIds)
            ? sendResult.providerMessageIds
            : [],
        providerComponents: Array.isArray(sendResult.providerComponents)
            ? sendResult.providerComponents
            : [],
        deliveryState: MESSAGE_DELIVERY_STATES.SENT,
        deliverySource: 'AUTO',
        suggestionVisibility: SUGGESTION_VISIBILITY.HIDDEN_SENT,
        // Do not label the transcript if policy changed the text actually sent.
        observeAcknowledgedReply: (storedText) => storedText === finalText
            ? observeConfidence(finalText, 'delivered') : {},
    });

    // Activation tracking: the first successful AI reply activates the shop.
    // Await the bookkeeping before acknowledging the job, but never throw after
    // the provider has accepted the reply; a failed claim is retried later.
    try {
        await require('../modules/analytics/growth-metrics.service')
            .recordActivation(shopId, conversationId);
        require('../modules/analytics/funnel-events.service')
            .recordInternalFunnelEvent({
                event: 'first_ai_reply_sent',
                    shopId,
                    onceKey: shopId,
                    oncePerEntity: true,
                metadata: {
                    conversation_id: conversationId,
                    channel_id: channel?.id || null,
                    platform: policyChannelTypeForSend,
                },
            })
            .catch((err) => {
                console.error('Funnel event write failed:', {
                    name: err?.name,
                    code: err?.code,
                    statusCode: err?.statusCode,
                });
            });
    } catch (_) { /* analytics must never fail a sent reply */ }

    if (recoveryControl) await recoveryControl.complete('SENT', { outboundStatus: 'SENT' });
    return {
        success: true,
        conversationId,
        confidence,
        sent: finalized?.providerConfirmed !== false,
        decisionId: decision.decisionId,
    };
    } catch (err) {
        if (dedupKey && !isUnrecoverableJobError(err) && typeof cacheRedis.del === 'function') {
            await cacheRedis.del(dedupKey).catch(() => {});
        }
        throw err;
    } finally {
        if (deliveryLock?.success) {
            await conversationLockService.releaseLock(conversationId, deliveryLock.lockId).catch((error) => {
                lifecycleLogger.warn('Unable to release automatic delivery lock', {
                    shopId,
                    conversationId,
                    error: error.message,
                });
            });
            deliveryLock = null;
        }
        await recoveryControl?.close();
    }
}

// ── Worker lifecycle ──────────────────────────────────────────────────────────

let worker = null;

async function settleInboundReceipts(job, { failed = false, errorCode = null } = {}) {
    const receiptIds = Array.isArray(job?.data?.receiptIds) ? job.data.receiptIds.filter(Boolean) : [];
    if (receiptIds.length === 0) return;

    const receiptService = require('../modules/integration/meta-webhook-receipt.service');
    const MetaWebhookReceipt = require('../modules/integration/meta-webhook-receipt.entity');
    const { recordInboundEventMetric } = require('../modules/integration/meta-webhook-metrics');
    const shopId = job.data?.shopId || null;
    const metaChannelId = job.data?.metaChannelId || null;
    if (!shopId || !metaChannelId) {
        console.error('[worker] Refusing to settle inbound receipts without tenant scope', { jobId: job.id });
        return;
    }
    for (const receiptId of receiptIds) {
        try {
            const receipt = await MetaWebhookReceipt.findOne({
                where: {
                    id: receiptId,
                    shop_id: shopId,
                    meta_channel_id: metaChannelId,
                    queue_job_id: String(job.id),
                },
            });
            if (!receipt || receipt.status !== 'QUEUED') continue;
            if (failed) {
                await receiptService.deadLetter(receipt, errorCode || 'MESSAGE_PROCESSING_FAILED', {
                    expectedQueueJobId: job.id,
                });
                recordInboundEventMetric('inbound_processing_failure');
            } else {
                await receiptService.markProcessed(receipt, {
                    shopId,
                    metaChannelId,
                }, {
                    expectedQueueJobId: job.id,
                });
                recordInboundEventMetric('inbound_processing_success');
            }
        } catch (err) {
            console.error('[worker] Failed to settle inbound webhook receipt', {
                receiptId,
                jobId: job.id,
                error: err.message,
            });
        }
    }
}

function startWorker() {
    worker = new Worker('message-processing', processMessageJob, {
        connection,
        concurrency: 10,
        group: { concurrency: 1 }, // Max 1 concurrent job per shop (BullMQ v5 fair groups)
    });

    worker.on('completed', (job) => {
        settleInboundReceipts(job).catch((err) => {
            console.error('[worker] Inbound receipt settlement failed', { jobId: job.id, error: err.message });
        });
        const r = job.returnvalue;
        if (r?.skipped) console.log(`[worker] Job ${job.id} skipped: ${r.reason}`);
        else if (r?.delayed) console.log(`[worker] Job ${job.id} delayed: ${r.reason} (${r.retryAfterMs}ms)`);
        else console.log(`[worker] Job ${job.id} done — conv=${r?.conversationId} confidence=${r?.confidence}`);
    });

    worker.on('failed', async (job, err) => {
        console.error('[worker] Job failed', { jobId: job?.id, shopId: job?.data?.shopId, attempt: job?.attemptsMade, error: err.message });
        if (job && job.attemptsMade >= (job.opts.attempts || 3)) {
            await settleInboundReceipts(job, { failed: true, errorCode: 'MESSAGE_PROCESSING_FAILED' });
            try {
                const dlqQueue = new Queue('message-dlq', { connection });
                await dlqQueue.add('failed-job', {
                    originalJobData: job.data,
                    error: err.message,
                    failedAt: new Date().toISOString()
                });
                console.error(`[worker/DLQ] Job ${job.id} moved to message-dlq after exhausting retries`);
                // A dead-lettered message means this customer got NO reply — page a human.
                opsAlert('Auto-reply job dead-lettered — customer received no reply', {
                    detail: `shop=${job.data?.shopId} platform=${job.data?.platform} jobId=${job.id} `
                        + `conv=${job.data?.conversationId}\nerror: ${err.message}`,
                    level: 'error',
                    context: { shopId: job.data?.shopId, jobId: job.id, error: err.message },
                }).catch(() => {});
            } catch (dlqErr) {
                console.error('[worker] Failed to add to DLQ', { error: dlqErr.message });
                opsAlert('Auto-reply job failed AND could not be dead-lettered', {
                    detail: `jobId=${job.id} dlqError: ${dlqErr.message} originalError: ${err.message}`,
                    level: 'error',
                    context: { jobId: job.id, dlqError: dlqErr.message },
                }).catch(() => {});
            }
        } else {
            console.warn(`[worker] Job ${job?.id} attempt ${job?.attemptsMade} failed (will retry): ${err.message}`);
        }
    });

    worker.on('error', (err) => console.error('[worker] Worker connection error:', err.message));

    console.log('✅ BullMQ message-processing worker started (concurrency=10, groups=fair)');
    return worker;
}

// Auto-start when this file is run directly or via RUN_WORKER env var
if (require.main === module || process.env.RUN_WORKER === 'true') {
    startWorker();
}

module.exports = {
    processMessageJob,
    startWorker,
    getWorker: () => worker,
    _private: {
        loadConversationHistory,
        isFirstCustomerTurn,
        settleInboundReceipts,
        shouldApplyAiDisclosureGreeting,
        hasPriorCustomerVisibleAiDisclosure,
        hasAiDisclosure,
        wasAiMessageCustomerVisible,
        buildOrderFlowFailureResponse,
        buildPostMutationResponse,
        loadCommittedOrderRow,
        signalBillingPause,
        resolveAllowanceDecision,
        resolveChannelForJob,
        createRecoveryControl,
        resolveStaticConfigAvailability,
        finalizeAiMessage,
        recoverAcceptedAutoReplyShadow,
        finishAlreadyClaimedAutomaticSend,
        getAutomaticSendGuard,
        buildWorkerAiSettings,
        resolveMutationsAllowed,
        loadShopSafetyState,
        claimProviderSendBoundary,
        revalidateProductEvidenceBeforeSend,
        revalidateKnowledgeEvidenceBeforeSend,
        revalidateOperatingContextBeforeSend,
    },
};
