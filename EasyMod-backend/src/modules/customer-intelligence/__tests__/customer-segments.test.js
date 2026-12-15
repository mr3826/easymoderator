'use strict';

/**
 * CI-06 (M09 continuation): pure segment predicates + coverage honesty. The
 * real-PG membership pin lives in customer-intelligence.integration.test.js.
 */

process.env.NODE_ENV = 'test';

const {
    SEGMENTS, SEGMENT_NAMES, SEGMENT_DEFINITIONS, SEGMENT_DEFINITIONS_VERSION,
    SEGMENT_SCAN_CAP, matchesSegment, NEW_BUYER_WINDOW_DAYS,
} = require('../customer-segments');

const now = new Date('2026-12-13T00:00:00Z');
const DAY = 86400000;
const ago = (days) => new Date(now.getTime() - days * DAY).toISOString();

const facts = (over = {}) => ({
    summary: { delivered_orders: 0, returned_orders: 0, first_delivered_at: null },
    lastActivityAt: null,
    hasLiveOpportunity: false,
    contactWindowOpen: false,
    ...over,
});

describe('segment catalog (CI-06)', () => {
    test('every segment has a definition and a predicate path', () => {
        expect(SEGMENT_NAMES).toHaveLength(6);
        expect(SEGMENT_DEFINITIONS_VERSION).toBe('customer-segments/1.0.0');
        for (const name of SEGMENT_NAMES) {
            expect(typeof SEGMENT_DEFINITIONS[name]).toBe('string');
            expect(SEGMENT_DEFINITIONS[name].length).toBeGreaterThan(20);
        }
        expect(matchesSegment('nonexistent', facts(), now)).toBe(false);
    });

    test('scan cap is the documented bounded candidate read', () => {
        expect(SEGMENT_SCAN_CAP).toBe(2000);
    });
});

describe('matchesSegment', () => {
    test('repeat_buyer needs at least two DELIVERED orders', () => {
        expect(matchesSegment(SEGMENTS.REPEAT_BUYER, facts({ summary: { delivered_orders: 2 } }), now)).toBe(true);
        expect(matchesSegment(SEGMENTS.REPEAT_BUYER, facts({ summary: { delivered_orders: 1 } }), now)).toBe(false);
    });

    test('new_buyer: first delivered inside 30 days; undated deliveries never count', () => {
        expect(matchesSegment(SEGMENTS.NEW_BUYER, facts({ summary: { delivered_orders: 1, first_delivered_at: ago(10) } }), now)).toBe(true);
        expect(matchesSegment(SEGMENTS.NEW_BUYER, facts({ summary: { delivered_orders: 1, first_delivered_at: ago(NEW_BUYER_WINDOW_DAYS + 1) } }), now)).toBe(false);
        expect(matchesSegment(SEGMENTS.NEW_BUYER, facts({ summary: { delivered_orders: 3, first_delivered_at: null } }), now)).toBe(false);
        // Future-dated delivery is a data error, not a new buyer.
        expect(matchesSegment(SEGMENTS.NEW_BUYER, facts({ summary: { delivered_orders: 1, first_delivered_at: ago(-1) } }), now)).toBe(false);
    });

    test('interested mirrors the live-opportunity join', () => {
        expect(matchesSegment(SEGMENTS.INTERESTED, facts({ hasLiveOpportunity: true }), now)).toBe(true);
        expect(matchesSegment(SEGMENTS.INTERESTED, facts(), now)).toBe(false);
    });

    test('inactive uses the same threshold as deriveCustomerState (>90 days)', () => {
        expect(matchesSegment(SEGMENTS.INACTIVE, facts({ lastActivityAt: ago(91) }), now)).toBe(true);
        expect(matchesSegment(SEGMENTS.INACTIVE, facts({ lastActivityAt: ago(90) }), now)).toBe(false);
        expect(matchesSegment(SEGMENTS.INACTIVE, facts({ lastActivityAt: null }), now)).toBe(false);
    });

    test('follow_up_due requires BOTH a live row and an open contact window', () => {
        expect(matchesSegment(SEGMENTS.FOLLOW_UP_DUE, facts({ hasLiveOpportunity: true, contactWindowOpen: true }), now)).toBe(true);
        expect(matchesSegment(SEGMENTS.FOLLOW_UP_DUE, facts({ hasLiveOpportunity: true, contactWindowOpen: false }), now)).toBe(false);
        expect(matchesSegment(SEGMENTS.FOLLOW_UP_DUE, facts({ hasLiveOpportunity: false, contactWindowOpen: true }), now)).toBe(false);
    });

    test('returned_history is independent of the other segments', () => {
        expect(matchesSegment(SEGMENTS.RETURNED_HISTORY, facts({ summary: { returned_orders: 1 } }), now)).toBe(true);
        expect(matchesSegment(SEGMENTS.RETURNED_HISTORY, facts({ summary: { returned_orders: 0 } }), now)).toBe(false);
    });
});
