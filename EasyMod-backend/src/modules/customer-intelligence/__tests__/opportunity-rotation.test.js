'use strict';

/**
 * CI-05 (M09 continuation): deterministic rotation of the capped 200-conversation
 * window. Pure math — no state, no clock dependency beyond the fixed slot grid.
 */

process.env.NODE_ENV = 'test';

jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: { getDialect: jest.fn(() => 'postgres') },
}));
jest.mock('../../entities', () => ({}));

const { rotationWindow, CONFIG } = require('../opportunity.service');

const CAP = CONFIG.MAX_CONVERSATIONS;
const SLOT = CONFIG.ROTATION_MS;

describe('rotationWindow (CI-05)', () => {
    test('total 0..cap → single slice, offset 0 (byte-identical behavior pin)', () => {
        for (const total of [0, 1, 199, CAP]) {
            expect(rotationWindow(total, Date.now())).toEqual({ slices: 1, slot: 0, offset: 0 });
        }
    });

    test('non-finite or negative totals degrade to the invariance case', () => {
        expect(rotationWindow(-5, Date.now()).offset).toBe(0);
        expect(rotationWindow(NaN, Date.now()).offset).toBe(0);
        expect(rotationWindow(undefined, Date.now()).offset).toBe(0);
    });

    test('a non-finite clock never yields a NaN offset (multi-slice case)', () => {
        const r = rotationWindow(2 * CAP, NaN);
        expect(Number.isFinite(r.offset)).toBe(true);
        expect([0, CAP]).toContain(r.offset);
        expect(Number.isFinite(rotationWindow(2 * CAP, undefined).offset)).toBe(true);
    });

    test('slot is deterministic on the 10-minute wall-clock grid', () => {
        const base = Math.floor(1_797_200_000_000 / SLOT) * SLOT; // aligned tick
        const t1 = rotationWindow(2 * CAP, base + 5 * 60 * 1000);
        const t2 = rotationWindow(2 * CAP, base + 9 * 59 * 1000); // same slot window
        expect(t1).toEqual(t2);
        const t3 = rotationWindow(2 * CAP, base + SLOT); // next slot
        expect(t3.offset).not.toBe(t1.offset);
        expect([0, CAP]).toContain(t3.offset);
    });

    test('fairness: ceil(total/cap) consecutive slots cover every slice exactly once', () => {
        const total = 3.5 * CAP; // slices = 4
        const start = Math.floor(1_797_200_000_000 / SLOT) * SLOT;
        const offsets = [];
        for (let i = 0; i < 4; i += 1) {
            const r = rotationWindow(total, start + i * SLOT);
            expect(r.slices).toBe(4);
            offsets.push(r.offset);
        }
        expect([...new Set(offsets)].sort((a, b) => a - b)).toEqual([0, CAP, 2 * CAP, 3 * CAP]);
    });

    test('offsets never exceed the window and always step by the cap', () => {
        for (const total of [201, 550, 5000]) {
            const slices = Math.ceil(total / CAP);
            for (let i = 0; i < slices * 2; i += 1) {
                const r = rotationWindow(total, 1_797_200_000_000 + i * SLOT);
                expect(r.slices).toBe(slices);
                expect(r.offset).toBeGreaterThanOrEqual(0);
                expect(r.offset).toBeLessThan(slices * CAP);
                expect(r.offset % CAP).toBe(0);
            }
        }
    });
});
