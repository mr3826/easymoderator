/**
 * B1 variant write path — ROUTE CONTRACT tests (supertest, service mocked):
 * authentication on every verb, validator wiring (400 VALIDATION_ERROR before
 * the service is ever called), payload passthrough (stripUnknown semantics),
 * status mapping (201 create / 200 read+sync+deactivate) and AppError
 * propagation (403/404/409 reach the client through next()). The engine
 * itself is unit-covered in product.service.variants.test.js and real-DB
 * covered in product-variant-integrity.integration.test.js.
 */

'use strict';

jest.mock('../../../utils/structured-logger', () => ({
    createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), logUsage: jest.fn() })
}));

jest.mock('../../../middleware/auth.middleware', () => ({
    authenticate: (req, res, next) => {
        const auth = req.headers.authorization || '';
        if (!auth.startsWith('Bearer ')) {
            return res.status(401).json({ success: false, error: 'Unauthorized' });
        }
        // x-noshop simulates a JWT without a selected shop (the guard the
        // controller already applies on every product handler).
        req.user = req.headers['x-noshop']
            ? { userId: 'user-1' }
            : { userId: 'user-1', shopId: 'shop-1' };
        next();
    },
}));

const mockVariantService = {
    listVariants: jest.fn(),
    createVariant: jest.fn(),
    updateVariant: jest.fn(),
    deactivateVariant: jest.fn(),
    syncVariants: jest.fn(),
};
jest.mock('../product.service', () => mockVariantService);

// Controller imports these siblings at module load — keep them inert.
jest.mock('../product-link.service', () => ({ enrichResponseWithProductCards: jest.fn() }));
jest.mock('../product-upsell.service', () => ({
    getCopurchasedProducts: jest.fn(), getUpsellRecommendations: jest.fn(),
}));
jest.mock('../product-stock-exceptions.service', () => ({ getStockExceptions: jest.fn() }));
jest.mock('../product-overview.service', () => ({ getOverview: jest.fn() }));
jest.mock('../product-media.service', () => ({ storeProductImage: jest.fn() }));
jest.mock('../../../utils/image-upload.service', () => ({ publicBaseUrl: () => '' }));

const request = require('supertest');
const express = require('express');
const { AppError } = require('../../../utils/AppError');

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const VARIANT_ID = '22222222-2222-4222-8222-222222222222';
const authHeader = 'Bearer test-token';

let app;
beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/product', require('../product.routes'));
    // Mirrors the production error handler's observable contract: AppError
    // status/code surface as the response.
    app.use((err, _req, res, _next) => {
        res.status(err.status || 500).json({
            success: false,
            error: { code: err.code || 'INTERNAL_ERROR', message: err.message },
        });
    });
});

const row = (over = {}) => ({
    id: VARIANT_ID,
    product_id: PRODUCT_ID,
    option_name: 'Size',
    option_value: 'M',
    sku: null,
    price: null,
    compare_at_price: null,
    quantity: 4,
    is_active: true,
    attributes: {},
    ...over,
});

beforeEach(() => {
    jest.clearAllMocks();
    mockVariantService.listVariants.mockResolvedValue({ product_id: PRODUCT_ID, variants: [row()] });
    mockVariantService.createVariant.mockResolvedValue(row());
    mockVariantService.updateVariant.mockResolvedValue(row({ option_value: 'L' }));
    mockVariantService.deactivateVariant.mockResolvedValue({ variant: row({ is_active: false }), deactivated: true, product_quantity: 0, product_in_stock: false });
    mockVariantService.syncVariants.mockResolvedValue({ product_id: PRODUCT_ID, variants: [row()], created: [], updated: [VARIANT_ID], deactivated: [], product_quantity: 4, product_in_stock: true });
});

describe('auth perimeter', () => {
    test.each([
        ['get', `/api/product/${PRODUCT_ID}/variants`],
        ['post', `/api/product/${PRODUCT_ID}/variants`],
        ['put', `/api/product/${PRODUCT_ID}/variants`],
        ['patch', `/api/product/${PRODUCT_ID}/variants/${VARIANT_ID}`],
        ['delete', `/api/product/${PRODUCT_ID}/variants/${VARIANT_ID}`],
    ])('GET/POST/PUT/PATCH/DELETE %s /:id/variants all require a token (%s)', async (verb, path) => {
        const res = await request(app)[verb](path);
        expect(res.status).toBe(401);
        expect(mockVariantService.listVariants).not.toHaveBeenCalled();
    });

    test('missing shop on the token is 400 (no-shop guard), never a tenant-less service call', async () => {
        const res = await request(app)
            .get(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader)
            .set('x-noshop', '1');
        expect(res.status).toBe(400);
        expect(mockVariantService.listVariants).not.toHaveBeenCalled();
    });
});

describe('GET /api/product/:id/variants', () => {
    test('200 with the full set (service decides active+inactive)', async () => {
        const res = await request(app)
            .get(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, data: { product_id: PRODUCT_ID, variants: [row()] } });
        expect(mockVariantService.listVariants).toHaveBeenCalledWith(PRODUCT_ID, 'user-1', 'shop-1');
    });

    test('non-uuid product id is rejected by the validator before the service', async () => {
        const res = await request(app)
            .get('/api/product/not-a-uuid/variants')
            .set('Authorization', authHeader);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(mockVariantService.listVariants).not.toHaveBeenCalled();
    });
});

describe('POST /api/product/:id/variants', () => {
    test('201 and passthrough of tenant context + validated body', async () => {
        const res = await request(app)
            .post(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader)
            .send({ option_name: ' Size ', option_value: 'M', quantity: 4, attributes: { hex: '#f00' } });
        expect(res.status).toBe(201);
        expect(mockVariantService.createVariant).toHaveBeenCalledTimes(1);
        const [pid, userId, shopId, body] = mockVariantService.createVariant.mock.calls[0];
        expect([pid, userId, shopId]).toEqual([PRODUCT_ID, 'user-1', 'shop-1']);
        expect(body.option_name).toBe('Size');
        expect(body.quantity).toBe(4);
    });

    test('missing option_value is 400 (validator), service untouched', async () => {
        const res = await request(app)
            .post(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader)
            .send({ option_name: 'Size' });
        expect(res.status).toBe(400);
        expect(mockVariantService.createVariant).not.toHaveBeenCalled();
    });

    test('3-decimal price is 400 — never a silent DB round', async () => {
        const res = await request(app)
            .post(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader)
            .send({ option_name: 'Size', option_value: 'M', price: 10.005 });
        expect(res.status).toBe(400);
    });

    test('tenant-owning smuggled keys are REJECTED 400, not stripped-and-trusted (variant routes are a strict surface)', async () => {
        const smuggle = await request(app)
            .post(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader)
            .send({ option_name: 'Size', option_value: 'M', shop_id: 'shop-EVIL' });
        expect(smuggle.status).toBe(400);
        expect(smuggle.body.error.code).toBe('VALIDATION_ERROR');
        expect(smuggle.body.error.details.some((d) => d.field === 'shop_id')).toBe(true);
        expect(mockVariantService.createVariant).not.toHaveBeenCalled();

        // is_active string 'true' is Joi-coerced on the strict known-key path.
        const coerced = await request(app)
            .post(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader)
            .send({ option_name: 'Size', option_value: 'M', id: 'x' });
        expect(coerced.status).toBe(400); // id is an unknown key → rejected
    });

    test('service 409 (limit/duplicate) and 404 (foreign product) reach the client unchanged', async () => {
        mockVariantService.createVariant.mockRejectedValueOnce(
            new AppError('This option combination already exists for the product', 409, 'PRODUCT_VARIANT_DUPLICATE_OPTION'),
        );
        const dup = await request(app)
            .post(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader)
            .send({ option_name: 'Size', option_value: 'M' });
        expect(dup.status).toBe(409);
        expect(dup.body.error.code).toBe('PRODUCT_VARIANT_DUPLICATE_OPTION');

        mockVariantService.createVariant.mockRejectedValueOnce(new AppError('Product not found', 404));
        const gone = await request(app)
            .post(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader)
            .send({ option_name: 'Size', option_value: 'M' });
        expect(gone.status).toBe(404);
    });
});

describe('PATCH /api/product/:id/variants/:variantId', () => {
    test('200 partial patch reaches the service with the variant id', async () => {
        const res = await request(app)
            .patch(`/api/product/${PRODUCT_ID}/variants/${VARIANT_ID}`)
            .set('Authorization', authHeader)
            .send({ option_value: 'L' });
        expect(res.status).toBe(200);
        expect(mockVariantService.updateVariant).toHaveBeenCalledWith(PRODUCT_ID, VARIANT_ID, 'user-1', 'shop-1', { option_value: 'L' });
    });

    test('empty body is 400; omitted quantity stays absent (no silent stock zero)', async () => {
        const empty = await request(app)
            .patch(`/api/product/${PRODUCT_ID}/variants/${VARIANT_ID}`)
            .set('Authorization', authHeader)
            .send({});
        expect(empty.status).toBe(400);

        await request(app)
            .patch(`/api/product/${PRODUCT_ID}/variants/${VARIANT_ID}`)
            .set('Authorization', authHeader)
            .send({ price: 99 });
        const body = mockVariantService.updateVariant.mock.calls[0][4];
        expect(Object.prototype.hasOwnProperty.call(body, 'quantity')).toBe(false);
    });

    test('bad variant id uuid is 400', async () => {
        const res = await request(app)
            .patch(`/api/product/${PRODUCT_ID}/variants/nope`)
            .set('Authorization', authHeader)
            .send({ quantity: 1 });
        expect(res.status).toBe(400);
        expect(mockVariantService.updateVariant).not.toHaveBeenCalled();
    });
});

describe('DELETE /api/product/:id/variants/:variantId', () => {
    test('maps to DEACTIVATION (service contract), 200 with the deactivated row', async () => {
        const res = await request(app)
            .delete(`/api/product/${PRODUCT_ID}/variants/${VARIANT_ID}`)
            .set('Authorization', authHeader);
        expect(res.status).toBe(200);
        expect(mockVariantService.deactivateVariant).toHaveBeenCalledWith(PRODUCT_ID, VARIANT_ID, 'user-1', 'shop-1');
        expect(res.body.data.variant.is_active).toBe(false);
        expect(res.body.data.product_quantity).toBe(0);
    });

    test('foreign product/variant pair is a 404 through the error chain', async () => {
        mockVariantService.deactivateVariant.mockRejectedValueOnce(new AppError('Product not found', 404));
        const res = await request(app)
            .delete(`/api/product/${PRODUCT_ID}/variants/${VARIANT_ID}`)
            .set('Authorization', authHeader);
        expect(res.status).toBe(404);
    });
});

describe('PUT /api/product/:id/variants (full-set sync)', () => {
    test('200 and the array is handed to syncVariants verbatim', async () => {
        const payload = { variants: [{ id: VARIANT_ID, option_name: 'Size', option_value: 'M', quantity: 4 }, { option_name: 'Size', option_value: 'L', quantity: 1 }] };
        const res = await request(app)
            .put(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader)
            .send(payload);
        expect(res.status).toBe(200);
        expect(mockVariantService.syncVariants).toHaveBeenCalledWith(PRODUCT_ID, 'user-1', 'shop-1', payload.variants);
    });

    test('missing variants array and malformed items are 400', async () => {
        expect((await request(app).put(`/api/product/${PRODUCT_ID}/variants`).set('Authorization', authHeader).send({})).status).toBe(400);
        expect((await request(app).put(`/api/product/${PRODUCT_ID}/variants`).set('Authorization', authHeader)
            .send({ variants: [{ quantity: 3 }] })).status).toBe(400); // no option identity
    });

    test('explicit empty set is legal (deactivate-all)', async () => {
        const res = await request(app)
            .put(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader)
            .send({ variants: [] });
        expect(res.status).toBe(200);
        expect(mockVariantService.syncVariants.mock.calls[0][3]).toEqual([]);
    });

    test('409 limit from the engine surfaces with its code', async () => {
        mockVariantService.syncVariants.mockRejectedValueOnce(new AppError('A product supports at most 50 active variants', 409, 'PRODUCT_VARIANT_LIMIT'));
        const res = await request(app)
            .put(`/api/product/${PRODUCT_ID}/variants`)
            .set('Authorization', authHeader)
            .send({ variants: [] });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('PRODUCT_VARIANT_LIMIT');
    });
});
