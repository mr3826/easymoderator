/**
 * Task 8 — S03 (shop switch under slow reads) + S11 stale-tenant negative
 * control, mock-only Playwright. Closes the evidence gap the consolidation
 * left open: no OTHER browser spec switches shop context across the Chat
 * Settings surfaces while a read is still in flight.
 *
 * Proven here (rendered assertions, no source-string greps):
 *  1. Owner shop A's Page list is held mid-flight; the merchant logs out,
 *     signs in as a MEMBER of shop B and re-enters /manage-shop/channels.
 *     The late shop-A response must never paint Alpha's Page (or shop A's
 *     name/controls) into the shop-B session — the logout cache clear is the
 *     mechanism under test (unit pin lives in src/app/lib/auth.logout-cache).
 *  2. The member sees no owner affordances and the app issues ZERO chat
 *     mutations across the whole switch (no cross-shop write is possible
 *     from this flow).
 *  3. S11 stale tenant / foreign id: deep-linking /manage-shop/channels/<id>
 *     with an id owned by the OTHER shop renders the honest not-found
 *     recovery even when a leaky server would still answer the settings
 *     read — the frontend keys trust off the shop-scoped list, never off a
 *     single successful settings response, and never shows success.
 *
 * Server-side HTTP denials for the same cases are proven in the backend
 * isolated lane: channel-settings.tenant-isolation.integration.test.js.
 *
 * Allowlist+abort discipline follows chat-settings-nav.spec.ts /
 * shell-guardrails.spec.ts. Synthetic fixtures only — no real merchant data.
 */
import { test, expect, type Page, type Route } from '@playwright/test';

const mockUser = { id: 'user-1', full_name: 'Test Merchant', email: 'merchant@synth.test' };

const shopA = { id: 'shop-a', unique_code: 'SHOPALPHA', shop_name: 'Alpha Boutique', role: 'owner' };
const shopB = { id: 'shop-b', unique_code: 'SHOPBETA', shop_name: 'Beta Mart', role: 'member' };

const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const json = (data: unknown) => ({ success: true, data });

const channelA = {
    id: 'chan-alpha', shopId: 'shop-a', platform: 'facebook', metaAssetId: '9000001',
    displayName: 'Alpha FB Page', pictureUrl: null, status: 'CONNECTED', isHealthy: true,
    needsReconnect: false, lastError: null, tokenExpiresAt: iso(-120 * 86_400_000),
    tokenLastRefreshedAt: iso(86_400_000), webhookSubscribedFields: ['messages'],
    webhookLastVerifiedAt: iso(86_400_000), connectedAt: iso(-200 * 86_400_000),
    disconnectedAt: null, createdAt: iso(-200 * 86_400_000), updatedAt: iso(3600_000),
    purposeLabel: null, effective_mode: 'DRAFT', mode_source: 'BUSINESS_DEFAULT',
    override_count: 0, emergency_stop: null, billing_ai_active: true,
};
const channelB = { ...channelA, id: 'chan-beta', shopId: 'shop-b', metaAssetId: '9000002', displayName: 'Beta FB Page' };

const KNOWN_PATHS = new Set([
    '/api/csrf', '/api/auth/me', '/api/auth/signin', '/api/auth/logout', '/api/setup/status',
    '/api/addons', '/api/dashboard/metrics', '/api/dashboard/queue', '/api/order', '/api/subscription',
    '/api/notifications/in-app', '/api/notifications/telegram', '/api/shop/business-info',
    '/api/shop/ai-settings', '/api/conversation', '/api/conversation/events', '/api/templates',
    '/api/inbox/actions', '/api/channels/meta', '/api/channels/meta/oauth/capabilities', '/api/audit', '/api/commercial/claims',
    '/api/commercial/billing-standing', '/api/public/commercial-contract',
    '/api/order/counts', '/api/conversation/needs-reply-count',
    '/api/product/stock-exceptions', '/api/shop/delivery/readiness',
]);
const KNOWN_PATTERNS = [
    /^\/api\/conversation\/[\w-]+$/,
    /^\/api\/conversation\/[\w-]+\/messages$/,
    /^\/api\/conversation\/[\w-]+\/read$/,
    /^\/api\/notifications\/in-app\/[\w-]+\/read$/,
    /^\/api\/channels\/meta\/[\w-]+\/settings$/,
];

const zeroNavBadgeSources: Array<[string, unknown]> = [
    ['/api/order/counts', json({ to_confirm: 0, to_pack: 0, booked: 0, in_transit: 0, needs_action: 0, returned: 0, delivered: 0, total: 0 })],
    ['/api/conversation/needs-reply-count', json({ count: 0, scanned: 0, cap: 200, coverageComplete: true, generated_at: iso(0) })],
    ['/api/product/stock-exceptions', json({ outOfStock: 0, lowStock: 0, exceptions: 0, scanned: 0, cap: 1000, coverageComplete: true, generated_at: iso(0) })],
    ['/api/shop/delivery/readiness', json({
        provider: null, ready: false, connected: false, active: false,
        credentials_configured: false, provider_store_id: null, provider_store_count: 0,
        pickup_location_configured: false, pickup_enabled: false, pickup_summary: null,
        provider_pickup_meta: {}, pickup_locations_count: 0,
        missing: ['provider_not_connected'], missing_fields: ['provider_not_connected'],
        status: 'SETUP_INCOMPLETE', providers: [],
    })],
];

interface IsolationState {
    signedIn: boolean;
    session: 'A' | 'B';
    unexpected: string[];
    /** Every chat/tenant-scoped write the app attempted, across the switch. */
    mutations: string[];
    /** While set, EVERY GET /api/channels/meta parks on it (order-independent
     *  slow-read simulation). */
    holdReads: Promise<void> | null;
    channelListReads: number;
    /** How many reads actually parked on the hold. */
    gateConsumed: number;
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => { resolve = res; });
    return { promise, resolve };
}

async function setupRoutes(page: Page): Promise<IsolationState> {
    const state: IsolationState = {
        signedIn: false, session: 'A', unexpected: [], mutations: [], holdReads: null, channelListReads: 0, gateConsumed: 0,
    };

    await page.addInitScript(() => {
        window.localStorage.setItem('easymod_lang', 'en');
        window.localStorage.setItem('easymod:business-setup:default:complete-dismissed', '1');
        window.localStorage.setItem('easymod:business-setup:shop-a:complete-dismissed', '1');
        window.localStorage.setItem('easymod:business-setup:shop-b:complete-dismissed', '1');
    });

    await page.route((url) => url.pathname.startsWith('/api/'), async (route: Route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        const method = request.method();

        const isAuthCall = path === '/api/auth/signin' || path === '/api/auth/logout';
        const isChatMutation = !isAuthCall
            && (method === 'POST' || method === 'PUT' || method === 'PATCH')
            && (path.startsWith('/api/channels/') || path.startsWith('/api/shop/ai') || path.startsWith('/api/storefront'));
        if (isChatMutation) state.mutations.push(`${method} ${path}`);

        const known = KNOWN_PATHS.has(path) || KNOWN_PATTERNS.some((p) => p.test(path));
        if (!known) {
            state.unexpected.push(`${method} ${path}`);
            return route.abort();
        }
        for (const [mockPath, body] of zeroNavBadgeSources) {
            if (path === mockPath) return route.fulfill({ json: body });
        }
        if (path === '/api/csrf') return route.fulfill({ json: json({ csrfToken: 'csrf-test' }) });
        if (path === '/api/channels/meta/oauth/capabilities' && method === 'GET') {
            return route.fulfill({ json: json({ portfolioDiscoveryEnabled: false, portfolioReason: null, historyPreviewEnabled: false }) });
        }
        if (path === '/api/auth/logout' && method === 'POST') {
            state.signedIn = false;
            return route.fulfill({ json: json({ message: 'ok' }) });
        }
        if (path === '/api/auth/me') {
            if (!state.signedIn) return route.fulfill({ status: 401, json: { success: false } });
            const shop = state.session === 'A' ? shopA : shopB;
            return route.fulfill({ json: json({ user: mockUser, currentShop: shop, allShops: [shop] }) });
        }
        if (path === '/api/auth/signin' && method === 'POST') {
            state.signedIn = true;
            const shop = state.session === 'A' ? shopA : shopB;
            return route.fulfill({ json: json({ user: mockUser, currentShop: shop, allShops: [shop] }) });
        }
        if (path === '/api/setup/status') return route.fulfill({ json: json({ complete: true }) });
        if (path === '/api/addons') {
            return route.fulfill({ json: json({ shop_id: state.session === 'A' ? 'shop-a' : 'shop-b', role: state.session === 'A' ? 'owner' : 'member', addons: [] }) });
        }
        if (path === '/api/subscription') return route.fulfill({ json: json({ plan: 'MERCHANT', status: 'active', contract: 'DELIVERED_ORDER' }) });
        if (path === '/api/commercial/claims') return route.fulfill({ json: json({ surface: 'usage-banner', locale: 'en', contractVersion: '1.0.0', registryHash: `sha256:${'a'.repeat(64)}`, decisions: [] }) });
        if (path === '/api/commercial/billing-standing' && method === 'GET') return route.fulfill({ json: json({ overdue: false, contractVersion: '1.0.0', dueDays: 7, payUrl: 'http://localhost:4287/subscription', claimId: 'billing.overdue_policy' }) });
        if (path === '/api/public/commercial-contract') return route.fulfill({ json: json({ contract_version: '1.0.0', contract_hash: `sha256:${'b'.repeat(64)}` }) });
        if (path === '/api/notifications/in-app') return route.fulfill({ json: json([]) });
        if (path === '/api/notifications/telegram') return route.fulfill({ json: json({ connected: false }) });
        if (path === '/api/shop/business-info' && method === 'GET') {
            const shop = state.session === 'A' ? shopA : shopB;
            return route.fulfill({ json: json({ businessInfo: {
                shopName: shop.shop_name, phone: '01700000000', address: 'Dhaka',
                openingHours: '9am-6pm', additionalInfo: '', socialLinks: {},
            }, shop }) });
        }
        if (path === '/api/shop/ai-settings' && method === 'GET') {
            return route.fulfill({ json: json({ automation_mode: 'DRAFT', ai_enabled: true, confidence_threshold: 0.7, auto_reply_enabled: false, response_language: 'both', max_auto_order_value: 5000, ask_email: false, primary_language: 'bn', billing_ai_active: true, billing_ai_state: 'ACTIVE' }) });
        }
        if (path === '/api/channels/meta' && method === 'GET') {
            state.channelListReads += 1;
            if (state.holdReads) { state.gateConsumed += 1; await state.holdReads; }
            const list = state.session === 'A' ? [channelA] : [channelB];
            return route.fulfill({ json: json(list) });
        }
        const settingsMatch = path.match(/^\/api\/channels\/meta\/([\w-]+)\/settings$/);
        if (settingsMatch) {
            // Deliberate leaky-server shape: the settings read ANSWERS 200 even
            // for shop B's view of shop A's id (only the LIST is tenant-scoped,
            // as the real resolver-backed controller guarantees). The frontend
            // must still refuse to render a channel absent from its own list.
            const channelId = settingsMatch[1];
            const displayName = channelId === 'chan-alpha' ? 'Alpha FB Page' : 'Beta FB Page';
            return route.fulfill({ json: json({
                confidenceThresholdSend: 0.8, confidenceThresholdSuggest: 0.5,
                businessHours: null, allowOrderCreation: true, purposeLabel: null,
                overrides: { automation_mode: 'MANUAL' },
                effective: { automation_mode: 'MANUAL', confidence_threshold: 75, greeting: { enabled: true, custom_text: `Hello from ${displayName}` }, business_hours: null, allow_order_creation: true, purpose_label: null },
                mode_source: 'channel_override', warnings: [],
                emergency_stop: { active: false, at: null, by: null, source: null, prior_mode: null },
                billing_ai_active: true, deprecated_fields: [],
                displayName,
            }) });
        }
        if (path === '/api/conversation' && method === 'GET') {
            return route.fulfill({ json: json({ conversations: [], ai_reply_mode: 'MANUAL', pagination: { total: 0, page: 1, pageSize: 50, totalPages: 1 } }) });
        }
        if (path === '/api/conversation/events') {
            return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'retry: 10000\n\n' });
        }
        return route.fulfill({ json: json([]) });
    });
    return state;
}

async function fillSignin(page: Page, email: string) {
    // No page.goto: after logout the SPA is ALREADY on /signin, and a document
    // reload would wipe the react-query cache by itself — the whole point of
    // this test is the JS-lifetime cache, so the switch must stay client-side.
    await page.getByLabel(/email/i).fill(email);
    await page.getByLabel(/password/i).fill('Password123!');
    await page.getByRole('button', { name: /sign in/i }).click();
    await page.waitForURL(/\/(dashboard|inbox)/);
}

async function login(page: Page, email: string) {
    await page.goto('/signin');
    await fillSignin(page, email);
}

async function logoutViaAccountMenu(page: Page) {
    await page.getByRole('button', { name: /Account menu/ }).click();
    await page.getByRole('button', { name: /^Logout$/ }).click();
    await expect(page).toHaveURL(/\/signin/);
}

test('S03: switching shop mid slow-read leaves no stale tenant Page, control or write', async ({ page }) => {
    const state = await setupRoutes(page);

    // OWNER, shop A: Chat Settings loads and renders Alpha's Page (the read
    // completes fast — this populates the shared react-query cache with shop
    // A's payload, the exact residue the switch must not carry over).
    await login(page, 'owner@shop-alpha.test');
    await expect(page.getByRole('button', { name: 'Account menu: Alpha Boutique' })).toBeVisible();
    await page.getByRole('link', { name: 'Chat Settings' }).first().click();
    await expect(page.getByRole('heading', { name: 'Alpha FB Page' })).toBeVisible();

    // Now EVERY further channels read is held (the slow-network simulation).
    const hold = deferred();
    state.holdReads = hold.promise;

    // Owner logs out and signs back in as a MEMBER of shop B — client-side,
    // in the SAME document: a page reload would wipe the cache for free and
    // the test would prove nothing. The dashboard's own channels read now
    // parks on the hold.
    await logoutViaAccountMenu(page);
    state.session = 'B';
    await fillSignin(page, 'member@shop-beta.test');
    await expect(page.getByRole('button', { name: 'Account menu: Beta Mart' })).toBeVisible();

    // Enter Chat Settings while shop B's read is STILL in flight. With the
    // logout contract honoured (queryClient.clear()), the query is empty →
    // the honest loading state renders and NOTHING from shop A can appear.
    // (Mutation kill: without clear(), the cached Alpha payload is fresh
    // within staleTime and renders here — both assertions below trip.)
    await page.getByRole('link', { name: 'Chat Settings' }).first().click();
    await expect(page.getByRole('status').filter({ hasText: 'Loading Pages...' })).toBeVisible();
    await expect(page.getByText('Alpha FB Page')).toHaveCount(0);
    await expect(page.getByText('Alpha Boutique')).toHaveCount(0);

    // Release the slow reads: the member sees ONLY shop B's truth, with
    // member-appropriate affordances (no owner controls).
    hold.resolve();
    state.holdReads = null;
    await expect(page.getByRole('heading', { name: 'Beta FB Page' })).toBeVisible();
    await expect(page.getByText('Only the shop owner can change a Page’s automation. You can review the current settings here.')).toBeVisible();
    await expect(page.getByText('Only the shop owner can change the emergency stop.')).toBeVisible();
    await expect(page.getByTestId('emergency-stop-button')).toHaveCount(0);
    await expect(page.getByText('Alpha FB Page')).toHaveCount(0);

    // The switch forced FRESH reads after the hold was set (dashboard + the
    // overview query both parked) — nothing was served from the previous
    // tenant's cache — and no chat write of any kind was attempted.
    expect(state.gateConsumed).toBeGreaterThanOrEqual(2);
    expect(state.mutations).toEqual([]);
    expect(state.unexpected).toEqual([]);
});

// Final review (triage-#1 pin): plain history traversal across the Chat
// Settings surfaces must be pure reads. The overview mounts the connector-
// aware manager, the detail mounts the editor + SSE hook; none of these mount
// paths may fire a write. The recorder is the same one S03/S11 use — every
// POST/PUT/PATCH on /api/channels/, /api/shop/ai or /api/storefront outside
// auth is captured, so this assertion fails the moment a mount hook mutates.
// Proven non-vacuous by mutation-kill (temporary ChannelDetail mount PATCH →
// RED; see task-8-report "Final-review fix wave").
test('T1 zero-write traversal: overview→detail→back→forward attempts no chat mutation', async ({ page }) => {
    const state = await setupRoutes(page);

    // OWNER session — the only role that COULD write from these screens, so a
    // zero-write result is a real behavioral pin, not a permissions artifact.
    await login(page, 'owner@shop-alpha.test');
    await page.getByRole('link', { name: 'Chat Settings' }).first().click();
    await expect(page.getByRole('heading', { name: 'Alpha FB Page' })).toBeVisible();
    expect(state.mutations).toEqual([]);

    // overview → detail
    await page.getByRole('link', { name: 'Manage' }).click();
    await expect(page).toHaveURL(/\/manage-shop\/channels\/chan-alpha$/);
    await expect(page.getByTestId('channel-effective-mode')).toBeVisible();

    // …back to the overview…
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Alpha FB Page' })).toBeVisible();

    // …and forward onto the detail again — a HISTORY remount, not a click.
    await page.goForward();
    await expect(page).toHaveURL(/\/manage-shop\/channels\/chan-alpha$/);
    await expect(page.getByTestId('channel-effective-mode')).toBeVisible();

    // No navigation step — including the double detail mount — attempted a
    // single chat/tenant-scoped write, and no unknown API call escaped.
    expect(state.mutations).toEqual([]);
    expect(state.unexpected).toEqual([]);
});

test('S11 stale-tenant control: a foreign Page id never renders an editor, even on a leaky settings read', async ({ page }) => {
    const state = await setupRoutes(page);
    state.session = 'B';
    await login(page, 'member@shop-beta.test');

    // Deep-link shop A's channel id while the session is shop B. The fixture
    // KNOWS the shape of that id's settings (leaky server simulation) — the
    // frontend must key trust off the shop-scoped list and fail closed.
    await page.goto('/manage-shop/channels/chan-alpha');

    await expect(page.getByText('Your Pages could not load. Try again.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.getByText('Back to Pages')).toBeVisible();
    // No editor, no success-flavoured status for the foreign channel:
    await expect(page.getByTestId('channel-effective-mode')).toHaveCount(0);
    await expect(page.getByTestId('channel-mode-override')).toHaveCount(0);
    await expect(page.getByRole('radiogroup')).toHaveCount(0);
    // The leaked display name is never echoed as if it were managed here.
    await expect(page.getByText('Alpha FB Page')).toHaveCount(0);

    // Retry re-reads honestly; nothing is written and no success appears.
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByText('Your Pages could not load. Try again.')).toBeVisible();
    expect(state.mutations).toEqual([]);
    expect(state.unexpected).toEqual([]);
});
