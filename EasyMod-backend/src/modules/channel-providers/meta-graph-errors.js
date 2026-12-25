'use strict';

/**
 * Sanitized classification for read-only Meta Graph failures. Centralised so
 * every reader (history import, recovery flows) maps provider errors to the
 * same merchant-facing reconnect guidance without leaking raw Graph messages.
 */

const PERMISSION_CODES = new Set([10, 200, 294]);
const TOKEN_INVALID_CODES = new Set([190, 463]);
const TOKEN_INVALID_SUBCODES = new Set([458, 460, 462, 463, 464, 467]);
const TRANSIENT_GRAPH_CODES = new Set([1, 2, 4, 17]);
const TRANSIENT_NETWORK_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN']);

function extractMetaGraphError(err) {
    const graphError = err?.response?.data?.error || {};
    const metaCode = Number.isInteger(Number(graphError.code)) && graphError.code !== null && graphError.code !== ''
        ? Number(graphError.code)
        : null;
    const metaSubcode = Number.isInteger(Number(graphError.error_subcode))
        && graphError.error_subcode !== null
        && graphError.error_subcode !== ''
        ? Number(graphError.error_subcode)
        : null;
    const httpStatus = Number.isInteger(Number(err?.response?.status)) && err?.response?.status
        ? Number(err.response.status)
        : null;
    const networkCode = typeof err?.code === 'string' ? err.code : null;
    const isTransient = graphError.is_transient === true
        || httpStatus === 429
        || (httpStatus !== null && httpStatus >= 500)
        || (metaCode !== null && TRANSIENT_GRAPH_CODES.has(metaCode))
        || (networkCode !== null && TRANSIENT_NETWORK_CODES.has(networkCode));
    return { metaCode, metaSubcode, httpStatus, networkCode, isTransient };
}

/**
 * @returns {'token_invalid'|'permission'|'transient'|'unavailable'}
 */
function classifyMetaGraphError(err) {
    const info = extractMetaGraphError(err);
    if ((info.metaCode !== null && TOKEN_INVALID_CODES.has(info.metaCode))
        || (info.metaSubcode !== null && TOKEN_INVALID_SUBCODES.has(info.metaSubcode))) {
        return 'token_invalid';
    }
    if ((info.metaCode !== null && PERMISSION_CODES.has(info.metaCode)) || info.httpStatus === 403) {
        return 'permission';
    }
    if (info.isTransient) return 'transient';
    return 'unavailable';
}

module.exports = {
    PERMISSION_CODES,
    TOKEN_INVALID_CODES,
    TOKEN_INVALID_SUBCODES,
    TRANSIENT_GRAPH_CODES,
    TRANSIENT_NETWORK_CODES,
    extractMetaGraphError,
    classifyMetaGraphError,
};
