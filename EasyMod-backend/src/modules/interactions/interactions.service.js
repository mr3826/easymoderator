'use strict';

/**
 * Interactions service (Pilot+ P+02) — server-side structured customer
 * choices. Channel-neutral kernel; the Messenger adapter (quick replies) and
 * the future storefront adapter both only serialize/dispatch this contract.
 *
 * Security model (docs/pilot-plus-v1/03 §4.2 / 05 T1-T5):
 *   - the payload is an opaque reference; the ROW is the authority;
 *   - resolve re-loads and re-checks: shop, customer channel, meta channel,
 *     conversation, option membership, expiry, live status, bound business
 *     context version — any mismatch rejects with no side effect;
 *   - single execution via conditional status CAS (SENT -> EXECUTING),
 *     the same fence style as draft approve; expiry self-heals any row stranded
 *     in EXECUTING by a crash (resolve rejects expired rows),
 *   - every operation re-enters the EXISTING typed-equivalent code path
 *     (step machine, gated cancel, handoff) — a tap can never bypass reply
 *     mode, the Action Gate, material revalidation, consent or policy.
 */

const crypto = require('crypto');
const { Op } = require('sequelize');
const { sequelize } = require('../../utils/database/database-setup');
const { createLogger } = require('../../utils/structured-logger');
const metrics = require('../pilot-features/pilot-metrics');
const contract = require('./interaction.contract');
const { buildPayload, parsePayload, optionsForKind, isSelectOperation, KINDS, OPERATIONS, TTL_MS } = contract;

const logger = createLogger('Interactions');

const Interaction = () => require('./interaction.entity');

/**
 * B6-3 (verify-A3 E1): a row can only sit in EXECUTING while a live handler
 * runs between the CAS claim and the CONSUMED write. That segment is bounded by
 * the dispatch body itself: catalog/session re-reads, one step-machine call and
 * at most one handoff notification — all seconds-scale, and every failure path
 * in resolveInteraction already rolls the claim back to SENT. A row still
 * EXECUTING far past that window is therefore a crashed-worker artifact, not
 * work in progress. 5 minutes is >100× the worst realistic dispatch and still
 * far inside every kind's TTL, so the reclaim can never expire a live handler's
 * row: the in-flight claim's own updated_at refresh at CAS time keeps it well
 * inside the grace window.
 */
const STRANDED_EXECUTING_GRACE_MS = 5 * 60 * 1000;

const nowIso = () => new Date().toISOString();
const asString = (v) => (v === null || v === undefined ? null : String(v));

/**
 * Create (or replace) a live proposal of one kind per conversation PER
 * CUSTOMER CHANNEL (B6-1 / verify-A3 a3c15 Gap-2): the supersession key and the
 * unique partial index are (conversation_id, customer_channel_id, kind), so a
 * different PSID sharing one conversation row space can never silently void
 * another customer's live proposal. Migration 20261130_002 carries the index.
 * `session` (optional) is the loaded OrderSession row the proposal binds to;
 * `contextVersion` pins the business state (step + confirmed summary hash).
 *
 * Batch 1b — `options` (catalog rows) is ONLY consulted for
 * KINDS.PRODUCT_SELECTION: slots as DATA [{product_id?, variant_id?,
 * quantity?, title, option_id?}], each bound id validated to belong to `shopId`
 * (cross-tenant ids reject the whole proposal — the payload itself stays
 * zero-authority `p1:<row-uuid>:select:N`; dispatch re-loads the row and the
 * live catalog before anything). All other kinds ignore `options` and behave
 * byte-identically to the pre-Batch-1b path.
 */
async function createProposal({
    shopId,
    customerId = null,
    customerChannelId,
    metaChannelId = null,
    conversationId,
    kind,
    language = 'bn',
    session = null,
    contextVersion = null,
    createdBy = 'worker',
    options: catalogRows = null,
    // §9: CHECKOUT_DECISION renders Continue/Edit/Cancel when the bound session
    // is an INCOMPLETE checkout (confirmEligible=false), and the legacy
    // Review/Change/Cancel/Confirm at the verified summary (default true).
    confirmEligible = true,
}) {
    if (!shopId || !conversationId || !customerChannelId || !KINDS[kind]) {
        return null;
    }
    if (!contract.KIND_OPERATIONS[kind]) return null;

    let options;
    let catalogBinding = null;
    if (kind === KINDS.PRODUCT_SELECTION) {
        const built = await buildCatalogSelectionOptions({
            shopId, language: language === 'en' ? 'en' : 'bn', rows: catalogRows,
        });
        if (!built) return null;
        options = built.options;
        catalogBinding = built.binding;
    } else {
        options = optionsForKind(kind, language === 'en' ? 'en' : 'bn', {
            boundSession: Boolean(session),
            confirmEligible,
        });
    }
    if (options.length === 0) return null;

    const Model = Interaction();
    const ttl = TTL_MS[kind] || TTL_MS.CLARIFY_NEEDS;
    const expiresAt = new Date(Date.now() + ttl);

    // Binding: a session-bound row keeps the existing semantics. A sessionless
    // PRODUCT_SELECTION row instead records a catalog-offer version so the
    // stale-tap path has an evidence anchor (§2.2), bound to its primary
    // product entity. Legacy kinds keep their exact pre-Batch-1b columns.
    let boundEntityType = session ? 'order_session' : null;
    let boundEntityId = session ? String(session.id) : null;
    let boundContextVersion = kind === KINDS.PRODUCT_SELECTION && session
        ? (contextVersion || contextVersionFor(session))
        : (session ? (contextVersion || String(session.current_step)) : null);
    if (!session && kind === KINDS.PRODUCT_SELECTION && catalogBinding) {
        boundEntityType = catalogBinding.type;
        boundEntityId = catalogBinding.id;
        boundContextVersion = catalogBinding.offerVersion;
    }

    return sequelize.transaction(async (t) => {
        // B6-3 (verify-A3 E1): the live unique index includes EXECUTING, but
        // supersession (and the resolve-time self-heal) only touch a row when
        // someone taps it. A worker that died between the CAS claim and the
        // CONSUMED write would therefore wedge this (conversation, channel,
        // kind) forever and every later createProposal would collide on the
        // unique index. Reclaim only rows stale beyond the handler-bounding
        // grace window, with a single conditional UPDATE — a live handler
        // holding the row (recent updated_at, or racing to CONSUMED) is matched
        // 0 rows / locked out, so this cannot expire work in progress.
        const [reclaimed] = await Model.update(
            { status: 'EXPIRED', updated_at: nowIso() },
            {
                where: {
                    conversation_id: conversationId,
                    customer_channel_id: String(customerChannelId),
                    kind,
                    status: 'EXECUTING',
                    updated_at: { [Op.lt]: new Date(Date.now() - STRANDED_EXECUTING_GRACE_MS) },
                },
                transaction: t,
            },
        );
        if (reclaimed > 0) {
            metrics.increment('interaction.stranded_reclaimed');
            logger.warn('INTERACTION_STRANDED_RECLAIM', {
                conversationId: String(conversationId),
                customerChannelId: String(customerChannelId),
                kind,
                reclaimed,
                graceMs: STRANDED_EXECUTING_GRACE_MS,
            });
        }

        // Supersede any live sibling of the same kind in this conversation for
        // THIS customer channel only (B6-1: never another PSID's proposal).
        await Model.update(
            { status: 'SUPERSEDED', updated_at: nowIso() },
            {
                where: {
                    conversation_id: conversationId,
                    customer_channel_id: String(customerChannelId),
                    kind,
                    status: ['GENERATED', 'SENT'],
                },
                transaction: t,
            },
        );
        const row = await Model.create({
            shop_id: shopId,
            customer_id: customerId,
            customer_channel_id: String(customerChannelId),
            meta_channel_id: metaChannelId || null,
            conversation_id: conversationId,
            kind,
            bound_entity_type: boundEntityType,
            bound_entity_id: boundEntityId,
            bound_context_version: boundContextVersion,
            allowed_operation_ids: contract.KIND_OPERATIONS[kind],
            options,
            language: language === 'en' ? 'en' : 'bn',
            status: 'GENERATED',
            expires_at: expiresAt,
            created_by: createdBy,
        }, { transaction: t });
        metrics.increment('interaction.generated');
        return {
            interactionId: row.id,
            kind,
            expiresAt,
            options: options.map((o) => ({ ...o, payload: buildPayload(row.id, o.option_id) })),
        };
    });
}

/**
 * Render + tenant-validate PRODUCT_SELECTION slot data (contract 03 §2.1.1).
 * Every product_id must resolve to a live (active, not soft-deleted) product of
 * THIS shop; every variant_id must belong to its slot's product. A single
 * foreign/unknown id rejects the whole proposal — options never leave this
 * service unvalidated, and the LLM/card layer can never author an operation id
 * or smuggle a cross-tenant row.
 */
async function buildCatalogSelectionOptions({ shopId, language, rows }) {
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const options = optionsForKind(KINDS.PRODUCT_SELECTION, language, { rows });
    if (options.length === 0 || !contract.validateOptions(options)) return null;

    const productIds = [...new Set(options.map((o) => o.product_id).filter(Boolean))];
    if (!productIds.length) return null; // a selection row must bind catalog data
    const Product = require('../product/product.entity');
    const liveProducts = await Product.findAll({
        where: { id: { [Op.in]: productIds }, shop_id: shopId, is_active: true },
        attributes: ['id', 'price', 'quantity', 'track_quantity', 'name', 'name_bn'],
    }).catch(() => null);
    if (!liveProducts) return null;
    const byId = new Map(liveProducts.map((p) => [String(p.id), p]));
    if (options.some((o) => (o.product_id && !byId.has(String(o.product_id))))) {
        metrics.increment('interaction.rejected');
        logger.warn('product_selection_foreign_option_rejected', { shopId: String(shopId) });
        return null;
    }

    const variantIds = [...new Set(options.map((o) => o.variant_id).filter(Boolean))];
    if (variantIds.length) {
        const ProductVariant = require('../product/product-variant.entity');
        const variants = await ProductVariant.findAll({
            where: { id: { [Op.in]: variantIds }, is_active: true },
            attributes: ['id', 'product_id'],
        }).catch(() => null);
        if (!variants) return null;
        const variantById = new Map(variants.map((v) => [String(v.id), v]));
        const bad = options.some((o) => o.variant_id && (
            !variantById.has(String(o.variant_id))
            || String(variantById.get(String(o.variant_id)).product_id) !== String(o.product_id)
        ));
        if (bad) {
            metrics.increment('interaction.rejected');
            logger.warn('product_selection_foreign_variant_rejected', { shopId: String(shopId) });
            return null;
        }
    }

    const binding = options.find((o) => o.product_id);
    // Batch 3 (B3/founder §9): the VARIANT SET is part of the offer. Slots that
    // carry variant_id fold the sorted ids into their product's digest part, so
    // adding/removing a sellable combination changes bound_context_version.
    // Slots without variant ids keep the EXACT pre-Batch-3 part string — the
    // deployed product-only digests are byte-stable (A3).
    const variantIdsByProduct = new Map();
    for (const o of options) {
        if (!o?.product_id || !o?.variant_id) continue;
        const key = String(o.product_id);
        if (!variantIdsByProduct.has(key)) variantIdsByProduct.set(key, new Set());
        variantIdsByProduct.get(key).add(String(o.variant_id));
    }
    return {
        options,
        binding: {
            type: binding.variant_id ? 'variant' : 'product',
            id: String(binding.variant_id || binding.product_id),
            // Catalog-offer revision (§2.2): sorted ids+prices+stock digest so
            // a re-price/re-stock is evidence the offer went stale at tap time.
            offerVersion: catalogOfferVersion(options.map((o) => o.product_id)
                .filter(Boolean)
                .filter((id, idx, arr) => arr.indexOf(id) === idx)
                .sort()
                .map((id) => {
                    const p = byId.get(String(id));
                    const base = `${id}:${p.price ?? ''}:${p.track_quantity === true ? p.quantity : 'u'}`;
                    const vids = variantIdsByProduct.get(String(id));
                    return vids && vids.size ? `${base}#${[...vids].sort().join('+')}` : base;
                })),
        },
    };
}

function catalogOfferVersion(sortedParts) {
    return `cat:v1:${crypto.createHash('sha256').update(sortedParts.join('|')).digest('hex').slice(0, 32)}`;
}

/** Mark a proposal delivered with its carrier message (GENERATED -> SENT). */
async function markSent(interactionId) {
    const Model = Interaction();
    const [updated] = await Model.update(
        { status: 'SENT', updated_at: nowIso() },
        { where: { id: interactionId, status: 'GENERATED' } },
    );
    return updated > 0;
}

function contextVersionFor(session) {
    const step = session.current_step || '';
    const hash = (session.step_data && session.step_data.confirmed_summary_hash) || '';
    return `${step}:${hash}`;
}

/**
 * Render the payload that a send may attach (Messenger adapter). The send
 * itself goes through the normal policy chain — this only serializes.
 */
async function renderQuickReplies(interactionId) {
    const Model = Interaction();
    const row = await Model.findByPk(interactionId);
    if (!row || !contract.LIVE_STATUSES.includes(row.status)) return null;
    if (new Date(row.expires_at) <= new Date()) return null;
    const language = row.language === 'en' ? 'en' : 'bn';
    const quick_replies = (row.options || []).map((o) => ({
        title: o.title,
        content_type: 'text',
        payload: buildPayload(row.id, o.option_id),
    }));
    const textFallback = (row.options || [])
        .map((o, i) => `${i + 1}) ${o.title}`)
        .join('\n');
    return { interactionId: row.id, quick_replies, textFallback, language };
}

function reject(code, reason) {
    metrics.increment('interaction.rejected');
    logger.info('interaction_rejected', { code, reason });
    return { resolved: false, code, reason };
}

/**
 * The single authoritative resolver. ctx must carry scope from the VERIFIED
 * session/webhook context (never from the payload).
 */
async function resolveInteraction({
    payload,
    shopId,
    customerChannelId,
    metaChannelId = null,
    conversationId,
    conversation = null,
    mutationsAllowed = false,
    platform = 'facebook',
    recipientId = null,
    turnId = null,
    turnStartedAt = null,
    traceId = null,
}) {
    const parsed = parsePayload(payload);
    if (!parsed) return reject('INTERACTION_PAYLOAD_INVALID', 'payload is not a registered interaction');
    const { interactionId, optionId } = parsed;

    const Model = Interaction();
    const row = await Model.findByPk(interactionId);
    if (!row) return reject('INTERACTION_UNKNOWN', 'unknown interaction');

    // Scope — every dimension must match the verified inbound context.
    if (asString(row.shop_id) !== asString(shopId)) return reject('INTERACTION_SCOPE_SHOP', 'shop mismatch');
    if (asString(row.conversation_id) !== asString(conversationId)) return reject('INTERACTION_SCOPE_CONVERSATION', 'conversation mismatch');
    if (asString(row.customer_channel_id) !== asString(customerChannelId)) return reject('INTERACTION_SCOPE_CUSTOMER', 'customer mismatch');
    if (asString(row.meta_channel_id || null) !== asString(metaChannelId || null)) return reject('INTERACTION_SCOPE_CHANNEL', 'page/channel mismatch');
    if (!(row.options || []).some((o) => o.option_id === optionId)) return reject('INTERACTION_OPTION_UNKNOWN', 'option not offered');
    if (new Date(row.expires_at) <= new Date()) {
        await Model.update({ status: 'EXPIRED', updated_at: nowIso() }, { where: { id: row.id, status: contract.LIVE_STATUSES }}).catch(() => {});
        return reject('INTERACTION_EXPIRED', 'choice expired');
    }
    if (row.status === 'GENERATED') return reject('INTERACTION_NOT_SENT', 'choice has not been delivered');
    if (row.status !== 'SENT') return reject('INTERACTION_ALREADY_HANDLED', 'already handled');

    // Bound business state must still be the exact thing the customer saw.
    if (row.bound_entity_type === 'order_session') {
        const OrderSessionService = require('../order/order-session-standalone.service');
        const session = await OrderSessionService.getSessionForInteraction(row.bound_entity_id, row.shop_id);
        if (!session || !['ACTIVE', 'SUSPENDED'].includes(session.status)) {
            return reject('INTERACTION_STALE_CONTEXT', 'bound session no longer live');
        }
        if (asString(session.id) !== asString(row.bound_entity_id)) return reject('INTERACTION_SCOPE_SESSION', 'session mismatch');
        // A paused (SUSPENDED) session must not silently accept a CONFIRM:
        // the step machine only executes ACTIVE sessions, so a confirm tap on
        // a paused cart is honestly rejected as stale context (never a
        // confusing rollback) — the resume proposal is the correct path.
        if (session.status !== 'ACTIVE' && optionId === 'checkout.confirm') {
            return reject('INTERACTION_STALE_CONTEXT', 'checkout is paused — resume first');
        }
        if (row.bound_context_version && contextVersionFor(session) !== row.bound_context_version) {
            return reject('INTERACTION_STALE_CONTEXT', 'order state changed — fresh confirmation required');
        }
    }

    // Exactly-once claim: delivered SENT -> EXECUTING.
    const [claimed] = await Model.update(
        { status: 'EXECUTING', resolution: { option_id: optionId, claimed_at: nowIso() }, updated_at: nowIso() },
        { where: { id: row.id, status: 'SENT' }, returning: false },
    );
    if (!claimed) {
        // Replayed tap (double webhook / second click): no-op, no side effect.
        return reject('INTERACTION_ALREADY_HANDLED', 'already handled');
    }

    // The worker checks this flag before looking up a choice, but that result
    // can become stale while the proposal is being loaded and claimed. Re-read
    // it at the authoritative dispatch boundary so a concurrent rollback does
    // not execute an already in-flight choice.
    let choicesEnabled = false;
    try {
        const PilotFeatures = require('../pilot-features/pilot-features.service');
        choicesEnabled = await PilotFeatures.isInteractionChoicesEnabled(shopId);
    } catch (_) {
        choicesEnabled = false;
    }
    if (!choicesEnabled) {
        await Model.update(
            { status: 'SENT', resolution: null, updated_at: nowIso() },
            { where: { id: row.id, status: 'EXECUTING' } },
        ).catch(() => {});
        return reject('INTERACTION_CHOICES_DISABLED', 'interaction choices disabled');
    }

    try {
        const outcome = await dispatch({
            row, optionId, shopId, conversation, conversationId,
            customerChannelId, metaChannelId, mutationsAllowed,
            platform, recipientId, turnId, turnStartedAt, traceId,
        });
        await Model.update(
            { status: 'CONSUMED', resolution: { option_id: optionId, outcome: outcome.meta || null, resolved_at: nowIso() }, updated_at: nowIso() },
            { where: { id: row.id } },
        );
        metrics.increment('interaction.consumed');
        return { resolved: true, response: outcome.response, meta: { interaction: row.kind, option: optionId, ...(outcome.meta || {}) } };
    } catch (error) {
        // Handler failure must not strand the row in EXECUTING forever:
        // roll it back to live so the customer may retry or type instead.
        await Model.update({ status: 'SENT', updated_at: nowIso() }, { where: { id: row.id, status: 'EXECUTING' } }).catch(() => {});
        metrics.increment('interaction.dispatch_failed');
        logger.error('interaction_dispatch_failed', error, { interactionId: row.id, optionId });
        return reject('INTERACTION_EXECUTION_FAILED', error.message);
    }
}

// Exactly-once note: the conditional GENERATED|SENT -> EXECUTING update above
// is the true fence (same pattern as draft approve); no pessimistic lock.

// ─── Operations: canonical typed-equivalents, existing authorities only ──────
async function dispatch({
    row, optionId, shopId, conversation, conversationId,
    customerChannelId, metaChannelId, mutationsAllowed,
    platform, recipientId, turnId, turnStartedAt, traceId,
}) {
    const OrderSessionService = require('../order/order-session-standalone.service');
    const language = row.language === 'en' ? 'en' : 'bn';
    const pick = (bn, en) => (language === 'en' ? en : bn);

    switch (optionId) {
        case 'delivery.info': {
            const zones = await OrderSessionService.getShopDeliveryZones(shopId);
            return { response: OrderSessionService.buildDeliveryZonePrompt(zones, language) };
        }
        case 'support.human': {
            const { escalateToHuman } = require('../conversation/human-handoff.service');
            await escalateToHuman({
                conversation, shopId, conversationId, turnId, turnStartedAt,
                platform, recipientId: recipientId || customerChannelId,
                channel: 'messenger', reason: 'customer_choice_support',
            });
            return {
                response: pick(
                    'আমাদের টিম শীঘ্রই উত্তর দেবে। 🙏',
                    'A team member will reply as soon as possible. 🙏',
                ),
                meta: { handoff: true },
            };
        }
        case 'checkout.review': {
            const session = await OrderSessionService.getSessionForInteraction(row.bound_entity_id, shopId);
            if (!session) return { response: pick('এই অর্ডারটি আর সক্রিয় নেই।', 'This order is no longer active.') };
            return { response: OrderSessionService.generateOrderSummary(session, session.step_data || {}, language) };
        }
        case 'checkout.change': {
            // Mirrors the typed path: edits are free text recognized by the
            // machine (detectCartEdit); we prompt for it, changing nothing.
            return {
                response: pick(
                    'কী পরিবর্তন করতে চান লিখে পাঠান — যেমন “প্রথমটা বাদ দিন” বা “সংখ্যা ২ করুন”।',
                    'Tell me what to change — for example “remove the first one” or “make quantity 2”.',
                ),
            };
        }
        case 'checkout.cancel': {
            // Exact typed-cancel equivalent: goes through the gated session
            // cancel (Action Gate + conditional state) with the SAME
            // mutationsAllowed context a typed cancel receives.
            try {
                await OrderSessionService.cancelSession(row.bound_entity_id, shopId, {
                    conversationId, traceId, mutationsAllowed,
                });
                return { response: pick('অর্ডারটি বাতিল করা হলো।', 'Your order has been cancelled.'), meta: { cancelled: true } };
            } catch (_) {
                return {
                    response: pick('অর্ডারটি নিরাপদে বাতিল করা যায়নি — আমাদের টিম দেখবে।', 'Could not cancel safely — our team will check.'),
                    meta: { cancel_failed: true },
                };
            }
        }
        case 'checkout.continue': {
            // §9 Continue ≠ Confirm: advances an INCOMPLETE checkout by feeding
            // the canonical typed equivalent ("done") to the EXISTING machine —
            // no new authority, no order creation. The row's context version
            // already pins the step; re-check it here so a tap can never feed
            // "done" into a capture step (where it would be stored as a name).
            const session = await OrderSessionService.getSessionForInteraction(row.bound_entity_id, shopId);
            if (!session || session.current_step !== 'ADD_MORE') {
                return { response: pick(
                    'এই ধাপে এখন চালিয়ে যাওয়ার মতো কিছু নেই — বলুন কী করতে চান।',
                    'There is nothing to continue at this step — tell me what you would like to do.',
                ) };
            }
            const step = await OrderSessionService.processStep(
                row.bound_entity_id, shopId, 'done', null,
                { mutationsAllowed, conversationId, traceId },
            );
            return { response: step.prompt, meta: { continued: true, step: step.current_step } };
        }
        case 'checkout.add_more': {
            // interaction/1.1.0: "add another product" at an INCOMPLETE checkout.
            // Mirrors continue exactly — feeds the canonical typed bare-add
            // ("add", accepted by isBareAddWord) to the EXISTING machine, which
            // enters ADDING_PRODUCT while retaining the cart. No new authority,
            // no order path. Step re-checked here so a stale tap can never feed
            // "add" into a capture step.
            const session = await OrderSessionService.getSessionForInteraction(row.bound_entity_id, shopId);
            if (!session || session.current_step !== 'ADD_MORE') {
                return { response: pick(
                    'এই ধাপে এখন নতুন পণ্য যোগ করার মতো কিছু নেই — বলুন কী করতে চান।',
                    'There is nothing to add at this step — tell me what you would like to do.',
                ) };
            }
            const step = await OrderSessionService.processStep(
                row.bound_entity_id, shopId, 'add', null,
                { mutationsAllowed, conversationId, traceId },
            );
            return { response: step.prompt, meta: { add_more: true, step: step.current_step } };
        }
        case 'checkout.confirm': {
            const step = await OrderSessionService.processStep(
                row.bound_entity_id, shopId, 'confirm', null,
                { mutationsAllowed, conversationId, traceId },
            );
            return { response: step.prompt, meta: { completed: !!step.completed, mutation_blocked: !!step.mutation_blocked, order: step.order || null } };
        }
        case 'support.wait': {
            return { response: pick('ধন্যবাদ! আমরা আপনার বার্তার অপেক্ষায় আছি।', 'Thank you — we are here. A team member will take over soon.') };
        }
        case 'support.continue': {
            if (row.bound_entity_type === 'order_session' && row.bound_entity_id) {
                const r = await OrderSessionService.resumeSession(row.bound_entity_id, shopId, { conversationId }).catch(() => ({ resumed: false }));
                if (r?.resumed) return { response: r.prompt, meta: { resumed_step: r.current_step, session_id: row.bound_entity_id } };
            }
            return { response: pick('বলুন, কীভাবে সাহায্য করতে পারি?', 'Sure — how can I help?') };
        }
        case 'checkout.resume': {
            let r = await OrderSessionService.resumeSession(row.bound_entity_id, shopId, { conversationId });
            if (!r?.resumed) {
                // Mission §5: after an informational QUESTION the session is
                // still ACTIVE (P+04 defer, never suspend) — restore the
                // awaiting marker honestly instead of falsely reporting the
                // order as gone.
                r = await OrderSessionService.resumeAwaitingStep(row.bound_entity_id, shopId, { conversationId });
            }
            if (!r?.resumed) {
                return { response: pick('আপনার অর্ডারটি আর সক্রিয় নেই — নতুন করে শুরু করি?', 'Your order is no longer active — shall we start again?') };
            }
            return { response: r.prompt, meta: { resumed_step: r.current_step, session_id: row.bound_entity_id } };
        }
        case 'checkout.later': {
            return { response: pick('ঠিক আছে — যখন ইচ্ছে “চালিয়ে দিন” লিখলেই অর্ডার সেখানে থেকে চলবে।', 'No problem — type “continue” whenever you like and your order will pick up right here.') };
        }
        case 'product.info': {
            // Pure read: grounded text only, exactly like delivery.info.
            const live = await loadLiveSelectionProduct(row);
            return { response: await describeProduct(live, language), meta: { selection_read: true } };
        }
        case 'variant.info': {
            const live = await loadLiveSelectionProduct(row);
            return { response: await describeProduct(live, language, { variants: true }), meta: { selection_read: true } };
        }
        default: {
            if (isSelectOperation(optionId)) {
                return await handleSelectionTap({
                    row, optionId, conversationId, traceId, mutationsAllowed, pick,
                });
            }
            throw new Error(`unmapped operation ${optionId}`);
        }
    }
}

/**
 * Batch 1b tap handler for select:N, extended by Batch 2 / OT-03 for variant
 * slots. The slot's catalog ids are read from the ROW (the payload carries only
 * `select:N`), the product is RE-LOADED live and shop-scoped before any use, and
 * NO ORDER CREATION path is touched: a selection advances the existing order
 * session ONLY through the EXISTING step machine, and ONLY while that machine is
 * actually asking the customer to choose a product (SELECTING_PRODUCT /
 * ADDING_PRODUCT). When a slot binds a variant_id and an ACTIVE session exists
 * for this customer+channel, the variant is collected into the session CART
 * (OrderSessionService.bindVariant) — a session-state cart edit carried through
 * with the SAME EDIT_PREORDER_CART authorization and the caller's
 * mutationsAllowed as a typed cart add (W2 clamp honored; no new mutation class,
 * no bypass of the ORDER-creation kill switch, no createOrder on any select:*
 * path). checkout.confirm remains the only order-bearing op.
 */
async function handleSelectionTap({ row, optionId, conversationId, traceId, mutationsAllowed, pick }) {
    const slot = (row.options || []).find((o) => o && o.option_id === optionId);
    const meta = {
        selection: slot ? {
            product_id: slot.product_id || null,
            variant_id: slot.variant_id || null,
            quantity: slot.quantity ?? null,
            title: slot.title || null,
        } : null,
    };
    if (!slot || !slot.product_id) {
        // Authored rows always carry a product binding; defensively fail closed.
        return { response: pick('কোন পণ্যটি বেছেছিলেন খুঁজে পাচ্ছি না — আবার লিখে বলুন।', 'I cannot find which product that choice referred to — please tell me again in a message.'), meta: { ...meta, selection_unbound: true } };
    }

    // Re-load the LIVE fact, scoped to the row's shop — never trust create-time
    // data at tap time (§2.3 "Revalidate authoritative facts before execution").
    const live = await loadLiveProductById(row.shop_id, slot.product_id);
    if (!live) {
        return { response: pick(
            'দুঃখিত, এই পণ্যটি এখন আর অর্ডারে নেই। চাইলে অন্য কিছু দেখিয়ে দিতে পারি।',
            'Sorry — that product is no longer available to order. I can show you something else if you like.',
        ), meta: { ...meta, selection_unavailable: true } };
    }

    // OT-03: a variant slot REVALIDATES the variant live at tap time before
    // anything is bound or the machine advances — the create-time options[]
    // snapshot only proves the offer existed then (§12). A variant row that was
    // deleted, deactivated or reassigned away from this product fails closed
    // with honest copy, and a tracked out-of-stock variant is NOT bound (the
    // customer is still in front of the same offer and can pick another slot
    // or type). Failures here never partially bind and never advance checkout.
    let variantLive = null;
    const wantedQty = Number.isInteger(slot.quantity) && slot.quantity > 0 ? slot.quantity : 1;
    if (slot.variant_id) {
        variantLive = await loadLiveVariantById(live, slot.variant_id);
        if (!variantLive) {
            return {
                response: pick(
                    'দুঃখিত, এই অপশনটি এখন আর অফারে নেই — অন্য ভ্যারিয়েন্ট বা পণ্য দেখিয়ে দিতে পারি।',
                    'Sorry — that option is no longer available. I can show you another variant or another product.',
                ),
                meta: { ...meta, selection_variant_unavailable: true },
            };
        }
        const variantQty = finiteNumberValue(variantLive.quantity);
        if (live.track_quantity === true && (variantQty === null || variantQty < wantedQty)) {
            return {
                response: pick(
                    `দুঃখিত, “${variantDisplayLabel(variantLive, slot.title)}” এই মুহূর্তে স্টকে নেই — অন্য ভ্যারিয়েন্ট দেখাব?`,
                    `Sorry — “${variantDisplayLabel(variantLive, slot.title)}” is out of stock right now. Want to see another option?`,
                ),
                meta: { ...meta, selection_variant_out_of_stock: true },
            };
        }
    }

    // Active-session continuation: feed the choice to the EXISTING machine,
    // and only at the steps where it is genuinely awaiting a product pick.
    try {
        const OrderSessionService = require('../order/order-session-standalone.service');
        const session = await OrderSessionService.getActiveSession(
            row.shop_id, row.customer_channel_id, row.meta_channel_id || null,
        );
        // OT-03: collect the chosen variant into the session cart. Ownership
        // (this customer+channel, ACTIVE, unexpired) and the gated cart-edit
        // authorization are the session service's checks — this layer only
        // forwards the VERIFIED inbound scope. A denial or miss never claims a
        // binding: callers must branch on `bound.bound`.
        const bindChosenVariant = async (activeSession) => {
            if (!slot.variant_id || !variantLive) return null;
            try {
                return await OrderSessionService.bindVariant(activeSession, live.id, String(slot.variant_id), {
                    shopId: row.shop_id,
                    customerChannelId: row.customer_channel_id,
                    metaChannelId: row.meta_channel_id || null,
                    conversationId,
                    traceId,
                    mutationsAllowed,
                    variant: {
                        label: variantDisplayLabel(variantLive, slot.title),
                        price: finiteNumberValue(variantLive.price),
                    },
                });
            } catch (bindErr) {
                // A denied/failed cart edit must not lose the tap or pretend the
                // variant was collected — intent stays recorded, nothing binds.
                logger.info('selection_variant_bind_skipped', { reason: String(bindErr && bindErr.message || bindErr).slice(0, 160) });
                return { bound: false, reason: 'bind_denied' };
            }
        };
        const variantNote = (bound) => bound && bound.variant_label
            ? pick(`ভ্যারিয়েন্ট: “${bound.variant_label}” ✅`, `Variant: “${bound.variant_label}” ✅`)
            : pick('আপনার ভ্যারিয়েন্ট নোট হয়েছে ✅', 'Your variant choice is noted ✅');

        if (session && session.current_step === 'SELECTING_PRODUCT') {
            const candidates = (session.step_data && session.step_data.product_candidates) || [];
            const idx = candidates.findIndex((c) => c && String(c.id) === String(live.id));
            if (idx >= 0) {
                const step = await OrderSessionService.processStep(
                    session.id, row.shop_id, String(idx + 1), null,
                    { mutationsAllowed, conversationId, traceId },
                );
                const bound = await bindChosenVariant(session);
                if (bound && bound.bound) {
                    return {
                        response: `${step.prompt}\n\n${variantNote(bound)}`,
                        meta: { ...meta, order_session_step: bound.current_step || step.current_step, variant_bound: true },
                    };
                }
                return { response: step.prompt, meta: { ...meta, order_session_step: step.current_step } };
            }
        } else if (session && session.current_step === 'ADDING_PRODUCT') {
            // The machine's typed-name path; the live authoritative name is used,
            // never the truncated display title.
            const step = await OrderSessionService.processStep(
                session.id, row.shop_id, live.name, null,
                { mutationsAllowed, conversationId, traceId },
            );
            const bound = await bindChosenVariant(session);
            if (bound && bound.bound) {
                return {
                    response: `${step.prompt}\n\n${variantNote(bound)}`,
                    meta: { ...meta, order_session_step: bound.current_step || step.current_step, variant_bound: true },
                };
            }
            return { response: step.prompt, meta: { ...meta, order_session_step: step.current_step } };
        } else if (session && slot.variant_id) {
            // Active session at a step that is NOT awaiting a product pick: the
            // tap must never advance or interrupt the machine. If this product
            // already has a line in the cart (or is the product being
            // configured), the variant is collected there; anything else falls
            // through to the intent-only answer below.
            const bound = await bindChosenVariant(session);
            if (bound && bound.bound) {
                return {
                    response: pick(
                        `“${live.name_bn || live.name}” — ভ্যারিয়েন্ট “${bound.variant_label || variantDisplayLabel(variantLive, slot.title)}” কার্টে যুক্ত হয়েছে ✅`,
                        `“${live.name}” — variant “${bound.variant_label || variantDisplayLabel(variantLive, slot.title)}” set on your cart ✅`,
                    ),
                    meta: { ...meta, variant_bound: true, order_session_step: bound.current_step },
                };
            }
        }
    } catch (sessionErr) {
        // Session continuation is best-effort: losing it must not lose the tap.
        logger.info('selection_session_apply_skipped', { reason: String(sessionErr && sessionErr.message || sessionErr).slice(0, 160) });
    }

    // No consumable session (or nothing bindable): record the choice
    // (row.resolution persists it via the kernel — meta.selection already
    // carries variant_id, and the worker mirrors outcome.meta into the
    // assistant turn's `order_flow` metadata, so the NEXT checkout sees the
    // variant exactly like it sees a product selection today) and answer with
    // LIVE grounded facts. Zero order mutation.
    return {
        response: [
            pick(`“${live.name_bn || live.name}” বেছেছেন ✅`, `You picked “${live.name}” ✅`),
            describeFacts(live, slot.variant_id ? { variantId: slot.variant_id } : {}, pick),
            pick('অর্ডার করতে চাইলে “অর্ডার করব” লিখুন, নাহলে আরও পণ্য দেখতে পারি।', 'Say “order it” when you want to place it, or ask to see more options.'),
        ].filter(Boolean).join('\n\n'),
        meta: { ...meta, selection_recorded: true },
    };
}

async function loadLiveProductById(shopId, productId) {
    const Product = require('../product/product.entity');
    const live = await Product.findOne({ where: { id: productId, shop_id: shopId } }).catch(() => null);
    if (!live || live.is_active === false) return null;
    return live;
}

/**
 * OT-03: live re-read of ONE variant behind a selection slot. Shop scope is
 * TRANSITIVE — the parent `liveProduct` was loaded shop-filtered above, and a
 * variant row can only belong to its own product (create-time validation at
 * :223-234 enforces the same rule, and FK onDelete=CASCADE means a deleted
 * variant simply misses). Returns null for foreign / deactivated / deleted so
 * every caller fails closed instead of trusting the options[] snapshot.
 */
async function loadLiveVariantById(liveProduct, variantId) {
    const ProductVariant = require('../product/product-variant.entity');
    const variant = await ProductVariant.findOne({
        where: { id: variantId, product_id: liveProduct.id, is_active: true },
    }).catch(() => null);
    if (!variant || variant.is_active === false) return null;
    return variant;
}

function finiteNumberValue(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** Display label for a bound variant: the option value, else the offer title. */
function variantDisplayLabel(variant, fallbackTitle) {
    const raw = typeof (variant && variant.option_value) === 'string' ? variant.option_value.trim() : '';
    const label = raw || (typeof fallbackTitle === 'string' ? fallbackTitle.trim() : '');
    return label ? label.slice(0, 60) : null;
}

/** The row's primary catalog binding — options/row are the sole authority. */
async function loadLiveSelectionProduct(row) {
    if (row.bound_entity_type === 'product' && row.bound_entity_id) {
        return await loadLiveProductById(row.shop_id, row.bound_entity_id);
    }
    for (const o of row.options || []) {
        if (o && o.product_id) return await loadLiveProductById(row.shop_id, o.product_id);
    }
    return null;
}

function taka(amount) {
    const n = Number(amount);
    return Number.isFinite(n) ? `৳${Number(n.toFixed(2))}` : null;
}

function describeFacts(live, { variantId = null } = {}, pick = (bn, en) => bn) {
    const parts = [];
    const price = taka(live.price);
    if (price) parts.push(pick(`দাম: ${price}`, `Price: ${price}`));
    if (live.track_quantity === true) {
        const qty = Number(live.quantity);
        parts.push(Number.isFinite(qty) && qty > 0
            ? pick(`স্টকে ${qty}টি আছে`, `${qty} in stock`)
            : pick('এখন স্টকে নেই', 'currently out of stock'));
    } else if (live.in_stock === false) {
        parts.push(pick('স্টকের অবস্থা এখন অনিশ্চিত', 'availability is uncertain right now'));
    }
    if (variantId) parts.push(pick('আপনার বেছে নেওয়া ভ্যারিয়েন্টটি দেখা হচ্ছে', 'with the variant you selected'));
    return parts.join(' · ');
}

async function describeProduct(live, language, { variants = false } = {}) {
    const pick = (bn, en) => (language === 'en' ? en : bn);
    if (!live) {
        return pick('তথ্যটি এখন আর পাওয়া যাচ্ছে না — নতুন করে জিজ্ঞেস করুন।', 'That product detail is no longer available — please ask again fresh.');
    }
    const facts = describeFacts(live, {}, pick);
    const head = pick(`“${live.name_bn || live.name}”${live.category ? ` (${live.category})` : ''}`, `“${live.name}”${live.category ? ` (${live.category})` : ''}`);
    if (!variants) return `${head}\n\n${facts}`;
    const ProductVariant = require('../product/product-variant.entity');
    const rows = await ProductVariant.findAll({
        where: { product_id: live.id, is_active: true },
        order: [['option_name', 'ASC'], ['option_value', 'ASC']],
        limit: 13,
    }).catch(() => []);
    const lines = (rows || []).map((v) => {
        const price = v.price != null ? ` — ${taka(v.price)}` : '';
        const stock = v.quantity > 0 ? ` (${v.quantity})` : '';
        return `• ${v.option_value}${price}${stock}`;
    });
    return pick(
        `${head}\n\n${facts}\n\nভ্যারিয়েন্ট:\n${lines.length ? lines.join('\n') : 'এই পণ্যের আলাদা কোনো ভ্যারিয়েন্ট নেই। সংখ্যা বা রঙ নিয়ে প্রশ্ন থাকলে বলুন।'}`,
        `${head}\n\n${facts}\n\nVariants:\n${lines.length ? lines.join('\n') : 'No separate variants listed for this product — ask me anything specific.'}`,
    );
}

/**
 * Batch 1b read-back: the customer's most recent RESOLVED product selection in
 * a conversation, read from the server row (never the payload, never message
 * text). Consumed by the deterministic reply path so a follow-up ("price?",
 * "photo?") after a selection tap still knows WHICH product. Scoped by shop +
 * conversation at query time; null when nothing (fresh or expired) qualifies.
 */
async function getResolvedSelection({ shopId, conversationId, maxAgeMs = TTL_MS.PRODUCT_SELECTION }) {
    if (!shopId || !conversationId) return null;
    const Model = Interaction();
    const row = await Model.findOne({
        where: { shop_id: shopId, conversation_id: conversationId, kind: KINDS.PRODUCT_SELECTION, status: 'CONSUMED' },
        order: [['updated_at', 'DESC']],
    }).catch(() => null);
    if (!row) return null;
    const optionId = row.resolution && row.resolution.option_id;
    if (!isSelectOperation(optionId)) return null;
    const slot = (row.options || []).find((o) => o && o.option_id === optionId);
    if (!slot || !slot.product_id) return null;
    const resolvedAt = row.resolution && row.resolution.resolved_at ? new Date(row.resolution.resolved_at) : null;
    if (resolvedAt && Number.isFinite(resolvedAt.getTime()) && Date.now() - resolvedAt.getTime() > maxAgeMs) {
        return null;
    }
    return {
        product_id: slot.product_id,
        variant_id: slot.variant_id || null,
        quantity: slot.quantity ?? null,
        title: slot.title || null,
        interactionId: row.id,
    };
}

/**
 * Free-text numbered equivalence ("2") against a delivered proposal — the D5
 * collision rule: NEVER consulted when the proposal binds to a capture step
 * (COLLECTING_*), where digits are legitimate field answers (quantity, zone).
 * Returns null when no live proposal may answer a bare number.
 */
async function findNumberedLivePayload({ shopId, conversationId, number }) {
    const n = parseInt(number, 10);
    if (!Number.isInteger(n) || n < 1 || n > contract.MAX_QUICK_REPLIES) return null;
    const Model = Interaction();
    const rows = await Model.findAll({
        where: {
            shop_id: shopId,
            conversation_id: conversationId,
            status: 'SENT',
            expires_at: { [require('sequelize').Op.gt]: new Date() },
        },
        order: [['updated_at', 'DESC']],
    });
    let captureLookup;
    for (const row of rows) {
        // Mission 2026-12-10: numbered equivalence belongs to the picker only.
        // Decision/resume/support chips are unnumbered buttons, so a bare digit
        // must fall through to the step machine (typed quantity/zone answers
        // were previously swallowed by a stale same-conversation chip row).
        if (row.kind !== contract.KINDS.PRODUCT_SELECTION) continue;
        const version = String(row.bound_context_version || '');
        // D5 collision rule: digits are real field answers on capture steps.
        if (version.startsWith('COLLECTING_')) continue;
        // Review finding 3: the ROW's version is authoring-time truth; the
        // session may have moved into a capture step since (e.g. a picker
        // authored at SELECTING_PRODUCT, superseded in practice by a typed
        // product name). Digits are FIELD ANSWERS while any active session of
        // this customer sits on a COLLECTING_* step — regardless of whether
        // the candidate row is session-bound or a product-bound discovery
        // offer. A vanished bound session also falls through (resolve would
        // reject the tap anyway; the digit must not be silently swallowed).
        const OrderSessionService = require('../order/order-session-standalone.service');
        if (row.bound_entity_type === 'order_session' && row.bound_entity_id) {
            const session = await OrderSessionService.getSessionForInteraction(row.bound_entity_id, shopId).catch(() => null);
            if (!session) continue;
            if (String(session.current_step || '').startsWith('COLLECTING_')) continue;
        } else {
            if (captureLookup === undefined) {
                captureLookup = await Promise.resolve(OrderSessionService
                    .getActiveSession(shopId, row.customer_channel_id))
                    .then((s) => Boolean(s && String(s.current_step || '').startsWith('COLLECTING_')))
                    .catch(() => false);
            }
            if (captureLookup) continue;
        }
        const option = (row.options || [])[n - 1];
        if (option) return buildPayload(row.id, option.option_id);
    }
    return null;
}

module.exports = {
    CONTRACT_VERSION: contract.CONTRACT_VERSION,
    KINDS,
    OPERATIONS,
    createProposal,
    markSent,
    renderQuickReplies,
    resolveInteraction,
    findNumberedLivePayload,
    getResolvedSelection,
    parsePayload,
    buildPayload,
    contextVersionFor,
};
