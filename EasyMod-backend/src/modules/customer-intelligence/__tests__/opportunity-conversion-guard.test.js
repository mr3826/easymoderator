'use strict';

/**
 * CI-01 + CI-03 (M09 continuation): conversion-ambiguity guards and mid-flight
 * opt-out suppression. The unit layer pins the DECISIONS; real-PG pins in
 * customer-intelligence.integration.test.js prove them end to end.
 */

process.env.NODE_ENV = 'test';

jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: {
        getDialect: jest.fn(() => 'postgres'),
        transaction: jest.fn((opts, fn) => (typeof opts === 'function' ? opts(opts) : fn(opts))),
        query: jest.fn(async () => [[{ locked: true }]]),
    },
}));
jest.mock('../../pilot-features/pilot-features.service', () => ({
    isCustomerIntelligenceEnabled: jest.fn(async () => true),
}));
jest.mock('../opportunity-signals', () => ({
    DETECTOR_VERSION: 'opportunity-detector/test',
    collectSignals: jest.fn(() => ({ signals: [], declined: false })),
    mergeSignals: jest.fn((a, b) => [...a, ...b]),
    assess: jest.fn(() => ({ qualifies: false, strength: null, reasons: [] })),
    productRefsFrom: jest.fn(() => []),
}));
jest.mock('../../entities', () => ({}));

const entities = require('../../entities');
const metrics = require('../../pilot-features/pilot-metrics');
const { Op } = require('sequelize');
const opportunityService = require('../opportunity.service');
const signalsLib = require('../opportunity-signals');

const whereIn = (where, key) => where[key]?.[Op.in];

describe('CI-01 hook guard — convertForOrder', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        Object.assign(entities, { Customer: { findAll: jest.fn() }, CustomerOpportunity: { findAll: jest.fn(), update: jest.fn() } });
    });

    test('refuses to convert when one phone matches several customers', async () => {
        entities.Customer.findAll.mockResolvedValue([{ id: 'c-1', phone: '01711111111' }, { id: 'c-2', phone: '+8801711111111' }]);
        const increment = jest.spyOn(metrics, 'increment').mockImplementation(() => {});

        const converted = await opportunityService.convertForOrder({
            id: 'order-1', shop_id: 'shop-1', customer_id: null, customer_phone: '01711111111',
        });

        expect(converted).toBe(0);
        expect(entities.CustomerOpportunity.findAll).not.toHaveBeenCalled();
        expect(increment).toHaveBeenCalledWith('opportunity.conversion_ambiguous');
    });

    test('a single phone match converts exactly as before', async () => {
        entities.Customer.findAll.mockResolvedValue([{ id: 'c-1', phone: '01711111111' }]);
        entities.CustomerOpportunity.findAll.mockResolvedValue([{ id: 'opp-1' }]);
        entities.CustomerOpportunity.update.mockResolvedValue([1]);

        const converted = await opportunityService.convertForOrder({
            id: 'order-1', shop_id: 'shop-1', customer_id: null, customer_phone: '01711111111',
        });

        expect(converted).toBe(1);
        expect(whereIn(entities.CustomerOpportunity.findAll.mock.calls[0][0].where, 'customer_id')).toEqual(['c-1']);
    });

    test('linked orders never touch the phone lookup', async () => {
        entities.CustomerOpportunity.findAll.mockResolvedValue([]);
        const converted = await opportunityService.convertForOrder({
            id: 'order-1', shop_id: 'shop-1', customer_id: 'c-9', customer_phone: '01711111111',
        });
        expect(converted).toBe(0);
        expect(entities.Customer.findAll).not.toHaveBeenCalled();
    });
});

describe('CI-01 sweep guard — convertLiveOpportunities', () => {
    const liveOpp = (id, customerId, firstSignalAt) => ({
        id, customer_id: customerId, first_signal_at: new Date(firstSignalAt),
    });

    beforeEach(() => {
        jest.clearAllMocks();
        Object.assign(entities, {
            CustomerOpportunity: { findAll: jest.fn(), update: jest.fn() },
            Customer: { findAll: jest.fn() },
            Order: { findAll: jest.fn() },
        });
        jest.spyOn(metrics, 'increment').mockImplementation(() => {});
    });

    function phoneSharedByTwoOwners() {
        // Customer.findAll: first call = candidates by id (two spellings of one
        // number), second call = shop-wide owner count over the variant union.
        entities.Customer.findAll
            .mockResolvedValueOnce([
                { id: 'c-1', phone: '01711111111' },
                { id: 'c-2', phone: '8801711111111' },
            ])
            .mockResolvedValueOnce([
                { id: 'c-1', phone: '01711111111' },
                { id: 'c-2', phone: '8801711111111' },
            ]);
        entities.Order.findAll.mockResolvedValue([{
            id: 'order-1', customer_id: null, customer_phone: '01711111111',
            created_at: new Date('2026-12-01T10:00:00Z'), total: 500,
        }]);
    }

    test('neither opportunity converts when the unlinked order maps to two customers', async () => {
        entities.CustomerOpportunity.findAll.mockResolvedValue([
            liveOpp('opp-1', 'c-1', '2026-11-30T10:00:00Z'),
            liveOpp('opp-2', 'c-2', '2026-11-30T10:00:00Z'),
        ]);
        phoneSharedByTwoOwners();

        const result = await opportunityService.convertLiveOpportunities('shop-1');

        expect(result).toEqual({ converted: 0, ambiguousSkipped: 2, scanTruncated: false });
        expect(entities.CustomerOpportunity.update).not.toHaveBeenCalled();
        expect(metrics.increment).toHaveBeenCalledWith('opportunity.conversion_ambiguous');
    });

    test('a single-owner phone still converts (unchanged behavior)', async () => {
        entities.CustomerOpportunity.findAll.mockResolvedValue([liveOpp('opp-1', 'c-1', '2026-11-30T10:00:00Z')]);
        entities.Customer.findAll
            .mockResolvedValueOnce([{ id: 'c-1', phone: '01711111111' }])
            .mockResolvedValueOnce([{ id: 'c-1', phone: '01711111111' }]);
        entities.Order.findAll.mockResolvedValue([{
            id: 'order-1', customer_id: null, customer_phone: '01711111111',
            created_at: new Date('2026-12-01T10:00:00Z'), total: 500,
        }]);
        entities.CustomerOpportunity.update.mockResolvedValue([1]);

        const result = await opportunityService.convertLiveOpportunities('shop-1');

        expect(result).toEqual({ converted: 1, ambiguousSkipped: 0, scanTruncated: false });
    });

    test('ambiguous PHONE_MATCH candidate is skipped in favor of a linked candidate', async () => {
        entities.CustomerOpportunity.findAll.mockResolvedValue([liveOpp('opp-1', 'c-1', '2026-11-30T10:00:00Z')]);
        entities.Customer.findAll
            .mockResolvedValueOnce([
                { id: 'c-1', phone: '01711111111' },
                { id: 'c-2', phone: '8801711111111' },
            ])
            .mockResolvedValueOnce([
                { id: 'c-1', phone: '01711111111' },
                { id: 'c-2', phone: '8801711111111' },
            ]);
        entities.Order.findAll.mockResolvedValue([
            { id: 'order-amb', customer_id: null, customer_phone: '01711111111', created_at: new Date('2026-12-01T09:00:00Z') },
            { id: 'order-linked', customer_id: 'c-1', customer_phone: '01711111111', created_at: new Date('2026-12-01T10:00:00Z') },
        ]);
        entities.CustomerOpportunity.update.mockResolvedValue([1]);

        const result = await opportunityService.convertLiveOpportunities('shop-1');

        expect(result.converted).toBe(1);
        expect(result.ambiguousSkipped).toBe(0);
        // markConverted writes the linked order id:
        const updateArg = entities.CustomerOpportunity.update.mock.calls[0][0];
        expect(updateArg.converted_order_id).toBe('order-linked');
    });
});

describe('CI-03 suppression — system CAS dismissals', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        Object.assign(entities, {
            CustomerOpportunity: { update: jest.fn(), findAll: jest.fn(), count: jest.fn().mockResolvedValue(0) },
            Customer: { findAll: jest.fn() },
        });
        jest.spyOn(metrics, 'increment').mockImplementation(() => {});
    });

    test('suppressLiveRow CASes from live statuses with resolved_by null', async () => {
        entities.CustomerOpportunity.update.mockResolvedValue([1]);
        const done = await opportunityService.suppressLiveRow(
            'shop-1', { id: 'opp-1' }, 'OPTED_OUT', 'opportunity.suppressed_opt_out', new Date('2026-12-13T00:00:00Z'),
        );
        expect(done).toBe(true);
        const [values, options] = entities.CustomerOpportunity.update.mock.calls[0];
        expect(values).toMatchObject({
            status: 'DISMISSED', resolved_by: null, resolution_reason: 'OPTED_OUT',
        });
        expect(whereIn(options.where, 'status')).toEqual(['OPEN', 'ACTIONED']);
    });

    test('evaluateCustomer suppresses a live row for an opted-out customer', async () => {
        entities.CustomerOpportunity.update.mockResolvedValue([1]);
        entities.CustomerOpportunity.count.mockResolvedValue(0);
        const stats = { suppressed: 0 };
        const optedOut = {
            id: 'c-1', phone: '01711111111', channel_type: 'messenger',
            messaging_consent: { facebook: { opted_out_at: '2026-12-01T00:00:00Z' } },
        };
        const outcome = await opportunityService.evaluateCustomer({
            shopId: 'shop-1',
            customer: optedOut,
            now: new Date('2026-12-13T00:00:00Z'),
            runStartedAt: new Date('2026-12-12T23:00:00Z'),
            transaction: {},
            messages: [], sessions: [], orders: [],
            live: { id: 'opp-1', status: 'OPEN', last_signal_at: '2026-12-10T00:00:00Z' },
            lastSignalAt: null,
            latestConversationId: null,
            lookbackStart: new Date('2026-12-10T00:00:00Z'),
            stats,
        });
        expect(outcome).toBe('skipped');
        expect(stats.suppressed).toBe(1);
        expect(entities.CustomerOpportunity.update.mock.calls[0][0].resolution_reason).toBe('OPTED_OUT');
    });

    test('a declined signal suppresses the live row as CUSTOMER_DECLINED', async () => {
        signalsLib.collectSignals.mockReturnValueOnce({ signals: [], declined: true });
        entities.CustomerOpportunity.update.mockResolvedValue([1]);
        const stats = { suppressed: 0 };
        const outcome = await opportunityService.evaluateCustomer({
            shopId: 'shop-1',
            customer: { id: 'c-1', channel_type: 'messenger', messaging_consent: {} },
            now: new Date('2026-12-13T00:00:00Z'),
            runStartedAt: new Date('2026-12-12T23:00:00Z'),
            transaction: {},
            messages: [{ created_at: '2026-12-12T00:00:00Z', content: 'no more messages please' }],
            sessions: [], orders: [],
            live: { id: 'opp-1', status: 'OPEN', last_signal_at: '2026-12-12T00:00:00Z' },
            lastSignalAt: null,
            latestConversationId: null,
            lookbackStart: new Date('2026-12-10T00:00:00Z'),
            stats,
        });
        expect(outcome).toBe('skipped');
        expect(stats.suppressed).toBe(1);
        expect(entities.CustomerOpportunity.update.mock.calls[0][0].resolution_reason).toBe('CUSTOMER_DECLINED');
    });

    test('suppressOptedOutLive sweeps live rows outside the conversation window', async () => {
        entities.CustomerOpportunity.findAll.mockResolvedValue([
            { id: 'opp-1', customer_id: 'c-1', customer: { id: 'c-1', channel_type: 'messenger', messaging_consent: { facebook: { opted_out_at: '2026-12-01T00:00:00Z' } } } },
            { id: 'opp-2', customer_id: 'c-2', customer: { id: 'c-2', channel_type: 'messenger', messaging_consent: { facebook: { last_inbound_at: '2026-12-12T23:00:00Z' } } } },
            { id: 'opp-3', customer_id: 'c-3', customer: { id: 'c-3', channel_type: 'messenger', messaging_consent: { facebook: { opted_out_at: '2026-12-01T00:00:00Z' } } } },
        ]);
        entities.CustomerOpportunity.update.mockResolvedValue([1]);

        const suppressed = await opportunityService.suppressOptedOutLive(
            'shop-1', { now: new Date('2026-12-13T00:00:00Z'), excludeCustomerIds: ['c-3'] },
        );

        expect(suppressed).toBe(1); // c-1 suppressed; c-2 fine; c-3 excluded (already handled in-window)
        expect(entities.CustomerOpportunity.update.mock.calls[0][1].where.id).toBe('opp-1');
    });
});
