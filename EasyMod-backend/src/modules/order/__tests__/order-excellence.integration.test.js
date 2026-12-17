'use strict';

process.env.NODE_ENV = 'test';
process.env.MOBILE_API_ENABLED = 'true';

const request = require('supertest');
const { v4: uuidv4 } = require('uuid');
const { sequelize } = require('../../../utils/database/database-setup');
const { generateAccessToken } = require('../../../utils/jwt.util');
const {
    User, Tenant, Shop, UserShop, Product, ProductVariant, Order, OrderItem, OrderReturn,
} = require('../../entities');
const AuditLog = require('../../audit/audit-log.entity');
const app = require('../../../app');

/**
 * M08 — the acceptance battery the mission is judged by. Every test here runs
 * against REAL PostgreSQL in one transaction-per-assertion-free environment:
 * the concurrency and integrity claims (poisha math, variant invariant,
 * confirm atomicity, restore-once, bulk replay, authority gates, export
 * truth, amendment reconciliation) are only worth what a real database proves.
 */
describe('M08 order excellence on real PostgreSQL', () => {
    let tenant;
    let shop;
    let owner;
    let staff;
    let ownerToken;
    let memberToken;
    const cleanups = [];

    const newShopFixture = async () => {
        const suffix = uuidv4();
        owner = await User.create({
            email: `m08-owner-${suffix}@example.test`,
            password: 'integration-only',
            full_name: 'M08 Owner',
            settings: {},
        });
        staff = await User.create({
            email: `m08-staff-${suffix}@example.test`,
            password: 'integration-only',
            full_name: 'M08 Staff',
            settings: {},
        });
        tenant = await Tenant.create({ name: `M08 Tenant ${suffix}` });
        shop = await Shop.create({
            unique_code: `M08-${suffix}`.slice(0, 20),
            tenant_id: tenant.id,
            shop_name: `M08 Shop ${suffix}`,
            name: `M08 Shop ${suffix}`,
        });
        await UserShop.create({ user_id: owner.id, shop_id: shop.id, role: 'owner', is_active: true });
        await UserShop.create({ user_id: staff.id, shop_id: shop.id, role: 'staff', is_active: true });
        ownerToken = generateAccessToken({ userId: owner.id, email: owner.email, shopId: shop.id, tokenVersion: owner.token_version, mfaVerified: false });
        memberToken = generateAccessToken({ userId: staff.id, email: staff.email, shopId: shop.id, tokenVersion: staff.token_version, mfaVerified: false });
    };

    const makeProduct = async (fields = {}) => {
        const suffix = uuidv4();
        const product = await Product.create({
            shop_id: shop.id,
            name: `M08 product ${suffix}`.slice(0, 80),
            sku: `M08-${suffix}`.slice(0, 32),
            price: 100,
            quantity: 10,
            track_quantity: true,
            low_stock_threshold: 2,
            is_active: true,
            ...fields,
        });
        cleanups.push(() => ProductVariant.destroy({ where: { product_id: product.id }, force: true })
            .then(() => Product.destroy({ where: { id: product.id }, force: true })));
        return product;
    };

    const makeVariant = async (product, fields = {}) => {
        const variant = await ProductVariant.create({
            product_id: product.id,
            shop_id: shop.id,
            option_name: 'Size',
            option_value: fields.option_value || 'M',
            price: Number(fields.price ?? product.price),
            quantity: fields.quantity ?? 5,
            is_active: true,
        });
        return variant;
    };

    const createOrder = (payload, key = null, auth = ownerToken) => {
        const req = request(app)
            .post('/api/order')
            .set('Authorization', `Bearer ${auth}`);
        if (key) req.set('Idempotency-Key', key);
        return req.send(payload).then(async (res) => {
            if (res.body?.data?.id) cleanups.push(async () => {
                await OrderItem.destroy({ where: { order_id: res.body.data.id }, force: true });
                await OrderReturn.destroy({ where: { order_id: res.body.data.id }, force: true });
                await Order.destroy({ where: { id: res.body.data.id }, force: true });
            });
            return res;
        });
    };

    const orderPayload = (product, quantity = 1, extra = {}) => ({
        customer_name: 'M08 synthetic customer',
        customer_phone: '01700000000',
        channel: 'manual',
        payment_status: 'pending',
        delivery_address: 'Synthetic address, Dhaka',
        items: [{ product_id: product.id, quantity }],
        ...extra,
    });

    beforeAll(newShopFixture, 60000);

    afterAll(async () => {
        for (const cleanup of cleanups) { try { await cleanup(); } catch (_) { /* best effort */ } }
        if (shop?.id) {
            await AuditLog.destroy({ where: { shop_id: shop.id } });
            await sequelize.query('DELETE FROM order_sequences WHERE shop_id = :shopId', { replacements: { shopId: shop.id } });
            await Order.destroy({ where: { shop_id: shop.id }, force: true }).catch(() => {});
            await Product.destroy({ where: { shop_id: shop.id }, force: true }).catch(() => {});
        }
        await UserShop.destroy({ where: { user_id: [owner.id, staff.id] } }).catch(() => {});
        await User.destroy({ where: { id: [owner.id, staff.id] }, force: true }).catch(() => {});
        await Shop.destroy({ where: { id: shop.id }, force: true }).catch(() => {});
        await Tenant.destroy({ where: { id: tenant.id }, force: true }).catch(() => {});
    }, 60000);

    // ── ORD-05 poisha money ─────────────────────────────────────────────────
    test('ORD-05: float-drift prices persist as exact poisha', async () => {
        const p1 = await makeProduct({ price: 10.10, quantity: 100 });
        const p2 = await makeProduct({ price: 10.20, quantity: 100 });
        const p3 = await makeProduct({ price: 10.30, quantity: 100 });
        const res = await createOrder({
            customer_name: 'Poisha check',
            customer_phone: '01700000001',
            channel: 'manual',
            items: [
                { product_id: p1.id, quantity: 1 },
                { product_id: p2.id, quantity: 1 },
                { product_id: p3.id, quantity: 1 },
            ],
            delivery_fee: 0,
            tax: 0,
            discount: 0,
        });
        expect(res.status).toBe(201);
        // Naive float accumulation gives 30.600000000000001; poisha gives exactly 30.6
        expect(Number(res.body.data.subtotal)).toBe(30.6);
        expect(Number(res.body.data.total)).toBe(30.6);
        const stored = await Order.findByPk(res.body.data.id);
        expect(Number(stored.total)).toBe(30.6);
    });

    test('ORD-05: discount beyond the order is rejected, not clamped', async () => {
        const product = await makeProduct({ price: 50 });
        const res = await createOrder({
            ...orderPayload(product),
            discount: 500,
        });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('DISCOUNT_EXCEEDS_TOTAL');
    });

    // ── ORD-01 variant invariant ────────────────────────────────────────────
    test('ORD-01: product-level line on a variant-bearing product is refused (all channels)', async () => {
        const product = await makeProduct({ price: 600, quantity: 20 });
        await makeVariant(product, { option_value: 'M', quantity: 3 });
        await makeVariant(product, { option_value: 'L', quantity: 2 });

        const res = await createOrder(orderPayload(product));
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('PRODUCT_VARIANT_REQUIRED');

        const bound = await createOrder({
            ...orderPayload(product),
            items: [{ product_id: product.id, variant_id: (await ProductVariant.findOne({ where: { product_id: product.id, option_value: 'L' } })).id, quantity: 1 }],
        });
        expect(bound.status).toBe(201);
        // Variant stock moved, product-level stock untouched (S-1 coherence input)
        const variantL = await ProductVariant.findOne({ where: { product_id: product.id, option_value: 'L' } });
        expect(Number(variantL.quantity)).toBe(1);
        const refreshed = await Product.findByPk(product.id);
        expect(Number(refreshed.quantity)).toBe(20);
        // Provenance recorded (ORD-07)
        expect(Array.isArray(bound.body.data.metadata?.inventory_deductions)).toBe(true);
    });

    test('ORD-01: last-unit concurrent variant creates commit exactly one order', async () => {
        const product = await makeProduct({ price: 500, quantity: 30 });
        const variant = await makeVariant(product, { option_value: 'S', quantity: 1 });
        const items = [{ product_id: product.id, variant_id: variant.id, quantity: 1 }];
        const payloads = {
            customer_name: 'Last unit',
            customer_phone: '01700000002',
            channel: 'manual',
            items,
        };

        const [a, b] = await Promise.all([
            createOrder(payloads, `last-unit-${uuidv4()}`),
            createOrder(payloads, `last-unit-${uuidv4()}`),
        ]);
        const statuses = [a.status, b.status].sort();
        expect(statuses).toEqual([201, 409]);
        const after = await ProductVariant.findByPk(variant.id);
        expect(Number(after.quantity)).toBe(0);
    });

    // ── ORD-03/04 confirm atomicity ────────────────────────────────────────
    test('ORD-03/04: concurrent confirms on a pending order commit once with exactly one invoice', async () => {
        const product = await makeProduct({ price: 200 });
        const created = await createOrder(orderPayload(product, 2));
        expect(created.status).toBe(201);
        const orderId = created.body.data.id;
        await Order.update({ order_status: 'pending' }, { where: { id: orderId } });

        const [r1, r2] = await Promise.all([
            request(app).post(`/api/order/${orderId}/confirm`).set('Authorization', `Bearer ${ownerToken}`),
            request(app).post(`/api/order/${orderId}/confirm`).set('Authorization', `Bearer ${ownerToken}`),
        ]);
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        const order = await Order.findByPk(orderId);
        expect(order.order_status).toBe('confirmed');

        const { Invoice } = require('../../entities');
        const shopInvoices = await Invoice.findAll({ where: { shop_id: shop.id } });
        const invoices = shopInvoices.filter((inv) => inv.metadata?.orderId === orderId);
        expect(invoices).toHaveLength(1);
        await Invoice.destroy({ where: { shop_id: shop.id }, force: true });
    });

    // ── ORD-02 restore-once through provenance ─────────────────────────────
    test('ORD-02: cancel restores recorded deductions exactly once; repeated cancel cannot double-restore', async () => {
        const product = await makeProduct({ price: 100, quantity: 10 });
        const created = await createOrder(orderPayload(product, 4));
        const orderId = created.body.data.id;
        expect(Number((await Product.findByPk(product.id)).quantity)).toBe(6);

        const first = await request(app)
            .post(`/api/order/${orderId}/cancel`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ reason: 'integration test cancel' });
        expect(first.status).toBe(200);
        expect(Number((await Product.findByPk(product.id)).quantity)).toBe(10);

        const second = await request(app)
            .post(`/api/order/${orderId}/cancel`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ reason: 'double cancel' });
        // Already cancelled: an honest refusal (409 transition or 400 state),
        // and — the assertion that matters — stock did NOT move again.
        expect([200, 400, 409]).toContain(second.status);
        expect(Number((await Product.findByPk(product.id)).quantity)).toBe(10);
    });

    // ── ORD-14 returns lifecycle ───────────────────────────────────────────
    test('ORD-14: approve does not restock; receive restores once through provenance', async () => {
        const product = await makeProduct({ price: 100, quantity: 10 });
        const created = await createOrder(orderPayload(product, 3));
        const orderId = created.body.data.id;
        await Order.update({ order_status: 'delivered', delivered_at: new Date() }, { where: { id: orderId } });

        const initiated = await request(app)
            .post(`/api/order/${orderId}/return`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ reason: 'Damaged' });
        expect(initiated.status).toBe(201);

        const approved = await request(app)
            .patch(`/api/order/${orderId}/return/status`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ status: 'approved' });
        expect(approved.status).toBe(200);
        expect(Number((await Product.findByPk(product.id)).quantity)).toBe(7); // NOT restored on approval

        const received = await request(app)
            .patch(`/api/order/${orderId}/return/status`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ status: 'received' });
        expect(received.status).toBe(200);
        expect(Number((await Product.findByPk(product.id)).quantity)).toBe(10);

        const again = await request(app)
            .patch(`/api/order/${orderId}/return/status`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ status: 'received' });
        expect(again.status).toBe(200);
        expect(Number((await Product.findByPk(product.id)).quantity)).toBe(10); // never double

        const row = await OrderReturn.findOne({ where: { order_id: orderId } });
        expect(row.shop_id).toBe(shop.id);
        expect(row.received_at).not.toBeNull();

        const listed = await request(app)
            .get('/api/order/returns')
            .set('Authorization', `Bearer ${ownerToken}`);
        expect(listed.status).toBe(200);
        expect(listed.body.data.map((r) => r.orderId)).toContain(orderId);
    });

    test('ORD-14: member cannot decide a return', async () => {
        const product = await makeProduct({ price: 100, quantity: 4 });
        const created = await createOrder(orderPayload(product, 1));
        await Order.update({ order_status: 'delivered', delivered_at: new Date() }, { where: { id: created.body.data.id } });
        await request(app).post(`/api/order/${created.body.data.id}/return`)
            .set('Authorization', `Bearer ${ownerToken}`).send({ reason: 'x' });
        const res = await request(app)
            .patch(`/api/order/${created.body.data.id}/return/status`)
            .set('Authorization', `Bearer ${memberToken}`)
            .send({ status: 'approved' });
        expect(res.status).toBe(403);
    });

    // ── ORD-09 search widening ─────────────────────────────────────────────
    test('ORD-09: unlinked snapshot orders are findable by name and normalized phone variants', async () => {
        const product = await makeProduct({ price: 100, quantity: 5 });
        const created = await createOrder({
            ...orderPayload(product, 1),
            customer_name: 'Rahim Uddin Synthetic',
            customer_phone: '01799887766',
        });
        expect(created.status).toBe(201);
        // Simulate checkout-verbatim storage: the +88 spelling (the REST
        // validator itself normalizes local forms; shared/inbox paths store raw).
        await Order.update({ customer_phone: '+8801799887766' }, { where: { id: created.body.data.id } });

        const byName = await request(app)
            .get('/api/order?search=Rahim Uddin Synth')
            .set('Authorization', `Bearer ${ownerToken}`);
        expect(byName.status).toBe(200);
        expect(byName.body.data.map((o) => o.id)).toContain(created.body.data.id);

        // typed with the local spelling; stored as +88 form
        const byPhone = await request(app)
            .get('/api/order?search=01799887766')
            .set('Authorization', `Bearer ${ownerToken}`);
        expect(byPhone.body.data.map((o) => o.id)).toContain(created.body.data.id);

        // honest total meta
        expect(byPhone.body.meta).toBeDefined();
        expect(typeof byPhone.body.meta.total).toBe('number');
    });

    // ── ORD-13 payment authority + E-4 ─────────────────────────────────────
    test('ORD-13: member cannot open a paid order; owner with evidence can', async () => {
        const product = await makeProduct({ price: 100, quantity: 5 });
        const asMember = await createOrder(orderPayload(product, 1, { payment_status: 'paid' }), null, memberToken);
        expect(asMember.status).toBe(403);
        expect(asMember.body.code).toBe('PAYMENT_AUTHORITY_REQUIRED');

        const asOwnerNoEvidence = await createOrder(orderPayload(product, 1, { payment_status: 'paid' }));
        expect(asOwnerNoEvidence.status).toBe(403);

        const asOwner = await createOrder(orderPayload(product, 1, {
            payment_status: 'paid',
            payment_evidence: 'bKash txn SYNTH-991',
            payment_method: 'bkash',
        }));
        expect(asOwner.status).toBe(201);
    });

    // ── ORD-17 amendment ───────────────────────────────────────────────────
    test('ORD-17: amend reconciles stock through provenance and recomputes totals; quantity PATCH is refused', async () => {
        const product = await makeProduct({ price: 100, quantity: 10 });
        const created = await createOrder(orderPayload(product, 4));
        const orderId = created.body.data.id;
        expect(Number((await Product.findByPk(product.id)).quantity)).toBe(6);

        const rawQuantity = await request(app)
            .patch(`/api/order/${orderId}`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ quantity: 2 });
        // Refused in layers: the update validator (400) or the service guard
        // (409 ORDER_QUANTITY_REQUIRES_AMENDMENT). Either way quantity never
        // changes through the plain path.
        expect([400, 409]).toContain(rawQuantity.status);
        if (rawQuantity.status === 409) {
            expect(rawQuantity.body.code).toBe('ORDER_QUANTITY_REQUIRES_AMENDMENT');
        }

        const amended = await request(app)
            .patch(`/api/order/${orderId}/amend`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({
                items: [{ product_id: product.id, quantity: 2 }],
                discount: 50,
            });
        expect(amended.status).toBe(200);
        expect(Number((await Product.findByPk(product.id)).quantity)).toBe(8);
        expect(Number(amended.body.data.subtotal)).toBe(200);
        expect(Number(amended.body.data.total)).toBe(150);

        const activity = await request(app)
            .get(`/api/order/${orderId}/activity`)
            .set('Authorization', `Bearer ${ownerToken}`);
        expect(activity.status).toBe(200);
        expect(activity.body.data.events.some((e) => e.kind === 'amendment')).toBe(true);
    });

    // ── ORD-16 export ──────────────────────────────────────────────────────
    test('ORD-16: server export honors filters, caps rows, and escapes formula cells', async () => {
        const product = await makeProduct({ price: 100, quantity: 10 });
        await createOrder({
            ...orderPayload(product, 1),
            customer_name: '=HYPERLINK("evil")',
            customer_phone: '01700000009',
        });

        const res = await request(app)
            .get('/api/order/export?search=HYPERLINK')
            .set('Authorization', `Bearer ${ownerToken}`);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/text\/csv/);
        expect(res.text).toContain('Order');
        // formula-injection neutralized with the quote prefix
        expect(res.text).toContain('"\'=HYPERLINK');
    });

    // ── ORD-12 bulk ────────────────────────────────────────────────────────
    test('ORD-12: bulk validates rows and replays a batch without duplicates', async () => {
        const product = await makeProduct({ price: 100, quantity: 10 });
        const batchId = `batch-${uuidv4()}`;
        const rows = [
            { ...orderPayload(product, 1), customer_phone: '01700000021' },
            { ...orderPayload(product, 1), customer_phone: 'not-a-phone' },
        ];
        const first = await request(app)
            .post('/api/order/bulk')
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ batch_id: batchId, orders: rows });
        // The validator rejects the whole request for the malformed row.
        expect(first.status).toBe(400);

        const cleanRows = [
            { ...orderPayload(product, 1), customer_phone: '01700000022' },
            { ...orderPayload(product, 1), customer_phone: '01700000023' },
        ];
        const ok = await request(app)
            .post('/api/order/bulk')
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ batch_id: `batch-${uuidv4()}`, orders: cleanRows });
        expect(ok.status).toBe(207);
        expect(ok.body.summary).toEqual({ total: 2, succeeded: 2, failed: 0 });
        const createdIds = ok.body.results.map((r) => r.order_id);
        createdIds.forEach((id) => cleanups.push(async () => {
            await OrderItem.destroy({ where: { order_id: id }, force: true });
            await Order.destroy({ where: { id }, force: true });
        }));
        expect(await Order.count({ where: { shop_id: shop.id, id: createdIds } })).toBe(2);

        const retryKey = `batch-${uuidv4()}`;
        const replay = await request(app)
            .post('/api/order/bulk')
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ batch_id: retryKey, orders: [cleanRows[0]] });
        expect(replay.body.summary.succeeded).toBe(1);
        const replayAgain = await request(app)
            .post('/api/order/bulk')
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ batch_id: retryKey, orders: [cleanRows[0]] });
        expect(replayAgain.body.summary.succeeded).toBe(1);
        expect(replayAgain.body.results[0].order_id).toBe(replay.body.results[0].order_id);

        // M08 review M-4: a DIFFERENT row under the same batch+index identity
        // is a conflict, not a silent replay of the first order.
        const conflictKey = `batch-${uuidv4()}`;
        const firstWrite = await request(app)
            .post('/api/order/bulk')
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ batch_id: conflictKey, orders: [cleanRows[0]] });
        expect(firstWrite.body.summary.succeeded).toBe(1);
        const changedRow = { ...cleanRows[0], customer_phone: '01700000024' };
        const conflictReplay = await request(app)
            .post('/api/order/bulk')
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ batch_id: conflictKey, orders: [changedRow] });
        expect(conflictReplay.body.summary.succeeded).toBe(0);
        expect(conflictReplay.body.results[0].code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    // ── M08 review regression pins ──────────────────────────────────────────
    test('review M-8: initiateReturn refuses a cross-tenant customer_id', async () => {
        const product = await makeProduct({ price: 100, quantity: 3 });
        const created = await createOrder(orderPayload(product, 1));
        await Order.update({ order_status: 'delivered', delivered_at: new Date() }, { where: { id: created.body.data.id } });
        const res = await request(app)
            .post(`/api/order/${created.body.data.id}/return`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ reason: 'x', customerId: uuidv4() }); // random, not this shop's
        expect(res.status).toBe(400);
    });

    test('review M-1: a return can be initiated on a delivered-then-cancelled (partial RTO) order', async () => {
        const product = await makeProduct({ price: 100, quantity: 6 });
        const created = await createOrder(orderPayload(product, 2));
        const orderId = created.body.data.id;
        // The partial_returned webhook shape: cancelled + delivered_at + no restore.
        await Order.update(
            { order_status: 'cancelled', delivered_at: new Date(), delivery_status: 'partial_returned' },
            { where: { id: orderId } },
        );
        const initiated = await request(app)
            .post(`/api/order/${orderId}/return`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ reason: 'Partial return' });
        expect(initiated.status).toBe(201);
    });

    test('review M-10: amending a confirmed order reconciles its pending invoice amount', async () => {
        const product = await makeProduct({ price: 500, quantity: 10 });
        const created = await createOrder(orderPayload(product, 2)); // 1000
        const orderId = created.body.data.id;
        await Order.update({ order_status: 'pending' }, { where: { id: orderId } });
        const confirmed = await request(app)
            .post(`/api/order/${orderId}/confirm`)
            .set('Authorization', `Bearer ${ownerToken}`);
        expect(confirmed.status).toBe(200);
        const { Invoice } = require('../../entities');
        const before = (await Invoice.findAll({ where: { shop_id: shop.id } }))
            .find((inv) => (inv.metadata?.orderId || inv.metadata?.order_id) === orderId);
        expect(before).toBeDefined();
        expect(Number(before.amount)).toBe(1000);

        const amended = await request(app)
            .patch(`/api/order/${orderId}/amend`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ items: [{ product_id: product.id, quantity: 1 }] }); // 500
        expect(amended.status).toBe(200);

        const after = await Invoice.findByPk(before.id);
        expect(Number(after.amount)).toBe(500);
        await Invoice.destroy({ where: { shop_id: shop.id }, force: true });
    });
});
