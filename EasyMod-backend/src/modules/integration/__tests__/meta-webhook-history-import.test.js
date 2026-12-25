'use strict';

/**
 * Late / redelivered / held-replayed webhooks for messages that came in via
 * the read-only past-chat import must not queue AI, change consent, meter,
 * emit SSE or touch unread/notifications. They only mark the receipt processed.
 */

process.env.NODE_ENV = 'test';

jest.mock('src/modules/conversation/conversation.service', () => ({
    holdPendingAiCandidates: jest.fn(),
}));
jest.mock('src/config/redis', () => ({
    cacheRedis: { setex: jest.fn(), del: jest.fn() },
}));
jest.mock('src/config/config', () => ({ metaAppId: 'prod-app-1', metaAppSecret: 'test-secret' }));

const mockScheduleBurstFlush = jest.fn();
const mockCancelBurstFlush = jest.fn();
jest.mock('src/jobs/burst-coalescer', () => ({
    scheduleBurstFlush: (...args) => mockScheduleBurstFlush(...args),
    cancelBurstFlush: (...args) => mockCancelBurstFlush(...args),
}));

const mockCustomer = { findOne: jest.fn(), update: jest.fn(), findOrCreate: jest.fn() };
const mockConversation = { findOne: jest.fn(), create: jest.fn(), findAll: jest.fn() };
const mockMessage = { findOne: jest.fn(), create: jest.fn(), findAll: jest.fn(), count: jest.fn() };
jest.mock('src/modules/entities', () => ({
    Customer: mockCustomer,
    AuditLog: { create: jest.fn() },
    InboxDeliveryOutbox: { create: jest.fn() },
}));
jest.mock('src/modules/conversation/conversation.entity', () => ({
    Conversation: mockConversation,
    Message: mockMessage,
}));
jest.mock('src/utils/database/database-setup', () => ({
    sequelize: {
        getDialect: () => 'postgres',
        transaction: jest.fn(async (fn) => fn({ LOCK: { UPDATE: 'UPDATE' } })),
        query: jest.fn(),
    },
}));

const mockConsent = {
    isStopKeyword: jest.fn(() => false),
    recordInbound: jest.fn(),
    recordOptOut: jest.fn(),
    recordOptIn: jest.fn(),
};
jest.mock('src/modules/consent/consent.service', () => mockConsent);

const mockProfile = {
    enrichCustomerNameFromMeta: jest.fn(),
    isPlaceholderName: jest.fn(() => false),
};
jest.mock('src/modules/customer/customer-profile.service', () => mockProfile);

const mockTrackUsage = jest.fn();
jest.mock('src/modules/subscription/subscription.service', () => ({
    trackUsage: (...args) => mockTrackUsage(...args),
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
    recordReceiptClaimConflict: jest.fn(),
    recordInboundEventMetric: jest.fn(),
}));

const handler = require('src/modules/integration/meta-webhook-events.handler');

const SHOP_ID = 'shop-1';
const PAGE_ID = 'page-1';
const CHANNEL_ID = 'channel-1';
const CONV_ID = 'conv-1';
const CUSTOMER_ID = 'cust-1';
const MID = 'mid-imported-1';

const channel = {
    id: CHANNEL_ID,
    shop_id: SHOP_ID,
    platform: 'facebook',
    meta_asset_id: PAGE_ID,
    status: 'CONNECTED',
};

const existingImportedConversation = {
    id: CONV_ID,
    shop_id: SHOP_ID,
    customer_id: CUSTOMER_ID,
    channel: 'messenger',
    meta_channel_id: CHANNEL_ID,
    is_history_import: true,
    metadata: { source: 'history_import', history_import: { partial: true }, unreadCount: 0 },
};

function inboundEvent() {
    return {
        sender: { id: 'psid-9' },
        recipient: { id: PAGE_ID },
        timestamp: Date.now(),
        message: { mid: MID, text: 'Old imported text' },
    };
}

function runEvent(messaging, receipt, extra = {}) {
    return handler.processMessagingEvent({
        messaging,
        channel,
        receipt,
        pageId: PAGE_ID,
        metaAssetId: PAGE_ID,
        ...extra,
    });
}

beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.META_ECHO_COEXISTENCE_ENABLED;
    mockReceiptService.claimProcessing.mockResolvedValue(true);
    mockReceiptService.markProcessed.mockResolvedValue(undefined);
    mockConsent.recordInbound.mockResolvedValue({ id: CUSTOMER_ID });
    mockConsent.recordOptOut.mockResolvedValue({ id: CUSTOMER_ID });
    mockConsent.recordOptIn.mockResolvedValue({ id: CUSTOMER_ID });
    mockCustomer.findOne.mockResolvedValue({ id: CUSTOMER_ID });
    mockCustomer.update.mockResolvedValue([1]);
    mockConversation.findOne.mockResolvedValue(existingImportedConversation);
    mockMessage.findOne.mockResolvedValue({
        id: 'msg-imported-1',
        conversation_id: CONV_ID,
        external_id: MID,
        is_history_import: true,
        metadata: { history_import: true },
        conversation: existingImportedConversation,
    });
});

describe('late / held-replayed webhook for an imported message', () => {
    test('is a no-op: no AI queue, consent, SSE, metering, profile, notification or DB write', async () => {
        const receipt = { id: 'r-late-1', status: 'RECEIVED' };
        const outcome = await runEvent(inboundEvent(), receipt);

        expect(outcome).toBe('processed');
        expect(mockReceiptService.claimProcessing).toHaveBeenCalledWith(receipt);
        expect(mockReceiptService.markProcessed).toHaveBeenCalledWith(receipt, {
            shopId: SHOP_ID,
            metaChannelId: CHANNEL_ID,
        });

        expect(mockMessage.create).not.toHaveBeenCalled();
        expect(mockConversation.create).not.toHaveBeenCalled();
        expect(mockScheduleBurstFlush).not.toHaveBeenCalled();
        expect(mockCancelBurstFlush).not.toHaveBeenCalled();
        expect(mockConsent.recordInbound).not.toHaveBeenCalled();
        expect(mockConsent.recordOptOut).not.toHaveBeenCalled();
        expect(mockConsent.recordOptIn).not.toHaveBeenCalled();
        expect(mockTrackUsage).not.toHaveBeenCalled();
        expect(mockEmit).not.toHaveBeenCalled();
        expect(mockProfile.enrichCustomerNameFromMeta).not.toHaveBeenCalled();
        expect(mockCustomer.update).not.toHaveBeenCalled();
        expect(mockCustomer.findOrCreate).not.toHaveBeenCalled();
        expect(mockReceiptService.markStoreFailure).not.toHaveBeenCalled();
        expect(mockReceiptService.markQueueFailure).not.toHaveBeenCalled();
        expect(mockReceiptService.markIdentityNotResolved).not.toHaveBeenCalled();
    });

    test('held "unconnected Page" receipt replayed after connect is also a no-op', async () => {
        // The reconciler replays IDENTITY_NOT_RESOLVED receipts with
        // receiptClaimed=true once the Page connects. If the import already
        // stored the message, the replay must not resurrect live side effects.
        const receipt = { id: 'r-held-1', status: 'IDENTITY_NOT_RESOLVED' };
        const outcome = await runEvent(inboundEvent(), receipt, { receiptClaimed: true });

        expect(outcome).toBe('processed');
        expect(mockReceiptService.claimProcessing).not.toHaveBeenCalled();
        expect(mockReceiptService.markProcessed).toHaveBeenCalledTimes(1);
        expect(mockScheduleBurstFlush).not.toHaveBeenCalled();
        expect(mockConsent.recordInbound).not.toHaveBeenCalled();
        expect(mockEmit).not.toHaveBeenCalled();
        expect(mockMessage.create).not.toHaveBeenCalled();
    });

    test('normal duplicate of a non-imported message keeps existing behaviour (not flagged as imported)', async () => {
        const liveConversation = {
            ...existingImportedConversation,
            is_history_import: false,
            metadata: { source: 'webhook', unreadCount: 0 },
        };
        mockMessage.findOne.mockResolvedValue({
            id: 'msg-live-1',
            conversation_id: CONV_ID,
            external_id: MID,
            is_history_import: false,
            metadata: {},
            conversation: liveConversation,
        });
        // Duplicate non-imported events still go through consent/dispatch path
        // (which is idempotent via burst job dedupe) — only imported duplicates
        // are short-circuited.
        await runEvent(inboundEvent(), { id: 'r-dup-live', status: 'RECEIVED' });
        expect(mockMessage.create).not.toHaveBeenCalled();
        expect(mockConsent.recordInbound).toHaveBeenCalled();
    });
});
