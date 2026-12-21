/**
 * AFTER capture (Task 8) — same surfaces, same discipline, same viewport truth
 * as the Task 1 baseline recipe it was copied from (docs/.../artifacts/
 * baseline-capture.spec.ts). Changes vs baseline:
 *  - OUT → docs/.../artifacts/after (EN/BN × desktop/mobile labels identical).
 *  - business-info wait: the bot-link card is GONE (Task 3). The tall frame now
 *    proves the ABSENCE in one image; the wait anchors on the Profile tab panel.
 *  - hub wait: same /manage-shop/storefront href, but after Task 7 the tile IS
 *    the stateful Storefront setup card (published record → "Manage").
 *  - two extra hub states drivable by mock: eligible-owner-with-no-store
 *    ("Set up storefront", EN) and the baseline published state (both locales).
 *
 * Local run: PLAYWRIGHT_PORT=4287 npx playwright test _after-capture --workers=1
 * (the config's webServer env block handles VITE_* on this host — no inline env,
 * no MSYS_NO_PATHCONV needed since nothing is passed inline this time).
 *
 * ---- original baseline header (kept for provenance) ----
 * BASELINE capture recipe (Task 1, chat-storefront consolidation 2026-12-21) —
 * RETAINED here as the exact reproduction for Tasks 2-7 after-captures (copy back
 * to EasyMod-frontend/tests/e2e/ to run; OUT writes into docs/.../artifacts/baseline/,
 * change the dir name for after-shots). Result of this run: 16 passed, 1.2m,
 * every shot "unexpected: []" (see baseline-capture-run.log).
 *
 * Local run (Windows/Git Bash — MSYS_NO_PATHCONV=1 is REQUIRED, else the inline
 * /api env is mangled to a Windows path and every axios call fails with
 * "Could not reach the service"):
 *   cd EasyMod-frontend
 *   MSYS_NO_PATHCONV=1 VITE_API_BASE_URL=/api VITE_APP_URL=http://localhost:4273 \
 *     VITE_MARKETING_URL=http://localhost:4273 VITE_BKASH_ENABLED=false \
 *     VITE_BKASH_SANDBOX=false VITE_ENV=development \
 *     VITE_VAPID_PUBLIC_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA \
 *     npx vite --host localhost --port 4273   # keep running
 *   npx playwright test _baseline-capture --workers=1
 *
 * Mock-only, synthetic fixtures, no real backend/Meta. Fixtures + allowlist+abort
 * discipline adapted from tests/e2e/shell-guardrails.spec.ts; the Storefront addon
 * is ENABLED here so the promoted /storefront rail is in frame.
 * Locale traps: login labels/button and the account-menu trigger are Bengali at
 * easymod_lang=bn — dual-regex locators throughout.
 *
 * VIEWPORT truth (post-review): the app shell scrolls inside a `main` container, so
 * Playwright fullPage:true degenerates to a plain viewport capture (all desktop PNGs
 * came out exactly 1440x900). For manage-shop-business-info we therefore RAISE the
 * viewport to 1440x1700 (tall:true below) so the bot-link card
 * (business-info-automation-link) is provably in one frame; every other desktop
 * shot stays an honest 1440x900 first viewport. Verify by IHDR: business-info PNGs
 * are 1700 tall, the rest 900.
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(
    HERE,
    '../../../docs/chat-storefront-consolidation-20261221/artifacts/after',
);
fs.mkdirSync(OUT, { recursive: true });

const mockUser = { id: 'user-1', full_name: 'Test Owner', email: 'owner@shop.bd' };
const mockShop = { id: 'shop-1', unique_code: 'SHOP1', shop_name: 'My BD Shop', role: 'owner' };
const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const json = (data: unknown) => ({ success: true, data });

const channel = {
    id: 'chan-1', shopId: 'shop-1', platform: 'facebook', metaAssetId: '1000001',
    displayName: 'My FB Page', pictureUrl: null, status: 'CONNECTED', isHealthy: true,
    needsReconnect: false, lastError: null, tokenExpiresAt: iso(-60 * 86400_000),
    tokenLastRefreshedAt: iso(3600_000), webhookSubscribedFields: ['messages'],
    webhookLastVerifiedAt: iso(7200_000), connectedAt: iso(30 * 86400_000),
    disconnectedAt: null, createdAt: iso(30 * 86400_000), updatedAt: iso(3600_000),
    purposeLabel: 'Sales', effective_mode: 'DRAFT', mode_source: 'BUSINESS_DEFAULT',
    override_count: 0, emergency_stop: null,
};

const businessInfo = {
    businessInfo: {
        shopName: 'My BD Shop', nameEn: 'My BD Shop', tagline: 'Style for everyone',
        phone: '01700000000', email: 'owner@shop.bd', city: 'Dhaka',
        address: 'House 12, Road 5, Dhanmondi', openingHours: '10:00 - 20:00',
        additionalInfo: '', socialLinks: { facebook: 'mybdshop', website: '', instagram: '', whatsapp: '', tiktok: '', youtube: '' },
    },
    shop: mockShop,
};

const aiSettings = {
    automation_mode: 'DRAFT', ai_enabled: true, confidence_threshold: 0.7,
    auto_reply_enabled: true, response_language: 'both', max_auto_order_value: 5000,
    ask_email: false, primary_language: 'bn',
    required_fields: {
        customer_name: true, mobile_number: true, delivery_address: true,
        payment_method: false, email_address: false, special_instructions: false,
    },
    handoff_settings: { trigger_keywords: ['order cancel', 'refund'], manual_handoff: true },
    billing_ai_active: true, billing_ai_state: 'ACTIVE',
};

const storefrontRecord = {
    id: 'sf-1', slug: 'my-bd-shop', title: 'My BD Shop',
    description: 'Handpicked fashion, delivered across Bangladesh.',
    logo_url: null, is_published: true, published: true, published_at: iso(5 * 86400_000),
    status: 'published',
    settings: { delivery_fee: 60, delivery_fee_mode: 'flat', delivery_note: 'Inside Dhaka 24-48h' },
    selected_products: [{ product_id: 'prod-1', variant_ids: ['v-1'] }, { product_id: 'prod-2', variant_ids: ['v-2'] }],
};

const products = [
    { id: 'prod-1', name: 'Cotton Panjabi', name_bn: 'কটন পাঞ্জাবি', sku: 'PNJ-01', price: 1250, status: 'active', stock: true, images: [], variants: [], product_variants: [{ id: 'v-1', quantity: 12, is_active: true }] },
    { id: 'prod-2', name: 'Silk Saree', name_bn: 'সিল্ক শাড়ি', sku: 'SAR-02', price: 3200, status: 'active', stock: true, images: [], variants: [], product_variants: [{ id: 'v-2', quantity: 4, is_active: true }] },
    { id: 'prod-3', name: 'Leather Sandal', name_bn: 'লেদার স্যান্ডেল', sku: 'SND-03', price: 850, status: 'inactive', stock: false, images: [], variants: [], product_variants: [{ id: 'v-3', quantity: 0, is_active: true }] },
];

const KNOWN_PATHS = new Set([
    '/api/csrf', '/api/auth/me', '/api/auth/signin', '/api/setup/status', '/api/addons',
    '/api/dashboard/metrics', '/api/dashboard/queue', '/api/order', '/api/subscription',
    '/api/notifications/in-app', '/api/notifications/telegram', '/api/shop/business-info',
    '/api/shop/ai-settings', '/api/shop/me', '/api/conversation', '/api/conversation/events',
    '/api/templates', '/api/inbox/actions', '/api/channels/meta', '/api/audit',
    '/api/commercial/claims', '/api/commercial/billing-standing', '/api/public/commercial-contract',
    '/api/order/counts', '/api/conversation/needs-reply-count',
    '/api/product/stock-exceptions', '/api/shop/delivery/readiness', '/api/product',
    '/api/storefront/manage', '/api/storefront/manage/stats',
]);
const KNOWN_PATTERNS = [
    /^\/api\/conversation\/[\w-]+$/,
    /^\/api\/conversation\/[\w-]+\/messages$/,
    /^\/api\/conversation\/[\w-]+\/read$/,
    /^\/api\/notifications\/in-app\/[\w-]+\/read$/,
    /^\/api\/channels\/meta\/[\w-]+\/settings$/,
    /^\/api\/storefront\/public\/[\w-]+\/handoff$/,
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

async function setupRoutes(page: Page) {
    const state = { signedIn: false, unexpected: [] as string[] };
    await page.route((url) => url.pathname.startsWith('/api/'), async (route: Route) => {
        const request = route.request();
        const url = new URL(request.url());
        const pathName = url.pathname;
        const method = request.method();
        if (!(KNOWN_PATHS.has(pathName) || KNOWN_PATTERNS.some((p) => p.test(pathName)))) {
            state.unexpected.push(`${method} ${pathName}`);
            return route.abort();
        }
        for (const [mockPath, body] of zeroNavBadgeSources) {
            if (pathName === mockPath) return route.fulfill({ json: body });
        }
        if (pathName === '/api/csrf') return route.fulfill({ json: json({ csrfToken: 'csrf-test' }) });
        if (pathName === '/api/auth/me') {
            if (!state.signedIn) return route.fulfill({ status: 401, json: { success: false } });
            return route.fulfill({ json: json({ user: mockUser, currentShop: mockShop, allShops: [mockShop] }) });
        }
        if (pathName === '/api/auth/signin' && method === 'POST') {
            state.signedIn = true;
            return route.fulfill({ json: json({ user: mockUser, currentShop: mockShop, allShops: [mockShop] }) });
        }
        if (pathName === '/api/setup/status') return route.fulfill({ json: json({ complete: true }) });
        if (pathName === '/api/addons') {
            // Baseline for the consolidation mission: storefront ENABLED so the
            // promoted rail entry and hub tile both describe the same shop state.
            return route.fulfill({ json: json({ shop_id: 'shop-1', role: 'owner', addons: [
                { code: 'STOREFRONT', name: 'Storefront', category: 'commerce', availability: 'enabled', billing_terms: 'pilot', price_bdt_monthly: 0, summary: '', limits: [], eligible: true, enabled: true, enabled_at: iso(30 * 86400_000) },
            ] }) });
        }
        if (pathName === '/api/subscription') return route.fulfill({ json: json({ plan: 'MERCHANT', status: 'active', contract: 'DELIVERED_ORDER' }) });
        if (pathName === '/api/commercial/claims') return route.fulfill({ json: json({ surface: 'usage-banner', locale: 'en', contractVersion: '1.0.0', registryHash: `sha256:${'a'.repeat(64)}`, decisions: [] }) });
        if (pathName === '/api/commercial/billing-standing' && method === 'GET') return route.fulfill({ json: json({ overdue: false, contractVersion: '1.0.0', dueDays: 7, payUrl: 'http://localhost:4273/subscription', claimId: 'billing.overdue_policy' }) });
        if (pathName === '/api/public/commercial-contract') return route.fulfill({ json: json({ contract_version: '1.0.0', contract_hash: `sha256:${'b'.repeat(64)}` }) });
        if (pathName === '/api/notifications/in-app') return route.fulfill({ json: json([]) });
        if (pathName === '/api/notifications/telegram') return route.fulfill({ json: json({ connected: false, configured: false, status: 'NOT_CONFIGURED' }) });
        if (pathName === '/api/channels/meta' && method === 'GET') return route.fulfill({ json: json([channel]) });
        if (pathName === '/api/shop/business-info' && method === 'GET') return route.fulfill({ json: json(businessInfo) });
        if (pathName === '/api/shop/ai-settings' && method === 'GET') return route.fulfill({ json: json(aiSettings) });
        if (pathName === '/api/storefront/manage' && method === 'GET') return route.fulfill({ json: json(hubManageNull ? null : storefrontRecord) });
        if (pathName === '/api/storefront/manage/stats' && method === 'GET') return route.fulfill({ json: json({ days: 7, visits: 42, add_to_carts: 5, orders: 3, unique_customers: 4, delivered_orders: 2, revenue_bdt: 5700 }) });
        // Real merchant-view call is the PUBLIC handoff (storefront.ts L268-274) —
        // there is NO /api/storefront/messaging-handoff endpoint.
        if (/^\/api\/storefront\/public\/[\w-]+\/handoff$/.test(pathName)) return route.fulfill({ json: json(null) });
        if (pathName === '/api/product' && method === 'GET') return route.fulfill({ json: json(products) });
        if (pathName === '/api/shop/me') return route.fulfill({ json: json(mockShop) });
        if (pathName === '/api/conversation' && method === 'GET') {
            return route.fulfill({ json: json({ conversations: [], ai_reply_mode: 'MANUAL', pagination: { total: 0, page: 1, pageSize: 50, totalPages: 1 } }) });
        }
        if (pathName === '/api/conversation/events') {
            return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'retry: 10000\n\n' });
        }
        if (pathName === '/api/templates') return route.fulfill({ json: json([]) });
        if (pathName === '/api/inbox/actions') return route.fulfill({ json: json({ items: [], generated_at: iso(0), partial: false, counts: { total: 0, views: { attention: 0 } } }) });
        return route.fulfill({ json: json([]) });
    });
    return state;
}

async function login(page: Page) {
    // Locales differ at boot (easymod_lang is set per-shot), so match both the
    // English and Bengali signin labels/button ("ইমেইল", "পাসওয়ার্ড", "লগইন").
    await page.goto('/signin');
    await page.getByLabel(/email|ইমেইল/i).fill('owner@shop.bd');
    await page.getByLabel(/password|পাসওয়ার্ড/i).fill('Password123!');
    await page.getByRole('button', { name: /sign in|লগইন/i }).click();
    await page.waitForURL(/\/(dashboard|inbox)/);
}

type Locale = 'en' | 'bn';
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };

function shot(name: string, locale: Locale, view: 'desktop' | 'mobile') {
    return path.join(OUT, `${name}-${locale}-${view}.png`);
}

async function settle(page: Page) {
    // let framer-motion entry animations finish before the frame
    await page.waitForTimeout(700);
}

async function boot(page: Page, locale: Locale, view: 'desktop' | 'mobile') {
    test.setTimeout(240_000);
    await page.addInitScript((lang) => {
        window.localStorage.setItem('easymod_lang', lang);
        window.localStorage.setItem('easymod:business-setup:default:complete-dismissed', '1');
        window.localStorage.setItem('easymod:business-setup:shop-1:complete-dismissed', '1');
    }, locale);
    const state = await setupRoutes(page);
    await page.setViewportSize(view === 'desktop' ? DESKTOP : MOBILE);
    await login(page);
    return state;
}

// AFTER truth: the tall business-info frame now proves the bot-link card's
// ABSENCE (Task 3) instead of its presence — the old wait target cannot exist.
let hubManageNull = false;

const desktopShots: Array<{ name: string; route: string; tall?: boolean; wait: (page: Page) => Promise<void> }> = [
    { name: 'manage-shop-hub', route: '/manage-shop', wait: (p) => expect(p.locator('a[href="/manage-shop/storefront"]')).toBeVisible() },
    { name: 'manage-shop-business-info', route: '/manage-shop/business-info', tall: true, wait: async (p) => {
        await expect(p.getByTestId('business-faq-tab-profile')).toHaveAttribute('aria-selected', 'true');
        await expect(p.getByTestId('business-info-automation-link')).toHaveCount(0);
    } },
    { name: 'manage-shop-channels', route: '/manage-shop/channels', wait: (p) => expect(p.getByText('My FB Page').first()).toBeVisible() },
    { name: 'manage-shop-automation', route: '/manage-shop/automation', wait: (p) => expect(p.getByTestId('automation-settings-fieldset')).toBeVisible() },
    { name: 'storefront', route: '/storefront', wait: (p) => expect(p.getByTestId('storefront-selected-count')).toBeVisible() },
];

for (const locale of ['en', 'bn'] as Locale[]) {
    for (const s of desktopShots) {
        test(`desktop ${locale}: ${s.name}`, async ({ page }) => {
            const state = await boot(page, locale, 'desktop');
            if (s.tall) await page.setViewportSize({ width: 1440, height: 1700 });
            await page.goto(s.route);
            await s.wait(page);
            await settle(page);
            await page.screenshot({ path: shot(s.name, locale, 'desktop'), fullPage: true });
            console.log(`[${s.name}:${locale}:desktop] unexpected:`, state.unexpected);
        });
    }

    test(`mobile ${locale}: channels`, async ({ page }) => {
        const state = await boot(page, locale, 'mobile');
        await page.goto('/manage-shop/channels');
        await expect(page.getByText('My FB Page').first()).toBeVisible();
        await settle(page);
        await page.screenshot({ path: shot('manage-shop-channels', locale, 'mobile'), fullPage: true });
        console.log(`[channels:${locale}:mobile] unexpected:`, state.unexpected);
    });

    test(`mobile ${locale}: automation`, async ({ page }) => {
        const state = await boot(page, locale, 'mobile');
        await page.goto('/manage-shop/automation');
        await expect(page.getByTestId('automation-settings-fieldset')).toBeVisible();
        await settle(page);
        await page.screenshot({ path: shot('manage-shop-automation', locale, 'mobile'), fullPage: true });
        console.log(`[automation:${locale}:mobile] unexpected:`, state.unexpected);
    });

    test(`mobile ${locale}: account menu on /manage-shop`, async ({ page }) => {
        const state = await boot(page, locale, 'mobile');
        await page.goto('/manage-shop');
        await page.getByRole('button', { name: /Account menu|অ্যাকাউন্ট/ }).click();
        await expect(page.getByRole('dialog', { name: /Account menu|অ্যাকাউন্ট/ })).toBeVisible();
        // AFTER truth (Task 2): Chat Settings is present in the mobile account
        // menu beside Shop settings — the shot must contain it.
        await expect(page.getByRole('dialog', { name: /Account menu|অ্যাকাউন্ট/ })
            .getByRole('button', { name: /Chat Settings|চ্যাট সেটিংস/i })).toBeVisible();
        await settle(page);
        await page.screenshot({ path: shot('manage-shop-account-menu', locale, 'mobile') });
        console.log(`[account-menu:${locale}:mobile] unexpected:`, state.unexpected);
    });
}

test('desktop en: manage-shop hub — Storefront setup card in the "Set up storefront" state (mock: entitled owner, no record)', async ({ page }) => {
    hubManageNull = true;
    try {
        const state = await boot(page, 'en', 'desktop');
        await page.goto('/manage-shop');
        await expect(page.getByTestId('storefront-setup-card')
            .getByRole('link', { name: 'Set up storefront', exact: true })).toBeVisible();
        await settle(page);
        await page.screenshot({ path: shot('manage-shop-hub-setup', 'en', 'desktop'), fullPage: true });
        console.log(`[manage-shop-hub-setup:en:desktop] unexpected:`, state.unexpected);
    } finally {
        hubManageNull = false;
    }
});
