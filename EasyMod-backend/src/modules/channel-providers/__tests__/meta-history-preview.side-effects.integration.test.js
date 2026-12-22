'use strict';

/**
 * M2-06 + T-11 — read-only history preview against disposable PostgreSQL and
 * Redis plus the real HTTP route.
 *
 * Proves:
 *   - two previews through the real service/provider leave EVERY public table
 *     count, the channel ciphertext/verification fields, customer rows and the
 *     BullMQ job counts unchanged;
 *   - one Graph conversation + messages read is the only outbound transport;
 *   - the HTTP route returns 404 for another shop's channel before any provider
 *     call (T-11) and returns a redacted DTO for the owning shop.
 *
 * Graph transport is jest-mocked; database and Redis are the disposable
 * integration stack from docker-compose.test.yml.
 */

process.env.NODE_ENV = 'test';
process.env.META_APP_ID = 'integration-history-app';
process.env.META_APP_SECRET = 'integration-history-secret';
process.env.META_LOGIN_CONFIG_ID = '900000000000077';
process.env.META_GRAPH_API_VERSION = 'v22.0';

jest.mock('axios', () => ({
    get: jest.fn(),
    post: jest.fn(),
    delete: jest.fn(),
}));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const axios = require('axios');

const config = require('../../../config/config');
const { sequelize } = require('../../../utils/database/database-setup');
const { QueryTypes } = require('sequelize');
const {
    User, UserShop, Customer,
} = require('../../entities');
const MetaChannel = require('../meta-channel.entity');
const metaChannelRoutes = require('../meta-channel.routes');
const historyPreviewService = require('../meta-history-preview.service');
const { messageQueue } = require('../../../jobs/message-queue');
const { globalErrorHandler } = require('../../../utils/AppError');
const { generateAccessToken } = require('../../../utils/jwt.util');

const {
    IDS, CUSTOMER_PSID, syncSchema, truncateAll, seed,
} = require('../../../../tests/meta-e2e/fixtures');

const uuid = () => crypto.randomUUID();

const app = express();
app.use(express.json());
app.use('/api/channels/meta', metaChannelRoutes);
app.use(globalErrorHandler);

const tokenFor = (user, shopId) => generateAccessToken({
    userId: user.id,
    email: user.email,
    shopId,
    tokenVersion: user.token_version || 0,
    mfaVerified: true,
});
const auth = (user, shopId) => ({ Authorization: `Bearer ${tokenFor(user, shopId)}` });

async function makeMember(shopId, role, label) {
    const user = await User.create({
        email: `hist-${label}-${uuid().slice(0, 8)}@example.test`,
        password: 'unused-test-hash',
        full_name: `${label} user`,
        settings: {},
        token_version: 0,
    });
    await UserShop.create({ user_id: user.id, shop_id: shopId, role, is_active: true });
    return user;
}

async function seedHistoryScenario() {
    await truncateAll();
    await seed();
    await Customer.create({
        shop_id: IDS.shopA,
        name: 'Known buyer',
        channel_type: 'messenger',
        channel_user_id: CUSTOMER_PSID,
        meta_channel_id: IDS.channelA,
    });
    const ownerA = await makeMember(IDS.shopA, 'owner', 'ownerA');
    const ownerB = await makeMember(IDS.shopB, 'owner', 'ownerB');
    return { ownerA, ownerB };
}

function mockGraphFixture() {
    axios.get.mockReset();
    axios.post.mockReset();
    axios.delete.mockReset();
    axios.get.mockImplementation(async (url) => {
        if (String(url).endsWith(`/${IDS.pageA}/conversations`)) {
            return {
                data: {
                    data: [{ id: 'raw-thread-integration-1', updated_time: '2026-12-01T10:00:00Z' }],
                    paging: {},
                },
            };
        }
        if (String(url).endsWith('/raw-thread-integration-1/messages')) {
            return {
                data: {
                    data: [{
                        id: 'raw-message-integration-1',
                        from: { id: CUSTOMER_PSID },
                        to: { id: IDS.pageA },
                        message: 'Integration customer message',
                        created_time: '2026-12-01T09:58:00Z',
                    }],
                    paging: {},
                },
            };
        }
        throw new Error('unexpected Graph URL');
    });
}

async function allTableCounts() {
    const rows = await sequelize.query(
        `SELECT tablename,
                (xpath('/row/cnt/text()',
                    query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', schemaname, tablename),
                        false, true, '')))[1]::text::int AS cnt
         FROM pg_tables
         WHERE schemaname = 'public' AND tablename <> 'migrations'
         ORDER BY tablename`,
        { type: QueryTypes.SELECT },
    );
    return Object.fromEntries(rows.map((row) => [row.tablename, row.cnt]));
}

describe('M2-06 history preview on disposable PostgreSQL/Redis', () => {
    beforeAll(async () => {
        await syncSchema();
    }, 180000);

    afterAll(async () => {
        await messageQueue.close().catch(() => {});
        await require('../../../config/redis').closeAllRedis().catch(() => {});
        await require('../../../utils/redis-client').closeRedis().catch(() => {});
        await truncateAll().catch(() => {});
        await sequelize.close().catch(() => {});
    });

    test('two previews change zero table counts, zero channel/customer fields and zero queue jobs', async () => {
        await seedHistoryScenario();
        mockGraphFixture();
        const channel = await MetaChannel.findByPk(IDS.channelA);
        const channelBefore = channel.get({ plain: true });
        const countsBefore = await allTableCounts();
        const queueBefore = await messageQueue.getJobCounts();
        const customerBefore = await Customer.findAll({ order: [['id', 'ASC']], raw: true });

        const first = await historyPreviewService.previewHistory({ channel, shopId: IDS.shopA });
        const second = await historyPreviewService.previewHistory({ channel, shopId: IDS.shopA });

        const countsAfter = await allTableCounts();
        const queueAfter = await messageQueue.getJobCounts();
        const channelAfter = (await MetaChannel.findByPk(IDS.channelA)).get({ plain: true });
        const customerAfter = await Customer.findAll({ order: [['id', 'ASC']], raw: true });

        expect(countsAfter).toEqual(countsBefore);
        expect(queueAfter).toEqual(queueBefore);
        expect(channelAfter).toEqual(channelBefore);
        expect(customerAfter).toEqual(customerBefore);
        expect(axios.get).toHaveBeenCalledTimes(4);
        expect(axios.post).not.toHaveBeenCalled();
        expect(axios.delete).not.toHaveBeenCalled();

        expect(first.threads).toHaveLength(1);
        expect(first.threads[0].messages[0].text).toBe('Integration customer message');
        expect(second.threads).toHaveLength(1);
        const serialized = JSON.stringify([first, second]);
        expect(serialized).not.toContain(IDS.pageA);
        expect(serialized).not.toContain(CUSTOMER_PSID);
        expect(serialized).not.toContain('raw-thread-integration-1');
        expect(serialized).not.toContain('raw-message-integration-1');
    });

    test('T-11: wrong tenant gets 404 before any provider call; owning shop gets redacted DTO', async () => {
        const { ownerA, ownerB } = await seedHistoryScenario();
        mockGraphFixture();
        const previousGate = config.metaHistoryPreviewEnabled;
        config.metaHistoryPreviewEnabled = true;
        try {
            const countsBefore = await allTableCounts();

            const forbidden = await request(app)
                .get(`/api/channels/meta/${IDS.channelA}/history-preview`)
                .set(auth(ownerB, IDS.shopB));

            expect(forbidden.status).toBe(404);
            expect(axios.get).not.toHaveBeenCalled();
            expect(await allTableCounts()).toEqual(countsBefore);

            const allowed = await request(app)
                .get(`/api/channels/meta/${IDS.channelA}/history-preview`)
                .set(auth(ownerA, IDS.shopA));

            expect(allowed.status).toBe(200);
            expect(allowed.body.success).toBe(true);
            expect(allowed.body.data.threads).toHaveLength(1);
            expect(allowed.body.data.threads[0].messages[0].text).toBe('Integration customer message');
            expect(axios.get).toHaveBeenCalledTimes(2);
            const serialized = JSON.stringify(allowed.body);
            expect(serialized).not.toContain(IDS.pageA);
            expect(serialized).not.toContain(CUSTOMER_PSID);
            expect(serialized).not.toContain('raw-thread-integration-1');
            expect(serialized).not.toContain('raw-message-integration-1');
            expect(await allTableCounts()).toEqual(countsBefore);
        } finally {
            config.metaHistoryPreviewEnabled = previousGate;
        }
    });
});
