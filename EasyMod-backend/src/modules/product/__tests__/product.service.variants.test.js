'use strict';

/**
 * B1 (Batch 3 §6A) — unit coverage for the AUTHORITATIVE MERCHANT VARIANT
 * WRITE PATH (product.service.js applyVariantSync engine):
 *
 *   • tenant scoping: every lookup is product-row-scoped by shop_id; a
 *     foreign product id is 404 (never cross-write), a non-member is 403.
 *   • stable IDs: sync patches rows by id, deactivates omitted ACTIVE rows,
 *     and NEVER deletes (order_items RESTRICT + historical references).
 *   • invariants over the FINAL set: ≤50 active, case-insensitive
 *     (option_name, option_value) uniqueness, SKU uniqueness across ALL rows
 *     (the partial unique index holds inactive rows too).
 *   • stock coherence (05 §5.7): tracked product → quantity follows the sum
 *     of ACTIVE variant quantities (0 when none), in_stock follows; untracked
 *     product → parent fields never touched.
 *   • attributes image tenant rule: own-shop local path / http(s) only;
 *     foreign-tenant paths and data: URLs rejected 400.
 *   • audit mirrors the sibling pattern: PRODUCT_VARIANTS_UPDATED on
 *     resource 'product', required:false, best-effort, skipped on pure no-ops.
 */

jest.mock('../../audit/audit.service', () => ({
    logOperation: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../utils/structured-logger', () => ({
    createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), logUsage: jest.fn() })
}));

// Own-shop prefix semantics only (real guard pinned in its own suites): the
// mock accepts /uploads/product-images/<SHOP>/files for THIS shop.
jest.mock('../product-media.service', () => ({
    getProductMediaPaths: jest.fn((images, imageUrl, shopId) => [...new Set([
        ...(Array.isArray(images) ? images : []),
        ...(imageUrl ? [imageUrl] : []),
    ])].filter((value) => typeof value === 'string'
        && value.startsWith(`/uploads/product-images/${shopId}/`))),
    removeUnreferencedProductMedia: jest.fn().mockResolvedValue({ removed: 0 }),
}));

const mockInvalidateStock = jest.fn().mockResolvedValue(true);
jest.mock('../stock-status-guard.service', () => ({
    invalidate: (...args) => mockInvalidateStock(...args),
}));

jest.mock('../../entities', () => ({
    Product: { findOne: jest.fn(), findAll: jest.fn(), findByPk: jest.fn(), create: jest.fn(), destroy: jest.fn() },
    ProductVariant: { findAll: jest.fn(), create: jest.fn(), destroy: jest.fn() },
    Category: { findOne: jest.fn() },
    Shop: { findByPk: jest.fn() },
    UserShop: { findOne: jest.fn().mockResolvedValue({ user_id: 'user-1', shop_id: 'shop-1', role: 'owner', is_active: true }) },
}));

jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: {
        transaction: jest.fn(async () => ({
            commit: jest.fn(), rollback: jest.fn(),
            LOCK: { UPDATE: 'FOR UPDATE' },
        })),
        Op: {},
    },
}));

jest.mock('sequelize', () => ({
    Op: {
        lt: Symbol('lt'), lte: Symbol('lte'), gte: Symbol('gte'), gt: Symbol('gt'),
        like: Symbol('like'), iLike: Symbol('iLike'), or: Symbol('or'), and: Symbol('and'),
        in: Symbol('in'), notIn: Symbol('notIn'), ne: Symbol('ne'),
    },
}));

jest.mock('../../subscription/subscription.service', () => ({
    trackUsage: jest.fn().mockResolvedValue(true),
    checkProductLimit: jest.fn().mockResolvedValue(true),
}));

jest.mock('../product-ai.service', () => ({ queueProductProcessing: jest.fn().mockResolvedValue(true) }));
jest.mock('../product-embedding.service', () => ({
    embedProduct: jest.fn().mockResolvedValue(true),
    removeProductEmbedding: jest.fn().mockResolvedValue(true),
}));
jest.mock('../clip-client.service', () => ({ removeProductIndex: jest.fn().mockResolvedValue(true) }));

const { Product, ProductVariant, UserShop } = require('../../entities');
const AuditService = require('../../audit/audit.service');
const productService = require('../product.service');

const makeProduct = (over = {}) => ({
    id: 'prod-1',
    shop_id: 'shop-1',
    name: 'Blue T-Shirt',
    price: 750,
    quantity: 500,
    in_stock: true,
    track_quantity: true,
    is_active: true,
    images: [],
    image_url: null,
    toJSON() { return { ...this }; },
    async update(data) { Object.assign(this, data); return this; },
    ...over,
});

let store;
let nextVariantId;

function seedVariant(over = {}) {
    const row = {
        id: `var-${nextVariantId}`,
        product_id: 'prod-1',
        shop_id: 'shop-1',
        option_name: 'Size',
        option_value: `v${nextVariantId}`,
        sku: null,
        price: null,
        compare_at_price: null,
        quantity: 0,
        is_active: true,
        attributes: {},
        created_at: new Date(1700000000000 + nextVariantId * 1000),
        toJSON() { return { ...this }; },
        async update(data) { Object.assign(this, data); return this; },
        ...over,
    };
    nextVariantId += 1;
    store.push(row);
    return row;
}

beforeEach(() => {
    jest.clearAllMocks();
    store = [];
    nextVariantId = 1;
    UserShop.findOne.mockResolvedValue({ user_id: 'user-1', shop_id: 'shop-1', role: 'owner', is_active: true });
    ProductVariant.findAll.mockImplementation(async ({ where }) => store.filter((v) => String(v.product_id) === String(where.product_id)));
    ProductVariant.create.mockImplementation(async (values) => seedVariant({ ...values, id: `var-new-${nextVariantId}` }));
});

const sync = (rows, opts) => productService.syncVariants('prod-1', 'user-1', 'shop-1', rows, opts);

describe('variant write path — tenant scoping', () => {
    it('every engine product lookup is scoped by the AUTHENTICATED shop_id (never a bare id)', async () => {
        const product = makeProduct();
        Product.findOne.mockResolvedValue(product);
        await sync([{ option_name: 'Size', option_value: 'M', quantity: 2 }]);
        const [{ where, transaction, lock }] = Product.findOne.mock.calls[0];
        expect(where).toEqual({ id: 'prod-1', shop_id: 'shop-1' });
        expect(transaction).toBeTruthy();
        // The row lock serializes concurrent variant saves on one product.
        expect(lock).toBe('FOR UPDATE');
    });

    it('a foreign product id (row scoped miss) is 404 — no writes, no audit', async () => {
        Product.findOne.mockResolvedValue(null);
        await expect(sync([{ option_name: 'Size', option_value: 'M' }]))
            .rejects.toMatchObject({ status: 404 });
        expect(ProductVariant.create).not.toHaveBeenCalled();
        expect(AuditService.logOperation).not.toHaveBeenCalled();
    });

    it('non-member of the shop is 403 before any variant read', async () => {
        UserShop.findOne.mockResolvedValue(null);
        await expect(productService.createVariant('prod-1', 'user-1', 'shop-1', { option_name: 'Size', option_value: 'M' }))
            .rejects.toMatchObject({ status: 403 });
        expect(Product.findOne).not.toHaveBeenCalled();
    });

    it('a variant id that is not in THIS product row-set (cross-product/cross-shop probe) is 404', async () => {
        Product.findOne.mockResolvedValue(makeProduct());
        seedVariant({ option_value: 'L' });
        await expect(sync([{ id: 'var-999', option_value: 'Stolen' }]))
            .rejects.toMatchObject({ status: 404 });
        // The foreign probe left the real row byte-stable.
        expect(store.find((v) => v.option_value)).toMatchObject({ option_value: 'L' });
    });

    it('listVariants scopes through the product row and returns ALL rows (active + inactive)', async () => {
        Product.findOne.mockResolvedValue(makeProduct());
        seedVariant({ option_value: 'Red', is_active: false });
        seedVariant({ option_value: 'Blue' });
        const data = await productService.listVariants('prod-1', 'user-1', 'shop-1');
        expect(Product.findOne.mock.calls[0][0].where).toEqual({ id: 'prod-1', shop_id: 'shop-1' });
        expect(data.variants.map((v) => v.option_value)).toEqual(['Red', 'Blue']);
    });
});

describe('variant write path — stable IDs and set semantics', () => {
    it('PUT sync patches by id, creates id-less rows and DEACTIVATES omitted ACTIVE rows without deleting; a previously inactive row stays inactive', async () => {
        Product.findOne.mockResolvedValue(makeProduct({ quantity: 0 }));
        const keep = seedVariant({ option_value: 'Red', quantity: 5 });
        seedVariant({ option_value: 'Green', quantity: 4 });            // omitted → deactivated
        seedVariant({ option_value: 'Gold', quantity: 0, is_active: false }); // omitted inactive → untouched
        const before = store.length;

        const result = await sync([
            { id: keep.id, option_value: 'Red', quantity: 7 },
            { option_name: 'Size', option_value: 'XL', quantity: 1 },
        ]);

        expect(store.length).toBe(before + 1);                            // nothing removed, one created
        expect(keep.quantity).toBe(7);                                    // patched in place
        expect(store.find((v) => v.option_value === 'Green').is_active).toBe(false);
        expect(store.find((v) => v.option_value === 'Gold').is_active).toBe(false);
        expect(result.created).toHaveLength(1);
        expect(result.updated).toEqual([keep.id]);
        expect(result.deactivated).toHaveLength(1);
        // Stable IDs: the patched row keeps its id; the created row got a new one.
        expect(result.variants.map((v) => v.id)).toContain(keep.id);
    });

    it('single create never deactivates rows absent from its (stale) read — deactivateMissing is full-set (PUT) only', async () => {
        Product.findOne.mockResolvedValue(makeProduct());
        seedVariant({ option_value: 'Red' });
        const created = await productService.createVariant('prod-1', 'user-1', 'shop-1', { option_name: 'Size', option_value: 'M', quantity: 3 });
        expect(created.shop_id).toBe('shop-1');
        expect(created.product_id).toBe('prod-1');
        expect(store.find((v) => v.option_value === 'Red').is_active).toBe(true);
    });

    it('deactivateVariant deactivates (never removes) and reports the post-sync parent quantity', async () => {
        Product.findOne.mockResolvedValue(makeProduct({ quantity: 8 }));
        const target = seedVariant({ option_value: 'Red', quantity: 5 });
        seedVariant({ option_value: 'Blue', quantity: 3 });

        const result = await productService.deactivateVariant('prod-1', target.id, 'user-1', 'shop-1');
        expect(target.is_active).toBe(false);
        expect(store.find((v) => v.id === target.id)).toBeTruthy();       // row survives
        expect(result.deactivated).toBe(true);
        expect(result.variant.id).toBe(target.id);
        // Parent aggregate = remaining active sum (3).
        expect(result.product_quantity).toBe(3);
    });

    it('duplicate ids in one payload are rejected 400 before any write', async () => {
        Product.findOne.mockResolvedValue(makeProduct());
        const row = seedVariant({ option_value: 'Red' });
        await expect(sync([{ id: row.id, option_value: 'A' }, { id: row.id, option_value: 'B' }]))
            .rejects.toMatchObject({ status: 400 });
        expect(row.option_value).toBe('Red');
    });

    it('a pure no-op sync writes NOTHING and logs no audit row', async () => {
        Product.findOne.mockResolvedValue(makeProduct({ quantity: 5, in_stock: true }));
        const row = seedVariant({ option_value: 'Red', quantity: 5 });
        const updateSpy = jest.spyOn(row, 'update');
        const result = await sync([{ id: row.id, option_name: 'Size', option_value: 'Red', quantity: 5, price: null, sku: null }]);
        expect(updateSpy).not.toHaveBeenCalled();
        expect(result.created).toEqual([]);
        expect(result.updated).toEqual([]);
        expect(result.deactivated).toEqual([]);
        expect(AuditService.logOperation).not.toHaveBeenCalled();
    });
});

describe('variant write path — final-set invariants', () => {
    it('case-insensitive (option_name, option_value) collision across ACTIVE rows is 409', async () => {
        Product.findOne.mockResolvedValue(makeProduct());
        const red = seedVariant({ option_name: 'Size', option_value: 'Red' });
        // PUT full-set: the existing row is KEPT ACTIVE in the same payload as
        // the duplicate → the final active set collides → rejected pre-write.
        await expect(sync([
            { id: red.id, option_name: 'Size', option_value: 'Red' },
            { option_name: 'size', option_value: 'RED' },
        ])).rejects.toMatchObject({ status: 409, code: 'PRODUCT_VARIANT_DUPLICATE_OPTION' });
        expect(store).toHaveLength(1);

        // Single create onto an active row with the same identity → 409 too
        // (deactivateMissing=false leaves the seeded row active).
        await expect(productService.createVariant('prod-1', 'user-1', 'shop-1',
            { option_name: 'SIZE', option_value: 'red' }))
            .rejects.toMatchObject({ status: 409, code: 'PRODUCT_VARIANT_DUPLICATE_OPTION' });
        expect(store).toHaveLength(1);
    });

    it('a duplicate against an INACTIVE row is allowed (reactivation semantics stay explicit)', async () => {
        Product.findOne.mockResolvedValue(makeProduct({ quantity: 0 }));
        const off = seedVariant({ option_value: 'Red', is_active: false });
        const result = await sync([{ id: off.id, option_name: 'Size', option_value: 'Red', is_active: true, quantity: 4 }]);
        expect(off.is_active).toBe(true);
        expect(result.updated).toEqual([off.id]);
    });

    it('more than 50 ACTIVE rows after sync is 409 PRODUCT_VARIANT_LIMIT — on both the full-set and single-create paths (oversized legacy set cannot grow)', async () => {
        Product.findOne.mockResolvedValue(makeProduct());
        const seeded = [];
        for (let i = 0; i < 50; i += 1) seeded.push(seedVariant({ option_value: `v${i}` }));

        // PUT full-set keeping all 50 active + 1 new → 51 active → 409.
        await expect(sync([
            ...seeded.map((row) => ({ id: row.id, option_name: row.option_name, option_value: row.option_value })),
            { option_name: 'Size', option_value: 'overflow' },
        ])).rejects.toMatchObject({ status: 409, code: 'PRODUCT_VARIANT_LIMIT' });
        expect(store).toHaveLength(50);

        // Single create (omitted rows stay active) → 51 active → 409.
        await expect(productService.createVariant('prod-1', 'user-1', 'shop-1',
            { option_name: 'Size', option_value: 'overflow' }))
            .rejects.toMatchObject({ status: 409, code: 'PRODUCT_VARIANT_LIMIT' });
        expect(store).toHaveLength(50);
    });

    it('SKU uniqueness spans ALL rows (active + inactive — the partial unique index excludes only NULL): 409', async () => {
        Product.findOne.mockResolvedValue(makeProduct());
        seedVariant({ option_value: 'Red', sku: 'SKU-1', is_active: false });
        await expect(sync([{ option_name: 'Size', option_value: 'Blue', sku: 'SKU-1' }]))
            .rejects.toMatchObject({ status: 409, code: 'PRODUCT_VARIANT_SKU_CONFLICT' });
    });

    it('empty-string SKUs normalize to NULL so unscoped variants never collide on the partial index', async () => {
        Product.findOne.mockResolvedValue(makeProduct());
        const a = await productService.createVariant('prod-1', 'user-1', 'shop-1', { option_name: 'Size', option_value: 'S', sku: '' });
        const b = await productService.createVariant('prod-1', 'user-1', 'shop-1', { option_name: 'Size', option_value: 'M', sku: '  ' });
        expect(a.sku).toBeNull();
        expect(b.sku).toBeNull();
    });

    it('a DB-level unique violation (race beyond the in-transaction check) is mapped to 409, never a raw 500', async () => {
        Product.findOne.mockResolvedValue(makeProduct());
        const uniqueError = new Error('duplicate key value violates unique constraint "idx_pv_product_sku"');
        uniqueError.name = 'SequelizeUniqueConstraintError';
        ProductVariant.create.mockRejectedValueOnce(uniqueError);
        await expect(sync([{ option_name: 'Size', option_value: 'Red' }]))
            .rejects.toMatchObject({ status: 409, code: 'PRODUCT_VARIANT_SKU_CONFLICT' });
    });
});

describe('variant write path — stock coherence (05 §5.7)', () => {
    it('tracked product: parent quantity follows the SUM of ACTIVE variant rows and in_stock follows the sum', async () => {
        const product = makeProduct({ quantity: 500, in_stock: true });
        Product.findOne.mockResolvedValue(product);
        seedVariant({ option_value: 'Old', quantity: 9, is_active: true });
        await sync([
            { option_name: 'Size', option_value: 'Red', quantity: 2 },
            { option_name: 'Size', option_value: 'Blue', quantity: 3 },
        ]);
        // Old was omitted → deactivated; sum(2+3)=5 overrides the inflated 500.
        expect(product.quantity).toBe(5);
        expect(product.in_stock).toBe(true);
    });

    it('tracked product with NO active rows left fails CLOSED: parent quantity 0, in_stock false', async () => {
        const product = makeProduct({ quantity: 9, in_stock: true });
        Product.findOne.mockResolvedValue(product);
        const row = seedVariant({ option_value: 'Red', quantity: 9 });
        const result = await productService.deactivateVariant('prod-1', row.id, 'user-1', 'shop-1');
        expect(product.quantity).toBe(0);
        expect(product.in_stock).toBe(false);
        expect(result.product_quantity).toBe(0);
        expect(result.product_in_stock).toBe(false);
    });

    it('untracked product: parent quantity/in_stock NEVER touched; variant quantities stay informational', async () => {
        const product = makeProduct({ track_quantity: false, quantity: 42, in_stock: true });
        Product.findOne.mockResolvedValue(product);
        await sync([{ option_name: 'Size', option_value: 'Red', quantity: 7 }]);
        expect(product.quantity).toBe(42);
        expect(product.in_stock).toBe(true);
    });

    it('a pure rename (no quantity/active change) does NOT rewrite parent stock — even while the parent is visibly out of sync', async () => {
        // Parent 500 ≠ variant sum 4 BY DESIGN here: only writes that touch
        // quantity/activation may re-sync the aggregate (in_stock likewise
        // stays merchant-controlled on descriptive edits).
        const product = makeProduct({ quantity: 500, in_stock: true });
        Product.findOne.mockResolvedValue(product);
        const row = seedVariant({ option_value: 'Red', quantity: 4 });
        const updateSpy = jest.spyOn(product, 'update');
        await sync([{ id: row.id, option_name: 'Colour', option_value: 'Crimson', quantity: 4 }]);
        expect(updateSpy).not.toHaveBeenCalled();
        expect(product.quantity).toBe(500);
        expect(row.option_value).toBe('Crimson');
    });

    it('stock sync invalidates the product stock cache once per changed quantity', async () => {
        const product = makeProduct({ quantity: 500 });
        Product.findOne.mockResolvedValue(product);
        await sync([{ option_name: 'Size', option_value: 'Red', quantity: 6 }]);
        expect(mockInvalidateStock).toHaveBeenCalledTimes(1);
        expect(mockInvalidateStock).toHaveBeenCalledWith('shop-1', 'prod-1');
    });
});

describe('variant write path — attributes tenant rules + audit', () => {
    it('attributes.image accepting own-shop local path passes through; foreign-shop path and data: URLs are 400', async () => {
        Product.findOne.mockResolvedValue(makeProduct());
        await expect(productService.createVariant('prod-1', 'user-1', 'shop-1', {
            option_name: 'Color', option_value: 'Red', attributes: { image: '/uploads/product-images/shop-1/a.png' },
        })).resolves.toMatchObject({ option_value: 'Red' });

        await expect(productService.createVariant('prod-1', 'user-1', 'shop-1', {
            option_name: 'Color', option_value: 'Green', attributes: { image: '/uploads/product-images/shop-2/stolen.png' },
        })).rejects.toMatchObject({ status: 400 });

        await expect(productService.createVariant('prod-1', 'user-1', 'shop-1', {
            option_name: 'Color', option_value: 'Blue', attributes: { image: 'data:image/png;base64,AAAA' },
        })).rejects.toMatchObject({ status: 400 });

        await expect(productService.createVariant('prod-1', 'user-1', 'shop-1', {
            option_name: 'Color', option_value: 'Gold', attributes: { image: 'https://cdn.example.com/g.png' },
        })).resolves.toMatchObject({ option_value: 'Gold' });
    });

    it('successful writes log PRODUCT_VARIANTS_UPDATED best-effort with previous/next quantity; an audit failure never changes the outcome', async () => {
        const product = makeProduct({ quantity: 500 });
        Product.findOne.mockResolvedValue(product);
        await sync([{ option_name: 'Size', option_value: 'Red', quantity: 2 }]);
        expect(AuditService.logOperation).toHaveBeenCalledTimes(1);
        const [{ action, resourceType, resourceId, shopId, metadata }, options] = AuditService.logOperation.mock.calls[0];
        expect({ action, resourceType, resourceId, shopId }).toEqual({
            action: 'PRODUCT_VARIANTS_UPDATED', resourceType: 'product', resourceId: 'prod-1', shopId: 'shop-1',
        });
        expect(metadata).toEqual(expect.objectContaining({ source: 'WEB', previous_quantity: 500, next_quantity: 2 }));
        expect(options).toEqual({ required: false });

        AuditService.logOperation.mockImplementationOnce(() => { throw new Error('audit db down'); });
        await expect(sync([{ option_name: 'Size', option_value: 'Blue', quantity: 1 }]))
            .resolves.toMatchObject({ product_id: 'prod-1' });
    });
});
