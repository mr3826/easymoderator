'use strict';

/**
 * PE-12a — product write-path validator rules for name_bn + aliases.
 *
 * These fields always existed on the entity/read paths (intent-router matches
 * name/name_bn/aliases), but the create/update bodies omitted them while
 * validate.middleware.js strips unknown body keys — so merchant POSTs silently
 * dropped them. This suite pins the repaired contract for BOTH schemas:
 * trim, case-insensitive dedup (first spelling wins), caps matching the DB
 * columns (name_bn VARCHAR(500), aliases ≤10 entries × ≤120 chars, migration
 * 20260522_002), null allowed for clears, and hard rejection (not strip) of
 * non-string entries, blank entries, and non-array payloads.
 */

const ProductValidator = require('../product.validator');

const MINIMAL_CREATE = { name: 'Cotton Saree', price: 1200 };
const over = (n, ch) => ch.repeat(n);

describe('product.validator name_bn rules (create + update)', () => {
    it('accepts and trims name_bn on both write schemas', () => {
        const create = ProductValidator.createProduct.body.validate({
            ...MINIMAL_CREATE,
            name_bn: '  সুতি শাড়ি  ',
        });
        const update = ProductValidator.updateProduct.body.validate({ name_bn: '  পাঞ্জাবি ' });

        expect(create.error).toBeUndefined();
        expect(create.value.name_bn).toBe('সুতি শাড়ি');
        expect(update.error).toBeUndefined();
        expect(update.value.name_bn).toBe('পাঞ্জাবি');
    });

    it('allows null to clear name_bn and leaves absent keys absent', () => {
        expect(ProductValidator.updateProduct.body.validate({ name_bn: null }).error).toBeUndefined();

        const create = ProductValidator.createProduct.body.validate(MINIMAL_CREATE);
        expect(create.error).toBeUndefined();
        expect('name_bn' in create.value).toBe(false);
    });

    it('rejects name_bn longer than the VARCHAR(500) column on both write schemas', () => {
        expect(ProductValidator.createProduct.body.validate({
            ...MINIMAL_CREATE,
            name_bn: over(501, 'ন'),
        }).error).toBeDefined();
        expect(ProductValidator.updateProduct.body.validate({ name_bn: over(501, 'ন') }).error).toBeDefined();
    });

    it('rejects non-text name_bn', () => {
        expect(ProductValidator.updateProduct.body.validate({ name_bn: 42 }).error).toBeDefined();
    });
});

describe('product.validator aliases rules (create + update)', () => {
    it('trims entries and dedupes case-insensitively, first spelling winning', () => {
        const input = [' শাড়ি ', 'শাড়ি', 'Shari', 'SHARI', 'saree', 'SAREE '];

        const create = ProductValidator.createProduct.body.validate({ ...MINIMAL_CREATE, aliases: input });
        const update = ProductValidator.updateProduct.body.validate({ aliases: input });

        expect(create.error).toBeUndefined();
        expect(update.error).toBeUndefined();
        expect(create.value.aliases).toEqual(['শাড়ি', 'Shari', 'saree']);
        // create and update normalize identically
        expect(update.value.aliases).toEqual(create.value.aliases);
    });

    it('accepts an empty array and null (clear semantics) on both write schemas', () => {
        for (const schema of [ProductValidator.createProduct, ProductValidator.updateProduct]) {
            expect(schema.body.validate({ ...MINIMAL_CREATE, aliases: [] }).error).toBeUndefined();
            expect(schema.body.validate({ ...MINIMAL_CREATE, aliases: null }).error).toBeUndefined();
        }
        expect(ProductValidator.updateProduct.body.validate({ aliases: [] }).error).toBeUndefined();
        expect(ProductValidator.updateProduct.body.validate({ aliases: null }).error).toBeUndefined();
    });

    it('rejects non-string entries instead of silently stripping them', () => {
        for (const schema of [ProductValidator.createProduct, ProductValidator.updateProduct]) {
            const { error } = schema.body.validate({ ...MINIMAL_CREATE, aliases: ['shari', 42] });
            expect(error).toBeDefined();
            expect(error.details[0].message).toMatch(/must all be text/);
        }
        expect(ProductValidator.updateProduct.body.validate({ aliases: ['ok', { a: 1 }] }).error).toBeDefined();
    });

    it('rejects blank entries', () => {
        const { error } = ProductValidator.updateProduct.body.validate({ aliases: ['shari', '   '] });
        expect(error).toBeDefined();
        expect(error.details[0].message).toMatch(/cannot be blank/);
    });

    it('rejects more than 10 entries', () => {
        const eleven = Array.from({ length: 11 }, (_, index) => `alias-${index}`);
        expect(ProductValidator.createProduct.body.validate({ ...MINIMAL_CREATE, aliases: eleven }).error).toBeDefined();
        const { error } = ProductValidator.updateProduct.body.validate({ aliases: eleven });
        expect(error).toBeDefined();
        expect(error.details[0].message).toMatch(/limited to 10 entries/);
    });

    it('rejects an entry longer than 120 characters', () => {
        const { error } = ProductValidator.updateProduct.body.validate({ aliases: [over(121, 'a')] });
        expect(error).toBeDefined();
        expect(error.details[0].message).toMatch(/120 characters or fewer/);
    });

    it('rejects a non-array aliases payload', () => {
        for (const schema of [ProductValidator.createProduct, ProductValidator.updateProduct]) {
            expect(schema.body.validate({ ...MINIMAL_CREATE, aliases: 'shari, saree' }).error).toBeDefined();
        }
    });
});
