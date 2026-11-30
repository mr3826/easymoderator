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
        expect(payload.text).toContain('This option is currently out of stock.');
        expect(payload.text).not.toContain('This option is in stock.');
    });

    test('multi-product Messenger rendering asks the customer to choose and sends no arbitrary image', () => {
        const presentation = buildProductPresentation(evidenceFor([
            product(),
            product({ id: 'p-2', name: 'Premium Black Denim Jacket', price: 2400, image_url: 'https://api.easymod.tech/uploads/product-images/shop-a/panjabi.jpg', variants: [] }),
        ], 'denim jacket price?'));

        const payload = renderMessengerProductPresentation(presentation, 'en');

        expect(presentation.selection).toBe('MULTIPLE');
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
        expect(payload.text).toContain('XL — ৳3,300');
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
        expect(payload.text).toContain('XL — ৳3,300');
        expect(payload.text).toContain('This option is in stock.');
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
            image_url: CARD_IMAGE,
        });
        // PE-06 rule: the card carries the image inside the generic element —
        // the raw image attachment must not duplicate it.
        expect(payload.attachments).toEqual([]);
        // The grounded text line is unchanged (merchant inbox representation).
        expect(payload.text).toContain('Classic Blue Denim Jacket — ৳3,200');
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

    test('fallback when the image is not available: today\'s output, no card', () => {
        const { evidence, payload } = renderPhoto({ image_url: null });

        expect(evidence.mediaStatus).toBe('UNAVAILABLE');
        expect(payload.productCard).toBeNull();
        expect(payload.attachments).toEqual([]);
        expect(payload.text).toContain('Classic Blue Denim Jacket');
    });

    test('fallback when multiple products match: no card and no image', () => {
        const message = 'denim jacket photo?';
        const evidence = evidenceFor([
            photoProduct({ id: 'p-1', name: 'Classic Blue Denim Jacket' }),
            photoProduct({ id: 'p-2', name: 'Premium Black Denim Jacket', image_url: 'https://api.easymod.tech/uploads/product-images/shop-a/panjabi.jpg' }),
        ], message);
        const presentation = buildProductPresentation(evidence, { message });
        const payload = renderMessengerProductPresentation(presentation, 'en');

        expect(presentation.selection).toBe('MULTIPLE');
        expect(payload.productCard).toBeNull();
        expect(payload.attachments).toEqual([]);
    });

    test('fallback when the price is not known: the raw image rule stays exactly as today', () => {
        const { payload } = renderPhoto({ price: null });

        expect(payload.productCard).toBeNull();
        expect(payload.attachments).toEqual([{ type: 'image', url: CARD_IMAGE, productId: 'p-1' }]);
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
        expect(payload.productCard).toBeNull();
        // Today's authorized-image behavior, unchanged.
        expect(payload.attachments).toEqual([{ type: 'image', url: CARD_IMAGE, productId: 'p-1' }]);
    });

    test('fallback when the stock state is unknown: no invented stock token', () => {
        const { evidence, payload } = renderPhoto({ in_stock: null, quantity: 0 });

        expect(evidence.verifiedProducts[0].facts.stock.state).toBe('UNKNOWN');
        expect(payload.productCard).toBeNull();
        expect(payload.attachments).toEqual([{ type: 'image', url: CARD_IMAGE, productId: 'p-1' }]);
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
