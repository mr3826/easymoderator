'use strict';

/**
 * Real BullMQ + Redis validation for the history-import job id.
 *
 * BullMQ custom job ids are Redis key fragments: a value containing ':' is
 * rejected by BullMQ itself ("Custom Id cannot contain :") unless it happens to
 * be a legacy 3-part repeatable id. This suite uses the REAL bullmq package and
 * a REAL Redis connection (no Jest stub/mock) to prove:
 *   - historyImportJobId(channelId) is accepted by Queue.add and round-trips;
 *   - the old `history-import:${channelId}` format is rejected by BullMQ.
 */

process.env.NODE_ENV = 'test';

jest.unmock('bullmq');
jest.unmock('src/jobs/message-queue');

const crypto = require('crypto');
const {
    historyImportQueue,
    historyImportJobId,
    enqueueHistoryImport,
} = require('../meta-history-import.queue');
const { messageQueue, connection } = require('../message-queue');

describe('meta-history-import BullMQ job id (real BullMQ + Redis)', () => {
    afterAll(async () => {
        await historyImportQueue.close().catch(() => {});
        await messageQueue.close().catch(() => {});
        if (connection && typeof connection.quit === 'function') {
            await connection.quit().catch(() => {});
        }
    });

    test('uses the real bullmq package, not the unit-test stub', () => {
        expect(require.resolve('bullmq')).not.toMatch(/[\\/](tests[\\/](stubs|__mocks__))[\\/]bullmq\.js$/);
    });

    test('the generated job id is accepted by BullMQ and stored in Redis', async () => {
        const shopId = '11111111-1111-4111-8111-111111111111';
        const channelId = `hist-job-${crypto.randomUUID()}`;
        const expectedId = historyImportJobId(channelId);

        expect(expectedId).toBe(`history-import-${channelId}`);
        expect(expectedId).not.toContain(':');

        const job = await enqueueHistoryImport({ shopId, channelId });
        expect(job.id).toBe(expectedId);
        expect(job.id).not.toContain(':');

        const stored = await historyImportQueue.getJob(expectedId);
        expect(stored).toBeTruthy();
        expect(stored.id).toBe(expectedId);
        expect(stored.data).toEqual({ shopId, channelId });

        await stored.remove();
        expect(await historyImportQueue.getJob(expectedId)).toBeUndefined();
    });

    test('BullMQ rejects the old colon-containing job id format (real validation)', async () => {
        const channelId = `hist-colon-${crypto.randomUUID()}`;
        await expect(historyImportQueue.add(
            'run',
            { shopId: '11111111-1111-4111-8111-111111111111', channelId },
            { jobId: `history-import:${channelId}` },
        )).rejects.toThrow(/Custom Id cannot contain :/);

        // Nothing was stored under the generated id.
        expect(await historyImportQueue.getJob(historyImportJobId(channelId))).toBeUndefined();
    });
});
