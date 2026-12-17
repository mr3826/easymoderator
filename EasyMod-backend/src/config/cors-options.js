'use strict';

const { AppError } = require('../utils/AppError');

const PUBLIC_CROSS_ORIGIN_PATHS = new Set([
    '/api/public/live-stats',
    '/api/public/commercial-contract',
    '/api/subscription/plans',
    '/api/public/addons',
    '/api/analytics/funnel',
    '/api/partner/apply',
]);

function buildCorsOptions(req, config) {
    const isPublicSurface = PUBLIC_CROSS_ORIGIN_PATHS.has(req.path);
    const routeOrigins = isPublicSurface
        ? [config.origins.marketing, config.origins.app]
        : (config.corsOrigins || []);

    return {
        origin(origin, callback) {
            if (!origin || routeOrigins.includes(origin)) return callback(null, true);
            // A denied origin is a policy decision, not a server fault. A bare
            // Error reached globalErrorHandler as a 500, so every stale
            // apex-origin tab and every drive-by scanner booked a server error
            // in Sentry and logged at error level. 403 keeps the same refusal
            // (cors still emits no ACAO, and the route never runs) while
            // logging as a client error.
            return callback(new AppError('Not allowed by CORS', 403, 'CORS_ORIGIN_DENIED'));
        },
        credentials: !isPublicSurface,
        // M08 review M-6: the export's truncation flag and download filename
        // ride custom headers. Cross-origin with credentials:true, browsers
        // hide non-simple response headers unless exposed — without this the
        // merchant sees "Export downloaded" even when the 5000-row cap cut the
        // data short, silently defeating ORD-16's honest-scope requirement.
        exposedHeaders: ['X-Export-Truncated', 'Content-Disposition'],
    };
}

module.exports = { buildCorsOptions, PUBLIC_CROSS_ORIGIN_PATHS };
