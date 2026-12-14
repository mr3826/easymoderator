'use strict';

/**
 * CI-13 (M09 continuation): product-demand read model — three separate
 * denominators, caps with honest coverage, variant splits only from recorded
 * ids, deleted products keep their recorded name, top-50 determinism.
 */

process.env.NODE_ENV = 'test';

jest.mock('../../entities', () => ({}));

const entities = require('../../entities');
const { Op } = require('sequelize');
const {
    getProductDemand, OPPORTUNITY_SCAN_CAP, FUNNEL_SCAN_CAP, ORDER_SCAN_CAP, TOP_LIMIT,
} = require('../product-demand.service');

const NOW = new Date('2026-12-13T00:00:00Z');
const DAY = 86400000;

const rows = (items) => items.map((i) => ({ toJSON: () => i, get: () => i, ...i }));

beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(entities, {
        CustomerOpportunity: { findAll: jest.fn().mockResolvedValue([]) },
        AuditLog: { findAll: jest.fn().mockResolvedValue([]) },
        Order: { findAll: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
        OrderItem: { findAll: jest.fn().mockResolvedValue([]) },
        Product: { findAll: jest.fn().mockResolvedValue([]) },
    });
});

const line = (out, id) => out.top.find((t) => t.product_id === id);

test('counts inquiries, funnel events and order units on SEPARATE lines', async () => {
    entities.CustomerOpportunity.findAll.mockResolvedValue(rows([
        { id: 'opp-1', reasons: ['PURCHASE_INTENT', 'ASKED_VARIANT'], product_refs: [{ product_id: 'p-1', quantity: 2 }, { product_id: 'p-2', quantity: 1 }] },
        { id: 'opp-2', reasons: ['ASKED_VARIANT'], product_refs: [{ product_id: 'p-1', quantity: 3 }] },
    ]));
    entities.AuditLog.findAll.mockResolvedValue(rows([
        { action: 'funnel:storefront_product_view', metadata: { product_id: 'p-1' } },
        { action: 'funnel:storefront_product_view', metadata: { product_id: 'p-1' } },
        { action: 'funnel:storefront_add_to_cart', metadata: { product_id: 'p-1', variant_id: 'v-1' } },
        { action: 'funnel:storefront_add_to_cart', metadata: { product_id: 'p-1' } }, // no recorded variant
    ]));
    entities.Order.findAll.mockResolvedValue(rows([
        { id: 'o-1', order_status: 'delivered', delivery_status: 'delivered', delivered_at: '2026-12-10T00:00:00Z' },
        { id: 'o-2', order_status: 'processing', delivery_status: null, delivered_at: null },
    ]));
    entities.Order.count.mockResolvedValue(2);
    entities.OrderItem.findAll.mockResolvedValue([
        { order_id: 'o-1', product_id: 'p-1', variant_id: 'v-1', quantity: 4 },
        { order_id: 'o-1', product_id: 'p-2', variant_id: null, quantity: 1 },
        { order_id: 'o-2', product_id: 'p-1', variant_id: null, quantity: 2 },
    ]);
    entities.Product.findAll.mockResolvedValue([
        { id: 'p-1', name: 'Panjabi', deletedAt: null },
        { id: 'p-2', name: 'Sari', deletedAt: null },
    ]);

    const out = await getProductDemand('shop-1', { days: 30 }, NOW);

    const p1 = line(out, 'p-1');
    expect(p1).toMatchObject({
        product_name: 'Panjabi', product_missing: false,
        inquiry_opportunities: 2, inquiry_units: 5,
        view_events: 2, cart_events: 2,
        ordered_units: 6, delivered_units: 4,
    });
    expect(p1.variants).toContainEqual({ variant_id: 'v-1', cart_events: 1, ordered_units: 4, delivered_units: 4 });
    // Unrecorded variant rows stay on the product line only.
    expect(p1.variants).toHaveLength(1);
    expect(line(out, 'p-2').inquiry_opportunities).toBe(1);

    // Shop-level variant questions, explicitly unlinked to products.
    expect(out.variant_questions).toEqual({ opportunities: 2, linked_to_products: false });

    expect(out.coverage.complete).toBe(true);
    expect(out.coverage.orders).toMatchObject({ scanned: 2, total: 2, complete: true });
    expect(out.coverage.order_items_scanned).toBe(3);
    expect(out.basis_version).toBe('product-demand/1.0.0');

    // Every scan is tenant scoped.
    expect(entities.CustomerOpportunity.findAll.mock.calls[0][0].where.shop_id).toBe('shop-1');
    expect(entities.AuditLog.findAll.mock.calls[0][0].where.shop_id).toBe('shop-1');
    expect(entities.Order.findAll.mock.calls[0][0].where.shop_id).toBe('shop-1');
});

test('delivered_units follows the shared classifier (dispatched-cancel is not delivered)', async () => {
    entities.Order.findAll.mockResolvedValue(rows([
        { id: 'o-x', order_status: 'cancelled', delivery_status: 'cancelled', delivered_at: null, delivery_consignment_id: 'C-1' },
        { id: 'o-p', order_status: 'processing', delivery_status: 'partial_delivered', delivered_at: null },
    ]));
    entities.Order.count.mockResolvedValue(2);
    entities.OrderItem.findAll.mockResolvedValue([
        { order_id: 'o-x', product_id: 'p-9', variant_id: null, quantity: 1 },
        { order_id: 'o-p', product_id: 'p-9', variant_id: null, quantity: 2 },
    ]);

    const out = await getProductDemand('shop-1', { days: 30 }, NOW);
    expect(line(out, 'p-9')).toMatchObject({ ordered_units: 3, delivered_units: 0 });
});

test('deleted products keep their recorded name and flag; unknown ids report missing', async () => {
    entities.Order.findAll.mockResolvedValue(rows([{ id: 'o-1', order_status: 'delivered', delivery_status: 'delivered', delivered_at: '2026-12-10T00:00:00Z' }]));
    entities.Order.count.mockResolvedValue(1);
    entities.OrderItem.findAll.mockResolvedValue([
        { order_id: 'o-1', product_id: 'p-gone', variant_id: null, quantity: 1 },
        { order_id: 'o-1', product_id: 'p-deleted', variant_id: null, quantity: 1 },
    ]);
    entities.Product.findAll.mockResolvedValue([{ id: 'p-deleted', name: 'Old Cap', deletedAt: '2026-11-01T00:00:00Z' }]);

    const out = await getProductDemand('shop-1', { days: 30 }, NOW);
    expect(line(out, 'p-deleted')).toMatchObject({ product_name: 'Old Cap', product_missing: true });
    expect(line(out, 'p-gone')).toMatchObject({ product_name: null, product_missing: true });
});

test('capped scans report complete:false and keep figures as lower bounds', async () => {
    const mk = (n, model) => rows(Array.from({ length: n }, (_, i) => (
        model === 'opp' ? { id: `o${i}`, reasons: [], product_refs: [] }
            : model === 'funnel' ? { action: 'funnel:storefront_product_view', metadata: { product_id: 'p-1' } }
                : { id: `ord${i}`, order_status: 'processing', delivery_status: null, delivered_at: null }
    )));
    entities.CustomerOpportunity.findAll.mockResolvedValue(mk(OPPORTUNITY_SCAN_CAP, 'opp'));
    entities.AuditLog.findAll.mockResolvedValue(mk(FUNNEL_SCAN_CAP, 'funnel'));
    entities.Order.findAll.mockResolvedValue(mk(ORDER_SCAN_CAP, 'order'));
    entities.Order.count.mockResolvedValue(ORDER_SCAN_CAP + 40);

    const out = await getProductDemand('shop-1', { days: 90 }, NOW);
    expect(out.coverage.opportunities.complete).toBe(false);
    expect(out.coverage.funnel_events.complete).toBe(false);
    expect(out.coverage.orders).toMatchObject({ scanned: ORDER_SCAN_CAP, total: ORDER_SCAN_CAP + 40, complete: false });
    expect(out.coverage.complete).toBe(false);
});

test('ranking is deterministic and cuts at TOP_LIMIT', async () => {
    const many = Array.from({ length: TOP_LIMIT + 10 }, (_, i) => `p-${String(i).padStart(3, '0')}`);
    entities.Order.findAll.mockResolvedValue(rows([{ id: 'o-1', order_status: 'delivered', delivery_status: 'delivered', delivered_at: '2026-12-10T00:00:00Z' }]));
    entities.Order.count.mockResolvedValue(1);
    entities.OrderItem.findAll.mockResolvedValue(many.map((p, i) => ({ order_id: 'o-1', product_id: p, variant_id: null, quantity: i + 1 })));

    const out = await getProductDemand('shop-1', { days: 30 }, NOW);
    expect(out.top).toHaveLength(TOP_LIMIT);
    expect(out.top[0].product_id).toBe(many[many.length - 1]); // highest ordered_units first
    for (let i = 1; i < out.top.length; i += 1) {
        expect(out.top[i - 1].ordered_units).toBeGreaterThanOrEqual(out.top[i].ordered_units);
    }
});

test('empty shop returns empty top with complete coverage', async () => {
    const out = await getProductDemand('shop-1', { days: 30 }, NOW);
    expect(out.top).toEqual([]);
    expect(out.coverage.complete).toBe(true);
    expect(entities.OrderItem.findAll).not.toHaveBeenCalled();
    expect(entities.Product.findAll).not.toHaveBeenCalled();
});

test('days parameter clamps to the 1-180 contract window', async () => {
    await getProductDemand('shop-1', { days: 999 }, NOW);
    const where = entities.CustomerOpportunity.findAll.mock.calls[0][0].where;
    const since = where.detected_at[Op.gte];
    expect(since.getTime()).toBeGreaterThanOrEqual(NOW.getTime() - 181 * DAY);
});
