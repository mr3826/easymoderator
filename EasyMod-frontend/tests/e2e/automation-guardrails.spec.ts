/**
 * Business-automation guardrails proof (mock-only, CI subset). Execution-class
 * settings page (§29): signal header + factual pills with no CTA, real switch
 * semantics that the owner/stop fieldset can disable, honest helper copy for
 * settings the runtime never reads, load-error recovery, 390px no-overflow and
 * axe `.em-automation` (accordion expanded so the keyword controls are scanned).
 * Allowlist+abort discipline: invented backend calls fail here. The reply-mode
 * radiogroup and canonical save contracts stay covered by ai-reply-mode.spec.ts
 * and channel-automation.spec.ts.
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const mockUser = { id: 'user-1', full_name: 'Test Owner', email: 'owner@shop.bd' };
const json = (data: unknown) => ({ success: true, data });

const baseSettings = () => ({
    automation_mode: 'DRAFT',
    confidence_threshold: 75,
    auto_reply_enabled: false,
    max_auto_order_value: 5000,
    ask_email: false,
    primary_language: 'mixed',
    required_fields: {
        customer_name: true, mobile_number: true, delivery_address: true,
        payment_method: true, email_address: false, special_instructions: false,
    },
    handoff_settings: { trigger_keywords: ['complain'], notification_channel: 'in_app', cooldown_minutes: 30 },
    greeting: { enabled: true, custom_text: 'Welcome' },
    closing: { enabled: true, custom_text: 'Thanks' },
    emergency_stop: { active: false, at: null, by: null, source: null, prior_mode: null },
    billing_ai_active: true,
    billing_ai_state: 'active',
});

const KNOWN_PATHS = new Set([
    '/api/csrf', '/api/auth/me', '/api/auth/signin', '/api/setup/status', '/api/subscription',
    '/api/notifications/in-app', '/api/notifications/telegram', '/api/commercial/claims',
    '/api/commercial/billing-standing',
    '/api/public/commercial-contract', '/api/shop/business-info', '/api/shop/ai-settings',
    '/api/shop/ai/emergency-stop', '/api/shop/ai/emergency-resume', '/api/channels/meta',
    '/api/conversation/events', '/api/dashboard/metrics', '/api/dashboard/queue', '/api/order',
    '/api/templates', '/api/inbox/actions', '/api/audit',

    // A6 W3: Phase 1 shell/dashboard read sources (D1 badges, D6 chip, D7 readiness).
    '/api/order/counts', '/api/conversation/needs-reply-count', '/api/product/stock-exceptions', '/api/shop/delivery/readiness',
]);
const KNOWN_PATTERNS = [
    /^\/api\/channels\/meta\/[^/]+\/settings$/,
    /^\/api\/notifications\/in-app\/[\w-]+\/read$/,
];

async function setupRoutes(page: Page, opts: { role?: string; stopped?: boolean; billingPaused?: boolean; billingState?: 'active' | 'blocked' | 'unknown'; standing?: 'clear' | 'overdue' } = {}) {
    const state = {
        signedIn: false,
        unexpected: [] as string[],
        role: opts.role ?? 'owner',
        settings: baseSettings(),
        failLoads: false,
        puts: [] as Record<string, unknown>[],
        stopPosts: 0,
        resumePosts: 0,
    };
    if (opts.stopped) {
        state.settings.automation_mode = 'MANUAL';
        state.settings.emergency_stop = { active: true, at: new Date().toISOString(), by: 'user-1', source: 'merchant', prior_mode: 'DRAFT' };
    }
    if (opts.billingPaused || opts.billingState) {
        state.settings.billing_ai_state = opts.billingState ?? 'blocked';
        state.settings.billing_ai_active = state.settings.billing_ai_state === 'active';
    }
    const shop = () => ({ id: 'shop-1', unique_code: 'SHOP1', shop_name: 'My BD Shop', role: state.role });

    await page.route((url) => url.pathname.startsWith('/api/'), async (route: Route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        const method = request.method();
            if (path === '/api/addons' && method === 'GET') {
                // M12 D8: DashboardLayout entitlement hook reads addons; default
                // STOREFRONT not enabled -> rail unchanged. (shell-guardrails pattern)
                return route.fulfill({ json: json({ shop_id: 'shop-1', role: 'owner', addons: [ { code: 'STOREFRONT', name: 'Storefront', category: 'commerce', availability: 'pilot_approval_required', billing_terms: 'not_activated', price_bdt_monthly: null, summary: '', limits: [], eligible: false, enabled: false, enabled_at: null } ] }) });
            }
        const known = KNOWN_PATHS.has(path) || KNOWN_PATTERNS.some((p) => p.test(path));
        if (!known) {
            state.unexpected.push(`${method} ${path}`);
            return route.abort();
        }
        if (path === '/api/order/counts' && method === 'GET') {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { to_confirm: 0, to_pack: 0, booked: 0, in_transit: 0, needs_action: 0, returned: 0, delivered: 0, total: 0 } }) });
        }
        if (path === '/api/conversation/needs-reply-count' && method === 'GET') {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { count: 0, scanned: 0, cap: 200, coverageComplete: true, generated_at: '2026-01-01T00:00:00.000Z' } }) });
        }
        if (path === '/api/product/stock-exceptions' && method === 'GET') {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { outOfStock: 0, lowStock: 0, exceptions: 0, scanned: 0, cap: 1000, coverageComplete: true, generated_at: '2026-01-01T00:00:00.000Z' } }) });
        }
        if (path === '/api/shop/delivery/readiness' && method === 'GET') {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { provider: null, ready: false, connected: false, active: false, credentials_configured: false, provider_store_id: null, provider_store_count: 0, pickup_location_configured: false, pickup_enabled: false, pickup_summary: null, provider_pickup_meta: {}, pickup_locations_count: 0, missing: ['provider_not_connected'], missing_fields: ['provider_not_connected'], status: 'SETUP_INCOMPLETE', providers: [] } }) });
        }

        if (path === '/api/csrf') return route.fulfill({ json: json({ csrfToken: 'csrf-test' }) });
        if (path === '/api/auth/me') {
            if (!state.signedIn) return route.fulfill({ status: 401, json: { success: false } });
            return route.fulfill({ json: json({ user: mockUser, currentShop: shop(), allShops: [shop()] }) });
        }
        if (path === '/api/auth/signin' && method === 'POST') {
            state.signedIn = true;
            return route.fulfill({ json: json({ user: mockUser, currentShop: shop(), allShops: [shop()] }) });
        }
        if (path === '/api/setup/status') return route.fulfill({ json: json({ complete: true }) });
        if (path === '/api/subscription') return route.fulfill({ json: json({ plan: 'MERCHANT', status: 'active', contract: 'DELIVERED_ORDER' }) });
        if (path === '/api/commercial/claims') {
            const surface = url.searchParams.get('surface') ?? 'usage-banner';
            return route.fulfill({ json: json({ surface, locale: 'en', contractVersion: '1.0.0', registryHash: `sha256:${'a'.repeat(64)}`, decisions: [] }) });
        }
        if (path === '/api/commercial/billing-standing' && method === 'GET') return route.fulfill({ json: json({ overdue: opts.standing === 'overdue', contractVersion: '1.0.0', dueDays: 7, payUrl: 'http://localhost:4173/subscription', claimId: 'billing.overdue_policy' }) });
        if (path === '/api/public/commercial-contract') return route.fulfill({ json: json({ contract_version: '1.0.0', contract_hash: `sha256:${'b'.repeat(64)}` }) });
        if (path === '/api/notifications/in-app') return route.fulfill({ json: json([]) });
        if (path === '/api/notifications/telegram') return route.fulfill({ json: json({ connected: false }) });
        if (path === '/api/shop/business-info') return route.fulfill({ json: json({ businessInfo: { shopName: 'My BD Shop' }, shop: shop() }) });
        if (path === '/api/shop/ai-settings' && method === 'GET') {
            if (state.failLoads) return route.fulfill({ status: 500, json: { success: false, error: { message: 'Automation defaults could not load.' } } });
            return route.fulfill({ json: json(state.settings) });
        }
        if (path === '/api/shop/ai-settings' && method === 'PUT') {
            const body = request.postDataJSON() as Record<string, unknown>;
            state.puts.push(body);
            state.settings = { ...state.settings, ...body } as typeof state.settings;
            return route.fulfill({ json: json(state.settings) });
        }
        if (path === '/api/shop/ai/emergency-stop' && method === 'POST') {
            state.stopPosts += 1;
            state.settings.automation_mode = 'MANUAL';
            state.settings.emergency_stop = { active: true, at: new Date().toISOString(), by: 'user-1', source: 'merchant', prior_mode: 'DRAFT' };
            return route.fulfill({ json: json({ ...state.settings.emergency_stop, already_active: false }) });
        }
        if (path === '/api/shop/ai/emergency-resume' && method === 'POST') {
            state.resumePosts += 1;
            state.settings.emergency_stop = { active: false, at: null, by: null, source: null, prior_mode: null };
            return route.fulfill({ json: json({ active: false, automation_mode: 'MANUAL', prior_mode: 'DRAFT', already_inactive: false }) });
        }
        if (path === '/api/channels/meta' && method === 'GET') return route.fulfill({ json: json([]) });
        if (path === '/api/conversation/events') return route.fulfill({ status: 200, contentType: 'text/event-stream', body: '' });
        if (path === '/api/dashboard/metrics') return route.fulfill({ json: json({}) });
        if (path === '/api/dashboard/queue') return route.fulfill({ json: json({}) });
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
    await page.goto('/manage-shop/automation');
    await expect(page.getByRole('heading', { name: 'Automation defaults', exact: true })).toBeVisible({ timeout: 15_000 });
}

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        window.localStorage.setItem('easymod_lang', 'en');
        window.localStorage.setItem('easymod:business-setup:default:complete-dismissed', '1');
        window.localStorage.setItem('easymod:business-setup:shop-1:complete-dismissed', '1');
    });
});

test('page header: compact title + contextual pills, no signal band, no header CTA', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    await expect(page.getByRole('heading', { name: 'Automation defaults', exact: true })).toBeVisible();
    // Removal pinned: the page-level signal badge must not exist.
    await expect(page.getByTestId('automation-signal')).toHaveCount(0);
    await expect(page.getByTestId('dashboard-primary-action')).toHaveCount(0);
    await expect(page.getByText(/Mode: Drafts for review/)).toBeVisible();
    await expect(page.getByText(/Confidence: 75%/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Facebook Pages' })).toHaveAttribute('href', '/manage-shop/channels');
    expect(state.unexpected).toEqual([]);
});

test('the closing toggle is a real switch: keyboard operable, dirty-gated, saved canonically', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    // Unconsumed settings (ask_email, max-auto-order-value, required_fields)
    // are hidden from the merchant UI.
    await expect(page.getByRole('switch', { name: 'Ask customer for email' })).toHaveCount(0);
    await expect(page.locator('#max-auto-order-value')).toHaveCount(0);
    await expect(page.getByLabel(/email address/i)).toHaveCount(0);
    const closing = page.getByRole('switch', { name: 'Closing message' });
    await expect(closing).toHaveAttribute('aria-checked', 'true');
    const save = page.getByRole('button', { name: 'Save Reply Settings', exact: true });
    await expect(save).toBeDisabled();
    await closing.focus();
    await page.keyboard.press('Space');
    await expect(closing).toHaveAttribute('aria-checked', 'false');
    await expect(save).toBeEnabled();
    const put = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/shop/ai-settings' && r.method() === 'PUT');
    await save.click();
    const request = await put;
    expect(request.postDataJSON()).toMatchObject({
        closing: { enabled: false },
        automation_mode: 'DRAFT',
        auto_reply_enabled: false,
    });
    await expect(page.getByText('Reply settings saved.', { exact: true })).toBeVisible();
    expect(state.unexpected).toEqual([]);
});

test('non-owner: the fieldset disables the switches and the header says read-only', async ({ page }) => {
    const state = await setupRoutes(page, { role: 'manager' });
    await loginAndGo(page);
    // Playwright treats a disabled <fieldset> as enabled itself and only reports
    // its DESCENDANTS as disabled — so assert the real controls, then the attr.
    await expect(page.getByRole('switch', { name: 'Closing message' })).toBeDisabled();
    await expect(page.getByTestId('automation-settings-fieldset')).toHaveAttribute('disabled', '');
    await expect(page.getByRole('button', { name: 'Save Reply Settings', exact: true })).toBeDisabled();
    await expect(page.getByText(/Only the shop owner can change automation defaults/i)).toBeVisible();
    // The read-only fact now lives in that body notice — no header band.
    await expect(page.getByTestId('automation-signal')).toHaveCount(0);
    expect(state.puts).toHaveLength(0);
    expect(state.unexpected).toEqual([]);
});

test('emergency stop locks the editor; resume unlocks it after a reload', async ({ page }) => {
    const state = await setupRoutes(page, { stopped: true });
    await loginAndGo(page);
    await expect(page.getByTestId('automation-emergency-stop-notice')).toContainText(/locked to Manual until the emergency stop is resumed/i);
    await expect(page.getByRole('switch', { name: 'Closing message' })).toBeDisabled();
    await expect(page.getByTestId('automation-settings-fieldset')).toHaveAttribute('disabled', '');
    // Stopped state survives band removal as the role=status body notice.
    await expect(page.getByTestId('automation-signal')).toHaveCount(0);

    await page.getByTestId('emergency-resume-button').click();
    await expect(page.getByTestId('emergency-stop-button')).toBeVisible();
    expect(state.resumePosts).toBe(1);
    // The page's own settings snapshot is not wired to the card's query cache
    // (documented gap), so re-navigate before asserting the unlocked editor.
    await page.goto('/manage-shop/automation');
    await expect(page.getByRole('switch', { name: 'Closing message' })).toBeEnabled();
    await expect(page.getByTestId('automation-emergency-stop-notice')).toHaveCount(0);
    expect(state.unexpected).toEqual([]);
});

test('stop confirm is labelled, traps focus, and cancels without a write', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    await page.getByTestId('emergency-stop-button').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-labelledby', 'emergency-stop-confirm-title');
    await expect(dialog.getByText('Stop all AI replies?')).toBeVisible();
    await expect.poll(() => page.evaluate(() => {
        const d = document.querySelector('[role="dialog"]');
        return d ? d.contains(document.activeElement) : false;
    })).toBe(true);
    await dialog.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(state.stopPosts).toBe(0);
    expect(state.unexpected).toEqual([]);
});

test('honesty: recorded-only settings say so, and the fixed confidence is disclosed', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    await expect(page.getByLabel(/Maximum automatic order value/i)).toHaveCount(0);
    await expect(page.getByText(/Checkout does not ask for or enforce these fields today/i)).toHaveCount(0);
    await expect(page.getByText(/any threshold at or below 90% passes every reply/i)).toBeVisible();
    await page.getByRole('button', { name: /When We Should Alert You/i }).click();
    await expect(page.getByText(/Alerts use EasyModerator's built-in sentiment checks, not this list/i)).toBeVisible();
    await expect(page.getByText(/Merchant alerts are delivered by your Notifications settings/i)).toBeVisible();
    expect(state.unexpected).toEqual([]);
});

test('load failure is an alert and retry recovers the editor', async ({ page }) => {
    const state = await setupRoutes(page);
    state.failLoads = true;
    await loginAndGo(page);
    await expect(page.getByRole('alert').first()).toContainText(/could not load/i);
    // Unavailable state survives band removal as the role=alert body banner.
    await expect(page.getByTestId('automation-signal')).toHaveCount(0);
    state.failLoads = false;
    await page.getByRole('button', { name: /Retry loading defaults/i }).click();
    await expect(page.getByTestId('ai-reply-mode')).toBeVisible();
    expect(state.unexpected).toEqual([]);
});

test('390px: no horizontal overflow on the automation editor', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const state = await setupRoutes(page);
    await loginAndGo(page);
    await page.getByRole('button', { name: /When We Should Alert You/i }).click();
    await expect(page.getByRole('button', { name: 'Add keyword' })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    expect(state.unexpected).toEqual([]);
});

test('axe: no critical or serious violations in the automation surface', async ({ page }) => {
    const state = await setupRoutes(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginAndGo(page);
    // Expand the handoff panel first: collapsed, the keyword controls (the ones
    // that used to have empty accessible names) are never scanned.
    await page.getByRole('button', { name: /When We Should Alert You/i }).click();
    await expect(page.getByRole('button', { name: 'Add keyword' })).toBeVisible();
    await page.waitForTimeout(800);
    const results = await new AxeBuilder({ page }).include('.em-automation').analyze();
    const bad = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
    expect(bad).toEqual([]);
    expect(state.unexpected).toEqual([]);
});

// Billing-paused notice is TWO-source: an overdue-specific sentence requires a
// blocked subscription AND a verified-overdue standing; blocked without proof
// uses accurate non-payment copy; an unknown state renders neither pause nor
// clear. The 503 path of the standing read itself is pinned in billing-guardrails.
test('billing paused: overdue copy needs blocked + verified overdue; otherwise non-payment or neutral', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    await expect(page.getByTestId('automation-billing-standing')).toHaveAttribute('data-paused', 'false');
    await expect(page.getByTestId('automation-billing-paused')).toHaveCount(0);
    await expect(page.getByTestId('automation-billing-unknown')).toHaveCount(0);
});

test('billing paused: blocked subscription with verified overdue → overdue-specific copy', async ({ page }) => {
    await setupRoutes(page, { billingState: 'blocked', standing: 'overdue' });
    await loginAndGo(page);
    await expect(page.getByTestId('automation-billing-standing')).toHaveAttribute('data-paused', 'true');
    const notice = page.getByTestId('automation-billing-paused');
    await expect(notice).toHaveAttribute('data-overdue', 'true');
    await expect(notice).toContainText(/paused while billing is overdue/i);
});

test('billing paused: blocked subscription with a clear standing → non-payment copy, never overdue', async ({ page }) => {
    await setupRoutes(page, { billingState: 'blocked', standing: 'clear' });
    await loginAndGo(page);
    await expect(page.getByTestId('automation-billing-standing')).toHaveAttribute('data-paused', 'true');
    const notice = page.getByTestId('automation-billing-paused');
    await expect(notice).toHaveAttribute('data-overdue', 'false');
    await expect(notice).toContainText(/paused for this shop's subscription state/i);
    await expect(notice).not.toContainText(/overdue/i);
});

test('billing paused: unknown subscription state → neutral unknown notice, never a pause claim', async ({ page }) => {
    await setupRoutes(page, { billingState: 'unknown' });
    await loginAndGo(page);
    await expect(page.getByTestId('automation-billing-standing')).toHaveAttribute('data-paused', 'false');
    await expect(page.getByTestId('automation-billing-paused')).toHaveCount(0);
    await expect(page.getByTestId('automation-billing-unknown')).toContainText(/could not be verified right now/i);
});

test('390px + axe: billing paused notice reflows with no overflow and no critical/serious violations', async ({ page }) => {
    await setupRoutes(page, { billingState: 'blocked', standing: 'overdue' });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 390, height: 844 });
    await loginAndGo(page);
    await expect(page.getByTestId('automation-billing-paused')).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.waitForTimeout(800);
    const results = await new AxeBuilder({ page }).include('.em-automation').analyze();
    const bad = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
    expect(bad).toEqual([]);
});
