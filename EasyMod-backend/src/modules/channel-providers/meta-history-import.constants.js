'use strict';

/**
 * Decision bounds for importing past Messenger chats into the normal inbox.
 * The scope is deliberately partial: conversations updated in the last 90 days,
 * at most 200 per Page, latest 20 messages per conversation. Every imported
 * conversation is labelled partial in the UI.
 */
const HISTORY_IMPORT_LOOKBACK_DAYS = 90;
const HISTORY_IMPORT_MAX_CONVERSATIONS = 200;
const HISTORY_IMPORT_MAX_MESSAGES_PER_CONVERSATION = 20;
const HISTORY_IMPORT_CONVERSATIONS_PAGE_SIZE = 25;
const HISTORY_IMPORT_GRAPH_DELAY_MS_DEFAULT = 250;

const HISTORY_IMPORT_STATUSES = Object.freeze({
    NOT_STARTED: 'NOT_STARTED',
    QUEUED: 'QUEUED',
    RUNNING: 'RUNNING',
    COMPLETED: 'COMPLETED',
    FAILED: 'FAILED',
});

const HISTORY_IMPORT_ERROR_CODES = Object.freeze({
    PERMISSION_DENIED: 'PERMISSION_DENIED',
    TOKEN_INVALID: 'TOKEN_INVALID',
    TEMPORARILY_UNAVAILABLE: 'TEMPORARILY_UNAVAILABLE',
    CHANNEL_NOT_CONNECTED: 'CHANNEL_NOT_CONNECTED',
    FEATURE_DISABLED: 'FEATURE_DISABLED',
    CHANNEL_DISCONNECTED: 'CHANNEL_DISCONNECTED',
});

function historyImportGraphDelayMs() {
    const raw = Number(process.env.META_HISTORY_IMPORT_GRAPH_DELAY_MS);
    if (Number.isFinite(raw) && raw >= 0) return Math.min(raw, 5000);
    return HISTORY_IMPORT_GRAPH_DELAY_MS_DEFAULT;
}

module.exports = {
    HISTORY_IMPORT_LOOKBACK_DAYS,
    HISTORY_IMPORT_MAX_CONVERSATIONS,
    HISTORY_IMPORT_MAX_MESSAGES_PER_CONVERSATION,
    HISTORY_IMPORT_CONVERSATIONS_PAGE_SIZE,
    HISTORY_IMPORT_GRAPH_DELAY_MS_DEFAULT,
    HISTORY_IMPORT_STATUSES,
    HISTORY_IMPORT_ERROR_CODES,
    historyImportGraphDelayMs,
};
