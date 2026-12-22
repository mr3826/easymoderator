'use strict';

const mockInstances = [];
const mockConfig = {
    env: 'production',
    redisUrl: 'redis://redis.internal:6379',
    redisHost: 'localhost',
    redisPort: '6379',
    redisPassword: '',
    redisSessionDb: '10',
    redisCacheDb: '11',
    redisRateLimitDb: '12',
    redisLegacyDb: '14',
    redisSseDb: '15',
};
jest.mock('ioredis', () => {
    function MockRedis(urlOrOpts, maybeOpts) {
        this.status = 'wait';
        this.on = jest.fn();
        this.quit = jest.fn(() => Promise.resolve('OK'));
        this._opts = (typeof urlOrOpts === 'string' ? maybeOpts : urlOrOpts) || {};
        mockInstances.push(this);
    }
    return MockRedis;
});

jest.mock('../config', () => ({
    get env() { return mockConfig.env; },
    get redisUrl() { return mockConfig.redisUrl; },
    get redisHost() { return mockConfig.redisHost; },
    get redisPort() { return mockConfig.redisPort; },
    get redisPassword() { return mockConfig.redisPassword; },
    get redisSessionDb() { return mockConfig.redisSessionDb; },
    get redisCacheDb() { return mockConfig.redisCacheDb; },
    get redisRateLimitDb() { return mockConfig.redisRateLimitDb; },
    get redisLegacyDb() { return mockConfig.redisLegacyDb; },
    get redisSseDb() { return mockConfig.redisSseDb; },
}));

const ORIGINAL_REDIS_URL = process.env.REDIS_URL;

describe('Redis DB binding configuration', () => {
    beforeAll(() => {
        // config/redis.js checks process.env.REDIS_URL directly for hasRedisConfig;
        // pin it so this file does not depend on another suite's env leakage.
        process.env.REDIS_URL = 'redis://redis.internal:6379';
    });

    afterAll(() => {
        if (ORIGINAL_REDIS_URL === undefined) delete process.env.REDIS_URL;
        else process.env.REDIS_URL = ORIGINAL_REDIS_URL;
    });

    beforeEach(() => {
        jest.resetModules();
        mockInstances.length = 0;
    });

    afterEach(() => {
        delete process.env.REDIS_QUEUE_DB;
    });

    test('config/redis.js uses REDIS_LEGACY_DB and REDIS_SSE_DB instead of hardcoded DBs', () => {
        require('../redis');
        expect(mockInstances.map((client) => client._opts.db)).toEqual([10, 11, 12, 14, 15, 15]);
    });

    test('config/redis.js defaults stay byte-identical when the new env vars are unset', () => {
        mockConfig.redisSessionDb = '0';
        mockConfig.redisCacheDb = '1';
        mockConfig.redisRateLimitDb = '2';
        mockConfig.redisLegacyDb = '0';
        mockConfig.redisSseDb = '3';
        require('../redis');
        expect(mockInstances.map((client) => client._opts.db)).toEqual([0, 1, 2, 0, 3, 3]);
    });

    test.each([
        [undefined, 3],
        ['0', 0],
        ['13', 13],
        ['not-a-number', 3],
        ['-1', 3],
    ])('message-queue uses REDIS_QUEUE_DB=%s as DB %s', (value, expected) => {
        if (value === undefined) delete process.env.REDIS_QUEUE_DB;
        else process.env.REDIS_QUEUE_DB = value;
        // Explicit .js suffix bypasses the unit lane's message-queue stub mapper
        // so the real connection builder is exercised without opening Redis.
        const queueModule = require('../../jobs/message-queue.js');
        expect(queueModule.connection.db).toBe(expected);
    });
});
