import { expect, test, type Page, type Route } from '@playwright/test';

const mockUser = { id: 'user-1', full_name: 'Test Owner', email: 'owner@shop.bd' };
const mockShop = {
  id: 'shop-1',
  unique_code: 'SHOP1',
  shop_name: 'Portfolio QA Shop',
  role: 'owner',
  settings: { onboarding_completed: true },
};

const portfolioPages = [
  {
    id: 'page-verified',
    name: 'Verified Page',
    category: 'Retail',
    tasks: ['MESSAGING', 'MANAGE'],
    connectable: true,
    eligibilitySource: 'META_TASKS',
    taskAvailability: 'PRESENT',
  },
  {
    id: 'page-unverified',
    name: 'Portfolio Only Page',
    category: 'Retail',
    tasks: [],
    connectable: false,
    reason: 'AUTHORIZED_PAGE_HYDRATION_FAILED',
    eligibilitySource: 'GRANULAR_PERMISSIONS',
    taskAvailability: 'UNAVAILABLE',
  },
];

const callbackResult = {
  tempToken: 'temporary-page-token-sentinel',
  pages: portfolioPages,
  portfolios: [{
    businessId: 'business-1',
    businessName: 'Test Business Portfolio',
    pages: portfolioPages.map(({ id, name }) => ({ id, name })),
  }],
  portfolioDiscovery: {
    status: 'PARTIAL',
    reason: 'PORTFOLIO_READ_FAILED',
  },
};

const connectedPage = {
  id: 'channel-1',
  platform: 'facebook',
  status: 'CONNECTED',
  isHealthy: true,
  needsReconnect: false,
  displayName: 'Connected Store Page',
  metaAssetId: 'page-verified',
  pictureUrl: null,
  purposeLabel: null,
  tokenExpiresAt: null,
  webhookSubscribedFields: ['messages'],
  webhookLastVerifiedAt: null,
  warnings: [],
  connectionPath: 'portfolio' as const,
};

const historyImportState = {
  channelId: 'channel-1',
  eligible: true,
  reason: null,
  status: 'NOT_STARTED',
  partial: true,
  progress: {
    pagesFetched: 0,
    conversationsSeen: 0,
    conversationsImported: 0,
    conversationsSkipped: 0,
    messagesSeen: 0,
    messagesImported: 0,
    messagesSkipped: 0,
  },
  error: null,
  limits: { lookbackDays: 90, maxConversations: 200, maxMessagesPerConversation: 20 },
  startedAt: null,
  completedAt: null,
  updatedAt: null,
};

function jsonResponse(data: unknown, status = 200) {
  return {
    status,
    contentType: 'application/json',
    body: JSON.stringify({ success: status < 400, data }),
  };
}

function isKnownApiPath(path: string): boolean {
  return [
    '/api/csrf',
    '/api/auth/me',
    '/api/auth/signin',
    '/api/setup/status',
    '/api/subscription',
    '/api/notifications/in-app',
    '/api/notifications/telegram',
    '/api/commercial/claims',
    '/api/commercial/billing-standing',
    '/api/public/commercial-contract',
    '/api/shop/business-info',
    '/api/shop/ai-settings',
    '/api/channels/meta',
    '/api/channels/meta/oauth/capabilities',
    '/api/channels/meta/oauth/initiate',
    '/api/channels/meta/oauth/callback',
    '/api/conversation',
    '/api/conversation/events',
    '/api/templates',
    '/api/audit',
    '/api/dashboard/metrics',
    '/api/dashboard/queue',
    '/api/order',
    '/api/addons',
    '/api/order/counts',
    '/api/conversation/needs-reply-count',
    '/api/product/stock-exceptions',
    '/api/shop/delivery/readiness',
    '/api/inbox/actions',
  ].includes(path);
}

function isKnownApiPattern(path: string): boolean {
  return /^\/api\/channels\/meta\/[^/]+\/(settings|history-import)$/.test(path)
    || /^\/api\/conversation\/[^/]+\/messages$/.test(path)
    || /^\/api\/notifications\/in-app\/[\w-]+\/read$/.test(path);
}

async function setupRoutes(
  page: Page,
  options: {
    portfolioEnabled?: boolean;
    historyEnabled?: boolean;
    connected?: boolean;
  } = {},
) {
  const state = {
    signedIn: false,
    unexpected: [] as string[],
    initiateBodies: [] as string[],
    historyImportStarts: 0,
  };
  const portfolioEnabled = options.portfolioEnabled ?? false;
  const historyEnabled = options.historyEnabled ?? false;
  const channels = options.connected ? [connectedPage] : [];

  await page.context().route(
    (url) => url.hostname === 'www.facebook.com',
    (route) => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<html><body><h1>Intercepted Facebook Login</h1></body></html>',
    }),
  );

  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      const method = request.method();
      if (!isKnownApiPath(path) && !isKnownApiPattern(path)) {
        state.unexpected.push(`${method} ${path}`);
        return route.abort();
      }

      if (path === '/api/csrf') return route.fulfill(jsonResponse({ csrfToken: 'csrf-test' }));
      if (path === '/api/auth/signin' && method === 'POST') {
        state.signedIn = true;
        return route.fulfill(jsonResponse({ user: mockUser, currentShop: mockShop, allShops: [mockShop] }));
      }
      if (path === '/api/auth/me') {
        return route.fulfill(state.signedIn
          ? jsonResponse({ user: mockUser, currentShop: mockShop, allShops: [mockShop] })
          : { status: 401, contentType: 'application/json', body: JSON.stringify({ success: false }) });
      }
      if (path === '/api/setup/status') return route.fulfill(jsonResponse({ complete: true }));
      if (path === '/api/subscription') {
        return route.fulfill(jsonResponse({ subscription: { plan_code: 'SHURU', plan_name: 'Shuru', features: {} } }));
      }
      if (path === '/api/channels/meta' && method === 'GET') return route.fulfill(jsonResponse(channels));
      if (path === '/api/channels/meta/oauth/capabilities' && method === 'GET') {
        return route.fulfill(jsonResponse({
          portfolioDiscoveryEnabled: portfolioEnabled,
          portfolioReason: portfolioEnabled ? null : null,
          historyImportEnabled: historyEnabled,
        }));
      }
      if (path === '/api/channels/meta/oauth/initiate' && method === 'POST') {
        state.initiateBodies.push(request.postData() || '');
        const body = JSON.parse(request.postData() || '{}') as { connectionPath?: string };
        const query = body.connectionPath === 'portfolio' ? '&config_id=654321' : '';
        return route.fulfill(jsonResponse({
          redirectUrl: `https://www.facebook.com/v22.0/dialog/oauth?client_id=123456&redirect_uri=${encodeURIComponent('http://localhost:4273/channels/oauth-callback')}${query}&response_type=code&state=oauth-state-${'a'.repeat(24)}`,
          state: `oauth-state-${'a'.repeat(24)}`,
        }));
      }
      if (path === '/api/channels/meta/oauth/callback' && method === 'POST') {
        return route.fulfill(jsonResponse(callbackResult));
      }
      if (path.endsWith('/history-import') && method === 'GET') {
        return route.fulfill(jsonResponse(historyImportState));
      }
      if (path.endsWith('/history-import') && method === 'POST') {
        state.historyImportStarts += 1;
        return route.fulfill(jsonResponse({ ...historyImportState, status: 'QUEUED' }));
      }
      if (path === '/api/conversation' && method === 'GET') {
        return route.fulfill(jsonResponse({ conversations: [], pagination: { page: 1, totalPages: 1, total: 0, limit: 50 } }));
      }
      if (path.endsWith('/messages') && method === 'GET') {
        return route.fulfill(jsonResponse({ messages: [], pagination: { page: 1, totalPages: 1, total: 0, limit: 30 } }));
      }
      if (path === '/api/conversation/events' && method === 'GET') {
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'retry: 10000\n\n' });
      }
      if (path === '/api/commercial/claims') return route.fulfill(jsonResponse({ decisions: [] }));
      if (path === '/api/public/commercial-contract') return route.fulfill(jsonResponse({ contract_version: '1.0.0' }));
      if (path === '/api/commercial/billing-standing') return route.fulfill(jsonResponse({ overdue: false }));
      if (path === '/api/notifications/in-app') return route.fulfill(jsonResponse([]));
      if (path === '/api/notifications/telegram') return route.fulfill(jsonResponse({ connected: false }));
      if (path === '/api/shop/business-info') return route.fulfill(jsonResponse({ businessInfo: { shopName: mockShop.shop_name }, shop: mockShop }));
      if (path === '/api/shop/ai-settings') return route.fulfill(jsonResponse({ automation_mode: 'DRAFT', auto_reply_enabled: false }));
      if (path === '/api/addons') return route.fulfill(jsonResponse({ addons: [] }));
      if (path === '/api/order/counts') return route.fulfill(jsonResponse({ total: 0 }));
      if (path === '/api/conversation/needs-reply-count') return route.fulfill(jsonResponse({ count: 0 }));
      if (path === '/api/product/stock-exceptions') return route.fulfill(jsonResponse({ exceptions: 0 }));
      if (path === '/api/shop/delivery/readiness') return route.fulfill(jsonResponse({ ready: false, connected: false }));
      if (path === '/api/dashboard/metrics' || path === '/api/dashboard/queue') return route.fulfill(jsonResponse({}));
      if (path === '/api/templates' || path === '/api/audit' || path === '/api/inbox/actions') return route.fulfill(jsonResponse([]));
      return route.fulfill(jsonResponse({}));
    },
  );

  await page.addInitScript(() => {
    window.localStorage.setItem('easymod:business-setup:default:complete-dismissed', '1');
    window.localStorage.setItem('easymod:business-setup:shop-1:complete-dismissed', '1');
  });
  return state;
}

async function loginAndGo(page: Page, path: string) {
  await page.goto('/signin');
  await page.locator('input[type="email"]').fill(mockUser.email);
  await page.locator('input[type="password"]').fill('password123');
  await page.getByRole('button', { name: /sign in|সাইন ইন|লগইন/i }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto(path);
}

test('gate off keeps the portfolio action hidden', async ({ page }) => {
  const state = await setupRoutes(page, { portfolioEnabled: false });
  await loginAndGo(page, '/manage-shop/channels');
  await page.getByRole('button', { name: /Connect a Page|Page সংযুক্ত/i }).click();
  await expect(page.getByRole('button', { name: /Find Pages in a Business Portfolio/i })).toHaveCount(0);
  expect(state.initiateBodies).toEqual([]);
  expect(state.unexpected).toEqual([]);
});

test('portfolio consent sends connectionPath and renders bounded partial selection', async ({ page }) => {
  const state = await setupRoutes(page, { portfolioEnabled: true });
  await loginAndGo(page, '/manage-shop/channels');
  await page.getByRole('button', { name: /Connect a Page/i }).click();

  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('button', { name: /Find Pages in a Business Portfolio/i }).click(),
  ]);
  await popup.waitForURL(/facebook\.com\/v22\.0\/dialog\/oauth/);
  expect(JSON.parse(state.initiateBodies[0])).toMatchObject({ platform: 'facebook', connectionPath: 'portfolio' });

  await expect(page.getByText(/Continue in the Facebook window/i)).toBeVisible();
  await page.evaluate(() => {
    const channel = new BroadcastChannel('easymod_oauth');
    channel.postMessage({ type: 'OAUTH_SUCCESS', code: 'test-code', state: `oauth-state-${'a'.repeat(24)}` });
    channel.close();
  });

  await expect(page.getByLabel('Business Portfolio')).toBeVisible();
  await expect(page.getByText(/Some portfolio Pages could not be verified/i)).toBeVisible();
  const blocked = page.locator('label').filter({ hasText: 'Portfolio Only Page' }).locator('input[type="checkbox"]');
  await expect(blocked).toBeDisabled();
  await expect(page.getByText('Verified Page', { exact: true })).toBeVisible();
  expect(state.unexpected).toEqual([]);
  await popup.close();
});

test('past-chat import panel is separate, read-only, and has no mobile overflow in Bangla', async ({ page }) => {
  const state = await setupRoutes(page, { historyEnabled: true, connected: true });
  await page.addInitScript(() => window.localStorage.setItem('easymod_lang', 'bn'));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginAndGo(page, '/inbox');

  await expect(page.getByTestId('history-import-panel')).toBeVisible();
  const start = page.getByTestId('history-import-start-channel-1');
  await expect(start).toBeEnabled();
  await start.click();
  await expect.poll(() => state.historyImportStarts).toBe(1);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  expect(state.unexpected).toEqual([]);
});
