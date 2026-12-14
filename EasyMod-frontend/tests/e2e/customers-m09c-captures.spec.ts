/**
 * M09 continuation visual captures (CI-18): the five surfaces on en+bn at
 * 390 and 1440, written into the mission docs folder for per-image review.
 * Fixtures are contract-shaped (openapi mirror of the continuation payloads)
 * on the local dev stack — honest states only (bounded scans show their +,
 * unavailable reads render Unavailable). Run:
 *   npx playwright test customers-m09c-captures.spec.ts
 * Production best-effort captures happen inside the deployment window.
 */
import { expect, test, type Page, type Route } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const OUT = join(process.cwd(), '..', 'docs', 'customer-intelligence-m09-continuation-v1', 'captures');
mkdirSync(OUT, { recursive: true });

const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
const json = (data: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data }) });

const mockUser = { id: 'user-1', email: 'owner@shop.test', full_name: 'Owner', role: 'owner', shop_id: 'shop-1', shopId: 'shop-1' };
const mockShop = { id: 'shop-1', name: 'Pilot Shop', slug: 'pilot', role: 'owner' };

const customerRow = {
    id: 'cust-1', name: 'Rahim Uddin', phone: '01711111111', email: 'rahim@example.com',
    channel_type: 'messenger', profile_pic: null, first_seen_at: iso(-40 * 86400000),
    state: 'REPEAT_BUYER', state_reasons: [{ code: 'MULTIPLE_DELIVERIES', params: { delivered: 3 } }],
    total_orders: 6, delivered_orders: 3, returned_orders: 1, delivered_value: 7250,
    order_coverage: { scanned: 6, total: 6, cap: 5000, complete: true },
    first_delivered_at: iso(-30 * 86400000), last_delivered_at: iso(-3 * 86400000), last_delivered_at_approximate: true,
    contact_window_open: true,
    last_order_at: iso(-2 * 86400000), last_activity_at: iso(-3600000),
    open_opportunity: { id: 'opp-1', status: 'OPEN', strength: 'HIGH', reasons: ['PURCHASE_INTENT'] },
};
const customerRows = [
    customerRow,
    { ...customerRow, id: 'cust-2', name: 'Farhana Begum', phone: '01822222222', state: 'BUYER',
      state_reasons: [{ code: 'HAS_ORDER', params: { orders: 1, delivered: 1 } }],
      total_orders: 1, delivered_orders: 1, returned_orders: 0, delivered_value: 1450,
      first_delivered_at: iso(-6 * 86400000), last_delivered_at: iso(-6 * 86400000), last_delivered_at_approximate: false,
      contact_window_open: false, open_opportunity: null },
    { ...customerRow, id: 'cust-3', name: 'Hasan Ali', phone: null, state: 'INTERESTED',
      state_reasons: [{ code: 'OPEN_OPPORTUNITY', params: { strength: 'MEDIUM' } }],
      total_orders: 0, delivered_orders: 0, returned_orders: 0, delivered_value: 0,
      first_delivered_at: null, last_delivered_at: null, last_delivered_at_approximate: false,
      contact_window_open: true,
      open_opportunity: { id: 'opp-3', status: 'ACTIONED', strength: 'MEDIUM', reasons: ['ASKED_VARIANT'] } },
];

const SEGMENT_DEFINITIONS = {
    repeat_buyer: 'Two or more orders with a completed delivery.',
    new_buyer: 'First completed delivery within the last 30 days.',
    interested: 'Has an open opportunity right now.',
    inactive: 'No recorded activity for 90 days or more.',
    follow_up_due: 'An open opportunity inside the 24-hour contact window.',
    returned_history: 'At least one order where every delivered item was returned.',
};

const summary = {
    window_days: 30, detected: 7, truncated: false,
    by_status: { OPEN: 2, ACTIONED: 1, CONVERTED: 3, DISMISSED: 1, EXPIRED: 0 },
    by_strength: { HIGH: 4, MEDIUM: 3 },
    dismissed_by_reason: { NOT_INTERESTED: 1 },
    conversion_rate: 0.6, median_minutes_to_action: 95, median_minutes_to_order: 2880,
    converted_outcomes: { delivered: 2, returned: 1, cancelled: 0, in_progress: 0, orders_scanned: 3, complete: false },
};

const demand = {
    window_days: 30, since: iso(-30 * 86400000), basis_version: 'product-demand/1.0.0',
    top: [
        { product_id: 'prod-1', product_name: 'Panjabi Black', product_missing: false, inquiry_opportunities: 4, inquiry_units: 7, view_events: 132, cart_events: 11, ordered_units: 9, delivered_units: 6, variants: [
            { variant_id: '8f14e45f-ceea-467a-9a1c-0d3f2a6b7c01', cart_events: 4, ordered_units: 5, delivered_units: 3 },
            { variant_id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c02', cart_events: 2, ordered_units: 2, delivered_units: 2 },
        ] },
        { product_id: 'prod-2', product_name: 'Sari Maroon', product_missing: false, inquiry_opportunities: 2, inquiry_units: 2, view_events: 44, cart_events: 3, ordered_units: 2, delivered_units: 2, variants: [] },
        { product_id: 'prod-3', product_name: 'Kurta White', product_missing: true, inquiry_opportunities: 1, inquiry_units: 3, view_events: 9, cart_events: 0, ordered_units: 1, delivered_units: 0, variants: [] },
    ],
    variant_questions: { opportunities: 3, linked_to_products: false },
    coverage: {
        opportunities: { scanned: 7, cap: 5000, complete: true },
        funnel_events: { scanned: 220, cap: 10000, complete: true },
        orders: { scanned: 12, total: 12, cap: 5000, complete: true },
        order_items_scanned: 17, complete: true,
    },
    definitions: {
        inquiry_opportunities: 'Leads that mentioned this product.',
        inquiry_units: 'Units asked about in those leads — an inquiry never proves a purchase.',
        view_events: 'Storefront views recorded for this product.',
        cart_events: 'Add-to-carts recorded for this product.',
        ordered_units: 'Units on orders created in the window.',
        delivered_units: 'Units on orders proven delivered by the shared delivery-outcome rule — not revenue.',
        variant_breakdown: 'Only variants recorded on events or order items are listed.',
        variant_questions: 'Variant questions across all leads; not tied to one specific product.',
    },
};

const opportunity = {
    id: 'opp-1', status: 'OPEN', strength: 'HIGH', reasons: ['PURCHASE_INTENT', 'ASKED_VARIANT'], signals: [],
    product_refs: [{ product_id: 'prod-1', name: 'Panjabi Black', quantity: 2 }],
    customer_id: 'cust-1', conversation_id: 'conv-1',
    first_signal_at: iso(-2 * 86400000), last_signal_at: iso(-90 * 60000), detected_at: iso(-2 * 86400000),
    actioned_at: null, actioned_by: null,
    expires_at: iso(5 * 86400000),
    contactability: { platform: 'messenger', window_open: true, window_closes_at: iso(7 * 3600000), reason: 'WITHIN_24H_WINDOW' },
    converted_order_id: null, resolved_at: null, resolved_by: null, resolution_reason: null,
    recommended_action: { code: 'REPLY_IN_INBOX', window_closes_at: iso(7 * 3600000) },
    customer: { id: 'cust-1', name: 'Rahim Uddin', channel_type: 'messenger' },
};
const opportunityHistory = {
    ...opportunity, id: 'opp-9', status: 'CONVERTED', expires_at: null, contactability: null,
    resolved_at: iso(-1 * 86400000), resolved_by: 'user-1', converted_order_id: 'ord-1',
    actioned_at: iso(-2 * 86400000), actioned_by: 'user-1', resolution_reason: null, recommended_action: null,
};

const detail = {
    customer: { ...customerRows[0], last_inbound_at: iso(-3600000), page: { id: 'pg', name: 'Pilot Shop', platform: 'messenger' } },
    contactability: { platform: 'messenger', window_open: true, window_closes_at: iso(21 * 3600000), reason: 'WITHIN_24H_WINDOW' },
    state: 'REPEAT_BUYER', state_reasons: customerRow.state_reasons, state_rules_version: 'customer-state/1.0.0',
    summary: {
        total_orders: 6, delivered_orders: 3, returned_orders: 1, cancelled_orders: 1, in_progress_orders: 1,
        ordered_value: 9500, delivered_value: 7250, first_order_at: iso(-30 * 86400000), last_order_at: iso(-2 * 86400000),
        last_delivered_at: iso(-3 * 86400000), first_delivered_at: iso(-30 * 86400000), last_delivered_at_approximate: true,
        order_coverage: { scanned: 6, total: 6, cap: 5000, complete: true },
    },
    rto_signal: { available: true, tier: 'clear', risk_score: 0, list: null, network: null },
    orders: [
        { id: 'ord-1', order_number: 'ORD-100', created_at: iso(-30 * 86400000), total: 2900, order_status: 'delivered', payment_status: 'COD', delivery_status: 'delivered', delivery_provider: 'pathao', outcome: 'DELIVERED', link: 'CUSTOMER', confidence: null },
        { id: 'ord-2', order_number: 'ORD-104', created_at: iso(-12 * 86400000), total: 1450, order_status: 'returned', payment_status: 'COD', delivery_status: 'returned', delivery_provider: 'steadfast', outcome: 'RETURNED', link: 'CUSTOMER', confidence: null },
        { id: 'ord-3', order_number: 'ORD-107', created_at: iso(-4 * 86400000), total: 2900, order_status: 'delivered', payment_status: 'COD', delivery_status: 'delivered', delivery_provider: null, outcome: 'DELIVERED', link: 'PHONE_MATCH', phone_match_ambiguous: true, confidence: null },
    ],
    conversations: [{ id: 'conv-1', channel_type: 'messenger', last_message_at: iso(-3600000), customer_messages: 5 }],
    opportunities: [opportunity],
    timeline: [
        { type: 'ORDER_PLACED', at: iso(-30 * 86400000), order_id: 'ord-1', order_number: 'ORD-100', link: 'CUSTOMER' },
        { type: 'ORDER_DELIVERED', at: iso(-3 * 86400000), order_id: 'ord-3', order_number: 'ORD-107', link: 'PHONE_MATCH', approximate_time: true, phone_match_ambiguous: true },
        { type: 'OPPORTUNITY_DETECTED', at: iso(-2 * 86400000), opportunity_id: 'opp-1', strength: 'HIGH', reasons: ['PURCHASE_INTENT'] },
        { type: 'CUSTOMER_MESSAGE', at: iso(-90 * 60000), conversation_id: 'conv-1', customer_messages: 2 },
    ],
};

const overview = {
    total_records: 3, buyers: 2, repeat_buyers: 1, new_buyers: 1, open_opportunities: 2,
    scanned_orders: 14, total_linked_orders: 14, order_scan_cap: 5000, coverage_complete: true,
    definitions: {
        buyers: 'Customers with at least one delivered order in the scanned set.',
        repeat_buyers: 'Customers with two or more delivered orders.',
        new_buyers: 'Customers whose first delivered order is within the last 30 days.',
        open_opportunities: 'Leads waiting on a manual reply (open or actioned).',
        order_linkage: 'Customer counts use orders linked by customer record or verified phone.',
    },
};

async function setup(page: Page, lang: 'en' | 'bn') {
    let authenticated = false;
    await page.addInitScript((l) => {
        localStorage.setItem('easymod_lang', l);
        localStorage.setItem('easymod:business-setup:default:complete-dismissed', '1');
        localStorage.setItem('easymod:business-setup:shop-1:complete-dismissed', '1');
    }, lang);
    const handler = async (route: Route) => {
        const url = new URL(route.request().url());
        const path = url.pathname;
        const method = route.request().method();
        if (path === '/api/csrf') return route.fulfill(json({ csrfToken: 'csrf-capture' }));
        if (path === '/api/auth/signin' && method === 'POST') { authenticated = true; return route.fulfill(json({ user: mockUser, currentShop: mockShop, allShops: [mockShop] })); }
        if (path === '/api/auth/me') return authenticated ? route.fulfill(json({ user: mockUser, currentShop: mockShop, allShops: [mockShop] })) : route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ success: false }) });
        if (path === '/api/setup/status') return route.fulfill(json({ isComplete: true, completedCount: 4, totalCount: 4, progressPercent: 100, tasks: [] }));
        if (path === '/api/subscription') return route.fulfill(json({ plan: 'MERCHANT', status: 'active', contract: 'DELIVERED_ORDER' }));
        if (path === '/api/customer-intelligence/status') return route.fulfill(json({ customer_intelligence: true, order_confidence_mode: 'off' }));
        if (path === '/api/customer-intelligence/overview') return route.fulfill(json(overview));
        if (path === '/api/customer-intelligence/customers') {
            const segment = url.searchParams.get('segment');
            const lowerBound = segment === 'follow_up_due';
            // List bodies are FLAT: { success, data[], total, page, pageSize, ... }.
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
                success: true,
                data: customerRows, total: segment ? (lowerBound ? 3012 : customerRows.length) : customerRows.length,
                page: 1, pageSize: 20,
                segment_definitions: SEGMENT_DEFINITIONS, segment_definitions_version: 'customer-segments/1.0.0',
                ...(segment ? {
                    segment, segment_definition: SEGMENT_DEFINITIONS[segment as keyof typeof SEGMENT_DEFINITIONS],
                    segment_coverage: { customers_scanned: lowerBound ? 2000 : 3, customers_total: lowerBound ? 3012 : 3, cap: 2000, complete: !lowerBound, order_coverage_complete: true },
                } : {}),
            }) });
        }
        if (/^\/api\/customer-intelligence\/customers\/[\w-]+$/.test(path)) return route.fulfill(json(detail));
        if (path === '/api/customer-intelligence/opportunities') {
            const history = url.searchParams.get('status') === 'RESOLVED';
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
                success: true,
                data: history ? [opportunityHistory] : [opportunity],
                total: history ? 3 : 2, page: 1, pageSize: 20,
                sort: url.searchParams.get('sort') || 'priority',
                sort_definition: 'Strength first (HIGH before MEDIUM), then newest signal.',
            }) });
        }
        if (path === '/api/customer-intelligence/opportunities/summary') return route.fulfill(json(summary));
        if (path === '/api/customer-intelligence/product-demand') return route.fulfill(json(demand));
        if (path === '/api/customer/tags' || path === '/api/notifications/in-app' || path === '/api/notifications/telegram') return route.fulfill(json([]));
        if (path === '/api/order/counts') return route.fulfill(json({ to_confirm: 2, to_pack: 1, booked: 0, in_transit: 4, needs_action: 1, returned: 1, delivered: 9, total: 18 }));
        if (path === '/api/conversation/needs-reply-count') return route.fulfill(json({ count: 3, scanned: 40, cap: 200, coverageComplete: true, generated_at: iso(-60000) }));
        if (path === '/api/product/stock-exceptions') return route.fulfill(json({ outOfStock: 2, lowStock: 5, exceptions: 7, scanned: 240, cap: 1000, coverageComplete: true, generated_at: iso(-120000) }));
        if (path === '/api/shop/delivery/readiness') return route.fulfill(json({ provider: null, ready: false, connected: false, active: false, credentials_configured: false, provider_store_id: null, provider_store_count: 0, pickup_location_configured: false, pickup_enabled: false, pickup_summary: null, provider_pickup_meta: {}, pickup_locations_count: 0, missing: [], missing_fields: [], status: 'NOT_CONNECTED', providers: [] }));
        if (path.startsWith('/api/customer/')) return route.fulfill(json({ data: [], total: 0 }));
        return route.fulfill(json([]));
    };
    // Predicate on pathname only — a **/api/** glob also swallows /src/api/*
    // modules served by the dev server.
    await page.route((url) => url.pathname.startsWith('/api/'), handler);
    await page.goto('/signin');
    await page.getByLabel(/email|ইমেই/i).fill('owner@shop.test');
    await page.getByLabel(/password|পাসওয়ার্ড/i).fill('CapturePass123!');
    await page.getByRole('button', { name: /sign in|সাইন ইন|লগইন/i }).click();
    await page.waitForURL(/\/(dashboard|inbox|customers)/);
}

async function capture(page: Page, name: string, url: string, pre?: () => Promise<void>) {
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    if (pre) await pre();
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
    expect(page).not.toHaveURL(/\/signin/);
}

const views: Array<[string, string, () => Promise<void> | undefined]> = [
    ['list', '/customers', undefined],
    ['list-segment', '/customers?segment=follow_up_due', undefined],
    ['opportunities', '/customers?tab=opportunities', undefined],
    ['insights', '/customers?tab=insights', undefined],
    ['detail', '/customers/cust-1', undefined],
    ['dashboard', '/dashboard', undefined],
];

for (const lang of ['en', 'bn'] as const) {
    for (const width of [390, 1440]) {
        test(`captures ${lang} @ ${width}px`, async ({ page }) => {
            test.setTimeout(240_000);
            await page.setViewportSize({ width, height: 1400 });
            await setup(page, lang);
            for (const [name, url, pre] of views) {
                await capture(page, `${name}-${lang}-${width}`, url, pre);
            }
        });
    }
}
