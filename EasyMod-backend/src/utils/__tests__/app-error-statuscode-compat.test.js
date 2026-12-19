'use strict';

/**
 * M06 R8/T10 — typed 409 DRAFT_SUPERSEDED must survive BOTH error surfaces:
 * the global Express handler (AppError.code) and legacy controller-local
 * catches that read `error.statusCode` (conversation.controller update/bulk
 * handlers, customer-notes/tags, order-session controller). The global
 * statusCode alias on AppError is justified by those real call sites; global
 * error exposure (plain Error → INTERNAL_ERROR) must NOT change.
 */

process.env.NODE_ENV = 'test';

const { AppError, globalErrorHandler } = require('../AppError');

const makeRes = () => {
    const res = { status: jest.fn(() => res), json: jest.fn() };
    return res;
};
const makeReq = () => ({ requestId: 'req-m06', headers: {}, originalUrl: '/api/conversation/conv-1/drafts/approve', method: 'POST', ip: '127.0.0.1' });

describe('M06 R8 — AppError statusCode alias compatibility', () => {
    test('AppError carries status, statusCode and code', () => {
        const err = new AppError('superseded', 409, 'DRAFT_SUPERSEDED');
        expect(err.status).toBe(409);
        expect(err.statusCode).toBe(409);
        expect(err.code).toBe('DRAFT_SUPERSEDED');
        expect(err instanceof AppError).toBe(true);
    });

    test('globalErrorHandler returns 409 with the typed machine code', () => {
        const res = makeRes();
        globalErrorHandler(new AppError('superseded', 409, 'DRAFT_SUPERSEDED'), makeReq(), res, jest.fn());
        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'DRAFT_SUPERSEDED', success: false }));
    });

    test('legacy controller-local catch semantics resolve 409 from the alias', () => {
        const error = new AppError('takeover conflict', 409, 'HUMAN_TAKEOVER_CONFLICT');
        // conversation.controller.js: const statusCode = error.statusCode || 500;
        const statusCode = error.statusCode || 500;
        expect(statusCode).toBe(409);
        expect(error.code).toBe('HUMAN_TAKEOVER_CONFLICT');
    });

    test('plain Error exposure is unchanged: non-AppError stays INTERNAL_ERROR', () => {
        const plain = new Error('legacy plain');
        plain.statusCode = 409;
        plain.code = 'DRAFT_SUPERSEDED';
        const res = makeRes();
        globalErrorHandler(plain, makeReq(), res, jest.fn());
        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'INTERNAL_ERROR' }));
    });

    test('other typed errors keep their own status/code through the handler', () => {
        const res = makeRes();
        globalErrorHandler(new AppError('gone', 404, 'CONVERSATION_NOT_FOUND'), makeReq(), res, jest.fn());
        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'CONVERSATION_NOT_FOUND' }));
    });
});
