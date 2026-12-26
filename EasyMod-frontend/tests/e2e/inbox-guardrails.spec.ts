/**
 * /inbox guardrails proof (mock-only, CI subset). Mirrors the ai-reply-mode
 * fixture discipline: every /api/* path outside the allowlist is aborted and
 * recorded, so a redesign that invents backend calls fails here. Covers the
 * header-removal contract (C1 + C1 amendment: no permanent signal band —
 * compact h1 ("Shared Inbox" ≠ AppBar "Inbox") plus contextual pills only, no
 * subtitle/CTA), reclaimed fold space,
 * merchant-driven row navigation, keyboard focus, 390px overflow, scoped axe,
 * queue partial honesty and SSE-offline honesty.
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const mockUser = { id: 'user-1', full_name: 'Test Owner', email: 'owner@shop.bd' };
const mockShop = { id: 'shop-1', unique_code: 'SHOP1', shop_name: 'My BD Shop', role: 'owner' };

const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();

const conv = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id,
    customer_id: `cust-${id}`,
    customer: { id: `cust-${id}`, name, channel_user_id: `psid-${id}` },
    channel: 'messenger',
    status: 'active',
    title: name,
    lastMessage: 'What is the price?',
    unreadCount: 0,
    created_at: iso(3_600_000),
    updated_at: iso(600_000),
    ...extra,
});

const baseConversations = [
    conv('conv-1', 'Alice'),
    conv('conv-2', 'Bob', {
        needs_merchant_reply: true,
        needs_merchant_reply_reason: 'CUSTOMER_UNANSWERED',
        unreadCount: 2,
    }),
];

const customerMessage = (conversationId: string) => ({
    id: `msg-c-${conversationId}`,
    conversation_id: conversationId,
    sender: 'customer',
    content: 'What is the price?',
    message_type: 'text',
    created_at: iso(600_000),
    updated_at: iso(600_000),
    is_transcript_message: true,
});

const heldDraft = (conversationId: string) => ({
    id: `msg-d-${conversationId}`,
    conversation_id: conversationId,
    sender: 'ai',
    content: 'Here is the requested answer.',
    ai_suggestion: 'Here is the requested answer.',
    ai_confidence: 0.9,
    message_type: 'text',
    delivery_state: 'DRAFT_READY',
    metadata: { delivered: false, held_reason: 'draft_mode', suggestion_visibility: 'VISIBLE_DRAFT_REVIEW' },
    created_at: iso(300_000),
    updated_at: iso(300_000),
    is_transcript_message: false,
});

const json = (data: unknown) => ({ success: true, data });

const KNOWN_PATHS = new Set([
    '/api/csrf', '/api/auth/me', '/api/auth/signin', '/api/setup/status',
    '/api/dashboard/metrics', '/api/dashboard/queue', '/api/order', '/api/subscription',
    '/api/notifications/in-app', '/api/notifications/telegram', '/api/shop/business-info',
    '/api/shop/ai-settings', '/api/conversation', '/api/conversation/events', '/api/templates',
    '/api/inbox/actions', '/api/channels/meta', '/api/channels/meta/oauth/capabilities', '/api/audit', '/api/commercial/claims',
    '/api/commercial/billing-standing',
    '/api/public/commercial-contract',
    '/api/order/counts', '/api/conversation/needs-reply-count',
    '/api/product/stock-exceptions', '/api/shop/delivery/readiness',
]);
const KNOWN_PATTERNS = [
    /^\/api\/conversation\/[\w-]+$/,
    /^\/api\/conversation\/[\w-]+\/messages$/,
    /^\/api\/conversation\/[\w-]+\/messages\/[\w-]+\/approve$/,
    /^\/api\/conversation\/[\w-]+\/read$/,
    /^\/api\/channels\/meta\/[\w-]+\/settings$/,
];

// Phase 1 shell read-sources (D1 badges / D6 chip / D7 readiness) — deterministic
// zero/empty answers so nav accessible names stay plain and no optimistic state
// leaks into the inbox proofs. needs-reply-count is claimed here BEFORE the
// generic conversation-detail pattern would otherwise swallow it.
const zeroNavBadgeSources: Array<[string, unknown]> = [
    ['/api/order/counts', { to_confirm: 0, to_pack: 0, booked: 0, in_transit: 0, needs_action: 0, returned: 0, delivered: 0, total: 0 }],
    ['/api/conversation/needs-reply-count', { count: 0, scanned: 0, cap: 200, coverageComplete: true, generated_at: '2026-01-01T00:00:00.000Z' }],
    ['/api/product/stock-exceptions', { outOfStock: 0, lowStock: 0, exceptions: 0, scanned: 0, cap: 1000, coverageComplete: true, generated_at: '2026-01-01T00:00:00.000Z' }],
    ['/api/shop/delivery/readiness', {
        provider: null, ready: false, connected: false, active: false,
        credentials_configured: false, provider_store_id: null, provider_store_count: 0,
        pickup_location_configured: false, pickup_enabled: false, pickup_summary: null,
        provider_pickup_meta: {}, pickup_locations_count: 0,
        missing: ['provider_not_connected'], missing_fields: ['provider_not_connected'],
        status: 'SETUP_INCOMPLETE', providers: [],
    }],
];

interface FixtureOptions {
    conversations?: ReturnType<typeof conv>[];
    messagesFor?: (conversationId: string) => unknown[];
    queuePartial?: boolean;
    queueItems?: unknown[];
    sseOffline?: boolean;
}

async function setupRoutes(page: Page, options: FixtureOptions = {}) {
    const state = {
        signedIn: false,
        unexpected: [] as string[],
        conversationFetches: 0,
        approveCalls: [] as Array<{ conversationId: string; messageId: string; content?: string }>,
    };
    const conversations = options.conversations ?? baseConversations;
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
        const known = KNOWN_PATHS.has(path) || KNOWN_PATTERNS.some((pattern) => pattern.test(path));
        if (!known) {
            state.unexpected.push(`${method} ${path}`);
            return route.abort();
        }
        for (const [mockPath, body] of zeroNavBadgeSources) {
            if (path === mockPath) return route.fulfill({ json: json(body) });
        }
        if (path === '/api/csrf') return route.fulfill({ json: json({ csrfToken: 'csrf-test' }) });
        if (path === '/api/channels/meta/oauth/capabilities' && method === 'GET') {
            return route.fulfill({ json: json({ portfolioDiscoveryEnabled: false, portfolioReason: null, historyImportEnabled: false }) });
        }
        if (path === '/api/auth/me') {
            if (!state.signedIn) return route.fulfill({ status: 401, json: { success: false } });
            return route.fulfill({ json: json({ user: mockUser, currentShop: mockShop, allShops: [mockShop] }) });
        }
        if (path === '/api/auth/signin' && method === 'POST') {
            state.signedIn = true;
            return route.fulfill({ json: json({ user: mockUser, currentShop: mockShop, allShops: [mockShop] }) });
        }
        if (path === '/api/setup/status') return route.fulfill({ json: json({ complete: true }) });
        if (path === '/api/subscription') {
            return route.fulfill({ json: json({ plan: 'MERCHANT', status: 'active', contract: 'DELIVERED_ORDER' }) });
        }
        if (path === '/api/commercial/claims') {
            const surface = url.searchParams.get('surface') ?? 'usage-banner';
            const registryHash = `sha256:${'a'.repeat(64)}`;
            const decisions = surface === 'subscription'
                ? [{
                    claimId: 'ai.draft_reply',
                    available: true,
                    render: 'claim',
                    textKey: 'claims.ai.draft_reply.en',
                    locale: 'en',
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
                }]
                : [];
            return route.fulfill({ json: json({ surface, locale: 'en', contractVersion: '1.0.0', registryHash, decisions }) });
        }
        if (path === '/api/commercial/billing-standing' && method === 'GET') return route.fulfill({ json: json({ overdue: false, contractVersion: '1.0.0', dueDays: 7, payUrl: 'http://localhost:4173/subscription', claimId: 'billing.overdue_policy' }) });
        if (path === '/api/public/commercial-contract') {
            return route.fulfill({ json: json({ contract_version: '1.0.0', contract_hash: `sha256:${'b'.repeat(64)}` }) });
        }
        if (path === '/api/conversation' && method === 'GET') {
            state.conversationFetches += 1;
            return route.fulfill({
                json: json({
                    conversations,
                    ai_reply_mode: 'MANUAL',
                    pagination: { total: conversations.length, page: 1, pageSize: 50, totalPages: 1 },
                }),
            });
        }
        if (/^\/api\/conversation\/[\w-]+$/.test(path) && method === 'GET') {
            const id = path.split('/').pop();
            return route.fulfill({ json: json(conversations.find((c) => c.id === id) ?? conversations[0]) });
        }
        if (/^\/api\/conversation\/[\w-]+\/messages$/.test(path) && method === 'GET') {
            const id = path.split('/')[3];
            const messages = options.messagesFor?.(id) ?? [customerMessage(id)];
            return route.fulfill({ json: json({ messages, suggestions: [], pagination: { page: 1, totalPages: 1 } }) });
        }
        if (/^\/api\/conversation\/[\w-]+\/read$/.test(path) && method === 'POST') {
            const id = path.split('/')[3];
            const target = conversations.find((c) => c.id === id);
            return route.fulfill({ json: json({ ...target, unreadCount: 0 }) });
        }
        if (/^\/api\/conversation\/[\w-]+\/messages\/[\w-]+\/approve$/.test(path) && method === 'POST') {
            const [, , , conversationId, , messageId] = path.split('/');
            let body: { content?: string } = {};
            try { body = request.postDataJSON() ?? {}; } catch { body = {}; }
            state.approveCalls.push({ conversationId, messageId, content: body.content });
            const draft = (options.messagesFor?.(conversationId) ?? []).find((m) => (m as { id?: string }).id === messageId) as { content?: string; ai_suggestion?: string } | undefined;
            const message = {
                id: messageId,
                conversation_id: conversationId,
                sender: 'ai',
                content: body.content ?? draft?.ai_suggestion ?? draft?.content ?? '',
                message_type: 'text',
                delivery_state: 'SENT',
                provider_message_id: `mid-${messageId}`,
                metadata: {
                    delivery_state: 'SENT',
                    provider_message_id: `mid-${messageId}`,
                    provider_send_confirmed: true,
                    delivered: true,
                    delivery_source: 'DRAFT_APPROVAL',
                },
                created_at: iso(0),
                updated_at: iso(0),
                is_transcript_message: true,
            };
            return route.fulfill({ json: json({ message }) });
        }
        if (path === '/api/conversation/events') {
            if (options.sseOffline) return route.abort();
            return route.fulfill({
                status: 200,
                contentType: 'text/event-stream',
                body: 'retry: 10000\n\n',
            });
        }
        if (path === '/api/templates') return route.fulfill({ json: json([]) });
        if (path === '/api/inbox/actions') {
            const items = options.queueItems ?? [];
            return route.fulfill({
                json: json({
                    items,
                    generated_at: iso(0),
                    partial: options.queuePartial === true,
                    counts: { total: items.length, views: { attention: items.length } },
                }),
            });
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
    await page.goto('/inbox');
}

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        window.localStorage.setItem('easymod_lang', 'en');
        window.localStorage.setItem('easymod:business-setup:default:complete-dismissed', '1');
        window.localStorage.setItem('easymod:business-setup:shop-1:complete-dismissed', '1');
    });
});

test('no permanent header band: hidden title, search-first queue, work area owns the fold', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    // The visible page name lives in the app top bar; the h1 remains as a
    // visually hidden landmark and the old header band/chips are gone.
    const heading = page.getByRole('heading', { name: 'Shared Inbox', level: 1 });
    await expect(heading).toHaveCount(1);
    await expect(heading).toHaveClass(/sr-only/);
    const hiddenByClip = await heading.evaluate((el) => {
        const style = getComputedStyle(el);
        return style.position === 'absolute'
            && style.overflow === 'hidden'
            && style.width === '1px'
            && style.height === '1px';
    });
    expect(hiddenByClip).toBe(true);
    await expect(page.getByTestId('inbox-signal')).toHaveCount(0);
    await expect(page.getByTestId('inbox-primary-action')).toHaveCount(0);
    await expect(page.getByText('Customers are waiting for a reply on this page.')).toHaveCount(0);
    await expect(page.getByTestId('inbox-ai-reply-mode')).toHaveCount(0);
    await expect(page.getByTestId('inbox-unread-total')).toHaveCount(0);
    await expect(page.getByTestId('inbox-active')).toHaveCount(0);
    // The queue starts directly with the search box under the top bar.
    const searchInput = page.locator('.mw-inbox-workbench input[type="search"]');
    await expect(searchInput).toBeVisible();
    const workbench = await page.locator('.mw-inbox-workbench').boundingBox();
    expect(workbench).not.toBeNull();
    expect(workbench!.y).toBeLessThan(160);
    const searchBox = await searchInput.boundingBox();
    expect(searchBox).not.toBeNull();
    expect(searchBox!.y - workbench!.y).toBeLessThan(20);
    expect(state.unexpected).toEqual([]);
});

test('merchant opens a reply task from the row without refetching the list', async ({ page }) => {
    const state = await setupRoutes(page);
    await loginAndGo(page);
    // Measure only after the initial list load has landed (lazy chunk + fetch).
    const row = page.getByRole('button', { name: /Bob/ }).first();
    await expect(row).toBeVisible();
    const before = state.conversationFetches;
    await row.click();
    await page.waitForURL(/conversation=conv-2/);
    // Selection itself must not refetch the list.
    expect(state.conversationFetches).toBe(before);
    await expect(page.getByRole('heading', { name: 'Bob', exact: true }).last()).toBeVisible();
    expect(state.unexpected).toEqual([]);
});

test('no header CTA: zero violet primaries on the base screen', async ({ page }) => {
    await setupRoutes(page);
    await loginAndGo(page);
    await expect(page.getByRole('button', { name: /Alice/ }).first()).toBeVisible();
    // The selected filter pill is filled violet by design; no other violet
    // primary CTA exists on the base screen (Send stays muted while empty).
    const count = await page.evaluate(
        () => [...document.querySelectorAll('.em-inbox button.bg-em-violet-600')]
            .filter((el) => !el.getAttribute('data-testid')?.startsWith('inbox-tab-')).length,
    );
    expect(count).toBe(0);
});

test('held draft is reviewed and sent only from the reply box (no card send CTA)', async ({ page }) => {
    const state = await setupRoutes(page, {
        messagesFor: (id) => [customerMessage(id), heldDraft(id)],
    });
    await loginAndGo(page);
    await page.getByRole('button', { name: /Alice/ }).first().click();
    await expect(page.getByTestId('ai-draft-bar')).toBeVisible();
    await expect(page.getByTestId('message-input')).toHaveValue('Here is the requested answer.');
    await expect(page.getByRole('button', { name: 'Send this', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Edit & send', exact: true })).toHaveCount(0);
    await expect(page.getByTestId('inbox-send')).toBeEnabled();
    // The reply-box Send is the only violet primary; no extra CTA from a draft card.
    const count = await page.evaluate(
        () => [...document.querySelectorAll('.em-inbox button.bg-em-violet-600')]
            .filter((el) => {
                const testid = el.getAttribute('data-testid') ?? '';
                return !testid.startsWith('inbox-tab-') && testid !== 'inbox-send';
            }).length,
    );
    expect(count).toBe(0);
    expect(state.unexpected).toEqual([]);
});

test('keyboard: visible focus ring on conversation rows', async ({ page }) => {
    await setupRoutes(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginAndGo(page);
    await expect(page.getByRole('button', { name: /Alice/ }).first()).toBeVisible();
    let focused = false;
    for (let i = 0; i < 60; i += 1) {
        await page.keyboard.press('Tab');
        focused = await page.evaluate(
            () => document.activeElement?.getAttribute('role') === 'button'
                && Boolean(document.activeElement?.closest('.mw-inbox-workbench')),
        );
        if (focused) break;
    }
    expect(focused).toBe(true);
    await page.waitForTimeout(300);
    const outline = await page.evaluate(() => {
        const style = getComputedStyle(document.activeElement as Element);
        return { width: style.outlineWidth, style: style.outlineStyle };
    });
    expect(outline.style).not.toBe('none');
    expect(parseFloat(outline.width)).toBeGreaterThan(0);
});

test('390px: no horizontal overflow, single-pane swap and back', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setupRoutes(page);
    await loginAndGo(page);
    await expect(page.getByRole('button', { name: /Bob/ }).first()).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.getByRole('button', { name: /Bob/ }).first().click();
    const back = page.getByRole('button', { name: 'Back to conversations' });
    await expect(back).toBeVisible();
    await back.click();
    await expect(page.getByRole('button', { name: /Bob/ }).first()).toBeVisible();
});

test('axe: no critical or serious violations inside .em-inbox', async ({ page }) => {
    await setupRoutes(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginAndGo(page);
    await expect(page.getByRole('button', { name: /Alice/ }).first()).toBeVisible();
    await page.waitForTimeout(800);
    const results = await new AxeBuilder({ page }).include('.em-inbox').analyze();
    const bad = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
    expect(bad).toEqual([]);
});

test('action queue flag off (default): no /api/inbox/actions request, so no 409 console error', async ({ page }) => {
    // The queue fixture would render a partial queue if the panel called the
    // API. With the client flag off (default for this release) the panel is not
    // mounted and the endpoint is never requested — that 409 used to log a
    // failed resource on every inbox load. (Partial-queue labelling stays
    // covered by ActionQueuePanel.test / ActionQueuePartial tests.)
    const actionsRequests: string[] = [];
    page.on('request', (request) => {
        if (request.url().includes('/api/inbox/actions')) actionsRequests.push(request.url());
    });
    const state = await setupRoutes(page, {
        queuePartial: true,
        queueItems: [{
            bucket: 1,
            item_key: 'hitl:conv-2',
            reason_code: 'HITL_REQUIRED',
            source: { type: 'conversation', id: 'conv-2' },
            conversation_id: 'conv-2',
            customer_id: 'cust-conv-2',
            status: 'awaiting_human',
            owner: null,
            next_action: { type: 'open_conversation' },
            grounded_deadline: null,
            since: iso(7_200_000),
        }],
    });
    await loginAndGo(page);
    await expect(page.getByTestId('inbox-row').first()).toBeVisible();
    await page.waitForTimeout(500);
    expect(actionsRequests).toEqual([]);
    await expect(page.getByTestId('action-queue')).toHaveCount(0);
    await expect(page.getByTestId('action-queue-partial')).toHaveCount(0);
    expect(state.unexpected).toEqual([]);
});

test('SSE offline is announced honestly', async ({ page }) => {
    await setupRoutes(page, { sseOffline: true });
    await loginAndGo(page);
    // Evidence & sync is now the collapsed last card of the context column.
    await page.getByTestId('context-toggle').click();
    const rail = page.getByTestId('inbox-evidence-rail');
    await expect(rail).toBeVisible();
    await rail.locator('summary').click();
    await expect(rail.getByText('Live updates offline — reconnecting')).toBeVisible({ timeout: 15000 });
});

// ─────────────────────────────────────────────────────────────────────────────
// A6 G-UX09 / G-UX09b additions (existing 390px pins above are unchanged):
// TRUE 360px pass, 200%-zoom proxy, and keyboard-only draft-review order.
// ─────────────────────────────────────────────────────────────────────────────

test('360px: no horizontal overflow, single-pane swap and back', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await setupRoutes(page);
    await loginAndGo(page);
    await expect(page.getByRole('button', { name: /Bob/ }).first()).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.getByRole('button', { name: /Bob/ }).first().click();
    const back = page.getByRole('button', { name: 'Back to conversations' });
    await expect(back).toBeVisible();
    await back.click();
    await expect(page.getByRole('button', { name: /Bob/ }).first()).toBeVisible();
});

test('200% zoom-equivalent (1280×1024 content at 640 CSS px): no page overflow, focus still painted', async ({ page }) => {
    // A real 200% desktop zoom of a 1280×1024 window gives the page a
    // 640×512 CSS viewport AND re-evaluates media queries. Plain CSS `zoom`
    // on <html> does neither the second part (probed: it scales the desktop
    // 1280 layout with its min-w-[1240px] table into page overflow that no
    // real zoom produces) — so the faithful, repo-conventional emulation is
    // setViewportSize to the zoomed CSS size. Screen-reader/Bengali pass
    // stays founder/manual (§29).
    await page.setViewportSize({ width: 640, height: 512 });
    await setupRoutes(page);
    await loginAndGo(page);
    await expect(page.getByRole('button', { name: /Alice/ }).first()).toBeVisible();
    const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);

    // Primary work affordance still reachable by keyboard with a painted ring.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    let rowFocused = false;
    for (let i = 0; i < 80 && !rowFocused; i += 1) {
        await page.keyboard.press('Tab');
        rowFocused = await page.evaluate(
            () => document.activeElement?.getAttribute('role') === 'button'
                && Boolean(document.activeElement?.closest('.mw-inbox-workbench')),
        );
    }
    expect(rowFocused).toBe(true);
    await expect.poll(async () => page.evaluate(() => {
        const style = getComputedStyle(document.activeElement as Element);
        return parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== 'none';
    })).toBe(true);
});

test('reply-box Send approves the held draft once on double click and on Enter+click', async ({ page }) => {
    const state = await setupRoutes(page, {
        messagesFor: (id) => [customerMessage(id), heldDraft(id)],
    });
    await loginAndGo(page);
    await page.getByRole('button', { name: /Alice/ }).first().click();
    const input = page.getByTestId('message-input');
    await expect(input).toHaveValue('Here is the requested answer.');

    // Double click: two click events in one task before React can disable Send.
    await page.getByTestId('inbox-send').evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
    });
    await expect.poll(() => state.approveCalls.length).toBe(1);
    expect(state.approveCalls[0]).toMatchObject({ conversationId: 'conv-1', messageId: 'msg-d-conv-1' });
    expect(state.approveCalls[0].content).toBeUndefined(); // unedited draft → approve path

    // Fresh draft: Enter (keyboard) immediately followed by a Send click.
    await page.reload();
    await page.getByRole('button', { name: /Alice/ }).first().click();
    const input2 = page.getByTestId('message-input');
    await expect(input2).toHaveValue('Here is the requested answer.');
    await input2.evaluate((el) => {
        el.focus();
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        (document.querySelector('[data-testid="inbox-send"]') as HTMLButtonElement | null)?.click();
    });
    await expect.poll(() => state.approveCalls.length).toBe(2);
    expect(state.approveCalls[1]).toMatchObject({ conversationId: 'conv-1', messageId: 'msg-d-conv-1' });
    expect(state.unexpected).toEqual([]);
});

test('keyboard-only draft review: Dismiss → New draft → reply box → Send are tabbed in order', async ({ page }) => {
    await setupRoutes(page, {
        messagesFor: (id) => [customerMessage(id), heldDraft(id)],
    });
    await loginAndGo(page);
    await page.getByRole('button', { name: /Alice/ }).first().click();
    const bar = page.getByTestId('ai-draft-bar');
    const dismiss = bar.getByRole('button', { name: 'Dismiss', exact: true });
    const newDraft = bar.getByRole('button', { name: 'New draft', exact: true });
    const input = page.getByTestId('message-input');
    const send = page.getByTestId('inbox-send');
    await expect(input).toHaveValue('Here is the requested answer.');
    await expect(dismiss).toBeEnabled();
    await expect(newDraft).toBeEnabled();
    await expect(send).toBeEnabled();

    await dismiss.focus();
    await page.keyboard.press('Tab');
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('regenerate-draft-button');
    await page.keyboard.press('Tab');
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('message-input');
    await page.keyboard.press('Tab');
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('inbox-send');
    // And keyboard focus paints a real ring (no color-only indication).
    await expect.poll(async () => page.evaluate(() => {
        const style = getComputedStyle(document.activeElement as Element);
        return parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== 'none';
    })).toBe(true);
});

// ── M06 R7: held draft is reviewed only in the reply box (BN 390px) ──────────
const m06Cards = [
    { product_id: 'p-m06-1', title: 'Classic Blue Denim Jeans', subtitle: 'Blue / 32 — ৳1,290' },
    { product_id: 'p-m06-2', title: 'EM M06 Plain Tee', subtitle: 'White — ৳450' },
];

const heldDraftWithCards = (conversationId: string) => {
    const draft = heldDraft(conversationId);
    return {
        ...draft,
        metadata: { ...draft.metadata, product_card: m06Cards },
    };
};

test('M06: draft with product cards lives only in the reply box (no separate preview card)', async ({ page }) => {
    const state = await setupRoutes(page, {
        messagesFor: (id) => [customerMessage(id), heldDraftWithCards(id)],
    });
    await loginAndGo(page);
    await page.getByRole('button', { name: /Alice/ }).first().click();
    await expect(page.getByTestId('ai-draft-bar')).toBeVisible();
    await expect(page.getByTestId('message-input')).toHaveValue('Here is the requested answer.');
    await expect(page.getByTestId('draft-product-card')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Send this', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Edit & send', exact: true })).toHaveCount(0);
    expect(state.unexpected).toEqual([]);
});

test('M06 BN 390×844: draft in reply box renders without horizontal overflow', async ({ page }) => {
    const state = await setupRoutes(page, {
        messagesFor: (id) => [customerMessage(id), heldDraftWithCards(id)],
    });
    // Sign in with the default EN chrome first: loginAndGo matches English
    // label/role selectors, and the signin form renders Bangla labels under
    // lang=bn. The BN locale + 390px viewport are applied to the inbox surface
    // actually under test (draft reply box overflow), not to the login funnel.
    await loginAndGo(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
        window.localStorage.setItem('easymod_lang', 'bn');
    });
    await page.goto('/inbox');
    await page.getByRole('button', { name: /Alice/ }).first().click();
    await expect(page.getByTestId('ai-draft-bar')).toContainText('এআই খসড়া — পাঠানোর আগে দেখুন');
    await expect(page.getByTestId('message-input')).toHaveValue('Here is the requested answer.');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    expect(state.unexpected).toEqual([]);
});
