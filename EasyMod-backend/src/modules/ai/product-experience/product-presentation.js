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

const resolveRequestedVariant = (variants, message, additionalOptionValues = []) => {
    if (!message) return { variant: null, explicit: false, resolution: 'NONE', matches: [] };
    const matches = variants.filter((variant) => {
        const components = String(variant.value || '').split('/').map((part) => part.trim()).filter(Boolean);
        return optionValueAppears(message, variant.value)
            || components.some((component) => optionValueAppears(message, component));
    });
    const exactMatches = variants.filter((variant) => optionValueAppears(message, variant.value));
    if (exactMatches.length === 1) {
        return { variant: exactMatches[0], explicit: true, resolution: 'MATCHED_SINGLE', matches: exactMatches };
    }
    // M06 R6: when the message names two or more distinct option components
    // (e.g. "black 32"), EVERY named component must land on ONE eligible SKU.
    // Partial component overlap must never select a variant that satisfies
    // only part of the request ("black 32" ≠ Blue/32, ≠ Black/34).
    const componentSet = (variant) => new Set(
        String(variant.value || '').split('/').map((part) => normalizeOptionText(part).trim()).filter(Boolean),
    );
    const mentionedComponents = new Set();
    for (const variant of variants) {
        for (const component of componentSet(variant)) {
            if (optionValueAppears(message, component)) mentionedComponents.add(component);
        }
    }
    // M06 R6: disabled-variant option values are still part of what the
    // customer can ask for. They widen mention detection ONLY — covering
    // variants below are always the eligible ones.
    for (const value of additionalOptionValues) {
        for (const part of String(value || '').split('/').map((piece) => piece.trim()).filter(Boolean)) {
            if (optionValueAppears(message, part)) mentionedComponents.add(normalizeOptionText(part).trim());
        }
    }
    if (mentionedComponents.size >= 2) {
        const covering = variants.filter((variant) => {
            const components = componentSet(variant);
            return [...mentionedComponents].every((component) => components.has(component));
        });
        if (covering.length === 1) {
            return { variant: covering[0], explicit: true, resolution: 'MATCHED_SINGLE', matches: covering };
        }
        if (covering.length > 1) {
            return { variant: null, explicit: true, resolution: 'MATCHED_COMBINATIONS', matches: covering };
        }
        return { variant: null, explicit: true, resolution: 'EXPLICIT_UNAVAILABLE', matches: [] };
    }
    if (matches.length === 1) {
        return { variant: matches[0], explicit: true, resolution: 'MATCHED_SINGLE', matches };
    }
    if (matches.length > 1) {
        return { variant: null, explicit: true, resolution: 'MATCHED_COMBINATIONS', matches };
    }

    const optionLabel = String.raw`(?:size|sizes|color|colour|variant|option|সাইজ|রং)`;
    // M06 R6: Bengali option labels inflect ("36 সাইজটা", "সাইজের") — the
    // explicit-request detector must see through the same determiner/case
    // suffixes the option-value matcher peels, or an unknown size silently
    // degrades to NONE and gets answered with parent-level stock copy.
    const labelTail = String.raw`(?:গুলো(?:র|ির)?|গুলি(?:র)?|টার|টির|টা|টি|ের|কে|র|ে)?(?![\p{L}\p{N}])`;
    const request = String(message).match(new RegExp(
        String.raw`(?:^|[^\p{L}\p{N}])${optionLabel}${labelTail}\s*[:=-]?\s*([\p{L}\p{N}-]+)|([\p{L}\p{N}-]+)\s+${optionLabel}${labelTail}`,
        'iu',
    ));
    const requestedValue = request?.[1] || request?.[2] || null;
    const explicitUnknown = requestedValue
        && !OPTION_REQUEST_STOP_WORDS.has(requestedValue.toLocaleLowerCase());
    return {
        variant: null,
        explicit: Boolean(explicitUnknown),
        resolution: explicitUnknown ? 'EXPLICIT_UNAVAILABLE' : 'NONE',
        matches: [],
    };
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
        const currentRequest = resolveRequestedVariant(
            variants.filter(variant => variant.id),
            message,
            Array.isArray(facts.disabledOptions?.value) ? facts.disabledOptions.value : [],
        );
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
            variantResolution: currentRequest.resolution,
            matchingVariants: currentRequest.matches.map(variant => ({
                id: variant.id,
                option: variant.option,
                value: variant.value,
                price: variant.price,
                availability: variant.availability,
            })),
            attributes: {
                material: factDto(facts.material),
                color: factDto(facts.color),
                size: factDto(facts.size || facts.sizes),
                stock: factDto(facts.stock),
                allowBackorder: factDto(facts.allowBackorder),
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
        issues.push(...detailLinkIssues(product.detailLink, product.id));
    }
    if (!presentation?.media || !['AVAILABLE', 'NOT_REQUESTED', 'UNAVAILABLE', 'AMBIGUOUS', 'NO_PRODUCT'].includes(presentation.media.state)) {
        issues.push('media_state_invalid');
    }
    if (presentation?.media?.state === 'AVAILABLE') {
        const owner = products.find(product => String(product.id) === String(presentation.media.productId));
        if (!owner || owner.image.state !== 'AVAILABLE' || owner.image.url !== presentation.media.url) issues.push('media_owner_mismatch');
    }
    if ((products.length === 1 ? products[0].detailLink?.state : 'UNKNOWN') === 'STOREFRONT_VERIFIED') {
        if (products.length !== 1) issues.push('detail_link_unverified');
        else issues.push(...detailLinkIssues(presentation.detailLink, products[0].id));
    } else if (!presentation?.detailLink
        || presentation.detailLink.state !== 'UNKNOWN'
        || presentation.detailLink.url !== null) {
        issues.push('detail_link_unverified');
    }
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
    if (fact.value === 'BACKORDER') return normalizedLanguage === 'bn' ? 'প্রি-অর্ডার নেওয়া যাবে' : 'Backorder available';
    return null;
};

// Card UX refinement (founder mission 2026-12-09 §2): the stock source is the
// SELECTED variant's availability when one is bound, else the parent stock
// fact — extracted so the subtitle builder and the text-suppression check
// read the identical truth.
const stockSourceFor = (product) => (product.selectedVariant
    ? (product.variants || []).find(variant =>
        String(variant.id) === String(product.selectedVariant.id))?.availability
    : product.attributes?.stock);

// Compact, authoritative variant summary for the shared card subtitle
// (mission §2): ONLY active IN-STOCK variant values; one dimension lists its
// values; several dimensions state counts per dimension so a customer can
// never read "every combination exists". `full` is used only when it fits the
// 80-char subtitle budget WITHOUT truncation — when it cannot fit, `compact`
// (an exact count) replaces it, or the summary is omitted entirely; a
// half-listed variant set would misrepresent availability, so it never ships.
const variantSummaryPart = (product) => {
    const inStock = (product.variants || []).filter(variant =>
        variant.availability?.state === 'KNOWN'
        && ['IN_STOCK', 'BACKORDER'].includes(variant.availability.value)
        && variant.value);
    if (inStock.length < 2) return null;
    const byOption = new Map();
    for (const variant of inStock) {
        const label = safeLabel(variant.option) || 'Variant';
        if (!byOption.has(label)) byOption.set(label, new Set());
        byOption.get(label).add(safeLabel(variant.value));
    }
    const labels = [...byOption.keys()];
    if (labels.length === 1) {
        const values = [...byOption.get(labels[0])];
        return {
            full: `${labels[0]}: ${values.join(', ')}`,
            compact: `${labels[0]}: ${values.length} options`,
            values: true,
        };
    }
    const counts = labels.slice(0, 2)
        .map(label => `${safeLabel(label)} ${byOption.get(label).size}`)
        .join(' · ');
    // A counts-only summary never shows WHICH options exist — `values:false`.
    return { full: counts, compact: counts, values: false };
};

// Catalog-first subtitle (founder mission §3B): compose ONLY from verified
// facts; unknowns become truthful "needs confirmation" wording, never a
// suppressed card and never a fabricated value.
const priceCardPart = (product) => {
    if (product.price?.state === 'KNOWN') return formatPrice(product.price);
    const known = (product.variants || [])
        .map((variant) => variant.price)
        .filter((price) => price?.state === 'KNOWN')
        .map((price) => Number(price.amount))
        .filter((amount) => Number.isFinite(amount));
    if (!known.length) return null;
    const min = Math.min(...known);
    const max = Math.max(...known);
    const fmt = (n) => `৳${new Intl.NumberFormat('en-BD', { maximumFractionDigits: 2 }).format(n)}`;
    return min === max ? fmt(min) : `${fmt(min)}–${fmt(max)}`;
};

/**
 * The ONE card shape — the single product path and the bounded carousel share
 * this entry verbatim (mission §4: identical grounding/ownership/pricing/
 * availability rules). Catalog-first eligibility: a verified product renders
 * whenever it has a title; price and stock appear as exact verified facts, a
 * verified range, or truthful to-confirm wording; the image rides only when
 * tenant-owned https, and its absence no longer kills the card (the provider
 * serializes image-optional generic elements, and the outbound gate
 * authorizes an image-less element strictly by verified product-row
 * provenance). Nothing unknown is ever invented.
 */
const productCardEntry = (presentation, product, imageUrl, normalizedLanguage) => {
    if (!product) return null;
    const title = safeLabel(normalizedLanguage === 'bn' ? product.titleBn || product.title : product.title)
        .slice(0, CARD_TEXT_MAX);
    if (!title) return null;
    const safeImageUrl = typeof imageUrl === 'string' && imageUrl
        && isTenantOwnedMediaUrl(imageUrl, presentation.shopId) ? imageUrl : null;
    const pricePart = priceCardPart(product);
    const stockSource = stockSourceFor(product);
    const stockToken = stockCardToken(stockSource, normalizedLanguage);
    const parts = [];
    parts.push(pricePart
        || (normalizedLanguage === 'bn' ? 'দাম টিম নিশ্চিত করবে' : 'Price to confirm'));
    if (stockToken) parts.push(stockToken);
    else if (stockSource?.state === 'UNKNOWN') {
        parts.push(normalizedLanguage === 'bn' ? 'স্টক যাচাই প্রয়োজন' : 'Stock to confirm');
    }
    let subtitle = parts.join(' · ');
    const summary = variantSummaryPart(product);
    if (summary) {
        const withFull = `${subtitle} · ${summary.full}`;
        const withCompact = `${subtitle} · ${summary.compact}`;
        if (withFull.length <= CARD_TEXT_MAX) subtitle = withFull;
        else if (withCompact.length <= CARD_TEXT_MAX) subtitle = withCompact;
        // else: no room — the complete options ride on View details; the
        // subtitle is never cut mid-list.
    }
    // View details rides ONLY an element that HAS an image: Graph requires
    // image_url whenever a generic element carries buttons/default_action, and
    // an image-less card that ships a link fails the whole send at the wire.
    const verifiedUrl = safeImageUrl
        && product.detailLink?.state === 'STOREFRONT_VERIFIED'
        && typeof product.detailLink.url === 'string' && product.detailLink.url
        ? product.detailLink.url : null;
    return {
        product_id: product.id,
        title,
        subtitle,
        ...(safeImageUrl ? { image_url: safeImageUrl } : {}),
        // Mission §6: label authority travels WITH the verified link; the
        // provider re-checks length and falls back to English.
        ...(verifiedUrl
            ? {
                detail_url: verifiedUrl,
                detail_label: normalizedLanguage === 'bn' ? 'বিস্তারিত দেখুন' : 'View details',
            }
            : {}),
    };
};

// Suppression precondition (mission §1): text echoes may be dropped ONLY when
// the card actually carries the facts for that exact product:
//  1. a SINGLE unambiguous price — a RANGE means variants differ and the card
//     cannot say which size is which price, so the enumeration answers a
//     question the card does not answer;
//  2. a stock statement (token or truthful to-confirm wording);
//  3. option values: an unselected product whose in-stock options the old text
//     listed may only be silenced when the card SHOWS those values (a single
//     dimension's full list inside the subtitle) or a working View details
//     link exposes them. A counts-only summary ("Size 2 · Color 2") or no
//     summary at all hides WHICH options exist — that text stays.
// "Never suppress essential product information solely because a card was
// initially proposed" is enforced here, at composition time, before any send.
const cardCarriesFacts = (product, normalizedLanguage, card) => {
    if (!product || !card) return false;
    const priceText = priceCardPart(product);
    const singlePrice = priceText !== null && !priceText.includes('–');
    const stockSource = stockSourceFor(product);
    const stockShown = Boolean(stockCardToken(stockSource, normalizedLanguage))
        || stockSource?.state === 'UNKNOWN';
    if (!singlePrice || !stockShown) return false;
    if (!product.selectedVariant) {
        const { availableVariants } = availableVariantsFor(product, normalizedLanguage);
        if (availableVariants.length) {
            const summary = variantSummaryPart(product);
            const showsValues = Boolean(summary && summary.values
                && String(card.subtitle || '').includes(summary.full));
            if (!showsValues && !card.detail_url) return false;
        }
    }
    return true;
};

const detailLinkIssues = (link, productId) => {
    if (!link) return ['detail_link_unverified'];
    if (link.state === 'UNKNOWN') return link.url === null ? [] : ['detail_link_unverified'];
    if (link.state !== 'STOREFRONT_VERIFIED' || typeof link.url !== 'string' || !link.url) {
        return ['detail_link_unverified'];
    }
    try {
        const parsed = new URL(link.url);
        if (parsed.protocol !== 'https:') return ['detail_link_unverified'];
        if (!/^\/store\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(parsed.pathname)) return ['detail_link_unverified'];
        if (parsed.searchParams.get('p') !== String(productId)) return ['detail_link_unverified'];
        return [];
    } catch (_) {
        return ['detail_link_unverified'];
    }
};

/**
 * Catalog-first single card (mission §3A): card eligibility is DECOUPLED
 * from explicit photo-request intent. The embedded image is the verified
 * product's OWN tenant-owned row image — the identical authorization the
 * carousel and the gate's productRowAuthorized branch already apply.
 * mediaStatus keeps its exclusive meaning for the RAW photo attachment
 * ("photo dekhao" semantics unchanged); an ordinary product inquiry now
 * produces a card without an explicit media request.
 */
const buildMessengerProductCard = (presentation, only, normalizedLanguage) => {
    if (!only) return null;
    const cardImage = only.image?.state === 'AVAILABLE'
        && isTenantOwnedMediaUrl(only.image.url, presentation.shopId)
        ? only.image.url : null;
    return productCardEntry(presentation, only, cardImage, normalizedLanguage);
};

/**
 * Batch 1b — bounded discovery carousel (03 §1.3, 02 PE-06/PE-10): when
 * retrieval verified MULTIPLE products (category/budget/discovery), emit up to
 * MAX_PRODUCT_CARDS native generic elements instead of leaving the customer a
 * plain text list. Rules, all fail-closed:
 *   - products stay in the existing retrieval/relevance order — nothing is
 *     re-ranked by a signal the app cannot justify;
 *   - every element goes through the SAME productCardEntry as the single
 *     card (mission §4: identical grounding/ownership/pricing/availability):
 *     non-empty verified title required; exact verified price or verified
 *     range or truthful to-confirm wording; KNOWN stock shown, UNKNOWN stated
 *     as needing confirmation; image included only when tenant-owned https
 *     derived from this product's own DTO — never invented or cross-product.
 *     A missing image no longer drops the element (provider-safe image-
 *     optional generic elements; the gate authorizes them by row provenance);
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

// Module-scope conversational pieces, shared by the authoritative full echo
// (renderMessengerProductPresentation) and the post-gate condenser below, so
// the two can never drift in wording.
const selectionPromptFor = (normalizedLanguage) => (normalizedLanguage === 'bn'
    ? 'কোন পণ্যটি চান একটু জানাবেন?'
    : normalizedLanguage === 'en'
        ? 'Which one do you mean?'
        : 'Kon product ta bujhiye bolben?');
const cardPointerFor = (normalizedLanguage) => (normalizedLanguage === 'bn'
    ? 'তথ্যগুলো কার্ডে দেখে নিন।'
    : normalizedLanguage === 'en'
        ? 'The details are on the card.'
        : 'Tothyo gulo card-e dekhe nin.');
const availableVariantsFor = (product, normalizedLanguage = 'mixed') => {
    const variants = product.selectedVariant
        ? (product.variants || []).filter(variant => String(variant.id) === String(product.selectedVariant.id))
        : (product.variants || []);
    const availableVariants = variants
        .filter(variant => variant.availability.state === 'KNOWN'
            && ['IN_STOCK', 'BACKORDER'].includes(variant.availability.value))
        .map(variant => {
            const option = safeLabel(variant.option);
            const value = safeLabel(variant.value);
            const variantPrice = variant.price.state === 'KNOWN' ? formatPrice(variant.price) : null;
            const suffix = variant.availability.value === 'BACKORDER'
                ? (normalizedLanguage === 'bn' ? ' (প্রি-অর্ডার)' : ' (backorder)')
                : '';
            return `${option} ${value}${variantPrice ? ` (${variantPrice})` : ''}${suffix}`.trim();
        })
        .filter(Boolean);
    return { availableVariants, variants };
};
// A selected variant is the one product fact a product-level card CANNOT show
// — which option the customer is standing on. Naming it is §1's "preserve text
// that directly answers the question"; a generic phrasing strands a reader who
// scrolls back later.
const selectedAvailabilitySentence = (product, normalizedLanguage) => {
    if (!product || !product.selectedVariant) return null;
    const { variants } = availableVariantsFor(product, normalizedLanguage);
    const label = `${safeLabel(product.selectedVariant.option)} ${safeLabel(product.selectedVariant.value)}`.trim();
    const selectedUnavailable = variants.some(variant =>
        variant.availability.state === 'KNOWN' && variant.availability.value === 'OUT_OF_STOCK');
    const selectedBackorder = variants.some(variant =>
        variant.availability.state === 'KNOWN' && variant.availability.value === 'BACKORDER');
    const selectedAvailable = variants.some(variant =>
        variant.availability.state === 'KNOWN' && variant.availability.value === 'IN_STOCK');
    if (selectedAvailable) {
        return normalizedLanguage === 'bn' ? `${label} স্টকে আছে।` : `${label} is in stock.`;
    }
    if (selectedBackorder) {
        return normalizedLanguage === 'bn' ? `${label} প্রি-অর্ডার নেওয়া যাবে।` : `${label} is available on backorder.`;
    }
    if (selectedUnavailable) {
        return normalizedLanguage === 'bn' ? `${label} এখন স্টকে নেই।` : `${label} is currently out of stock.`;
    }
    return null;
};
const productEchoLines = (presentation, normalizedLanguage) => presentation.products.map(product => {
    const title = safeLabel(normalizedLanguage === 'bn' ? product.titleBn || product.title : product.title);
    const price = formatPrice(product.price);
    const { availableVariants } = availableVariantsFor(product, normalizedLanguage);
    const optionsLabel = normalizedLanguage === 'bn' ? 'উপলভ্য অপশন:' : 'Available options:';
    const sentence = selectedAvailabilitySentence(product, normalizedLanguage);
    return [
        `${title}${product.selectedVariant ? ` — ${safeLabel(product.selectedVariant.option)} ${safeLabel(product.selectedVariant.value)}` : ''}${price ? ` — ${price}` : ''}`,
        ...(sentence ? [sentence] : []),
        ...(!product.selectedVariant && availableVariants.length ? [`${optionsLabel} ${availableVariants.join(', ')}`] : []),
    ].join('\n');
});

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
    // Card UX refinement (founder mission 2026-12-09 §1): this layer produces
    // the AUTHORITATIVE full echo — the complete grounded facts stay in every
    // consumer's hands (merchant inbox, safety gate, router unit tests, and any
    // lane that does not ship a card). Redundancy suppression is decided LATER,
    // only once a card that actually carries those facts has been gate-
    // AUTHORIZED and is being delivered, via condenseMessengerProductReply.
    // §1 is explicit: never suppress "solely because a card was initially
    // proposed" — so no suppression happens here.
    const lines = productEchoLines(presentation, normalizedLanguage);
    const prompt = selectionPromptFor(normalizedLanguage);
    const fullText = presentation.selection === 'MULTIPLE'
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
        : buildMessengerProductCard(presentation, only, normalizedLanguage);
    // PE-06 (catalog-first update): the raw image attachment is suppressed
    // only when the card itself already embeds the image (a single card or
    // every carousel element). A card without an image, or an explicit photo
    // request whose card omitted it, still delivers the authorized raw photo —
    // the media-request semantics keep serving "photo dekhao" untouched.
    const cardCarriesImage = Boolean(productCard)
        && !Array.isArray(productCard) && Boolean(productCard.image_url);
    const attachments = cardCarriesImage || !authorizedMediaUrl
        ? []
        : [{ type: 'image', url: authorizedMediaUrl, productId: only.id }];
    // `condensed` is the SHORT form that becomes the customer reply ONLY once
    // the gate confirms this exact card is delivered (§1). null here means the
    // text is never suppressible. Computed against THIS card (the proposed one)
    // as a conservative pre-check; the worker re-checks against the authorized
    // card before it can suppress.
    const condensed = condenseMessengerProductReply(presentation, normalizedLanguage, productCard);
    return { text: fullText, fullText, condensed, attachments, productCard };
};

/**
 * Card UX refinement (founder mission 2026-12-09 §1) — the DELIVERED-text
 * condenser. Call this ONLY after the outbound gate has AUTHORIZED the card(s)
 * for this turn, passing exactly those authorized cards. It returns the short
 * customer-facing text (the facts now live on the delivered card) or null to
 * mean "keep the full authoritative echo".
 *
 * Suppresses ONLY when every verified product of the turn has an authorized
 * card that itself carries a single unambiguous price + a stock statement (and,
 * for multi-variant products, shows its full option list or a working View
 * details link). Any missing/forfeited card ⇒ null ⇒ the complete grounded text
 * still goes out. This is what honors §1's "never suppress essential product
 * information solely because a card was initially PROPOSED" — condensation is
 * keyed on DELIVERY, never on proposal.
 */
const condenseMessengerProductReply = (presentation, language, authorizedCard) => {
    if (!presentation || presentation.status !== 'READY') return null;
    if (validateProductPresentation(presentation).length) return null;
    const products = presentation.products || [];
    if (!products.length) return null;
    const cards = !authorizedCard ? []
        : Array.isArray(authorizedCard) ? authorizedCard : [authorizedCard];
    const cardById = new Map();
    for (const card of cards) {
        if (card && card.product_id) cardById.set(String(card.product_id), card);
    }
    const normalizedLanguage = normalizeLanguage(language);
    const deliveredFacts = products.every(product => {
        const card = cardById.get(String(product.id));
        return Boolean(card) && cardCarriesFacts(product, normalizedLanguage, card);
    });
    if (!deliveredFacts) return null;
    if (presentation.selection === 'MULTIPLE') return selectionPromptFor(normalizedLanguage);
    const sentence = selectedAvailabilitySentence(products[0], normalizedLanguage);
    const pointer = cardPointerFor(normalizedLanguage);
    return sentence ? `${sentence}\n${pointer}` : pointer;
};

/**
 * Catalog-first §3E/§4: build cards for the ORDER-MACHINE's own verified
 * candidate list (SELECTING_PRODUCT picker) deterministically from LIVE
 * database rows, through the IDENTICAL productCardEntry bar. The LLM never
 * authors these; ids come from the session's candidates and every row is
 * re-read scoped to the shop. Returns elements plus the verified-product
 * descriptors the outbound gate's productRowAuthorized branch consumes.
 */
const buildCatalogCardsFromRows = (rows, shopId, language = 'mixed', detailUrlById = {}) => {
    const normalizedLanguage = normalizeLanguage(language);
    const verified = (Array.isArray(rows) ? rows : [])
        .filter(row => row && row.id && String(row.shop_id) === String(shopId))
        .slice(0, MAX_PRODUCT_CARDS)
        .map(row => {
            const imageUrl = typeof row.image_url === 'string' && row.image_url
                && isTenantOwnedMediaUrl(row.image_url, shopId) ? row.image_url : null;
            const priceKnown = row.price != null && Number.isFinite(Number(row.price));
            const stockKnown = row.track_quantity === true
                ? 'KNOWN'
                : (row.in_stock === true || row.in_stock === false) ? 'KNOWN' : 'UNKNOWN';
            const pickerDetailUrl = detailUrlById && typeof detailUrlById[String(row.id)] === 'string'
                ? detailUrlById[String(row.id)] : null;
            return {
                id: String(row.id),
                shopId: String(shopId),
                name: String(row.name || ''),
                nameBn: row.name_bn || null,
                imageUrl,
                dto: {
                    id: String(row.id),
                    shopId: String(shopId),
                    title: String(row.name || ''),
                    titleBn: row.name_bn || null,
                    price: priceKnown
                        ? { state: 'KNOWN', amount: Number(row.price), currency: DEFAULT_CURRENCY }
                        : { state: 'UNKNOWN', amount: null, currency: DEFAULT_CURRENCY },
                        attributes: {
                            stock: stockKnown === 'KNOWN'
                                ? {
                                    state: 'KNOWN',
                                    value: row.track_quantity === true
                                    ? (Number(row.quantity) > 0
                                        ? 'IN_STOCK'
                                        : (row.allow_backorder === true && row.in_stock !== false
                                            ? 'BACKORDER'
                                            : 'OUT_OF_STOCK'))
                                    : (row.in_stock === false ? 'OUT_OF_STOCK' : 'IN_STOCK'),
                                }
                            : { state: 'UNKNOWN', value: null },
                    },
                    variants: [],
                    image: { state: imageUrl ? 'AVAILABLE' : 'UNKNOWN', url: imageUrl },
                    detailLink: pickerDetailUrl
                        ? { state: 'STOREFRONT_VERIFIED', url: pickerDetailUrl }
                        : { state: 'UNKNOWN', url: null },
                },
            };
        });
    const cards = verified
        .map(entry => productCardEntry({ shopId: String(shopId) }, entry.dto,
            entry.imageUrl, normalizedLanguage))
        .filter(Boolean);
    return {
        cards,
        verified: verified.map(({ id, shopId: s, name, imageUrl }) => ({ id, shopId: s, name, imageUrl })),
        allowedUrls: verified.map(entry => entry.imageUrl).filter(Boolean),
    };
};

module.exports = {
    SCHEMA_VERSION,
    DEFAULT_CURRENCY,
    MAX_PRODUCT_CARDS,
    buildCatalogCardsFromRows,
    // Contextual-commerce §6: the SAME inflection-aware option-value matcher the
    // presentation lane uses, exported so the order step machine can resolve a
    // typed variant answer ("32", "32 size", "নীলটা") to the exact catalog row a
    // tap would bind — one matcher, one truth, no parallel implementation.
    optionValueAppears,
    buildProductPresentation,
    buildMessengerProductCard,
    buildMessengerProductCardList,
    renderMessengerProductPresentation,
    condenseMessengerProductReply,
    // M06 R6: the router's combination listing formats variant prices with the
    // SAME formatter as the echo — one price vocabulary, no parallel format.
    formatPrice,
    validateProductPresentation,
    // Exported for the draft-approve rehydration (conversation.controller): the
    // SAME link authorization predicate the presentation bar applies — one rule,
    // both lanes, no parallel policy.
    detailLinkIssues,
};
