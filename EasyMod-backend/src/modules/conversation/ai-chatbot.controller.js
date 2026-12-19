const { body, validationResult } = require('express-validator');
const ConversationStateService = require('./conversation-state-standalone.service');
const OrderSessionService = require('../order/order-session-standalone.service');
const intentRouter = require('../ai/intent-router.service');
const knowledgeService = require('../knowledge/knowledge.service');
const shopService = require('../shop/shop.service');
const metaChannelService = require('../channel-providers/meta-channel.service');
const { selectChannelRuntimeSettings } = require('../channel-providers/meta-channel-settings.runtime');
const cacheService = require('../../utils/cache.service');
const { isTooLong } = require('../ai/prompt-sanitizer.service');
const { createLogger } = require('../../utils/structured-logger');
const { AI_SETTINGS_CACHE_KEY } = require('../../utils/shop-settings-cache');
const { planHasFeature } = require('../subscription/subscription.plans');
const grounding = require('../ai/grounding');
const {
    buildProductPresentation,
    renderMessengerProductPresentation,
} = require('../ai/product-experience/product-presentation');
const {
    AI_REPLY_MODES,
    normalizeAiReplyMode,
    isAutoSendMode,
} = require('../shop/ai-reply-mode');
// D-P2-05: share the deterministic word-boundary phrase matcher with the rule tier
// so the keyword-fallback tier cannot shadow complaint escalation (e.g. 'hi' inside
// 'this') nor start a session on a substring match (e.g. 'order' inside 'border').
const { wordBoundaryMatches } = require('../ai/intent/stage2-rules');
const { classify } = require('../ai/intent/stage2-rules');
const { isStopKeyword } = require('../consent/consent.service');
const consentService = require('../consent/consent.service');
const {
    resolveChannelAutomation,
    readEmergencyStopState,
} = require('../channel-providers/channel-automation.resolver');
const { normalizeThreshold, normalizeConfidence } = require('../ai/confidence-gate.service');

const presetLogger = createLogger('AiChatbotPreset');

/**
 * May this shop route every message through the expensive Gemini model?
 *
 * Denies on any failure: an unreadable subscription must not hand out the
 * loss-making route. Logged at warn when a shop has the preset set but no
 * entitlement, so it is visible rather than a silent downgrade.
 */
const advancedPresetAllowed = async (shopId) => {
    try {
        const { Subscription } = require('../entities');
        const sub = await Subscription.findOne({
            where: { shop_id: shopId }, attributes: ['plan_code'],
        });
        const allowed = planHasFeature(sub && sub.plan_code, 'advanced_model_preset');
        if (!allowed) {
            presetLogger.warn('model_preset=advanced ignored — plan does not include advanced_model_preset', {
                shopId, planCode: sub ? sub.plan_code : null,
            });
        }
        return allowed;
    } catch (err) {
        presetLogger.warn('Could not resolve plan for model_preset gate — defaulting to standard', {
            shopId, error: err.message,
        });
        return false;
    }
};

// Thin cached wrapper — delegates to the canonical shop service so there is
// a single source of truth for AI settings (stored under shop.settings.ai).
async function getShopAISettings(shopId) {
    const cached = await cacheService.getForShop(shopId, AI_SETTINGS_CACHE_KEY);
    if (cached) return normalizeBusinessAiSettings(cached);

    const settings = await shopService.getShopAiSettings(shopId) || {};
    const normalizedSettings = normalizeBusinessAiSettings(settings);
    await cacheService.setForShop(shopId, AI_SETTINGS_CACHE_KEY, normalizedSettings, 300);
    return normalizedSettings;
}

function normalizeBusinessAiSettings(settings = {}) {
    return {
        ...settings,
        automation_mode: normalizeAiReplyMode(settings.automation_mode || AI_REPLY_MODES.MANUAL),
    };
}

function mergeAiSettings(shopSettings, channelSettings) {
    return {
        ...shopSettings,
        ...selectChannelRuntimeSettings(channelSettings),
        // Page-level automation_mode is legacy data and cannot override the
        // business reply mode, including when the business mode is absent.
        automation_mode: normalizeAiReplyMode(shopSettings?.automation_mode || AI_REPLY_MODES.MANUAL),
    };
}

async function resolveControllerAutomation(shopId, shopAISettings, channelSettings) {
    const { Shop } = require('../entities');
    let shop = null;
    try {
        shop = typeof Shop?.findByPk === 'function'
            ? await Shop.findByPk(shopId, { attributes: ['id', 'is_active', 'settings'] })
            : null;
    } catch (_) {
        return {
            ...mergeAiSettings(shopAISettings, channelSettings),
            automation_mode: AI_REPLY_MODES.MANUAL,
            allow_order_creation: false,
            automation_warnings: ['shop_safety_state_unavailable'],
        };
    }
    // M06 R2 review #4: a missing shop row or an unavailable Shop model is an
    // UNKNOWN safety state, never permission. Fail closed to MANUAL exactly like
    // a lookup exception — "never turn an unknown into permission."
    if (!shop) {
        return {
            ...mergeAiSettings(shopAISettings, channelSettings),
            automation_mode: AI_REPLY_MODES.MANUAL,
            allow_order_creation: false,
            automation_warnings: ['shop_safety_state_unavailable'],
        };
    }
    const resolved = resolveChannelAutomation({
        shopAiSettings: shopAISettings,
        channelSettings,
        emergencyStop: readEmergencyStopState(shop),
        shopIsActive: shop.is_active !== false,
    });
    return {
        ...mergeAiSettings(shopAISettings, channelSettings),
        ...resolved.effective,
        automation_mode: resolved.mode,
        automation_mode_source: resolved.modeSource,
        automation_warnings: resolved.warnings,
    };
}

function captureKnowledgeGap(params) {
    return Promise.resolve()
        .then(() => require('../knowledge/knowledge-gap-capture.service').recordKnowledgeGap(params))
        .catch((err) => {
            console.warn(`[ai-chatbot] Knowledge gap capture skipped: ${err.message}`);
        });
}

class AIChatbotController {
    /**
     * Process incoming message and generate AI response
     */
    static async processMessage(req, res) {
        try {
            const errors = validationResult(req);
            if (!errors.isEmpty()) {
                return res.status(400).json({
                    success: false,
                    errors: errors.array()
                });
            }

            const {
                shop_id,
                customer_channel_id,
                platform,
                message: rawMessage = '',
                message_id,
                meta_channel_id = null,
                sender_info = {},
                attachments = []
            } = req.body;

            // Extract image URLs from attachments (Facebook/Instagram format)
            const imageUrls = attachments
                .filter(a => a.type === 'image' && (a.payload?.url || a.url))
                .map(a => a.payload?.url || a.url);

            // Messenger/IG: images arrive as { type: 'image', payload: { url } }.
            // Image-only messages without a URL are treated as image signals (hasImageAttachment flag).
            const hasImageAttachment = imageUrls.length > 0 ||
                attachments.some(a => a.type === 'image' || a.type === 'sticker');

            // Build effective message — if image-only, create a descriptive placeholder
            const message = rawMessage.trim() ||
                (hasImageAttachment ? '[image]' : '');

            if (!message) {
                return res.status(400).json({
                    success: false,
                    errors: [{ msg: 'message or attachments is required' }]
                });
            }

            if (isTooLong(message)) {
                return res.status(400).json({
                    success: false,
                    errors: [{ msg: 'Message exceeds maximum length of 500 characters' }]
                });
            }

            const normalizedPlatform = platform === 'messenger' ? 'facebook' : platform;
            let exactMetaChannel = null;
            if (meta_channel_id) {
                exactMetaChannel = await metaChannelService.findConnectedById(meta_channel_id, {
                    shopId: shop_id,
                    platform: normalizedPlatform,
                });
                if (!exactMetaChannel) {
                    return res.status(400).json({
                        success: false,
                        error: 'Meta channel is not connected for this shop and platform',
                    });
                }
            }

            // Step 1: Ingest message and get conversation state
            const ingestionResult = await ConversationStateService.ingestMessage({
                shop_id,
                customer_channel_id,
                platform,
                message,
                sender_type: 'customer',
                meta_channel_id,
                metadata: {
                    message_id,
                    sender_info
                }
            });

            const { conversation_id, conversation_history, active_order_session } = ingestionResult;

            // Step 2: Detect language and extract entities
            const detectedLanguage = ConversationStateService.detectLanguage(message);
            const entities = ConversationStateService.extractEntities(message);

            // Step 3: Load shop AI settings merged with channel-level overrides.
            // Shop settings are the base; channel settings win for per-channel toggles
            // (e.g. draftOrdersOnly on Instagram but not on Facebook).
            const [shopAISettings, channelAISettings] = await Promise.all([
                getShopAISettings(shop_id),
                (async () => {
                    try {
                        let ch;
                        if (meta_channel_id) {
                            ch = exactMetaChannel;
                        } else {
                            ch = await metaChannelService.findUniqueConnectedByShopAndPlatform(
                                shop_id,
                                normalizedPlatform,
                            );
                        }
                        if (!ch) return {};
                        const s = await metaChannelService.getSettings(ch.id);
                        return s?.toJSON?.() || s || {};
                    } catch { return {}; }
                })()
            ]);
            const aiSettings = await resolveControllerAutomation(shop_id, shopAISettings, channelAISettings);
            const effectiveMode = normalizeAiReplyMode(aiSettings.automation_mode);
            // M06 R2 review #5: the 48h onboarding clamp governs AUTHORITY
            // (commercial mutations), not just the reply surface — compute it
            // before mutationsAllowed so an AUTO shop in its first 48h cannot
            // create/continue orders while its replies are draft-only.
            const shopCreatedAt = aiSettings.shop_created_at;
            const isOnboarding = shopCreatedAt
                && (Date.now() - new Date(shopCreatedAt).getTime()) < 48 * 60 * 60 * 1000;
            const stopRequested = isStopKeyword(message)
                || classify(message, { language: detectedLanguage }).intentId === 'STOP_OPT_OUT';

            // M06 R1 review #3: read DURABLE platform consent before any action.
            // An already-opted-out customer sending ordinary text must not
            // continue an ACTIVE order session or receive autonomous output via
            // this HTTP route. Mirrors the worker's irreversible-boundary read;
            // Meta-only (legacy non-Meta webchat doctrine exempts it). A failed
            // or missing consent read fails CLOSED (blocks automation).
            let durableOptOut = false;
            let consentUnavailable = false;
            const metaConversation = ['messenger', 'facebook', 'instagram'].includes(normalizedPlatform);
            if (metaConversation && ingestionResult.customer_id) {
                try {
                    const { Customer } = require('../entities');
                    const customer = typeof Customer?.findOne === 'function'
                        ? await Customer.findOne({
                            where: { id: ingestionResult.customer_id, shop_id },
                            attributes: ['id', 'shop_id', 'messaging_consent'],
                        })
                        : null;
                    if (!customer || String(customer.shop_id) !== String(shop_id)) {
                        consentUnavailable = true;
                    } else {
                        const consentPlatform = normalizedPlatform === 'instagram' ? 'instagram' : 'facebook';
                        durableOptOut = Boolean(customer.messaging_consent?.[consentPlatform]?.opted_out_at);
                    }
                } catch (_) {
                    consentUnavailable = true;
                }
            }
            const mutationsAllowed = isAutoSendMode(effectiveMode)
                && aiSettings.allow_order_creation !== false
                && !isOnboarding
                && !durableOptOut
                && !consentUnavailable;

            // Step 4: Determine if we should continue order session or process new intent
            let response;
            let confidence;
            let sourceReferences = null;
            let productPresentation = null;
            let shouldContinueOrderSession = false;

            if (stopRequested) {
                try {
                    if (ingestionResult.customer_id && meta_channel_id) {
                        await consentService.recordOptOut({
                            shopId: shop_id,
                            channelId: meta_channel_id,
                            customerId: ingestionResult.customer_id,
                            platform,
                            source: 'keyword_stop',
                            metadata: { source: 'ai_chatbot_controller' },
                        });
                    }
                } catch (_) { /* consent persistence failure must not resume automation */ }
                response = detectedLanguage === 'en'
                    ? "Understood. We won't send automated messages for now."
                    : 'বুঝেছি। এখন থেকে স্বয়ংক্রিয় বার্তা পাঠানো হবে না।';
                confidence = 1.0;
            } else if (durableOptOut || consentUnavailable) {
                // M06 R1 review #3: already opted out, or consent state unknown
                // (fail closed). Hold automation — no order session, no autonomous
                // intent output. An unknown state hands off to a human rather than
                // claiming an opt-out that was never recorded.
                response = durableOptOut
                    ? (detectedLanguage === 'en'
                        ? "Understood. We won't send automated messages for now."
                        : 'বুঝেছি। এখন থেকে স্বয়ংক্রিয় বার্তা পাঠানো হবে না।')
                    : (detectedLanguage === 'en'
                        ? 'A team member will continue this conversation from here.'
                        : 'একজন টিম সদস্য এখান থেকে কথোপকথনটি এগিয়ে নেবেন।');
                confidence = 1.0;
                await ConversationStateService.updateConversationState(conversation_id, {
                    intent: durableOptOut ? 'opted_out_blocked' : 'consent_state_unavailable',
                    language: detectedLanguage,
                    confidence,
                    automation_mode: aiSettings.automation_mode,
                });
            } else if (active_order_session && active_order_session.status === 'ACTIVE' && !mutationsAllowed) {
                response = detectedLanguage === 'en'
                    ? 'A team member will continue this order from here.'
                    : 'একজন টিম সদস্য এখান থেকে অর্ডারটি এগিয়ে নেবেন।';
                confidence = 1.0;
                await ConversationStateService.updateConversationState(conversation_id, {
                    intent: 'order_session_blocked',
                    language: detectedLanguage,
                    confidence,
                    automation_mode: aiSettings.automation_mode,
                });
            } else if (active_order_session && active_order_session.status === 'ACTIVE') {
                // Continue existing order session
                shouldContinueOrderSession = true;
                const stepResult = await OrderSessionService.processStep(
                    active_order_session.id,
                    shop_id,
                    message,
                    imageUrls.length ? { imageUrl: imageUrls[0] } : null,
                    { mutationsAllowed, conversationId: conversation_id }
                );

                response = stepResult.prompt;
                // Order session steps are deterministic — confidence is inherently high
                confidence = stepResult.confidence ?? 1.0;

                await ConversationStateService.updateConversationState(conversation_id, {
                    intent: 'order_session_continue',
                    language: detectedLanguage,
                    confidence,
                    automation_mode: aiSettings.automation_mode
                });

            } else {
                // Process new message for intent classification
                const intentResult = await AIChatbotController.processNewIntent(
                    message,
                    conversation_history,
                    entities,
                    detectedLanguage,
                    aiSettings,
                    ingestionResult,
                    imageUrls,
                    ingestionResult.reply_context || null,
                    { mutationsAllowed },
                );
                // Same gate as the Messenger worker — this HTTP entry point must
                // not be a way around the trust boundary.
                const verdict = grounding.evaluateCandidate({
                    candidate: intentResult.response,
                    evidence: intentResult.grounding,
                    language: detectedLanguage,
                    modelGenerated: grounding.isModelGenerated(intentResult.source),
                });
                grounding.logGroundingDecision({
                    shopId: shop_id,
                    conversationId: conversation_id,
                    messageId: message_id,
                    provider: intentResult.provider,
                    decision: verdict.decision,
                    reasonCode: verdict.reasonCode,
                    evidence: intentResult.grounding,
                    violations: verdict.violations,
                });
                // M06 F-03: a SUPPRESS verdict (or any verdict without text)
                // must NEVER fall back to the raw ungrounded model candidate.
                // Silence plus the deterministic verification copy is the safe
                // surface; confidence 0 also pulls the knowledge-gap capture.
                if (verdict.decision === grounding.GroundingDecision.SUPPRESS || !verdict.text) {
                    response = AIChatbotController.buildVerificationRequest(detectedLanguage, message);
                    confidence = 0;
                    sourceReferences = null;
                    productPresentation = null;
                } else {
                    response = verdict.text;
                    confidence = verdict.reasonCode === grounding.ReasonCode.RETRIEVAL_FAILED
                        ? 0
                        : intentResult.confidence;
                    sourceReferences = intentResult.sourceReferences || null;
                    productPresentation = intentResult.productPresentation || null;
                }
            }

            // H3: Confidence gate — if below threshold, intercept and request verification
            // Threshold stored as 0-100 integer (0–1 fractions accepted); confidence
            // is 0.0-1.0. M06 F-03: a missing threshold defaults to 0.75 instead of
            // NaN (which failed OPEN), and unknown confidence fails closed.
            const thresholdFraction = normalizeThreshold(aiSettings.confidence_threshold);
            const normalizedConfidence = normalizeConfidence(confidence);
            const gateFailed = !shouldContinueOrderSession
                && (normalizedConfidence === null || normalizedConfidence < thresholdFraction);

            if (gateFailed) {
                response = AIChatbotController.buildVerificationRequest(detectedLanguage, message);
            }

            if (gateFailed || (!shouldContinueOrderSession && Number(confidence) <= 0.3)) {
                void captureKnowledgeGap({
                    shopId: shop_id,
                    question: message,
                    platform,
                    language: detectedLanguage,
                    source: gateFailed ? 'confidence_gate' : 'ai_unknown_response',
                });
            }

            // Onboarding window: first 48h after shop creation → force DRAFT so
            // merchant can see what the bot says before going fully live.
            // isOnboarding was computed above (before mutationsAllowed) so the
            // reply surface and the commercial-mutation authority agree.
            const responseMode = isOnboarding
                ? AI_REPLY_MODES.DRAFT
                : normalizeAiReplyMode(aiSettings.automation_mode);
            const isDraft = !isAutoSendMode(responseMode);

            // Step 5: Store AI response
            await ConversationStateService.storeAIResponse(conversation_id, response, {
                platform,
                intent: shouldContinueOrderSession ? 'order_session_continue' : 'new_intent',
                language: detectedLanguage,
                entities,
                order_session_active: !!active_order_session,
                confidence,
                gate_triggered: gateFailed,
                is_draft: isDraft,
                is_onboarding: !!isOnboarding,
                sourceReferences,
                product_presentation: productPresentation,
            });

            // Step 6: Return response
            res.json({
                success: true,
                response,
                conversation_id,
                metadata: {
                    language_detected: detectedLanguage,
                    entities_extracted: entities,
                    order_session_active: !!active_order_session,
                    order_session_continued: shouldContinueOrderSession,
                    confidence,
                    gate_triggered: gateFailed,
                    is_draft: isDraft,
                    is_onboarding: !!isOnboarding,
                    channel: platform,
                    ai_model: aiSettings.llm_model || 'gpt-4o-mini',
                    ai_settings: aiSettings
                }
            });

        } catch (error) {
            console.error('Process message error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to process message'
            });
        }
    }

    /**
     * Process new intent via the hybrid intent router (LLM failover + semantic FAQ caching).
     * Falls back to keyword matching if all LLM providers are unavailable.
     * Returns { response: string, confidence: number (0.0–1.0) }.
     */
    static async processNewIntent(message, conversationHistory, entities, language, aiSettings, ingestionResult, imageUrls = [], replyContext = null, options = {}) {
        const { shop_id, customer_channel_id, platform } = ingestionResult;
        const { conversation_id } = ingestionResult;
        const mutationsAllowed = options.mutationsAllowed !== false
            && aiSettings?.allow_order_creation !== false;

        const hasImages = imageUrls.length > 0;

        if (isStopKeyword(message) || classify(message, { language }).intentId === 'STOP_OPT_OUT') {
            return {
                response: language === 'en'
                    ? "Understood. We won't send automated messages for now."
                    : 'বুঝেছি। এখন থেকে স্বয়ংক্রিয় বার্তা পাঠানো হবে না।',
                confidence: 1.0,
                source: 'stop_opt_out',
                sourceReferences: null,
            };
        }

        // --- Try the AI intent router first ---
        try {
            // Load shop knowledge to build the system prompt (cached by Anthropic prompt caching)
            let shopKnowledge = null;
            try {
                shopKnowledge = await knowledgeService.getKnowledgeForAI(shop_id);
            } catch (_) { /* ignore */ }

            // Fetch only the FAQs relevant to this message (top 5) instead of
            // dumping all 50 into the system prompt on every call.
            const relevantFaqs = hasImages
                ? null  // image flow doesn't benefit; fall back to full FAQ list
                : await knowledgeService.getRelevantFaqs(shop_id, message, 5).catch(() => null);

            // Authoritative live payment/delivery facts for THIS shop. Grounds the
            // bot in what's actually configured (COD-only until the owner connects
            // bKash/Nagad/a courier) so it stops advertising default methods and
            // never "confirms" a payment on a shop that takes no online payment.
            const operatingContext = await require('../ai/shop-operating-context.service')
                .getOperatingContext(shop_id)
                .catch(() => '');

            const systemPrompt = intentRouter.buildSystemPrompt(
                shopKnowledge || {},
                language,
                hasImages,
                aiSettings.tone_persona || 'friendly_bd',
                relevantFaqs,
                operatingContext
            );

            // Map model_preset to preferredProvider.
            // 'standard' = Gemini flash-lite (the sustainable default).
            // 'advanced' = Gemini pro on EVERY message, which costs ~8× per reply
            // and loses money on the flat 999 BDT plan. It is therefore gated on a
            // plan entitlement no current plan grants, so setting the field by hand
            // (it is not accepted by PUT /shop/ai-settings) cannot silently invert
            // a shop's unit economics. Existing values are preserved and simply
            // resolve to 'standard' until a plan enables the entitlement.
            const modelPreset = aiSettings.model_preset || 'standard';
            const preferredProvider = (modelPreset === 'advanced' && await advancedPresetAllowed(shop_id))
                ? 'gemini-pro'
                : 'gemini-lite';

            const routerResult = await intentRouter.route({
                shopId: shop_id,
                message,
                conversationId: conversation_id,
                history: conversationHistory,
                language,
                systemPrompt,
                imageUrls,
                preferredProvider,  // ✅ NEW: Pass model preset as provider hint
                // Bug #11: pass per-shop confidence threshold so FAQ matching
                // uses the value the shop owner configured, not the global env default
                confidenceThreshold: aiSettings.confidence_threshold,
                replyContext,
            });

            const evidence = routerResult.grounding || grounding.emptyEvidence(shop_id);
            // WS-C M1 (2026-12-09 audit): a referent clarification asks WHICH
            // product instead of shipping the discussed set as cards — this is
            // the single point where evidence becomes a card carrier, so the
            // suppression lives here. The evidence and its source references
            // are untouched: the discussed set stays in next-turn context and
            // a one-word reply from the customer converges immediately.
            const clarifyReferents = routerResult.clarifyReferents === true;
            let productPresentation = null;
            let messengerPayload = { attachments: [], productCard: null };
            if (!clarifyReferents) {
                productPresentation = buildProductPresentation(evidence, {
                    message,
                    language,
                    selectedVariants: grounding.contextSelectedVariants(conversationHistory, { shopId: shop_id }),
                });
                // Card UX refinement (founder mission 2026-12-09 §3/§4): attach
                // View-details links only where the storefront authorities verify
                // (entitled + published + included + tenant-scoped). Purely
                // additive; a shop without a published storefront is untouched.
                try {
                    const { attachStorefrontDetailLinks } = require('../ai/product-experience/product-detail-links');
                    productPresentation = await attachStorefrontDetailLinks(productPresentation);
                } catch (_) { /* links are enhancement; presentation stays as built */ }
                messengerPayload = renderMessengerProductPresentation(productPresentation, language);
            }
            return {
                response: routerResult.response,
                responseCondensed: routerResult.responseCondensed || null,
                confidence: routerResult.confidence,
                sourceReferences: routerResult.sourceReferences || null,
                grounding: evidence,
                source: routerResult.source || null,
                knowledgeObservation: routerResult.knowledgeObservation,
                fallbackUsed: routerResult.fallbackUsed,
                provider: routerResult.provider || null,
                humanRequired: routerResult.humanRequired === true,
                productPresentation,
                // The Messenger adapter emits at most the one image already
                // authorized by the evidence resolver; the outbound gate checks
                // the same product and URL again before delivery. When that one
                // image qualifies as a native product card (PE-06) the adapter
                // returns it in productCard and leaves attachments empty; the
                // card rides the same normalizedMessage.product_card carrier the
                // merchant sendProductCard path uses, and the gate re-authorizes
                // its image_url before anything reaches the wire.
                attachments: messengerPayload.attachments,
                productCard: messengerPayload.productCard || null,
            };
        } catch (llmError) {
            // M06 F-02: draft regeneration must never enter the mutating keyword
            // fallback (order-session seeding / handoff escalation). Surface the
            // failure so the caller can hold the turn without side effects.
            if (options.draftOnly === true) throw llmError;
            // LLM/router unavailable — fall through to keyword matching
            console.warn('Intent router unavailable, falling back to keyword matching:', llmError.message);
        }

        // --- Keyword-based fallback (original logic) ---
        const lowerMessage = message.toLowerCase().trim();

        // Image-only messages arrive as '[image]' when the URL is unavailable.
        // Give a helpful nudge instead of falling through to a confusing default response.
        if (lowerMessage === '[image]') {
            const imgResponse = language === 'bn'
                ? '📸 ছবিটি পেয়েছি! কিন্তু এই মুহূর্তে ছবি প্রসেস করতে পারছি না। আপনি কি পণ্যের নাম বা বর্ণনা লিখে জানাবেন? যেমন: "লাল শার্টের দাম কত?"'
                : '📸 Got your image! Unfortunately I can\'t process it directly. Could you describe what you\'re looking for? e.g. "price of red shirt" or "do you have blue dress?"';
            return { response: imgResponse, confidence: 0.85 };
        }

        const orderKeywords = [
            'order', 'buy', 'purchase', 'অর্ডার', 'কিনতে', 'নিবে', 'চাই',
            'দাম', 'price', 'cost', 'কত', 'available'
        ];
        const hasOrderIntent = wordBoundaryMatches(lowerMessage, orderKeywords);

        if (hasOrderIntent && mutationsAllowed) {
            const productInfo = AIChatbotController.extractProductInfo(message, entities);
            // D-P2-01: meta_channel_id is carried from the ingestion result (it is
            // not a free variable in this scope). `startOrderSession` only SEEDS the
            // deterministic session state — it never creates an Order, edits a live
            // order, cancels, or sends to a provider. Every actual mutation and the
            // outbound send from this fallback tier are clamped by the worker's
            // effective-mode / emergency-stop gate (W2/W3), so a DRAFT/MANUAL shop
            // degrades to HELD/DRAFT/merchant review with no false business claim.
            const sessionResult = await OrderSessionService.startOrderSession({
                shop_id,
                customer_channel_id,
                platform,
                conversation_id,
                meta_channel_id: ingestionResult.meta_channel_id ?? null,
                customer_id: ingestionResult.customer_id ?? null,
                initial_message: message,
                entities,
                product_info: productInfo
            });
            return { response: sessionResult.prompt, confidence: 0.75 };
        }

        const greetings = [
            'hello', 'hi', 'hey', 'হ্যালো', 'স্বাগতম', 'আসসালামু আলাইকুম',
            'good morning', 'good evening', 'সুপ্রভাত', 'শুভ সকাল'
        ];
        const hasGreeting = wordBoundaryMatches(lowerMessage, greetings);

        if (hasGreeting) {
            return { response: AIChatbotController.generateGreetingResponse(language, aiSettings), confidence: 0.90 };
        }

        // --- Check for order modification/return intents ---
        const modificationIntents = AIChatbotController.detectModificationIntents(message);
        if (modificationIntents.detected) {
            await AIChatbotController.escalateToHumanAgent({
                shop_id,
                conversation_id,
                customer_channel_id,
                platform,
                message,
                intent: modificationIntents.intent,
                reason: modificationIntents.reason,
                customer_info: ingestionResult.sender_info
            });
            
            return { 
                response: AIChatbotController.generateEscalationMessage(language, modificationIntents.intent), 
                confidence: 0.95 
            };
        }

        const helpKeywords = [
            'help', 'support', 'সাহায্য', 'তথ্য', 'information', 'details',
            'how to', 'কিভাবে', 'where', 'কোথা', 'contact', 'যোগাযোগ'
        ];
        const hasHelpIntent = helpKeywords.some(keyword => lowerMessage.includes(keyword));

        if (hasHelpIntent) {
            return { response: AIChatbotController.generateHelpResponse(language, aiSettings), confidence: 0.80 };
        }

        return { response: AIChatbotController.generateDefaultResponse(language, aiSettings), confidence: 0.30 };
    }

    /**
     * H3: Build a verification request sent back to the customer when confidence < threshold.
     * Asks the customer to rephrase instead of proceeding with uncertain order logic.
     */
    static buildVerificationRequest(language, originalMessage) {
        const responses = {
            bn: '🤔 আমি আপনার বার্তাটি সঠিকভাবে বুঝতে পারিনি। আপনি কি একটু সহজভাবে বলবেন?\n\nযেমন: "পণ্যের নাম অর্ডার করতে চাই" বা "দাম জানতে চাই"।',
            en: "🤔 I'm not quite sure I understood your message. Could you rephrase it?\n\nFor example: \"I want to order [product name]\" or \"What is the price of [product]?\"",
            mixed: '🤔 আমি বুঝতে পারিনি। I\'m not sure I understood.\n\nআপনার প্রশ্নটি আরেকবার বলুন? Could you rephrase your message?\n\nযেমন / e.g.: "অর্ডার করতে চাই" / "I want to order"'
        };
        return responses[language] || responses['mixed'];
    }

    /**
     * Extract product information from message
     */
    static extractProductInfo(message, entities) {
        const productInfo = {
            name: null,
            price: null,
            quantity: 1,
            variant: null
        };

        // Try to extract product name
        const productKeywords = ['dress', 'shirt', 'panjabi', 'saree', 'kameez', 'ড্রেস', 'শার্ট', 'পাঞ্জাবি'];
        for (const keyword of productKeywords) {
            if (message.toLowerCase().includes(keyword)) {
                productInfo.name = keyword;
                break;
            }
        }

        // Extract price from entities
        if (entities.prices && entities.prices.length > 0) {
            const priceStr = entities.prices[0].replace(/[৳,]/g, '');
            const price = parseInt(priceStr);
            if (!isNaN(price) && price > 0) {
                productInfo.price = price;
            }
        }

        // Extract quantity
        const quantityRegex = /(\d+)\s*(?:piece|pc|টা|টি|টি)/i;
        const quantityMatch = message.match(quantityRegex);
        if (quantityMatch) {
            productInfo.quantity = parseInt(quantityMatch[1]);
        }

        return productInfo.name || productInfo.price ? productInfo : null;
    }

    /**
     * Generate greeting response
     */
    static generateGreetingResponse(language, aiSettings) {
        const responses = {
            'bn': '👋 স্বাগতম! আমি আপনার সাহায্য করতে পেরে খুশি। আপনি কি অর্ডার করতে চান, নাকি অন্য কোনো তথ্য জানতে চান?',
            'en': '👋 Welcome! I\'m happy to help you. Would you like to place an order, or do you need some information?',
            'mixed': '👋 স্বাগতম! Welcome! আমি আপনার সাহায্য করতে পেরে খুশি। I\'m here to help! অর্ডার করতে চান? Want to order?'
        };

        return responses[language] || responses['mixed'];
    }

    /**
     * Generate help response
     */
    static generateHelpResponse(language, aiSettings) {
        const responses = {
            'bn': '🤝 আমি আপনাকে সাহায্য করতে পারি:\n• পণ্য অর্ডার করতে\n• পণ্যের তথ্য জানতে\n• ডেলিভারি সম্পর্কে জানতে\n• পেমেন্ট পদ্ধতি জানতে\n\nআপনি কি জানতে চান?',
            'en': '🤝 I can help you with:\n• Placing orders\n• Product information\n• Delivery details\n• Payment methods\n\nWhat would you like to know?',
            'mixed': '🤝 আমি আপনাকে সাহায্য করতে পারি: I can help you with:\n• পণ্য অর্ডার Placing orders\n• পণ্যের তথ্য Product info\n• ডেলিভারি Delivery\n• পেমেন্ট Payment\n\nকি জানতে চান? What do you need?'
        };

        return responses[language] || responses['mixed'];
    }

    /**
     * Generate default response
     */
    static generateDefaultResponse(language, aiSettings) {
        const responses = {
            'bn': 'আমি বুঝতে পারিনি। আপনি কি পণ্য অর্ডার করতে চান, নাকি অন্য কোনো সাহায্য লাগবে?',
            'en': 'I didn\'t understand. Would you like to place an order, or do you need some help?',
            'mixed': 'আমি বুঝতে পারিনি। I didn\'t quite understand. অর্ডার করতে চান? Want to order? নাকি সাহায্য লাগবে? Or need help?'
        };

        return responses[language] || responses['mixed'];
    }

    /**
     * Get conversation context
     */
    static async getConversationContext(req, res) {
        try {
            const { conversation_id } = req.params;
            const { include_history = 'true' } = req.query;

            const context = await ConversationStateService.getConversationContext(
                conversation_id,
                include_history === 'true'
            );

            res.json({
                success: true,
                data: context
            });

        } catch (error) {
            console.error('Get conversation context error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to get conversation context'
            });
        }
    }

    /**
     * Mark conversation for human handoff
     */
    /**
     * Detect order modification/return intents
     */
    static detectModificationIntents(message) {
        const lowerMessage = message.toLowerCase().trim();
        
        const modificationPatterns = {
            'order_modification': [
                'change', 'modify', 'update', 'edit', 'পরিবর্তন', 'পরিবর্তন করো',
                'address change', 'change address', 'ঠিকানা পরিবর্তন',
                'phone change', 'change phone', 'ফোন পরিবর্তন'
            ],
            'return_request': [
                'return', 'refund', 'cancel', 'ফেরত', 'বাতিল', 'ফেরত চাই',
                'send back', 'take back', 'ফেরত পাঠাতে'
            ],
            'complaint': [
                'complaint', 'problem', 'issue', 'wrong', 'defective', 'অভিযোগ',
                'wrong product', 'defective product', 'ভুল পণ্য', 'ত্রুটিপূর্ণ পণ্য'
            ],
            'delay_inquiry': [
                'delay', 'late', 'when', 'status', 'দেরি', 'কবে', 'কখন',
                'delivery status', 'order status', 'ডেলিভারি স্ট্যাটাস'
            ]
        };

        for (const [intent, keywords] of Object.entries(modificationPatterns)) {
            if (keywords.some(keyword => lowerMessage.includes(keyword))) {
                return {
                    detected: true,
                    intent,
                    reason: `Customer wants to ${intent.replace('_', ' ')}`
                };
            }
        }

        return { detected: false };
    }

    /**
     * Escalate to human agent
     */
    static async escalateToHumanAgent(escalationData) {
        const logger = createLogger();

        try {
            // D-P2-03: the live HITL escalation model records the durable handoff on
            // the Conversation itself (status=needs_human + the canonical hitl flag +
            // a [HANDOFF] business message) through the shared ConversationStateService
            // — the SAME artifact the sentiment / low-confidence worker paths write.
            // The previous SupportTicket.create minted a row without the required
            // ticket_number / tenant_id / customer_id columns, threw a notNull
            // violation, and — because it was awaited BEFORE markForHumanHandoff —
            // blocked the durable record entirely, so the customer was promised
            // contact with no handoff ever created. A SupportTicket table is not the
            // escalation artifact in this system; the HITL conversation flag is.
            const result = await ConversationStateService.markForHumanHandoff(
                escalationData.conversation_id,
                escalationData.reason,
                {
                    intent: escalationData.intent,
                    customer_channel_id: escalationData.customer_channel_id,
                    platform: escalationData.platform,
                    source: 'keyword_fallback',
                    escalated_at: new Date().toISOString(),
                    ai_detected_intent: escalationData.intent,
                }
            );

            logger.info('Escalated to human agent', {
                shopId: escalationData.shop_id,
                conversationId: escalationData.conversation_id,
                intent: escalationData.intent,
            });

            return result;

        } catch (error) {
            // Fail closed: if the durable handoff cannot be recorded the worker
            // degrades to a generic reply — it must NEVER deliver a "a representative
            // will contact you" promise with no handoff behind it.
            logger.error('Failed to escalate to human agent', {
                error: error.message,
                escalationData,
            });
            throw error;
        }
    }

    /**
     * Generate escalation message
     */
    static generateEscalationMessage(language, intent) {
        const messages = {
            'order_modification': {
                bn: 'আপনার অর্ডার পরিবর্তনের অনুরোধ পেয়েছে। অনুগ্রহ করে অপেক্ষা করুন, আমাদের একজন প্রতিনিধি শীঘ্রই আপনার সাথে যোগাযোগ করবেন।',
                en: 'Your order modification request has been received. Please wait, one of our representatives will contact you shortly.'
            },
            'return_request': {
                bn: 'আপনার ফেরতের অনুরোধ পেয়েছে। অনুগ্রহ করে অপেক্ষা করুন, আমাদের একজন প্রতিনিধি শীঘ্রই আপনার সাথে যোগাযোগ করবেন।',
                en: 'Your return request has been received. Please wait, one of our representatives will contact you shortly.'
            },
            'complaint': {
                bn: 'আপনার অভিযোগ পেয়েছে। অনুগ্রহ করে অপেক্ষা করুন, আমাদের একজন প্রতিনিধি শীঘ্রই আপনার সাথে যোগাযোগ করবেন।',
                en: 'Your complaint has been received. Please wait, one of our representatives will contact you shortly.'
            },
            'delay_inquiry': {
                bn: 'আপনার অনুসন্ধান পেয়েছে। অনুগ্রহ করে অপেক্ষা করুন, আমাদের একজন প্রতিনিধি শীঘ্রই আপনার সাথে যোগাযোগ করবেন।',
                en: 'Your inquiry has been received. Please wait, one of our representatives will contact you shortly.'
            }
        };

        const messageSet = messages[intent] || messages['order_modification'];
        return messageSet[language] || messageSet['en'];
    }

    /**
     * Handle self-MFS payment confirmation
     */
    static async handleSelfMfsPayment(req, res) {
        try {
            const errors = validationResult(req);
            if (!errors.isEmpty()) {
                return res.status(400).json({
                    success: false,
                    errors: errors.array()
                });
            }

            const { conversation_id } = req.params;
            const { transaction_id, customer_message, screenshot_url } = req.body;

            // Get active order session
            const session = await OrderSessionService.getActiveSession(
                req.user?.shopId,
                req.body.customer_channel_id,
                req.body.meta_channel_id || null,
                req.body.customer_id || null,
            );
            
            if (!session || session.status !== 'ACTIVE') {
                return res.status(404).json({
                    success: false,
                    error: 'No active order session found'
                });
            }

            // Handle self-MFS payment
            await OrderSessionService.handleSelfMfsPayment(session, {
                transactionId: transaction_id,
                message: customer_message,
                screenshotUrl: screenshot_url
            });

            res.json({
                success: true,
                message: 'Payment confirmation sent to shop owner'
            });

        } catch (error) {
            console.error('Self-MFS payment handling error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to process payment confirmation'
            });
        }
    }

    static async markForHumanHandoff(req, res) {
        try {
            const errors = validationResult(req);
            if (!errors.isEmpty()) {
                return res.status(400).json({
                    success: false,
                    errors: errors.array()
                });
            }

            const { conversation_id } = req.params;
            const { reason, metadata = {} } = req.body;

            const result = await ConversationStateService.markForHumanHandoff(
                conversation_id,
                reason,
                metadata
            );

            res.json({
                success: true,
                data: result
            });

        } catch (error) {
            console.error('Mark handoff error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to mark for handoff'
            });
        }
    }
}

module.exports = AIChatbotController;
