'use strict';

process.env.NODE_ENV = 'test';
process.env.API_URL = 'https://api.easymod.tech';
process.env.PUBLIC_ASSET_URL = 'https://api.easymod.tech';

const grounding = require('src/modules/ai/grounding');
const {
    buildProductPresentation,
    renderMessengerProductPresentation,
    validateProductPresentation,
} = require('src/modules/ai/product-experience/product-presentation');

const SHOP = 'shop-a';

const product = (overrides = {}) => ({
    id: 'p-1',
    shop_id: SHOP,
    name: 'Classic Blue Denim Jacket',
    name_bn: 'ক্লাসিক নীল ডেনিম জ্যাকেট',
    category: 'jacket',
    price: 3200,
    is_active: true,
    in_stock: true,
    track_quantity: false,
    quantity: 0,
    variants: [{ id: 'v-xl', option_name: 'Size', option_value: 'XL', price: null, quantity: 2, is_active: true }],
    images: [],
    image_url: 'https://api.easymod.tech/uploads/product-images/shop-a/jacket.jpg',
    tags: [],
    ai_material: 'cotton',
    ...overrides,
});

const evidenceFor = (products, message = 'Classic Blue Denim Jacket price?') =>
    grounding.resolveProductEvidence({ shopId: SHOP, message, candidates: products });

describe('channel-neutral product presentation', () => {
    test('only verified catalog evidence becomes a presentation payload', () => {
        const presentation = buildProductPresentation(evidenceFor([product()]));

        expect(presentation.schemaVersion).toBe('1');
        expect(presentation.shopId).toBe(SHOP);
        expect(presentation.status).toBe('READY');
        expect(presentation.products[0].price).toEqual({ state: 'KNOWN', amount: 3200, currency: 'BDT' });
        expect(presentation.products[0].variants).toEqual([expect.objectContaining({
            id: 'v-xl', value: 'XL', availability: { state: 'KNOWN', value: 'IN_STOCK' },
        })]);
        expect(presentation.products[0].image).toEqual({
            state: 'AVAILABLE', url: 'https://api.easymod.tech/uploads/product-images/shop-a/jacket.jpg',
        });
        expect(presentation.products[0].detailLink).toEqual({ state: 'UNKNOWN', url: null });
        expect(validateProductPresentation(presentation)).toEqual([]);
    });

    test('a sold-out parent product keeps every variant unavailable', () => {
        const message = 'Classic Blue Denim Jacket XL size price?';
        const presentation = buildProductPresentation(evidenceFor([product({ in_stock: false })], message), { message });
        const payload = renderMessengerProductPresentation(presentation, 'en');

        expect(presentation.products[0].attributes.stock).toEqual({ state: 'KNOWN', value: 'OUT_OF_STOCK' });
        expect(presentation.products[0].variants[0].availability).toEqual({ state: 'KNOWN', value: 'OUT_OF_STOCK' });
        // Card-UX: the sentence now NAMES the requested option (the one fact a
        // product-level card cannot show); no-card-suppression applies because
        // the price is unknown here, so the full echo still carries it.
        expect(payload.text).toContain('Size XL is currently out of stock.');
        expect(payload.text).not.toContain('Size XL is in stock.');
    });

    test('multi-product Messenger rendering asks the customer to choose and sends no arbitrary image', () => {
        const presentation = buildProductPresentation(evidenceFor([
            product(),
            product({ id: 'p-2', name: 'Premium Black Denim Jacket', price: 2400, image_url: 'https://api.easymod.tech/uploads/product-images/shop-a/panjabi.jpg', variants: [] }),
        ], 'denim jacket price?'));

        const payload = renderMessengerProductPresentation(presentation, 'en');

        expect(presentation.selection).toBe('MULTIPLE');
        // The render layer is the AUTHORITATIVE full echo (grounded facts are
        // always present here); condensation to the prompt-only short text is a
        // SEPARATE post-gate decision (condenseMessengerProductReply).
        expect(payload.text).toContain('Classic Blue Denim Jacket');
        expect(payload.text).toContain('Premium Black Denim Jacket');
        expect(payload.text).toContain('Which one');
        expect(payload.attachments).toEqual([]);
    });

    test('Messenger rendering carries the one authorized image inside the PE-06 card', () => {
        const evidence = evidenceFor([product()], 'Classic Blue Denim Jacket photo please');
        const presentation = buildProductPresentation(evidence);
        const payload = renderMessengerProductPresentation(presentation, 'mixed');

        // Single specific product with KNOWN price/stock: the image already
        // authorized for this product now ships as the card's generic element,
        // and never as a duplicate raw attachment next to it.
        expect(payload.productCard).toEqual({
            product_id: 'p-1',
            title: 'Classic Blue Denim Jacket',
            subtitle: '৳3,200 · In stock',
            image_url: 'https://api.easymod.tech/uploads/product-images/shop-a/jacket.jpg',
        });
        expect(payload.attachments).toEqual([]);
    });

    test('explicit XL price uses the verified XL price and never the parent price', () => {
        const message = 'Classic Blue Denim Jacket XL size price?';
        const evidence = evidenceFor([product({
            variants: [
                { id: 'v-m', option_name: 'Size', option_value: 'M', price: 3200, quantity: 2, is_active: true },
                { id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 3300, quantity: 1, is_active: true },
            ],
        })], message);
        const presentation = buildProductPresentation(evidence, { message, language: 'english' });
        const payload = renderMessengerProductPresentation(presentation, 'english');

        expect(presentation.products[0].price).toEqual({ state: 'KNOWN', amount: 3300, currency: 'BDT' });
        expect(presentation.products[0].selectedVariant).toEqual({ id: 'v-xl', option: 'Size', value: 'XL' });
        // Authoritative echo carries the XL price and names the selected option.
        // The card (built for delivery) shows the same single price.
        expect(payload.productCard.subtitle).toContain('৳3,300');
        expect(payload.text).toContain('XL — ৳3,300');
        expect(payload.text).toContain('Size XL is in stock.');
        expect(payload.text).not.toContain('৳3,200');
    });

    test.each([
        ['W32 hobe?', '32', 'v-32'],
        ['সাইজ ৪৪', '44', 'v-44'],
    ])('selects the current numeric size request %s', (message, optionValue, variantId) => {
        const evidence = grounding.resolveContextualAttributeEvidence({
            shopId: SHOP,
            message,
            contextProducts: [product({
                variants: [
                    { id: variantId, option_name: 'Size', option_value: optionValue, price: 3300, quantity: 2, is_active: true },
                    { id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 3400, quantity: 1, is_active: true },
                ],
            })],
        });
        const presentation = buildProductPresentation(evidence, { message, language: 'en' });
        const payload = renderMessengerProductPresentation(presentation, 'en');

        expect(presentation.products[0].selectedVariant).toEqual(expect.objectContaining({ id: variantId, value: optionValue }));
        expect(presentation.products[0].price).toEqual({ state: 'KNOWN', amount: 3300, currency: 'BDT' });
        expect(payload.text).toContain(`Size ${optionValue}`);
    });

    // Bengali customer turns carry the option word inflected with its
    // determiner ("নীলটা" = "the blue one"). The matcher must stem the MESSAGE
    // token (same suffix list product-evidence accepted) — an exact-boundary
    //-only match silently dropped every suffixed variant reference.
    test.each([
        ['নীলটা দাম কত?', 'নীল', 'v-blue'],
        ['লালটা আছে?', 'লাল', 'v-red'],
        ['সাদাটা কি স্টকে আছে?', 'সাদা', 'v-white'],
        ['নীলটা।', 'নীল', 'v-blue'],
        ['লালটাকে দাও', 'লাল', 'v-red'],
    ])('selects the color named inflected in %s', (message, optionValue, variantId) => {
        const evidence = grounding.resolveContextualAttributeEvidence({
            shopId: SHOP,
            message,
            contextProducts: [product({
                variants: [
                    { id: variantId, option_name: 'Color', option_value: optionValue, price: 1290, quantity: 3, is_active: true },
                    { id: 'v-black', option_name: 'Color', option_value: 'কালো', price: 1350, quantity: 1, is_active: true },
                ],
            })],
        });
        const presentation = buildProductPresentation(evidence, { message, language: 'bn' });

        expect(presentation.products[0].selectedVariant).toEqual(
            expect.objectContaining({ id: variantId, value: optionValue }),
        );
    });

    // Stemming may only ADD matches for inflections of the same word — a token
    // that merely CONTAINS another value's stem must not create a selection.
    test('does not stem a different word into a variant match', () => {
        const message = 'চাদরটা আছে?';
        const evidence = grounding.resolveContextualAttributeEvidence({
            shopId: SHOP,
            message,
            contextProducts: [product({
                variants: [
                    { id: 'v-white', option_name: 'Color', option_value: 'সাদা', price: 1290, quantity: 3, is_active: true },
                ],
            })],
        });
        const presentation = buildProductPresentation(evidence, { message, language: 'bn' });

        expect(presentation.products[0].selectedVariant).toBeNull();
    });

    // Hazard from review: single-suffix stems need a 3-codepoint floor, so the
    // common word "কার" must never open a two-letter option value "কা".
    test('does not let a one-letter suffix stem open a two-letter option value', () => {
        const message = 'কার দেখাও';
        const evidence = grounding.resolveContextualAttributeEvidence({
            shopId: SHOP,
            message,
            contextProducts: [product({
                variants: [
                    { id: 'v-ka', option_name: 'Size', option_value: 'কা', price: 1290, quantity: 3, is_active: true },
                    { id: 'v-7', option_name: 'Size', option_value: '৭', price: 1350, quantity: 1, is_active: true },
                ],
            })],
        });
        const presentation = buildProductPresentation(evidence, { message, language: 'bn' });

        expect(presentation.products[0].selectedVariant).toBeNull();
    });

    test('does not select a waist size when multiple color variants share it', () => {
        const message = 'W32 hobe?';
        const evidence = grounding.resolveContextualAttributeEvidence({
            shopId: SHOP,
            message,
            contextProducts: [product({
                variants: [
                    { id: 'v-32-blue', option_name: 'Size', option_value: '32', price: 3300, quantity: 2, is_active: true, color: 'blue' },
                    { id: 'v-32-black', option_name: 'Size', option_value: '32', price: 3400, quantity: 1, is_active: true, color: 'black' },
                ],
            })],
        });
        const presentation = buildProductPresentation(evidence, { message, language: 'en' });

        expect(presentation.products[0].selectedVariant).toBeNull();
        expect(presentation.products[0].price).toEqual({ state: 'UNKNOWN', amount: null, currency: 'BDT' });
    });

    test('a live matching prior selection remains selected on a follow-up', () => {
        const evidence = grounding.resolveContextualAttributeEvidence({
            shopId: SHOP,
            message: 'price?',
            contextProducts: [product({
                variants: [
                    { id: 'v-m', option_name: 'Size', option_value: 'M', price: 3200, quantity: 2, is_active: true },
                    { id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 3300, quantity: 1, is_active: true },
                ],
            })],
        });
        const presentation = buildProductPresentation(evidence, {
            message: 'price?',
            language: 'english',
            selectedVariants: { 'p-1': { id: 'v-xl', option: 'Size', value: 'XL' } },
        });
        const payload = renderMessengerProductPresentation(presentation, 'english');

        expect(presentation.products[0].selectedVariant).toEqual({ id: 'v-xl', option: 'Size', value: 'XL' });
        // Card-UX: the selected option is named in the surviving sentence; the
        // price rides the card. The complete echo (title — Size XL — ৳3,300)
        // stays available as fullText for the forfeit/draft lanes.
        expect(payload.text).toContain('Size XL is in stock.');
        expect(payload.productCard.subtitle).toContain('৳3,300');
        expect(payload.fullText).toContain('XL — ৳3,300');
        expect(payload.text).not.toContain('৳3,200');
    });

    test.each(['size L price?', 'XL or M price?', 'সাইজ L দাম?', 'সাইজ ৪২ দাম?'])(
        'an unknown or conflicting current variant request clears a prior selection: %s',
        message => {
            const evidence = grounding.resolveContextualAttributeEvidence({
                shopId: SHOP,
                message,
                contextProducts: [product({
                    variants: [
                        { id: 'v-m', option_name: 'Size', option_value: 'M', price: 3200, quantity: 2, is_active: true },
                        { id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 3300, quantity: 1, is_active: true },
                    ],
                })],
            });
            const presentation = buildProductPresentation(evidence, {
                message,
                language: 'english',
                selectedVariants: { 'p-1': { id: 'v-xl', option: 'Size', value: 'XL' } },
            });
            const payload = renderMessengerProductPresentation(presentation, 'english');

            expect(presentation.products[0].selectedVariant).toBeNull();
            expect(presentation.products[0].price).toEqual({ state: 'UNKNOWN', amount: null, currency: 'BDT' });
            expect(payload.text).not.toContain('XL — ৳3,300');
        },
    );

    test('generic presentation lists distinct variant prices and suppresses an ambiguous parent price', () => {
        const evidence = evidenceFor([product({
            variants: [
                { id: 'v-m', option_name: 'Size', option_value: 'M', price: 3200, quantity: 2, is_active: true },
                { id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 3300, quantity: 1, is_active: true },
            ],
        })], 'Classic Blue Denim Jacket');
        const presentation = buildProductPresentation(evidence);
        const payload = renderMessengerProductPresentation(presentation, 'en');

        expect(presentation.products[0].price).toEqual({ state: 'UNKNOWN', amount: null, currency: 'BDT' });
        expect(payload.text).toContain('M (৳3,200)');
        expect(payload.text).toContain('XL (৳3,300)');
    });

    test('Bangla display uses the merchant Bangla title and normalized language labels', () => {
        const presentation = buildProductPresentation(evidenceFor([product()]), { language: 'bangla' });
        const payload = renderMessengerProductPresentation(presentation, 'bangla');

        expect(presentation.language).toBe('bn');
        // Render layer = authoritative full echo, so the Bangla title and the
        // normalized Bangla option label are both present in the text (and the
        // card carries the Bangla title too).
        expect(payload.productCard.title).toContain('ক্লাসিক নীল ডেনিম জ্যাকেট');
        expect(payload.text).toContain('ক্লাসিক নীল ডেনিম জ্যাকেট');
        expect(payload.text).toContain('উপলভ্য অপশন:');
    });

    test('presentation validator rejects malformed fact states and media ownership', () => {
        const presentation = buildProductPresentation(evidenceFor([product()]));
        presentation.products[0].variants[0].availability.state = 'MAYBE';
        presentation.products[0].image.url = 'https://api.easymod.tech/uploads/product-images/shop-b/other.jpg';

        expect(validateProductPresentation(presentation)).toEqual(expect.arrayContaining([
            'variant_availability_state_invalid',
            'product_image_invalid',
        ]));
    });

    test('unverified AI attributes and missing prices are not promoted to facts', () => {
        const presentation = buildProductPresentation(evidenceFor([product({ price: null })]));

        expect(presentation.products[0].price).toEqual({ state: 'UNKNOWN', amount: null, currency: 'BDT' });
        expect(presentation.products[0].attributes.material).toEqual({ state: 'UNCERTAIN', value: 'cotton' });
    });
});

// PE-06: ONE native generic product card on the Messenger reply path. The card
// only exists when the turn resolves to a SINGLE specific product with a known
// price, a KNOWN stock state and the one tenant-owned https image already
// authorized for attachment delivery. Every other case must return exactly
// today's output — never a half-card.
describe('Messenger generic product card (PE-06)', () => {
    const CARD_IMAGE = 'https://api.easymod.tech/uploads/product-images/shop-a/jacket.jpg';
    const photoProduct = (overrides = {}) => product({ variants: [], ...overrides });

    const renderPhoto = (overrides, { message = 'Classic Blue Denim Jacket photo?', ...options } = {}) => {
        const evidence = evidenceFor([photoProduct(overrides)], message);
        const presentation = buildProductPresentation(evidence, { message, ...options });
        return { evidence, presentation, payload: renderMessengerProductPresentation(presentation, options.language || 'en') };
    };

    test('a single specific product with price, stock and authorized image renders one card', () => {
        const { presentation, payload } = renderPhoto();

        expect(presentation.media.state).toBe('AVAILABLE');
        expect(payload.productCard).toEqual({
            product_id: 'p-1',
            title: 'Classic Blue Denim Jacket',
            subtitle: '৳3,200 · In stock',
            image_url: CARD_IMAGE,        });
        // PE-06 rule: the card carries the image inside the generic element —
        // the raw image attachment must not duplicate it. Render keeps the
        // authoritative echo (condensation is post-gate, see the §1 suite).
        expect(payload.attachments).toEqual([]);
        expect(payload.text).toContain('Classic Blue Denim Jacket — ৳3,200');
    });

    // Founder mission §3A/§9(1): catalog-first — an ORDINARY price inquiry
    // (no media-request semantics at all) must still produce the card.
    test('ordinary price inquiry without any photo intent renders the single card', () => {
        const message = 'Classic Blue Denim Jacket er dam koto?';
        const { evidence, payload } = renderPhoto({}, { message });

        expect(evidence.mediaStatus).toBe('NOT_REQUESTED');
        expect(payload.productCard).toEqual({
            product_id: 'p-1',
            title: 'Classic Blue Denim Jacket',
            subtitle: '৳3,200 · In stock',
            image_url: CARD_IMAGE,
        });
        expect(payload.attachments).toEqual([]);
    });

    test('buildCatalogCardsFromRows renders the order-picker set through the identical bar', () => {
        const { buildCatalogCardsFromRows } = require('src/modules/ai/product-experience/product-presentation');
        const rows = [
            { id: 'p-1', shop_id: 'shop-a', name: 'Denim Jeans', name_bn: null, price: 1290, track_quantity: true, quantity: 6, in_stock: true, image_url: 'https://api.easymod.tech/uploads/product-images/shop-a/jeans.jpg' },
            { id: 'p-2', shop_id: 'shop-a', name: 'Hoodie', name_bn: 'হুডি', price: null, track_quantity: false, in_stock: null, image_url: 'https://evil.example.com/x.jpg' },
            { id: 'p-3', shop_id: 'shop-B', name: 'Other tenant', price: 10, image_url: null },
        ];
        const built = buildCatalogCardsFromRows(rows, 'shop-a', 'bn');

        // Row p-3 is dropped (shop-scoped), never silently included.
        expect(built.cards.map((c) => c.product_id)).toEqual(['p-1', 'p-2']);
        expect(built.cards[0].subtitle).toContain('৳1,290');
        expect(built.cards[0].image_url).toContain('jeans.jpg');
        // Unknown price + unknown stock: truthful labels, no foreign image leak.
        expect(built.cards[1].subtitle).toContain('দাম টিম নিশ্চিত করবে');
        expect(built.cards[1].subtitle).toContain('স্টক যাচাই প্রয়োজন');
        expect(built.cards[1].image_url).toBeUndefined();
        expect(JSON.stringify(built.cards)).not.toContain('evil.example.com');
        expect(built.verified).toHaveLength(2);
        expect(built.allowedUrls).toEqual(['https://api.easymod.tech/uploads/product-images/shop-a/jeans.jpg']);
    });

    test('a selected variant card uses the variant price and its own availability', () => {
        const message = 'Classic Blue Denim Jacket XL size photo?';
        const { presentation, payload } = renderPhoto({
            variants: [{ id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 3300, quantity: 1, is_active: true }],
        }, { message });

        expect(presentation.products[0].selectedVariant).toEqual({ id: 'v-xl', option: 'Size', value: 'XL' });
        expect(payload.productCard).toEqual({
            product_id: 'p-1',
            title: 'Classic Blue Denim Jacket',
            subtitle: '৳3,300 · In stock',
            image_url: CARD_IMAGE,
        });
        expect(payload.attachments).toEqual([]);
    });

    test('an out-of-stock card states the truthful stock token', () => {
        const { payload } = renderPhoto({ in_stock: false });

        expect(payload.productCard).toEqual(expect.objectContaining({
            subtitle: '৳3,200 · Out of stock',
        }));
    });

    test('a sold-out selected variant never claims In stock', () => {
        const message = 'Classic Blue Denim Jacket XL size photo?';
        const { payload } = renderPhoto({
            in_stock: false,
            variants: [{ id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 3300, quantity: 1, is_active: true }],
        }, { message });

        expect(payload.productCard).toEqual(expect.objectContaining({
            subtitle: '৳3,300 · Out of stock',
        }));
    });

    test('Bangla rendering uses the Bangla title and stock token', () => {
        const { payload } = renderPhoto({}, { language: 'bangla' });

        expect(payload.productCard.title).toBe('ক্লাসিক নীল ডেনিম জ্যাকেট');
        expect(payload.productCard.subtitle).toBe('৳3,200 · স্টকে আছে');
    });

    test('catalog-first: missing image no longer drops the card — provider-safe image-less element', () => {
        const { evidence, payload } = renderPhoto({ image_url: null });

        expect(evidence.mediaStatus).toBe('UNAVAILABLE');
        expect(payload.productCard).not.toBeNull();
        expect(payload.productCard.image_url).toBeUndefined();
        expect(payload.productCard.subtitle).toContain('৳3,200');
        // No raw photo attachment is invented for an unavailable image.
        expect(payload.attachments).toEqual([]);
        expect(payload.text).toContain('Classic Blue Denim Jacket');
    });

    // Batch 1b replaces this 1a fallback: MULTIPLE now emits the bounded
    // carousel (≤3) built from each product's OWN authorized image — still never
    // a raw image attachment next to cards. The no-arbitrary-image rule moves
    // from "no card" to "every card image is that product's tenant-owned row URL".
    test('multiple products render the bounded carousel and never a raw image', () => {
        const message = 'denim jacket photo?';
        const evidence = evidenceFor([
            photoProduct({ id: 'p-1', name: 'Classic Blue Denim Jacket' }),
            photoProduct({ id: 'p-2', name: 'Premium Black Denim Jacket', image_url: 'https://api.easymod.tech/uploads/product-images/shop-a/panjabi.jpg' }),
        ], message);
        const presentation = buildProductPresentation(evidence, { message });
        const payload = renderMessengerProductPresentation(presentation, 'en');

        expect(presentation.selection).toBe('MULTIPLE');
        expect(Array.isArray(payload.productCard)).toBe(true);
        expect(payload.productCard).toHaveLength(2);
        expect(payload.productCard.map(card => card.image_url)).toEqual([
            CARD_IMAGE,
            'https://api.easymod.tech/uploads/product-images/shop-a/panjabi.jpg',
        ]);
        expect(payload.attachments).toEqual([]);
    });

    test('catalog-first: unknown price states "Price to confirm" — never a dropped card, never a number', () => {
        const { payload } = renderPhoto({ price: null });

        expect(payload.productCard).not.toBeNull();
        expect(payload.productCard.subtitle).toContain('Price to confirm');
        expect(payload.productCard.subtitle).not.toMatch(/৳\d/);
        // Card embeds its own authorized image → no duplicate raw attachment.
        expect(payload.productCard.image_url).toBe(CARD_IMAGE);
        expect(payload.attachments).toEqual([]);
    });

    test('fallback when variant pricing makes the parent price ambiguous', () => {
        const message = 'Classic Blue Denim Jacket photo?';
        const evidence = evidenceFor([product({
            variants: [
                { id: 'v-m', option_name: 'Size', option_value: 'M', price: 3200, quantity: 2, is_active: true },
                { id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 3300, quantity: 1, is_active: true },
            ],
        })], message);
        const presentation = buildProductPresentation(evidence, { message });
        const payload = renderMessengerProductPresentation(presentation, 'en');

        expect(presentation.products[0].price.state).toBe('UNKNOWN');
        // Verified variant prices form an authoritative RANGE on the card.
        expect(payload.productCard).not.toBeNull();
        expect(payload.productCard.subtitle).toContain('৳3,200–৳3,300');
        expect(payload.attachments).toEqual([]);
    });

    test('catalog-first: unknown stock states "Stock to confirm" — no invented token, no dropped card', () => {
        const { evidence, payload } = renderPhoto({ in_stock: null, quantity: 0 });

        expect(evidence.verifiedProducts[0].facts.stock.state).toBe('UNKNOWN');
        expect(payload.productCard).not.toBeNull();
        expect(payload.productCard.subtitle).toContain('Stock to confirm');
        expect(payload.productCard.subtitle).not.toMatch(/in stock|out of stock|স্টকে/i);
        expect(payload.attachments).toEqual([]);
    });

    test('card title and subtitle stay inside the Meta 80-char generic-element budget', () => {
        const longName = `Classic Blue Denim Jacket ${'সূতি'.repeat(60)}`;
        const message = 'Classic Blue Denim Jacket photo?';
        const evidence = evidenceFor([photoProduct({ name: longName })], message);
        const presentation = buildProductPresentation(evidence, { message });
        const payload = renderMessengerProductPresentation(presentation, 'en');

        expect(payload.productCard).not.toBeNull();
        expect(payload.productCard.title).toHaveLength(80);
        expect(payload.productCard.subtitle.length).toBeLessThanOrEqual(80);
    });

    test('a blocked presentation yields neither text payload nor card', () => {
        const evidence = evidenceFor([], 'unmatched product photo?');
        const presentation = buildProductPresentation(evidence);
        const payload = renderMessengerProductPresentation(presentation, 'en');

        expect(presentation.status).toBe('BLOCKED');
        expect(payload).toEqual({ text: null, attachments: [], productCard: null });
    });
});

// Batch 1b (PE-06 carousel, 03 §1.3): a discovery turn that verified MULTIPLE
// products emits a BOUNDED carousel — up to 3 native generic cards, each from
// its own authorized DTO fields. 3 is a ceiling, never a quota: fewer verified
// → fewer cards, none eligible → text only, and the order is the retrieval
// order the app can justify. The Batch 1a single-product path is untouched.
describe('Messenger bounded product carousel (Batch 1b, PE-06 ≤3)', () => {
    const tenantImage = (slug) => `https://api.easymod.tech/uploads/product-images/shop-a/${slug}.jpg`;
    // Shared identifying terms proven by the existing MULTIPLE cases: both rows
    // verify against "denim jacket" so the presentation selection is MULTIPLE.
    const discoveryProduct = (index, over = {}) => product({
        id: `p-${index}`,
        name: `Denim Jacket Model ${index}`,
        name_bn: `ডেনিম জ্যাকেট মডেল ${index}`,
        price: 1100 + index * 100,
        variants: [],
        image_url: tenantImage(`p-${index}`),
        ...over,
    });

    const photoForSingle = () => product({ variants: [] });

    const renderDiscovery = (products, {
        message = 'denim jacket price?', language = 'en', interactionOptions = null, ...options
    } = {}) => {
        const evidence = evidenceFor(products, message);
        const presentation = buildProductPresentation(evidence, { message, language, ...options });
        return {
            evidence,
            presentation,
            payload: renderMessengerProductPresentation(presentation, language, { interactionOptions }),
        };
    };

    test('two verified products render two cards, three render three (elements ≤3)', () => {
        const two = renderDiscovery([discoveryProduct(1), discoveryProduct(2)]);
        expect(two.presentation.selection).toBe('MULTIPLE');
        expect(Array.isArray(two.payload.productCard)).toBe(true);
        expect(two.payload.productCard).toHaveLength(2);
        expect(two.payload.productCard[0]).toEqual({
            product_id: 'p-1',
            title: 'Denim Jacket Model 1',
            subtitle: '৳1,200 · In stock',
            image_url: tenantImage('p-1'),
        });

        const three = renderDiscovery([discoveryProduct(1), discoveryProduct(2), discoveryProduct(3)]);
        expect(three.payload.productCard).toHaveLength(3);
        expect(three.payload.attachments).toEqual([]);
    });

    test('the cap is a ceiling: five verified eligible products still render exactly 3', () => {
        const { payload } = renderDiscovery(
            [1, 2, 3, 4, 5].map(index => discoveryProduct(index)),
        );
        expect(payload.productCard).toHaveLength(3);
        // Retrieval order preserved — the app never re-ranks by anything it
        // cannot justify (03 §1.1: presentation is app-controlled, deterministic).
        expect(payload.productCard.map(card => card.product_id)).toEqual(['p-1', 'p-2', 'p-3']);
    });

    test('catalog-first: missing or foreign images lose the IMAGE, never the verified product', () => {
        const { payload } = renderDiscovery([
            discoveryProduct(1),
            discoveryProduct(2, { image_url: null }),
            discoveryProduct(3, { image_url: 'https://evil.example.com/stolen.jpg' }),
        ]);
        // All three verified products present; only p-1 carries an image.
        expect(payload.productCard.map(card => card.product_id)).toEqual(['p-1', 'p-2', 'p-3']);
        expect(payload.productCard[0].image_url).toBe(tenantImage('p-1'));
        expect(payload.productCard[1].image_url).toBeUndefined();
        expect(payload.productCard[2].image_url).toBeUndefined();
        // no leaked image from the missing/foreign rows
        expect(JSON.stringify(payload.productCard)).not.toContain('stolen.jpg');
        expect(payload.attachments).toEqual([]);
    });

    test('catalog-first: variant-ambiguous price renders a verified RANGE, not a dropped card', () => {
        const { payload } = renderDiscovery([
            discoveryProduct(1),
            discoveryProduct(2, {
                variants: [
                    { id: 'v-m', option_name: 'Size', option_value: 'M', price: 2100, quantity: 1, is_active: true },
                    { id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 2300, quantity: 1, is_active: true },
                ],
            }),
        ]);
        expect(payload.productCard).toHaveLength(2);
        expect(payload.productCard[1].subtitle).toContain('৳2,100–৳2,300');
    });

    test('text-only discovery fallback survives for genuinely uncardable turns (empty verified set)', () => {
        // Under catalog-first rules an image-less verified product still gets
        // a provider-safe element; the honest text-only path is reserved for
        // turns with NO verified product at all (the MULTIPLE branch with an
        // empty eligible set can no longer occur from verified rows alone).
        const { payload } = renderDiscovery([
            discoveryProduct(1, { image_url: null }),
            discoveryProduct(2, { image_url: null }),
        ]);
        expect(payload.productCard).toHaveLength(2);
        expect(payload.productCard.every(card => !card.image_url)).toBe(true);
        expect(payload.attachments).toEqual([]);
        expect(payload.text).toContain('Denim Jacket Model 1');
        expect(payload.text).toContain('Which one');
    });

    test('unknown stock renders a truthful to-confirm label instead of an invented token', () => {
        const { payload } = renderDiscovery([
            discoveryProduct(1),
            discoveryProduct(2, { in_stock: null, quantity: 0 }),
        ]);
        expect(payload.productCard).toHaveLength(2);
        expect(payload.productCard[1].subtitle).toContain('Stock to confirm');
        expect(payload.productCard[1].subtitle).not.toMatch(/In stock|Out of stock/i);
    });

    test('carousel titles and subtitles stay inside the Meta 80-char element budget', () => {
        const { payload } = renderDiscovery([
            discoveryProduct(1, { name: `Denim Jacket Model 1 ${'সূতি'.repeat(60)}` }),
            discoveryProduct(2, { name: `Denim Jacket Model 2 ${'সূতি'.repeat(60)}` }),
        ]);
        for (const card of payload.productCard) {
            expect(card.title.length).toBeLessThanOrEqual(80);
            expect(card.subtitle.length).toBeLessThanOrEqual(80);
        }
    });

    test('Bangla discovery carousel uses Bangla titles and stock tokens', () => {
        const { payload } = renderDiscovery(
            [discoveryProduct(1), discoveryProduct(2)],
            { language: 'bangla' },
        );
        expect(payload.productCard).toHaveLength(2);
        expect(payload.productCard[0].title).toBe('ডেনিম জ্যাকেট মডেল 1');
        expect(payload.productCard[0].subtitle).toBe('৳1,200 · স্টকে আছে');
    });

    // Batch 1a regression pin: a SINGLE verified product keeps returning the
    // object (never an array), byte-identical to the shipped card shape.
    test('the single-product card stays an object, byte-identical to Batch 1a', () => {
        const evidence = evidenceFor([photoForSingle()], 'Classic Blue Denim Jacket photo?');
        const presentation = buildProductPresentation(evidence);
        const payload = renderMessengerProductPresentation(presentation, 'en');

        expect(Array.isArray(payload.productCard)).toBe(false);
        expect(JSON.stringify(payload.productCard))
            .toBe(JSON.stringify({
                product_id: 'p-1',
                title: 'Classic Blue Denim Jacket',
                subtitle: '৳3,200 · In stock',
                image_url: 'https://api.easymod.tech/uploads/product-images/shop-a/jacket.jpg',
            }));
    });

    // Sibling-lane seam: interaction options ride the card as VERBATIM data.
    // This lane never defines interaction kinds and never sends options to the
    // wire (the provider reads only title/subtitle/image_url); the interactions
    // lane owns the PRODUCT_SELECTION contract and populates this list.
    test('an interaction-options seam passes options through, uninterpreted', () => {
        const { payload } = renderDiscovery(
            [discoveryProduct(1), discoveryProduct(2)],
            {
                interactionOptions: [
                    { product_id: 'p-2', options: [{ option_id: 'select:2', title: 'Product 2' }] },
                ],
            },
        );
        expect(payload.productCard[0].options).toBeUndefined();
        expect(payload.productCard[1].options).toEqual([{ option_id: 'select:2', title: 'Product 2' }]);
    });
});

// Card UX refinement (founder mission 2026-12-09 §1/§2/§3). Separate describe so
// the shipped Batch 1a/1b pins above stay untouched.
describe('Card UX refinement — variant summary, View details, post-gate condense', () => {
    const { condenseMessengerProductReply } = require('src/modules/ai/product-experience/product-presentation');

    test('§2: a compact in-stock variant summary is added to the card subtitle', () => {
        const message = 'Classic Blue Denim Jacket';
        const evidence = evidenceFor([product({
            variants: [
                { id: 'v-28', option_name: 'Size', option_value: '28', price: 3200, quantity: 2, is_active: true },
                { id: 'v-30', option_name: 'Size', option_value: '30', price: 3200, quantity: 2, is_active: true },
                { id: 'v-32', option_name: 'Size', option_value: '32', price: 3200, quantity: 0, is_active: true },
            ],
        })], message);
        const presentation = buildProductPresentation(evidence, { message, language: 'en' });
        const payload = renderMessengerProductPresentation(presentation, 'en');
        // Only IN-STOCK option values (28, 30) appear; the sold-out 32 never does
        // (§2: distinguish available from out-of-stock; never imply it exists).
        expect(payload.productCard.subtitle).toContain('Size: 28, 30');
        expect(payload.productCard.subtitle).not.toContain('32');
        expect(payload.productCard.subtitle.length).toBeLessThanOrEqual(80);
    });

    test('§3: a STOREFRONT_VERIFIED detail link rides the imaged card as detail_url', () => {
        const message = 'Classic Blue Denim Jacket';
        const evidence = evidenceFor([product()], message);
        const presentation = buildProductPresentation(evidence, { message, language: 'en' });
        presentation.products[0].detailLink = {
            state: 'STOREFRONT_VERIFIED',
            url: 'https://app.easymod.test/store/easystyle?p=p-1',
        };
        const payload = renderMessengerProductPresentation(presentation, 'en');
        expect(payload.productCard.detail_url).toBe('https://app.easymod.test/store/easystyle?p=p-1');
        // Mission §6: the button label is language-aware like every other card
        // string, and inside Meta's 20-char button-title cap.
        expect(payload.productCard.detail_label).toBe('View details');
    });

    test('§3/§6: a Bangla verified card ships the Bangla detail label', () => {
        const message = 'ক্লাসিক নীল ডেনিম জ্যাকেট';
        const evidence = evidenceFor([product()], message);
        const presentation = buildProductPresentation(evidence, { message, language: 'bn' });
        presentation.products[0].detailLink = {
            state: 'STOREFRONT_VERIFIED',
            url: 'https://app.easymod.test/store/easystyle?p=p-1',
        };
        const payload = renderMessengerProductPresentation(presentation, 'bn');
        expect(payload.productCard.detail_url).toBe('https://app.easymod.test/store/easystyle?p=p-1');
        expect(payload.productCard.detail_label).toBe('বিস্তারিত দেখুন');
        expect(payload.productCard.detail_label.length).toBeLessThanOrEqual(20);
    });

    test('§3/§4: a card without an image never carries a detail_url (Graph element rule)', () => {
        const message = 'Classic Blue Denim Jacket';
        const evidence = evidenceFor([product({ image_url: null })], message);
        const presentation = buildProductPresentation(evidence, { message, language: 'en' });
        presentation.products[0].detailLink = {
            state: 'STOREFRONT_VERIFIED',
            url: 'https://app.easymod.test/store/easystyle?p=p-1',
        };
        const payload = renderMessengerProductPresentation(presentation, 'en');
        expect(payload.productCard.image_url).toBeUndefined();
        expect(payload.productCard.detail_url).toBeUndefined();
        expect(payload.productCard.detail_label).toBeUndefined();
    });

    test('§1: condense collapses a SINGLE facts-carrying card to pointer + the selected-option sentence', () => {
        const message = 'Classic Blue Denim Jacket XL size price?';
        const evidence = evidenceFor([product({
            variants: [{ id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 3300, quantity: 1, is_active: true }],
        })], message);
        const presentation = buildProductPresentation(evidence, { message, language: 'en' });
        const payload = renderMessengerProductPresentation(presentation, 'en');
        const condensed = condenseMessengerProductReply(presentation, 'en', payload.productCard);
        expect(condensed).toContain('Size XL is in stock.');
        expect(condensed).toContain('The details are on the card.');
        expect(condensed).not.toContain('৳3,300');
    });

    test('§1: condense returns null (keep full echo) when the gate did NOT authorize a card', () => {
        const evidence = evidenceFor([product()], 'Classic Blue Denim Jacket price?');
        const presentation = buildProductPresentation(evidence, { language: 'en' });
        expect(condenseMessengerProductReply(presentation, 'en', null)).toBeNull();
    });

    test('§1: condense returns null when a product lacks a single unambiguous price (range)', () => {
        const message = 'Classic Blue Denim Jacket';
        const evidence = evidenceFor([product({
            variants: [
                { id: 'v-m', option_name: 'Size', option_value: 'M', price: 3200, quantity: 2, is_active: true },
                { id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 3300, quantity: 1, is_active: true },
            ],
        })], message);
        const presentation = buildProductPresentation(evidence, { message, language: 'en' });
        const payload = renderMessengerProductPresentation(presentation, 'en');
        // The card shows a RANGE — the text must NOT be suppressed (a reader
        // cannot tell which size costs what from the card alone).
        expect(payload.productCard.subtitle).toContain('–');
        expect(condenseMessengerProductReply(presentation, 'en', payload.productCard)).toBeNull();
    });

    test('§1: a partial forfeit (authorized card misses a product) keeps the full echo', () => {
        const message = 'denim jacket price?';
        const presentation = buildProductPresentation(evidenceFor([
            product({ id: 'p-1', name: 'Classic Blue Denim Jacket' }),
            product({ id: 'p-2', name: 'Premium Black Denim Jacket', price: 2400, variants: [], image_url: 'https://api.easymod.tech/uploads/product-images/shop-a/panjabi.jpg' }),
        ], message), { message });
        const payload = renderMessengerProductPresentation(presentation, 'en');
        const onlyFirst = Array.isArray(payload.productCard) ? [payload.productCard[0]] : payload.productCard;
        expect(condenseMessengerProductReply(presentation, 'en', onlyFirst)).toBeNull();
    });

    // A9-review P1: the card must SHOW the option values (or link to them)
    // before the enumeration may be silenced.
    test('§1: a lone in-stock variant with no card enumeration and no link keeps the full echo', () => {
        const message = 'Classic Blue Denim Jacket price?';
        const evidence = evidenceFor([product()], message); // one Size XL variant, unselected
        const presentation = buildProductPresentation(evidence, { message, language: 'en' });
        const payload = renderMessengerProductPresentation(presentation, 'en');
        // The subtitle shows price+stock but never the value "XL", and there is
        // no View details link — so the option enumeration must survive.
        expect(payload.productCard.subtitle).not.toContain('XL');
        expect(payload.productCard.detail_url).toBeUndefined();
        expect(condenseMessengerProductReply(presentation, 'en', payload.productCard)).toBeNull();
    });

    test('§1: a counts-only multi-dimension summary condenses ONLY with a working link', () => {
        const message = 'Classic Cotton Shirt';
        const mk = () => buildProductPresentation(evidenceFor([product({
            name: 'Classic Cotton Shirt', name_bn: null,
            variants: [
                { id: 'v-m', option_name: 'Size', option_value: 'M', price: 3200, quantity: 2, is_active: true },
                { id: 'v-xl', option_name: 'Size', option_value: 'XL', price: 3200, quantity: 1, is_active: true },
                { id: 'v-red', option_name: 'Color', option_value: 'Red', price: 3200, quantity: 1, is_active: true },
                { id: 'v-black', option_name: 'Color', option_value: 'Black', price: 3200, quantity: 1, is_active: true },
            ],
        })], message), { message, language: 'en' });
        const noLinkPresentation = mk();
        const noLink = renderMessengerProductPresentation(noLinkPresentation, 'en');
        // Card proves the COUNTS exist ("Size 2 · Color 2") but never WHICH.
        expect(noLink.productCard.subtitle).toContain('Size 2');
        expect(noLink.productCard.subtitle).not.toContain('M,');
        expect(condenseMessengerProductReply(noLinkPresentation, 'en', noLink.productCard)).toBeNull();

        const withLink = mk();
        withLink.products[0].detailLink = {
            state: 'STOREFRONT_VERIFIED',
            url: 'https://app.easymod.test/store/easystyle?p=p-1',
        };
        const linked = renderMessengerProductPresentation(withLink, 'en');
        expect(condenseMessengerProductReply(withLink, 'en', linked.productCard))
            .toBe('The details are on the card.');
    });

    test('§1: MULTIPLE fully-authorized cards condense to the choose-prompt only', () => {
        const message = 'denim jacket price?';
        const presentation = buildProductPresentation(evidenceFor([
            product({ id: 'p-1', name: 'Classic Blue Denim Jacket', variants: [] }),
            product({ id: 'p-2', name: 'Premium Black Denim Jacket', price: 2400, variants: [], image_url: 'https://api.easymod.tech/uploads/product-images/shop-a/panjabi.jpg' }),
        ], message), { message });
        const payload = renderMessengerProductPresentation(presentation, 'en');
        expect(Array.isArray(payload.productCard)).toBe(true);
        const condensed = condenseMessengerProductReply(presentation, 'en', payload.productCard);
        expect(condensed).toBe('Which one do you mean?');
    });
});
