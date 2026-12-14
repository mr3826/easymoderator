'use strict';

/**
 * CI-08 (M09 continuation): additive opportunity contract — derived expires_at,
 * strength/sort/RESOLVED filters and the sort transparency echo.
 */

process.env.NODE_ENV = 'test';

jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: { getDialect: jest.fn(() => 'postgres') },
}));
jest.mock('../../entities', () => ({}));

const entities = require('../../entities');
const { Op } = require('sequelize');
const { expiresAtFor, serializeOpportunity, listOpportunities, SORT_DEFINITIONS } = require('../opportunity.service');

const iso = (ms) => new Date(ms).toISOString();
const DAY = 86400000;

describe('expiresAtFor (CI-08, derived from expiry constants)', () => {
    test('OPEN expires OPEN_EXPIRY_MS after last_signal_at', () => {
        const last = Date.parse('2026-12-01T00:00:00Z');
        const at = expiresAtFor({ status: 'OPEN', last_signal_at: iso(last), actioned_at: null });
        expect(Date.parse(at)).toBe(last + 7 * DAY);
    });

    test('ACTIONED expires ACTIONED_EXPIRY_MS after actioned_at', () => {
        const actioned = Date.parse('2026-12-02T00:00:00Z');
        const at = expiresAtFor({ status: 'ACTIONED', last_signal_at: iso(actioned - DAY), actioned_at: iso(actioned) });
        expect(Date.parse(at)).toBe(actioned + 14 * DAY);
    });

    test('ACTIONED without an actioned stamp has no fake deadline', () => {
        expect(expiresAtFor({ status: 'ACTIONED', last_signal_at: iso(Date.parse('2026-12-01T00:00:00Z')), actioned_at: null })).toBeNull();
    });

    test('terminal statuses never carry a deadline', () => {
        for (const status of ['CONVERTED', 'DISMISSED', 'EXPIRED']) {
            expect(expiresAtFor({ status, last_signal_at: iso(1), actioned_at: iso(1) })).toBeNull();
        }
    });
});

describe('serializeOpportunity additive fields', () => {
    test('exposes expires_at, contactability and actor ids without names', () => {
        const row = {
            id: 'o-1', status: 'OPEN', strength: 'HIGH', reasons: ['PURCHASE_INTENT'], signals: [],
            product_refs: [], customer_id: 'c-1', conversation_id: null,
            first_signal_at: iso(1), last_signal_at: iso(Date.parse('2026-12-10T00:00:00Z')),
            detected_at: iso(1), actioned_at: null, actioned_by: null,
            converted_order_id: null, resolved_at: null, resolved_by: null, resolution_reason: null,
            detector_version: 'v', recommended_action: null,
            customer: {
                id: 'c-1', name: 'Karim', channel_type: 'messenger',
                messaging_consent: { facebook: { last_inbound_at: iso(Date.parse('2026-12-12T20:00:00Z')) } },
            },
        };
        const out = serializeOpportunity(row, new Date('2026-12-12T21:00:00Z'));
        expect(out.expires_at).toBe(iso(Date.parse('2026-12-17T00:00:00Z')));
        expect(out.contactability).toMatchObject({ platform: 'facebook', window_open: true });
        expect(out.actioned_by).toBeNull();
        expect(out.resolved_by).toBeNull();
        expect(out.customer).not.toHaveProperty('phone'); // identity stays minimal
    });

    test('contactability is null when no customer row is attached (e.g. POST responses)', () => {
        const row = {
            id: 'o-1', status: 'ACTIONED', strength: 'HIGH', signals: [], reasons: [], product_refs: [],
            last_signal_at: iso(1), actioned_at: iso(1),
        };
        const out = serializeOpportunity(row);
        expect(out.contactability).toBeNull();
        expect(out.recommended_action).toEqual({ code: 'CONTACT_BY_PHONE' });
    });
});

describe('listOpportunities filters + sort echo', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        Object.assign(entities, {
            CustomerOpportunity: { findAndCountAll: jest.fn() },
            Customer: require('sequelize').DataTypes ? {} : {},
        });
    });

    const capture = () => { const calls = entities.CustomerOpportunity.findAndCountAll.mock.calls; return calls[calls.length - 1][0]; };

    test('RESOLVED aliases the terminal statuses', async () => {
        entities.CustomerOpportunity.findAndCountAll.mockResolvedValue({ count: 0, rows: [] });
        await listOpportunities('shop-1', { status: 'RESOLVED' });
        const statuses = capture().where.status[Op.in];
        expect([...statuses].sort()).toEqual(['CONVERTED', 'DISMISSED', 'EXPIRED'].sort());
    });

    test('strength narrows the query; empty strength does not filter', async () => {
        entities.CustomerOpportunity.findAndCountAll.mockResolvedValue({ count: 0, rows: [] });
        await listOpportunities('shop-1', { strength: 'HIGH' });
        expect(capture().where.strength).toBe('HIGH');
        await listOpportunities('shop-1', {});
        expect(capture().where.strength).toBeUndefined();
    });

    test('default sort is the historical priority order; recent reorders and both echo definitions', async () => {
        entities.CustomerOpportunity.findAndCountAll.mockResolvedValue({ count: 0, rows: [] });
        const def = await listOpportunities('shop-1', {});
        expect(capture().order).toEqual([['strength', 'ASC'], ['last_signal_at', 'DESC']]);
        expect(def.sort).toBe('priority');
        expect(def.sort_definition).toBe(SORT_DEFINITIONS.priority);

        entities.CustomerOpportunity.findAndCountAll.mockResolvedValue({ count: 0, rows: [] });
        const rec = await listOpportunities('shop-1', { sort: 'recent' });
        expect(capture().order[0]).toEqual(['last_signal_at', 'DESC']);
        expect(rec.sort).toBe('recent');
        expect(rec.sort_definition).toBe(SORT_DEFINITIONS.recent);
    });
});
