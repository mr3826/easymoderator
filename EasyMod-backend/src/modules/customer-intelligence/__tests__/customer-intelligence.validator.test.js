'use strict';

/**
 * M09 continuation validator surface: segment enum + view mutual exclusion,
 * opportunity strength/sort/RESOLVED params, product-demand window clamp.
 */

process.env.NODE_ENV = 'test';

const schemas = require('../customer-intelligence.validator');

const check = (schema, query) => schema.query.validate(query, {
    // Same options the validate() middleware uses, so defaults materialize.
    convert: true,
    allowUnknown: true,
    stripUnknown: { objects: true },
});

describe('listCustomers validator (CI-06)', () => {
    test('accepts every defined segment', () => {
        for (const segment of ['repeat_buyer', 'new_buyer', 'interested', 'inactive', 'follow_up_due', 'returned_history']) {
            expect(check(schemas.listCustomers, { segment }).error).toBeUndefined();
        }
        expect(check(schemas.listCustomers, {}).value.segment).toBe('');
    });

    test('rejects unknown segments', () => {
        // Joi's default convert would coerce unknown values; the enum is the wall.
        expect(schemas.listCustomers.query.validate({ segment: 'whale' }).error).toBeDefined();
    });

    test('segment + view=opportunities is a 400-style validation error', () => {
        const res = check(schemas.listCustomers, { segment: 'inactive', view: 'opportunities' });
        expect(res.error).toBeDefined();
        expect(res.error.message).toMatch(/mutually exclusive/);
    });

    test('segment + view=all composes', () => {
        expect(check(schemas.listCustomers, { segment: 'repeat_buyer', view: 'all' }).error).toBeUndefined();
    });

    test('phone and channel_type params are validated', () => {
        expect(check(schemas.listCustomers, { phone: '01711111111' }).error).toBeUndefined();
        expect(check(schemas.listCustomers, { phone: 'x'.repeat(41) }).error).toBeDefined();
    });
});

describe('listOpportunities validator (CI-08)', () => {
    test('RESOLVED alias and strength/sort enums', () => {
        expect(check(schemas.listOpportunities, { status: 'RESOLVED', strength: 'HIGH', sort: 'recent' }).error).toBeUndefined();
        expect(check(schemas.listOpportunities, { strength: 'LOW' }).error).toBeDefined();
        expect(check(schemas.listOpportunities, { sort: 'alphabetical' }).error).toBeDefined();
        expect(check(schemas.listOpportunities, {}).value.sort).toBe('priority');
    });
});

describe('productDemand validator (CI-13)', () => {
    test('days clamp matches the summary window contract', () => {
        expect(check(schemas.productDemand, { days: 90 }).error).toBeUndefined();
        expect(check(schemas.productDemand, { days: 0 }).error).toBeDefined();
        expect(check(schemas.productDemand, { days: 181 }).error).toBeDefined();
        expect(check(schemas.productDemand, {}).value.days).toBe(30);
    });
});
