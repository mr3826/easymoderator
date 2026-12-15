'use strict';

/**
 * Commerce OS — real-PostgreSQL checkout lane (acceptance COS-06/08/09/10/11/13/16/17/18).
 *
 * The unit suites prove the shape with mocks; this lane proves the properties
 * that only the database can prove: row locks serializing concurrent last-unit
 * checkouts, the idempotency UNIQUE index under replay races, in-transaction
 * published-state revalidation (unpublish between quote and checkout), receipt
 * cascade behavior, and the merchant zone-delivery pricing against real shop
 * settings. The entitlement gate itself (pilot flag + STOREFRONT add-on) is
 * unit-proven; here it is stubbed at the service boundary so the lane tests
 * order integrity, not the gate.
 */

const crypto = require('crypto');

const { sequelize } = require('../../../utils/database/database-setup');
const {
    Tenant,
    Shop,
    Subscription,
    Product,
    ProductVariant,
    Order,
    OrderItem,
    Customer,
    Conversation,
    Storefront,
    StorefrontProduct,
    StorefrontReceipt,
    StorefrontHandoffRef,
    AuditLog,
    ShopAddon,
    ShopPilotFeatures,
    UsageEvent,
} = require('../../entities');
const storefrontService = require('../storefront.service');
const { syncSchema, truncateAll } = require('../../../../tests/meta-e2e/fixtures');

const uuid = () => crypto.randomUUID();
const openGate = async () => true;

let shopA;
let productPlain;
let productVariant;
let storefront;

const buyer = (phone, overrides = {}) => ({
    customer_name: 'Integration Buyer',
    customer_phone: phone,
    delivery_address: {
        district: 'Dhaka',
        upazila: 'Mirpur',
        area: 'Mirpur',
        street_address: 'House 7, Road 2, Mirpur 10',
    },
    consent: true,
    items: [{ product_id: productPlain, quantity: 1 }],
    // M12 D2: the buyer-confirmed server quote total (1×500 plain + 50
    // inside_dhaka zone charge). Call sites with different carts override it.
    expected_total: 550,
    ...overrides,
});

const checkoutKey = () => `checkout-${uuid().slice(0, 18)}`;
// M12: the public checkout response carries no orders-table PK; tests re-anchor
// on the per-shop-unique order_number (sequence-backed) instead.
const orderByNumber = (orderNumber) => Order.findOne({
    where: { shop_id: shopA.id, order_number: orderNumber },
});

beforeAll(async () => {
    await syncSchema();
    await truncateAll();

    const tenant = await Tenant.create({ name: `cos-${uuid().slice(0, 8)}` });
    const suffix = uuid().slice(0, 8);
    shopA = await Shop.create({
        tenant_id: tenant.id,
        unique_code: `COS-${suffix}`,
        shop_name: 'COS shop',
        name: 'COS shop',
        settings: { delivery: { area_pricing: [
            { zone: 'inside_dhaka', charge: 50 },
            { zone: 'sub_dhaka', charge: 80 },
            { zone: 'outside_dhaka', charge: 130 },
        ] } },
    });
    await Subscription.create({
        shop_id: shopA.id,
        status: 'active',
        plan_code: 'MERCHANT',
        plan_name: 'EasyModerator',
        plan_price: 0,
        billing_cycle: 'per_order',
        billing_model: 'per_order',
        per_order_charge_bdt: 10,
        conversations_limit: -1,
        orders_limit: -1,
        products_limit: -1,
        current_period_start: new Date(),
        current_period_end: new Date(Date.now() + 30 * 86400000),
        next_billing_date: new Date(Date.now() + 30 * 86400000),
    });
    await ShopPilotFeatures.create({ shop_id: shopA.id, storefront: true });
    await ShopAddon.create({ shop_id: shopA.id, addon_code: 'STOREFRONT', enabled: true });

    productPlain = (await Product.create({
        shop_id: shopA.id,
        name: 'Jordao T-shirt',
        name_bn: 'জর্দা টি-শার্ট',
        price: 500,
        quantity: 10,
        track_quantity: true,
        is_active: true,
        in_stock: true,
    })).id;
    const variantProduct = await Product.create({
        shop_id: shopA.id,
        name: 'Polo Shirt',
        price: 800,
        quantity: 6,
        track_quantity: true,
        is_active: true,
        in_stock: true,
    });
    productVariant = await ProductVariant.create({
        product_id: variantProduct.id,
        shop_id: shopA.id,
        option_name: 'Size',
        option_value: 'L',
        price: 850,
        quantity: 3,
        is_active: true,
    });
    storefront = await Storefront.create({
        shop_id: shopA.id,
        slug: `cos-live-${suffix}`,
        title: 'Live Sale Shop',
        settings: {},
        is_published: true,
        published_at: new Date(),
    });
    await StorefrontProduct.create({
        storefront_id: storefront.id,
        product_id: productPlain,
        variant_ids: [],
        position: 0,
    });
    await StorefrontProduct.create({
        storefront_id: storefront.id,
        product_id: variantProduct.id,
        variant_ids: [productVariant.id],
        position: 1,
    });
}, 180000);

afterAll(async () => {
    await sequelize.close();
});

describe('storefront real-database checkout integrity', () => {
    test('public catalog exposes tracked quantity for plain products and variants', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const catalog = await storefrontService.listPublicProducts(record);
        const plain = catalog.find((product) => product.id === productPlain);
        const variantProductRow = catalog.find((product) => product.variants?.length);

        expect(plain).toEqual(expect.objectContaining({ quantity: 10, available: true }));
        expect(variantProductRow.variants[0]).toEqual(expect.objectContaining({ quantity: 3, available: true }));
    });

    test('quote prices from live catalog and merchant zone settings', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const quoted = await storefrontService.quote(record, {
            items: [
                { product_id: productPlain, quantity: 2 },
                { product_id: (await ProductVariant.findByPk(productVariant.id)).product_id, variant_id: productVariant.id, quantity: 1 },
            ],
            delivery_address: { district: 'Dhaka', area: 'Mirpur' },
        });

        expect(quoted.subtotal).toBe(1850); // 2x500 + 1x850 live variant price
        expect(quoted.delivery_fee).toBe(50); // merchant inside_dhaka zone charge
        expect(quoted.delivery_zone).toBe('inside_dhaka');
        expect(quoted.total).toBe(1900);
    });

    test('COS-09/16: valid checkout commits exactly one order, deducts variant stock, and issues a receipt', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const before = Number((await ProductVariant.findByPk(productVariant.id)).quantity);

        const result = await storefrontService.checkout(record, buyer('01711000001', {
            items: [{ product_id: (await ProductVariant.findByPk(productVariant.id)).product_id, variant_id: productVariant.id, quantity: 1 }],
            expected_total: 900, // 850 variant + 50 inside_dhaka
            campaign_ref: 'night-live-1203',
        }), checkoutKey(), openGate);

        expect(result.order_status).toBe('confirmed');
        expect(result).not.toHaveProperty('order_id');
        expect(result.receipt_token).toMatch(/^[A-Za-z0-9_-]{32,64}$/);
        const order = await orderByNumber(result.order_number);
        expect(order.channel).toBe('storefront');
        expect(Number(order.delivery_fee)).toBe(50); // merchant inside_dhaka zone charge
        expect(Number(order.total)).toBe(900); // 850 + 50
        expect(order.metadata.storefront.campaign_ref).toBe('night-live-1203');
        expect(order.metadata.storefront.delivery_zone).toBe('inside_dhaka');
        expect(Number((await ProductVariant.findByPk(productVariant.id)).quantity)).toBe(before - 1);

        const receipt = await storefrontService.getReceipt(result.receipt_token);
        expect(receipt.order_number).toBe(order.order_number);
        expect(receipt.total).toBe(900);
        expect(JSON.stringify(receipt)).not.toMatch(/01711000001|Integration Buyer/);

        // COS-10 replay: same idempotency key + same payload returns the SAME
        // committed order; stock must not move a second time.
        const replay = await storefrontService.checkout(record, buyer('01711000001', {
            items: [{ product_id: (await ProductVariant.findByPk(productVariant.id)).product_id, variant_id: productVariant.id, quantity: 1 }],
            expected_total: 900,
            campaign_ref: 'night-live-1203',
        }), order.idempotency_key, openGate);
        expect(replay.order_number).toBe(result.order_number);
        expect(replay.receipt_token).toBe(result.receipt_token);
        expect(Number((await ProductVariant.findByPk(productVariant.id)).quantity)).toBe(before - 1);
        expect(await OrderItem.count({ where: { order_id: order.id } })).toBe(1);
    });

    test('COS-18: changed payload under the same idempotency key is rejected without a second order', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const key = checkoutKey();

        await storefrontService.checkout(record, buyer('01711000002'), key, openGate);
        await expect(storefrontService.checkout(record, buyer('01711000002', {
            items: [{ product_id: productPlain, quantity: 2 }],
            expected_total: 1050,
        }), key, openGate)).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });

        expect(await Order.count({ where: { customer_phone: '01711000002' } })).toBe(1);
    });

    test('same idempotency key rejects a changed recipient/delivery fingerprint even when the total is unchanged', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const key = checkoutKey();
        const phone = '01711000012';

        await storefrontService.checkout(record, buyer(phone), key, openGate);
        await expect(storefrontService.checkout(record, buyer(phone, {
            delivery_address: {
                district: 'Dhaka',
                upazila: 'Mirpur',
                area: 'Mirpur',
                street_address: 'House 99, Road 8, Mirpur 10',
            },
        }), key, openGate)).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });

        expect(await Order.count({ where: { customer_phone: phone } })).toBe(1);
    });

    test('legacy no-total replay validates the committed snapshot before returning the order', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const key = checkoutKey();
        const original = buyer('01711000009', { campaign_ref: 'legacy-live' });
        const result = await storefrontService.checkout(record, original, key, openGate);
        const order = await orderByNumber(result.order_number);

        await order.update({
            metadata: {
                ...order.metadata,
                storefront: {
                    ...order.metadata.storefront,
                    idempotency_payload_hash: null,
                },
            },
        });

        const { expected_total: _ignored, ...legacyRetry } = buyer('+8801711000009', {
            campaign_ref: 'legacy-live',
        });
        const replay = await storefrontService.checkout(record, legacyRetry, key, openGate);
        expect(replay.order_number).toBe(result.order_number);

        await expect(storefrontService.checkout(record, {
            ...legacyRetry,
            items: [{ product_id: productPlain, quantity: 2 }],
        }, key, openGate)).rejects.toMatchObject({
            status: 409,
            code: 'IDEMPOTENCY_KEY_REUSED',
        });
    });

    test('COS-11: concurrent checkouts for the last tracked unit sell it exactly once', async () => {
        const variant = await ProductVariant.create({
            product_id: (await Product.create({
                shop_id: shopA.id, name: 'Last Cap', price: 300, quantity: 1,
                track_quantity: true, is_active: true, in_stock: true,
            })).id,
            shop_id: shopA.id,
            option_name: 'Size',
            option_value: 'M',
            price: 300,
            quantity: 1,
            is_active: true,
        });
        const capProduct = await Product.findByPk(variant.product_id);
        await StorefrontProduct.create({
            storefront_id: storefront.id,
            product_id: capProduct.id,
            variant_ids: [variant.id],
            position: 9,
        });

        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const outcomes = await Promise.allSettled([1, 2].map((n) => storefrontService.checkout(record, buyer(`0171100001${n}`, {
            items: [{ product_id: capProduct.id, variant_id: variant.id, quantity: 1 }],
            expected_total: 350, // 300 cap + 50 inside_dhaka
        }), checkoutKey(), openGate)));

        const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
        const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(rejected[0].reason.code).toBe('INSUFFICIENT_STOCK');
        expect(Number((await ProductVariant.findByPk(variant.id)).quantity)).toBe(0);
        expect(await OrderItem.count({ where: { variant_id: variant.id } })).toBe(1);
    });

    test('SF-16: concurrent storefront checkouts reserve a finite order limit atomically', async () => {
        const limitedProduct = await Product.create({
            shop_id: shopA.id,
            name: 'Usage Limited Item',
            price: 300,
            quantity: 4,
            track_quantity: true,
            is_active: true,
            in_stock: true,
        });
        await StorefrontProduct.create({
            storefront_id: storefront.id,
            product_id: limitedProduct.id,
            variant_ids: [],
            position: 10,
        });
        const subscription = await Subscription.findOne({ where: { shop_id: shopA.id } });
        await UsageEvent.destroy({ where: { shop_id: shopA.id, resource_type: 'orders' } });
        await subscription.update({ orders_used: 0, orders_limit: 1 });

        try {
            const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
            const outcomes = await Promise.allSettled([1, 2].map((n) => storefrontService.checkout(record, buyer(`017110000${n + 20}`, {
                items: [{ product_id: limitedProduct.id, quantity: 1 }],
                expected_total: 350,
            }), checkoutKey(), openGate)));

            expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
            expect(outcomes.filter((outcome) => outcome.status === 'rejected')[0].reason)
                .toMatchObject({ status: 402, code: 'USAGE_LIMIT_EXCEEDED' });
            await subscription.reload();
            expect(subscription.orders_used).toBe(1);
            expect(await Order.count({ where: { shop_id: shopA.id, channel: 'storefront' } })).toBeGreaterThan(0);
        } finally {
            await subscription.update({ orders_limit: -1 });
        }
    });

    test('COS-17: unpublishing between quote and checkout blocks the order inside the transaction', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const quoted = await storefrontService.quote(record, { items: [{ product_id: productPlain, quantity: 1 }] });
        expect(quoted.total).toBeGreaterThan(0);

        await storefront.update({ is_published: false });
        await expect(storefrontService.checkout(record, buyer('01711000003'), checkoutKey(), openGate))
            .rejects.toMatchObject({ code: 'STOREFRONT_UNAVAILABLE' });
        expect(await Order.count({ where: { customer_phone: '01711000003' } })).toBe(0);

        // COS-06: price/fee drift after the buyer's quote requires
        // reconfirmation instead of silently charging a new total.
        await storefront.update({ is_published: true });
        const stale = buyer('01711000004', { expected_total: 999999 });
        await expect(storefrontService.checkout(record, stale, checkoutKey(), openGate))
            .rejects.toMatchObject({ status: 409, code: 'CHECKOUT_TOTAL_CHANGED' });
        expect(await Order.count({ where: { customer_phone: '01711000004' } })).toBe(0);
    });

    test('COS-05: an unlisted foreign product can never enter this storefront cart', async () => {
        const otherTenant = await Tenant.create({ name: `cos-other-${uuid().slice(0, 8)}` });
        const otherShop = await Shop.create({
            tenant_id: otherTenant.id, unique_code: `COO-${uuid().slice(0, 8)}`,
            shop_name: 'Other', name: 'Other',
        });
        const foreign = await Product.create({
            shop_id: otherShop.id, name: 'Foreign Ring', price: 10, quantity: 5, is_active: true,
        });

        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        await expect(storefrontService.checkout(record, buyer('01711000005', {
            items: [{ product_id: foreign.id, quantity: 1 }],
        }), checkoutKey(), openGate)).rejects.toMatchObject({ code: 'STOREFRONT_PRODUCT_NOT_SELECTED' });
        expect(await Order.count({ where: { customer_phone: '01711000005' } })).toBe(0);
    });

    test('COS-13: a merchant-minted handoff ref links only the phone-matched buyer', async () => {
        const messengerCustomer = await Customer.create({
            shop_id: shopA.id, name: 'Maliya Messenger', phone: '01711000006',
            channel_type: 'messenger', channel_user_id: 'psid-987654321',
        });
        const conversation = await Conversation.create({
            shop_id: shopA.id, customer_id: messengerCustomer.id, channel: 'messenger',
            role: 'user', message: 'Assalamu alaikum',
        });
        const minted = await storefrontService.createMerchantHandoffRef(shopA.id, { conversation_id: conversation.id });
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);

        await expect(storefrontService.resolveHandoffContext(record, minted.code)).resolves.toEqual({ restored: true });
        const result = await storefrontService.checkout(record, buyer('01711000006', { ctx: minted.code }), checkoutKey(), openGate);
        expect(result.order_number).toBeTruthy();

        const order = await orderByNumber(result.order_number);
        expect(order.customer_id).toBe(messengerCustomer.id);
        expect(order.metadata.storefront.handoff).toBe('verified_conversation_ref');

        const stranger = await storefrontService.checkout(record, buyer('01711000007', { ctx: minted.code }), checkoutKey(), openGate);
        const strangerOrder = await orderByNumber(stranger.order_number);
        expect(strangerOrder.metadata.storefront).not.toHaveProperty('handoff');
        expect(strangerOrder.customer_id).not.toBe(messengerCustomer.id);
        expect(await Customer.findByPk(strangerOrder.customer_id)).toMatchObject({ phone: '01711000007' });

        const ref = await StorefrontHandoffRef.findOne({ where: { shop_id: shopA.id } });
        expect(ref.code_hash).toMatch(/^[a-f0-9]{64}$/); // plaintext never stored
        expect(ref.uses).toBeGreaterThanOrEqual(1);
    });

    test('receipts cascade with the order and journey events bind the shop server-side', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const result = await storefrontService.checkout(record, buyer('01711000008'), checkoutKey(), openGate);
        const order = await orderByNumber(result.order_number);
        expect(await StorefrontReceipt.count({ where: { order_id: order.id } })).toBe(1);

        await storefrontService.recordPublicEvents(record, {
            session_id: 'visitor-integration-1',
            campaign_ref: 'night-live-1203',
            events: [{ name: 'storefront_view' }, { name: 'storefront_add_to_cart', product_id: productPlain }],
        }, { ip: '103.1.1.1', headers: {} });
        const rows = await AuditLog.findAll({ where: { shop_id: shopA.id, resource_type: 'funnel_event' } });
        const actions = rows.map((row) => row.action);
        // Both journey events landed, bound to the shop by the SERVER. The
        // order path also emits its own existing first_order_captured milestone.
        expect(actions).toEqual(expect.arrayContaining([
            'funnel:storefront_view', 'funnel:storefront_add_to_cart',
        ]));
        const viewRow = rows.find((row) => row.action === 'funnel:storefront_view');
        expect(viewRow.metadata.slug).toBe(storefront.slug);
        expect(viewRow.metadata.session_id).toBe('visitor-integration-1');

        // Revocation by order deletion: the buyer's link stops resolving.
        await Order.destroy({ where: { id: order.id } });
        expect(await StorefrontReceipt.count({ where: { order_id: order.id } })).toBe(0);
        await expect(storefrontService.getReceipt(result.receipt_token))
            .rejects.toMatchObject({ code: 'RECEIPT_NOT_FOUND' });
    });

    test('CI-01 closure: shared phone links NO customer at checkout; single-owner variant spelling links without duplicating', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);

        // Two customers, one normalized number, two RAW spellings — permitted
        // by the (shop_id, phone) unique index and reachable in production
        // through webhook vs manual intake.
        const shared = '01711099001';
        const custA = await Customer.create({ shop_id: shopA.id, name: 'CI-01 A', phone: shared, channel_type: 'manual', channel_user_id: `ci01-a-${shared}` });
        const custB = await Customer.create({ shop_id: shopA.id, name: 'CI-01 B', phone: `+88${shared}`, channel_type: 'webchat', channel_user_id: `ci01-b-${shared}` });

        const ambiguous = await storefrontService.checkout(record, buyer(shared), checkoutKey(), openGate);
        const ambiguousOrder = await orderByNumber(ambiguous.order_number);
        // Deterministic canonical-form pick is EXACTLY the misattribution this
        // closes — neither A nor B owns the order now; it stays an unlinked
        // PHONE_MATCH candidate for the read models.
        expect(ambiguousOrder.customer_id).toBeNull();
        expect(ambiguousOrder.customer_phone).toBe(shared);
        // No third "duplicate owner" row was created either.
        expect(await Customer.count({ where: { shop_id: shopA.id, phone: [shared, `+88${shared}`] } })).toBe(2);
        void [custA, custB];

        // Unambiguous case: sole owner stored in the +88 spelling; checkout
        // arrives with the canonical spelling and must link that row INSTEAD
        // of creating a duplicate (pre-fix this created a second row).
        const sole = '01711099002';
        const custC = await Customer.create({ shop_id: shopA.id, name: 'CI-01 C', phone: `+88${sole}`, channel_type: 'manual', channel_user_id: `ci01-c-${sole}` });
        const linked = await storefrontService.checkout(record, buyer(sole), checkoutKey(), openGate);
        const linkedOrder = await orderByNumber(linked.order_number);
        expect(linkedOrder.customer_id).toBe(custC.id);
        expect(await Customer.count({ where: { shop_id: shopA.id, phone: [sole, `+88${sole}`] } })).toBe(1);
    });
});
