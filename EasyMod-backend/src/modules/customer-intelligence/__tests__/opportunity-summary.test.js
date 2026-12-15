'use strict';

/**
 * M09: GET /opportunities/summary delivery-outcome extension.
 * The aggregate must agree with the SHARED classifier (order-outcome.js) —
 * Customer 360, Order Confidence and this summary can never disagree about
 * what an order state means (A4-G2-10/16 closure contract).
 */

process.env.NODE_ENV = 'test';

jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: { getDialect: jest.fn(() => 'postgres') },
}));
jest.mock('../../entities', () => ({}));

const entities = require('../../entities');
const { Op } = require('sequelize');
const opportunityService = require('../opportunity.service');
const { classifyOrderOutcome } = require('../order-outcome');

const opp = (over = {}) => ({
    status: 'CONVERTED',
    strength: 'HIGH',
    detected_at: new Date('2026-12-01T10:00:00Z'),
    actioned_at: new Date('2026-12-01T10:30:00Z'),
    resolved_at: new Date('2026-12-01T11:00:00Z'),
    converted_order_id: 'order-1',
    ...over,
});

const orderRow = (id, over = {}) => ({
    id,
    order_status: 'processing',
    delivery_status: null,
    delivered_at: null,
    delivery_consignment_id: null,
    delivery_tracking_code: null,
    delivery_dispatched_at: null,
    ...over,
});

function mockOpportunities(rows) {
    const findAll = jest.fn().mockResolvedValue(rows);
    Object.assign(entities, { CustomerOpportunity: { findAll } });
    return findAll;
}

function mockOrders(rows) {
    const findAll = jest.fn().mockResolvedValue(rows);
    Object.assign(entities, { Order: { findAll } });
    return findAll;
}

describe('opportunities summary — converted_outcomes', () => {
    beforeEach(() => jest.clearAllMocks());

    it('reports zeroed outcomes with complete:true for an empty shop (no order query)', async () => {
        mockOpportunities([]);
        const orderFindAll = mockOrders([]);

        const s = await opportunityService.summary('shop-1');
        expect(s.converted_outcomes).toEqual({
            delivered: 0, returned: 0, cancelled: 0, in_progress: 0, orders_scanned: 0, complete: true,
        });
        expect(s.truncated).toBe(false);
        expect(orderFindAll).not.toHaveBeenCalled();
    });

    it('marks the WHOLE scan truncated (deterministic newest-first order) at the cap, not just outcomes (M2)', async () => {
        const rows = Array.from({ length: 20000 }, (_, i) => opp({
            status: i % 2 ? 'CONVERTED' : 'OPEN',
            converted_order_id: null,
        }));
        const findAll = mockOpportunities(rows);
        mockOrders([]);

        const s = await opportunityService.summary('shop-1', { days: 90, now: new Date('2026-12-14T00:00:00Z') });

        expect(s.truncated).toBe(true);
        expect(s.converted_outcomes.complete).toBe(false);
        // Deterministic scan window: newest detections first.
        expect(findAll.mock.calls[0][0].order).toEqual([['detected_at', 'DESC'], ['id', 'ASC']]);
        // Injectable clock: window edge derives from the passed now, not Date.now().
        const since = findAll.mock.calls[0][0].where.detected_at[Op.gte];
        expect(since.getTime()).toBe(Date.parse('2026-12-14T00:00:00Z') - 90 * 86400000);
    });

    it('computes conversion_rate over resolved only and keeps the additive shape stable', async () => {
        mockOpportunities([
            opp({ converted_order_id: 'o-1' }),
            opp({ converted_order_id: 'o-2' }),
            opp({ status: 'DISMISSED', converted_order_id: null }),
            opp({ status: 'EXPIRED', converted_order_id: null }),
            opp({ status: 'OPEN', converted_order_id: null, resolved_at: null, actioned_at: null }),
        ]);
        mockOrders([
            orderRow('o-1', { delivery_status: 'delivered', order_status: 'delivered', delivered_at: new Date() }),
            orderRow('o-2', { order_status: 'processing' }),
        ]);

        const s = await opportunityService.summary('shop-1');
        // 2 converted / 4 resolved = 0.5; the OPEN row does not dilute it.
        expect(s.conversion_rate).toBe(0.5);
        expect(Object.keys(s).sort()).toEqual([
            'by_status', 'by_strength', 'converted_outcomes', 'conversion_rate', 'detected', 'truncated',
            'dismissed_by_reason', 'median_minutes_to_action', 'median_minutes_to_order', 'window_days',
        ].sort());
        expect(s.by_status).toEqual({ OPEN: 1, ACTIONED: 0, CONVERTED: 2, DISMISSED: 1, EXPIRED: 1 });
        expect(s.dismissed_by_reason).toEqual({ UNKNOWN: 1 });
    });

    it('groups DISMISSED rows by resolution_reason incl. system suppression reasons (CI-03/CI-08)', async () => {
        mockOpportunities([
            opp({ status: 'DISMISSED', converted_order_id: null, resolution_reason: 'NOT_INTERESTED' }),
            opp({ status: 'DISMISSED', converted_order_id: null, resolution_reason: 'OPTED_OUT' }),
            opp({ status: 'DISMISSED', converted_order_id: null, resolution_reason: 'CUSTOMER_DECLINED' }),
            opp({ status: 'OPEN', converted_order_id: null, resolved_at: null, actioned_at: null }),
        ]);
        mockOrders([]);

        const s = await opportunityService.summary('shop-1');
        expect(s.dismissed_by_reason).toEqual({
            NOT_INTERESTED: 1, OPTED_OUT: 1, CUSTOMER_DECLINED: 1,
        });
    });

    it('classifies outcomes exactly as the shared classifier would on the same rows', async () => {
        const rows = [
            orderRow('o-delivered', { order_status: 'delivered', delivery_status: 'delivered', delivered_at: new Date() }),
            orderRow('o-returned', { delivery_status: 'returned' }),
            orderRow('o-partial-return', { delivery_status: 'partial_returned' }),
            orderRow('o-cancelled', { order_status: 'cancelled' }),
            orderRow('o-live', { order_status: 'processing' }),
        ];
        mockOpportunities(rows.map((r) => opp({ converted_order_id: r.id })));
        mockOrders(rows);

        const s = await opportunityService.summary('shop-1');
        expect(s.converted_outcomes).toMatchObject({
            delivered: 1, returned: 2, cancelled: 1, in_progress: 1, orders_scanned: 5, complete: true,
        });
        for (const r of rows) {
            const viaShared = classifyOrderOutcome(r);
            const bucket = { DELIVERED: 'delivered', RETURNED: 'returned', CANCELLED: 'cancelled', IN_PROGRESS: 'in_progress' }[viaShared];
            expect(s.converted_outcomes[bucket]).toBeGreaterThan(0);
        }
    });

    it('counts a DISPATCHED cancellation as cancelled, not returned (A4-G2-10 pin)', async () => {
        const dispatchedCancel = orderRow('o-1', {
            order_status: 'cancelled',
            delivery_status: 'cancelled',
            delivery_consignment_id: 'CI-999',
            delivery_dispatched_at: new Date('2026-12-01T09:00:00Z'),
        });
        mockOpportunities([opp({ converted_order_id: 'o-1' })]);
        mockOrders([dispatchedCancel]);

        const s = await opportunityService.summary('shop-1');
        expect(s.converted_outcomes).toMatchObject({ cancelled: 1, returned: 0, complete: true });
        expect(classifyOrderOutcome(dispatchedCancel)).toBe('CANCELLED');
    });

    it('keeps a partial delivery in_progress with no delivered_at (A4-G2-16 pin)', async () => {
        const partial = orderRow('o-1', {
            order_status: 'processing',
            delivery_status: 'partial_delivered',
            fulfillment_status: 'partially_fulfilled',
            delivered_at: null,
        });
        mockOpportunities([opp({ converted_order_id: 'o-1' })]);
        mockOrders([partial]);

        const s = await opportunityService.summary('shop-1');
        expect(s.converted_outcomes).toMatchObject({ delivered: 0, in_progress: 1, complete: true });
    });

    it('is honest at the scan cap: complete:false when 20000 rows are returned', async () => {
        const rows = Array.from({ length: 20000 }, () => opp({ status: 'OPEN', converted_order_id: null, resolved_at: null, actioned_at: null }));
        mockOpportunities(rows);
        mockOrders([]);

        const s = await opportunityService.summary('shop-1');
        expect(s.detected).toBe(20000);
        expect(s.converted_outcomes.complete).toBe(false);
        expect(s.conversion_rate).toBeNull();
    });

    it('reports complete:false for a CONVERTED row without an order reference', async () => {
        mockOpportunities([opp({ converted_order_id: null })]);
        mockOrders([]);

        const s = await opportunityService.summary('shop-1');
        expect(s.converted_outcomes).toMatchObject({ orders_scanned: 0, complete: false });
    });

    it('reports complete:false when a referenced order no longer exists, and queries shop-scoped', async () => {
        mockOpportunities([opp({ converted_order_id: 'o-1' }), opp({ converted_order_id: 'o-gone' })]);
        const findAll = mockOrders([orderRow('o-1', { delivery_status: 'delivered', order_status: 'delivered' })]);

        const s = await opportunityService.summary('shop-1');
        expect(s.converted_outcomes).toMatchObject({ delivered: 1, orders_scanned: 1, complete: false });
        const arg = findAll.mock.calls[0][0];
        expect(arg.where.shop_id).toBe('shop-1');
        expect(arg.attributes).toEqual(expect.arrayContaining(['order_status', 'delivery_status', 'delivered_at']));
    });

    it('deduplicates the same order referenced by two opportunities (one read, one count)', async () => {
        mockOpportunities([opp({ converted_order_id: 'o-1' }), opp({ converted_order_id: 'o-1' })]);
        const findAll = mockOrders([orderRow('o-1', { delivery_status: 'delivered', order_status: 'delivered' })]);

        const s = await opportunityService.summary('shop-1');
        expect(findAll).toHaveBeenCalledTimes(1);
        const ids = findAll.mock.calls[0][0].where.id[Op.in];
        expect(ids).toEqual(['o-1']);
        expect(s.converted_outcomes).toMatchObject({ delivered: 1, orders_scanned: 1, complete: true });
    });
});
