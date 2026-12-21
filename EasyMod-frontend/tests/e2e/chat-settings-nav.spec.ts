/**
 * Chat Settings standalone nav destination (consolidation A1 — S01/S02),
 * mock-only. Proves the rail renders a FOURTH labelled group "Chat Settings"
 * between Workspace and Business settings whose single item lights for
 * /manage-shop/channels and /manage-shop/automation, that the Business settings
 * group no longer contains it, that the account menu offers it beside Shop
 * settings, and that legacy URLs (/channels, /manage-shop/chat-settings) still
 * redirect with the new destination active. Mobile bottom bar composition is
 * unchanged (never 7). EN + BN. Allowlist+abort discipline is the same as
 * shell-guardrails.spec.ts — a chrome change that invents backend calls fails
 * here. Task 3 (A5) pins now carried here as well: the Settings hub and the
 * Profile tab have ZERO chat setup actions, and the onboarding note directs
 * owners to Chat Settings (not Business Settings) for Draft/Auto.
 */
import { test, expect, type Page, type Route } from '@playwright/test';

const mockUser = { id: 'user-1', full_name: 'Test Owner', email: 'owner@shop.bd' };
const mockShop = { id: 'shop-1', unique_code: 'SHOP1', shop_name: 'My BD Shop', role: 'owner' };
const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const json = (data: unknown) => ({ success: true, data });

const KNOWN_PATHS = new Set([
    '/api/csrf', '/api/auth/me', '/api/auth/signin', '/api/setup/status',
    '/api/dashboard/metrics', '/api/dashboard/queue', '/api/order', '/api/subscription',
    '/api/notifications/in-app', '/api/notifications/telegram', '/api/shop/business-info',
    '/api/shop/ai-settings', '/api/conversation', '/api/conversation/events', '/api/templates',
    '/api/inbox/actions', '/api/channels/meta', '/api/audit', '/api/commercial/claims',
    '/api/commercial/billing-standing',
    '/api/public/commercial-contract',
    '/api/order/counts', '/api/conversation/needs-reply-count',
    '/api/product/stock-exceptions', '/api/shop/delivery/readiness',
    // M12 D8 entitlement read: default fixture keeps STOREFRONT eligible:false,
    // so the workspace rail never grows a sixth destination here.
    '/api/addons',
    // CI-17 dashboard gate read (useDashboardData fires getPilotStatus() after
    // the pulse resolves; S02's dashboard waits give it room on CI). The mock
    // below answers customer_intelligence:false, so the flag-off contract also
    // proves NO /overview follow-up — a read, never a write.
    '/api/customer-intelligence/status',
]);
const KNOWN_PATTERNS = [
    /^\/api\/conversation\/[\w-]+$/,
    /^\/api\/conversation\/[\w-]+\/messages$/,
    /^\/api\/conversation\/[\w-]+\/read$/,
    /^\/api\/notifications\/in-app\/[\w-]+\/read$/,
    /^\/api\/channels\/meta\/[\w-]+\/settings$/,
];

const zeroNavBadgeSources: Array<[string, unknown]> = [
    [
        '/api/order/counts',
        json({ to_confirm: 0, to_pack: 0, booked: 0, in_transit: 0, needs_action: 0, returned: 0, delivered: 0, total: 0 }),
    ],
    [
        '/api/conversation/needs-reply-count',
        json({ count: 0, scanned: 0, cap: 200, coverageComplete: true, generated_at: iso(0) }),
    ],
    [
        '/api/product/stock-exceptions',
        json({ outOfStock: 0, lowStock: 0, exceptions: 0, scanned: 0, cap: 1000, coverageComplete: true, generated_at: iso(0) }),
    ],
    [
        '/api/shop/delivery/readiness',
        json({
            provider: null, ready: false, connected: false, active: false,
            credentials_configured: false, provider_store_id: null, provider_store_count: 0,
            pickup_location_configured: false, pickup_enabled: false, pickup_summary: null,
            provider_pickup_meta: {}, pickup_locations_count: 0,
            missing: ['provider_not_connected'], missing_fields: ['provider_not_connected'],
            status: 'SETUP_INCOMPLETE', providers: [],
        }),
    ],
];

/** Completed setup = the normal workspace dashboard (welcome card dismissed
 *  via the house localStorage flags). */
const completeSetupStatus = {
    isComplete: true, completedCount: 4, totalCount: 4, progressPercent: 100,
    tasks: [],
    counts: { connectedFacebookPages: 0, webhookVerifiedFacebookPages: 0, activeProducts: 1, activeFaqs: 0 },
    generatedAt: iso(0),
};

/** First-time setup payload: nothing started → the welcome/onboarding screen
 *  renders; connect_channel still carries the legacy href (redirect-safe). */
const incompleteSetupStatus = {
    isComplete: false, completedCount: 0, totalCount: 4, progressPercent: 0,
    tasks: [
        {
            key: 'connect_channel', title: 'Connect Facebook Page',
            description: 'Connect your first Facebook Page.', status: 'incomplete',
            required: true, ctaLabel: 'Manage channel', href: '/manage-shop/chat-settings',
            missing: ['no_connected_page'], warnings: [], meta: {},
        },
    ],
    counts: { connectedFacebookPages: 0, webhookVerifiedFacebookPages: 0, activeProducts: 0 },
    generatedAt: iso(0),
};

async function setupRoutes(page: Page, setupStatus: unknown = completeSetupStatus) {
    const state = { signedIn: false, unexpected: [] as string[] };
    await page.route((url) => url.pathname.startsWith('/api/'), async (route: Route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        const method = request.method();
        const known = KNOWN_PATHS.has(path) || KNOWN_PATTERNS.some((p) => p.test(path));
        if (!known) {
            state.unexpected.push(`${method} ${path}`);
            return route.abort();
        }
        for (const [mockPath, body] of zeroNavBadgeSources) {
            if (path === mockPath) return route.fulfill({ json: body });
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
        if (path === '/api/setup/status') return route.fulfill({ json: json(setupStatus) });
        if (path === '/api/addons') {
            // Storefront entitlement OFF → rail keeps five workspace destinations.
            return route.fulfill({ json: json({ shop_id: 'shop-1', role: 'owner', addons: [
                { code: 'STOREFRONT', name: 'Storefront', category: 'commerce', availability: 'pilot_approval_required', billing_terms: 'not_activated', price_bdt_monthly: null, summary: '', limits: [], eligible: false, enabled: false, enabled_at: null },
            ] }) });
        }
        if (path === '/api/subscription') return route.fulfill({ json: json({ plan: 'MERCHANT', status: 'active', contract: 'DELIVERED_ORDER' }) });
        if (path === '/api/customer-intelligence/status') {
            // Pilot OFF: the dashboard's CI-17 gate read must stop here — no
            // /overview follow-up, no leads tile (J9 contract, mirrors
            // dashboard-commerce-signals.spec.ts).
            return route.fulfill({ json: json({ customer_intelligence: false, order_confidence_mode: 'off' }) });
        }
        if (path === '/api/commercial/claims') return route.fulfill({ json: json({ surface: 'usage-banner', locale: 'en', contractVersion: '1.0.0', registryHash: `sha256:${'a'.repeat(64)}`, decisions: [] }) });
        if (path === '/api/commercial/billing-standing' && method === 'GET') return route.fulfill({ json: json({ overdue: false, contractVersion: '1.0.0', dueDays: 7, payUrl: 'http://localhost:4273/subscription', claimId: 'billing.overdue_policy' }) });
        if (path === '/api/public/commercial-contract') return route.fulfill({ json: json({ contract_version: '1.0.0', contract_hash: `sha256:${'b'.repeat(64)}` }) });
        if (path === '/api/notifications/in-app') return route.fulfill({ json: json([]) });
        if (path === '/api/notifications/telegram') return route.fulfill({ json: json({ connected: false }) });
        if (path === '/api/shop/ai-settings' && method === 'GET') return route.fulfill({ json: json({ aiReplyMode: 'MANUAL' }) });
        if (path === '/api/shop/business-info' && method === 'GET') {
            // Task 3 pins mount the Business workspace Profile tab: an honest
            // minimal profile payload so the tab renders (not the empty-array
            // fallthrough below, which would starve it).
            return route.fulfill({ json: json({ businessInfo: {
                shopName: 'My BD Shop', phone: '01700000000', address: 'Dhaka',
                openingHours: '9am-6pm', additionalInfo: '', socialLinks: {},
            }, shop: mockShop }) });
        }
        if (path === '/api/conversation' && method === 'GET') {
            return route.fulfill({ json: json({ conversations: [], ai_reply_mode: 'MANUAL', pagination: { total: 0, page: 1, pageSize: 50, totalPages: 1 } }) });
        }
        if (path === '/api/conversation/events') {
            return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'retry: 10000\n\n' });
        }
        // Zero connected Pages (the honest empty Channels list) and every other
        // allowlisted read lands on an empty array.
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

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        window.localStorage.setItem('easymod_lang', 'en');
        window.localStorage.setItem('easymod:business-setup:default:complete-dismissed', '1');
        window.localStorage.setItem('easymod:business-setup:shop-1:complete-dismissed', '1');
    });
});

/** Rail group headers are leaf divs; the item label is a span, so this reads
 *  the four headers in DOM order. */
async function railHeaderOrder(nav: import('@playwright/test').Locator) {
    return nav.evaluate((el) => {
        const wanted = ['Workspace', 'Chat Settings', 'Business settings', 'Account & ops'];
        return Array.from(el.querySelectorAll('div'))
            .filter((d) => d.childElementCount === 0 && wanted.includes(d.textContent?.trim() ?? ''))
            .map((d) => d.textContent!.trim());
    });
}

test('S01 desktop EN: Chat Settings is its own group between Workspace and Business settings', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    await page.goto('/manage-shop/channels');
    const rail = page.locator('aside nav[aria-label="Workspace navigation"]');
    await expect(rail.getByRole('link', { name: 'Chat Settings' })).toHaveCount(1);
    // Four labelled groups, Chat Settings strictly between Workspace and Business.
    expect(await railHeaderOrder(rail)).toEqual(['Workspace', 'Chat Settings', 'Business settings', 'Account & ops']);
    // The item lights the canonical path with the honest active state + href.
    const chat = rail.getByRole('link', { name: 'Chat Settings' });
    await expect(chat).toHaveAttribute('href', '/manage-shop/channels');
    await expect(chat).toHaveAttribute('aria-current', 'page');
    // Structural exclusion: NOT inside the Business settings container, but
    // inside its own Chat Settings group container.
    const businessGroup = rail.getByText('Business settings', { exact: true }).locator('xpath=..');
    await expect(businessGroup.getByRole('link', { name: 'Chat Settings' })).toHaveCount(0);
    const contained = await rail.evaluate((nav) => {
        const header = Array.from(nav.querySelectorAll('div')).find(
            (d) => d.childElementCount === 0 && d.textContent?.trim() === 'Chat Settings');
        const link = nav.querySelector('a[href="/manage-shop/channels"]');
        return Boolean(header && header.parentElement?.contains(link));
    });
    expect(contained).toBe(true);
    // AppBar title names the destination (matcher + title machinery inherited).
    await expect(page.locator('header p').first()).toHaveText('Chat Settings');
    // Automation keeps lighting it through groupPaths.
    await page.goto('/manage-shop/automation');
    await expect(rail.getByRole('link', { name: 'Chat Settings' })).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('header p').first()).toHaveText('Chat Settings');
    // A sibling Business destination does NOT light it.
    await page.goto('/manage-shop/business-info');
    await expect(rail.getByRole('link', { name: 'Chat Settings' })).not.toHaveAttribute('aria-current');
    // Mobile bottom bar untouched: five workspace destinations, no Chat entry.
    // At desktop width the bar is display:none, so roles are not exposed —
    // count anchors in the DOM instead.
    const mobile = page.locator('nav[aria-label="Workspace navigation"]').nth(1);
    const mobileAnchors = await mobile.evaluate((el) => Array.from(el.querySelectorAll('a')).map((a) => a.getAttribute('href')));
    expect(mobileAnchors).toEqual(['/dashboard', '/inbox', '/orders', '/customers', '/products']);
    expect(state.unexpected).toEqual([]);
});

test('S01 collapsed desktop: headers hidden, Chat Settings icon link stays active with tooltip', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    await page.goto('/manage-shop/channels');
    const rail = page.locator('aside nav[aria-label="Workspace navigation"]');
    await page.getByRole('button', { name: 'Collapse', exact: true }).click();
    await expect(page.locator('aside')).toHaveCSS('width', '64px');
    // Group header + item label text are gone while collapsed (unchanged behavior).
    await expect(rail.getByText('Chat Settings', { exact: true })).toHaveCount(0);
    await expect(rail.getByText('Business settings', { exact: true })).toHaveCount(0);
    // The destination itself stays reachable, named and active.
    const chat = rail.getByRole('link', { name: 'Chat Settings' });
    await expect(chat).toBeVisible();
    await expect(chat).toHaveAttribute('aria-current', 'page');
    await expect(chat).toHaveAttribute('title', 'Chat Settings');
    expect(state.unexpected).toEqual([]);
});

test('S01 keyboard: Tab reaches Chat Settings in the rail with a visible focus ring', async ({ page }) => {
    await setupRoutes(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginAndGo(page);
    await page.goto('/manage-shop/channels');
    // Anchor on the non-focusable logo so sequential focus starts at the top
    // of the rail (same trick as shell-guardrails).
    await page.locator('aside img').first().click();
    let reached = false;
    for (let i = 0; i < 25; i += 1) {
        await page.keyboard.press('Tab');
        reached = await page.evaluate(() => {
            const el = document.activeElement as HTMLAnchorElement | null;
            return el?.tagName === 'A' && el.getAttribute('href') === '/manage-shop/channels'
                && el.closest('aside') !== null;
        });
        if (reached) break;
    }
    expect(reached).toBe(true);
    const ring = await page.evaluate(() => {
        const style = getComputedStyle(document.activeElement as Element);
        return { width: style.outlineWidth, style: style.outlineStyle };
    });
    expect(ring.style).not.toBe('none');
    expect(parseFloat(ring.width)).toBeGreaterThan(0);
    await expect(page.locator('aside nav a[href="/manage-shop/channels"]').first())
        .toHaveAttribute('aria-current', 'page');
});

test('S01 BN: rail group and destination read চ্যাট সেটিংস with no clipping or horizontal scroll', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    await page.goto('/manage-shop/channels');
    // Switch to Bengali through the app's own workspace toggle (the sign-in
    // lane stays EN; react-i18next re-renders the shell in place). The rail's
    // aria-label translates too, so the rail locator is language-agnostic.
    await page.getByRole('button', { name: 'Switch to Bengali' }).click();
    const rail = page.locator('aside nav');
    const chat = rail.getByRole('link', { name: 'চ্যাট সেটিংস' });
    await expect(chat).toHaveCount(1);
    await expect(chat).toHaveAttribute('aria-current', 'page');
    // Header text present as its own leaf label (house style: header + item = 2).
    await expect(rail.getByText('চ্যাট সেটিংস', { exact: true })).toHaveCount(2);
    // No clipping of the rail item or header at desktop width.
    const clipped = await chat.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(clipped).toBeLessThanOrEqual(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    // 390px BN: rail hidden, page never scrolls sideways.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('aside')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    expect(state.unexpected).toEqual([]);
});

test('S02 legacy redirects, browser back and hard refresh keep the destination active', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    await page.goto('/inbox');
    // Legacy aliases redirect into the canonical destination (unchanged routes).
    await page.goto('/channels');
    await expect(page).toHaveURL(/\/manage-shop\/channels$/);
    await expect(page.locator('aside nav a[href="/manage-shop/channels"]').first()).toHaveAttribute('aria-current', 'page');
    await page.goto('/manage-shop/chat-settings');
    await expect(page).toHaveURL(/\/manage-shop\/channels$/);
    // Browser back returns to the prior destination and the matcher re-lights.
    await page.goto('/manage-shop/automation');
    await page.goto('/manage-shop/channels');
    await page.goBack();
    await expect(page).toHaveURL(/\/manage-shop\/automation$/);
    await expect(page.locator('aside nav a[href="/manage-shop/channels"]').first()).toHaveAttribute('aria-current', 'page');
    // Hard refresh keeps URL + active state.
    await page.goBack();
    await page.reload();
    await expect(page).toHaveURL(/\/manage-shop\/channels$/);
    await expect(page.locator('aside nav a[href="/manage-shop/channels"]').first()).toHaveAttribute('aria-current', 'page');
    expect(state.unexpected).toEqual([]);
});

test('S02 390px: bottom bar never 7; account menu offers Chat Settings beside Shop settings', async ({ page }) => {
    const state = await setupRoutes(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await loginAndGo(page);
    await expect(page.locator('aside')).toBeHidden();
    const mobile = page.locator('nav[aria-label="Workspace navigation"]').nth(1);
    await expect(mobile.getByRole('link')).toHaveCount(5);
    await page.goto('/manage-shop/channels');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    // Account menu row, immediately after Shop settings (same row style).
    await page.getByRole('button', { name: /Account menu/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Account menu' });
    await expect(dialog).toBeVisible();
    const rows = await dialog.evaluate((el) => Array.from(el.querySelectorAll('button')).map((b) => b.textContent?.trim() ?? ''));
    const shopIdx = rows.findIndex((r) => /Shop Settings/i.test(r));
    const chatIdx = rows.findIndex((r) => /Chat Settings/i.test(r));
    expect(shopIdx).toBeGreaterThanOrEqual(0);
    expect(chatIdx).toBe(shopIdx + 1);
    await dialog.getByRole('button', { name: 'Chat Settings' }).click();
    await expect(page).toHaveURL(/\/manage-shop\/channels$/);
    expect(state.unexpected).toEqual([]);
});

test('S02 first-time setup + zero Pages + Storefront off: Chat Settings still discoverable', async ({ page }) => {
    const state = await setupRoutes(page, incompleteSetupStatus);
    await loginAndGo(page);
    // Onboarding screen renders (welcome view of the setup dashboard).
    await expect(page.getByText('Welcome to EasyModerator!')).toBeVisible();
    await expect(page.getByTestId('dashboard-primary-action')).toBeVisible();
    const rail = page.locator('aside nav[aria-label="Workspace navigation"]');
    await expect(rail.getByRole('link', { name: 'Chat Settings' })).toBeVisible();
    await expect(rail.getByRole('link', { name: 'Chat Settings' })).toHaveAttribute('href', '/manage-shop/channels');
    // Storefront entitlement OFF → no Storefront rail entry.
    await expect(rail.getByRole('link', { name: 'Storefront' })).toHaveCount(0);
    // Zero connected Pages → honest notConnected chip, still pointing at Channels.
    const chip = page.getByTestId('ai-status-chip');
    await expect(chip).toHaveAttribute('data-state', 'notConnected');
    await expect(chip).toHaveAttribute('href', '/manage-shop/channels');
    expect(state.unexpected).toEqual([]);
});

// ── Task 3 (A5) deferred pins: chat affordances are GONE from hub + Profile ──

test('A5 hub: Settings hub carries no chat setup actions (seven tiles, neither chat href)', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    await page.goto('/manage-shop');
    // The rail keeps the Chat Settings destination; the hub CONTENT must not.
    // Scoping to main() is the point — an unscoped href query would hit the
    // rail link and pass for the wrong reason.
    const main = page.locator('main');
    await expect(main.getByRole('link', { name: /Business Info/ })).toBeVisible();
    await expect(main.getByRole('link')).toHaveCount(7);
    await expect(main.locator('a[href="/manage-shop/channels"]')).toHaveCount(0);
    await expect(main.locator('a[href="/manage-shop/automation"]')).toHaveCount(0);
    // Task 7: the storefront tile is the stateful card; with entitlement OFF
    // (this fixture) it degrades to the passive tile — still one link.
    await expect(main.getByRole('link', { name: /Storefront setup/ })).toHaveCount(1);
    await expect(main.getByTestId('storefront-setup-card')).toHaveAttribute('data-state', 'passive');
    expect(state.unexpected).toEqual([]);
});

test('A5 profile: Business workspace Profile tab shows no bot deep-link', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    await page.goto('/manage-shop/business-info');
    await expect(page.getByTestId('profile-save')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('business-info-automation-link')).toHaveCount(0);
    await expect(page.locator('main a[href="/manage-shop/automation"]')).toHaveCount(0);
    expect(state.unexpected).toEqual([]);
});

test('A5 onboarding: the Draft/Auto note points at Chat Settings, not Business Settings', async ({ page }) => {
    // Started flag → the in-progress setup list renders the note section.
    await page.addInitScript(() => {
        window.localStorage.setItem('easymod:business-setup:shop-1:started', '1');
        window.localStorage.setItem('easymod:business-setup:default:started', '1');
    });
    const state = await setupRoutes(page, incompleteSetupStatus);
    await loginAndGo(page);
    await expect(page.getByText('Manual mode is recommended')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/choose Draft or Auto from Chat Settings/)).toBeVisible();
    // Case-sensitive: the rail's "Business settings" group must not be confused
    // with the retired onboarding copy.
    await expect(page.getByText(/from Business Settings/)).toHaveCount(0);
    expect(state.unexpected).toEqual([]);
});

