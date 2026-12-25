'use strict';

const { Queue } = require('bullmq');
const config = require('../config/config');
const { connection } = require('./message-queue');

/**
 * Dedicated BullMQ queue for resumable past-chat imports. One job per channel
 * (fixed jobId); concurrent enqueue calls collapse onto the active/waiting job.
 * Completed/failed jobs are removed so a manual retry after a hard failure can
 * enqueue a fresh job with the same id while state/cursor live in Postgres.
 */
const historyImportQueue = new Queue('meta-history-import', {
    connection,
    defaultJobOptions: {
        attempts: 4,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true,
        removeOnFail: true,
    },
});

historyImportQueue.on('error', (err) => {
    console.error('[meta-history-import] Queue error:', err.message);
});

function historyImportJobId(channelId) {
    // BullMQ rejects custom job ids containing ':' (Redis key separator).
    return `history-import-${channelId}`;
}

async function enqueueHistoryImport({ shopId, channelId, delayMs = 0 }) {
    if (!shopId || !channelId) throw new Error('enqueueHistoryImport requires shopId and channelId');
    if (!config.redisUrl && !config.redisHost && process.env.NODE_ENV === 'production') {
        throw new Error('Redis is unavailable');
    }
    return historyImportQueue.add(
        'run',
        { shopId, channelId },
        {
            jobId: historyImportJobId(channelId),
            ...(delayMs > 0 ? { delay: delayMs } : {}),
        },
    );
}

async function removeHistoryImportJob(channelId) {
    if (!channelId) return { removed: 0 };
    try {
        const job = await historyImportQueue.getJob(historyImportJobId(channelId));
        if (!job) return { removed: 0 };
        const state = await job.getState();
        if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
            await job.remove();
            return { removed: 1 };
        }
        return { removed: 0, state };
    } catch (err) {
        console.warn('[meta-history-import] removeHistoryImportJob failed (non-fatal):', err.message);
        return { removed: 0 };
    }
}

module.exports = {
    historyImportQueue,
    enqueueHistoryImport,
    removeHistoryImportJob,
    historyImportJobId,
};
