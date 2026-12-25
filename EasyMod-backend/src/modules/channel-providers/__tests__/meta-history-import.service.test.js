'use strict';

/**
 * Unit tests for the separate past-chat history import path:
 *  - no live side effects (no usage/SSE/consent opt-in/AI dispatch)
 *  - dedupe against external_id AND provider_message_id under the shared
 *    per-customer advisory lock
 *  - real timestamps, partial label, attachment placeholders
 *  - 24h window clock agreement (advance only from real customer time,
 *    never create/change opt-in/opt-out, respect STOP, no window for
 *    Page-only threads)
 *  - resumable paging, 90d/200/20 limits, pacing, permission/token errors
 */

process.env.META_HISTORY_IMPORT_GRAPH_DELAY_MS = '0';

const { Op } = require('sequelize');

const mockTx = { LOCK: { UPDATE: 'UPDATE' } };
const mockSequelize = {
    getDialect: jest.fn(() => 'postgres'),
    transaction: jest.fn(async (fn) => fn(mockTx)),
    query: jest.fn(async () => [[], 0]),
};

const mockCustomer = { findOne: jest.fn(), save: jest.fn() };
const mockMetaChannel = { findOne: jest.fn(), findByPk: jest.fn() };
const mockMetaHistoryImport = {
    findOne: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
};
const mockConversation = {
    findOne: jest.fn(),
    findAll: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
};
const mockMessage = { findAll: jest.fn(), create: jest.fn() };

jest.mock('src/modules/entities', () => ({
    Customer: mockCustomer,
    MetaChannel: mockMetaChannel,
    MetaHistoryImport: mockMetaHistoryImport,
    Conversation: mockConversation,
    Message: mockMessage,
}));
jest.mock('src/utils/database/database-setup', () => ({ sequelize: mockSequelize }));

const mockFindOrAdoptCustomer = jest.fn();
const mockLockInboundConversationKey = jest.fn();
jest.mock('src/modules/integration/meta-inbound.shared', () => ({
    findOrAdoptCustomer: (...args) => mockFindOrAdoptCustomer(...args),
    lockInboundConversationKey: (...args) => mockLockInboundConversationKey(...args),
    fallbackCustomerName: (_platform, id) => `Facebook customer · …${String(id).slice(-4)}`,
    fallbackCustomerMetadata: () => ({ source: 'history_import', platform: 'facebook', channel: 'Facebook' }),
    displayChannelForPlatform: () => 'Facebook',
}));

const mockProvider = {
    readHistoryConversationsPage: jest.fn(),
    readHistoryMessages: jest.fn(),
};
jest.mock('src/modules/channel-providers/provider.registry', () => ({
    getProvider: jest.fn(() => mockProvider),
}));

const mockIsHistoryImportAvailable = jest.fn();
jest.mock('src/modules/channel-providers/meta-portfolio-discovery.service', () => ({
    isHistoryImportAvailable: (...args) => mockIsHistoryImportAvailable(...args),
}));

const mockEnqueueHistoryImport = jest.fn();
const mockRemoveHistoryImportJob = jest.fn();
jest.mock('src/jobs/meta-history-import.queue', () => ({
    enqueueHistoryImport: (...args) => mockEnqueueHistoryImport(...args),
    removeHistoryImportJob: (...args) => mockRemoveHistoryImportJob(...args),
}));

const service = require('../meta-history-import.service');

const SHOP_ID = '11111111-1111-4111-8111-111111111111';
const CHANNEL_ID = '22222222-2222-4222-8222-222222222222';
const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333';
const CONV_ID = '44444444-4444-4444-8444-444444444444';
const PAGE_ID = '1234567890';

const channel = {
    id: CHANNEL_ID,
    shop_id: SHOP_ID,
    platform: 'facebook',
    status: 'CONNECTED',
    meta_asset_id: PAGE_ID,
    page_access_token_ct: 'token-value',
    connection_path: 'portfolio',
};

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();

function rawThread({ customerAt = iso(2 * 3600 * 1000), pageAt = iso(3600 * 1000) } = {}) {
    return [
        { id: 'm_customer_1', createdTime: customerAt, fromId: 'psid-1', text: 'Hello from customer', attachments: [] },
        {
            id: 'm_page_1',
            createdTime: pageAt,
            fromId: PAGE_ID,
            text: 'Page reply',
            attachments: [{ type: 'image', name: 'photo.jpg', mime_type: 'image/jpeg' }],
        },
    ];
}

function makeImportRow(overrides = {}) {
    const row = {
        id: 'import-1',
        shop_id: SHOP_ID,
        channel_id: CHANNEL_ID,
        status: 'QUEUED',
        next_cursor: null,
        pages_fetched: 0,
        conversations_seen: 0,
        conversations_imported: 0,
        conversations_skipped: 0,
        messages_seen: 0,
        messages_imported: 0,
        messages_skipped: 0,
        partial: true,
        error_code: null,
        error_kind: null,
        started_at: null,
        completed_at: null,
        ...overrides,
    };
    row.update = jest.fn(async (patch) => {
        Object.assign(row, patch);
        return row;
    });
    return row;
}

let consentCustomer;

beforeEach(() => {
    jest.clearAllMocks();
    process.env.META_HISTORY_IMPORT_GRAPH_DELAY_MS = '0';
    for (const target of [
        mockCustomer, mockMetaChannel, mockMetaHistoryImport, mockConversation, mockMessage,
        mockProvider, mockFindOrAdoptCustomer, mockLockInboundConversationKey,
        mockIsHistoryImportAvailable, mockEnqueueHistoryImport, mockRemoveHistoryImportJob,
    ]) {
        for (const fn of Object.values(target)) {
            if (fn && typeof fn.mockReset === 'function') fn.mockReset();
        }
    }
    mockSequelize.query.mockReset();
    mockSequelize.query.mockResolvedValue([[], 0]);
    mockSequelize.transaction.mockReset();
    mockSequelize.transaction.mockImplementation(async (fn) => fn(mockTx));
    consentCustomer = {
        id: CUSTOMER_ID,
        messaging_consent: null,
        save: jest.fn().mockResolvedValue(undefined),
        changed: jest.fn(),
    };
    mockCustomer.findOne.mockResolvedValue(consentCustomer);
    mockFindOrAdoptCustomer.mockResolvedValue({ id: CUSTOMER_ID, messaging_consent: null });
    mockLockInboundConversationKey.mockResolvedValue(undefined);
    mockConversation.findOne.mockResolvedValue(null);
    mockConversation.findAll.mockResolvedValue([]);
    mockConversation.create.mockImplementation(async (values) => ({
        ...values,
        id: CONV_ID,
        createdAt: new Date(),
        updatedAt: new Date(),
    }));
    mockConversation.update.mockResolvedValue([1]);
    mockMessage.findAll.mockResolvedValue([]);
    mockMessage.create.mockImplementation(async (row) => ({ ...row, id: `msg-${Math.random()}` }));
    mockMetaChannel.findOne.mockResolvedValue(channel);
    mockMetaHistoryImport.findOne.mockResolvedValue(null);
    mockMetaHistoryImport.create.mockReset();
    mockMetaHistoryImport.update.mockResolvedValue([1]);
    mockIsHistoryImportAvailable.mockResolvedValue(true);
    mockEnqueueHistoryImport.mockResolvedValue({ id: 'job-1' });
    mockRemoveHistoryImportJob.mockResolvedValue({ removed: 1 });
});

describe('importConversationThread — separate path, no live side effects', () => {
    test('creates a closed, partial, imported conversation with real timestamps and placeholder attachments', async () => {
        const raw = rawThread();
        const result = await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_1',
            rawMessages: raw,
        });

        expect(result).toMatchObject({
            createdConversation: true,
            messagesSeen: 2,
            messagesImported: 2,
            messagesSkipped: 0,
        });
        expect(mockFindOrAdoptCustomer).toHaveBeenCalledWith(expect.objectContaining({
            shopId: SHOP_ID,
            channelType: 'messenger',
            channelUserId: 'psid-1',
            metaChannelId: CHANNEL_ID,
            createIfMissing: true,
        }));
        expect(mockLockInboundConversationKey).toHaveBeenCalledWith(expect.objectContaining({
            shopId: SHOP_ID,
            channelType: 'messenger',
            metaChannelId: CHANNEL_ID,
            customerId: CUSTOMER_ID,
        }));

        expect(mockConversation.create).toHaveBeenCalledWith(expect.objectContaining({
            shop_id: SHOP_ID,
            customer_id: CUSTOMER_ID,
            channel: 'messenger',
            meta_channel_id: CHANNEL_ID,
            provider_conversation_id: 't_1',
            is_history_import: true,
            role: 'user',
            status: 'closed',
            hitl: false,
            message: 'Page reply',
            metadata: expect.objectContaining({
                source: 'history_import',
                platform: 'facebook',
                history_import: expect.objectContaining({ partial: true }),
                unreadCount: 0,
                last_actual_message: 'Page reply',
            }),
        }), { transaction: mockTx });

        // No consent record existed: no opt-in record was created, no window
        // clock moved, and the metadata carries no last_inbound_at.
        const createdMeta = mockConversation.create.mock.calls[0][0].metadata;
        expect(createdMeta).not.toHaveProperty('last_inbound_at');
        expect(mockCustomer.findOne).toHaveBeenCalled();
        expect(consentCustomer.save).not.toHaveBeenCalled();
        expect(consentCustomer.messaging_consent).toBeNull();

        // Real timestamps: raw UPDATE sets created_at=oldest, updated_at=newest.
        const timestampUpdate = mockSequelize.query.mock.calls.find(([sql]) => /UPDATE conversations/.test(sql));
        expect(timestampUpdate).toBeTruthy();
        expect(timestampUpdate[0]).toMatch(/SET created_at = :createdAt, updated_at = :updatedAt/);
        expect(timestampUpdate[1].replacements.createdAt.toISOString()).toBe(raw[0].createdTime);
        expect(timestampUpdate[1].replacements.updatedAt.toISOString()).toBe(raw[1].createdTime);

        expect(mockMessage.create).toHaveBeenCalledTimes(2);
        const customerRow = mockMessage.create.mock.calls[0][0];
        expect(customerRow).toMatchObject({
            conversation_id: CONV_ID,
            sender: 'customer',
            external_id: 'm_customer_1',
            provider_message_id: null,
            is_history_import: true,
            metadata: { history_import: true },
        });
        expect(customerRow.created_at.toISOString()).toBe(raw[0].createdTime);

        const businessRow = mockMessage.create.mock.calls[1][0];
        expect(businessRow).toMatchObject({
            conversation_id: CONV_ID,
            sender: 'business',
            external_id: 'm_page_1',
            provider_message_id: 'm_page_1',
            is_history_import: true,
            metadata: {
                history_import: true,
                attachments: [{ type: 'image', name: 'photo.jpg', mime_type: 'image/jpeg', placeholder: true }],
                message_type: 'image',
                media_kind: 'image',
            },
        });
        expect(JSON.stringify(businessRow)).not.toContain('http');

        // No live pipeline side effects are reachable from this path.
        expect(mockEnqueueHistoryImport).not.toHaveBeenCalled();
        expect(mockRemoveHistoryImportJob).not.toHaveBeenCalled();
    });

    test('attachment-only messages import as placeholders and invalid/empty rows are skipped', async () => {
        const raw = [
            {
                id: 'm_att',
                createdTime: '2026-12-20T10:00:00.000Z',
                fromId: 'psid-1',
                text: '',
                attachments: [{ type: 'file', name: 'invoice.pdf', mime_type: 'application/pdf', url: 'https://cdn/leak' }],
            },
            { id: 'm_empty', createdTime: '2026-12-20T10:01:00.000Z', fromId: 'psid-1', text: '', attachments: [] },
            { id: 'm_bad_time', createdTime: 'not-a-date', fromId: 'psid-1', text: 'nope', attachments: [] },
            { id: null, createdTime: '2026-12-20T10:02:00.000Z', fromId: 'psid-1', text: 'no id' },
        ];
        const result = await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_att',
            rawMessages: raw,
        });
        expect(result).toMatchObject({ messagesSeen: 4, messagesImported: 1, messagesSkipped: 3 });
        expect(mockMessage.create).toHaveBeenCalledTimes(1);
        const row = mockMessage.create.mock.calls[0][0];
        expect(row.content).toBe('');
        expect(row.metadata.attachments).toEqual([{
            type: 'file',
            name: 'invoice.pdf',
            mime_type: 'application/pdf',
            placeholder: true,
        }]);
        expect(JSON.stringify(row)).not.toContain('cdn/leak');
        // conversation preview falls back to a readable placeholder label
        expect(mockConversation.create.mock.calls[0][0].message).toBe('[Attachment]');
    });

    test('skips threads with no customer participant, multiple participants, or invalid thread ids', async () => {
        const noCustomer = await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_page_only',
            rawMessages: [{
                id: 'm_1', createdTime: '2026-12-20T10:00:00.000Z', fromId: PAGE_ID, text: 'Page only', attachments: [],
            }],
        });
        expect(noCustomer).toMatchObject({ createdConversation: false, skipped: 'NO_CUSTOMER', messagesImported: 0 });

        const ambiguous = await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_group',
            rawMessages: [
                { id: 'm_1', createdTime: '2026-12-20T10:00:00.000Z', fromId: 'psid-1', text: 'a', attachments: [] },
                { id: 'm_2', createdTime: '2026-12-20T10:01:00.000Z', fromId: 'psid-2', text: 'b', attachments: [] },
            ],
        });
        expect(ambiguous).toMatchObject({ skipped: 'AMBIGUOUS_PARTICIPANTS', messagesImported: 0 });

        const invalidThread = await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: '',
            rawMessages: [],
        });
        expect(invalidThread).toMatchObject({ skipped: 'INVALID_THREAD' });
        expect(mockConversation.create).not.toHaveBeenCalled();
        expect(mockMessage.create).not.toHaveBeenCalled();
    });
});

describe('24h window clock agreement (server consent clock + UI metadata clock)', () => {
    test('advances last_inbound_at from a real customer message time only, preserving opt-in fields', async () => {
        const customerAt = iso(2 * 3600 * 1000);
        const oldConsent = {
            facebook: {
                opted_in: true,
                opted_in_at: '2026-01-01T00:00:00.000Z',
                opted_out_at: null,
                last_inbound_at: '2026-06-01T00:00:00.000Z',
                source: 'webhook',
            },
            whatsapp: { opted_in: false },
        };
        consentCustomer.messaging_consent = JSON.parse(JSON.stringify(oldConsent));
        consentCustomer.updatedAt = new Date('2026-11-15T00:00:00.000Z');

        await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_window',
            rawMessages: rawThread({ customerAt, pageAt: iso(3600 * 1000) }),
        });

        expect(consentCustomer.save).toHaveBeenCalledTimes(1);
        expect(consentCustomer.messaging_consent.facebook).toEqual({
            ...oldConsent.facebook,
            last_inbound_at: customerAt,
        });
        expect(consentCustomer.messaging_consent.whatsapp).toEqual({ opted_in: false });
        // Saving consent must not stamp import-time onto customer.updated_at.
        const customerTimestampPin = mockSequelize.query.mock.calls.find(([sql]) => /UPDATE customers SET updated_at/.test(sql));
        expect(customerTimestampPin).toBeTruthy();
        expect(customerTimestampPin[1].replacements.updatedAt.toISOString()).toBe('2026-11-15T00:00:00.000Z');
        expect(mockConversation.create.mock.calls[0][0].metadata.last_inbound_at).toBe(customerAt);
    });

    test('never moves last_inbound_at backwards when existing consent/UI clock is newer', async () => {
        const newerExisting = iso(30 * 60 * 1000);
        consentCustomer.messaging_consent = {
            facebook: {
                opted_in: true,
                opted_out_at: null,
                last_inbound_at: newerExisting,
            },
        };

        await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_window_old',
            rawMessages: rawThread({ customerAt: iso(2 * 3600 * 1000), pageAt: iso(3600 * 1000) }),
        });

        expect(consentCustomer.save).not.toHaveBeenCalled();
        expect(consentCustomer.messaging_consent.facebook.last_inbound_at).toBe(newerExisting);
        const meta = mockConversation.create.mock.calls[0][0].metadata;
        expect(meta.last_inbound_at).toBe(newerExisting);
    });

    test('respects STOP: keeps opted_out_at/opted_in untouched while advancing only the window time', async () => {
        const customerAt = iso(3600 * 1000);
        const stoppedAt = '2026-11-01T00:00:00.000Z';
        consentCustomer.messaging_consent = {
            facebook: {
                opted_in: false,
                opted_in_at: '2026-01-01T00:00:00.000Z',
                opted_out_at: stoppedAt,
                last_inbound_at: '2026-06-01T00:00:00.000Z',
            },
        };

        await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_stop',
            rawMessages: rawThread({ customerAt, pageAt: iso(1800 * 1000) }),
        });

        expect(consentCustomer.messaging_consent.facebook).toEqual({
            opted_in: false,
            opted_in_at: '2026-01-01T00:00:00.000Z',
            opted_out_at: stoppedAt,
            last_inbound_at: customerAt,
        });
    });

    test('creates no consent record when none exists (no opt-in) and leaves UI clock closed', async () => {
        await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_no_consent',
            rawMessages: rawThread(),
        });

        expect(consentCustomer.save).not.toHaveBeenCalled();
        expect(consentCustomer.messaging_consent).toBeNull();
        expect(mockConversation.create.mock.calls[0][0].metadata).not.toHaveProperty('last_inbound_at');
    });

    test('Page-only imported thread carries no last_inbound_at even when it has valid messages', async () => {
        mockConversation.findOne.mockResolvedValue(null);
        const result = await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_page_only_valid',
            // A customer row exists with an invalid timestamp, so only the Page
            // message is persisted; there is no customer message in the thread.
            rawMessages: [
                { id: 'm_cust_bad', createdTime: 'invalid', fromId: 'psid-1', text: 'x', attachments: [] },
                { id: 'm_page_only', createdTime: iso(3600 * 1000), fromId: PAGE_ID, text: 'Page only', attachments: [] },
            ],
        });
        expect(result.messagesImported).toBe(1);
        const created = mockConversation.create.mock.calls[0][0];
        expect(created.metadata).not.toHaveProperty('last_inbound_at');
        expect(consentCustomer.save).not.toHaveBeenCalled();
        expect(mockMessage.create.mock.calls[0][0].sender).toBe('business');
    });
});

describe('importConversationThread — dedupe under the shared advisory lock', () => {
    test('dedupes against BOTH external_id and provider_message_id across this customer/page conversations', async () => {
        const existingConversation = {
            id: CONV_ID,
            shop_id: SHOP_ID,
            customer_id: CUSTOMER_ID,
            meta_channel_id: CHANNEL_ID,
            provider_conversation_id: 't_1',
            is_history_import: true,
            metadata: {
                source: 'history_import',
                history_import: { partial: true },
                last_message_at: '2026-12-20T10:05:00.000Z',
                last_actual_message: 'Page reply',
                unreadCount: 0,
            },
            updatedAt: new Date('2026-12-20T10:05:00.000Z'),
        };
        mockConversation.findOne.mockResolvedValue(existingConversation);
        mockConversation.findAll.mockResolvedValue([{ id: CONV_ID }]);
        mockMessage.findAll.mockResolvedValue([
            { id: 'db-1', conversation_id: CONV_ID, external_id: 'm_customer_1', provider_message_id: null },
            { id: 'db-2', conversation_id: CONV_ID, external_id: null, provider_message_id: 'm_page_1' },
        ]);

        const fixedRaw = rawThread({
            customerAt: '2026-12-20T10:00:00.000Z',
            pageAt: '2026-12-20T10:05:00.000Z',
        });
        const result = await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_1',
            rawMessages: fixedRaw,
        });

        expect(result).toMatchObject({ createdConversation: false, messagesSeen: 2, messagesImported: 0, messagesSkipped: 2 });
        expect(mockLockInboundConversationKey).toHaveBeenCalledTimes(1);
        const dedupeWhere = mockMessage.findAll.mock.calls[0][0].where;
        expect(dedupeWhere[Op.or]).toEqual([
            { external_id: { [Op.in]: ['m_customer_1', 'm_page_1'] } },
            { provider_message_id: { [Op.in]: ['m_customer_1', 'm_page_1'] } },
        ]);
        expect(mockMessage.create).not.toHaveBeenCalled();
        expect(mockConversation.create).not.toHaveBeenCalled();
        // Same newest timestamp: updated_at is pinned to the real stored time
        // (never import-time NOW()) rather than moving backwards or forwards.
        const pinnedUpdates = mockSequelize.query.mock.calls.filter(([sql]) => /SET updated_at = :updatedAt/.test(sql));
        expect(pinnedUpdates.length).toBeGreaterThanOrEqual(1);
        for (const [, options] of pinnedUpdates) {
            expect(options.replacements.updatedAt.toISOString()).toBe('2026-12-20T10:05:00.000Z');
        }
    });

    test('rerun is idempotent after importing new messages (no duplicates, updated_at stays real)', async () => {
        const fixedRaw = rawThread({
            customerAt: '2026-12-20T10:00:00.000Z',
            pageAt: '2026-12-20T10:05:00.000Z',
        });
        const existingConversation = {
            id: CONV_ID,
            shop_id: SHOP_ID,
            customer_id: CUSTOMER_ID,
            meta_channel_id: CHANNEL_ID,
            provider_conversation_id: 't_1',
            is_history_import: true,
            metadata: {
                source: 'history_import',
                history_import: { partial: true },
                last_message_at: fixedRaw[0].createdTime,
                last_actual_message: 'Older preview',
                unreadCount: 0,
            },
            updatedAt: new Date(fixedRaw[0].createdTime),
        };
        mockConversation.findOne.mockResolvedValue(existingConversation);
        mockConversation.findAll.mockResolvedValue([{ id: CONV_ID }]);
        mockMessage.findAll.mockResolvedValueOnce([
            { id: 'db-1', conversation_id: CONV_ID, external_id: 'm_customer_1', provider_message_id: null },
        ]);

        const firstRun = await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_1',
            rawMessages: fixedRaw,
        });
        expect(firstRun).toMatchObject({ messagesImported: 1, messagesSkipped: 1 });
        expect(mockMessage.create).toHaveBeenCalledTimes(1);
        expect(mockMessage.create.mock.calls[0][0].external_id).toBe('m_page_1');
        // Newer imported message moved updated_at forward to its REAL time only.
        const updatedAtCall = mockSequelize.query.mock.calls.find(([sql]) => /SET updated_at = :updatedAt/.test(sql));
        expect(updatedAtCall).toBeTruthy();
        expect(updatedAtCall[1].replacements.updatedAt.toISOString()).toBe(fixedRaw[1].createdTime);

        // Simulate persisted DB state from the first run.
        existingConversation.updatedAt = new Date(fixedRaw[1].createdTime);
        existingConversation.metadata.last_message_at = fixedRaw[1].createdTime;
        existingConversation.metadata.last_actual_message = 'Page reply';

        // Second run sees both mids already stored -> no new writes.
        mockMessage.create.mockClear();
        mockSequelize.query.mockClear();
        mockMessage.findAll.mockResolvedValueOnce([
            { id: 'db-1', conversation_id: CONV_ID, external_id: 'm_customer_1', provider_message_id: null },
            { id: 'db-2', conversation_id: CONV_ID, external_id: 'm_page_1', provider_message_id: 'm_page_1' },
        ]);
        const secondRun = await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_1',
            rawMessages: fixedRaw,
        });
        expect(secondRun.messagesImported).toBe(0);
        expect(mockMessage.create).not.toHaveBeenCalled();
        const rerunUpdates = mockSequelize.query.mock.calls.filter(([sql]) => /SET updated_at = :updatedAt/.test(sql));
        expect(rerunUpdates.length).toBeGreaterThanOrEqual(1);
        for (const [, options] of rerunUpdates) {
            expect(options.replacements.updatedAt.toISOString()).toBe(fixedRaw[1].createdTime);
        }
    });

    test('reuses an existing live conversation that already owns a provider mid and links the thread id', async () => {
        const liveConversation = {
            id: 'live-conv',
            shop_id: SHOP_ID,
            customer_id: CUSTOMER_ID,
            meta_channel_id: CHANNEL_ID,
            provider_conversation_id: null,
            is_history_import: false,
            metadata: { source: 'webhook', unreadCount: 1 },
            updatedAt: new Date('2026-12-20T10:04:00.000Z'),
        };
        mockConversation.findOne
            .mockResolvedValueOnce(null) // lookup by provider thread id
            .mockResolvedValueOnce(liveConversation); // owner of existing mid
        mockConversation.findAll.mockResolvedValue([{ id: 'live-conv' }]);
        mockMessage.findAll.mockResolvedValue([
            { id: 'db-live', conversation_id: 'live-conv', external_id: 'm_customer_1', provider_message_id: null },
        ]);

        const result = await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_live',
            rawMessages: rawThread(),
        });

        expect(result).toMatchObject({ createdConversation: false, messagesImported: 1, messagesSkipped: 1 });
        expect(mockConversation.create).not.toHaveBeenCalled();
        const linkUpdate = mockSequelize.query.mock.calls.find(([sql]) => /SET provider_conversation_id = :providerId/.test(sql));
        expect(linkUpdate).toBeTruthy();
        expect(linkUpdate[1].replacements).toMatchObject({ providerId: 't_live', id: 'live-conv' });
        expect(mockMessage.create).toHaveBeenCalledWith(expect.objectContaining({
            conversation_id: 'live-conv',
            external_id: 'm_page_1',
            is_history_import: true,
        }), { transaction: mockTx });
        // Live unread/status are never changed by the import.
        const patch = mockConversation.update.mock.calls[0][0];
        expect(patch.metadata.unreadCount).toBe(1);
        expect(patch).not.toHaveProperty('status');
        expect(patch).not.toHaveProperty('hitl');
    });

    test('does not overwrite a live conversation preview/updated_at with older imported messages', async () => {
        const liveConversation = {
            id: 'live-conv',
            shop_id: SHOP_ID,
            customer_id: CUSTOMER_ID,
            meta_channel_id: CHANNEL_ID,
            provider_conversation_id: 't_live',
            is_history_import: false,
            metadata: {
                source: 'webhook',
                unreadCount: 2,
                last_message_at: '2026-12-24T00:00:00.000Z',
                last_actual_message: 'Live latest message',
                last_inbound_at: '2026-12-24T00:00:00.000Z',
            },
            updatedAt: new Date('2026-12-24T00:00:00.000Z'),
        };
        mockConversation.findOne.mockResolvedValue(liveConversation);
        mockConversation.findAll.mockResolvedValue([{ id: 'live-conv' }]);
        mockMessage.findAll.mockResolvedValue([]);

        await service.importConversationThread({
            shopId: SHOP_ID,
            channel,
            providerConversationId: 't_live',
            rawMessages: rawThread({
                customerAt: '2026-12-20T10:00:00.000Z',
                pageAt: '2026-12-20T10:05:00.000Z',
            }),
        });

        const patch = mockConversation.update.mock.calls[0][0];
        expect(patch).not.toHaveProperty('message');
        expect(patch.metadata.last_actual_message).toBe('Live latest message');
        expect(patch.metadata.last_message_at).toBe('2026-12-24T00:00:00.000Z');
        expect(patch.metadata.last_inbound_at).toBe('2026-12-24T00:00:00.000Z');
        expect(patch.metadata.unreadCount).toBe(2);
        const pinnedUpdates = mockSequelize.query.mock.calls.filter(([sql]) => /SET updated_at = :updatedAt/.test(sql));
        expect(pinnedUpdates.length).toBeGreaterThanOrEqual(1);
        for (const [, options] of pinnedUpdates) {
            // Never moved back to the older imported time and never set to import-time now.
            expect(options.replacements.updatedAt.toISOString()).toBe('2026-12-24T00:00:00.000Z');
        }
    });
});

describe('processHistoryImportJob — paging, limits, resume, pacing, errors', () => {
    function job(overrides = {}) {
        return {
            data: { shopId: SHOP_ID, channelId: CHANNEL_ID },
            attemptsMade: 0,
            opts: { attempts: 4 },
            ...overrides,
        };
    }

    function setupRow(overrides = {}) {
        const row = makeImportRow(overrides);
        mockMetaHistoryImport.findOne.mockResolvedValue(row);
        return row;
    }

    const recent = (id, msAgo = 3600 * 1000) => ({
        id,
        updatedTime: new Date(Date.now() - msAgo).toISOString(),
    });

    test('walks conversations pages with cursor, limits messages to 20, and completes', async () => {
        const row = setupRow();
        mockProvider.readHistoryConversationsPage
            .mockResolvedValueOnce({
                conversations: [recent('t_1'), recent('t_2')],
                nextCursor: 'cursor-page-2',
                hasMore: true,
            })
            .mockResolvedValueOnce({
                conversations: [recent('t_3')],
                nextCursor: null,
                hasMore: false,
            });
        // Provider returns 25 rows (ignores limit) — service must slice to 20.
        mockProvider.readHistoryMessages.mockResolvedValue(
            Array.from({ length: 25 }, () => ({ id: null, createdTime: null, fromId: null, text: '', attachments: [] })),
        );

        const result = await service.processHistoryImportJob(job());

        expect(result.status).toBe('COMPLETED');
        expect(mockProvider.readHistoryConversationsPage).toHaveBeenCalledTimes(2);
        expect(mockProvider.readHistoryConversationsPage.mock.calls[0][0]).toEqual(expect.objectContaining({
            after: null,
            limit: 25,
        }));
        expect(mockProvider.readHistoryConversationsPage.mock.calls[1][0]).toEqual(expect.objectContaining({
            after: 'cursor-page-2',
            limit: 25,
        }));
        expect(mockProvider.readHistoryMessages).toHaveBeenCalledTimes(3);
        for (const call of mockProvider.readHistoryMessages.mock.calls) {
            expect(call[0]).toEqual(expect.objectContaining({ limit: 20 }));
        }
        expect(row.pages_fetched).toBe(2);
        expect(row.conversations_seen).toBe(3);
        expect(row.messages_seen).toBe(60); // 3 conversations x sliced 20 (not 25)
        expect(row.messages_skipped).toBe(60);
        expect(row.status).toBe('COMPLETED');
        expect(row.next_cursor).toBeNull();
        expect(row.completed_at).toBeInstanceOf(Date);
        expect(row.partial).toBe(true);
        expect(row.started_at).toBeTruthy();
    });

    test('stops at the 90-day cutoff without fetching older conversations', async () => {
        const row = setupRow();
        const old = { id: 't_old', updatedTime: new Date(Date.now() - 91 * 24 * 3600 * 1000).toISOString() };
        mockProvider.readHistoryConversationsPage.mockResolvedValue({
            conversations: [recent('t_recent'), old, recent('t_after_old')],
            nextCursor: 'c2',
            hasMore: true,
        });
        mockProvider.readHistoryMessages.mockResolvedValue([]);

        const result = await service.processHistoryImportJob(job());

        expect(result.status).toBe('COMPLETED');
        expect(mockProvider.readHistoryConversationsPage).toHaveBeenCalledTimes(1);
        expect(mockProvider.readHistoryMessages).toHaveBeenCalledTimes(1);
        expect(mockProvider.readHistoryMessages.mock.calls[0][0].conversationId).toBe('t_recent');
        expect(row.conversations_seen).toBe(1);
        expect(row.status).toBe('COMPLETED');
        expect(row.next_cursor).toBeNull();
    });

    test('caps at 200 conversations per Page and marks the import partial', async () => {
        const row = setupRow();
        const many = Array.from({ length: 201 }, (_, index) => recent(`t_${index}`));
        mockProvider.readHistoryConversationsPage.mockResolvedValue({
            conversations: many,
            nextCursor: 'more',
            hasMore: true,
        });
        mockProvider.readHistoryMessages.mockResolvedValue([]);

        const result = await service.processHistoryImportJob(job());

        expect(result.status).toBe('COMPLETED');
        expect(row.conversations_seen).toBe(200);
        expect(mockProvider.readHistoryMessages).toHaveBeenCalledTimes(200);
        expect(row.partial).toBe(true);
        expect(row.status).toBe('COMPLETED');
    });

    test('saves the page cursor and resumes from it after a transient failure', async () => {
        const row = setupRow();
        mockProvider.readHistoryConversationsPage
            .mockResolvedValueOnce({ conversations: [recent('t_1')], nextCursor: 'cursor-page-2', hasMore: true })
            .mockRejectedValueOnce(Object.assign(new Error('temporary'), {
                code: 'HISTORY_IMPORT_UNAVAILABLE',
                details: { kind: 'transient', retryable: true },
            }));
        mockProvider.readHistoryMessages.mockResolvedValue([]);

        await expect(service.processHistoryImportJob(job({ attemptsMade: 0, opts: { attempts: 4 } })))
            .rejects.toThrow('temporary');

        expect(row.next_cursor).toBe('cursor-page-2');
        expect(row.status).toBe('RUNNING');
        expect(row.error_code).toBe('TEMPORARILY_UNAVAILABLE');
        expect(row.error_kind).toBe('temporary');

        // Retry resumes with the saved cursor (does not restart from page 1).
        mockProvider.readHistoryConversationsPage.mockReset();
        mockProvider.readHistoryConversationsPage.mockResolvedValueOnce({
            conversations: [recent('t_2')],
            nextCursor: null,
            hasMore: false,
        });
        const result = await service.processHistoryImportJob(job({ attemptsMade: 1, opts: { attempts: 4 } }));
        expect(result.status).toBe('COMPLETED');
        expect(mockProvider.readHistoryConversationsPage).toHaveBeenCalledTimes(1);
        expect(mockProvider.readHistoryConversationsPage.mock.calls[0][0].after).toBe('cursor-page-2');
        expect(row.error_code).toBeNull();
        expect(row.status).toBe('COMPLETED');
    });

    test('retry mid-page resumes the saved page without recounting conversations (200 cap accurate)', async () => {
        const row = setupRow();
        const page = {
            conversations: [recent('t_1'), recent('t_2'), recent('t_3')],
            nextCursor: null,
            hasMore: false,
        };
        mockProvider.readHistoryConversationsPage.mockResolvedValueOnce(page);
        let t2Failures = 1;
        mockProvider.readHistoryMessages.mockImplementation(async ({ conversationId }) => {
            if (conversationId === 't_2' && t2Failures > 0) {
                t2Failures -= 1;
                throw Object.assign(new Error('temporary mid-page'), {
                    code: 'HISTORY_IMPORT_UNAVAILABLE',
                    details: { kind: 'transient', retryable: true },
                });
            }
            return [];
        });

        await expect(service.processHistoryImportJob(job({ attemptsMade: 0, opts: { attempts: 4 } })))
            .rejects.toThrow('temporary mid-page');

        // First conversation persisted; the fetched page is saved with the
        // remaining [t_2, t_3] and the count reflects only t_1.
        expect(row.pages_fetched).toBe(1);
        expect(row.conversations_seen).toBe(1);
        expect(row.pending_page).toEqual({
            nextCursor: null,
            hasMore: false,
            conversations: [
                { id: 't_2', updatedTime: expect.any(String) },
                { id: 't_3', updatedTime: expect.any(String) },
            ],
        });
        expect(row.status).toBe('RUNNING');

        // Retry: must consume the saved pending page and NOT refetch the
        // conversations edge (which would recount t_1 towards the 200 cap).
        mockProvider.readHistoryConversationsPage.mockClear();
        const result = await service.processHistoryImportJob(job({ attemptsMade: 1, opts: { attempts: 4 } }));

        expect(result.status).toBe('COMPLETED');
        expect(mockProvider.readHistoryConversationsPage).not.toHaveBeenCalled();
        expect(row.pages_fetched).toBe(1);
        expect(row.conversations_seen).toBe(3); // t_1 counted once + t_2 + t_3
        expect(row.pending_page).toBeNull();
        expect(row.next_cursor).toBeNull();
        const seenCalls = mockProvider.readHistoryMessages.mock.calls.map(([arg]) => arg.conversationId);
        expect(seenCalls.filter((id) => id === 't_1')).toHaveLength(1);
        expect(seenCalls.filter((id) => id === 't_2')).toHaveLength(2); // failed attempt + retry
        expect(seenCalls.filter((id) => id === 't_3')).toHaveLength(1);
    });

    test('marks FAILED with reconnect_required on permission and token errors (no retry throw)', async () => {
        for (const [errorCode, expected] of [
            ['HISTORY_IMPORT_PERMISSION_DENIED', 'PERMISSION_DENIED'],
            ['HISTORY_IMPORT_TOKEN_INVALID', 'TOKEN_INVALID'],
        ]) {
            jest.clearAllMocks();
            mockMetaChannel.findOne.mockResolvedValue(channel);
            const row = setupRow();
            mockProvider.readHistoryConversationsPage.mockRejectedValueOnce({
                code: errorCode,
                details: { kind: errorCode === 'HISTORY_IMPORT_TOKEN_INVALID' ? 'token_invalid' : 'permission' },
            });
            const result = await service.processHistoryImportJob(job());
            expect(result.status).toBe('FAILED');
            expect(row.status).toBe('FAILED');
            expect(row.error_code).toBe(expected);
            expect(row.error_kind).toBe('reconnect_required');
            expect(row.next_cursor).toBeNull();
        }
    });

    test('records temporary failure after the final BullMQ attempt', async () => {
        const row = setupRow();
        mockProvider.readHistoryConversationsPage.mockRejectedValueOnce(new Error('network blip'));
        const result = await service.processHistoryImportJob(job({ attemptsMade: 3, opts: { attempts: 4 } }));
        expect(result.status).toBe('FAILED');
        expect(row.status).toBe('FAILED');
        expect(row.error_code).toBe('TEMPORARILY_UNAVAILABLE');
        expect(row.error_kind).toBe('temporary');
    });

    test('aborts without provider calls when the feature gate is off or the channel disconnects mid-run', async () => {
        const row = setupRow();
        mockIsHistoryImportAvailable.mockResolvedValueOnce(false);
        expect((await service.processHistoryImportJob(job())).skipped).toBe('GATE_OFF');
        expect(row.status).toBe('FAILED');
        expect(row.error_code).toBe('FEATURE_DISABLED');
        expect(mockProvider.readHistoryConversationsPage).not.toHaveBeenCalled();

        jest.clearAllMocks();
        mockIsHistoryImportAvailable.mockResolvedValue(true);
        mockMetaChannel.findOne
            .mockResolvedValueOnce(channel)
            .mockResolvedValueOnce({ ...channel, status: 'DISCONNECTED' });
        const row2 = setupRow();
        const result = await service.processHistoryImportJob(job());
        expect(result.skipped).toBe('CHANNEL_NOT_CONNECTED');
        expect(row2.status).toBe('FAILED');
        expect(row2.error_code).toBe('CHANNEL_NOT_CONNECTED');
        expect(row2.error_kind).toBe('reconnect_required');
        expect(mockProvider.readHistoryConversationsPage).not.toHaveBeenCalled();
    });

    test('paces Graph calls sequentially (one in flight, delay honored between calls)', async () => {
        process.env.META_HISTORY_IMPORT_GRAPH_DELAY_MS = '25';
        const row = setupRow();
        let active = 0;
        let maxActive = 0;
        const track = async (result) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((resolve) => setTimeout(resolve, 1));
            active -= 1;
            return result;
        };
        mockProvider.readHistoryConversationsPage.mockImplementation(() => track({
            conversations: [recent('t_1'), recent('t_2')],
            nextCursor: null,
            hasMore: false,
        }));
        mockProvider.readHistoryMessages.mockImplementation(() => track([]));

        const started = Date.now();
        const result = await service.processHistoryImportJob(job());
        const elapsed = Date.now() - started;

        expect(result.status).toBe('COMPLETED');
        expect(row.status).toBe('COMPLETED');
        expect(maxActive).toBe(1);
        // 3 Graph calls => 2 inter-call delays of 25ms (allow timer slack).
        expect(elapsed).toBeGreaterThanOrEqual(40);
        process.env.META_HISTORY_IMPORT_GRAPH_DELAY_MS = '0';
    });
});

describe('history import gates, start/resume and auto-enqueue', () => {
    test('startHistoryImport enforces env+shop gate and portfolio connection eligibility', async () => {
        mockIsHistoryImportAvailable.mockResolvedValueOnce(false);
        await expect(service.startHistoryImport({ shopId: SHOP_ID, channel })).rejects.toMatchObject({
            code: 'FEATURE_DISABLED',
            statusCode: 409,
        });

        mockIsHistoryImportAvailable.mockResolvedValue(true);
        await expect(service.startHistoryImport({
            shopId: SHOP_ID,
            channel: { ...channel, connection_path: 'ordinary' },
        })).rejects.toMatchObject({ code: 'HISTORY_IMPORT_PORTFOLIO_REQUIRED', statusCode: 409 });
        await expect(service.startHistoryImport({
            shopId: SHOP_ID,
            channel: { ...channel, connection_path: null },
        })).rejects.toMatchObject({ code: 'HISTORY_IMPORT_PORTFOLIO_REQUIRED' });
        expect(mockEnqueueHistoryImport).not.toHaveBeenCalled();
    });

    test('startHistoryImport creates a queued row, enqueues once, and resumes failed rows from the saved cursor', async () => {
        const created = makeImportRow({ status: 'QUEUED', next_cursor: null });
        mockMetaHistoryImport.findOne.mockResolvedValueOnce(null);
        mockMetaHistoryImport.create.mockResolvedValueOnce(created);

        const status = await service.startHistoryImport({ shopId: SHOP_ID, channel });
        expect(status).toMatchObject({ status: 'QUEUED', eligible: true, partial: true });
        expect(mockMetaHistoryImport.create).toHaveBeenCalledWith(expect.objectContaining({
            shop_id: SHOP_ID,
            channel_id: CHANNEL_ID,
            status: 'QUEUED',
            partial: true,
        }));
        expect(mockEnqueueHistoryImport).toHaveBeenCalledWith({ shopId: SHOP_ID, channelId: CHANNEL_ID, delayMs: 0 });

        // Already running/completed rows: completed is not re-queued.
        mockEnqueueHistoryImport.mockClear();
        const completed = makeImportRow({ status: 'COMPLETED', next_cursor: null });
        mockMetaHistoryImport.findOne.mockResolvedValueOnce(completed);
        const completedStatus = await service.startHistoryImport({ shopId: SHOP_ID, channel });
        expect(completedStatus.status).toBe('COMPLETED');
        expect(mockEnqueueHistoryImport).not.toHaveBeenCalled();

        // Failed row resumes with its saved cursor preserved.
        const failed = makeImportRow({ status: 'FAILED', next_cursor: 'cursor-x', error_code: 'TEMPORARILY_UNAVAILABLE', error_kind: 'temporary' });
        mockMetaHistoryImport.findOne.mockResolvedValueOnce(failed);
        const resumed = await service.startHistoryImport({ shopId: SHOP_ID, channel });
        expect(resumed.status).toBe('QUEUED');
        expect(failed.next_cursor).toBe('cursor-x');
        expect(failed.error_code).toBeNull();
        expect(mockEnqueueHistoryImport).toHaveBeenCalledTimes(1);
    });

    test('autoEnqueueAfterConnect only runs when the gate is on and the channel is portfolio-connected', async () => {
        mockIsHistoryImportAvailable.mockResolvedValueOnce(false);
        expect(await service.autoEnqueueAfterConnect({ channel, shopId: SHOP_ID })).toEqual({
            enqueued: false,
            reason: 'GATE_OFF',
        });
        expect(mockEnqueueHistoryImport).not.toHaveBeenCalled();

        mockIsHistoryImportAvailable.mockResolvedValue(true);
        expect(await service.autoEnqueueAfterConnect({
            channel: { ...channel, connection_path: 'ordinary' },
            shopId: SHOP_ID,
        })).toEqual({ enqueued: false, reason: 'NOT_ELIGIBLE' });

        mockMetaHistoryImport.findOne.mockResolvedValueOnce(null);
        mockMetaHistoryImport.create.mockResolvedValueOnce(makeImportRow());
        expect(await service.autoEnqueueAfterConnect({ channel, shopId: SHOP_ID })).toEqual({
            enqueued: true,
            resumed: false,
        });
        expect(mockEnqueueHistoryImport).toHaveBeenCalledTimes(1);
    });

    test('cancelForChannel removes the job and marks unfinished rows cancelled; disconnect keeps data path untouched', async () => {
        const row = makeImportRow({ status: 'RUNNING' });
        mockMetaHistoryImport.findOne.mockResolvedValue(row);
        await service.cancelForChannel({ channelId: CHANNEL_ID, shopId: SHOP_ID });
        expect(mockRemoveHistoryImportJob).toHaveBeenCalledWith(CHANNEL_ID);
        expect(row.status).toBe('FAILED');
        expect(row.error_code).toBe('CHANNEL_DISCONNECTED');
        expect(row.error_kind).toBe('cancelled');
    });
});
