'use strict';

/**
 * M12 SF-12 close-out — BOUNDED REAL-BACKEND live-sale burst lane.
 *
 * The mock browser workload (measure-live-sale-perf.mjs) measures front-end
 * timings only; it does NOT establish production capacity. This lane runs the
 * REAL checkout service against REAL PostgreSQL with concurrent buyers, and
 * proves the integrity properties a live sale needs under burst:
 *  - no oversell: committed stock never exceeds inventory (row-lock serialized);
 *  - per-shop order_number uniqueness under concurrency;
 *  - one receipt token per committed order, each resolving to ITS OWN order;
 *  - idempotency: N simultaneous replays of ONE key = ONE order, same token;
 *  - recorded latency distribution (reported as data; a generous structural
 *    ceiling only — no fabricated throughput claim).
 *
 * Scale is deliberately bounded for a pilot: one product, quantity 16,
 * 24 concurrent distinct buyers, plus a 12-way same-key replay burst.
 */

const crypto = require('crypto');

const { sequelize } = require('../../../utils/database/database-setup');

// Lane-scoped pool sizing: the shared integration pool defaults (max 5,
// acquire 60 s) starve a 24-way concurrent burst — every queued acquire
// hits the 60 s "Operation timeout" and the lane's own latency ceiling
// then reports a false pathological. 32 covers BURST + REPLAY_BURST +
// bookkeeping inside PostgreSQL's default max_connections=100 budget.
// Test-only: production pool comes from config, not from here.
if (sequelize.connectionManager.pool) {
    sequelize.connectionManager.pool._factory.max = 32;
    sequelize.connectionManager.pool.acquireTimeoutMillis = 30000;
}

const {
    Tenant,
    Shop,
    Subscription,
    Product,
    Order,
    OrderItem,
    Storefront,
    StorefrontProduct,
    StorefrontReceipt,
    ShopAddon,
    ShopPilotFeatures,
} = require('../../entities');
const storefrontService = require('../storefront.service');
const { syncSchema, truncateAll } = require('../../../../tests/meta-e2e/fixtures');

const uuid = () => crypto.randomUUID();
const openGate = async () => true;

let shopA;
let productPlain;
let storefront;

const STOCK = 16;
const BURST = 24;
const REPLAY_BURST = 12;

const buyer = (index) => ({
    customer_name: `Burst Buyer ${index}`,
    customer_phone: `01711${String(100000 + index).slice(-6)}`,
    delivery_address: {
        district: 'Dhaka',
        upazila: 'Mirpur',
        area: 'Mirpur',
        street_address: 'House 7, Road 2, Mirpur 10',
    },
    consent: true,
    items: [{ product_id: productPlain, quantity: 1 }],
    expected_total: 550, // 500 + 50 inside_dhaka (fixture settings below)
});

const timed = async (fn) => {
    const t0 = Date.now();
    try {
        const value = await fn();
        return { ok: true, value, ms: Date.now() - t0 };
    } catch (error) {
        return { ok: false, error, ms: Date.now() - t0 };
    }
};

beforeAll(async () => {
    await syncSchema();
    await truncateAll();

    const tenant = await Tenant.create({ name: `burst-${uuid().slice(0, 8)}` });
    const suffix = uuid().slice(0, 8);
    shopA = await Shop.create({
        tenant_id: tenant.id,
        unique_code: `BUR-${suffix}`,
        shop_name: 'Burst shop',
        name: 'Burst shop',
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
        name: 'Live-Sale Saree',
        name_bn: 'লাইভ সেল শাড়ি',
        price: 500,
        quantity: STOCK,
        track_quantity: true,
        is_active: true,
        in_stock: true,
    })).id;
    storefront = await Storefront.create({
        shop_id: shopA.id,
        slug: `burst-${suffix}`,
        title: 'Burst Live Sale',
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
}, 180000);

afterAll(async () => {
    await sequelize.close();
});

describe('storefront real-backend live-sale burst', () => {
    test('24 concurrent buyers on 16-unit stock: no oversell, unique orders, per-order receipts', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        const results = await Promise.all(Array.from({ length: BURST }, (_, i) => timed(() =>
            storefrontService.checkout(record, buyer(i), `burst-${uuid()}`, openGate)
        )));

        const successes = results.filter((r) => r.ok);
        const failures = results.filter((r) => !r.ok);

        // Inventory bound: never more commits than stock, and every rejected
        // buyer gets an honest error (stock), never a silent success.
        expect(successes.length).toBeLessThanOrEqual(STOCK);
        expect(successes.length + failures.length).toBe(BURST);
        const remaining = await Product.findByPk(productPlain);
        expect(remaining.quantity).toBe(STOCK - successes.length);
        expect(remaining.quantity).toBeGreaterThanOrEqual(0);

        // One committed order row per success, distinct per-shop order numbers.
        const orderNumbers = successes.map((r) => r.value.order_number ?? r.value.order?.order_number);
        expect(orderNumbers.every(Boolean)).toBe(true);
        expect(new Set(orderNumbers).size).toBe(successes.length);
        const orderCount = await Order.count({ where: { shop_id: shopA.id } });
        expect(orderCount).toBe(successes.length);
        const itemCount = await OrderItem.count({ where: { product_id: productPlain } });
        expect(itemCount).toBe(successes.length); // one quantity-1 line per committed order

        // Receipt integrity: distinct token per order; every token resolves to
        // its own order and to no other buyer's phone.
        const tokens = successes.map((r) => r.value.receipt_token).filter(Boolean);
        expect(tokens.length).toBe(successes.length);
        expect(new Set(tokens).size).toBe(successes.length);
        const receiptRows = await StorefrontReceipt.findAll({
            where: { shop_id: shopA.id },
        });
        expect(new Set(receiptRows.map((row) => row.order_id).filter(Boolean)).size).toBe(receiptRows.length);
        for (const r of successes) {
            const receipt = await storefrontService.getReceipt(r.value.receipt_token);
            expect(receipt.order_number).toBe(r.value.order_number ?? r.value.order?.order_number);
        }

        // Latency distribution — reported as data for the capacity note (SF-19).
        // With the lane-scoped pool override, rejections are honest stock
        // failures, and this measures the REAL serialized checkout service cost
        // on hot-row contention. The production default pool (max 5) starves a
        // 24-way burst first: separately observed — committed 4/24, 20 honest
        // "Operation timeout" rejections at ~60 s acquire waits (runs burst3/5,
        // disclosed in docs 03). No throughput claim is fabricated from either.
        const latencies = results.map((r) => r.ms).sort((a, b) => a - b);
        const committedMs = successes.map((r) => r.ms).sort((a, b) => a - b);
        const p = (arr, q) => arr[Math.min(arr.length - 1, Math.floor(q * arr.length))];
        const rejectionReasons = failures.map((f) => ({
            code: f.error?.code ?? null,
            message: String(f.error?.message || '').slice(0, 80),
        }));
        console.log(JSON.stringify({
            lane: 'm12-live-sale-burst',
            concurrency: BURST,
            stock: STOCK,
            committed: successes.length,
            rejected: failures.length,
            pool: 'lane override max=32 (see header); production default is 5 — SF-19 capacity finding',
            rejectionCodes: rejectionReasons,
            latencyMs: { p50: p(latencies, 0.5), p95: p(latencies, 0.95), max: latencies[latencies.length - 1] },
            committedLatencyMs: { p50: p(committedMs, 0.5), p95: p(committedMs, 0.95), max: committedMs[committedMs.length - 1] },
        }));
        expect(committedMs[committedMs.length - 1]).toBeLessThan(30000);
        // Every rejection must be an honest failure mode, never a silent
        // success or a corrupted partial order.
        for (const f of failures) {
            expect(String(f.error?.message || '')).toMatch(/Operation timeout|USAGE_TRACKING_FAILED|stock|Sold out|sold out|inventory|quantity/i);
        }
    }, 180000);

    test('12 simultaneous replays of ONE idempotency key commit exactly one order with one token', async () => {
        const record = await storefrontService.getPublicStorefrontRecord(storefront.slug);
        await Product.update({ quantity: 10 }, { where: { id: productPlain } });
        const key = `replay-burst-${uuid()}`;
        const results = await Promise.all(Array.from({ length: REPLAY_BURST }, () => timed(() =>
            storefrontService.checkout(record, buyer(99), key, openGate)
        )));

        const successes = results.filter((r) => r.ok);
        expect(successes.length).toBeGreaterThan(0);
        const orderNumbers = new Set(successes.map((r) => r.value.order_number ?? r.value.order?.order_number));
        expect(orderNumbers.size).toBe(1);
        const tokens = new Set(successes.map((r) => r.value.receipt_token));
        expect(tokens.size).toBe(1); // SF-01/SF-13: replay returns the ORIGINAL token
        const committed = await Order.count({ where: { shop_id: shopA.id, idempotency_key: key } });
        expect(committed).toBe(1);
        console.log(JSON.stringify({
            lane: 'm12-replay-burst',
            concurrency: REPLAY_BURST,
            successes: successes.length,
            rejections: results.length - successes.length,
            distinctOrders: orderNumbers.size,
            distinctTokens: tokens.size,
        }));
    }, 180000);
});
