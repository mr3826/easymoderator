'use strict';

jest.mock('../../middleware/auth.middleware', () => ({ authenticate: (_req, _res, next) => next() }));
jest.mock('../../middleware/shop-access.middleware', () => ({ verifyShopAccess: (_req, _res, next) => next() }));
jest.mock('../../middleware/shop-permission.middleware', () => ({ requireOwner: (_req, _res, next) => next() }));
jest.mock('../helpers', () => ({ validate: () => (_req, _res, next) => next() }));

const express = require('express');
const request = require('supertest');
const routes = require('./storefront.routes');
const service = require('./storefront.service');

describe('Storefront route contract', () => {
    test('exports merchant management and public storefront endpoints', () => {
        expect(routes.routeContract).toEqual([
            'GET /manage',
            'POST /manage',
            'PATCH /manage',
            'PUT /manage/settings',
            'PUT /manage/products',
            'POST /manage/publish',
            'POST /manage/unpublish',
            'POST /manage/handoff-refs',
            'GET /manage/stats',
            'GET /public/receipt/:token',
            'GET /public/:slug',
            'GET /public/:slug/products',
            'POST /public/:slug/quote',
            'POST /public/:slug/events',
            'GET /public/:slug/handoff',
            'GET /public/:slug/handoff/:code',
            'POST /public/:slug/checkout',
            'GET /public/:slug/checkout-status/:key',
        ]);
    });

    test('allows root route registration to inject the shared fail-closed gate', () => {
        const assertStorefrontEnabled = jest.fn().mockResolvedValue(true);
        const router = routes.createStorefrontRouter({ assertStorefrontEnabled });

        expect(router.stack.some((layer) => layer.route?.path === '/manage')).toBe(true);
        expect(assertStorefrontEnabled).not.toHaveBeenCalled();
    });

    test('fails closed with 404 (not 500) on unknown public slug through real rate limiters', async () => {
        const spy = jest.spyOn(service, 'getPublicStorefrontRecord').mockResolvedValueOnce(null);
        const app = express();
        app.use('/api/storefront', routes);
        app.use((err, _req, res, _next) => {
            res.status(err.status || err.statusCode || 500).json({ success: false, code: err.code || 'INTERNAL_ERROR', message: err.message });
        });

        try {
            const res = await request(app).get('/api/storefront/public/nonexistent-r0-probe');
            expect(res.status).toBe(404);
            expect(res.body.code).toBe('STOREFRONT_NOT_FOUND');
        } finally {
            spy.mockRestore();
        }
    });

    test('receipt lookup resolves by token before the slug family and never leaks other errors as 200', async () => {
        const spy = jest.spyOn(service, 'getReceipt').mockRejectedValueOnce(
            Object.assign(new Error('nope'), { status: 404, code: 'RECEIPT_NOT_FOUND' }),
        );
        const app = express();
        app.use('/api/storefront', routes);
        app.use((err, _req, res, _next) => {
            res.status(err.status || err.statusCode || 500).json({ success: false, code: err.code || 'INTERNAL_ERROR', message: err.message });
        });

        try {
            const res = await request(app).get('/api/storefront/public/receipt/abcdefghijklmnop-qrstuvwxyz0123456789');
            expect(res.status).toBe(404);
            expect(res.body.code).toBe('RECEIPT_NOT_FOUND');
            expect(spy).toHaveBeenCalledWith('abcdefghijklmnop-qrstuvwxyz0123456789');
        } finally {
            spy.mockRestore();
        }
    });
});
