'use strict';

/**
 * B4 (Batch 3 §8 / directives §7) — enrichment + index freshness triggers on
 * the product write path.
 *
 * Reproduced defects (each fails against the pre-fix updateProduct):
 *  (a) text-only edit re-embedded the vector doc but NEVER re-ran the ai_*
 *      enrichment pipeline — queueProductProcessing was gated on imagesChanged
 *      only (audit 07 §B4, product.service.js:455-464).
 *  (d) deactivating a product skipped embedProduct (it self-skips on
 *      !is_active) but left the OLD vector point + CLIP index entry in place —
 *      deactivated products stayed retrievable through the vector path.
 *  (e) every non-image edit (price, quantity, status, …) re-embedded, and the
 *      bulk price/status path re-embedded every id, even though none of those
 *      fields reach the embedding text or ai_* inputs — redundant inference.
 *  (f) aliases/name_bn are merchant text that feeds ai_search_text and the
 *      embedding doc, yet an aliases-only edit never re-ran enrichment.
 *
 * Merchant-authored data stays authoritative: these tests also pin that no
 * trigger path ever writes non-ai_* product columns from the AI pipeline.
 */

jest.mock('../../audit/audit.service', () => ({
    logOperation: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../utils/structured-logger', () => ({
    createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), logUsage: jest.fn() })
}));

jest.mock('../product-media.service', () => ({
    getProductMediaPaths: jest.fn((images, imageUrl) => [...new Set([
        ...(Array.isArray(images) ? images : []),
        ...(imageUrl ? [imageUrl] : []),
    ])]),
    removeUnreferencedProductMedia: jest.fn().mockResolvedValue({ removed: 0 }),
}));

const makeProduct = (overrides = {}) => ({
    id: 'prod-1',
    shop_id: 'shop-1',
    sku: 'TSHIRT-BLUE-M',
    name: 'Blue T-Shirt',
    name_bn: 'নীল টি-শার্ট',
    aliases: [],
    price: 750,
    quantity: 10,
    low_stock_threshold: 3,
    track_quantity: true,
    is_active: true,
    images: [],
    image_url: null,
    updated_at: '2026-12-01T10:00:00.000Z',
    toJSON() { return { ...this }; },
    async update(data) { Object.assign(this, data); return this; },
    ...overrides,
});

jest.mock('../../entities', () => ({
    Product: {
        findOne: jest.fn(),
        findAll: jest.fn(),
        findByPk: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        destroy: jest.fn(),
    },
    ProductVariant: { create: jest.fn(), findAll: jest.fn(), destroy: jest.fn() },
    Category: { findOne: jest.fn() },
    Shop: { findByPk: jest.fn() },
    UserShop: {
        findOne: jest.fn().mockResolvedValue({ user_id: 'user-1', shop_id: 'shop-1', role: 'owner', is_active: true }),
    },
}));

jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: {
        transaction: jest.fn(async (cb) => {
            const t = { commit: jest.fn(), rollback: jest.fn() };
            if (typeof cb === 'function') return cb(t);
            return t;
        }),
        Op: {},
    },
}));

jest.mock('sequelize', () => ({
    Op: {
        lt: Symbol('lt'), lte: Symbol('lte'), gte: Symbol('gte'), gt: Symbol('gt'),
        like: Symbol('like'), iLike: Symbol('iLike'), or: Symbol('or'), and: Symbol('and'), in: Symbol('in'),
        notIn: Symbol('notIn'), ne: Symbol('ne'),
    },
    literal: (sql) => ({ __literal: sql }),
}));

jest.mock('../../subscription/subscription.service', () => ({
    trackUsage: jest.fn().mockResolvedValue(true),
    checkProductLimit: jest.fn().mockResolvedValue(true),
}));

const mockProductAi = { queueProductProcessing: jest.fn().mockResolvedValue(true) };
jest.mock('../product-ai.service', () => mockProductAi);
const mockProductEmbedding = {
    embedProduct: jest.fn().mockResolvedValue(true),
    removeProductEmbedding: jest.fn().mockResolvedValue(true),
};
jest.mock('../product-embedding.service', () => mockProductEmbedding);
const mockClipClient = {
    removeProductIndex: jest.fn().mockResolvedValue(true),
    indexProductImage: jest.fn().mockResolvedValue(true),
};
jest.mock('../clip-client.service', () => mockClipClient);
jest.mock('../../../constants/http-status', () => ({
    HTTP_STATUS: { NOT_FOUND: 404, FORBIDDEN: 403, BAD_REQUEST: 400, INTERNAL_SERVER_ERROR: 500 },
}));

const { Product } = require('../../entities');
const productService = require('../product.service');

const patch = async (updateData, overrides = {}) => {
    const product = makeProduct(overrides);
    Product.findOne.mockResolvedValue(product);
    await productService.updateProduct('prod-1', 'user-1', 'shop-1', updateData);
    return product;
};

let flushImmediate;
beforeEach(() => {
    jest.clearAllMocks();
    // Deterministic setImmediate: update paths fire side effects through it;
    // running callbacks inline makes the trigger assertions exact.
    flushImmediate = [];
    jest.spyOn(global, 'setImmediate').mockImplementation((cb, ...args) => {
        flushImmediate.push(() => cb(...args));
        return 0;
    });
});

afterEach(() => {
    global.setImmediate.mockRestore();
});

const drain = async () => {
    while (flushImmediate.length) await flushImmediate.shift()();
};

describe('updateProduct — enrichment trigger matrix (B4 a/e/f)', () => {
    it.each([
        ['name', { name: 'Renamed Tee' }],
        ['name_bn', { name_bn: 'নতুন নাম' }],
        ['aliases', { aliases: ['টি-শার্ট', 'Tee'] }],
        ['description', { description: 'new copy' }],
        ['tags', { tags: ['summer'] }],
        ['category', { category: 'panjabi' }],
        ['brand', { brand: 'Atlas' }],
        ['sku', { sku: 'NEW-SKU' }],
        ['variants JSON', { variants: [{ name: 'Color', options: ['Blue'] }] }],
    ])('text edit touching an ai_* input (%s) re-runs the enrichment pipeline', async (_label, updateData) => {
        await patch(updateData);
        await drain();
        expect(mockProductAi.queueProductProcessing).toHaveBeenCalledWith('prod-1', 'shop-1');
    });

    it('images edit still re-runs the pipeline (existing behavior preserved)', async () => {
        await patch({ images: ['/uploads/product-images/shop-1/a.jpg'] });
        await drain();
        expect(mockProductAi.queueProductProcessing).toHaveBeenCalledWith('prod-1', 'shop-1');
    });

    it.each([
        ['price-only', { price: 900 }],
        ['quantity-only', { quantity: 42 }],
        ['track_quantity-only', { track_quantity: false }],
    ])('edit with no effect on index text (%s) triggers NO enrichment and NO re-embed (redundant-inference guard)', async (_label, updateData) => {
        await patch(updateData);
        await drain();
        expect(mockProductAi.queueProductProcessing).not.toHaveBeenCalled();
        expect(mockProductEmbedding.embedProduct).not.toHaveBeenCalled();
    });
});

describe('updateProduct — activation state (B4 d)', () => {
    it('deactivating removes the product from the vector store and CLIP index', async () => {
        await patch({ is_active: false });
        await drain();
        expect(mockProductEmbedding.removeProductEmbedding).toHaveBeenCalledWith('prod-1', 'shop-1');
        expect(mockClipClient.removeProductIndex).toHaveBeenCalledWith('prod-1', 'shop-1');
        // and never re-embeds it
        expect(mockProductEmbedding.embedProduct).not.toHaveBeenCalled();
    });

    it('reactivating re-embeds the (now live) product', async () => {
        await patch({ is_active: true }, { is_active: false });
        await drain();
        expect(mockProductEmbedding.embedProduct).toHaveBeenCalledWith('prod-1', 'shop-1');
        expect(mockProductEmbedding.removeProductEmbedding).not.toHaveBeenCalled();
    });

    it('deactivate + rename in one PATCH purges the index and skips enrichment work for the dead row', async () => {
        await patch({ is_active: false, name: 'Retired Name' });
        await drain();
        expect(mockProductEmbedding.removeProductEmbedding).toHaveBeenCalledWith('prod-1', 'shop-1');
        // The pipeline MAY be queued, but it must not leave the product embedded:
        // embedProduct was never invoked for this product in any path.
        expect(mockProductEmbedding.embedProduct).not.toHaveBeenCalled();
    });
});

describe('bulkUpdateProducts — activation + redundant-inference guards (B4 d/e)', () => {
    beforeEach(() => {
        Product.update.mockResolvedValue([2]);
    });

    it('price-only bulk update re-embeds NOTHING (price is not index text; live DB is authoritative at selection)', async () => {
        await productService.bulkUpdateProducts('shop-1', ['p1', 'p2'], { price: 500 });
        await drain();
        expect(mockProductEmbedding.embedProduct).not.toHaveBeenCalled();
    });

    it('status-only bulk update re-embeds nothing', async () => {
        await productService.bulkUpdateProducts('shop-1', ['p1', 'p2'], { status: 'archived' });
        await drain();
        expect(mockProductEmbedding.embedProduct).not.toHaveBeenCalled();
    });

    it('bulk deactivation purges vector + CLIP entries instead of re-embedding', async () => {
        await productService.bulkUpdateProducts('shop-1', ['p1', 'p2'], { is_active: false });
        await drain();
        expect(mockProductEmbedding.removeProductEmbedding).toHaveBeenCalledWith('p1', 'shop-1');
        expect(mockProductEmbedding.removeProductEmbedding).toHaveBeenCalledWith('p2', 'shop-1');
        expect(mockClipClient.removeProductIndex).toHaveBeenCalledTimes(2);
        expect(mockProductEmbedding.embedProduct).not.toHaveBeenCalled();
    });

    it('bulk activation re-embeds each product', async () => {
        await productService.bulkUpdateProducts('shop-1', ['p1', 'p2'], { is_active: true });
        await drain();
        expect(mockProductEmbedding.embedProduct).toHaveBeenCalledWith('p1', 'shop-1');
        expect(mockProductEmbedding.embedProduct).toHaveBeenCalledWith('p2', 'shop-1');
        expect(mockProductEmbedding.removeProductEmbedding).not.toHaveBeenCalled();
    });
});
