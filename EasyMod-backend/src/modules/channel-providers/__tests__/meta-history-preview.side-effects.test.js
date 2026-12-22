'use strict';

/**
 * M2-06 — runtime negative control for read-only history preview.
 *
 * Uses controlled fakes to snapshot every side-effect category named by the
 * design (messages, Inbox, conversation creation, customer/consent writes,
 * persisted tokens, queues, AI, SSE, unread counters, orders, billing,
 * notifications, subscriptions, send/reply, AUTO) before and after two preview
 * reads through the real service and real provider adapter. The control itself
 * is proven by a deliberate local test-double violation that MUST be caught.
 */

const axios = require('axios');

const sideEffects = {
    messageCreate: jest.fn(),
    inboxWrite: jest.fn(),
    conversationCreate: jest.fn(),
    customerWrite: jest.fn(),
    consentWrite: jest.fn(),
    tokenPersist: jest.fn(),
    queueAdd: jest.fn(),
    aiChat: jest.fn(),
    sseEmit: jest.fn(),
    unreadIncrement: jest.fn(),
    orderWrite: jest.fn(),
    billingWrite: jest.fn(),
    notificationWrite: jest.fn(),
    subscriptionWrite: jest.fn(),
    sendReply: jest.fn(),
    autoModeWrite: jest.fn(),
};

jest.mock('axios');
jest.mock('../meta-authorization-recovery.service', () => ({ recoverInvalidToken: jest.fn() }));

const mockCustomer = {
    findAll: jest.fn(),
    findOne: jest.fn(),
    findOrCreate: jest.fn(),
    create: jest.fn(),
    bulkCreate: jest.fn(),
    update: jest.fn(),
};
jest.mock('../../customer/customer.entity', () => mockCustomer);

const mockProvider = { previewHistory: jest.fn() };
jest.mock('../provider.registry', () => ({ getProvider: jest.fn(() => mockProvider) }));

const MetaMessengerProvider = require('../providers/MetaMessengerProvider');
const service = require('../meta-history-preview.service');

const PAGE_ID = 'page-secret-id-9911';
const USER_PSID = 'psid-secret-7744';
const PAGE_TOKEN = 'FAKE_PAGE_TOKEN_SENTINEL_HISTORY';
const channel = {
    id: 'channel-1',
    platform: 'facebook',
    meta_asset_id: PAGE_ID,
    page_access_token_ct: PAGE_TOKEN,
};

function snapshotSideEffects() {
    return Object.fromEntries(Object.entries(sideEffects).map(([name, spy]) => [name, spy.mock.calls.length]));
}

function assertNoSideEffects(before, after) {
    const changed = Object.keys(before).filter((name) => before[name] !== after[name]);
    if (changed.length > 0) {
        const error = new Error(`HISTORY_SIDE_EFFECT_DETECTED:${changed.join(',')}`);
        error.code = 'HISTORY_SIDE_EFFECT_DETECTED';
        error.changed = changed;
        throw error;
    }
}

async function withSideEffectControl(operation) {
    const before = snapshotSideEffects();
    try {
        return await operation();
    } finally {
        const after = snapshotSideEffects();
        assertNoSideEffects(before, after);
    }
}

function graphFixture() {
    return {
        conversations: {
            data: {
                data: [{ id: 'thread-raw-secret', updated_time: '2026-12-01T10:00:00Z' }],
                paging: {},
            },
        },
        messages: {
            data: {
                data: [
                    {
                        id: 'message-raw-secret-1',
                        from: { id: USER_PSID },
                        to: { id: PAGE_ID },
                        message: 'Hello from customer',
                        created_time: '2026-12-01T09:58:00Z',
                    },
                    {
                        id: 'message-raw-secret-2',
                        from: { id: PAGE_ID },
                        to: { id: USER_PSID },
                        message: 'Reply from page',
                        created_time: '2026-12-01T09:59:00Z',
                    },
                ],
                paging: {},
            },
        },
    };
}

describe('M2-06 runtime negative control — history preview side effects', () => {
    let warnSpy;
    let logSpy;
    let errorSpy;

    beforeEach(() => {
        jest.clearAllMocks();
        for (const spy of Object.values(sideEffects)) spy.mockClear();
        mockCustomer.findAll.mockResolvedValue([{ channel_user_id: USER_PSID, name: 'Known buyer' }]);
        const fixture = graphFixture();
        axios.get.mockImplementation(async (url) => {
            if (String(url).endsWith('/conversations')) return fixture.conversations;
            if (String(url).endsWith('/messages')) return fixture.messages;
            throw new Error('unexpected URL');
        });
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        warnSpy.mockRestore();
        logSpy.mockRestore();
        errorSpy.mockRestore();
    });

    test('two previews through the real provider adapter trigger zero side effects and leak no identifiers', async () => {
        const realProvider = new MetaMessengerProvider();
        mockProvider.previewHistory.mockImplementation((args) => realProvider.previewHistory(args));

        const [first, second] = await withSideEffectControl(async () => {
            const one = await service.previewHistory({ channel, shopId: 'shop-1' });
            const two = await service.previewHistory({ channel, shopId: 'shop-1' });
            return [one, two];
        });

        for (const spy of Object.values(sideEffects)) expect(spy).not.toHaveBeenCalled();
        for (const spy of [mockCustomer.findOne, mockCustomer.findOrCreate, mockCustomer.create, mockCustomer.bulkCreate, mockCustomer.update]) {
            expect(spy).not.toHaveBeenCalled();
        }

        expect(first.threads).toHaveLength(1);
        expect(first.threads[0].messages.map((message) => message.direction)).toEqual(['inbound', 'outbound']);
        expect(second.threads).toHaveLength(1);

        // Only read-only Graph GET calls happened.
        expect(axios.get).toHaveBeenCalledTimes(4);
        for (const [url, config] of axios.get.mock.calls) {
            expect(String(url)).toMatch(/\/(conversations|messages)$/);
            expect(config.params).toEqual(expect.objectContaining({ access_token: PAGE_TOKEN }));
        }

        const logs = JSON.stringify([...warnSpy.mock.calls, ...logSpy.mock.calls, ...errorSpy.mock.calls]);
        for (const surface of [JSON.stringify(first), JSON.stringify(second), logs]) {
            expect(surface).not.toContain(PAGE_ID);
            expect(surface).not.toContain(USER_PSID);
            expect(surface).not.toContain(PAGE_TOKEN);
            expect(surface).not.toContain('thread-raw-secret');
            expect(surface).not.toContain('message-raw-secret');
        }
        // Customer-visible message text is the product surface, never a log line.
        expect(logs).not.toContain('Hello from customer');
    });

    test('the control catches a deliberate local test-double violation', async () => {
        mockProvider.previewHistory.mockImplementation(async () => {
            sideEffects.queueAdd({ job: 'message-processing' });
            sideEffects.sendReply({ text: 'should never happen' });
            return { threads: [], hasMoreThreads: false };
        });

        await expect(withSideEffectControl(() => service.previewHistory({ channel, shopId: 'shop-1' })))
            .rejects.toMatchObject({
                code: 'HISTORY_SIDE_EFFECT_DETECTED',
                changed: ['queueAdd', 'sendReply'],
            });
        expect(sideEffects.queueAdd).toHaveBeenCalledTimes(1);
        expect(sideEffects.sendReply).toHaveBeenCalledTimes(1);
    });
});
