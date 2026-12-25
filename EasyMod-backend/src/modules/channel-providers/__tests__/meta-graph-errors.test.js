'use strict';

const {
    classifyMetaGraphError,
    extractMetaGraphError,
} = require('../meta-graph-errors');

const graphErr = (code, options = {}) => ({
    response: {
        status: options.status ?? 400,
        data: { error: { code, error_subcode: options.subcode, message: options.message || 'raw provider message' } },
    },
    ...(options.networkCode ? { code: options.networkCode } : {}),
});

describe('classifyMetaGraphError', () => {
    test.each([10, 200, 294])('maps Graph permission code %s to permission', (code) => {
        expect(classifyMetaGraphError(graphErr(code))).toBe('permission');
        expect(classifyMetaGraphError(graphErr(code, { status: 403 }))).toBe('permission');
    });

    test.each([190, 463])('maps Graph token code %s to token_invalid', (code) => {
        expect(classifyMetaGraphError(graphErr(code))).toBe('token_invalid');
    });

    test('maps token subcodes on other codes to token_invalid', () => {
        expect(classifyMetaGraphError(graphErr(100, { subcode: 463 }))).toBe('token_invalid');
        expect(classifyMetaGraphError(graphErr(100, { subcode: 460 }))).toBe('token_invalid');
    });

    test('treats HTTP 403 without a known code as permission', () => {
        expect(classifyMetaGraphError({ response: { status: 403, data: {} } })).toBe('permission');
    });

    test.each([
        { status: 429, code: 4 },
        { status: 500, code: 1 },
        { status: 502, code: 2 },
        { status: 503, code: 17 },
    ])('treats %o as transient', (input) => {
        expect(classifyMetaGraphError(graphErr(input.code, { status: input.status }))).toBe('transient');
    });

    test('treats network errors as transient', () => {
        expect(classifyMetaGraphError({ code: 'ETIMEDOUT' })).toBe('transient');
        expect(classifyMetaGraphError({ code: 'ECONNRESET' })).toBe('transient');
    });

    test('falls back to unavailable for unknown errors', () => {
        expect(classifyMetaGraphError(graphErr(100, { status: 400 }))).toBe('unavailable');
        expect(classifyMetaGraphError(new Error('boom'))).toBe('unavailable');
    });

    test('extractMetaGraphError returns only sanitized fields', () => {
        const info = extractMetaGraphError(graphErr(10, { status: 400, subcode: 200 }));
        expect(info).toEqual({
            metaCode: 10,
            metaSubcode: 200,
            httpStatus: 400,
            networkCode: null,
            isTransient: false,
        });
        expect(JSON.stringify(info)).not.toContain('raw provider message');
    });
});
