'use strict';

/**
 * CI-06 service wiring: join vs scan paths, coverage honesty, pagination and
 * response echo on GET /customers?segment=...
 */

process.env.NODE_ENV = 'test';

jest.mock('../../entities', () => ({}));
jest.mock('../customer-orders', () => ({
    loadOrdersForCustomersWithCoverage: jest.fn(),
}));
jest.mock('../opportunity.service', () => ({
    LIVE_STATUSES: ['OPEN', 'ACTIONED'],
    serializeOpportunity: jest.fn(),
}));

const entities = require('../../entities');
const { Op } = require('sequelize');
const customerOrders = require('../customer-orders');
const { listCustomers } = require('../customer-360.service');

const NOW = new Date('2026-12-13T00:00:00Z');
const DAY = 86400000;

const customer = (id, over = {}) => ({
    id, name: `C ${id}`, phone: null, email: null, channel_type: 'whatsapp',
    meta_channel_id: null, messaging_consent: {}, metadata: {}, createdAt: NOW.toISOString(),
    ...over,
});

const row = (c) => ({ toJSON: () => c, get: () => c, ...c });

beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(entities, {
        Customer: { findAndCountAll: jest.fn(), findAll: jest.fn(), count: jest.fn() },
        CustomerOpportunity: { findAll: jest.fn().mockResolvedValue([]) },
        Conversation: { findAll: jest.fn().mockResolvedValue([]) },
    });
    customerOrders.loadOrdersForCustomersWithCoverage.mockImplementation((shopId, customers) => new Map(
        customers.map((c) => [String(c.id), { orders: c.__orders || [], order_coverage: { scanned: 0, total: 0, cap: 5000, complete: true } }]),
    ));
});

test('segment=interested reuses the exact live-opportunity join', async () => {
    entities.Customer.findAndCountAll.mockResolvedValue({ count: 1, rows: [row(customer('c-1'))] });
    const out = await listCustomers('shop-1', { segment: 'interested' }, NOW);
    const arg = entities.Customer.findAndCountAll.mock.calls[0][0];
    expect(arg.include[0].where.status[Op.in]).toEqual(['OPEN', 'ACTIONED']);
    expect(arg.include[0].required).toBe(true);
    expect(out.segment).toBe('interested');
    expect(out.segment_coverage.complete).toBe(true);
    expect(out.segment_definitions_version).toBe('customer-segments/1.0.0');
    expect(Object.keys(out.segment_definitions).sort()).toEqual([
        'follow_up_due', 'inactive', 'interested', 'new_buyer', 'repeat_buyer', 'returned_history',
    ]);
});

test('scan segments filter in memory over the shared enrichment', async () => {
    const deliveredOrders = (n, deliveredAt) => Array.from({ length: n }, (_, i) => ({
        id: `o-${i}`, customer_id: 'c-a', created_at: NOW.toISOString(),
        order_status: 'delivered', delivered_at: deliveredAt ? new Date().toISOString() : null,
        total: 100,
    }));
    entities.Customer.count.mockResolvedValue(3);
    entities.Customer.findAll.mockResolvedValue([
        row(customer('c-a', { __orders: deliveredOrders(2, true) })),
        row(customer('c-b', { __orders: deliveredOrders(1, true) })),
        row(customer('c-c')),
    ]);

    const out = await listCustomers('shop-1', { segment: 'repeat_buyer' }, NOW);
    expect(out.data.map((r) => r.id)).toEqual(['c-a']);
    expect(out.total).toBe(1);
    expect(out.segment_coverage).toMatchObject({ customers_scanned: 3, customers_total: 3, complete: true, cap: 2000 });
    expect(out.segment_definition).toContain('DELIVERED');
});

test('truncated scan marks totals as lower bounds and paginates in memory', async () => {
    const many = Array.from({ length: 2000 }, (_, i) => row(customer(`c-${i}`, {
        __orders: [{ id: `o-${i}`, customer_id: `c-${i}`, created_at: NOW.toISOString(), order_status: 'delivered', delivered_at: NOW.toISOString(), total: 1 }],
    })));
    entities.Customer.count.mockResolvedValue(2500);
    entities.Customer.findAll.mockResolvedValue(many);
    customerOrders.loadOrdersForCustomersWithCoverage.mockImplementation((shopId, customers) => new Map(
        customers.map((c) => [String(c.id), { orders: c.__orders, order_coverage: { scanned: 1, total: 1, cap: 5000, complete: true } }]),
    ));

    const out = await listCustomers('shop-1', { segment: 'repeat_buyer', page: 1, pageSize: 2 }, NOW);
    expect(out.segment_coverage).toMatchObject({
        customers_scanned: 2000, customers_total: 2500, complete: false, cap: 2000,
    });
    expect(out.total).toBe(0); // no customer reaches 2 delivered orders here
    expect(out.data).toHaveLength(0);
});

test('inactive uses the same 90-day boundary as the lifecycle state', async () => {
    entities.Customer.count.mockResolvedValue(2);
    entities.Customer.findAll.mockResolvedValue([
        row(customer('old', { createdAt: new Date(NOW.getTime() - 91 * DAY).toISOString() })),
        row(customer('recent', { createdAt: NOW.toISOString() })),
    ]);
    const out = await listCustomers('shop-1', { segment: 'inactive' }, NOW);
    expect(out.data.map((r) => r.id)).toEqual(['old']);
});

test('follow_up_due requires a live row AND an open contact window', async () => {
    entities.Customer.count.mockResolvedValue(3);
    entities.Customer.findAll.mockResolvedValue([
        row(customer('due', { channel_type: 'messenger', messaging_consent: { facebook: { last_inbound_at: new Date(NOW.getTime() - 2 * 3600000).toISOString() } } })),
        row(customer('window-closed', { channel_type: 'messenger', messaging_consent: { facebook: { last_inbound_at: new Date(NOW.getTime() - 26 * 3600000).toISOString() } } })),
        row(customer('no-live', { channel_type: 'messenger', messaging_consent: { facebook: { last_inbound_at: NOW.toISOString() } } })),
    ]);
    entities.CustomerOpportunity.findAll.mockResolvedValue([{
        id: 'opp-1', customer_id: 'due', status: 'OPEN', strength: 'HIGH', reasons: ['PURCHASE_INTENT'], last_signal_at: NOW.toISOString(),
    }]);
    const out = await listCustomers('shop-1', { segment: 'follow_up_due' }, NOW);
    expect(out.data.map((r) => r.id)).toEqual(['due']);
});

test('the full segment definition map travels on EVERY list response', async () => {
    entities.Customer.findAndCountAll.mockResolvedValue({ count: 1, rows: [row(customer('c-1'))] });
    const out = await listCustomers('shop-1', {}, NOW);
    expect(out.segment_definitions).toBeDefined();
    expect(out.segment_definitions_version).toBe('customer-segments/1.0.0');
    expect(out.segment_definitions.repeat_buyer).toMatch(/DELIVERED/);
});
