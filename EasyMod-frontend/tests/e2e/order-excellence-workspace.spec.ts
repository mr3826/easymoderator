/**
 * M08 order-excellence workspace evidence (mock-only, CI subset).
 *
 * Proves the ORD-14/16/17/18/19 merchant surface against contract-shaped
 * mocks with allowlist+abort discipline (orders-guardrails pattern):
 * server pagination meta honesty, SERVER-side CSV export (not the dead
 * client-side one), returns lifecycle decisions (approve ≠ receive),
 * variant snapshot rendering, amendment editor round-trip, activity feed,
 * and Bengali-numeral localization of the new counts.
 */
import { test, expect, type Page, type Route } from '@playwright/test';

const mockUser = { id: 'user-1', full_name: 'Test Owner', email: 'owner@shop.bd' };
const mockShop = { id: 'shop-1', unique_code: 'SHOP1', shop_name: 'My BD Shop', role: 'owner' };
const json = (data: unknown) => ({ success: true, data });

const orders = [
    {
        id: 'order-1', order_number: 'ORD-1001', customer_name: 'Rahim Uddin', customer_phone: '01711000001',
        delivery_address: 'Mirpur-10, Dhaka',
        items: [
            { product_id: 'p-1', product_name: 'Panjabi', productName: 'Panjabi', variant_id: 'v-l', variant_name: 'Size: L', quantity: 2, price: 850 },
        ],
        subtotal: 1700, discount: 0, tax: 0, delivery_fee: 60,
        total: 1760, status: 'pending', channel: 'manual', payment_method: 'COD', payment_status: 'unpaid',
        fulfillment_status: 'unfulfilled', delivery_status: null, created_at: '2026-12-10T08:00:00Z', metadata: {},
    },
];

const KNOWN_PATHS = new Set([
    '/api/csrf', '/api/auth/me', '/api/auth/signin', '/api/product', '/api/payment/config',
    '/api/notifications/in-app', '/api/subscription', '/api/order/counts', '/api/order',
    '/api/order/export', '/api/order/returns', '/api/addons',
    '/api/conversation', '/api/commercial/claims', '/api/commercial/billing-standing', '/api/public/commercial-contract',
    '/api/conversation/needs-reply-count', '/api/product/stock-exceptions', '/api/shop/delivery/readiness', '/api/channels/meta',
]);
const KNOWN_PATTERNS = [
    /^\/api\/order\/[^/]+$/,
    /^\/api\/order\/[^/]+\/amend$/,
    /^\/api\/order\/[^/]+\/activity$/,
    /^\/api\/order\/[^/]+\/return$/,
    /^\/api\/order\/[^/]+\/return\/status$/,
    /^\/api\/order\/[^/]+\/courier\/eligibility$/,
    /^\/api\/order-confidence\/orders\/[^/]+$/,
    /^\/api\/conversation\/[^/]+\/messages$/,
    /^\/api\/notifications\/in-app\/[\w-]+\/read$/,
];

const returns = [
    {
        orderId: 'order-9', orderNumber: 'ORD-0999', customerName: 'Karim', customerPhone: '01711000009',
        orderStatus: 'delivered', total: 900, returnRef: 'RET-1', returnReason: 'Wrong size',
        returnStatus: 'pending_approval', returnRequestedAt: '2026-12-11T10:00:00Z',
        returnDecidedAt: null, returnReceivedAt: null,
    },
    {
        orderId: 'order-8', orderNumber: 'ORD-0998', customerName: 'Salma', customerPhone: '01711000008',
        orderStatus: 'delivered', total: 1200, returnRef: 'RET-2', returnReason: 'Damaged',
        returnStatus: 'approved', returnRequestedAt: '2026-12-09T10:00:00Z',
        returnDecidedAt: '2026-12-10T09:00:00Z', returnReceivedAt: null,
    },
];

async function setupRoutes(page: Page, captured: { requests: string[]; bodies: Record<string, unknown> }) {
    const state = { signedIn: false, unexpected: [] as string[] };
    await page.route((url) => url.pathname.startsWith('/api/'), async (route: Route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        const method = request.method();
        captured.requests.push(`${method} ${path}`);
        const known = KNOWN_PATHS.has(path) || KNOWN_PATTERNS.some((p) => p.test(path));
        if (!known) {
            state.unexpected.push(`${method} ${path}`);
            return route.abort();
        }
        if (path === '/api/csrf') return route.fulfill({ json: json({ csrfToken: 'csrf-test' }) });
        if (path === '/api/auth/me') {
            if (!state.signedIn) return route.fulfill({ status: 401, json: { success: false } });
            return route.fulfill({ json: json({ user: mockUser, currentShop: mockShop, allShops: [mockShop] }) });
        }
        if (path === '/api/auth/signin' && method === 'POST') {
            state.signedIn = true;
            return route.fulfill({ json: json({ user: mockUser, currentShop: mockShop, allShops: [mockShop] }) });
        }
        if (path === '/api/product') return route.fulfill({ json: json([]) });
        if (path === '/api/payment/config') return route.fulfill({ json: json([{ id: 'cod-config', gateway: 'cod', is_enabled: true }]) });
        if (path === '/api/notifications/in-app') return route.fulfill({ json: json([]) });
        if (path === '/api/subscription') return route.fulfill({ json: json({ plan: 'MERCHANT', status: 'active', contract: 'DELIVERED_ORDER' }) });
        if (path === '/api/addons') return route.fulfill({ json: json({ shop_id: 'shop-1', role: 'owner', addons: [] }) });
        if (path === '/api/order/counts') return route.fulfill({ json: json({ total: 47, to_confirm: 1, to_pack: 0, booked: 0, in_transit: 0, needs_action: 0, returned: 2, delivered: 40 }) });
        if (path === '/api/order/returns' && method === 'GET') return route.fulfill({ json: json(returns) });
        if (path === '/api/order/export' && method === 'GET') {
            return route.fulfill({
                status: 200,
                contentType: 'text/csv; charset=utf-8',
                headers: { 'x-export-truncated': 'false' },
                body: 'Order,Date,Customer\r\nORD-1001,2026-12-10,Rahim Uddin\r\n',
            });
        }
        if (path === '/api/order' && method === 'GET') {
            // ORD-18: the honest server meta — 47 total, this is page 1 of 3.
            return route.fulfill({ json: { success: true, data: orders, meta: { total: 47, page: 1, limit: 20, pages: 3 } } });
        }
        if (/^\/api\/order\/[^/]+\/amend$/.test(path) && method === 'PATCH') {
            captured.bodies.amend = JSON.parse(request.postData() || '{}');
            return route.fulfill({ json: json({ ...orders[0], subtotal: 850, total: 910, items: orders[0].items.map((i) => ({ ...i, quantity: 1 })) }) });
        }
        if (/^\/api\/order\/[^/]+\/activity$/.test(path) && method === 'GET') {
            return route.fulfill({ json: json({ order_id: 'order-1', events: [
                { at: '2026-12-10T08:00:00Z', actor: 'user-1', kind: 'order_created', changes: null },
                { at: '2026-12-10T08:05:00Z', actor: 'user-1', kind: 'amendment', changes: { items: { from: [], to: [] } } },
            ] }) });
        }
        if (/^\/api\/order\/[^/]+\/return\/status$/.test(path) && method === 'PATCH') {
            captured.bodies.returnStatus = JSON.parse(request.postData() || '{}');
            const next = captured.bodies.returnStatus?.status === 'received' ? 'received' : String(captured.bodies.returnStatus?.status);
            return route.fulfill({ json: json({ orderId: path.split('/')[3], returnRef: 'RET-x', returnStatus: next }) });
        }
        if (/^\/api\/order\/[^/]+$/.test(path) && method === 'GET') {
            return route.fulfill({ json: json(orders[0]) });
        }
        if (/^\/api\/order-confidence\/orders\//.test(path)) return route.fulfill({ json: json({ mode: 'off', decision: null }) });
        if (path === '/api/conversation') return route.fulfill({ json: json({ data: [], total: 0, page: 1, pageSize: 1 }) });
        if (/^\/api\/conversation\/[^/]+\/messages$/.test(path)) return route.fulfill({ json: json({ messages: [], pagination: { page: 1, totalPages: 1 } }) });
        if (path === '/api/commercial/claims') return route.fulfill({ json: json({ surface: 'usage-banner', locale: 'en', contractVersion: '1.0.0', registryHash: `sha256:${'a'.repeat(64)}`, decisions: [] }) });
        if (path === '/api/commercial/billing-standing') return route.fulfill({ json: json({ overdue: false, contractVersion: '1.0.0', dueDays: 7, payUrl: 'http://localhost:4173/subscription', claimId: 'billing.overdue_policy' }) });
        if (path === '/api/public/commercial-contract') return route.fulfill({ json: json({ contract_version: '1.0.0', contract_hash: `sha256:${'b'.repeat(64)}` }) });
        if (path === '/api/conversation/needs-reply-count') return route.fulfill({ json: json({ count: 0, scanned: 0, cap: 200, coverageComplete: true, generated_at: '2026-01-01T00:00:00.000Z' }) });
        if (path === '/api/product/stock-exceptions') return route.fulfill({ json: json({ outOfStock: 0, lowStock: 0, exceptions: 0, scanned: 0, cap: 1000, coverageComplete: true, generated_at: '2026-01-01T00:00:00.000Z' }) });
        if (path === '/api/shop/delivery/readiness') return route.fulfill({ json: json({ provider: null, ready: false, connected: false, active: false, credentials_configured: false, provider_store_id: null, provider_store_count: 0, pickup_location_configured: false, pickup_enabled: false, pickup_summary: null, provider_pickup_meta: {}, pickup_locations_count: 0, missing: ['provider_not_connected'], missing_fields: ['provider_not_connected'], status: 'SETUP_INCOMPLETE', providers: [] }) });
        if (path === '/api/channels/meta') return route.fulfill({ json: json([]) });
        return route.fulfill({ json: json([]) });
    });
    return state;
}

async function loginAndGo(page: Page) {
    await page.goto('/signin');
    await page.getByLabel(/email/i).fill('owner@shop.bd');
    await page.getByLabel(/password/i).fill('Password123!');
    await page.getByRole('button', { name: /sign in/i }).click();
    await page.waitForURL(/\/(dashboard|inbox)/);
    await page.goto('/orders');
    await expect(page.getByTestId('orders-bucket-all')).toBeVisible({ timeout: 45_000 });
}

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        window.localStorage.setItem('easymod_lang', 'en');
        window.localStorage.setItem('easymod:business-setup:default:complete-dismissed', '1');
        window.localStorage.setItem('easymod:business-setup:shop-1:complete-dismissed', '1');
    });
});

test('ORD-18: pagination shows the honest server total, not the page length', async ({ page }) => {
    const captured = { requests: [] as string[], bodies: {} as Record<string, unknown> };
    const state = await setupRoutes(page, captured);
    await loginAndGo(page);
    await expect(page.getByTestId('orders-pagination-summary')).toContainText('47 results');
    await expect(page.getByTestId('orders-pagination').getByRole('button', { name: 'Next' })).toBeEnabled();
    await expect(page.getByTestId('orders-pagination').getByRole('button', { name: 'Previous' })).toBeDisabled();
    expect(state.unexpected).toEqual([]);
});

test('ORD-16: export hits the server endpoint and downloads', async ({ page }) => {
    const captured = { requests: [] as string[], bodies: {} as Record<string, unknown> };
    const state = await setupRoutes(page, captured);
    await loginAndGo(page);
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('orders-export').click();
    await downloadPromise;
    expect(captured.requests.some((r) => r === 'GET /api/order/export')).toBe(true);
    expect(state.unexpected).toEqual([]);
});

test('ORD-14: returns panel lists rows and the receive decision is explicit', async ({ page }) => {
    const captured = { requests: [] as string[], bodies: {} as Record<string, unknown> };
    const state = await setupRoutes(page, captured);
    await loginAndGo(page);
    await page.getByTestId('orders-returns-open').click();
    await expect(page.getByTestId('returns-panel')).toBeVisible();
    await expect(page.getByTestId('return-approve-order-9')).toBeVisible();
    await expect(page.getByTestId('return-receive-order-8')).toBeVisible();
    // Approved shows RECEIVE — approval alone never claims restock.
    await expect(page.getByTestId('return-receive-order-8')).toBeEnabled();
    await page.getByTestId('return-receive-order-8').click();
    await expect.poll(() => captured.bodies.returnStatus).toEqual({ status: 'received' });
    expect(state.unexpected).toEqual([]);
});

test('ORD-18/19: detail shows the variant snapshot, activity feed, and amendment editor', async ({ page }) => {
    const captured = { requests: [] as string[], bodies: {} as Record<string, unknown> };
    const state = await setupRoutes(page, captured);
    await loginAndGo(page);
    await page.getByRole('button', { name: 'ORD-1001' }).click();
    await expect(page.getByTestId('order-detail-panel')).toBeVisible();
    // ORD-18: purchase-time variant label, never a live re-read.
    await expect(page.getByTestId('detail-item-variant-0')).toContainText('Size: L');
    // ORD-19: durable activity events.
    await expect(page.getByTestId('activity-event-0')).toBeVisible();
    // ORD-17: pre-dispatch unpaid order offers the amendment editor.
    await expect(page.getByTestId('order-amend-section')).toBeVisible();
    await page.getByRole('button', { name: 'Amend' }).click();
    await page.getByTestId('amend-qty-0').fill('1');
    await page.getByTestId('amend-save').click();
    await expect.poll(() => captured.bodies.amend).toMatchObject({
        items: [{ product_id: 'p-1', variant_id: 'v-l', quantity: 1 }],
    });
    expect(state.unexpected).toEqual([]);
});

test('ORD-18: Bangla locale renders Bengali numerals in the pagination count', async ({ page }) => {
    const captured = { requests: [] as string[], bodies: {} as Record<string, unknown> };
    await setupRoutes(page, captured);
    await loginAndGo(page);
    // Use the app's own language control — the real merchant path, and it
    // survives the beforeEach initScript (which only seeds the initial load).
    await page.getByRole('button', { name: 'Switch to Bengali' }).click();
    // 47 must render as ৪৭ under the bn locale (no Latin digits in Bangla copy).
    await expect(page.getByTestId('orders-pagination-summary')).toContainText('৪৭');
});
