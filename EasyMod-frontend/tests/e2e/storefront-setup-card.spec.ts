/**
 * Task 7 (S08/S09/S11): the Settings hub Storefront setup card, mock-only.
 *
 * Proves, against the real hub route with allowlist+abort discipline (same
 * pattern as chat-settings-nav.spec.ts):
 *  - every section-C state renders from authoritative reads only — no manage
 *    request for member or unentitled shops, a single deduplicated read for
 *    the entitled owner, skeleton while pending, unavailable+retry on failure
 *    (never a Create affordance), Set up / Continue / Manage per record state;
 *  - "View store" is built ONLY from a safe persisted slug — a bad slug gets
 *    repair copy and no link;
 *  - hub render triggers no catalog/stats/handoff/public traffic and no write;
 *  - both manager entry points mount, navigation creates nothing, and after an
 *    explicit publish in the manager the RETURNED card shows the published
 *    state (invalidated query key refetches on remount).
 * Buyer checkout/receipt semantics are owned by commerce-os-storefront.spec.ts
 * (reused, not duplicated here). EN + one BN pass.
 */
import { test, expect, type Page, type Route } from '@playwright/test';

const mockUser = { id: 'user-1', full_name: 'Test Owner', email: 'owner@shop.bd' };
const ownerShop = { id: 'shop-1', unique_code: 'SHOP1', shop_name: 'My BD Shop', role: 'owner' };
const memberShop = { id: 'shop-2', unique_code: 'SHOP2', shop_name: 'Member Shop', role: 'member' };
const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const json = (data: unknown) => ({ success: true, data });

const STORE_UNPUBLISHED = {
    id: 'store-1', slug: 'night-live', title: 'Rina Saree Boutique',
    description: 'Live sale', logo_url: null,
    settings: { delivery_fee: null, delivery_note: '' },
    selected_products: [{ product_id: 'p-1', variant_ids: ['v-1'] }],
    is_published: false, published: false, published_at: null, status: 'draft',
};
const STORE_PUBLISHED = { ...STORE_UNPUBLISHED, is_published: true, published: true, published_at: iso(3_600_000), status: 'published' };
const STORE_BAD_SLUG = { ...STORE_PUBLISHED, slug: 'Bad Slug!' };

const catalogProducts = [{
    id: 'p-1', name: 'Jamdani Saree', price: 3200, status: 'active', is_active: true,
    product_variants: [{ id: 'v-1', option_name: 'Color', option_value: 'Red', price: 3200 }],
}];

type Scenario = 'none' | 'unpublished' | 'published' | 'bad-slug' | 'error' | 'rate-limit' | 'malformed' | 'slow';

interface MockOptions {
    role: 'owner' | 'member';
    entitled: boolean;
    scenario: Scenario;
}

async function setupRoutes(page: Page, options: Partial<MockOptions> = {}) {
    const opts: MockOptions = { role: 'owner', entitled: true, scenario: 'none', ...options };
    const state = {
        signedIn: false,
        unexpected: [] as string[],
        manageReads: 0,
        manageWrites: [] as string[],
        calls: [] as string[],
        publishedOverride: false,
    };
    await page.route((url) => url.pathname.startsWith('/api/'), async (route: Route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        const method = request.method();
        state.calls.push(`${method} ${path}`);
        if (path.startsWith('/api/storefront/manage') && method !== 'GET') state.manageWrites.push(`${method} ${path}`);
        if (path === '/api/storefront/manage' && method === 'GET') {
            state.manageReads += 1;
            if (opts.scenario === 'slow') return new Promise<void>(() => {}); // never settles
            if (opts.scenario === 'error') return route.fulfill({ status: 403, json: { success: false, error: { code: 'STOREFRONT_FORBIDDEN', message: 'Not allowed' } } });
            if (opts.scenario === 'rate-limit') return route.fulfill({ status: 429, json: { success: false, error: { code: 'RATE_LIMITED' } } });
            if (opts.scenario === 'malformed') return route.fulfill({ json: { success: true } }); // envelope without data
            if (opts.scenario === 'none') return route.fulfill({ json: json(null) });
            if (state.publishedOverride) return route.fulfill({ json: json(STORE_PUBLISHED) });
            const store = opts.scenario === 'unpublished' ? STORE_UNPUBLISHED : opts.scenario === 'bad-slug' ? STORE_BAD_SLUG : STORE_PUBLISHED;
            return route.fulfill({ json: json(store) });
        }
        if (path === '/api/storefront/manage/publish' && method === 'POST') {
            state.publishedOverride = true;
            return route.fulfill({ json: json({ ...STORE_PUBLISHED }) });
        }
        if (path === '/api/storefront/manage/unpublish' && method === 'POST') {
            state.publishedOverride = false;
            return route.fulfill({ json: json({ ...STORE_UNPUBLISHED }) });
        }
        if (path === '/api/product' || path === '/api/products') return route.fulfill({ json: json(catalogProducts) });
        if (path === '/api/storefront/manage/stats') {
            return route.fulfill({ json: json({ days: 7, since: iso(7 * 86400_000), visits: 0, add_to_carts: 0, handoff_copies: 0, orders: 0, unique_customers: 0, delivered_orders: 0, delivered_revenue_bdt: 0, campaign_refs: [] }) });
        }
        if (path.endsWith('/handoff') || path.startsWith('/api/storefront/public/')) {
            return route.fulfill({ json: json({ available: false }) });
        }
        // Every other management mutation the manager may issue.
        if (path.startsWith('/api/storefront/manage') && ['POST', 'PATCH', 'PUT'].includes(method)) {
            return route.fulfill({ json: json(opts.scenario === 'none' ? STORE_UNPUBLISHED : STORE_PUBLISHED) });
        }

        const known = [
            '/api/csrf', '/api/auth/me', '/api/auth/signin', '/api/setup/status',
            '/api/dashboard/metrics', '/api/dashboard/queue', '/api/order', '/api/subscription',
            '/api/notifications/in-app', '/api/notifications/telegram', '/api/shop/business-info',
            '/api/shop/ai-settings', '/api/conversation', '/api/conversation/events', '/api/templates',
            '/api/inbox/actions', '/api/channels/meta', '/api/audit', '/api/commercial/claims',
            '/api/commercial/billing-standing', '/api/public/commercial-contract',
            '/api/order/counts', '/api/conversation/needs-reply-count',
            '/api/product/stock-exceptions', '/api/shop/delivery/readiness', '/api/addons',
            '/api/storefront/manage', '/api/storefront/manage/publish', '/api/storefront/manage/stats',
            '/api/product', '/api/products',
        ].includes(path)
            || /^\/api\/conversation\/[\w-]+$/.test(path)
            || /^\/api\/conversation\/[\w-]+\/messages$/.test(path)
            || /^\/api\/conversation\/[\w-]+\/read$/.test(path)
            || /^\/api\/notifications\/in-app\/[\w-]+\/read$/.test(path)
            || /^\/api\/channels\/meta\/[\w-]+\/settings$/.test(path)
            || path.startsWith('/api/storefront/public/');
        if (!known) {
            state.unexpected.push(`${method} ${path}`);
            return route.abort();
        }
        if (path === '/api/csrf') return route.fulfill({ json: json({ csrfToken: 'csrf-test' }) });
        if (path === '/api/auth/me') {
            if (!state.signedIn) return route.fulfill({ status: 401, json: { success: false } });
            const shop = opts.role === 'owner' ? ownerShop : memberShop;
            return route.fulfill({ json: json({ user: mockUser, currentShop: shop, allShops: [shop] }) });
        }
        if (path === '/api/auth/signin' && method === 'POST') {
            state.signedIn = true;
            const shop = opts.role === 'owner' ? ownerShop : memberShop;
            return route.fulfill({ json: json({ user: mockUser, currentShop: shop, allShops: [shop] }) });
        }
        if (path === '/api/setup/status') {
            return route.fulfill({ json: json({
                isComplete: true, completedCount: 4, totalCount: 4, progressPercent: 100, tasks: [],
                counts: { connectedFacebookPages: 1, webhookVerifiedFacebookPages: 1, activeProducts: 3, activeFaqs: 2 },
                generatedAt: iso(0),
            }) });
        }
        if (path === '/api/addons') {
            return route.fulfill({ json: json({ shop_id: ownerShop.id, role: opts.role, addons: [
                { code: 'STOREFRONT', name: 'Storefront', category: 'commerce', availability: 'pilot_approval_required', billing_terms: 'not_activated', price_bdt_monthly: null, summary: '', limits: [], eligible: opts.entitled, enabled: opts.entitled, enabled_at: opts.entitled ? iso(86400_000) : null },
            ] }) });
        }
        if (path === '/api/subscription') return route.fulfill({ json: json({ plan: 'MERCHANT', status: 'active', contract: 'DELIVERED_ORDER' }) });
        if (path === '/api/commercial/claims') return route.fulfill({ json: json({ surface: 'usage-banner', locale: 'en', contractVersion: '1.0.0', registryHash: `sha256:${'a'.repeat(64)}`, decisions: [] }) });
        if (path === '/api/commercial/billing-standing' && method === 'GET') return route.fulfill({ json: json({ overdue: false, contractVersion: '1.0.0', dueDays: 7, payUrl: 'http://localhost:4287/subscription', claimId: 'billing.overdue_policy' }) });
        if (path === '/api/public/commercial-contract') return route.fulfill({ json: json({ contract_version: '1.0.0', contract_hash: `sha256:${'b'.repeat(64)}` }) });
        if (path === '/api/notifications/in-app') return route.fulfill({ json: json([]) });
        if (path === '/api/notifications/telegram') return route.fulfill({ json: json({ connected: false }) });
        if (path === '/api/shop/ai-settings' && method === 'GET') return route.fulfill({ json: json({ aiReplyMode: 'MANUAL' }) });
        if (path === '/api/conversation' && method === 'GET') {
            return route.fulfill({ json: json({ conversations: [], ai_reply_mode: 'MANUAL', pagination: { total: 0, page: 1, pageSize: 50, totalPages: 1 } }) });
        }
        if (path === '/api/conversation/events') {
            return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'retry: 10000\n\n' });
        }
        if (path === '/api/shop/business-info' && method === 'GET') {
            return route.fulfill({ json: json({ businessInfo: {
                shopName: 'My BD Shop', phone: '01700000000', address: 'Dhaka',
                openingHours: '9am-6pm', additionalInfo: '', socialLinks: {},
            }, shop: ownerShop }) });
        }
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
}

/**
 * Open the hub, with ONE bounded recovery: on a contended cold dev server the
 * hub document occasionally boots without issuing its hydration reads (observed
 * as zero /api traffic for >12s while the page renders). That is a dev-server
 * boot stall, not app behavior — a single reload reproduces the warm path that
 * passes deterministically. Assertions themselves are unchanged.
 */
async function openHub(page: Page, state: { calls: string[] }) {
    await page.goto('/manage-shop');
    const hydrated = await page
        .waitForFunction(() => performance.getEntriesByType('resource').some((e) => (e.name ?? '').includes('/api/addons')), null, { timeout: 12_000 })
        .then(() => true)
        .catch(() => false);
    if (!hydrated) {
        await page.reload();
    }
}

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        window.localStorage.setItem('easymod_lang', 'en');
        window.localStorage.setItem('easymod:business-setup:default:complete-dismissed', '1');
        window.localStorage.setItem('easymod:business-setup:shop-1:complete-dismissed', '1');
        window.localStorage.setItem('easymod:business-setup:shop-2:complete-dismissed', '1');
    });
});

test('S08 passive: member sees the tile with no management read at all', async ({ page }) => {
    const state = await setupRoutes(page, { role: 'member' });
    await loginAndGo(page);
    await openHub(page, state);
    const card = page.getByTestId('storefront-setup-card');
    await expect(card).toHaveAttribute('data-state', 'passive');
    // Passive state: the tile itself is the link to the manager.
    await expect(card).toHaveAttribute('href', '/manage-shop/storefront');
    await expect(card).toContainText('Storefront setup');
    expect(state.manageReads).toBe(0);
    expect(state.manageWrites).toEqual([]);
    expect(state.unexpected).toEqual([]);
});

test('S08 passive: confirmed-ineligible owner sees the tile with no management read', async ({ page }) => {
    const state = await setupRoutes(page, { entitled: false, scenario: 'slow' });
    await loginAndGo(page);
    await openHub(page, state);
    await expect(page.getByTestId('storefront-setup-card')).toHaveAttribute('data-state', 'passive');
    // 'slow' proves the absence structurally: a leaked query would hang forever.
    await page.waitForTimeout(750);
    expect(state.manageReads).toBe(0);
    expect(state.unexpected).toEqual([]);
});

test('S08 none: entitled owner with no record gets "Set up storefront" and one deduped read', async ({ page }) => {
    const state = await setupRoutes(page, { scenario: 'none' });
    await loginAndGo(page);
    await openHub(page, state);

    // 45s first-paint budget only: absorbs one-time dev-server transform cost
    // for this new route module (same reasoning as the 60s test timeout in
    // playwright.config.ts). Logic assertions below keep the 20s default.
    const action = page.getByTestId('storefront-setup-card').getByRole('link', { name: 'Set up storefront', exact: true });
    await expect(action).toHaveAttribute('href', '/manage-shop/storefront', { timeout: 45_000 });
    await expect(page.getByTestId('storefront-setup-card')).toHaveAttribute('data-state', 'none');
    await expect(page.getByTestId('storefront-setup-card').getByText('Storefront setup', { exact: true })).toBeVisible();
    // One read per mount — no duplicate fetch.
    expect(state.manageReads).toBe(1);
    // Hub render must not touch catalog/stats/handoff/public endpoints.
    expect(state.calls.filter((c) => c.includes('/api/product') && !c.includes('stock-exceptions'))).toEqual([]);
    expect(state.calls.filter((c) => c.includes('/stats'))).toEqual([]);
    expect(state.calls.filter((c) => c.includes('/handoff'))).toEqual([]);
    expect(state.calls.filter((c) => c.includes('/api/storefront/public/'))).toEqual([]);
    expect(state.manageWrites).toEqual([]);

    // Navigation only: clicking never writes.
    await action.click();
    await expect(page).toHaveURL(/\/manage-shop\/storefront$/);
    await expect(page.getByRole('heading', { name: 'Shopping page', exact: true }).first()).toBeVisible();
    expect(state.manageWrites.filter((w) => w === 'POST /api/storefront/manage')).toEqual([]);
    expect(state.unexpected).toEqual([]);
});

test('S08 none (BN): the card reads স্টোরফ্রন্ট সেটআপ / তৈরি করুন', async ({ page }) => {
    const state = await setupRoutes(page, { scenario: 'none' });
    await loginAndGo(page);
    await openHub(page, state);
    // Toggle inside the hub (no reload after): the in-app language switch
    // translates the shell and card in place.
    await page.getByRole('button', { name: 'Switch to Bengali' }).click();
    await expect(page.getByTestId('storefront-setup-card').getByRole('link', { name: 'স্টোরফ্রন্ট তৈরি করুন', exact: true }))
        .toHaveAttribute('href', '/manage-shop/storefront', { timeout: 45_000 });
    expect(state.unexpected).toEqual([]);
});

test('S08 unpublished: continue setup shows the saved title, no buyer link', async ({ page }) => {
    const state = await setupRoutes(page, { scenario: 'unpublished' });
    await loginAndGo(page);
    await openHub(page, state);
    await expect(page.getByTestId('storefront-setup-card').getByRole('link', { name: 'Continue setup', exact: true }))
        .toHaveAttribute('href', '/manage-shop/storefront', { timeout: 45_000 });
    await expect(page.getByTestId('storefront-setup-card').getByText('Rina Saree Boutique')).toBeVisible();
    await expect(page.getByTestId('storefront-setup-card').getByRole('link', { name: 'View store' })).toHaveCount(0);
    expect(state.manageReads).toBe(1);
    expect(state.unexpected).toEqual([]);
});

test('S08 published: manage + View store only from the safe persisted slug', async ({ page }) => {
    const state = await setupRoutes(page, { scenario: 'published' });
    await loginAndGo(page);
    await openHub(page, state);
    const card = page.getByTestId('storefront-setup-card');
    await expect(card.getByRole('link', { name: 'Manage', exact: true })).toHaveAttribute('href', '/manage-shop/storefront', { timeout: 45_000 });
    const view = card.getByRole('link', { name: 'View store' });
    await expect(view).toHaveAttribute('href', '/store/night-live');
    expect(state.manageReads).toBe(1);
    expect(state.unexpected).toEqual([]);
});

test('S08 bad slug: published record renders repair copy, never a buyer link', async ({ page }) => {
    const state = await setupRoutes(page, { scenario: 'bad-slug' });
    await loginAndGo(page);
    await openHub(page, state);
    const card = page.getByTestId('storefront-setup-card');
    await expect(card.getByRole('link', { name: 'Manage', exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(card.getByRole('link', { name: 'View store' })).toHaveCount(0);
    await expect(card.getByText(/repair/i)).toBeVisible();
    expect(state.unexpected).toEqual([]);
});

test('S08 error: 403 renders unavailable + retry, never the create affordance', async ({ page }) => {
    const state = await setupRoutes(page, { scenario: 'error' });
    await loginAndGo(page);
    await openHub(page, state);
    await expect(page.getByTestId('storefront-setup-card')).toHaveAttribute('data-state', 'error', { timeout: 45_000 });
    await expect(page.getByText('Storefront status unavailable')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Set up storefront' })).toHaveCount(0);
    await expect(page.getByText(/Create/)).toHaveCount(0);
    // Retry re-issues the read (the failed result is not cached as a fact).
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('storefront-setup-card')).toHaveAttribute('data-state', 'error');
    await expect.poll(() => state.manageReads, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    expect(state.manageWrites).toEqual([]);
    expect(state.unexpected).toEqual([]);
});

test('S08 rate-limit (429) lands in the unavailable state, never create', async ({ page }) => {
    const state = await setupRoutes(page, { scenario: 'rate-limit' });
    await loginAndGo(page);
    await openHub(page, state);
    await expect(page.getByTestId('storefront-setup-card')).toHaveAttribute('data-state', 'error', { timeout: 45_000 });
    await expect(page.getByRole('link', { name: 'Set up storefront' })).toHaveCount(0);
    expect(state.manageWrites).toEqual([]);
    expect(state.unexpected).toEqual([]);
});

test('S08 success:true envelope without data is malformed, never "no store"', async ({ page }) => {
    const state = await setupRoutes(page, { scenario: 'malformed' });
    await loginAndGo(page);
    await openHub(page, state);
    await expect(page.getByTestId('storefront-setup-card')).toHaveAttribute('data-state', 'error', { timeout: 45_000 });
    await expect(page.getByRole('link', { name: 'Set up storefront' })).toHaveCount(0);
    expect(state.manageWrites).toEqual([]);
    expect(state.unexpected).toEqual([]);
});

test('S09 return-to-card: publishing in the manager flips the hub card on return', async ({ page }) => {
    const state = await setupRoutes(page, { scenario: 'unpublished' });
    await loginAndGo(page);
    await openHub(page, state);
    await expect(page.getByTestId('storefront-setup-card').getByRole('link', { name: 'Continue setup', exact: true })).toBeVisible({ timeout: 45_000 });

    await page.getByTestId('storefront-setup-card').getByRole('link', { name: 'Continue setup', exact: true }).click();
    await expect(page).toHaveURL(/\/manage-shop\/storefront$/);
    // Explicit publish — a deliberate manager action, never a hub side effect.
    await expect(page.getByRole('button', { name: 'Publish page' })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Publish page' }).click();
    await expect(page.getByText('Shopping page published.')).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(/\/manage-shop$/);
    const returned = page.getByTestId('storefront-setup-card');
    await expect(returned.getByRole('link', { name: 'Manage', exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(returned.getByRole('link', { name: 'View store' })).toHaveAttribute('href', '/store/night-live');
    // Initial read + the invalidation refetch on return.
    expect(state.manageReads).toBeGreaterThanOrEqual(2);
    expect(state.unexpected).toEqual([]);
});

test('S09 both manager entry points mount the same manager', async ({ page }) => {
    const state = await setupRoutes(page, { scenario: 'published' });
    await loginAndGo(page);
    for (const entry of ['/manage-shop/storefront', '/storefront']) {
        await page.goto(entry);
        await expect(page.getByRole('heading', { name: 'Shopping page', exact: true }).first()).toBeVisible({ timeout: 15_000 });
        // The renamed readiness row (no "Link works" probe claim) renders on the
        // published store.
        await expect(page.getByText('Public link available')).toBeVisible({ timeout: 10_000 });
    }
    // Hub-side navigation entry also reaches the manager (asserted in the
    // "none" test); both legacy routes coexist unchanged.
    expect(state.unexpected).toEqual([]);
});
