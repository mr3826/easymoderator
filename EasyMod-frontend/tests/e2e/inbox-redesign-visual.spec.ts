/**
 * Inbox redesign — accepted layout + state proofs (mock-only, registered in CI).
 *
 * Fixture matches production flags for a PRO/owner shop:
 *  - subscription claim `ai.draft_reply` available (advanced AI: Take over,
 *    Resume AI, AI draft tool)
 *  - STOREFRONT addon enabled+eligible (Buy link tool)
 *  - list envelope `interaction_choices: true` (Product card tool)
 *  - customer-intelligence pilot ON (relationship facts / history)
 *  - healthy SSE connection (stub EventSource that opens)
 *
 * Writes screenshots to INBOX_SHOT_DIR (default test-results/inbox-screenshots).
 * Covers:
 *  A. English geometry contract at 1440 / 1366 / 1024 / 390.
 *  B. Bangla 1440×900 + 390×844 proofs for states 1–11 from the follow-up.
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const SHOT_DIR = process.env.INBOX_SHOT_DIR || path.join(process.cwd(), 'test-results', 'inbox-screenshots');
const mockUser = { id: 'user-1', full_name: 'Test Owner', email: 'owner@shop.bd' };
const mockShop = { id: 'shop-1', unique_code: 'SHOP1', shop_name: 'My BD Shop', role: 'owner' };

const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

const PAGE1 = { id: 'mc-1', displayName: 'Rahim Fashion BD', platform: 'facebook' };
const PAGE2 = { id: 'mc-2', displayName: 'Rahim Store BD', platform: 'facebook' };

const conv = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id,
    customer_id: `cust-${id}`,
    customer: { id: `cust-${id}`, name, channel_user_id: `psid-${id}`, phone: '01712345678' },
    channel: 'messenger',
    meta_channel_id: PAGE1.id,
    metaChannel: PAGE1,
    status: 'active',
    title: name,
    lastMessage: 'hello',
    unreadCount: 0,
    created_at: iso(48 * HOUR),
    updated_at: iso(2 * MIN), // updated_at is NOT the latest-message clock anymore
    ...extra,
});

// Production-like fixture: needs_merchant_reply comes from the server predicate;
// last_inbound_at is the latest customer inbound message (single source for the
// row time, "last active" and the 24h reply window).
const conversations = [
    conv('conv-open', 'Nusrat Jahan', {
        needs_merchant_reply: true,
        needs_merchant_reply_reason: 'CUSTOMER_UNANSWERED',
        unreadCount: 1,
        lastMessage: 'delivery charge koto?',
        last_inbound_at: iso(30 * MIN),
    }),
    conv('conv-me', 'Sadia Akhtar', {
        hitl: true,
        assignee_id: 'user-1',
        assignee: { id: 'user-1', name: 'Test Owner', email: 'owner@shop.bd' },
        needs_merchant_reply: true,
        needs_merchant_reply_reason: 'HITL_REQUIRED',
        lastMessage: 'উত্তরা',
        last_inbound_at: iso(2.5 * HOUR),
    }),
    conv('conv-long', 'Mohammad Abdur Rahman Chowdhury Bhuiyan Talukder', {
        hitl: true,
        assignee_id: 'agent-2',
        assignee: { id: 'agent-2', name: 'Nowrin Sultana' },
        needs_merchant_reply: true,
        needs_merchant_reply_reason: 'HITL_REQUIRED',
        lastMessage: 'উত্তরা',
        last_inbound_at: iso(2.5 * HOUR),
    }),
    conv('conv-closed', 'Tanvir Hasan', {
        needs_merchant_reply: true,
        needs_merchant_reply_reason: 'CUSTOMER_UNANSWERED',
        lastMessage: 'delivery charge koto?',
        last_inbound_at: iso(30 * HOUR),
    }),
    conv('conv-summary', 'Rubina Akhtar', {
        needs_merchant_reply: false,
        lastMessage: 'অর্ডার করেছি, কনফার্ম করেন',
        last_inbound_at: iso(25 * MIN),
    }),
    conv('conv-fail', 'Ariful Islam', {
        needs_merchant_reply: true,
        needs_merchant_reply_reason: 'PROVIDER_SEND_FAILED',
        lastMessage: 'পাঞ্জাবি কবে পাব?',
        last_inbound_at: iso(2 * HOUR),
    }),
    conv('conv-unnamed', 'Facebook customer · …8455', {
        customer: { id: 'cust-conv-unnamed', name: 'Facebook customer · …8455', channel_user_id: '12345678908455', phone: '01712345678' },
        title: 'Facebook customer · …8455',
        needs_merchant_reply: true,
        needs_merchant_reply_reason: 'CUSTOMER_UNANSWERED',
        unreadCount: 1,
        lastMessage: 'দাম কত?',
        last_inbound_at: iso(15 * MIN),
    }),
    conv('conv-order', 'Farzana Rahman', {
        needs_merchant_reply: true,
        needs_merchant_reply_reason: 'CUSTOMER_UNANSWERED',
        lastMessage: 'আর কত দিনে পাব?',
        last_inbound_at: iso(4 * HOUR),
    }),
    conv('conv-cancelled', 'Jasim Uddin', {
        meta_channel_id: PAGE2.id,
        metaChannel: PAGE2,
        needs_merchant_reply: true,
        needs_merchant_reply_reason: 'CUSTOMER_UNANSWERED',
        lastMessage: 'Stock আছে?',
        last_inbound_at: iso(5 * HOUR),
    }),
    conv('conv-page2', 'Ayesha Siddika', {
        meta_channel_id: PAGE2.id,
        metaChannel: PAGE2,
        needs_merchant_reply: true,
        needs_merchant_reply_reason: 'CUSTOMER_UNANSWERED',
        lastMessage: 'Stock আছে?',
        last_inbound_at: iso(6 * HOUR),
    }),
    conv('conv-page2b', 'Sumaiya Khatun', {
        meta_channel_id: PAGE2.id,
        metaChannel: PAGE2,
        needs_merchant_reply: false,
        lastMessage: 'ধন্যবাদ',
        last_inbound_at: iso(8 * HOUR),
    }),
    conv('conv-draft', 'Farhana Yasmin', {
        needs_merchant_reply: true,
        needs_merchant_reply_reason: 'DRAFT_REVIEW_REQUIRED',
        lastMessage: 'ডেলিভারি চার্জ কত?',
        last_inbound_at: iso(20 * MIN),
    }),
];

const customerMessage = (conversationId: string, content: string, msAgo: number, extra: Record<string, unknown> = {}) => ({
    id: `msg-c-${conversationId}-${msAgo}`,
    conversation_id: conversationId,
    sender: 'customer',
    content,
    message_type: 'text',
    created_at: iso(msAgo),
    updated_at: iso(msAgo),
    is_transcript_message: true,
    ...extra,
});

const confirmedMeta = (id: string) => ({
    provider_send_confirmed: true,
    provider_message_id: `mid-${id}`,
    delivered: true,
    delivery_status: 'sent',
    delivery_state: 'SENT',
});

const agentMessage = (conversationId: string, content: string, msAgo: number, extra: Record<string, unknown> = {}) => ({
    id: `msg-a-${conversationId}-${msAgo}`,
    conversation_id: conversationId,
    sender: 'agent',
    content,
    message_type: 'text',
    delivery_state: 'SENT',
    provider_message_id: `mid-${conversationId}-${msAgo}`,
    metadata: confirmedMeta(`${conversationId}-${msAgo}`),
    created_at: iso(msAgo),
    updated_at: iso(msAgo),
    is_transcript_message: true,
    ...extra,
});

const ORDER_SUMMARY_TEXT = [
    'অর্ডার সারসংক্ষেপ',
    'পণ্য: হিজাব সেট (৩টি) × ২ — ৳১,৫৬০',
    'ডেলিভারি: ৳৬০ (ঢাকার ভেতরে)',
    'পেমেন্ট: ক্যাশ অন ডেলিভারি',
    '',
    'সর্বমোট: ৳১,৬২০',
    'নিশ্চিত করতে YES লিখুন।',
].join('\n');

function messagesFor(id: string) {
    switch (id) {
        case 'conv-open':
            return [
                customerMessage(id, 'ভাই নীল শাড়িটা কি আবার আসবে?', 29 * HOUR),
                agentMessage(id, 'জি, এই সপ্তাহেই আসছে। আপনাকে জানাব।', 28.9 * HOUR),
                customerMessage(id, 'delivery charge koto?', 30 * MIN),
            ];
        case 'conv-me':
            return [
                customerMessage(id, 'অর্ডার করতে চাই, থ্রি-পিস প্রিন্ট', 3 * HOUR),
                agentMessage(id, 'অবশ্যই। ডেলিভারির ঠিকানাটা দিন প্লিজ।', 2.8 * HOUR),
                customerMessage(id, 'উত্তরা', 2.5 * HOUR),
            ];
        case 'conv-long':
            return [
                customerMessage(id, 'অর্ডার করতে চাই, থ্রি-পিস প্রিন্ট', 3 * HOUR),
                agentMessage(id, 'অবশ্যই। ডেলিভারির ঠিকানাটা দিন প্লিজ।', 2.8 * HOUR),
                customerMessage(id, 'উত্তরা', 2.5 * HOUR),
            ];
        case 'conv-closed':
            return [
                customerMessage(id, 'I want to order this panjabi', 40 * HOUR),
                customerMessage(id, 'delivery charge koto?', 30 * HOUR),
            ];
        case 'conv-summary':
            return [
                customerMessage(id, 'অর্ডার করেছি, কনফার্ম করেন', 25 * MIN),
                {
                    id: `msg-ai-${id}`,
                    conversation_id: id,
                    sender: 'ai',
                    content: ORDER_SUMMARY_TEXT,
                    message_type: 'text',
                    delivery_state: 'SENT',
                    provider_message_id: `mid-ai-${id}`,
                    metadata: confirmedMeta(`ai-${id}`),
                    created_at: iso(24 * MIN),
                    updated_at: iso(24 * MIN),
                    is_transcript_message: true,
                },
            ];
        case 'conv-fail':
            return [
                customerMessage(id, 'পাঞ্জাবি কবে পাব?', 2 * HOUR),
                {
                    ...agentMessage(id, 'কুরিয়ারে পাঠানো হয়েছে, ১–২ দিনে পাবেন।', 1.9 * HOUR),
                    delivery_state: 'FAILED',
                    provider_message_id: undefined,
                    metadata: {
                        delivery_state: 'FAILED',
                        delivery_status: 'failed',
                        delivery_error: 'temporary_provider_error',
                        delivered: false,
                        provider_send_attempted: false,
                    },
                },
                {
                    ...agentMessage(id, 'ট্র্যাকিং নম্বর একটু পরে দিচ্ছি।', 1.5 * HOUR),
                    delivery_state: 'SEND_PENDING',
                    provider_message_id: undefined,
                    metadata: {
                        delivery_state: 'SEND_PENDING',
                        delivery_status: 'pending',
                        delivered: false,
                    },
                },
            ];
        case 'conv-unnamed':
            return [customerMessage(id, 'দাম কত?', 15 * MIN)];
        case 'conv-draft':
            return [customerMessage(id, 'ডেলিভারি চার্জ কত?', 20 * MIN)];
        case 'conv-order':
            return [customerMessage(id, 'আর কত দিনে পাব?', 4 * HOUR)];
        case 'conv-cancelled':
            return [customerMessage(id, 'Stock আছে?', 5 * HOUR)];
        case 'conv-page2':
            return [customerMessage(id, 'Stock আছে?', 6 * HOUR)];
        case 'conv-page2b':
            return [customerMessage(id, 'ধন্যবাদ', 8 * HOUR)];
        default:
            return [customerMessage(id, 'hello', 20 * MIN)];
    }
}

function suggestionsFor(id: string) {
    if (id !== 'conv-draft') return [];
    return [
        {
            id: 'draft-conv-draft',
            conversation_id: id,
            sender: 'ai',
            content: 'ঢাকায় ডেলিভারি ৳৬০, ১–২ দিনের মধ্যে পৌঁছে যাবে।',
            ai_suggestion: 'ঢাকায় ডেলিভারি ৳৬০, ১–২ দিনের মধ্যে পৌঁছে যাবে।',
            ai_confidence: 0.9,
            message_type: 'text',
            delivery_state: 'DRAFT_READY',
            metadata: { delivered: false, held_reason: 'draft_mode', suggestion_visibility: 'VISIBLE_DRAFT_REVIEW' },
            source_references: [{ kind: 'faq', id: 'faq-delivery', title: 'ডেলিভারি নীতি' }],
            created_at: iso(10 * MIN),
            updated_at: iso(10 * MIN),
            is_transcript_message: false,
        },
    ];
}

const order = (id: string, orderNumber: string, status: string, total: number, extra: Record<string, unknown> = {}) => ({
    id,
    orderNumber,
    customerId: extra.customerId,
    customerName: extra.customerName ?? 'Customer',
    customerPhone: '01712345678',
    items: extra.items ?? [],
    subtotal: total,
    deliveryCharge: 0,
    total,
    status,
    delivery_provider: extra.delivery_provider ?? 'pathao',
    payment_method: 'cod',
    created_at: extra.created_at ?? iso(6 * HOUR),
    updated_at: extra.updated_at ?? iso(3 * HOUR),
    ...extra,
});

function ordersFor(customerId: string) {
    if (customerId === 'cust-conv-order') {
        return [
            order('ord-3001', 'ORD-3001', 'processing', 3760, {
                customerId,
                customerName: 'Farzana Rahman',
                delivery_provider: 'pathao',
                items: [{ productId: 'p1', productName: 'থ্রি-পিস (প্রিন্ট)', quantity: 2, price: 1880 }],
                created_at: iso(6 * HOUR),
                updated_at: iso(1 * HOUR),
            }),
            order('ord-2990', 'ORD-2990', 'delivered', 1620, {
                customerId,
                customerName: 'Farzana Rahman',
                delivery_provider: 'steadfast',
                items: [{ productId: 'p2', productName: 'হিজাব সেট (৩টি)', quantity: 1, price: 1620 }],
                created_at: iso(72 * HOUR),
                updated_at: iso(48 * HOUR),
            }),
            order('ord-2810', 'ORD-2810', 'delivered', 980, {
                customerId,
                customerName: 'Farzana Rahman',
                delivery_provider: 'pathao',
                items: [{ productId: 'p3', productName: 'কটন কুর্তি', quantity: 1, price: 980 }],
                created_at: iso(20 * 24 * HOUR),
                updated_at: iso(18 * 24 * HOUR),
            }),
        ];
    }
    if (customerId === 'cust-conv-cancelled') {
        return [
            order('ord-3002', 'ORD-3002', 'cancelled', 1510, {
                customerId,
                customerName: 'Jasim Uddin',
                delivery_provider: 'pathao',
                items: [{ productId: 'p4', productName: 'এমব্রয়ডারি পাঞ্জাবি', quantity: 1, price: 1510 }],
                created_at: iso(10 * HOUR),
                updated_at: iso(8 * HOUR),
            }),
        ];
    }
    return [];
}

function c360For(customerId: string) {
    if (customerId === 'cust-conv-order') {
        return {
            customer: { id: customerId, name: 'Farzana Rahman', phone: '01712345678' },
            state: 'BUYER',
            summary: { delivered_orders: 2, delivered_value: 2600, returned_orders: 0, total_orders: 3 },
            rto_signal: { available: true, tier: 'clear' },
            contactability: { window_open: true, reason: 'window_open' },
            orders: [],
            opportunities: [],
        };
    }
    if (customerId === 'cust-conv-cancelled') {
        return {
            customer: { id: customerId, name: 'Jasim Uddin', phone: '01712345678' },
            state: 'INTERESTED',
            summary: { delivered_orders: 0, delivered_value: 0, returned_orders: 1, total_orders: 1 },
            rto_signal: { available: false, tier: null },
            contactability: { window_open: true, reason: 'window_open' },
            orders: [],
            opportunities: [],
        };
    }
    return {
        customer: { id: customerId, name: 'Customer', phone: '01712345678' },
        state: 'NEW',
        summary: { delivered_orders: 0, delivered_value: 0, returned_orders: 0, total_orders: 0 },
        rto_signal: { available: false, tier: null },
        contactability: { window_open: true, reason: 'window_open' },
        orders: [],
        opportunities: [],
    };
}

const json = (data: unknown) => ({ success: true, data });

const KNOWN_PATHS = new Set([
    '/api/csrf', '/api/auth/me', '/api/auth/signin', '/api/setup/status',
    '/api/dashboard/metrics', '/api/dashboard/queue', '/api/order', '/api/subscription',
    '/api/notifications/in-app', '/api/notifications/telegram', '/api/shop/business-info',
    '/api/shop/ai-settings', '/api/conversation', '/api/conversation/events', '/api/conversation/needs-reply-count',
    '/api/templates', '/api/inbox/actions', '/api/channels/meta', '/api/channels/meta/oauth/capabilities', '/api/audit',
    '/api/commercial/claims', '/api/commercial/billing-standing', '/api/public/commercial-contract',
    '/api/order/counts', '/api/product/stock-exceptions', '/api/shop/delivery/readiness', '/api/addons',
    '/api/customer-intelligence/status', '/api/customer/tags', '/api/product',
]);
const KNOWN_PATTERNS = [
    /^\/api\/conversation\/[\w-]+$/,
    /^\/api\/conversation\/[\w-]+\/messages$/,
    /^\/api\/conversation\/[\w-]+\/read$/,
    /^\/api\/conversation\/[\w-]+\/messages\/retry-draft$/,
    /^\/api\/conversation\/[\w-]+\/drafts\/regenerate$/,
    /^\/api\/customer\/[\w-]+\/notes$/,
    /^\/api\/customer\/[\w-]+\/tags$/,
    /^\/api\/customer-intelligence\/customers\/[\w-]+$/,
    /^\/api\/channels\/meta\/[\w-]+\/history-import$/,
];

interface FixtureOptions {
    actionsEnabled?: boolean;
    historyImportEnabled?: boolean;
}

function claimEnvelope(surface: string, locale: string, decisions: unknown[]) {
    const registryHash = `sha256:${'a'.repeat(64)}`;
    return json({ surface, locale, contractVersion: '1.0.0', registryHash, decisions });
}

async function stubHealthyEventSource(page: Page) {
    await page.addInitScript(() => {
        const sources: Array<{ listeners: Map<string, Array<(event: MessageEvent) => void>> }> = [];
        class FakeEventSource {
            url: string;
            readyState = 1;
            onopen: ((event: Event) => void) | null = null;
            onerror: ((event: Event) => void) | null = null;
            onmessage: ((event: MessageEvent) => void) | null = null;
            listeners = new Map<string, Array<(event: MessageEvent) => void>>();
            constructor(url: string) {
                this.url = url;
                sources.push(this);
                setTimeout(() => { if (typeof this.onopen === 'function') this.onopen(new Event('open')); }, 0);
            }
            addEventListener(type: string, cb: EventListenerOrEventListenerObject) {
                const fn = typeof cb === 'function' ? cb : (event: Event) => cb.handleEvent(event);
                const list = this.listeners.get(type) ?? [];
                list.push(fn as (event: MessageEvent) => void);
                this.listeners.set(type, list);
                if (type === 'open') setTimeout(() => fn(new Event('open')), 0);
            }
            removeEventListener() { /* no-op */ }
            close() { /* no-op */ }
        }
        (window as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
        (window as unknown as { __emitInboxSse?: (type: string, payload: unknown) => void }).__emitInboxSse = (type, payload) => {
            const event = new MessageEvent(type, { data: JSON.stringify(payload) });
            for (const source of sources) {
                for (const cb of source.listeners.get(type) ?? []) cb(event);
            }
        };
    });
}

async function emitInboxSse(page: Page, type: string, payload: unknown) {
    await page.evaluate(({ eventType, data }) => {
        (window as unknown as { __emitInboxSse?: (type: string, payload: unknown) => void }).__emitInboxSse?.(eventType, data);
    }, { eventType: type, data: payload });
}

async function setupRoutes(page: Page, options: FixtureOptions = {}) {
    const state = { signedIn: false };
    const actionsEnabled = options.actionsEnabled === true;
    const historyImportEnabled = options.historyImportEnabled === true;
    await stubHealthyEventSource(page);
    await page.route((url) => url.pathname.startsWith('/api/'), async (route: Route) => {
        const request = route.request();
        const url = new URL(request.url());
        const p = url.pathname;
        const method = request.method();
        if (!KNOWN_PATHS.has(p) && !KNOWN_PATTERNS.some((pattern) => pattern.test(p))) {
            return route.abort();
        }
        if (p === '/api/csrf') return route.fulfill({ json: json({ csrfToken: 'csrf-test' }) });
        if (p === '/api/auth/me') {
            if (!state.signedIn) return route.fulfill({ status: 401, json: { success: false } });
            return route.fulfill({ json: json({ user: mockUser, currentShop: mockShop, allShops: [mockShop] }) });
        }
        if (p === '/api/auth/signin' && method === 'POST') {
            state.signedIn = true;
            return route.fulfill({ json: json({ user: mockUser, currentShop: mockShop, allShops: [mockShop] }) });
        }
        if (p === '/api/setup/status') return route.fulfill({ json: json({ complete: true }) });
        if (p === '/api/subscription') return route.fulfill({ json: json({ plan: 'MERCHANT', status: 'active', contract: 'DELIVERED_ORDER' }) });
        if (p === '/api/commercial/billing-standing') return route.fulfill({ json: json({ overdue: false, contractVersion: '1.0.0', dueDays: 7, payUrl: 'http://localhost:4173/subscription', claimId: 'billing.overdue_policy' }) });
        if (p === '/api/public/commercial-contract') return route.fulfill({ json: json({ contract_version: '1.0.0', contract_hash: `sha256:${'b'.repeat(64)}` }) });
        if (p === '/api/commercial/claims') {
            const surface = url.searchParams.get('surface') ?? 'usage-banner';
            const locale = url.searchParams.get('locale') ?? 'en';
            if (surface === 'subscription') {
                const registryHash = `sha256:${'a'.repeat(64)}`;
                return route.fulfill({
                    json: claimEnvelope(surface, locale, [{
                        claimId: 'ai.draft_reply',
                        available: true,
                        render: 'claim',
                        textKey: `claims.ai.draft_reply.${locale}`,
                        locale,
                        surface,
                        scope: { claimedProviders: null, verifiedProviders: null, match: true, text: null },
                        interpolation: {},
                        mode: 'enforce',
                        predicate: {
                            code_present: true,
                            merchant_enabled: true,
                            production_verified: true,
                            deprecated: false,
                            internal_only: false,
                            scope_match: true,
                        },
                        wouldBlock: false,
                        contractVersion: '1.0.0',
                        registryHash,
                    }]),
                });
            }
            return route.fulfill({ json: claimEnvelope(surface, locale, []) });
        }
        if (p === '/api/addons') {
            return route.fulfill({
                json: json({
                    shop_id: 'shop-1', role: 'owner',
                    addons: [{
                        code: 'STOREFRONT', name: 'Storefront', category: 'commerce',
                        availability: 'available', billing_terms: 'active', price_bdt_monthly: 0,
                        summary: 'Storefront', limits: [], eligible: true, enabled: true, enabled_at: iso(30 * 24 * HOUR),
                    }],
                }),
            });
        }
        if (p === '/api/channels/meta' && method === 'GET') {
            return route.fulfill({
                json: json([
                    {
                        id: PAGE1.id, platform: 'facebook', display_name: PAGE1.displayName, displayName: PAGE1.displayName,
                        status: 'CONNECTED', effective_mode: 'MANUAL', needsReconnect: false, billing_ai_active: true, connectionPath: 'portfolio',
                    },
                    {
                        id: PAGE2.id, platform: 'facebook', display_name: PAGE2.displayName, displayName: PAGE2.displayName,
                        status: 'CONNECTED', effective_mode: 'MANUAL', needsReconnect: false, billing_ai_active: true, connectionPath: 'portfolio',
                    },
                ]),
            });
        }
        if (p === '/api/channels/meta/oauth/capabilities') {
            return route.fulfill({ json: json({ historyImportEnabled, portfolioDiscoveryEnabled: historyImportEnabled, portfolioReason: null }) });
        }
        if (/^\/api\/channels\/meta\/[\w-]+\/history-import$/.test(p)) {
            const id = p.split('/')[4];
            const stateBody = {
                channelId: id, eligible: true, reason: null, status: 'NOT_STARTED', partial: true,
                progress: {
                    pagesFetched: 0, conversationsSeen: 0, conversationsImported: 0, conversationsSkipped: 0,
                    messagesSeen: 0, messagesImported: 0, messagesSkipped: 0,
                },
                error: null, limits: { lookbackDays: 90, maxConversations: 200, maxMessagesPerConversation: 20 },
                startedAt: null, completedAt: null,
            };
            return route.fulfill({ json: json(stateBody) });
        }
        if (p === '/api/shop/ai-settings') return route.fulfill({ json: json({ business_ai_enabled: false, ai_reply_mode: 'MANUAL' }) });
        if (p === '/api/inbox/actions') {
            if (!actionsEnabled) return route.fulfill({ status: 409, json: { success: false, error: { code: 'FEATURE_DISABLED' } } });
            return route.fulfill({
                json: json({
                    items: [{
                        bucket: 1, item_key: 'hitl:conv-long', reason_code: 'HITL_REQUIRED',
                        source: { type: 'conversation', id: 'conv-long' }, conversation_id: 'conv-long',
                        customer_id: 'cust-conv-long', status: 'awaiting_human', owner: null,
                        next_action: { type: 'open_conversation' }, grounded_deadline: null, since: iso(3 * HOUR),
                    }],
                    generated_at: iso(0), partial: true,
                    counts: { total: 1, views: { attention: 1 } },
                }),
            });
        }
        if (p === '/api/conversation/needs-reply-count') {
            const needs = conversations.filter((c) => c.needs_merchant_reply === true).length;
            return route.fulfill({ json: json({ count: needs, scanned: conversations.length, cap: 200, coverageComplete: true, generated_at: iso(0) }) });
        }
        if (p === '/api/conversation' && method === 'GET') {
            const status = url.searchParams.get('status');
            const rows = status === 'archived' ? [] : conversations;
            return route.fulfill({
                json: json({
                    conversations: rows,
                    ai_reply_mode: 'MANUAL',
                    interaction_choices: true,
                    pagination: { total: conversations.length, page: 1, pageSize: 50, totalPages: 1 },
                }),
            });
        }
        if (/^\/api\/conversation\/[\w-]+$/.test(p) && method === 'GET') {
            const id = p.split('/').pop();
            return route.fulfill({ json: json(conversations.find((c) => c.id === id) ?? conversations[0]) });
        }
        if (/^\/api\/conversation\/[\w-]+\/messages$/.test(p) && method === 'GET') {
            const id = p.split('/')[3];
            return route.fulfill({ json: json({ messages: messagesFor(id), suggestions: suggestionsFor(id), pagination: { page: 1, totalPages: 1 } }) });
        }
        if (/^\/api\/conversation\/[\w-]+\/read$/.test(p) && method === 'POST') {
            const id = p.split('/')[3];
            const target = conversations.find((c) => c.id === id);
            return route.fulfill({ json: json({ ...target, unreadCount: 0 }) });
        }
        if (/^\/api\/conversation\/[\w-]+\/drafts\/regenerate$/.test(p) && method === 'POST') {
            const id = p.split('/')[3];
            const fresh = {
                id: `draft-fresh-${id}`,
                conversation_id: id,
                sender: 'ai',
                content: 'নমস্কার! সাইজ ৩২ স্টকে আছে।',
                ai_suggestion: 'নমস্কার! সাইজ ৩২ স্টকে আছে।',
                ai_confidence: 0.9,
                message_type: 'text',
                delivery_state: 'DRAFT_READY',
                metadata: { delivered: false, held_reason: 'draft_mode', suggestion_visibility: 'VISIBLE_DRAFT_REVIEW' },
                created_at: iso(0),
                updated_at: iso(0),
                is_transcript_message: false,
            };
            return route.fulfill({ json: json({ message: fresh }) });
        }
        if (p === '/api/order' && method === 'GET') {
            const customerId = url.searchParams.get('customer_id') ?? '';
            return route.fulfill({ json: json(ordersFor(customerId)) });
        }
        if (p === '/api/customer-intelligence/status') {
            return route.fulfill({ json: json({ customer_intelligence: true, order_confidence_mode: 'shadow' }) });
        }
        if (/^\/api\/customer-intelligence\/customers\/[\w-]+$/.test(p)) {
            const id = decodeURIComponent(p.split('/').pop() ?? '');
            return route.fulfill({ json: json(c360For(id)) });
        }
        if (/^\/api\/customer\/[\w-]+\/notes$/.test(p)) return route.fulfill({ json: json({ data: [], total: 0 }) });
        if (/^\/api\/customer\/[\w-]+\/tags$/.test(p) || p === '/api/customer/tags') {
            return route.fulfill({ json: json({ data: [{ id: 'tag-1', shop_id: 'shop-1', name: 'VIP', usage_count: 12 }, { id: 'tag-2', shop_id: 'shop-1', name: 'হোলসেল', usage_count: 4 }] }) });
        }
        if (p === '/api/templates') return route.fulfill({ json: json([]) });
        return route.fulfill({ json: json([]) });
    });
}

async function loginAndGo(page: Page) {
    await page.goto('/signin');
    await page.getByLabel(/email/i).fill('owner@shop.bd');
    await page.getByLabel(/password/i).fill('Password123!');
    await page.getByRole('button', { name: /sign in/i }).click();
    await page.waitForURL(/\/(dashboard|inbox)/);
    await page.goto('/inbox');
    await expect(page.getByTestId('inbox-row').first()).toBeVisible();
}

async function shot(page: Page, name: string) {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`), fullPage: false });
}

async function selectRow(page: Page, name: RegExp) {
    await page.getByRole('button', { name }).first().click();
    await page.waitForTimeout(350);
}

async function ensureContext(page: Page, open: boolean) {
    const toggle = page.getByTestId('context-toggle');
    if (!(await toggle.count())) return;
    const expanded = (await toggle.getAttribute('aria-expanded')) === 'true';
    if (expanded !== open) await toggle.click();
    if (open) {
        await expect(page.getByTestId('customer-context-panel')).toBeVisible();
    } else {
        await expect(page.getByTestId('customer-context-panel')).toHaveCount(0);
    }
}

async function openContextFromHeader(page: Page) {
    const toggle = page.getByTestId('context-toggle');
    if (await toggle.count()) {
        const expanded = (await toggle.getAttribute('aria-expanded')) === 'true';
        if (!expanded) await toggle.click();
    } else {
        await page.getByLabel(/More|আরও/).click();
        await page.getByTestId('context-toggle-more').click();
    }
    await expect(page.getByTestId('customer-context-panel')).toBeVisible();
}

async function box(page: Page, testid: string) {
    const b = await page.getByTestId(testid).boundingBox();
    expect(b, `${testid} should have a bounding box`).not.toBeNull();
    return b!;
}

async function assertNoHorizontalOverflow(page: Page) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
}

async function fullRowsVisible(page: Page) {
    return page.evaluate(() => {
        const rows = document.querySelector('[data-testid="inbox-rows"]');
        if (!rows) return 0;
        const rect = rows.getBoundingClientRect();
        let count = 0;
        for (const row of rows.querySelectorAll('[data-testid="inbox-row"]')) {
            const r = row.getBoundingClientRect();
            if (r.top >= rect.top - 0.5 && r.bottom <= rect.bottom + 0.5) count += 1;
        }
        return count;
    });
}

async function assertHealthyConnection(page: Page) {
    await expect(page.getByText(/Connection lost|সংযোগ বিচ্ছিন্ন/)).toHaveCount(0);
}

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        window.localStorage.setItem('easymod_lang', 'en');
        window.localStorage.setItem('easymod:business-setup:default:complete-dismissed', '1');
        window.localStorage.setItem('easymod:business-setup:shop-1:complete-dismissed', '1');
    });
});

// ── A. Geometry contract ──────────────────────────────────────────────────────

test.describe('Inbox redesign layout', () => {
    test('1440×900: rows, message area, header and no overflow', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupRoutes(page);
        await loginAndGo(page);
        await assertHealthyConnection(page);

        await selectRow(page, /Nusrat Jahan/);
        await ensureContext(page, false);
        await expect(page.getByTestId('inbox-messages')).toBeVisible();
        await expect(page.getByTestId('inbox-header-page-label')).toBeVisible();
        await expect(page.getByTestId('inbox-header-page-label')).toHaveText('Rahim Fashion BD');
        await shot(page, '1440-window-open');
        expect(await fullRowsVisible(page)).toBeGreaterThanOrEqual(8);
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(600);
        expect((await box(page, 'inbox-thread-header')).height).toBeCloseTo(56, 0);
        await assertNoHorizontalOverflow(page);

        await selectRow(page, /Tanvir Hasan/);
        await expect(page.getByTestId('inbox-composer-closed')).toBeVisible();
        await shot(page, '1440-window-closed');
        await expect(page.getByText('24-hour window closed')).toHaveCount(1);
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(600);
        expect(await page.locator('[data-testid="inbox-reply-status"], [data-testid="inbox-takeover-status"], [data-testid="inbox-opted-out-banner"]').count()).toBeLessThanOrEqual(1);
        await assertNoHorizontalOverflow(page);

        await selectRow(page, /Nusrat Jahan/);
        await ensureContext(page, true);
        await expect(page.getByTestId('context-scrim')).toHaveCount(0);
        await shot(page, '1440-context-open');
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(600);
        await assertNoHorizontalOverflow(page);

        await selectRow(page, /Mohammad Abdur Rahman/);
        await ensureContext(page, true);
        await expect(page.getByTestId('inbox-takeover-status')).toBeVisible();
        expect((await box(page, 'inbox-thread-header')).height).toBeCloseTo(56, 0);
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(600);
        await shot(page, '1440-context-open-long-name');
        await assertNoHorizontalOverflow(page);
    });

    test('1366×768: rows, message area, header and no overflow', async ({ page }) => {
        await page.setViewportSize({ width: 1366, height: 768 });
        await setupRoutes(page);
        await loginAndGo(page);

        await selectRow(page, /Nusrat Jahan/);
        await ensureContext(page, false);
        await shot(page, '1366-window-open');
        expect(await fullRowsVisible(page)).toBeGreaterThanOrEqual(6);
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(480);
        expect((await box(page, 'inbox-thread-header')).height).toBeCloseTo(56, 0);
        await assertNoHorizontalOverflow(page);

        await selectRow(page, /Tanvir Hasan/);
        await expect(page.getByTestId('inbox-composer-closed')).toBeVisible();
        await shot(page, '1366-window-closed');
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(480);
        await assertNoHorizontalOverflow(page);

        await selectRow(page, /Nusrat Jahan/);
        await ensureContext(page, true);
        await shot(page, '1366-context-open');
        expect((await box(page, 'inbox-thread-header')).height).toBeCloseTo(56, 0);
        await assertNoHorizontalOverflow(page);
    });

    test('1024×768: compact layout, drawer context, no overflow', async ({ page }) => {
        await page.setViewportSize({ width: 1024, height: 768 });
        await setupRoutes(page);
        await loginAndGo(page);

        await selectRow(page, /Nusrat Jahan/);
        await ensureContext(page, false);
        await shot(page, '1024-window-open');
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(480);
        expect((await box(page, 'inbox-thread-header')).height).toBeCloseTo(56, 0);
        await assertNoHorizontalOverflow(page);

        await selectRow(page, /Tanvir Hasan/);
        await expect(page.getByTestId('inbox-composer-closed')).toBeVisible();
        await shot(page, '1024-window-closed');
        await assertNoHorizontalOverflow(page);

        await selectRow(page, /Nusrat Jahan/);
        await ensureContext(page, true);
        expect(await page.getByTestId('context-scrim').count()).toBe(1);
        await shot(page, '1024-context-open');
        await assertNoHorizontalOverflow(page);
    });

    test('390×844: single pane, Resolve label visible, full-width context', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await setupRoutes(page);
        await loginAndGo(page);

        await shot(page, '390-queue');
        await selectRow(page, /Nusrat Jahan/);
        await expect(page.getByTestId('inbox-messages')).toBeVisible();
        // Phone header: the page name does not fit next to the badge, so it is hidden.
        await expect(page.getByTestId('inbox-thread-status-badge')).toBeVisible();
        await expect(page.getByTestId('inbox-header-page-label')).toHaveCount(0);
        await shot(page, '390-window-open');
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(430);
        expect((await box(page, 'inbox-thread-header')).height).toBeCloseTo(56, 0);
        // B4: Resolve shows its label at 390px (not an icon-only tick).
        const resolveButton = page.getByRole('button', { name: /^Resolve$/ });
        await expect(resolveButton).toBeVisible();
        await expect(resolveButton.locator('span.inbox-thread-action-label')).toBeVisible();
        await assertNoHorizontalOverflow(page);

        await page.getByRole('button', { name: 'Back to conversations' }).click();
        await selectRow(page, /Tanvir Hasan/);
        await expect(page.getByTestId('inbox-composer-closed')).toBeVisible();
        await shot(page, '390-window-closed');
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(430);
        await assertNoHorizontalOverflow(page);

        await openContextFromHeader(page);
        const panelBox = await page.getByTestId('customer-context-panel').boundingBox();
        expect(panelBox!.width).toBeGreaterThanOrEqual(389);
        await shot(page, '390-context-open');
        await assertNoHorizontalOverflow(page);
    });

    test('Bangla 1440 & 390: Bangla digits, labels and no overflow', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupRoutes(page);
        await loginAndGo(page);
        await page.addInitScript(() => window.localStorage.setItem('easymod_lang', 'bn'));
        await page.reload();
        await expect(page.getByTestId('inbox-row').first()).toBeVisible();

        // "All" carries no count; the Needs reply tab shows the server count in Bangla digits.
        expect((await page.getByTestId('inbox-tab-all').innerText()).trim()).toBe('সব');
        const needsTabText = await page.getByTestId('inbox-tab-needs_review').innerText();
        expect(needsTabText).toMatch(/[০-৯]/);
        await assertHealthyConnection(page);

        await selectRow(page, /Nusrat Jahan/);
        await ensureContext(page, true);
        await shot(page, '1440-bn-context-open');
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(600);
        await assertNoHorizontalOverflow(page);

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/inbox');
        await selectRow(page, /Nusrat Jahan/);
        await expect(page.getByTestId('inbox-messages')).toBeVisible();
        await shot(page, '390-bn-window-open');
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(430);
        await assertNoHorizontalOverflow(page);
    });
});

// ── B. Bangla state proofs (1440×900 + 390×844) ──────────────────────────────

async function goBangla(page: Page, options: FixtureOptions = {}) {
    await setupRoutes(page, options);
    await loginAndGo(page);
    await page.addInitScript(() => window.localStorage.setItem('easymod_lang', 'bn'));
    await page.reload();
    await expect(page.getByTestId('inbox-row').first()).toBeVisible();
    await assertHealthyConnection(page);
}

test.describe('Inbox redesign — console health', () => {
    test('no console errors/warnings or page errors on the inbox (production-like flags, healthy SSE)', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupRoutes(page);
        await loginAndGo(page);

        const problems: string[] = [];
        let actionQueueFlagDisabled409 = false;
        page.on('response', (response) => {
            if (response.url().includes('/api/inbox/actions') && response.status() === 409) {
                actionQueueFlagDisabled409 = true;
            }
        });
        page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
        page.on('console', (msg) => {
            const type = msg.type();
            if (type !== 'error' && type !== 'warning') return;
            const text = msg.text();
            // App-shell noise unrelated to the inbox redesign (pre-existing).
            if (text.includes('React Router Future Flag Warning') || text.includes('HydrateFallback')) return;
            // Known pre-existing console error: GET /api/inbox/actions answers 409
            // FEATURE_DISABLED when the Action Queue flag is off; the browser logs
            // every non-2xx resource. The frontend maps it to `featureDisabled`.
            // Reported as an open backend/gating item — not filtered unless the
            // 409 actually came from that call.
            if (actionQueueFlagDisabled409 && text.includes('status of 409')) return;
            problems.push(`${type}: ${text}`);
        });

        await page.reload();
        await expect(page.getByTestId('inbox-row').first()).toBeVisible();
        await selectRow(page, /Nusrat Jahan/);
        await openContextFromHeader(page);
        await selectRow(page, /Farhana Yasmin/);
        await page.getByTestId('request-ai-draft-button').click();
        await page.getByTestId('inbox-evidence-rail').locator('summary').click();
        await selectRow(page, /Ariful Islam/);
        await selectRow(page, /Tanvir Hasan/);
        await page.waitForTimeout(500);

        expect(problems).toEqual([]);
    });
});

test.describe('Inbox redesign — Bangla state proofs', () => {
    test('1. Resolve + Take over in the header with the context column open', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page);
        await selectRow(page, /Nusrat Jahan/);
        await openContextFromHeader(page);
        await expect(page.getByRole('button', { name: 'সমাধান করুন' })).toBeVisible();
        await expect(page.getByRole('button', { name: /দায়িত্ব নিন/ })).toBeVisible();
        await expect(page.getByTestId('customer-context-panel')).toBeVisible();
        await expect(page.getByTestId('context-scrim')).toHaveCount(0);
        await shot(page, 'bn-1440-01-header-context-open');

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/inbox');
        await selectRow(page, /Nusrat Jahan/);
        // B4: Resolve shows its label at 390px.
        const resolveBtn = page.getByRole('button', { name: 'সমাধান করুন' });
        await expect(resolveBtn).toBeVisible();
        await expect(resolveBtn.locator('span.inbox-thread-action-label')).toBeVisible();
        // Narrow thread: Take over and the context toggle live in the ⋯ menu.
        await page.locator('details.inbox-thread-more summary').click();
        await expect(page.locator('details.inbox-thread-more').getByRole('button', { name: /দায়িত্ব নিন/ })).toBeVisible();
        await expect(page.getByTestId('context-toggle-more')).toBeVisible();
        await shot(page, 'bn-390-01-header-controls');
        await page.getByTestId('context-toggle-more').click();
        await expect(page.getByTestId('customer-context-panel')).toBeVisible();
        await shot(page, 'bn-390-01-context-open');
        await assertNoHorizontalOverflow(page);
    });

    test('2. Resume AI after a takeover (assigned to me)', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page);
        await selectRow(page, /Sadia Akhtar/);
        await openContextFromHeader(page);
        await expect(page.getByRole('button', { name: /AI পুনরায় চালু করুন/ })).toBeVisible();
        const statusLine = page.getByTestId('inbox-takeover-status');
        await expect(statusLine).toHaveText('আপনি নিজে উত্তর দিচ্ছেন — AI বন্ধ আছে।');
        await shot(page, 'bn-1440-02-resume-ai');

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/inbox');
        await selectRow(page, /Sadia Akhtar/);
        await page.locator('details.inbox-thread-more summary').click();
        await expect(page.locator('details.inbox-thread-more').getByRole('button', { name: /AI পুনরায় চালু করুন/ })).toBeVisible();
        await shot(page, 'bn-390-02-resume-ai');
        await assertNoHorizontalOverflow(page);

        // A4: someone else assigned → the line names that teammate.
        await page.setViewportSize({ width: 1440, height: 900 });
        await selectRow(page, /Mohammad Abdur Rahman/);
        await expect(page.getByTestId('inbox-takeover-status')).toHaveText(
            'Nowrin Sultana উত্তর দিচ্ছেন — AI বন্ধ আছে।',
        );
        // A2: hours left is derived from the latest customer message (2.5h ago → 21h).
        await expect(page.getByTestId('inbox-hours-left')).toHaveText('২১ ঘণ্টা বাকি');
        await shot(page, 'bn-1440-02b-other-assignee');
    });

    test('3. All five composer tools with an AI draft in the reply box (not sent)', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page);
        await selectRow(page, /Farhana Yasmin/);
        await ensureContext(page, false);

        // All five tools visible with labels (thread is wide enough without context column).
        await expect(page.getByTestId('request-ai-draft-button')).toContainText('এআই খসড়া');
        await expect(page.getByRole('button', { name: 'দ্রুত উত্তর' })).toBeVisible();
        await expect(page.getByTestId('storefront-handoff-issue')).toContainText('কেনার লিংক');
        await expect(page.getByTestId('inbox-product-card-button')).toContainText('প্রোডাক্ট কার্ড');
        await expect(page.getByTestId('inbox-composer-file')).toContainText('ফাইল');

        const input = page.getByTestId('message-input');
        const draftBar = page.getByTestId('ai-draft-bar');
        // The held draft is already only in the reply box, with the slim line above it.
        await expect(input).toHaveValue('ঢাকায় ডেলিভারি ৳৬০, ১–২ দিনের মধ্যে পৌঁছে যাবে।');
        // The AI draft tool still leaves the same draft in the reply box (never sent).
        await page.getByTestId('request-ai-draft-button').click();
        await expect(input).toHaveValue('ঢাকায় ডেলিভারি ৳৬০, ১–২ দিনের মধ্যে পৌঁছে যাবে।');
        // Slim line directly above the reply box; the draft is sent only from the reply box Send button.
        await expect(draftBar).toBeVisible();
        await expect(draftBar).toContainText('এআই খসড়া — পাঠানোর আগে দেখুন');
        await expect(draftBar.getByRole('button', { name: 'বাদ দিন', exact: true })).toBeVisible();
        await expect(draftBar.getByRole('button', { name: 'নতুন খসড়া', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'এটি পাঠান', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'ঠিক করে পাঠান', exact: true })).toHaveCount(0);
        await expect(page.getByTestId('draft-product-card')).toHaveCount(0);
        expect(await page.getByTestId('ai-draft-bar-label').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        const barBox = await draftBar.boundingBox();
        const inputBox = await input.boundingBox();
        expect(barBox).not.toBeNull();
        expect(inputBox).not.toBeNull();
        expect(barBox!.y + barBox!.height).toBeLessThanOrEqual(inputBox!.y + 1);
        expect(inputBox!.y - (barBox!.y + barBox!.height)).toBeLessThanOrEqual(16);
        await shot(page, 'bn-1440-03-composer-tools-draft');

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/inbox');
        await selectRow(page, /Farhana Yasmin/);
        await expect(page.getByTestId('inbox-messages')).toBeVisible();
        await page.getByTestId('request-ai-draft-button').click();
        await expect(page.getByTestId('message-input')).toHaveValue('ঢাকায় ডেলিভারি ৳৬০, ১–২ দিনের মধ্যে পৌঁছে যাবে।');
        const draftBar390 = page.getByTestId('ai-draft-bar');
        await expect(draftBar390).toBeVisible();
        await expect(draftBar390).toContainText('এআই খসড়া — পাঠানোর আগে দেখুন');
        await expect(draftBar390.getByRole('button', { name: 'বাদ দিন', exact: true })).toBeVisible();
        await expect(draftBar390.getByRole('button', { name: 'নতুন খসড়া', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'এটি পাঠান', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'ঠিক করে পাঠান', exact: true })).toHaveCount(0);
        // The whole slim-line label stays visible at 390px (no truncation).
        expect(await page.getByTestId('ai-draft-bar-label').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        // Draft in the textarea → Send is enabled (violet) but nothing was sent.
        await expect(page.getByTestId('inbox-send')).toBeEnabled();
        expect(await page.getByTestId('inbox-send').evaluate((el) => getComputedStyle(el).backgroundColor))
            .not.toBe('rgb(237, 241, 248)');
        await shot(page, 'bn-390-03-composer-tools-draft');
        await assertNoHorizontalOverflow(page);
    });

    test('4. Current order + order history, and a cancelled order ("বাতিল")', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page);
        await selectRow(page, /Farzana Rahman/);
        await openContextFromHeader(page);
        const panel = page.getByTestId('customer-context-panel');
        await expect(panel.getByText('ORD-3001').first()).toBeVisible();
        await expect(panel.getByRole('button', { name: 'অর্ডার খুলুন' })).toBeVisible();
        await expect(panel.getByTestId('context-order-row')).toHaveCount(3);
        await expect(panel.getByTestId('context-order-row').filter({ hasText: 'ORD-2990' })).toContainText('ডেলিভারি সম্পন্ন');
        await expect(panel.getByText('৳৩,৭৬০').first()).toBeVisible();
        // An active order keeps the "চলমান অর্ডার" title.
        await expect(panel.getByTestId('context-order-card')).toHaveAttribute('aria-label', 'চলমান অর্ডার');
        await expect(panel.getByTestId('context-order-card')).toContainText('চলমান অর্ডার');
        await shot(page, 'bn-1440-04-orders');
        // Scroll the context column down so the order history + recent orders are in view too.
        await panel.getByTestId('context-order-row').last().scrollIntoViewIfNeeded();
        await expect(panel.getByText('ডেলিভারি হওয়া অর্ডার')).toBeVisible();
        await shot(page, 'bn-1440-04-orders-history');
        await panel.getByTestId('context-close').scrollIntoViewIfNeeded().catch(() => {});

        await selectRow(page, /Jasim Uddin/);
        await expect(page.getByTestId('customer-context-panel').getByText('বাতিল').first()).toBeVisible();
        await expect(page.getByTestId('customer-context-panel').getByText('বাতিল')).toHaveCount(2); // order card + history row
        // A cancelled latest order is titled "সর্বশেষ অর্ডার", never "চলমান অর্ডার".
        const cancelledCard = page.getByTestId('context-order-card');
        await expect(cancelledCard).toHaveAttribute('aria-label', 'সর্বশেষ অর্ডার');
        await expect(cancelledCard).toContainText('সর্বশেষ অর্ডার');
        await expect(cancelledCard).not.toContainText('চলমান অর্ডার');
        await cancelledCard.scrollIntoViewIfNeeded();
        await shot(page, 'bn-1440-04-cancelled-order');

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/inbox');
        await selectRow(page, /Farzana Rahman/);
        await openContextFromHeader(page);
        await expect(page.getByTestId('customer-context-panel').getByText('ORD-3001').first()).toBeVisible();
        await shot(page, 'bn-390-04-orders');
        await page.getByTestId('customer-context-panel').getByTestId('context-order-row').last().scrollIntoViewIfNeeded();
        await shot(page, 'bn-390-04-orders-history');
        await page.getByTestId('context-close').click();
        await page.getByRole('button', { name: 'কথোপকথনে ফিরে যান' }).click();
        await selectRow(page, /Jasim Uddin/);
        await openContextFromHeader(page);
        await expect(page.getByTestId('customer-context-panel').getByText('বাতিল').first()).toBeVisible();
        await expect(page.getByTestId('context-order-card')).toHaveAttribute('aria-label', 'সর্বশেষ অর্ডার');
        await expect(page.getByTestId('context-order-card')).not.toContainText('চলমান অর্ডার');
        await shot(page, 'bn-390-04-cancelled-order');
        await assertNoHorizontalOverflow(page);
    });

    test('5. Multi-line AI order summary keeps line breaks and the AI tag', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page);
        await selectRow(page, /Rubina Akhtar/);
        await ensureContext(page, false);
        const messages = page.getByTestId('inbox-messages');
        await expect(messages.getByText('AI', { exact: true })).toBeVisible();
        const summary = messages.locator('[data-direction="out"] p.whitespace-pre-wrap').filter({ hasText: 'অর্ডার সারসংক্ষেপ' });
        await expect(summary).toBeVisible();
        const text = await summary.innerText();
        expect(text.split('\n').length).toBe(7);
        expect(text).toContain('সর্বমোট: ৳১,৬২০');
        // "প্রমাণ সংরক্ষিত নেই" lives in the delivery tick details, not in the bubble.
        await expect(messages.getByText('প্রমাণ সংরক্ষিত নেই')).toHaveCount(0);
        const tick = messages.getByTestId('inbox-delivery-tick').first();
        await expect(tick).toHaveAttribute('aria-label', 'Provider পাঠানো নিশ্চিত করেছে · প্রমাণ সংরক্ষিত নেই');
        await expect(tick).toHaveAttribute('title', 'Provider পাঠানো নিশ্চিত করেছে · প্রমাণ সংরক্ষিত নেই');
        await shot(page, 'bn-1440-05-ai-summary');

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/inbox');
        await selectRow(page, /Rubina Akhtar/);
        await expect(page.getByTestId('inbox-messages').getByText('AI', { exact: true })).toBeVisible();
        await shot(page, 'bn-390-05-ai-summary');
        await assertNoHorizontalOverflow(page);
    });

    test('6. Failed send and pending send stay visible as text', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page);
        await selectRow(page, /Ariful Islam/);
        await ensureContext(page, false);
        const messages = page.getByTestId('inbox-messages');
        await expect(messages.getByText('বার্তা পাঠানো যায়নি')).toBeVisible();
        await expect(messages.getByRole('button', { name: 'পুনরায় চেষ্টা করুন' })).toBeVisible();
        await expect(messages.getByText('বার্তা পাঠানোর অপেক্ষায়')).toBeVisible();
        await expect(messages.locator('[data-failed="true"]')).toHaveCount(1);
        await shot(page, 'bn-1440-06-failed-pending');

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/inbox');
        await selectRow(page, /Ariful Islam/);
        await expect(page.getByTestId('inbox-messages').getByText('বার্তা পাঠানো যায়নি')).toBeVisible();
        await shot(page, 'bn-390-06-failed-pending');
        await assertNoHorizontalOverflow(page);
    });

    test('7. Unnamed customer shows as "Facebook · …8455" in the list and header', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page);
        const row = page.locator('[data-testid="inbox-row"]', { hasText: '…8455' }).first();
        await expect(row).toBeVisible();
        await expect(row.getByText('Facebook', { exact: true })).toBeVisible();
        await expect(row.getByText('· …8455')).toBeVisible();
        // Same name in list and header; suffix sits directly after the name (no gap).
        const rowNameBox = await row.locator('h3').boundingBox();
        const rowSuffixBox = await row.getByText('· …8455').boundingBox();
        expect(rowNameBox).not.toBeNull();
        expect(rowSuffixBox).not.toBeNull();
        expect(rowSuffixBox!.x - (rowNameBox!.x + rowNameBox!.width)).toBeLessThanOrEqual(8);
        await shot(page, 'bn-1440-07-unnamed-row');
        await row.click();
        await page.waitForTimeout(350);
        const header = page.getByTestId('inbox-thread-header');
        await expect(header).toContainText('Facebook');
        await expect(header.locator('[data-testid="inbox-thread-name"] span').first()).toHaveText('Facebook');
        const headerSuffix = header.locator('[data-testid="inbox-thread-name"] span').nth(1);
        await expect(headerSuffix).toHaveText('· …8455');
        await expect(headerSuffix).toBeVisible();
        await expect(page.getByTestId('inbox-header-page-label')).toBeVisible();
        await shot(page, 'bn-1440-07-unnamed-thread');

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/inbox');
        const row390 = page.locator('[data-testid="inbox-row"]', { hasText: '…8455' }).first();
        await expect(row390).toBeVisible();
        await expect(row390.getByText('Facebook', { exact: true })).toBeVisible();
        await shot(page, 'bn-390-07-unnamed-row');
        await row390.click();
        await page.waitForTimeout(350);
        const header390 = page.getByTestId('inbox-thread-header');
        // Same name plus last 4 digits stay fully visible in the header at 390px; the page name is hidden.
        const headerName390 = header390.locator('[data-testid="inbox-thread-name"] span').first();
        await expect(headerName390).toHaveText('Facebook');
        expect(await headerName390.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        const headerSuffix390 = header390.locator('[data-testid="inbox-thread-name"] span').nth(1);
        await expect(headerSuffix390).toHaveText('· …8455');
        await expect(headerSuffix390).toBeVisible();
        const header390Box = await header390.boundingBox();
        const suffix390Box = await headerSuffix390.boundingBox();
        expect(header390Box).not.toBeNull();
        expect(suffix390Box).not.toBeNull();
        expect(suffix390Box!.x + suffix390Box!.width).toBeLessThanOrEqual(header390Box!.x + header390Box!.width);
        await expect(page.getByTestId('inbox-header-page-label')).toHaveCount(0);
        await shot(page, 'bn-390-07-unnamed-thread');
        await assertNoHorizontalOverflow(page);
    });

    test('8. Two connected pages: the page filter is visible and filters', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page);
        const filter = page.getByTestId('inbox-page-filter');
        await expect(filter).toBeVisible();
        await expect(filter.locator('option')).toHaveCount(3);
        await shot(page, 'bn-1440-08-page-filter');

        await filter.selectOption('mc-2');
        await page.waitForTimeout(300);
        await expect(page.locator('[data-testid="inbox-row"]')).toHaveCount(3);
        await filter.selectOption('');
        await page.waitForTimeout(300);

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/inbox');
        await expect(page.getByTestId('inbox-page-filter')).toBeVisible();
        await shot(page, 'bn-390-08-page-filter');
        await assertNoHorizontalOverflow(page);
    });

    test('9. Evidence & sync card expanded', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page);
        await selectRow(page, /Farhana Yasmin/);
        await openContextFromHeader(page);
        const rail = page.getByTestId('inbox-evidence-rail');
        await expect(rail).toBeVisible();
        await rail.locator('summary').click();
        await expect(rail.locator('dl')).toBeVisible();
        await expect(rail).toContainText('ডেলিভারি নীতি');
        await rail.locator('dl').scrollIntoViewIfNeeded();
        await page.waitForTimeout(200);
        await shot(page, 'bn-1440-09-evidence-expanded');

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/inbox');
        await selectRow(page, /Farhana Yasmin/);
        await openContextFromHeader(page);
        const rail390 = page.getByTestId('inbox-evidence-rail');
        await rail390.locator('summary').click();
        await expect(rail390.locator('dl')).toBeVisible();
        await rail390.locator('dl').scrollIntoViewIfNeeded();
        await page.waitForTimeout(200);
        await shot(page, 'bn-390-09-evidence-expanded');
        await assertNoHorizontalOverflow(page);
    });

    test('10. Bulk selection is flag-gated: off by default, flag-on proof captured when enabled', async ({ page }) => {
        const flagOn = process.env.VITE_INBOX_BULK_ACTIONS === 'true';
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page);
        const rows = page.locator('[data-testid="inbox-row"]');
        if (!flagOn) {
            // Default for this release: no row checkboxes, no bulk bar.
            await expect(page.locator('[data-testid^="inbox-pick-"]')).toHaveCount(0);
            await expect(page.getByTestId('inbox-bulk-bar')).toHaveCount(0);
            await expect(page.getByTestId('inbox-bulk-resolve')).toHaveCount(0);
            await shot(page, 'bn-1440-10-bulk-disabled');
            return;
        }
        // Flag-on proof: checkboxes reveal on hover, action bar lists count + actions.
        await rows.nth(0).hover();
        await page.getByTestId('inbox-pick-conv-open').check();
        await rows.nth(3).hover();
        await page.getByTestId('inbox-pick-conv-closed').check();
        const bulkBar = page.getByTestId('inbox-bulk-bar');
        await expect(bulkBar).toBeVisible();
        await expect(bulkBar).toContainText('২ টি নির্বাচিত');
        await expect(page.getByTestId('inbox-bulk-resolve')).toBeVisible();
        await expect(page.getByTestId('inbox-bulk-archive')).toBeVisible();
        await shot(page, 'bn-1440-10-bulk-selection');
        // Leave the batch untouched (no mutation in a screenshot run).
        await page.getByTestId('inbox-bulk-clear').click();
        await expect(bulkBar).toHaveCount(0);
    });

    test('11. Docked ActionQueue + HistoryImport stay one line by default; search first; row + message targets hold', async ({ page }) => {
        const actionsFlagOn = process.env.VITE_INBOX_ACTIONS_ENABLED === 'true';
        const actionsRequests: string[] = [];
        page.on('request', (request) => {
            if (request.url().includes('/api/inbox/actions')) actionsRequests.push(request.url());
        });
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page, { actionsEnabled: true, historyImportEnabled: true });
        await selectRow(page, /Nusrat Jahan/);
        await ensureContext(page, false);

        // Both panels dock under the queue rows, collapsed to ONE line by default.
        const historyPanel = page.getByTestId('history-import-panel');
        await expect(historyPanel).toBeVisible();
        await expect(page.getByTestId('history-import-toggle')).toBeVisible();
        await expect(page.getByTestId('history-import-start-mc-1')).not.toBeVisible();
        const bulkFlagOn = process.env.VITE_INBOX_BULK_ACTIONS === 'true';
        if (!bulkFlagOn) {
            // Default build: bulk is off — no row checkboxes exist even on hover.
            await page.locator('[data-testid="inbox-row"]').first().hover();
            await expect(page.locator('[data-testid^="inbox-pick-"]')).toHaveCount(0);
            await expect(page.getByTestId('inbox-bulk-bar')).toHaveCount(0);
        }
        if (actionsFlagOn) {
            await expect(page.getByTestId('action-queue')).toBeVisible();
            await expect(page.getByTestId('action-queue-toggle')).toBeVisible();
            await expect(page.getByTestId('action-queue-partial')).not.toBeVisible();
            await expect(page.getByTestId('action-item')).not.toBeVisible();
            expect(actionsRequests.length).toBeGreaterThan(0);
        } else {
            // Client flag off: panel not mounted and the 409 endpoint never called.
            await expect(page.getByTestId('action-queue')).toHaveCount(0);
            expect(actionsRequests).toHaveLength(0);
        }

        // Search is still the first item in the left column (panels dock under the rows).
        const queueFirstInput = await page.evaluate(() => {
            const queue = document.querySelector('.mw-inbox-workbench > section');
            return queue?.firstElementChild?.querySelector('input[type="search"]') !== null;
        });
        expect(queueFirstInput).toBe(true);
        const panelsInQueue = await page.evaluate(() => Boolean(
            document.querySelector('.mw-inbox-workbench > section [data-testid="inbox-aux-panels"] [data-testid="history-import-panel"]'),
        ));
        expect(panelsInQueue).toBe(true);

        // Row targets with the docked (collapsed) panels on.
        const rows1440 = await fullRowsVisible(page);
        console.log(`[inbox] full rows at 1440x900 with docked panels: ${rows1440}`);
        expect(rows1440).toBeGreaterThanOrEqual(8);
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(600);
        await assertHealthyConnection(page);
        await shot(page, actionsFlagOn ? 'bn-1440-11-action-queue-history-import-on' : 'bn-1440-11-history-import-on');

        // Expand to prove content; then collapse again for the 1366 row measurement.
        await page.getByTestId('history-import-toggle').click();
        await expect(page.getByTestId('history-import-start-mc-1')).toBeVisible();
        if (actionsFlagOn) {
            await page.getByTestId('action-queue-toggle').click();
            await expect(page.getByTestId('action-queue-partial')).toBeVisible();
            await expect(page.getByTestId('action-item')).toHaveCount(1);
        }
        await page.waitForTimeout(200);
        await shot(page, actionsFlagOn ? 'bn-1440-11-panels-expanded' : 'bn-1440-11-history-expanded');
        await page.getByTestId('history-import-toggle').click();
        if (actionsFlagOn) await page.getByTestId('action-queue-toggle').click();
        await page.waitForTimeout(200);

        await page.setViewportSize({ width: 1366, height: 768 });
        await page.waitForTimeout(300);
        await expect(page.getByTestId('history-import-panel')).toBeVisible();
        if (!bulkFlagOn) {
            await page.locator('[data-testid="inbox-row"]').first().hover();
            await expect(page.locator('[data-testid^="inbox-pick-"]')).toHaveCount(0);
            await expect(page.getByTestId('inbox-bulk-bar')).toHaveCount(0);
        }
        const rows1366 = await fullRowsVisible(page);
        console.log(`[inbox] full rows at 1366x768 with docked panels: ${rows1366}`);
        expect(rows1366).toBeGreaterThanOrEqual(6);
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(480);
        await shot(page, actionsFlagOn ? 'bn-1366-11-action-queue-history-import-on' : 'bn-1366-11-history-import-on');

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/inbox');
        await expect(page.getByTestId('history-import-panel')).toBeVisible();
        if (actionsFlagOn) await expect(page.getByTestId('action-queue')).toBeVisible();
        const queueFirstInput390 = await page.evaluate(() => {
            const queue = document.querySelector('.mw-inbox-workbench > section');
            return queue?.firstElementChild?.querySelector('input[type="search"]') !== null;
        });
        expect(queueFirstInput390).toBe(true);
        await shot(page, actionsFlagOn ? 'bn-390-11-action-queue-history-import-on' : 'bn-390-11-history-import-on');
        await selectRow(page, /Nusrat Jahan/);
        await expect(page.getByTestId('inbox-messages')).toBeVisible();
        expect((await box(page, 'inbox-messages')).height).toBeGreaterThanOrEqual(430);
        await assertNoHorizontalOverflow(page);
    });

    test('12. Draft safety 1: merchant text kept, offer and confirmed load with undo (1440 + 390)', async ({ page }) => {
        const merchantText = 'আমার নিজের লেখা — দাম ৳১,২৯০।';
        const freshDraft = 'নমস্কার! সাইজ ৩২ স্টকে আছে।';
        const run = async (width: number, height: number, prefix: string) => {
            await page.setViewportSize({ width, height });
            await page.goto('/inbox');
            await selectRow(page, /Nusrat Jahan/);
            await expect(page.getByTestId('inbox-messages')).toBeVisible();
            const input = page.getByTestId('message-input');
            await input.fill(merchantText);

            // AI draft button: generating never replaces the merchant's text.
            await page.getByTestId('request-ai-draft-button').click();
            const offer = page.getByTestId('ai-draft-offer');
            await expect(offer).toBeVisible();
            await expect(page.getByTestId('ai-draft-offer-label')).toHaveText('এআই খসড়া তৈরি');
            await expect(page.getByTestId('ai-draft-load')).toHaveText('খসড়া দেখুন');
            await expect(input).toHaveValue(merchantText);
            await expect(page.getByTestId('ai-draft-bar')).toHaveCount(0);
            // Let the draft-generated toast clear before the acceptance screenshot.
            await expect(page.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 10000 });
            await shot(page, `${prefix}-rule1-ai-draft-offer`);

            // Confirm → text replaced by the draft; undo is offered.
            await page.getByTestId('ai-draft-load').click();
            await expect(input).toHaveValue(freshDraft);
            const bar = page.getByTestId('ai-draft-bar');
            await expect(bar).toBeVisible();
            await expect(page.getByTestId('ai-draft-undo')).toHaveText('আনডু');
            await expect(bar.getByRole('button', { name: 'বাদ দিন', exact: true })).toBeVisible();
            await expect(bar.getByRole('button', { name: 'নতুন খসড়া', exact: true })).toBeVisible();
            expect(await page.getByTestId('ai-draft-bar-label').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
            await shot(page, `${prefix}-rule1-ai-draft-loaded-undo`);

            // Undo restores the merchant's text and offers the draft again.
            await page.getByTestId('ai-draft-undo').click();
            await expect(input).toHaveValue(merchantText);
            await expect(page.getByTestId('ai-draft-offer')).toBeVisible();
            await expect(page.getByTestId('ai-draft-bar')).toHaveCount(0);
        };
        await goBangla(page);
        await run(1440, 900, 'bn-1440');
        await assertNoHorizontalOverflow(page);
        await run(390, 844, 'bn-390');
        await assertNoHorizontalOverflow(page);
    });

    test('13. Draft safety 2: new customer message keeps an edited draft and clears an unedited one (1440 + 390)', async ({ page }) => {
        const draftText = 'ঢাকায় ডেলিভারি ৳৬০, ১–২ দিনের মধ্যে পৌঁছে যাবে।';
        const editedText = `${draftText} (আমার এডিট)`;
        const run = async (width: number, height: number, prefix: string) => {
            await page.setViewportSize({ width, height });
            await page.goto('/inbox');
            await selectRow(page, /Farhana Yasmin/);
            await expect(page.getByTestId('inbox-messages')).toBeVisible();
            const input = page.getByTestId('message-input');
            await expect(input).toHaveValue(draftText);
            await expect(page.getByTestId('ai-draft-bar')).toBeVisible();

            // Merchant edits the draft.
            await input.fill(editedText);
            // A newer customer message arrives over SSE.
            await emitInboxSse(page, 'new_message', {
                conversation_id: 'conv-draft',
                message: {
                    id: 'cust-new-after-draft',
                    conversation_id: 'conv-draft',
                    content: 'বিকাশে পেমেন্ট করা যাবে?',
                    sender: 'customer',
                    message_type: 'text',
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                },
                unread_count: 1,
            });
            const notice = page.getByTestId('draft-new-message-notice');
            await expect(notice).toBeVisible();
            await expect(notice).toContainText('নতুন মেসেজ এসেছে');
            await expect(input).toHaveValue(editedText);
            await expect(page.getByTestId('ai-draft-bar')).toHaveCount(0);
            await shot(page, `${prefix}-rule2-draft-new-message-kept`);
        };
        await goBangla(page);
        await run(1440, 900, 'bn-1440');
        await assertNoHorizontalOverflow(page);
        await run(390, 844, 'bn-390');
        await assertNoHorizontalOverflow(page);
    });

    test('14. Draft safety 2: an unedited draft is cleared when a newer customer message arrives', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goBangla(page);
        await selectRow(page, /Farhana Yasmin/);
        await expect(page.getByTestId('inbox-messages')).toBeVisible();
        const input = page.getByTestId('message-input');
        await expect(input).toHaveValue('ঢাকায় ডেলিভারি ৳৬০, ১–২ দিনের মধ্যে পৌঁছে যাবে।');
        await emitInboxSse(page, 'new_message', {
            conversation_id: 'conv-draft',
            message: {
                id: 'cust-new-after-draft-2',
                conversation_id: 'conv-draft',
                content: 'আরেকটা প্রশ্ন',
                sender: 'customer',
                message_type: 'text',
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
            },
            unread_count: 1,
        });
        await expect(input).toHaveValue('');
        await expect(page.getByTestId('ai-draft-bar')).toHaveCount(0);
        await expect(page.getByTestId('draft-new-message-notice')).toHaveCount(0);
    });
});
