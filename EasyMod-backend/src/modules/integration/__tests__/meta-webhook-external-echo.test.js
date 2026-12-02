'use strict';

/**
 * Coexistence P0 — external Page echoes (decision doc 00 §F).
 * With META_ECHO_COEXISTENCE_ENABLED=false behavior MUST be identical to the
 * legacy echo path (reconcile-only, never a takeover, never a transcript row).
 * With the flag on:
 *  - own-app echoes (message.app_id === META_APP_ID) still only reconcile;
 *  - foreign/unattributed echoes persist a business message, pause the AI,
 *    hold pending AI candidates, and emit SSE — without touching the
 *    messaging-window/consent/metering paths.
 */

process.env.NODE_ENV = 'test';

const mockHold = jest.fn().mockResolvedValue(2);
jest.mock('src/modules/conversation/conversation.service', () => ({
    holdPendingAiCandidates: (...args) => mockHold(...args),
}));

const mockSetex = jest.fn().mockResolvedValue(undefined);
jest.mock('src/config/redis', () => ({ cacheRedis: { setex: (...a) => mockSetex(...a), del: jest.fn() } }));

jest.mock('src/config/config', () => ({ metaAppId: 'prod-app-1', metaAppSecret: 'test-secret' }));

jest.mock('src/jobs/burst-coalescer', () => ({
    scheduleBurstFlush: jest.fn(), cancelBurstFlush: jest.fn(),
}));

const mockCustomer = { findOne: jest.fn(), update: jest.fn(), findOrCreate: jest.fn() };
const mockConversation = { findOne: jest.fn(), create: jest.fn() };
const mockMessage = { findOne: jest.fn(), create: jest.fn(), findAll: jest.fn() };
jest.mock('src/modules/entities', () => ({
    Customer: mockCustomer, AuditLog: { create: jest.fn() },
}));
jest.mock('src/modules/conversation/conversation.entity', () => ({
    Conversation: mockConversation, Message: mockMessage,
}));
jest.mock('src/utils/database/database-setup', () => ({
    sequelize: { transaction: jest.fn(async (fn) => fn({ LOCK: { UPDATE: 'UPDATE' } })) },
}));
jest.mock('src/modules/consent/consent.service', () => ({
    isStopKeyword: () => false,
    recordInbound: jest.fn(), recordOptOut: jest.fn(), recordOptIn: jest.fn(),
}));
jest.mock('src/modules/customer/customer-profile.service', () => ({
    enrichCustomerNameFromMeta: jest.fn(), isPlaceholderName: () => false,
}));
jest.mock('src/modules/subscription/subscription.service', () => ({
    trackUsage: jest.fn(async () => ({ within_allowance: true })),
}));
const mockEmit = jest.fn();
jest.mock('src/utils/sse-manager', () => ({ emit: (...args) => mockEmit(...args) }));
jest.mock('src/utils/ops-alert', () => ({ opsAlert: jest.fn(async () => {}) }));
jest.mock('src/utils/structured-logger', () => ({
    createLogger: jest.fn(() => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() })),
}));

const mockReceiptService = {
    markProcessing: jest.fn(),
    claimProcessing: jest.fn(),
    markProcessed: jest.fn(),
    markQueued: jest.fn(),
    rebindQueuedReceipts: jest.fn(),
    markStoreFailure: jest.fn(),
    markQueueFailure: jest.fn(),
    markIdentityNotResolved: jest.fn(),
    markSkipped: jest.fn(),
    bindReceiptTenant: jest.fn(),
};
jest.mock('src/modules/integration/meta-webhook-receipt.service', () => mockReceiptService);
jest.mock('src/modules/integration/meta-webhook-metrics', () => ({
    recordReceiptClaimConflict: jest.fn(), recordInboundEventMetric: jest.fn(),
}));

const handler = require('src/modules/integration/meta-webhook-events.handler');

const SHOP_ID = 'shop-1';
const PAGE_ID = 'page-1';
const CHANNEL_ID = 'channel-1';
const CONVERSATION_ID = 'conversation-1';
const CUSTOMER_ID = 'customer-1';
const OUR_APP_ID = 'prod-app-1';
const PAGE_INBOX_APP_ID = '26390203743090';

const channel = { id: CHANNEL_ID, shop_id: SHOP_ID, platform: 'facebook', meta_asset_id: PAGE_ID, status: 'CONNECTED' };

function echoEvent(appId, text = 'Diam 850 takay') {
    const messaging = {
        sender: { id: PAGE_ID },
        recipient: { id: 'psid-9' },
        timestamp: Date.now(),
        message: { is_echo: true, mid: 'mid-echo-1', text, ...(appId === null ? {} : { app_id: appId }) },
    };
    return messaging;
}

const runEvent = (messaging, receipt) => handler.processMessagingEvent({
    messaging, channel, receipt, pageId: PAGE_ID, metaAssetId: PAGE_ID,
});

beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.META_ECHO_COEXISTENCE_ENABLED;
    mockCustomer.findOne.mockResolvedValue({ id: CUSTOMER_ID });
    mockCustomer.update.mockResolvedValue([1]);
    mockConversation.findOne.mockResolvedValue({
        id: CONVERSATION_ID, metadata: {}, update: jest.fn().mockResolvedValue(undefined),
    });
    mockMessage.findOne.mockResolvedValue(null);
    mockMessage.findAll.mockResolvedValue([]);
    mockMessage.create.mockResolvedValue({ id: 'message-x', conversation_id: CONVERSATION_ID, metadata: {} });
    mockHold.mockResolvedValue(2);
});

describe('echo coexistence flag OFF (byte-identical legacy)', () => {
    test('foreign app echo never stores, never pauses (legacy reconcile attempt)', async () => {
        const receipt = { id: 'r1', status: 'RECEIVED' };
        mockReceiptService.claimProcessing.mockResolvedValue(true);
        // Legacy behavior for an unmatched echo: retryable receipt failure,
        // NEVER a transcript row and NEVER an AI pause.
        const outcome = await runEvent(echoEvent(PAGE_INBOX_APP_ID), receipt);
        expect(outcome).toBe('failed');
        expect(mockMessage.create).not.toHaveBeenCalled();
        expect(mockSetex).not.toHaveBeenCalled();
        expect(mockHold).not.toHaveBeenCalled();
    });
});

describe('echo coexistence flag ON', () => {
    beforeEach(() => { process.env.META_ECHO_COEXISTENCE_ENABLED = 'true'; });

    test('own-app echo still reconciles only — no transcript row, no pause', async () => {
        const receipt = { id: 'r2', status: 'RECEIVED' };
        mockReceiptService.claimProcessing.mockResolvedValue(true);
        mockMessage.findOne.mockResolvedValueOnce({ id: 'm-old' }); // alreadyReconciled
        const outcome = await runEvent(echoEvent(OUR_APP_ID), receipt);
        expect(outcome).toBe('skipped');
        expect(mockMessage.create).not.toHaveBeenCalled();
        expect(mockSetex).not.toHaveBeenCalled();
        expect(mockReceiptService.markSkipped).toHaveBeenCalledWith(receipt, 'ECHO');
    });

    test('foreign echo persists EXTERNAL_PAGE_REPLY, pauses AI, holds candidates, emits SSE', async () => {
        const receipt = { id: 'r3', status: 'RECEIVED' };
        mockReceiptService.claimProcessing.mockResolvedValue(true);
        const outcome = await runEvent(echoEvent(PAGE_INBOX_APP_ID), receipt);
        expect(outcome).toBe('processed');
        expect(mockMessage.create).toHaveBeenCalledTimes(1);
        const created = mockMessage.create.mock.calls[0][0];
        expect(created.sender).toBe('business');
        expect(created.external_id).toBe('mid-echo-1');
        expect(created.delivery_state).toBe('SENT');
        expect(created.metadata.source).toBe('EXTERNAL_PAGE_REPLY');
        expect(created.metadata.app_id).toBe(PAGE_INBOX_APP_ID);
        expect(mockSetex).toHaveBeenCalledWith(`ai:pause:${CONVERSATION_ID}`, 1800, '1');
        expect(mockHold).toHaveBeenCalledWith(CONVERSATION_ID, SHOP_ID, 'human_active');
        expect(mockEmit).toHaveBeenCalledWith(SHOP_ID, 'new_message', expect.objectContaining({ conversation_id: CONVERSATION_ID }));
        expect(mockReceiptService.markProcessed).toHaveBeenCalledWith(receipt, { shopId: SHOP_ID, metaChannelId: CHANNEL_ID });
    });

    test('unattributed echo (no app_id) is treated human-first', async () => {
        const receipt = { id: 'r4', status: 'RECEIVED' };
        mockReceiptService.claimProcessing.mockResolvedValue(true);
        const outcome = await runEvent(echoEvent(null), receipt);
        expect(outcome).toBe('processed');
        expect(mockMessage.create).toHaveBeenCalledTimes(1);
    });

    test('unknown customer is conservatively skipped, nothing pauses', async () => {
        const receipt = { id: 'r5', status: 'RECEIVED' };
        mockReceiptService.claimProcessing.mockResolvedValue(true);
        mockCustomer.findOne.mockResolvedValue(null);
        mockCustomer.findOrCreate.mockResolvedValue([null, false]);
        const outcome = await runEvent(echoEvent(PAGE_INBOX_APP_ID), receipt);
        expect(outcome).toBe('skipped');
        expect(mockMessage.create).not.toHaveBeenCalled();
        expect(mockSetex).not.toHaveBeenCalled();
        expect(mockReceiptService.markSkipped).toHaveBeenCalledWith(receipt, 'EXTERNAL_ECHO_UNMATCHED');
    });

    test('duplicate echo mid cannot double-persist', async () => {
        const receipt = { id: 'r6', status: 'RECEIVED' };
        mockReceiptService.claimProcessing.mockResolvedValue(true);
        mockMessage.findOne.mockResolvedValueOnce({ id: 'existing-row' });
        const outcome = await runEvent(echoEvent(PAGE_INBOX_APP_ID), receipt);
        expect(outcome).toBe('processed');
        expect(mockMessage.create).not.toHaveBeenCalled();
    });
});
