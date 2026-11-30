/**
 * PE-12a — end-to-end write-path proof for product aliases + name_bn.
 *
 * Mock style follows product.api.test.js (real validator/middleware/controller/
 * service, stubbed entities) with one upgrade: Product.create/update write into
 * a shared row store that Product.findOne reads back, so each assertion is a
 * true create -> persisted -> GET round trip through the exact JSON storage
 * shape the entity defines (aliases: JSON array of strings).
 */

'use strict';

// ── In-memory Redis ───────────────────────────────────────────────────────────
const redisStore = {};
jest.mock('../../../utils/redis-client', () => ({
    get: jest.fn(async (k) => redisStore[k] ?? null),
    set: jest.fn(async (k, v) => { redisStore[k] = v; }),
    del: jest.fn(async (k) => { delete redisStore[k]; }),
    setex: jest.fn(async (k, _ttl, v) => { redisStore[k] = v; }),
}));

jest.mock('../../../utils/structured-logger', () => ({
    createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() })
}));

// ── Row-backed entity mock (the persistence stand-in) ────────────────────────
// `mock`-prefixed store so the hoisted jest.mock factory may reference it.
const MOCK_CREATED_ID = '70000000-0000-4000-8000-000000000001';
const mockRowStore = { row: null };

jest.mock('../../entities', () => {
    const toRow = () => {
        if (!mockRowStore.row) return null;
        return {
            ...mockRowStore.row,
            update: async (changes) => {
                mockRowStore.row = { ...mockRowStore.row, ...changes };
                return true;
            },
            increment: async () => true,
            toJSON: () => ({ ...mockRowStore.row }),
        };
    };
    return {
        Product: {
            findAll: jest.fn(async () => (mockRowStore.row ? [toRow()] : [])),
            findOne: jest.fn(async () => toRow()),
            findByPk: jest.fn(async () => toRow()),
            create: jest.fn(async (data) => {
                mockRowStore.row = { id: MOCK_CREATED_ID, ...data };
                return { id: MOCK_CREATED_ID, name: data.name };
            }),
            destroy: jest.fn(),
        },
        ProductVariant: { findAll: jest.fn(async () => []), create: jest.fn(), destroy: jest.fn() },
        Category: { findOne: jest.fn(async () => ({ id: 'cat-1', shop_id: 'shop-1' })) },
        Shop: { findByPk: jest.fn(async () => ({ id: 'shop-1' })) },
        UserShop: {
            findOne: jest.fn(async () => ({ user_id: 'user-1', shop_id: 'shop-1', role: 'owner', is_active: true })),
        },
    };
});

jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: {
        transaction: jest.fn(async (cb) => {
            const t = { commit: jest.fn(), rollback: jest.fn() };
            if (typeof cb === 'function') return cb(t);
            return t;
        }),
    },
}));

jest.mock('sequelize', () => ({
    Op: { lt: Symbol('lt'), like: Symbol('like'), or: Symbol('or'), gt: Symbol('gt'), iLike: Symbol('iLike'), in: Symbol('in') }
}));

jest.mock('../../subscription/subscription.service', () => ({
    trackUsage: jest.fn().mockResolvedValue(true),
    checkLimit: jest.fn().mockResolvedValue({ allowed: true }),
}));

jest.mock('../product-ai.service', () => ({
    queueProductProcessing: jest.fn().mockResolvedValue(true),
    extractProductsFromText: jest.fn().mockResolvedValue([]),
}));

jest.mock('../product-embedding.service', () => ({
    embedProduct: jest.fn().mockResolvedValue(true),
    removeProductEmbedding: jest.fn().mockResolvedValue(true),
}));

jest.mock('../clip-client.service', () => ({
    removeProductIndex: jest.fn().mockResolvedValue(true),
}));

jest.mock('../product-search.service', () => ({
    searchProducts: jest.fn().mockResolvedValue([]),
}));

jest.mock('../product-upsell.service', () => ({
    getUpsells: jest.fn().mockResolvedValue([]),
    getUpsellsForCart: jest.fn().mockResolvedValue([]),
}));

jest.mock('../stock-status-guard.service', () => ({
    invalidateStock: jest.fn().mockResolvedValue(true),
}));

// ── Auth middleware ───────────────────────────────────────────────────────────
jest.mock('../../../middleware/auth.middleware', () => ({
    authenticate: (req, _res, next) => {
        const auth = req.headers.authorization || '';
        if (!auth.startsWith('Bearer ')) {
            return _res.status(401).json({ success: false, error: 'Unauthorized' });
        }
        req.user = { userId: 'user-1', shopId: 'shop-1' };
        next();
    },
}));

const request = require('supertest');
const express = require('express');

let app;
beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/product', require('src/modules/product/product.routes'));
    app.use((err, _req, res, _next) => {
        res.status(err.status || 500).json({
            success: false,
            error: { code: err.code || 'INTERNAL_ERROR', message: err.message },
        });
    });
});

beforeEach(() => {
    mockRowStore.row = null;
    jest.clearAllMocks();
});

const auth = () => ({ Authorization: 'Bearer test-token' });
const CREATED_ID = MOCK_CREATED_ID;

describe('POST /api/product — aliases + name_bn persist through validation', () => {
    it('create -> persisted -> GET round trip, validator-normalized (trim + case-insensitive dedup)', async () => {
        const res = await request(app)
            .post('/api/product')
            .set(auth())
            .send({
                name: 'Cotton Saree',
                price: 1200,
                images: [],
                name_bn: '  সুতি শাড়ি  ',
                aliases: [' শাড়ি ', 'শাড়ি', 'Shari', 'SHARI', 'saree', 'SAREE '],
            });

        expect(res.status).toBe(201);
        expect(res.body.success).toBe(true);
        // create payload actually carries the normalized values
        expect(res.body.data.name_bn).toBe('সুতি শাড়ি');
        expect(res.body.data.aliases).toEqual(['শাড়ি', 'Shari', 'saree']);

        const { Product } = require('../../entities');
        expect(Product.create).toHaveBeenCalledWith(
            expect.objectContaining({
                shop_id: 'shop-1',
                name_bn: 'সুতি শাড়ি',
                aliases: ['শাড়ি', 'Shari', 'saree'],
            }),
            expect.anything(),
        );

        const fetched = await request(app)
            .get(`/api/product/${CREATED_ID}`)
            .set(auth());
        expect(fetched.status).toBe(200);
        expect(fetched.body.data.name_bn).toBe('সুতি শাড়ি');
        expect(fetched.body.data.aliases).toEqual(['শাড়ি', 'Shari', 'saree']);
    });

    it('omitting the fields does not inject or clear them (absence, not overwrite)', async () => {
        const res = await request(app)
            .post('/api/product')
            .set(auth())
            .send({ name: 'Plain Kurta', price: 900 });

        expect(res.status).toBe(201);
        const { Product } = require('../../entities');
        const createdData = Product.create.mock.calls[0][0];
        expect('aliases' in createdData).toBe(false);
        expect('name_bn' in createdData).toBe(false);
    });

    it('malformed aliases are rejected with 400 VALIDATION_ERROR, never silently stripped', async () => {
        const res = await request(app)
            .post('/api/product')
            .set(auth())
            .send({ name: 'Bad Aliases', price: 100, aliases: ['shari', 42] });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        const { Product } = require('../../entities');
        expect(Product.create).not.toHaveBeenCalled();
    });

    it('over-long name_bn is rejected on create', async () => {
        const res = await request(app)
            .post('/api/product')
            .set(auth())
            .send({ name: 'Long Bangla', price: 100, name_bn: 'ন'.repeat(501) });

        expect(res.status).toBe(400);
    });
});

describe('PATCH /api/product/:id — updates persist aliases + name_bn', () => {
    async function seed() {
        await request(app)
            .post('/api/product')
            .set(auth())
            .send({
                name: 'Cotton Saree',
                price: 1200,
                images: [],
                name_bn: 'শাড়ি',
                aliases: ['saree', 'Shari'],
            });
    }

    it('update -> persisted -> GET round trip', async () => {
        await seed();
        const { Product } = require('../../entities');
        Product.create.mockClear();

        const res = await request(app)
            .patch(`/api/product/${CREATED_ID}`)
            .set(auth())
            .send({ name_bn: '  পাঞ্জাবি ', aliases: [' Panjabi ', 'PANJABI', 'পাঞ্জাবি'] });

        expect(res.status).toBe(200);
        expect(res.body.data.name_bn).toBe('পাঞ্জাবি');
        expect(res.body.data.aliases).toEqual(['Panjabi', 'পাঞ্জাবি']);

        const fetched = await request(app)
            .get(`/api/product/${CREATED_ID}`)
            .set(auth());
        expect(fetched.body.data.name_bn).toBe('পাঞ্জাবি');
        expect(fetched.body.data.aliases).toEqual(['Panjabi', 'পাঞ্জাবি']);
    });

    it('aliases: null clears to an empty array (NOT NULL JSONB column)', async () => {
        await seed();
        const { Product } = require('../../entities');
        Product.create.mockClear();

        const res = await request(app)
            .patch(`/api/product/${CREATED_ID}`)
            .set(auth())
            .send({ aliases: null });

        expect(res.status).toBe(200);
        expect(res.body.data.aliases).toEqual([]);
        const fetched = await request(app)
            .get(`/api/product/${CREATED_ID}`)
            .set(auth());
        expect(fetched.body.data.aliases).toEqual([]);
    });

    it('malformed alias entries are rejected on update too', async () => {
        await seed();
        const res = await request(app)
            .patch(`/api/product/${CREATED_ID}`)
            .set(auth())
            .send({ aliases: 'shari, পাঞ্জাবি' });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });
});
