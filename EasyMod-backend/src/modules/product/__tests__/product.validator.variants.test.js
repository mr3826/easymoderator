'use strict';

/**
 * B1 validator matrix for the authoritative variant write path. Caps mirror
 * the LIVE product_variants columns (evidence 05 §1); the DEFAULTS rule is the
 * load-bearing one: a PATCH/sync payload that OMITS quantity must not gain a
 * synthetic 0 (that would silently zero stock on every partial edit).
 */

const validator = require('../product.validator');

const base = () => ({ option_name: 'Size', option_value: 'M' });
const createBody = (over = {}) => validator.createVariant.body.validate({ ...base(), ...over });
const patchBody = (over = {}) => validator.updateVariant.body.validate(over);
const syncBody = (items) => validator.syncVariants.body.validate({ variants: items });

describe('createVariant schema', () => {
    it('accepts the minimal concrete combination and applies create-time defaults', () => {
        const { value, error } = createBody();
        expect(error).toBeUndefined();
        expect(value.quantity).toBe(0);
        expect(value.is_active).toBeUndefined(); // service-side default true
    });

    it('rejects missing option_name / option_value entirely', () => {
        expect(validator.createVariant.body.validate({ option_value: 'M' }).error).toBeDefined();
        expect(validator.createVariant.body.validate({ option_name: 'Size' }).error).toBeDefined();
    });

    it.each([
        ['blank option_value', { option_value: '   ' }, 'option_value'],
        ['over-long option_name (DB VARCHAR(100))', { option_name: 'x'.repeat(101) }, 'option_name'],
        ['over-long option_value (DB VARCHAR(255))', { option_value: 'x'.repeat(256) }, 'option_value'],
        ['over-long sku (entity cap 100)', { sku: 'x'.repeat(101) }, 'sku'],
        ['negative quantity', { quantity: -1 }, 'quantity'],
        ['fractional quantity', { quantity: 1.5 }, 'quantity'],
        ['quantity above 1,000,000', { quantity: 1000001 }, 'quantity'],
        ['zero price', { price: 0 }, 'price'],
        ['negative price', { price: -5 }, 'price'],
        ['price beyond DECIMAL(10,2)', { price: 100000000 }, 'price'],
        ['3-decimal price (DB would silently round)', { price: 10.005 }, 'price'],
        ['3-decimal compare_at_price', { compare_at_price: 12.345 }, 'compare_at_price'],
        ['non-boolean is_active', { is_active: 'yes' }, 'is_active'],
        ['nested attribute value', { attributes: { spec: { size: 'L' } } }, 'attributes'],
        ['array attribute value', { attributes: { tags: ['a'] } }, 'attributes'],
        ['too many attribute keys', { attributes: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, 'v'])) }, 'attributes'],
        ['attribute string too long', { attributes: { note: 'x'.repeat(501) } }, 'attributes'],
    ])('rejects %s', (_label, over, key) => {
        const { error } = createBody(over);
        expect(error).toBeDefined();
        expect(error.details.some((d) => d.path.includes(key))).toBe(true);
    });

    it('normalizes blank/oversized-but-valid input', () => {
        const { value, error } = createBody({ option_name: '  Size  ', option_value: ' M ', price: 10.0, attributes: { hex: '#ff0000' } });
        expect(error).toBeUndefined();
        expect(value.option_name).toBe('Size');
        expect(value.option_value).toBe('M');
        expect(value.attributes).toEqual({ hex: '#ff0000' });
    });

    it('price:null is the INHERIT marker and stays accepted', () => {
        expect(createBody({ price: null, compare_at_price: null }).error).toBeUndefined();
    });

    it('sku accepts empty string (service normalizes to NULL for the partial unique index)', () => {
        expect(createBody({ sku: '' }).error).toBeUndefined();
        expect(createBody({ sku: null }).error).toBeUndefined();
    });
});

describe('updateVariant schema (partial patch, stable id)', () => {
    it('accepts a single-field patch', () => {
        expect(patchBody({ quantity: 12 }).error).toBeUndefined();
        expect(patchBody({ is_active: false }).error).toBeUndefined();
        expect(patchBody({ price: null }).error).toBeUndefined();
    });

    it('rejects an empty patch', () => {
        expect(patchBody({}).error).toBeDefined();
    });

    it('NEVER materializes quantity when omitted — a PATCH must not zero stock', () => {
        const { value, error } = patchBody({ option_value: 'L' });
        expect(error).toBeUndefined();
        expect(Object.prototype.hasOwnProperty.call(value, 'quantity')).toBe(false);
    });

    it('reapplies the same caps as create on supplied fields', () => {
        expect(patchBody({ option_value: '' }).error).toBeDefined();
        expect(patchBody({ quantity: -3 }).error).toBeDefined();
    });
});

describe('syncVariants schema (PUT full set)', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';

    it('accepts mixed create (no id) and patch (uuid id) items', () => {
        const { error } = syncBody([
            { id: uuid, option_name: 'Size', option_value: 'M', quantity: 2 },
            { option_name: 'Size', option_value: 'L' },
        ]);
        expect(error).toBeUndefined();
    });

    it('requires option identity on every item (definitions are not derivable)', () => {
        expect(syncBody([{ quantity: 5 }]).error).toBeDefined();
        expect(syncBody([{ id: uuid }]).error).toBeDefined();
    });

    it('rejects non-uuid and duplicate-free-but-garbage ids', () => {
        expect(syncBody([{ id: 'nope', option_name: 'Size', option_value: 'M' }]).error).toBeDefined();
    });

    it('allows an explicit empty set (deactivate-all sync)', () => {
        expect(syncBody([]).error).toBeUndefined();
    });

    it('caps the payload at twice the active limit (echoed inactive rows) and rejects a non-array', () => {
        const items = Array.from({ length: 100 }, (_, i) => ({ option_name: 'S', option_value: `v${i}` }));
        expect(syncBody(items).error).toBeUndefined();
        expect(syncBody([...items, { option_name: 'S', option_value: 'x' }]).error).toBeDefined();
        expect(validator.syncVariants.body.validate({ variants: 'nope' }).error).toBeDefined();
        expect(validator.syncVariants.body.validate({}).error).toBeDefined();
    });

    it('does not apply create defaults to items (service owns per-item defaults)', () => {
        const { value } = syncBody([{ option_name: 'Size', option_value: 'M' }]);
        expect(Object.prototype.hasOwnProperty.call(value.variants[0], 'quantity')).toBe(false);
    });
});

describe('params schemas', () => {
    it('require uuid product and variant ids', () => {
        const good = { id: '11111111-1111-4111-8111-111111111111' };
        const variantGood = { ...good, variantId: '22222222-2222-4222-8222-222222222222' };
        expect(validator.listVariants.params.validate({ id: 'x' }).error).toBeDefined();
        expect(validator.listVariants.params.validate(good).error).toBeUndefined();
        expect(validator.deleteVariant.params.validate(good).error).toBeDefined(); // variantId required
        expect(validator.deleteVariant.params.validate(variantGood).error).toBeUndefined();
        expect(validator.deleteVariant.params.validate({ ...good, variantId: 'bad' }).error).toBeDefined();
    });
});

describe('variantLimits export (single source with the service)', () => {
    it('exposes the caps the service re-checks', () => {
        expect(validator.variantLimits).toEqual({ MAX_VARIANTS_PER_PRODUCT: 50, MAX_VARIANT_QUANTITY: 1000000 });
    });
});
