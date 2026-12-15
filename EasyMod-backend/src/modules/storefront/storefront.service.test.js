'use strict';

const mockStorefront = {
    findOne: jest.fn(),
    create: jest.fn(),
};
const mockStorefrontProduct = {
    findAll: jest.fn(),
    destroy: jest.fn(),
    bulkCreate: jest.fn(),
};
const mockStorefrontReceipt = { findOne: jest.fn(), create: jest.fn() };
const mockHandoffRef = { findOne: jest.fn(), create: jest.fn(), update: jest.fn() };
const mockShop = { findByPk: jest.fn(), findOne: jest.fn() };
const mockSubscription = { findOne: jest.fn() };
const mockShopAddon = { findOne: jest.fn() };
const mockShopPilotFeatures = { findOne: jest.fn() };
const mockProduct = { findAll: jest.fn() };
const mockProductVariant = { findAll: jest.fn() };
const mockConversation = { findByPk: jest.fn() };
const mockMetaChannel = { findOne: jest.fn() };
const mockCustomer = { findByPk: jest.fn() };
const mockOrderFindOne = jest.fn();
const mockOrderFindAll = jest.fn();
const mockCreateStorefrontCodOrder = jest.fn();
const mockGetShopZoneCharges = jest.fn();
const mockResolveDeliveryCharge = jest.fn();
const mockRecordFunnelEvent = jest.fn().mockResolvedValue({ id: 'audit-funnel-1' });

jest.mock('./storefront.entity', () => ({
    Storefront: mockStorefront,
    StorefrontProduct: mockStorefrontProduct,
    StorefrontReceipt: mockStorefrontReceipt,
    StorefrontHandoffRef: mockHandoffRef,
}));
jest.mock('../entities', () => ({
    Shop: mockShop,
    Subscription: mockSubscription,
    ShopAddon: mockShopAddon,
    ShopPilotFeatures: mockShopPilotFeatures,
    Product: mockProduct,
    ProductVariant: mockProductVariant,
    Conversation: mockConversation,
    MetaChannel: mockMetaChannel,
    Customer: mockCustomer,
    Order: { findOne: mockOrderFindOne, findAll: mockOrderFindAll },
}));
jest.mock('../order/order.service', () => ({ createStorefrontCodOrder: mockCreateStorefrontCodOrder }));
jest.mock('../delivery/delivery-zones.service', () => ({
    getShopZoneCharges: mockGetShopZoneCharges,
    resolveDeliveryCharge: mockResolveDeliveryCharge,
}));
jest.mock('../analytics/funnel-events.service', () => ({
    recordInternalFunnelEvent: mockRecordFunnelEvent,
}));
jest.mock('../../config/config', () => ({ sessionSecret: 'unit-test-session-secret' }));
jest.mock('../../utils/database/database-setup', () => ({
    sequelize: {
        transaction: jest.fn(async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } })),
        literal: (value) => ({ literal: value }),
    },
}));
jest.mock('sequelize', () => ({ Op: { in: Symbol.for('sequelize.op.in'), gte: Symbol.for('sequelize.op.gte') } }));
const mockAuditLog = { findAll: jest.fn() };
jest.mock('../audit/audit-log.entity', () => ({ AuditLog: mockAuditLog }));

const service = require('./storefront.service');
const validator = require('./storefront.validator');

const PRODUCT_A = '0194f3aa-9d2c-7abc-8def-0123456789ab';
const PRODUCT_B = '0194f3aa-9d2c-7abc-8def-0123456789cd';
const PRODUCT_A_VARIANT = '0194f3aa-9d2c-7abc-8def-0123456789ef';
const VARIANT_A1 = '0194f3aa-9d2c-7abc-8def-1123456789a1';
const VARIANT_A2 = '0194f3aa-9d2c-7abc-8def-1123456789a2';

const storefrontA = {
    id: 'store-a', shop_id: 'shop-a', slug: 'shop-a-71c3', title: 'A Shop',
    description: null, logo_url: null, settings: { delivery_fee: 40 }, is_published: true,
};
const storefrontB = {
    id: 'store-b', shop_id: 'shop-b', slug: 'shop-b-280e', title: 'B Shop',
    description: null, logo_url: null, settings: { delivery_fee: 0 }, is_published: true,
};
const products = [
    { id: PRODUCT_A, shop_id: 'shop-a', name: 'A Product', price: '100.00', is_active: true, in_stock: true, track_quantity: true, sku: 'PRIVATE-A', quantity: 9, image_url: 'https://cdn.example/a.jpg' },
    { id: PRODUCT_B, shop_id: 'shop-b', name: 'B Product', price: '200.00', is_active: true, in_stock: true, sku: 'PRIVATE-B', quantity: 5 },
    { id: PRODUCT_A_VARIANT, shop_id: 'shop-a', name: 'Variant Product', price: '50.00', is_active: true, in_stock: true, track_quantity: true, cost_price: 20, internal_note: 'PRIVATE-NOTE' },
];
const variants = [
    { id: VARIANT_A1, product_id: PRODUCT_A_VARIANT, option_name: 'Size', option_value: 'M', price: '75.00', quantity: 2, is_active: true },
    { id: VARIANT_A2, product_id: PRODUCT_A_VARIANT, option_name: 'Size', option_value: 'L', price: null, quantity: 1, is_active: true },
];
const selections = {
    'store-a': [
        { storefront_id: 'store-a', product_id: PRODUCT_A, variant_ids: [], position: 0 },
        { storefront_id: 'store-a', product_id: PRODUCT_A_VARIANT, variant_ids: [VARIANT_A1], position: 1 },
    ],
    'store-b': [{ storefront_id: 'store-b', product_id: PRODUCT_B, variant_ids: [], position: 0 }],
};

const validCheckout = (overrides = {}) => ({
    customer_name: 'Rina Buyer',
    customer_phone: '01712345678',
    delivery_address: {
        district: 'Dhaka', upazila: 'Dhanmondi', area: 'Dhanmondi',
        street_address: 'House 7, Road 2, Dhanmondi',
    },
    consent: true,
    items: [{ product_id: PRODUCT_A, quantity: 1 }],
    // M12 D2: new checkouts carry the buyer-confirmed server quote total
    // (100 product + 40 flat delivery for storefrontA).
    expected_total: 140,
    ...overrides,
});

// The committed-order snapshot the order core returns (M12 D2: the checkout
// summary is built from THIS, never from the pre-transaction quote).
const committedOrderSnapshot = (overrides = {}) => ({
    id: 'order-1',
    order_number: 'ORD-1',
    shop_id: 'shop-a',
    total: 140,
    subtotal: 100,
    delivery_fee: 40,
    delivery_zone: null,
    payment_status: 'unpaid',
    order_status: 'confirmed',
    channel: 'storefront',
    items: [{
        product_id: PRODUCT_A, variant_id: null, variant_name: null,
        productName: 'A Product', product_name: 'A Product', name: 'A Product',
        name_bn: 'এ প্রোডাক্ট', option_name: null, option_value: null,
        quantity: 1, price: 100, total: 100,
    }],
    metadata: { storefront: { storefront_id: 'store-a', idempotency_payload_hash: 'c'.repeat(64) } },
    ...overrides,
});

beforeEach(() => {
    jest.clearAllMocks();
    // M12 D1: receipt issuance encrypts under CHANNEL_ENCRYPTION_KEY.
    process.env.CHANNEL_ENCRYPTION_KEY = 'a'.repeat(64);
    delete process.env.CHANNEL_ENCRYPTION_KEY_PREVIOUS;
    storefrontA.slug = 'shop-a-71c3';
    storefrontA.title = 'A Shop';
    storefrontA.is_published = true;
    storefrontA.settings = { delivery_fee: 40 };
    mockRecordFunnelEvent.mockResolvedValue({ id: 'audit-funnel-1' });
    mockAuditLog.findAll.mockResolvedValue([]);
    mockOrderFindAll.mockResolvedValue([]);
    mockOrderFindOne.mockResolvedValue(null);
    mockHandoffRef.update.mockResolvedValue([1]);
    mockStorefrontReceipt.findOne.mockResolvedValue(null);
    mockStorefrontReceipt.create.mockResolvedValue({ id: 'receipt-1' });
    mockHandoffRef.create.mockResolvedValue({ id: 'ref-1' });
    mockMetaChannel.findOne.mockResolvedValue(null);
    mockCustomer.findByPk.mockResolvedValue(null);
    mockConversation.findByPk.mockResolvedValue(null);
    mockHandoffRef.findOne.mockResolvedValue(null);
    // Merchant zones exist; the flat storefront fee (40) wins for storefrontA.
    mockGetShopZoneCharges.mockResolvedValue({
        zones: [
            { zone: 'inside_dhaka', charge: 60 },
            { zone: 'sub_dhaka', charge: 80 },
            { zone: 'outside_dhaka', charge: 120 },
        ],
        defaultCharge: null,
    });
    mockResolveDeliveryCharge.mockImplementation((address, ctx, flatFee) => (
        flatFee !== null && flatFee !== undefined
            ? { charge: flatFee, zone: null, source: 'flat' }
            : { charge: 60, zone: 'inside_dhaka', source: 'zone' }
    ));
    storefrontA.update = jest.fn(async (updates) => Object.assign(storefrontA, updates));
    mockStorefront.findOne.mockImplementation(async ({ where }) => {
        if (where.shop_id) return ({ 'shop-a': storefrontA, 'shop-b': storefrontB })[where.shop_id] || null;
        if (where.id) return [storefrontA, storefrontB].find((storefront) => storefront.id === where.id
            && (!where.is_published || storefront.is_published)) || null;
        return [storefrontA, storefrontB].find((storefront) => storefront.slug === where.slug
            && (!where.is_published || storefront.is_published)) || null;
    });
    mockShop.findByPk.mockImplementation(async (shopId) => ({ id: shopId, is_active: true }));
    mockShop.findOne.mockImplementation(async ({ where }) => ({ id: where.id, is_active: true }));
    mockSubscription.findOne.mockResolvedValue({ id: 'subscription-a', status: 'active' });
    mockShopPilotFeatures.findOne.mockResolvedValue({ shop_id: 'shop-a', storefront: true });
    mockShopAddon.findOne.mockResolvedValue({ id: 'addon-a', enabled: true });
    mockStorefrontProduct.findAll.mockImplementation(async ({ where }) => selections[where.storefront_id] || []);
    mockProduct.findAll.mockImplementation(async ({ where }) => products.filter((product) =>
        product.shop_id === where.shop_id
        && product.is_active === where.is_active
        && (!where.id || productIdsIn(where.id).includes(product.id))));
    mockProductVariant.findAll.mockImplementation(async ({ where }) => variants.filter((variant) =>
        variant.is_active === where.is_active
        && productIdsIn(where.product_id).includes(variant.product_id)));
    mockCreateStorefrontCodOrder.mockImplementation(async (_shopId, orderData, _key, options) => {
        await options.validateSelection({ transaction: { LOCK: { UPDATE: 'UPDATE' } }, items: orderData.items });
        return committedOrderSnapshot({
            metadata: {
                storefront: {
                    ...orderData.metadata.storefront,
                    storefront_id: 'store-a',
                },
            },
        });
    });
});

function productIdsIn(where) {
    const inOperator = Object.getOwnPropertySymbols(where).find((symbol) => symbol === Symbol.for('sequelize.op.in'));
    return inOperator ? where[inOperator] : [where];
}

describe('Storefront service', () => {
    test('isolates published product browse by storefront shop and only returns minimal active catalog fields', async () => {
        const storeA = await service.getPublicStorefrontRecord('shop-a-71c3');
        const storeB = await service.getPublicStorefrontRecord('shop-b-280e');

        const [catalogA, catalogB] = await Promise.all([
            service.listPublicProducts(storeA),
            service.listPublicProducts(storeB),
        ]);

        expect(catalogA.map((product) => product.id)).toEqual([PRODUCT_A, PRODUCT_A_VARIANT]);
        expect(catalogB.map((product) => product.id)).toEqual([PRODUCT_B]);
        expect(catalogA[0]).toEqual(expect.objectContaining({ id: PRODUCT_A, price: 100, quantity: 9, available: true }));
        expect(catalogA[0]).not.toHaveProperty('sku');
        expect(catalogB[0]).toHaveProperty('quantity', null);
        expect(catalogA[1].variants).toEqual([
            { id: VARIANT_A1, option_name: 'Size', option_value: 'M', price: 75, quantity: 2, available: true },
        ]);
        // Stage E honesty + Stage K allowlist: unknown stays null, and merchant-
        // private catalog fields never reach the public serialization.
        expect(catalogA[1]).not.toHaveProperty('cost_price');
        expect(catalogA[1]).not.toHaveProperty('internal_note');
        expect(catalogA[1]).not.toHaveProperty('track_quantity');
        expect(catalogA[0].images).toEqual(['https://cdn.example/a.jpg']);
        expect(JSON.stringify(catalogA)).not.toMatch(/PRIVATE-NOTE/);
    });

    test('does not resolve an unpublished storefront for public requests', async () => {
        storefrontA.is_published = false;

        await expect(service.getPublicStorefrontRecord(storefrontA.slug)).resolves.toBeNull();

        storefrontA.is_published = true;
    });

    test('rejects selecting a product owned by another shop', async () => {
        await expect(service.replaceSelectedProducts('shop-a', [
            { product_id: PRODUCT_B, variant_ids: [] },
        ])).rejects.toMatchObject({ code: 'INVALID_STOREFRONT_PRODUCT' });
    });

    test('rejects checkout items that are not listed by this storefront before touching the order core', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);

        await expect(service.checkout(storefront, validCheckout({
            items: [{ product_id: PRODUCT_B, quantity: 1 }],
        }), 'checkout-key-000001', jest.fn())).rejects.toMatchObject({
            code: 'STOREFRONT_PRODUCT_NOT_SELECTED',
        });
        // The server-side quote fails fast; the in-transaction selection guard
        // remains defense in depth (see the real-DB integration lane).
        expect(mockCreateStorefrontCodOrder).not.toHaveBeenCalled();
    });

    test('rejects an active variant that the merchant did not select for the storefront', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);

        await expect(service.checkout(storefront, validCheckout({
            items: [{ product_id: PRODUCT_A_VARIANT, variant_id: VARIANT_A2, quantity: 1 }],
        }), 'checkout-key-000007', jest.fn())).rejects.toMatchObject({
            code: 'STOREFRONT_VARIANT_NOT_SELECTED',
        });
        expect(mockCreateStorefrontCodOrder).not.toHaveBeenCalled();
    });

    test('passes only catalog identifiers, records consent and payload hash, and returns no buyer PII', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);
        const gate = jest.fn().mockResolvedValue(true);

        const result = await service.checkout(storefront, validCheckout({
            items: [{ product_id: PRODUCT_A, quantity: 1, price: 0.01 }],
        }), 'checkout-key-000002', gate);

        const [shopId, orderData, idempotencyKey, options] = mockCreateStorefrontCodOrder.mock.calls[0];
        expect(shopId).toBe('shop-a');
        expect(idempotencyKey).toBe('checkout-key-000002');
        expect(orderData.items).toEqual([{ product_id: PRODUCT_A, variant_id: null, quantity: 1 }]);
        expect(orderData).toEqual(expect.objectContaining({
            channel: 'storefront', payment_status: 'unpaid', payment_method: 'COD', order_status: 'confirmed',
            delivery_area: 'Dhanmondi', delivery_fee: 40,
        }));
        expect(orderData.metadata.storefront.idempotency_payload_hash).toMatch(/^[a-f0-9]{64}$/);
        expect(orderData.metadata.storefront.fee_source).toBe('flat');
        expect(orderData.metadata.storefront.buyer_consent).toEqual(expect.objectContaining({
            accepted: true,
            policy_version: service.BUYER_CONSENT_POLICY_VERSION,
            accepted_at: expect.any(String),
        }));
        expect(options.validateSelection).toEqual(expect.any(Function));
        expect(gate).toHaveBeenCalledWith('shop-a');
        expect(result).toEqual(expect.objectContaining({
            order_number: 'ORD-1', total: 140,
            payment_status: 'unpaid', order_status: 'confirmed', payment_method: 'COD',
        }));
        // M12 privacy: the public checkout payload carries no orders-table PK.
        expect(result).not.toHaveProperty('order_id');
        expect(result.summary).toEqual(expect.objectContaining({
            subtotal: 100, delivery_fee: 40, total: 140, currency: 'BDT',
            items: [expect.objectContaining({ name: 'A Product', quantity: 1, unit_price: 100, line_total: 100 })],
        }));
        expect(result.receipt_token).toMatch(/^[A-Za-z0-9_-]{32,64}$/);
        expect(result.receipt_path).toBe(`/store/shop-a-71c3/receipt/${result.receipt_token}`);
        expect(JSON.stringify(result)).not.toMatch(/Rina Buyer|01712345678|Dhanmondi/);

        // M12 SF-01: a DELIBERATE repeat purchase (new idempotency key, same
        // payload) is a distinct committed order and must get a DISTINCT
        // receipt link — the old payload-HMAC derivation collided here and
        // handed the second buyer a link to the FIRST order.
        const repeat = await service.checkout(storefront, validCheckout({
            items: [{ product_id: PRODUCT_A, quantity: 1, price: 0.01 }],
        }), 'checkout-key-000003', gate);
        expect(repeat.receipt_token).toMatch(/^[A-Za-z0-9_-]{32,64}$/);
        expect(repeat.receipt_token).not.toBe(result.receipt_token);
    });

    test('M12 D3a: a committed-order replay resolves before gate/quote and returns the ORIGINAL receipt token', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);
        const gate = jest.fn().mockResolvedValue(true);
        const first = await service.checkout(storefront, validCheckout(), 'checkout-key-replay-01', gate);

        // The committed order now exists for this key. Simulate the catalog
        // having changed after commit: the quote would throw, but the replay
        // must resolve BEFORE gate/quote and still return the same receipt.
        const storedHash = mockCreateStorefrontCodOrder.mock.calls[0][3].payloadHash;
        mockOrderFindOne.mockResolvedValue(committedOrderSnapshot({
            idempotency_key: 'checkout-key-replay-01',
            metadata: { storefront: { storefront_id: 'store-a', idempotency_payload_hash: storedHash } },
        }));
        mockStorefrontReceipt.findOne.mockResolvedValue({
            id: 'receipt-1',
            token_hash: 'unused-in-replay',
            token_encrypted: require('./storefront-receipt-cipher').encryptToken(first.receipt_token),
        });
        mockProduct.findAll.mockResolvedValue([]); // catalog gone — quote would fail

        const replay = await service.checkout(storefront, validCheckout(), 'checkout-key-replay-01', gate);
        expect(replay.order_number).toBe('ORD-1');
        expect(replay.receipt_token).toBe(first.receipt_token);
        expect(mockCreateStorefrontCodOrder).toHaveBeenCalledTimes(1); // no second order
        expect(gate).toHaveBeenCalledTimes(1); // replay bypassed the gate
    });

    test('M12 D3a: a replay with a DIFFERENT payload under the same key is rejected before quoting', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);
        await service.checkout(storefront, validCheckout(), 'checkout-key-replay-02', jest.fn());
        const storedHash = mockCreateStorefrontCodOrder.mock.calls[0][3].payloadHash;
        mockOrderFindOne.mockResolvedValue(committedOrderSnapshot({
            metadata: { storefront: { storefront_id: 'store-a', idempotency_payload_hash: storedHash } },
        }));

        await expect(service.checkout(storefront, validCheckout({
            items: [{ product_id: PRODUCT_A, quantity: 2 }],
            expected_total: 240,
        }), 'checkout-key-replay-02', jest.fn())).rejects.toMatchObject({
            status: 409, code: 'IDEMPOTENCY_KEY_REUSED',
        });
        expect(mockCreateStorefrontCodOrder).toHaveBeenCalledTimes(1);
    });

    test('legacy replay without expected_total validates the committed snapshot and preserves normalized phone retries', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);
        const { expected_total: _ignored, ...legacyPayload } = validCheckout({
            customer_phone: '+8801712345678',
            campaign_ref: 'spring-live',
        });
        mockOrderFindOne.mockResolvedValue(committedOrderSnapshot({
            customer_name: 'Rina Buyer',
            customer_phone: '01712345678',
            delivery_address: legacyPayload.delivery_address,
            metadata: { storefront: { storefront_id: 'store-a', campaign_ref: 'spring-live' } },
        }));
        const gate = jest.fn().mockResolvedValue(true);

        const replay = await service.checkout(storefront, legacyPayload, 'checkout-key-legacy-valid', gate);

        expect(replay.order_number).toBe('ORD-1');
        expect(mockCreateStorefrontCodOrder).not.toHaveBeenCalled();
        expect(gate).not.toHaveBeenCalled();
    });

    test('legacy replay without expected_total rejects changed snapshot, attribution, and handoff fields', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);
        const { expected_total: _ignored, ...legacyPayload } = validCheckout({ campaign_ref: 'spring-live' });
        const committedBase = {
            customer_name: 'Rina Buyer',
            customer_phone: '01712345678',
            delivery_address: legacyPayload.delivery_address,
            metadata: { storefront: { storefront_id: 'store-a', campaign_ref: 'spring-live' } },
        };
        const scenarios = [
            ['items', { items: [{ product_id: PRODUCT_A, quantity: 2 }] }],
            ['customer name', { customer_name: 'Another Buyer' }],
            ['normalized phone', { customer_phone: '01812345678' }],
            ['delivery address', { delivery_address: { ...legacyPayload.delivery_address, street_address: 'House 8, Road 2, Dhanmondi' } }],
            ['campaign attribution', { campaign_ref: 'another-campaign' }],
            ['handoff context', { ctx: 'A-valid-ctx_0123456789' }, {
                storefront: { storefront_id: 'store-a', campaign_ref: 'spring-live', ctx_hash: 'original-context-hash' },
            }],
            ['verified handoff', {}, {
                storefront: {
                    storefront_id: 'store-a', campaign_ref: 'spring-live', handoff: 'verified_conversation_ref',
                },
            }],
        ];

        for (const [label, payloadOverride, metadataOverride] of scenarios) {
            mockOrderFindOne.mockResolvedValue(committedOrderSnapshot({
                ...committedBase,
                ...(metadataOverride ? { metadata: metadataOverride } : {}),
            }));
            await expect(service.checkout(storefront, { ...legacyPayload, ...payloadOverride }, `checkout-key-legacy-${label.replace(/\s/g, '-')}`, jest.fn()))
                .rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
        }
        expect(mockCreateStorefrontCodOrder).not.toHaveBeenCalled();
    });

    test('M12 D2/SF-06: a new checkout without the buyer-confirmed total is rejected', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);
        const { expected_total: _ignored, ...withoutTotal } = validCheckout();

        await expect(service.checkout(storefront, withoutTotal, 'checkout-key-no-total-1', jest.fn()))
            .rejects.toMatchObject({ status: 400, code: 'CHECKOUT_TOTAL_REQUIRED' });
        expect(mockCreateStorefrontCodOrder).not.toHaveBeenCalled();
    });

    test('M12 D4/SF-04: a shop suspended between quote and commit blocks the order inside the transaction', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);
        mockShop.findOne.mockResolvedValue({ id: 'shop-a', is_active: false });

        // The guard runs INSIDE the order core's transaction (the mock invokes
        // validateSelection the same way): the core is entered, but the throw
        // rolls the transaction back — the real-DB lane proves no order row.
        await expect(service.checkout(storefront, validCheckout(), 'checkout-key-suspended-1', jest.fn()))
            .rejects.toMatchObject({ status: 409, code: 'SHOP_SUSPENDED' });
        expect(mockCreateStorefrontCodOrder).toHaveBeenCalledTimes(1);
        expect(mockShop.findOne).toHaveBeenCalledWith(expect.objectContaining({
            transaction: expect.objectContaining({ LOCK: { UPDATE: 'UPDATE' } }),
            lock: 'UPDATE',
        }));
    });

    test('M12 D5/SF-10: +88 and Bangla-digit phones normalize to canonical before hashing and customer lookup', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);

        await service.checkout(storefront, validCheckout({
            customer_phone: '+8801712345678',
        }), 'checkout-key-phone-88-1', jest.fn());
        expect(mockCreateStorefrontCodOrder.mock.calls[0][1].customer_phone).toBe('01712345678');

        await service.checkout(storefront, validCheckout({
            customer_phone: '০১৭১২৩৪৫৬৭৮',
        }), 'checkout-key-phone-bn-1', jest.fn());
        expect(mockCreateStorefrontCodOrder.mock.calls[1][1].customer_phone).toBe('01712345678');

        await expect(service.checkout(storefront, validCheckout({
            customer_phone: '12345',
        }), 'checkout-key-phone-bad-1', jest.fn())).rejects.toMatchObject({
            status: 400, code: 'INVALID_CUSTOMER_PHONE',
        });
    });

    test('M12 D1: a failed receipt write yields a null receipt, never a falsely valid link', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);
        mockStorefrontReceipt.create.mockRejectedValue(new Error('storage down'));

        const result = await service.checkout(storefront, validCheckout(), 'checkout-key-receipt-fail-1', jest.fn());
        expect(result.order_number).toBe('ORD-1'); // the order stays committed
        expect(result.receipt_token).toBeNull();
        expect(result.receipt_path).toBeNull();
        expect(result.summary.total).toBe(140); // honest in-page summary survives
    });

    test('M12 D3b: checkout-status resolves the committed order by key and never crosses shops', async () => {
        mockStorefront.findOne.mockImplementation(async ({ where }) => {
            if (where.slug === 'shop-a-71c3') return storefrontA;
            return null;
        });
        mockOrderFindOne.mockResolvedValue(committedOrderSnapshot({ idempotency_key: 'checkout-key-status-01' }));

        const status = await service.getCheckoutStatus('shop-a-71c3', 'checkout-key-status-01');
        expect(status.order_number).toBe('ORD-1');
        // M12 privacy: the checkout-status payload carries no orders-table PK.
        expect(status).not.toHaveProperty('order_id');
        expect(status.summary.total).toBe(140);
        expect(mockOrderFindOne).toHaveBeenCalledWith(expect.objectContaining({
            where: { shop_id: 'shop-a', idempotency_key: 'checkout-key-status-01' },
        }));

        mockOrderFindOne.mockResolvedValue(null);
        await expect(service.getCheckoutStatus('shop-a-71c3', 'checkout-key-status-02'))
            .rejects.toMatchObject({ status: 404, code: 'CHECKOUT_NOT_FOUND' });
        await expect(service.getCheckoutStatus('unknown-shop', 'checkout-key-status-01'))
            .rejects.toMatchObject({ status: 404, code: 'CHECKOUT_NOT_FOUND' });
    });

    test('derives the legacy courier area from upazila when checkout clients omit area', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);

        await service.checkout(storefront, validCheckout({
            delivery_address: {
                district: 'Dhaka',
                upazila: 'Mirpur',
                street_address: 'House 7, Road 2, Mirpur',
            },
        }), 'checkout-key-000008', jest.fn());

        expect(mockCreateStorefrontCodOrder.mock.calls[0][1]).toMatchObject({
            delivery_address: expect.objectContaining({ upazila: 'Mirpur' }),
            delivery_area: 'Mirpur',
        });
    });

    test('generates a slug-safe non-guessable default slug and refuses a second storefront per shop', async () => {
        const created = { ...storefrontA, slug: undefined, is_published: false };
        mockStorefront.findOne.mockResolvedValueOnce(null);
        mockStorefront.create.mockImplementation(async (values) => Object.assign(created, values));

        const result = await service.createMerchantStorefront('shop-a', { title: 'A Shop!' });
        expect(result.slug).toMatch(/^a-shop-[a-f0-9]{24}$/);

        mockStorefront.findOne.mockResolvedValueOnce(storefrontA);
        await expect(service.createMerchantStorefront('shop-a', { title: 'Duplicate' }))
            .rejects.toMatchObject({ code: 'STOREFRONT_EXISTS' });
    });

    test('updates merchant storefront details and allowlisted delivery settings', async () => {
        const updated = await service.updateMerchantStorefront('shop-a', {
            title: 'Updated Shop',
            slug: 'updated-shop',
        });
        const settings = await service.updateStorefrontSettings('shop-a', {
            delivery_fee: 90,
            delivery_note: 'Delivery fee is shown at checkout',
        });

        expect(updated).toEqual(expect.objectContaining({ title: 'Updated Shop', slug: 'updated-shop' }));
        expect(settings.settings).toEqual({ delivery_fee: 90, delivery_note: 'Delivery fee is shown at checkout' });
    });

    test('a null flat fee puts the store back on the merchant zone pricing', async () => {
        await service.updateStorefrontSettings('shop-a', { delivery_fee: null });
        const publicDetails = service.publicStorefrontDetails(
            await service.getPublicStorefrontRecord(storefrontA.slug),
        );
        expect(publicDetails.settings).toEqual(expect.objectContaining({
            delivery_fee: null, delivery_fee_mode: 'merchant_zones',
        }));
        storefrontA.settings = { delivery_fee: 40 };
    });

    test('replaces selected active products and only records the requested active variants', async () => {
        await service.replaceSelectedProducts('shop-a', [{
            product_id: PRODUCT_A_VARIANT,
            variant_ids: [VARIANT_A1],
        }]);

        expect(mockStorefrontProduct.destroy).toHaveBeenCalledWith({
            where: { storefront_id: 'store-a' },
            transaction: expect.any(Object),
        });
        expect(mockStorefrontProduct.bulkCreate).toHaveBeenCalledWith([{
            storefront_id: 'store-a',
            product_id: PRODUCT_A_VARIANT,
            variant_ids: [VARIANT_A1],
            position: 0,
        }], { transaction: expect.any(Object) });
    });

    test('publishes a valid selected catalog and supports unpublishing it', async () => {
        const published = await service.setPublished('shop-a', true);
        expect(published.is_published).toBe(true);
        expect(published.published_at).toBeInstanceOf(Date);

        const unpublished = await service.setPublished('shop-a', false);
        expect(unpublished.is_published).toBe(false);
        expect(unpublished.published_at).toBeNull();
    });
});

describe('Storefront checkout validation', () => {
    const checkoutSchema = validator.checkout.body;
    const base = validCheckout();

    test('rejects an invalid Bangladeshi phone number', () => {
        expect(checkoutSchema.validate({ ...base, customer_phone: '12345' }).error).toBeDefined();
    });

    test('rejects an incomplete delivery address', () => {
        expect(checkoutSchema.validate({
            ...base,
            delivery_address: { district: 'Dhaka', street_address: 'Road' },
        }).error).toBeDefined();
    });

    test('accepts the thana/area a courier directory is keyed by', () => {
        // District alone is not enough to pick a courier area; the buyer's
        // thana is what lets checkout create a bookable order.
        const { error, value } = checkoutSchema.validate({
            ...base,
            delivery_address: {
                district: 'Dhaka',
                upazila: 'Mirpur',
                area: 'Mirpur 10',
                street_address: 'House 7, Road 2, Mirpur 10',
            },
        });

        expect(error).toBeUndefined();
        expect(value.delivery_address.area).toBe('Mirpur 10');
    });

    test('rejects checkout when neither area nor upazila is provided', () => {
        const result = checkoutSchema.validate({
            ...base,
            delivery_address: {
                district: 'Dhaka',
                street_address: 'House 7, Road 2, Mirpur 10',
            },
        });

        expect(result.error).toBeDefined();
    });

    test('requires affirmative buyer consent and rejects client customer/shop authority', () => {
        expect(checkoutSchema.validate({ ...base, consent: false }).error).toBeDefined();
        expect(checkoutSchema.validate({ ...base, customer_id: 'not-authoritative' }).error).toBeDefined();
        expect(checkoutSchema.validate({ ...base, shop_id: 'not-authoritative' }).error).toBeDefined();
    });

    test('strips client-supplied price and line total rather than treating them as authority', () => {
        const { error, value } = checkoutSchema.validate({
            ...base,
            items: [{ product_id: PRODUCT_A, quantity: 1, price: -1000, total: 0 }],
        });
        expect(error).toBeUndefined();
        expect(value.items[0]).toEqual({ product_id: PRODUCT_A, quantity: 1 });
    });

    test('keeps campaign refs link-safe and rejects shop/customer authority', () => {
        expect(checkoutSchema.validate({ ...base, campaign_ref: 'live-2026.12_e1' }).error).toBeUndefined();
        expect(checkoutSchema.validate({ ...base, campaign_ref: 'has space' }).error).toBeDefined();
        expect(checkoutSchema.validate({ ...base, campaign_ref: 'x'.repeat(80) }).error).toBeDefined();
        expect(checkoutSchema.validate({ ...base, expected_total: 140 }).error).toBeUndefined();
        expect(checkoutSchema.validate({ ...base, expected_total: -5 }).error).toBeDefined();
    });
});

describe('Commerce OS quote authority', () => {
    test('prices the cart from the catalog and the merchant delivery settings, not the client', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);

        const quoted = await service.quote(storefront, {
            items: [
                { product_id: PRODUCT_A, quantity: 2, price: 1 },
                { product_id: PRODUCT_A_VARIANT, variant_id: VARIANT_A1, quantity: 1, total: 999 },
            ],
            delivery_address: { district: 'Dhaka', area: 'Mirpur' },
        });

        expect(quoted.subtotal).toBe(275);
        expect(quoted.delivery_fee).toBe(40);
        expect(quoted.total).toBe(315);
        expect(quoted.items[1]).toEqual(expect.objectContaining({
            variant_id: VARIANT_A1, unit_price: 75, line_total: 75, available: true,
            option_name: 'Size', option_value: 'M',
        }));
    });

    test('falls back to zone pricing when the store has no explicit flat fee', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);
        storefront.settings = { delivery_note: 'auto zones' };

        const quoted = await service.quote(storefront, {
            items: [{ product_id: PRODUCT_A, quantity: 1 }],
            delivery_address: { district: 'Dhaka', area: 'Mirpur' },
        });

        expect(quoted.delivery_fee).toBe(60);
        expect(quoted.delivery_zone).toBe('inside_dhaka');
        expect(quoted.delivery_source).toBe('zone');
        storefront.settings = { delivery_fee: 40 };
    });

    test('requires a concrete variant for variant products and rejects unlisted products', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);

        await expect(service.quote(storefront, {
            items: [{ product_id: PRODUCT_A_VARIANT, quantity: 1 }],
        })).rejects.toMatchObject({ code: 'PRODUCT_VARIANT_REQUIRED' });
        await expect(service.quote(storefront, {
            items: [{ product_id: PRODUCT_B, quantity: 1 }],
        })).rejects.toMatchObject({ code: 'STOREFRONT_PRODUCT_NOT_SELECTED' });
    });

    test('checkout rejects a stale expected_total with CHECKOUT_TOTAL_CHANGED before creating anything', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);

        await expect(service.checkout(storefront, validCheckout({
            items: [{ product_id: PRODUCT_A, quantity: 1 }],
            expected_total: 9999,
        }), 'checkout-key-drift-01', jest.fn())).rejects.toMatchObject({
            status: 409, code: 'CHECKOUT_TOTAL_CHANGED',
        });
        expect(mockCreateStorefrontCodOrder).not.toHaveBeenCalled();
    });
});

describe('Commerce OS receipts, handoff and journey events', () => {
    const checkoutWith = async (overrides = {}) => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);
        return service.checkout(storefront, validCheckout(overrides), 'checkout-key-ho-01', jest.fn());
    };

    test('checkout stores verified campaign attribution and verified handoff linkage', async () => {
        mockHandoffRef.findOne.mockResolvedValue({
            shop_id: 'shop-a',
            customer_id: 'cust-messenger',
            expires_at: new Date(Date.now() + 60000),
            uses: 1,
        });
        mockCustomer.findByPk.mockResolvedValue({
            id: 'cust-messenger', shop_id: 'shop-a', phone: '01712345678',
        });

        await checkoutWith({ campaign_ref: 'night-live-1203', ctx: 'A-valid-ctx_0123456789' });

        const orderData = mockCreateStorefrontCodOrder.mock.calls[0][1];
        expect(orderData.metadata.storefront.campaign_ref).toBe('night-live-1203');
        expect(orderData.metadata.storefront.handoff).toBe('verified_conversation_ref');
        expect(mockHandoffRef.update).toHaveBeenCalled();
    });

    test('an arriving handoff code never links when the checkout phone differs', async () => {
        mockHandoffRef.findOne.mockResolvedValue({
            shop_id: 'shop-a',
            customer_id: 'cust-messenger',
            expires_at: new Date(Date.now() + 60000),
            uses: 0,
        });
        mockCustomer.findByPk.mockResolvedValue({
            id: 'cust-messenger', shop_id: 'shop-a', phone: '01899999999',
        });

        await checkoutWith({ ctx: 'A-valid-ctx_0123456789' });

        const orderData = mockCreateStorefrontCodOrder.mock.calls[0][1];
        expect(orderData.metadata.storefront).not.toHaveProperty('handoff');
    });

    test('resolveHandoffContext restores only live, shop-bound refs', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);

        mockHandoffRef.findOne.mockResolvedValue(null);
        await expect(service.resolveHandoffContext(storefront, 'norealcode0000000000')).resolves.toEqual({ restored: false });

        mockHandoffRef.findOne.mockResolvedValue({
            shop_id: 'shop-a', customer_id: 'cust-1',
            expires_at: new Date(Date.now() + 60000), uses: 0,
        });
        await expect(service.resolveHandoffContext(storefront, 'realcode000000000000')).resolves.toEqual({ restored: true });

        mockHandoffRef.findOne.mockResolvedValue({
            shop_id: 'shop-a', customer_id: 'cust-1',
            expires_at: new Date(Date.now() - 1000), uses: 0,
        });
        await expect(service.resolveHandoffContext(storefront, 'expired0000000000000')).resolves.toEqual({ restored: false });

        mockHandoffRef.findOne.mockResolvedValue({
            shop_id: 'shop-a', customer_id: 'cust-1',
            expires_at: new Date(Date.now() + 60000), uses: 10,
        });
        await expect(service.resolveHandoffContext(storefront, 'usedup00000000000000')).resolves.toEqual({ restored: false });
    });

    test('merchant mints a handoff link only for conversations owned by the shop', async () => {
        mockConversation.findByPk.mockResolvedValue({ id: 'conv-1', shop_id: 'shop-b', customer_id: 'cust-1' });
        await expect(service.createMerchantHandoffRef('shop-a', { conversation_id: 'conv-1' }))
            .rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });

        mockConversation.findByPk.mockResolvedValue({ id: 'conv-1', shop_id: 'shop-a', customer_id: 'cust-1' });
        const minted = await service.createMerchantHandoffRef('shop-a', { conversation_id: 'conv-1' });

        expect(minted.code).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
        expect(new Date(minted.expires_at).getTime()).toBeGreaterThan(Date.now());
        const created = mockHandoffRef.create.mock.calls[0][0];
        expect(created.shop_id).toBe('shop-a');
        expect(created.customer_id).toBe('cust-1');
        expect(created.code_hash).toMatch(/^[a-f0-9]{64}$/);
    });

    test('m.me handoff exposes only a connected Page identity', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);

        mockMetaChannel.findOne.mockResolvedValue({ meta_asset_id: '1120001', display_name: 'A Page' });
        const handoff = await service.getMessagingHandoff(storefront);
        expect(handoff).toEqual({ available: true, mme_url: 'https://m.me/1120001', page_name: 'A Page' });

        mockMetaChannel.findOne.mockResolvedValue(null);
        await expect(service.getMessagingHandoff(storefront)).resolves.toEqual({ available: false });
    });

    test('receipt projection returns order facts and PII stays server-side', async () => {
        mockStorefrontReceipt.findOne.mockResolvedValue({
            order: {
                id: 'order-1', order_number: 'ORD-77', order_status: 'confirmed', payment_status: 'unpaid',
                fulfillment_status: 'unfulfilled', channel: 'storefront', shop_id: 'shop-a', created_at: '2026-12-03T10:00:00.000Z',
                items: JSON.stringify([{ productName: 'A Product', variant_name: null, quantity: 1, price: 100, total: 100 }]),
                subtotal: 100, delivery_fee: 40, total: 140,
                customer_name: 'Rina Buyer', customer_phone: '01712345678',
                metadata: { storefront: { slug: 'shop-a-71c3', storefront_id: 'store-a' } },
            },
        });
        mockMetaChannel.findOne.mockResolvedValue({ meta_asset_id: '1120001', display_name: 'A Page' });

        const receipt = await service.getReceipt('a-receipt-token-0000000000000000000000');

        expect(receipt).toEqual(expect.objectContaining({
            order_number: 'ORD-77', order_status: 'confirmed', payment_status: 'unpaid',
            subtotal: 100, delivery_fee: 40, total: 140, store_title: 'A Shop',
            // M12 SF-17: the projection carries Bangla + structured variant
            // fields (null on legacy snapshots; variant_name maps best-effort).
            items: [{
                name: 'A Product', name_bn: null, variant_name: null,
                option_name: null, option_value: null,
                quantity: 1, unit_price: 100, line_total: 100,
            }],
        }));
        expect(receipt).not.toHaveProperty('order_id');
        expect(receipt).not.toHaveProperty('shop_id');
        expect(receipt).not.toHaveProperty('metadata');
        expect(JSON.stringify(receipt)).not.toMatch(/Rina Buyer|01712345678|customer_phone|Dhanmondi/);
    });

    test('M12 SF-17: legacy variant_name strings map to option_name/option_value on receipts', async () => {
        mockStorefrontReceipt.findOne.mockResolvedValue({
            order: {
                id: 'order-legacy', order_number: 'ORD-LEGACY', order_status: 'confirmed', payment_status: 'unpaid',
                fulfillment_status: 'unfulfilled', channel: 'storefront', shop_id: 'shop-a', created_at: '2026-12-03T10:00:00.000Z',
                items: JSON.stringify([{
                    productName: 'Polo Shirt', variant_name: 'Size: L',
                    name_bn: 'পোলো শার্ট', option_name: 'Size', option_value: 'L',
                    quantity: 1, price: 850, total: 850,
                }]),
                subtotal: 850, delivery_fee: 50, total: 900,
                metadata: { storefront: { slug: 'shop-a-71c3', storefront_id: 'store-a' } },
            },
        });

        const receipt = await service.getReceipt('a-receipt-token-0000000000000000000000');
        expect(receipt.items[0]).toEqual(expect.objectContaining({
            name: 'Polo Shirt', name_bn: 'পোলো শার্ট', option_name: 'Size', option_value: 'L',
        }));

        // A legacy row WITHOUT the structured fields still maps variant_name.
        mockStorefrontReceipt.findOne.mockResolvedValue({
            order: {
                id: 'order-legacy-2', order_number: 'ORD-LEGACY-2', order_status: 'confirmed', payment_status: 'unpaid',
                fulfillment_status: 'unfulfilled', channel: 'storefront', shop_id: 'shop-a', created_at: '2026-12-03T10:00:00.000Z',
                items: JSON.stringify([{ productName: 'Polo Shirt', variant_name: 'Size: L', quantity: 1, price: 850, total: 850 }]),
                subtotal: 850, delivery_fee: 50, total: 900,
                metadata: { storefront: { slug: 'shop-a-71c3', storefront_id: 'store-a' } },
            },
        });
        const legacyReceipt = await service.getReceipt('a-receipt-token-0000000000000000000000');
        expect(legacyReceipt.items[0]).toEqual(expect.objectContaining({
            name_bn: null, option_name: 'Size', option_value: 'L',
        }));
    });

    test('receipt lookup rejects malformed tokens, unknown hashes and non-storefront orders', async () => {
        await expect(service.getReceipt('short')).rejects.toMatchObject({ code: 'RECEIPT_NOT_FOUND' });

        mockStorefrontReceipt.findOne.mockResolvedValue(null);
        await expect(service.getReceipt('a-receipt-token-0000000000000000000000')).rejects.toMatchObject({ code: 'RECEIPT_NOT_FOUND' });

        mockStorefrontReceipt.findOne.mockResolvedValue({ order: { channel: 'messenger', shop_id: 'shop-a' } });
        await expect(service.getReceipt('a-receipt-token-0000000000000000000000')).rejects.toMatchObject({ code: 'RECEIPT_NOT_FOUND' });
    });

    test('journey events bind the shop server-side and drop non-allowlisted names', async () => {
        const storefront = await service.getPublicStorefrontRecord(storefrontA.slug);

        await service.recordPublicEvents(storefront, {
            session_id: 'visitor-77',
            campaign_ref: 'night-live-1203',
            events: [
                { name: 'storefront_view' },
                { name: 'storefront_add_to_cart', product_id: PRODUCT_A, position: 2 },
                { name: 'first_order_captured' },
                { name: 'purchase_completed' },
            ],
        }, { ip: '103.0.0.1', headers: {} });

        expect(mockRecordFunnelEvent).toHaveBeenCalledTimes(2);
        const [first, second] = mockRecordFunnelEvent.mock.calls.map(([options]) => options);
        expect(first.event).toBe('storefront_view');
        expect(first.shopId).toBe('shop-a');
        expect(first.metadata.slug).toBe('shop-a-71c3');
        expect(second.metadata).toEqual(expect.objectContaining({
            product_id: PRODUCT_A, position: 2, campaign_ref: 'night-live-1203', session_id: 'visitor-77',
        }));
    });

    test('merchant stats separate visits, orders, unique customers, and delivered revenue', async () => {
        mockAuditLog.findAll.mockResolvedValue([
            { action: 'funnel:storefront_view', metadata: { session_id: 's-1' } },
            { action: 'funnel:storefront_view', metadata: { session_id: 's-1' } },
            { action: 'funnel:storefront_view', metadata: { session_id: 's-2' } },
            { action: 'funnel:storefront_handoff_copied', metadata: { session_id: 's-2' } },
        ].map((row) => ({ toJSON: () => row, ...row })));
        mockOrderFindAll.mockResolvedValue([
            { customer_id: 'c-1', order_status: 'confirmed', total: '900.00', metadata: { storefront: { campaign_ref: 'night-1203' } } },
            { customer_id: 'c-2', order_status: 'delivered', total: '1450.00', metadata: { storefront: { campaign_ref: 'night-1203' } } },
            { customer_id: 'c-2', order_status: 'cancelled', total: '500.00', metadata: {} },
        ].map((row) => ({ toJSON: () => row, ...row })));

        const stats = await service.getMerchantStats('shop-a', 7);

        expect(stats).toEqual(expect.objectContaining({
            days: 7,
            visits: 2,
            handoff_copies: 1,
            orders: 3,
            unique_customers: 2,
            delivered_orders: 1,
            delivered_revenue_bdt: 1450,
            campaign_refs: ['night-1203'],
            // M12 D12: per-campaign breakdown from committed order metadata;
            // delivered revenue only from delivered orders.
            campaigns: [{ campaign_ref: 'night-1203', orders: 2, delivered_orders: 1, delivered_revenue_bdt: 1450 }],
        }));

        // M12 SF-14: the response reports the ACTUAL requested window.
        const monthly = await service.getMerchantStats('shop-a', 30);
        expect(monthly.days).toBe(30);
        const clamped = await service.getMerchantStats('shop-a', 500);
        expect(clamped.days).toBe(90);
        expect(clamped.classification).toBe('order-outcome/1');
    });

    test('CI-11: delivered figures follow the shared classifier, not the raw status string', async () => {
        mockAuditLog.findAll.mockResolvedValue([]);
        mockOrderFindAll.mockResolvedValue([
            // Courier says delivered while order_status still lags.
            { customer_id: 'c-1', order_status: 'processing', total: '500.00', delivery_status: 'delivered', metadata: {} },
            // A partial receipt is in progress, never delivered.
            { customer_id: 'c-2', order_status: 'delivered', total: '700.00', delivery_status: 'partial_delivered', metadata: {} },
            // A dispatched cancellation is cancelled, never delivered/returned.
            { customer_id: 'c-3', order_status: 'cancelled', total: '900.00', delivery_status: 'cancelled', delivered_at: null, delivery_consignment_id: 'C-3', metadata: {} },
            // Partial return after delivery is RETURNED by the classifier.
            { customer_id: 'c-4', order_status: 'processing', total: '400.00', delivery_status: 'partial_returned', delivered_at: '2026-12-10T00:00:00Z', metadata: {} },
        ].map((row) => ({ toJSON: () => row, ...row })));

        const stats = await service.getMerchantStats('shop-a', 7);

        // Only the true DELIVERED row (index 0) counts; partial_delivered stays
        // out even though its order_status says delivered.
        expect(stats.delivered_orders).toBe(1);
        expect(stats.delivered_revenue_bdt).toBe(500);
        expect(stats.classification).toBe('order-outcome/1');
    });

    test('public checkout events cannot forge an order milestone', () => {
        // The server-bound allowlist is the wall: milestone/order events are
        // INTERNAL_FUNNEL_EVENTS and never accepted through the storefront
        // public route's PUBLIC_STOREFRONT_EVENTS set.
        expect(service.PUBLIC_STOREFRONT_EVENTS).toContain('storefront_view');
        expect(service.PUBLIC_STOREFRONT_EVENTS).not.toContain('first_order_captured');
        expect(service.PUBLIC_STOREFRONT_EVENTS).not.toContain('renewal_succeeded');
    });
});
