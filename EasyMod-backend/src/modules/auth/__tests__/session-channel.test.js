'use strict';

/**
 * M01 D-AUTH-04 (ADR-0016): per-channel session budget. Native device
 * sessions keep the ADR M-004 cap of 3; browser sessions get their own cap
 * and their own eviction pool, so a merchant opening many browsers can never
 * evict a phone (and vice versa). createSession stamps channel on the row and
 * into metadata (old code can see it), getUserSessions projects channel +
 * shopId for honest session listing.
 */

const mockTransaction = { commit: jest.fn(), rollback: jest.fn() };

jest.mock('../../../utils/database/database-setup', () => ({
    sequelize: { transaction: jest.fn(async () => mockTransaction) },
}));
jest.mock('../../../utils/redis-client', () => ({ getRedisClient: () => null }));
jest.mock('../../audit/audit.service', () => ({
    logOperation: jest.fn(async () => {}),
}));

const mockSessions = [];
jest.mock('../session.entity', () => ({
    count: jest.fn(async ({ where, transaction }) => mockSessions.filter((s) =>
        s.user_id === where.user_id
        && s.is_active === true
        && (where.channel === undefined || s.channel === where.channel)
    ).length),
    findOne: jest.fn(async ({ where, order }) => {
        const matches = mockSessions.filter((s) =>
            s.user_id === where.user_id
            && s.is_active === true
            && (where.channel === undefined || s.channel === where.channel)
        );
        return matches.sort((a, b) => new Date(a.last_activity_at) - new Date(b.last_activity_at))[0] || null;
    }),
    create: jest.fn(async (data) => {
        const row = { id: `session-${mockSessions.length + 1}`, ...data, update: jest.fn(async (d) => Object.assign(row, d)) };
        mockSessions.push(row);
        return row;
    }),
    findAll: jest.fn(async () => mockSessions.filter((s) => s.is_active === true)),
}));

const sessionService = require('../session.service');

const makeReq = (ua = 'Mozilla/5.0 (Windows NT 10.0) Chrome/130') => ({
    ip: '103.0.0.1',
    get: (h) => (h === 'User-Agent' ? ua : undefined),
    headers: {},
});

describe('M01 per-channel session budget', () => {
    beforeEach(() => {
        mockSessions.length = 0;
        jest.clearAllMocks();
        jest.requireMock('../../audit/audit.service').logOperation.mockResolvedValue(undefined);
    });

    it('stamps web rows with channel web on the column and in metadata', async () => {
        const { sessionId } = await sessionService.createSession(
            { id: 'user-1' }, 'shop-1', makeReq(), { channel: 'web' },
        );
        const row = mockSessions.find((s) => s.id === sessionId);
        expect(row.channel).toBe('web');
        expect(row.metadata.channel).toBe('web');
    });

    it('defaults to native when no channel option is passed (existing callers unchanged)', async () => {
        const { sessionId } = await sessionService.createSession({ id: 'user-2' }, 'shop-1', makeReq());
        const row = mockSessions.find((s) => s.id === sessionId);
        expect(row.channel).toBe('native');
    });

    it('web cap is 10 and evicts the oldest WEB row only', async () => {
        for (let i = 0; i < 10; i += 1) {
            await sessionService.createSession({ id: 'user-3' }, 'shop-1', makeReq(), { channel: 'web' });
        }
        // A native row exists and is the OLDEST overall — it must survive.
        await sessionService.createSession({ id: 'user-3' }, 'shop-1', makeReq(), { channel: 'native' });
        mockSessions.forEach((s) => { s.last_activity_at = new Date(Date.now() + 1000); });
        const firstWeb = mockSessions.find((s) => s.channel === 'web');
        firstWeb.last_activity_at = new Date(Date.now() - 1_000_000);

        const result = await sessionService.createSession({ id: 'user-3' }, 'shop-1', makeReq(), { channel: 'web' });

        expect(result).toBeTruthy();
        const webActive = mockSessions.filter((s) => s.channel === 'web' && s.is_active === true);
        expect(webActive).toHaveLength(10);
        expect(firstWeb.is_active).toBe(false);
        const nativeRow = mockSessions.find((s) => s.channel === 'native');
        expect(nativeRow.is_active).toBe(true);
        expect(firstWeb.metadata.deactivated_reason).toBe('max_sessions_reached');
    });

    it('native cap stays 3 and ignores web row count', async () => {
        for (let i = 0; i < 5; i += 1) {
            await sessionService.createSession({ id: 'user-4' }, 'shop-1', makeReq(), { channel: 'web' });
        }
        for (let i = 0; i < 3; i += 1) {
            await sessionService.createSession({ id: 'user-4' }, 'shop-1', makeReq(), { channel: 'native' });
        }
        await sessionService.createSession({ id: 'user-4' }, 'shop-1', makeReq(), { channel: 'native' });

        const nativeActive = mockSessions.filter((s) => s.channel === 'native' && s.is_active === true);
        expect(nativeActive).toHaveLength(3);
        const webActive = mockSessions.filter((s) => s.channel === 'web' && s.is_active === true);
        expect(webActive).toHaveLength(5);
    });

    it('getUserSessions projects channel and shopId for honest listing', async () => {
        await sessionService.createSession({ id: 'user-5' }, 'shop-9', makeReq(), { channel: 'web' });
        const [row] = await sessionService.getUserSessions('user-5');
        expect(row.channel).toBe('web');
        expect(row.shopId).toBe('shop-9');
    });
});
