'use strict';

const { FactState, ProductEvidenceStatus, MediaStatus } = require('../grounding/grounding.contract');
const { isTenantOwnedMediaUrl } = require('../grounding/product-evidence.service');

const SCHEMA_VERSION = '1';
const DEFAULT_CURRENCY = 'BDT';

const factDto = (fact) => {
    if (!fact || fact.state === FactState.UNKNOWN) return { state: 'UNKNOWN', value: null };
    if (fact.state === FactState.UNCERTAIN) return { state: 'UNCERTAIN', value: fact.value ?? null };
    return { state: 'KNOWN', value: fact.value ?? null };
};

const priceDto = (fact, currency) => {
    if (!fact || fact.state !== FactState.KNOWN || !Number.isFinite(Number(fact.value))) {
        return { state: 'UNKNOWN', amount: null, currency };
    }
    return { state: 'KNOWN', amount: Number(fact.value), currency };
};

const normalizeLanguage = (language) => {
    const value = String(language || '').trim().toLowerCase();
    if (['bn', 'bangla', 'bengali', 'বাংলা'].includes(value)) return 'bn';
    if (['en', 'english'].includes(value)) return 'en';
    return 'mixed';
};

const normalizeOptionText = value => String(value || '').normalize('NFKC').toLocaleLowerCase()
    .replace(/[০-৯]/g, digit => String('০১২৩৪৫৬৭৮৯'.indexOf(digit)))
    .replace(/\bw\s*(\d{2})\b/gi, '$1');

// Bengali case/determiner suffixes, mirroring the accepted list in
// grounding/product-evidence.service.js ("নীলটা" inflects নীল). Applied to the
// CUSTOMER message only: the option value still has to appear whole, so this
// can only widen an exact match to an inflected mention of the same word.
// Single-codepoint suffixes (র/ে/য়) demand a 3-codepoint stem so common words
// ("কার") cannot open two-letter values ("কা"), while ordinary determiner
// forms ("নীলটা") still pass. Punctuation glued to a token ("লালটা।") is
// stripped before peeling, and suffixes peel twice ("লালটাকে" → লাল).
const BN_OPTION_SUFFIXES = ['গুলোর', 'গুলির', 'গুলো', 'গুলি', 'টার', 'টির', 'টা', 'টি', 'ের', 'কে', 'র', 'য়', 'ে'];

const stemOneBengaliToken = (token) => {
    // \p{M} must stay: Bengali vowel signs (া/ি/ে…) are combining marks, not
    // letters — trimming without them would eat the matra of "টা" itself.
    let stem = token.replace(/^[^\p{L}\p{N}\p{M}]+/u, '').replace(/[^\p{L}\p{N}\p{M}]+$/u, '');
    if (!stem) return null;
    for (let pass = 0; pass < 2; pass += 1) {
        let peeled = false;
        for (const suffix of BN_OPTION_SUFFIXES) {
            const minStem = suffix.length === 1 ? 3 : 2;
            if (stem.endsWith(suffix) && stem.length - suffix.length >= minStem) {
                stem = stem.slice(0, -suffix.length);
                peeled = true;
                break;
            }
        }
        if (!peeled) break;
    }
    return stem;
};

const stemBengaliMessage = (normalizedMessage) => normalizedMessage
    .split(/(\s+)/)
    .map((token) => {
        if (!token || /^\s+$/.test(token)) return token;
        const stem = stemOneBengaliToken(token);
        return stem && stem !== token ? `${token} ${stem}` : token;
    })
    .join('');

const optionValueAppears = (message, value) => {
    const normalized = normalizeOptionText(value).trim();
    if (!normalized) return false;
    const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const boundary = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'iu');
    const normalizedMessage = normalizeOptionText(message);
    if (boundary.test(normalizedMessage)) return true;
    return boundary.test(stemBengaliMessage(normalizedMessage));
};

const OPTION_REQUEST_STOP_WORDS = new Set([
    'price', 'cost', 'stock', 'available', 'availability', 'option', 'variant',
    'size', 'sizes', 'color', 'colour', 'দাম', 'মূল্য', 'কত', 'আছে', 'স্টক', 'সাইজ', 'রং',
]);

const resolveRequestedVariant = (variants, message) => {
    if (!message) return { variant: null, explicit: false };
    const matches = variants.filter(variant => optionValueAppears(message, variant.value));
    if (matches.length === 1) return { variant: matches[0], explicit: true };
    if (matches.length > 1) return { variant: null, explicit: true };

    const optionLabel = String.raw`(?:size|sizes|color|colour|variant|option|সাইজ|রং)`;
    const request = String(message).match(new RegExp(
        String.raw`(?:^|[^\p{L}\p{N}])${optionLabel}(?![\p{L}\p{N}])\s*[:=-]?\s*([\p{L}\p{N}-]+)|([\p{L}\p{N}-]+)\s+(?:${optionLabel})(?![\p{L}\p{N}])`,
        'iu',
    ));
    const requestedValue = request?.[1] || request?.[2] || null;
    const explicitUnknown = requestedValue
        && !OPTION_REQUEST_STOP_WORDS.has(requestedValue.toLocaleLowerCase());
    return { variant: null, explicit: Boolean(explicitUnknown) };
};

const buildProductPresentation = (evidence, {
    currency = DEFAULT_CURRENCY,
    message = '',
    language = 'mixed',
    selectedVariants = {},
} = {}) => {
    const normalizedLanguage = normalizeLanguage(language);
    const verified = evidence?.productStatus === ProductEvidenceStatus.VERIFIED
        ? (evidence.verifiedProducts || []).filter(product =>
            product && product.id && product.shopId && String(product.shopId) === String(evidence.shopId))
        : [];
    const products = verified.map(product => {
        const facts = product.facts || {};
        const imageUrl = isTenantOwnedMediaUrl(product.imageUrl, product.shopId) ? product.imageUrl : null;
        const variants = (Array.isArray(facts.variants) ? facts.variants : []).map(variant => ({
            id: variant.id || null,
            option: variant.optionName || 'Variant',
            value: variant.optionValue || null,
            price: priceDto(variant.price, currency),
            availability: factDto(variant.availability),
            image: isTenantOwnedMediaUrl(variant.imageUrl, product.shopId)
                ? { state: 'AVAILABLE', url: variant.imageUrl }
                : { state: 'UNKNOWN', url: null },
        }));
        const currentRequest = resolveRequestedVariant(variants.filter(variant => variant.id), message);
        const priorSelectionId = selectedVariants?.[String(product.id)]?.id
            || selectedVariants?.[String(product.id)]?.variantId;
        const priorSelection = priorSelectionId
            ? variants.find(variant => String(variant.id) === String(priorSelectionId)) || null
            : null;
        // A current request wins, including an unknown or conflicting choice:
        // never answer a request for L using the prior XL selection. A prior
        // selection is carried only when the current message names no option.
        const selected = currentRequest.variant
            || (!currentRequest.explicit ? priorSelection : null);
        const variantPrices = variants.map(variant => variant.price);
        const distinctPrices = new Set(variantPrices
            .filter(price => price.state === 'KNOWN')
            .map(price => `${price.currency}:${price.amount}`));
        const missingVariantPrice = variants.some(variant => variant.price.state !== 'KNOWN');
        const parentPrice = priceDto(facts.price, currency);
        const variantPriceDiffersFromParent = parentPrice.state === 'KNOWN'
            && variantPrices.some(price => price.state === 'KNOWN' && price.amount !== parentPrice.amount);
        const productPrice = selected
            ? selected.price
            : (variants.length > 0 && (distinctPrices.size > 1 || missingVariantPrice || variantPriceDiffersFromParent)
                ? { state: 'UNKNOWN', amount: null, currency }
                : parentPrice);
        return {
            id: String(product.id),
            shopId: String(product.shopId),
            title: String(product.name || '').trim(),
            titleBn: String(product.nameBn || '').trim() || null,
            price: productPrice,
            selectedVariant: selected
                ? { id: selected.id, option: selected.option, value: selected.value }
                : null,
            attributes: {
                material: factDto(facts.material),
                color: factDto(facts.color),
                size: factDto(facts.size || facts.sizes),
                stock: factDto(facts.stock),
            },
            variants,
            image: imageUrl ? { state: 'AVAILABLE', url: imageUrl } : { state: 'UNKNOWN', url: null },
            detailLink: { state: 'UNKNOWN', url: null },
        };
    });
    const selection = products.length === 1 ? 'SINGLE' : products.length > 1 ? 'MULTIPLE' : 'NONE';
    const mediaProduct = products.find(product =>
        evidence?.mediaStatus === MediaStatus.AVAILABLE
        && String(evidence.mediaProductId) === product.id
        && product.image.state === 'AVAILABLE'
        && product.image.url === evidence.mediaUrl
        && (evidence.allowedUrls || []).includes(evidence.mediaUrl));

    return {
        schemaVersion: SCHEMA_VERSION,
        language: normalizedLanguage,
        status: products.length ? 'READY' : 'BLOCKED',
        shopId: evidence?.shopId ? String(evidence.shopId) : null,
        selection,
        products,
        media: mediaProduct
            ? { state: 'AVAILABLE', productId: mediaProduct.id, url: mediaProduct.image.url }
            : { state: evidence?.mediaStatus || MediaStatus.NOT_REQUESTED, productId: null, url: null },
        detailLink: { state: 'UNKNOWN', url: null },
    };
};

const validateProductPresentation = (presentation) => {
    const issues = [];
    if (!presentation || presentation.schemaVersion !== SCHEMA_VERSION) issues.push('schema_version_invalid');
    if (!presentation?.shopId) issues.push('shop_id_missing');
    if (!['bn', 'en', 'mixed'].includes(presentation?.language)) issues.push('language_invalid');
    if (!['READY', 'BLOCKED'].includes(presentation?.status)) issues.push('status_invalid');
    if (!['SINGLE', 'MULTIPLE', 'NONE'].includes(presentation?.selection)) issues.push('selection_invalid');
    if (!Array.isArray(presentation?.products)) issues.push('products_invalid');
    const products = Array.isArray(presentation?.products) ? presentation.products : [];
    const expectedSelection = products.length === 1 ? 'SINGLE' : products.length > 1 ? 'MULTIPLE' : 'NONE';
    if (presentation?.selection !== expectedSelection) issues.push('selection_count_mismatch');
    if ((presentation?.status === 'READY') !== (products.length > 0)) issues.push('status_product_mismatch');
    for (const product of products) {
        if (!product.id || String(product.shopId) !== String(presentation.shopId)) issues.push('product_shop_mismatch');
        if (!product.title) issues.push('product_title_missing');
        const validateFact = (fact, name) => {
            if (!fact || !['KNOWN', 'UNKNOWN', 'UNCERTAIN'].includes(fact.state)) issues.push(`${name}_state_invalid`);
            if (fact?.state === 'UNKNOWN' && fact.value !== null) issues.push(`${name}_unknown_has_value`);
        };
        const validatePrice = (price, name) => {
            if (!price || !['KNOWN', 'UNKNOWN'].includes(price.state)) issues.push(`${name}_state_invalid`);
            if (price?.state === 'KNOWN' && (!Number.isFinite(price.amount) || price.amount < 0 || price.currency !== DEFAULT_CURRENCY)) {
                issues.push(`${name}_invalid`);
            }
            if (price?.state === 'UNKNOWN' && price.amount !== null) issues.push(`${name}_unknown_has_amount`);
        };
        validatePrice(product.price, 'product_price');
        for (const [key, fact] of Object.entries(product.attributes || {})) validateFact(fact, `attribute_${key}`);
        if (!Array.isArray(product.variants)) issues.push('variants_invalid');
        for (const variant of product.variants || []) {
            if (!variant.option || !variant.value) issues.push('variant_identity_invalid');
            validatePrice(variant.price, 'variant_price');
            validateFact(variant.availability, 'variant_availability');
            if (variant.image?.state === 'AVAILABLE' && !isTenantOwnedMediaUrl(variant.image.url, product.shopId)) issues.push('variant_image_invalid');
            if (!['AVAILABLE', 'UNKNOWN'].includes(variant.image?.state)) issues.push('variant_image_state_invalid');
            if (variant.image?.state === 'UNKNOWN' && variant.image.url !== null) issues.push('variant_image_unknown_has_url');
        }
        if (product.selectedVariant) {
            const selected = (product.variants || []).find(variant => String(variant.id) === String(product.selectedVariant.id));
            if (!selected || selected.value !== product.selectedVariant.value || selected.option !== product.selectedVariant.option) {
                issues.push('selected_variant_invalid');
            }
        }
        if (!product.image || !['AVAILABLE', 'UNKNOWN'].includes(product.image.state)) issues.push('product_image_state_invalid');
        if (product.image.state === 'AVAILABLE' && !isTenantOwnedMediaUrl(product.image.url, product.shopId)) issues.push('product_image_invalid');
        if (product.image.state === 'UNKNOWN' && product.image.url !== null) issues.push('product_image_unknown_has_url');
        if (!product.detailLink || product.detailLink.state !== 'UNKNOWN' || product.detailLink.url !== null) issues.push('detail_link_unverified');
    }
    if (!presentation?.media || !['AVAILABLE', 'NOT_REQUESTED', 'UNAVAILABLE', 'AMBIGUOUS', 'NO_PRODUCT'].includes(presentation.media.state)) {
        issues.push('media_state_invalid');
    }
    if (presentation?.media?.state === 'AVAILABLE') {
        const owner = products.find(product => String(product.id) === String(presentation.media.productId));
        if (!owner || owner.image.state !== 'AVAILABLE' || owner.image.url !== presentation.media.url) issues.push('media_owner_mismatch');
    }
    if (!presentation?.detailLink || presentation.detailLink.state !== 'UNKNOWN' || presentation.detailLink.url !== null) issues.push('detail_link_unverified');
    return [...new Set(issues)];
};

const safeLabel = (value) => String(value || '')
    .replace(/(?:https?:\/\/|www\.)[^\s<>]+/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 160);

const formatPrice = (price) => {
    if (price?.state !== 'KNOWN') return null;
    const formatted = new Intl.NumberFormat('en-BD', { maximumFractionDigits: 2 }).format(price.amount);
    return `৳${formatted}`;
};

// PE-06: native single-product generic card (Meta Messenger). Meta caps
// title/subtitle at 80 chars; the provider re-slices at the wire so the
// renderer stays inside the same budget either way.
const CARD_TEXT_MAX = 80;

// Batch 1b (03 §1.3): the bounded discovery carousel. Meta allows ≤10 generic
// elements, but the BINDING product cap is 3 — the only retrieval-accuracy
// band ever measured is top-3 (no top-4+ band exists), so raising this needs
// a measured accuracy argument, not a UI preference. 3 is a CEILING, never a
// quota: fewer eligible products means fewer cards, and zero means text only.
const MAX_PRODUCT_CARDS = 3;

// Stock token derived ONLY from a KNOWN stock fact, matching the reply
// sentence wording already used above ("This option is in stock." /
// "এই অপশনটি স্টকে আছে।"). No token exists for UNKNOWN/UNCERTAIN — the caller
// falls back to today's text+image output instead of inventing one.
const stockCardToken = (fact, normalizedLanguage) => {
    if (fact?.state !== 'KNOWN') return null;
    if (fact.value === 'IN_STOCK') return normalizedLanguage === 'bn' ? 'স্টকে আছে' : 'In stock';
    if (fact.value === 'OUT_OF_STOCK') return normalizedLanguage === 'bn' ? 'স্টকে নেই' : 'Out of stock';
    return null;
};

/**
 * The ONE card shape for a single product, or null. Shared by the Batch 1a
 * single-card path and the Batch 1b carousel so both enforce the identical
 * authorization bar. Fail-closed rules (03 §11 "specific product", 07
 * Batch-1a C2): title present + price KNOWN + stock fact KNOWN
 * (IN_STOCK/OUT_OF_STOCK only) + a tenant-owned https image re-checked
 * against the validator's own rule. Any miss returns null — never a half-card.
 */
const productCardEntry = (presentation, product, imageUrl, normalizedLanguage) => {
    if (!product || !imageUrl) return null;
    if (!isTenantOwnedMediaUrl(imageUrl, presentation.shopId)) return null;
    const priceLabel = formatPrice(product.price);
    if (!priceLabel) return null;
    const stockSource = product.selectedVariant
        ? (product.variants || []).find(variant => String(variant.id) === String(product.selectedVariant.id))?.availability
        : product.attributes?.stock;
    const stockToken = stockCardToken(stockSource, normalizedLanguage);
    if (!stockToken) return null;
    const title = safeLabel(normalizedLanguage === 'bn' ? product.titleBn || product.title : product.title)
        .slice(0, CARD_TEXT_MAX);
    if (!title) return null;
    // Mirrors the merchant sendProductCard subtitle shape: `price · stock`,
    // capped at the Meta 80-char subtitle limit.
    const subtitle = `${priceLabel} · ${stockToken}`.slice(0, CARD_TEXT_MAX);
    return {
        product_id: product.id,
        title,
        subtitle,
        image_url: imageUrl,
    };
};

/**
 * Build the ONE product card, or null to fall back to today's output
 * (Batch 1a behavior, unchanged): the image must be the single media URL the
 * evidence authorized for THIS turn, bound to this product.
 */
const buildMessengerProductCard = (presentation, only, authorizedMediaUrl, normalizedLanguage) =>
    productCardEntry(presentation, only, authorizedMediaUrl, normalizedLanguage);

/**
 * Batch 1b — bounded discovery carousel (03 §1.3, 02 PE-06/PE-10): when
 * retrieval verified MULTIPLE products (category/budget/discovery), emit up to
 * MAX_PRODUCT_CARDS native generic elements instead of leaving the customer a
 * plain text list. Rules, all fail-closed:
 *   - products stay in the existing retrieval/relevance order — nothing is
 *     re-ranked by a signal the app cannot justify;
 *   - a product only earns a card when its OWN evidence passes the same bar
 *     the 1a single card required: KNOWN price, KNOWN IN/OUT stock, a
 *     non-empty title, and an image that is tenant-owned https derived from
 *     this product's authorized DTO image — never an invented or cross-product
 *     URL. No authorized image means no card (mirrors 1a's missing-media
 *     fallback); the raw-image path for that product is untouched;
 *   - the cap is a ceiling, not a quota — never pad to 3 with unverified or
 *     irrelevant rows (mission §11 line 498), and zero eligible products means
 *     text only.
 * Sibling-lane seam: `interactionOptions` is an optional array of
 * `{ product_id, options }`. Matching options are attached VERBATIM under the
 * card's `options` key and interpreted nowhere in this lane — the provider
 * never serializes `options` to the wire, and the inbox projection strips it.
 * The PRODUCT_SELECTION/quick-reply contract belongs to the interactions lane;
 * this seam exists so it can populate options without touching presentation.
 */
const buildMessengerProductCardList = (presentation, normalizedLanguage, { interactionOptions = null } = {}) => {
    const cards = [];
    for (const product of presentation.products || []) {
        if (cards.length >= MAX_PRODUCT_CARDS) break;
        const imageUrl = product.image?.state === 'AVAILABLE'
            && isTenantOwnedMediaUrl(product.image.url, presentation.shopId)
            ? product.image.url
            : null;
        const card = productCardEntry(presentation, product, imageUrl, normalizedLanguage);
        if (!card) continue;
        const seam = (interactionOptions || [])
            .find(entry => entry && String(entry.product_id) === String(card.product_id));
        if (Array.isArray(seam?.options) && seam.options.length) card.options = seam.options;
        cards.push(card);
    }
    return cards;
};

const renderMessengerProductPresentation = (presentation, language = 'mixed', {
    // Clearly-named passthrough for the interactions lane's per-card selection
    // options (see buildMessengerProductCardList). Nothing here defines or
    // validates interaction kinds; absent today = exactly Batch 1a behavior.
    interactionOptions = null,
} = {}) => {
    if (validateProductPresentation(presentation).length || presentation.status !== 'READY') {
        return { text: null, attachments: [], productCard: null };
    }
    const normalizedLanguage = normalizeLanguage(language);
    const lines = presentation.products.map(product => {
        const title = safeLabel(normalizedLanguage === 'bn' ? product.titleBn || product.title : product.title);
        const price = formatPrice(product.price);
        const variants = product.selectedVariant
            ? product.variants.filter(variant => String(variant.id) === String(product.selectedVariant.id))
            : product.variants;
        const availableVariants = variants
            .filter(variant => variant.availability.state === 'KNOWN' && variant.availability.value === 'IN_STOCK')
            .map(variant => {
                const option = safeLabel(variant.option);
                const value = safeLabel(variant.value);
                const variantPrice = variant.price.state === 'KNOWN' ? formatPrice(variant.price) : null;
                return `${option} ${value}${variantPrice ? ` (${variantPrice})` : ''}`.trim();
            })
            .filter(Boolean);
        const selectedUnavailable = product.selectedVariant && variants.some(variant =>
            variant.availability.state === 'KNOWN' && variant.availability.value === 'OUT_OF_STOCK');
        const selectedAvailable = product.selectedVariant && variants.some(variant =>
            variant.availability.state === 'KNOWN' && variant.availability.value === 'IN_STOCK');
        const optionsLabel = normalizedLanguage === 'bn' ? 'উপলভ্য অপশন:' : 'Available options:';
        const unavailable = normalizedLanguage === 'bn' ? 'এই অপশনটি এখন স্টকে নেই।' : 'This option is currently out of stock.';
        const available = normalizedLanguage === 'bn' ? 'এই অপশনটি স্টকে আছে।' : 'This option is in stock.';
        return [
            `${title}${product.selectedVariant ? ` — ${safeLabel(product.selectedVariant.option)} ${safeLabel(product.selectedVariant.value)}` : ''}${price ? ` — ${price}` : ''}`,
            ...(selectedAvailable ? [available] : []),
            ...(selectedUnavailable ? [unavailable] : []),
            ...(!product.selectedVariant && availableVariants.length ? [`${optionsLabel} ${availableVariants.join(', ')}`] : []),
        ].join('\n');
    });
    const prompt = normalizedLanguage === 'bn'
        ? 'কোন পণ্যটি চান একটু জানাবেন?'
        : normalizedLanguage === 'en'
            ? 'Which one do you mean?'
            : 'Kon product ta bujhiye bolben?';
    const text = presentation.selection === 'MULTIPLE'
        ? `${lines.join('\n\n')}\n\n${prompt}`
        : lines[0];
    const only = presentation.products.length === 1 ? presentation.products[0] : null;
    // The single authorized image for this turn (unchanged binding): media is
    // AVAILABLE, owned by exactly this product, and is the product's own URL.
    const authorizedMediaUrl = only
        && presentation.media.state === 'AVAILABLE'
        && presentation.media.productId === only.id
        && presentation.media.url === only.image.url
        ? only.image.url
        : null;
    // Batch 1a single-card path stays byte-identical (object, not array).
    // Batch 1b: a MULTIPLE (discovery) presentation emits a bounded carousel
    // of ≤3 cards instead, or nothing at all when no verified product clears
    // the same evidence bar — never a padded set, never an invented image.
    const carousel = presentation.selection === 'MULTIPLE'
        ? buildMessengerProductCardList(presentation, normalizedLanguage, { interactionOptions })
        : [];
    const productCard = presentation.selection === 'MULTIPLE'
        ? (carousel.length ? carousel : null)
        : buildMessengerProductCard(presentation, only, authorizedMediaUrl, normalizedLanguage);
    // PE-06: when a native card carries the image inside the generic template,
    // the raw image attachment must NOT also go out — it would duplicate the
    // photo in the thread. A Batch 1b carousel embeds every card's own image
    // inside the template the same way, so no raw image accompanies it either.
    // Without a card the output is exactly today's.
    const attachments = productCard || !authorizedMediaUrl
        ? []
        : [{ type: 'image', url: authorizedMediaUrl, productId: only.id }];
    return { text, attachments, productCard };
};

module.exports = {
    SCHEMA_VERSION,
    DEFAULT_CURRENCY,
    MAX_PRODUCT_CARDS,
    // Contextual-commerce §6: the SAME inflection-aware option-value matcher the
    // presentation lane uses, exported so the order step machine can resolve a
    // typed variant answer ("32", "32 size", "নীলটা") to the exact catalog row a
    // tap would bind — one matcher, one truth, no parallel implementation.
    optionValueAppears,
    buildProductPresentation,
    buildMessengerProductCard,
    buildMessengerProductCardList,
    renderMessengerProductPresentation,
    validateProductPresentation,
};
