'use strict';

/**
 * Knowledge authorization through the current mounted boundary:
 * /api/knowledge/faqs (GET/POST) and /api/knowledge/query are behind the real
 * authenticate middleware and reject unauthenticated callers with 401 before
 * any knowledge/FAQ/RAG read happens.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'knowledge-auth-boundary-test-secret-at-least-32';

const mockFaqFindAll = jest.fn();
const mockRagQueryData = jest.fn();
const mockUserShopFindOne = jest.fn();

jest.mock('src/utils/jwt.util', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('src/modules/auth/auth.service', () => ({ isTokenBlacklisted: jest.fn(async () => false) }));
jest.mock('src/modules/auth/session.entity', () => ({ findByPk: jest.fn(async () => null) }));
jest.mock('src/utils/active-membership', () => ({ findActiveMembership: jest.fn(async () => null) }));
jest.mock('src/utils/cache.service', () => ({
    get: jest.fn(async () => null),
    set: jest.fn(async () => undefined),
    getForShop: jest.fn(async () => null),
    setForShop: jest.fn(async () => undefined),
    del: jest.fn(async () => undefined),
}));
jest.mock('src/modules/entities', () => ({
    User: { findByPk: jest.fn(async () => null) },
    Shop: { findByPk: jest.fn(async () => null) },
    UserShop: { findOne: (...args) => mockUserShopFindOne(...args) },
    FaqResponse: { findAll: (...args) => mockFaqFindAll(...args), findOne: jest.fn(async () => null) },
    BanglishDictionary: { findAll: jest.fn(async () => []) },
    Subscription: { findOne: jest.fn(async () => null) },
    Order: { findOne: jest.fn(async () => null) },
    Conversation: { findOne: jest.fn(async () => null) },
}));
jest.mock('src/modules/analytics/knowledge-gap.entity', () => ({
    findAll: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    count: jest.fn(async () => 0),
}));
jest.mock('src/modules/rag/rag.service', () => ({
    queryData: (...args) => mockRagQueryData(...args),
}));
jest.mock('src/modules/shop/shop.service', () => ({}));
jest.mock('src/utils/shop-settings-cache', () => ({
    MERCHANT_KNOWLEDGE_CACHE_KEY: 'knowledge:merchant',
    AI_KNOWLEDGE_CACHE_KEY: 'knowledge:ai-summary',
    invalidateShopSettingsCaches: jest.fn(async () => undefined),
}));
jest.mock('src/modules/knowledge/gap-suggestions.controller', () => ({
    requireSuggestionsEnabled: (req, res, next) => next(),
    list: (req, res) => res.json({ success: true, data: [] }),
    review: (req, res) => res.json({ success: true }),
    dismiss: (req, res) => res.json({ success: true }),
    publish: (req, res) => res.json({ success: true }),
}));
jest.mock('src/middleware/shop-permission.middleware', () => ({
    requireOwner: (req, res, next) => next(),
}));
jest.mock('src/middleware/platform-admin.middleware', () => ({
    requirePlatformAdmin: () => (req, res, next) => next(),
}));

const express = require('express');
const request = require('supertest');
const knowledgeRoutes = require('src/modules/knowledge/knowledge.routes');

const buildApp = () => {
    const app = express();
    app.use(express.json());
    app.use('/api/knowledge', knowledgeRoutes);
    // Mirror the global error handler's status mapping without booting the
    // entire app graph (the routes/middleware under test are real).
    app.use((err, req, res, _next) => {
        res.status(err.statusCode || err.status || 500).json({
            success: false,
            message: err.message || 'Internal server error',
        });
    });
    return app;
};

beforeEach(() => {
    jest.clearAllMocks();
    mockFaqFindAll.mockResolvedValue([]);
    mockRagQueryData.mockResolvedValue({ success: true, results: [] });
    mockUserShopFindOne.mockResolvedValue(null);
});

describe('Knowledge API authorization boundary (real authenticate middleware)', () => {
    test('GET /api/knowledge/faqs rejects an unauthenticated caller with 401 before any FAQ read', async () => {
        const res = await request(buildApp()).get('/api/knowledge/faqs');
        expect(res.status).toBe(401);
        expect(res.body.success).toBe(false);
        expect(mockFaqFindAll).not.toHaveBeenCalled();
        expect(mockUserShopFindOne).not.toHaveBeenCalled();
    });

    test('POST /api/knowledge/faqs rejects an unauthenticated caller with 401 before any FAQ write', async () => {
        const res = await request(buildApp())
            .post('/api/knowledge/faqs')
            .send({ question: 'Synthetic question?', answer: 'Synthetic answer.' });
        expect(res.status).toBe(401);
        expect(res.body.success).toBe(false);
        expect(mockFaqFindAll).not.toHaveBeenCalled();
        expect(mockUserShopFindOne).not.toHaveBeenCalled();
    });

    test('POST /api/knowledge/query rejects an unauthenticated caller with 401 before any RAG query', async () => {
        const res = await request(buildApp())
            .post('/api/knowledge/query')
            .send({ query: 'synthetic retrieval probe' });
        expect(res.status).toBe(401);
        expect(res.body.success).toBe(false);
        expect(mockRagQueryData).not.toHaveBeenCalled();
        expect(mockUserShopFindOne).not.toHaveBeenCalled();
    });
});
