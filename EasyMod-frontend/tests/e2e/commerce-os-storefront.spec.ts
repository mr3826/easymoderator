import { expect, test, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/**
 * Commerce OS — public buyer journey proof (mock-only browser tier).
 *
 * Covers the live-shopping chain a Facebook customer walks: catalog → real
 * variant selection → persisted cart → server-quoted total → COD checkout with
 * an Idempotency-Key → CHECKOUT_TOTAL_CHANGED reconfirm → committed order with
 * a durable token receipt → Messenger copy-and-open handoff that never claims
 * a message was sent. Backend authority (tenant, price, stock, idempotency) is
 * proven by the Jest integration lane; this spec proves the browser behavior
 * and that the client never sends prices as authority.
 */

const STORE = {
  slug: 'night-live',
  title: 'Rina Saree Boutique',
  description: 'Live sale',
  logo_url: null,
  settings: { delivery_fee: null, delivery_fee_mode: 'merchant_zones', delivery_note: 'ডেলিভারি ২-৩ দিন' },
};

const PRODUCTS = [{
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Jamdani Saree',
  name_bn: 'জামদানি শাড়ি',
  description: 'Handloom',
  description_bn: 'হাতে বোনা',
  price: 3200,
  image_url: null,
  images: [],
  available: null,
  variants: [
    { id: 'v-red', option_name: 'রং', option_value: 'লাল', price: 3200, available: true },
    { id: 'v-blue', option_name: 'রং', option_value: 'নীল', price: 3400, available: false },
  ],
}];

const quoteFor = (total: number) => ({
  items: [{
    product_id: '11111111-1111-4111-8111-111111111111', variant_id: 'v-red', name: 'Jamdani Saree', name_bn: 'জামদানি শাড়ি',
    option_name: 'রং', option_value: 'লাল', quantity: 1, unit_price: 3200, line_total: 3200, available: true,
  }],
  subtotal: total - 60,
  delivery_fee: 60,
  delivery_zone: 'inside_dhaka',
  delivery_source: 'zone',
  total,
  currency: 'BDT',
});

const ORDER = {
  order_number: 'ORD-AB12CD34-000001',
  total: 3260,
  payment_status: 'unpaid',
  order_status: 'confirmed',
  payment_method: 'COD',
  receipt_token: 'aVeryUnguessableReceiptToken01',
  receipt_path: '/store/night-live/receipt/aVeryUnguessableReceiptToken01',
  summary: {
        items: [{ name: 'Jamdani Saree', name_bn: 'জামদানি শাড়ি', option_name: 'রং', option_value: 'লাল', quantity: 1, unit_price: 3200, line_total: 3200 }],
    subtotal: 3200, delivery_fee: 60, delivery_zone: 'inside_dhaka', total: 3260, currency: 'BDT',
  },
};

const RECEIPT = {
  order_number: 'ORD-AB12CD34-000001',
  placed_at: '2026-12-03T15:00:00.000Z',
  order_status: 'confirmed',
  payment_status: 'unpaid',
  payment_method: 'COD',
  fulfillment_status: 'unfulfilled',
  store_title: 'Rina Saree Boutique',
  items: [{ name: 'Jamdani Saree', name_bn: 'জামদানি শাড়ি', option_name: 'রং', option_value: 'লাল', quantity: 1, unit_price: 3200, line_total: 3200 }],
  subtotal: 3200,
  delivery_fee: 60,
  total: 3260,
  currency: 'BDT',
  assistance: { available: true, mme_url: 'https://m.me/1120001', page_name: 'Rina Saree Boutique' },
};

function fulfillJson(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function setupStorefrontMocks(page: Page, state: { checkoutAttempts: number; driftOnce: boolean; quoteTotal: number }) {
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname;
    // The dev server serves /@fs/.../src/api/*.ts module files that match the
    // **/api/** glob; only real API paths are mocked, everything else loads.
    if (!path.startsWith('/api/')) return route.fallback();

    if (path === '/api/csrf' && method === 'GET') {
      return fulfillJson(route, { csrfToken: 'e2e-csrf-token' });
    }
    if (path === '/api/storefront/public/night-live' && method === 'GET') {
      return fulfillJson(route, { success: true, data: STORE });
    }
    if (path === '/api/storefront/public/night-live/products' && method === 'GET') {
      return fulfillJson(route, { success: true, data: PRODUCTS });
    }
    if (path === '/api/storefront/public/night-live/handoff' && method === 'GET') {
      return fulfillJson(route, { success: true, data: { available: true, mme_url: 'https://m.me/1120001', page_name: 'Rina Saree Boutique' } });
    }
    if (path === '/api/storefront/public/night-live/quote' && method === 'POST') {
      return fulfillJson(route, { success: true, data: quoteFor(state.quoteTotal) });
    }
    if (path === '/api/storefront/public/night-live/events' && method === 'POST') {
      return fulfillJson(route, { success: true, data: { recorded: true } }, 202);
    }
    if (path === '/api/storefront/public/night-live/checkout' && method === 'POST') {
      state.checkoutAttempts += 1;
      if (state.driftOnce && state.checkoutAttempts === 1) {
        state.quoteTotal = 3310; // price/fee moved between quote and submit
        return fulfillJson(route, { success: false, code: 'CHECKOUT_TOTAL_CHANGED', message: 'Prices changed. Confirm the updated total.' }, 409);
      }
      return fulfillJson(route, { success: true, data: ORDER }, 201);
    }
    if (path === '/api/storefront/public/receipt/aVeryUnguessableReceiptToken01' && method === 'GET') {
      return fulfillJson(route, { success: true, data: RECEIPT });
    }
    // Public surfaces outside this journey fail closed loudly.
    return fulfillJson(route, { success: false, error: `Unmocked Commerce OS E2E request: ${method} ${path}` }, 501);
  });
}

async function fillCheckout(page: Page) {
  await page.getByLabel(/আপনার নাম|Your name/).fill('Rina Tester');
  await page.getByLabel(/ফোন নম্বর|Phone number/).fill('01712345678');
  await page.getByLabel(/^জেলা|District/).fill('Dhaka');
  await page.getByLabel(/এলাকা \/ থানা|Delivery area/).fill('Mirpur');
  const quoteResponse = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/quote') && response.request().method() === 'POST');
  await page.getByLabel(/বিস্তারিত ঠিকানা|Street address/).fill('House 9, Road 3, Mirpur 10');
  await quoteResponse;
  await page.locator('#buyer-consent').check();
  // M12 SF-06: a visible server quote must be explicitly confirmed before the
  // submit button commits an order.
  await expect(page.locator('#buyer-quote-confirmation')).toBeEnabled();
  await page.locator('#buyer-quote-confirmation').check();
}

test.describe('Commerce OS buyer journey (mock API)', () => {
  test('catalog → variant → cart → quoted total → COD order → durable receipt', async ({ page }) => {
    // Live commerce arrives on phones (Facebook in-app browser): run the main
    // journey at a small mobile viewport, not desktop width.
    await page.setViewportSize({ width: 390, height: 844 });
    const state = { checkoutAttempts: 0, driftOnce: false, quoteTotal: 3260 };
    await setupStorefrontMocks(page, state);
    await page.goto('/store/night-live?c=live-night');

    await expect(page.getByRole('heading', { name: 'Rina Saree Boutique' })).toBeVisible();
    await expect(page.getByRole('radio', { name: /লাল/ })).toBeVisible();
    await expect(page.getByRole('radio', { name: /নীল/ })).toBeDisabled(); // sold out is honest

    await page.getByRole('radio', { name: /লাল/ }).click();
    await page.getByRole('button', { name: /কার্টে যোগ করুন|Add to cart/ }).click();
    await expect(page.locator('#storefront-cart-heading')).toBeVisible();

    // FB in-app browsers reload constantly — the cart must survive it.
    await page.reload();
    await expect(page.locator('#storefront-cart-heading')).toBeVisible();

    // Server quote drives the total (never a client sum).
    await expect(page.getByText(/ঢাকার ভেতরে|Inside Dhaka/).first()).toBeVisible();

    await fillCheckout(page);
    const [checkoutRequest] = await Promise.all([
      page.waitForRequest((req) => new URL(req.url()).pathname.endsWith('/checkout') && req.method() === 'POST'),
      page.getByRole('button', { name: /ক্যাশ অন ডেলিভারি অর্ডার করুন|Place cash-on-delivery order|Confirm .*place order/ }).click(),
    ]);
    const headers = checkoutRequest.headers();
    expect(headers['idempotency-key']).toMatch(/^[A-Za-z0-9._:-]{16,128}$/);
    const payload = checkoutRequest.postDataJSON();
    expect(payload.customer_name).toBe('Rina Tester');
    expect(payload.campaign_ref).toBe('live-night');
    expect(payload.items[0]).not.toHaveProperty('price');
    expect(payload).not.toHaveProperty('shop_id');

    await expect(page.getByText('ORD-AB12CD34-000001')).toBeVisible();
    await expect(page.getByRole('link', { name: /রশিদ খুলুন|Open receipt/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /লিংক কপি|Copy link/ })).toBeVisible();
    await expect(page.getByText(/aVeryUnguessableReceiptToken01/)).not.toBeVisible();

    // The receipt link resolves to the token-authorized order view.
    await page.goto('/store/night-live/receipt/aVeryUnguessableReceiptToken01');
    await expect(page.getByText('ORD-AB12CD34-000001')).toBeVisible();
    await expect(page.getByRole('link', { name: /মেসেঞ্জারে দোকানকে জানান|Message the shop/ })).toHaveAttribute('href', 'https://m.me/1120001');
  });

  test('price drift after quote requires an explicit reconfirm before ordering', async ({ page }) => {
    const state = { checkoutAttempts: 0, driftOnce: true, quoteTotal: 3260 };
    await setupStorefrontMocks(page, state);
    await page.goto('/store/night-live');

    await page.getByRole('radio', { name: /লাল/ }).click();
    await page.getByRole('button', { name: /কার্টে যোগ করুন|Add to cart/ }).click();
    await fillCheckout(page);
    // The drift recovery refetches the quote INSIDE the 409 error path
    // (StorefrontBuyer checkout catch), so the waiter must be registered
    // before the first order click or it races past the response.
    const refreshedQuote = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/quote') && response.request().method() === 'POST');
    await page.getByRole('button', { name: /ক্যাশ অন ডেলিভারি অর্ডার করুন|Place cash-on-delivery order|Confirm .*place order/ }).click();

    await expect(page.getByText(/নিশ্চিত করুন|confirm/i).last()).toBeVisible();
    await expect(page.getByText(/৩,৩১০|3,310/).first()).toBeVisible(); // updated server total
    // The drift invalidated the confirmation; the buyer must re-confirm the NEW total.
    await expect(page.locator('#buyer-quote-confirmation')).not.toBeChecked();
    // Confirmation must attach to the RESOLVED refreshed quote, not the transient 409 state.
    await page.locator('#buyer-quote-confirmation').check();
    await refreshedQuote;
    await expect(page.locator('button[type="submit"]')).toBeEnabled();
    await page.locator('#buyer-quote-confirmation').check(); // idempotent if still checked; re-arms after the refresh

    const [secondCheckout] = await Promise.all([
      page.waitForRequest((req) => new URL(req.url()).pathname.endsWith('/checkout') && req.method() === 'POST'),
      page.getByRole('button', { name: /নিশ্চিত করুন|Confirm .*place order/ }).last().click(),
    ]);
    expect(secondCheckout.postDataJSON().expected_total).toBe(3310);
    await expect(page.getByText('ORD-AB12CD34-000001')).toBeVisible();
  });

  test('Messenger handoff copies real selections and opens m.me without claiming a send', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const state = { checkoutAttempts: 0, driftOnce: false, quoteTotal: 3260 };
    await setupStorefrontMocks(page, state);
    await page.goto('/store/night-live');

    await page.getByRole('radio', { name: /লাল/ }).click();
    await page.getByRole('button', { name: /কার্টে যোগ করুন|Add to cart/ }).click();
    await page.getByRole('button', { name: /বেছে নেওয়া পণ্য|Send your selection/ }).click();

    const summary = await page.getByRole('textbox', { name: /কপি করার জন্য|selection to copy/ }).inputValue();
    expect(summary).toMatch(/জামদানি শাড়ি|Jamdani Saree/);
    expect(summary).toContain('রং: লাল');
    expect(summary).toMatch(/পরিমাণ: 1|Quantity: 1/);

    const popupPromise = context.waitForEvent('page', { timeout: 5000 }).catch(() => null);
    await page.getByRole('button', { name: /কপি করে মেসেঞ্জারে|Copy selection & open/ }).click();
    const popup = await popupPromise;
    // Real m.me redirects into Messenger (login wall for a logged-out browser).
    // What matters: the shop's Messenger conversation was opened, not any claim
    // that a message was sent.
    if (popup) expect(popup.url()).toMatch(/m\.me|messenger\.com/);

    await expect(page.getByText(/পেস্ট করে পাঠান|Paste and send/i).first()).toBeVisible();
    // Handoff alone must never hit checkout.
    expect(state.checkoutAttempts).toBe(0);
  });

  test('unpublished storefront degrades to a calm unavailable message', async ({ page }) => {
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (!path.startsWith('/api/')) return route.fallback();
      if (path === '/api/csrf') return fulfillJson(route, { csrfToken: 'x' });
      return fulfillJson(route, { success: false, code: 'STOREFRONT_NOT_FOUND', message: 'Storefront not found' }, 404);
    });
    await page.goto('/store/gone-shop');
    await expect(page.locator('[role="alert"]')).toContainText(/unpublished|লোড করা যায়নি|no longer available/i);
  });

  test('deep-linked product detail keeps live-sale context and passes blocking axe checks', async ({ page }) => {
    await setupStorefrontMocks(page, { checkoutAttempts: 0, driftOnce: false, quoteTotal: 3260 });
    await page.goto('/store/night-live?p=11111111-1111-4111-8111-111111111111');

    const dialog = page.getByRole('dialog', { name: /জামদানি শাড়ি|Jamdani Saree/ });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/হাতে বোনা|Handloom/)).toBeVisible();
    await expect(dialog.getByRole('button', { name: /কার্টে যোগ করুন|Add to cart/ })).toBeVisible();

    const results = await new AxeBuilder({ page }).include('.em-storefront').analyze();
    const blocking = results.violations.filter((violation) => violation.impact === 'critical' || violation.impact === 'serious');
    expect(blocking, JSON.stringify(blocking.map((violation) => violation.id))).toEqual([]);
  });
});
