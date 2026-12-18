'use strict';

/**
 * M08 ORD-05 — poisha-integer money core.
 *
 * Money on the commerce paths is BDT with two decimal places (poisha). Float
 * accumulation drifts (0.1 + 0.2 class) and silently misprices orders, so every
 * derived amount is computed on integer poisha and converted once at the end.
 * Entry points normalize through `toPisha`, which rounds half-up exactly like
 * the storefront's historical `roundMoney` (value + EPSILON guard against
 * binary representation edges) — this module is the single shared authority.
 */

const PISHA_SCALE = 100;

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/** Exact integer poisha for a money amount; throws on non-finite input. */
const toPisha = (value) => {
    const n = typeof value === 'string' ? Number(value) : value;
    if (!isFiniteNumber(n)) {
        throw new TypeError(`Money amount must be a finite number, got ${String(value)}`);
    }
    // Guard the RAW sign before rounding: -0.001 would otherwise round to -0
    // and slip past the callers' `pisha < 0` checks as a silent zero.
    if (n < 0) {
        throw new RangeError(`Money amount must not be negative, got ${String(value)}`);
    }
    return Math.round((n + Number.EPSILON) * PISHA_SCALE);
};

/** Money amount (2dp) from integer poisha. */
const fromPisha = (pisha) => {
    if (!Number.isInteger(pisha)) {
        throw new TypeError(`Pisha must be an integer, got ${String(pisha)}`);
    }
    return pisha / PISHA_SCALE;
};

/** Round a money amount to poisha precision, half-up (shared storefront parity). */
const roundMoney = (value) => fromPisha(toPisha(value));

/** Sum money amounts with exact integer arithmetic. */
const addMoney = (...values) => fromPisha(values.reduce((sum, value) => sum + toPisha(value), 0));

/**
 * Derive order money from parts with poisha math and honest guards.
 * Negative components throw RangeError('M08_NEGATIVE'); a discount larger than
 * the whole order throws RangeError('M08_DISCOUNT_EXCEEDS'). Callers map these
 * to distinct API codes instead of guessing from one generic message.
 */
const orderMoney = ({ subtotal, discount = 0, tax = 0, deliveryFee = 0 }) => {
    const parts = [
        ['subtotal', subtotal],
        ['discount', discount],
        ['tax', tax],
        ['deliveryFee', deliveryFee],
    ];
    const pisha = {};
    for (const [name, value] of parts) {
        const raw = typeof value === 'string' ? Number(value) : value;
        if (!isFiniteNumber(raw)) throw new TypeError(`Money part ${name} must be a finite number`);
        if (raw < 0) throw new RangeError('M08_NEGATIVE');
        pisha[name] = toPisha(raw);
    }
    if (pisha.discount > pisha.subtotal + pisha.tax + pisha.deliveryFee) {
        throw new RangeError('M08_DISCOUNT_EXCEEDS');
    }
    return {
        subtotal: fromPisha(pisha.subtotal),
        discount: fromPisha(pisha.discount),
        tax: fromPisha(pisha.tax),
        deliveryFee: fromPisha(pisha.deliveryFee),
        total: fromPisha(pisha.subtotal - pisha.discount + pisha.tax + pisha.deliveryFee),
    };
};

module.exports = { toPisha, fromPisha, roundMoney, addMoney, orderMoney };
