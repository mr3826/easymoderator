import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const FINAL_DIR = "storefront-m12-final-20261212";
const OUT_DIR = resolve(process.cwd(), "..", "docs", "storefront-excellence-v1", "artifacts", FINAL_DIR);
const BASELINE_DIR = resolve(process.cwd(), "..", "docs", "storefront-excellence-v1", "artifacts", "storefront-baseline-20261212");
const ARTIFACT_ROOT = "docs/storefront-excellence-v1/artifacts";
const VIEWPORTS = [
  { width: 320, height: 844 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1024, height: 900 },
  { width: 1440, height: 900 },
] as const;

// Only these baseline candidates may ever be claimed paired; the manifest
// filters them against actual files on disk (A3 — no hardcoded availability).
const BASELINE_CANDIDATES = [
  "buyer-catalog-bn-390x844.png",
  "buyer-catalog-bn-1440x900.png",
  "buyer-deep-link-bn-390x844.png",
  "buyer-checkout-bn-390x844.png",
  "buyer-checkout-bn-1440x900.png",
  "buyer-order-confirmed-bn-1440x900.png",
  "buyer-receipt-bn-1440x900.png",
];

const PRODUCT_ID = "11111111-1111-4111-8111-111111111111";
const RECEIPT_TOKEN = "aVeryUnguessableReceiptToken01";

const STORE = {
  slug: "night-live",
  title: "Rina Saree Boutique",
  description: "Live sale",
  logo_url: null,
  settings: { delivery_fee: null, delivery_fee_mode: "merchant_zones", delivery_note: "ডেলিভারি ২-৩ দিন" },
};

const PRODUCTS = [{
  id: PRODUCT_ID, name: "Jamdani Saree", name_bn: "জামদানি শাড়ি", description: "Handloom", description_bn: "হাতে বোনা",
  price: 3200, image_url: null, images: [], available: null,
  variants: [
    { id: "v-red", option_name: "রং", option_value: "লাল", price: 3200, available: true },
    { id: "v-blue", option_name: "রং", option_value: "নীল", price: 3400, available: false },
  ],
}];

const QUOTE = {
  items: [{
    product_id: PRODUCT_ID, variant_id: "v-red", name: "Jamdani Saree", name_bn: "জামদানি শাড়ি",
    option_name: "রং", option_value: "লাল", quantity: 1, unit_price: 3200, line_total: 3200, available: true,
  }],
  subtotal: 3200, delivery_fee: 60, delivery_zone: "inside_dhaka", delivery_source: "zone",
  total: 3260, currency: "BDT",
};

// Final receipt contract (authoritative review): NO order_id on the checkout result.
const ORDER = {
  order_number: "ORD-AB12CD34-000001",
  total: 3260,
  payment_status: "unpaid",
  order_status: "confirmed",
  payment_method: "COD",
  receipt_token: RECEIPT_TOKEN,
  receipt_path: `/store/night-live/receipt/${RECEIPT_TOKEN}`,
  summary: {
    items: [{ name: "Jamdani Saree", name_bn: "জামদানি শাড়ি", option_name: "রং", option_value: "লাল", quantity: 1, unit_price: 3200, line_total: 3200 }],
    subtotal: 3200, delivery_fee: 60, delivery_zone: "inside_dhaka", total: 3260, currency: "BDT",
  },
};

const RECEIPT = {
  order_number: "ORD-AB12CD34-000001", placed_at: "2026-12-12T15:00:00.000Z",
  order_status: "confirmed", payment_status: "unpaid", payment_method: "COD", fulfillment_status: "unfulfilled",
  store_title: "Rina Saree Boutique",
  items: [{ name: "Jamdani Saree", name_bn: "জামদানি শাড়ি", option_name: "রং", option_value: "লাল", quantity: 1, unit_price: 3200, line_total: 3200 }],
  subtotal: 3200, delivery_fee: 60, total: 3260, currency: "BDT",
  assistance: { available: true, mme_url: "https://m.me/1120001", page_name: "Rina Saree Boutique" },
};

const STORE_MANAGE = {
  id: "store-1", slug: "market-one", title: "Market One", description: "Local goods", logo_url: null,
  settings: { delivery_fee: 55, delivery_note: "Call first" },
  selected_products: [{ product_id: "p-1", variant_ids: ["v-1"] }], is_published: true, published: true, status: "published",
};

const CATALOG = [
  { id: "p-1", name: "Cotton shirt", price: 500, status: "active", is_active: true, description: "Soft cotton", product_variants: [{ id: "v-1", option_name: "Size", option_value: "M", price: 500 }] },
  { id: "p-2", name: "Linen trousers", price: 900, status: "active", is_active: true, description: "Light linen", product_variants: [{ id: "v-2", option_name: "Size", option_value: "L", price: 900 }] },
];

const STATS = { days: 7, visits: 41, add_to_carts: 9, orders: 6, unique_customers: 5, delivered_orders: 2, delivered_revenue_bdt: 2900, campaigns: [{ campaign_ref: "night-1203", orders: 3, delivered_orders: 1, delivered_revenue_bdt: 1450 }] };

function send(route: Route, data: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ success: true, data }) });
}

async function setupBuyer(page: Page) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/")) return route.fallback();
    if (path === "/api/csrf") return send(route, { csrfToken: "evidence-csrf" });
    // M12 §10(h): an anonymous buyer's auth bootstrap 401s against the real backend too;
    // without this stub the dev proxy answers 500 and the app-wide toaster mounts a
    // transient portal list — nondeterministic full-page axe/overflow readings.
    if (path === "/api/auth/me") return route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ success: false, error: "Unauthorized" }) });
    if (path === "/api/storefront/public/night-live" && request.method() === "GET") return send(route, STORE);
    if (path === "/api/storefront/public/night-live/products" && request.method() === "GET") return send(route, PRODUCTS);
    if (path === "/api/storefront/public/night-live/handoff" && request.method() === "GET") return send(route, { available: true, mme_url: "https://m.me/1120001", page_name: "Rina Saree Boutique" });
    if (path === "/api/storefront/public/night-live/quote" && request.method() === "POST") return send(route, QUOTE);
    if (path === "/api/storefront/public/night-live/checkout" && request.method() === "POST") return send(route, ORDER, 201);
    if (path === `/api/storefront/public/receipt/${RECEIPT_TOKEN}` && request.method() === "GET") return send(route, RECEIPT);
    if (path === "/api/storefront/public/night-live/events" && request.method() === "POST") return send(route, { recorded: true }, 202);
    return route.fallback();
  });
}

async function setupMerchant(page: Page) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/")) return route.fallback();
    if (path === "/api/csrf") return send(route, { csrfToken: "evidence-csrf" });
    if (path === "/api/auth/me") return send(route, { user: { id: "user-1", full_name: "Evidence Owner", email: "owner@example.test" }, currentShop: { id: "shop-1", unique_code: "SHOP1", shop_name: "Evidence Shop", role: "owner" }, allShops: [] });
    if (path === "/api/setup/status") return send(route, { complete: true });
    if (path === "/api/addons") return send(route, { addons: [{ code: "STOREFRONT", enabled: true, eligible: true }] });
    if (path === "/api/subscription") return send(route, { plan: "MERCHANT", status: "active" });
    if (path === "/api/storefront/manage" && request.method() === "GET") return send(route, STORE_MANAGE);
    if (path === "/api/product" && request.method() === "GET") return send(route, CATALOG);
    if (path === "/api/storefront/manage/stats" && request.method() === "GET") return send(route, STATS);
    if (path === "/api/storefront/public/market-one/handoff" && request.method() === "GET") return send(route, { available: true, mme_url: "https://m.me/1120001", page_name: "Market One" });
    if (path === "/api/notifications/in-app") return send(route, []);
    if (path === "/api/conversation" && request.method() === "GET") return send(route, { conversations: [], ai_reply_mode: "MANUAL", pagination: { total: 0, page: 1, pageSize: 50, totalPages: 1 } });
    if (path === "/api/conversation/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: "retry: 10000\n\n" });
    if (path === "/api/templates" || path === "/api/order" || path === "/api/product/stock-exceptions") return send(route, []);
    if (path === "/api/inbox/actions") return send(route, { items: [], counts: { total: 0, views: { attention: 0 } } });
    if (path === "/api/order/counts") return send(route, { to_confirm: 0, to_pack: 0, booked: 0, in_transit: 0, needs_action: 0, returned: 0, delivered: 0, total: 0 });
    if (path === "/api/conversation/needs-reply-count") return send(route, { count: 0, scanned: 0, cap: 200, coverageComplete: true });
    if (path === "/api/shop/delivery/readiness") return send(route, { provider: null, ready: false, connected: false, active: false, credentials_configured: false, provider_store_id: null, provider_store_count: 0, pickup_location_configured: false, pickup_enabled: false, pickup_summary: null, provider_pickup_meta: {}, pickup_locations_count: 0, missing: ["provider_not_connected"], missing_fields: ["provider_not_connected"], status: "SETUP_INCOMPLETE", providers: [] });
    if (path === "/api/commercial/claims") return send(route, { surface: "usage-banner", locale: "en", contractVersion: "1.0.0", registryHash: `sha256:${"a".repeat(64)}`, decisions: [] });
    if (path === "/api/public/commercial-contract") return send(route, { contract_version: "1.0.0", contract_hash: `sha256:${"b".repeat(64)}` });
    if (path === "/api/dashboard/metrics" || path === "/api/dashboard/queue" || path === "/api/shop/business-info" || path === "/api/shop/ai-settings" || path === "/api/channels/meta" || path === "/api/audit") return send(route, {});
    return route.fallback();
  });
}

function violationDetails(axe: { violations: Array<{ id: string; impact?: string | null; help: string; nodes: Array<{ target: string[] }> }> }) {
  return axe.violations.map((violation) => ({ id: violation.id, impact: violation.impact ?? null, help: violation.help, targets: violation.nodes.map((node) => node.target) }));
}

async function measure(page: Page) {
  return page.evaluate(() => {
    const documentElement = document.documentElement;
    let maxRight = 0;
    let maxLeft = 0;
    const offenders: Array<{ tag: string; className: string; right: number; left: number }> = [];
    document.querySelectorAll("*").forEach((element) => {
      const rect = element.getBoundingClientRect();
      maxRight = Math.max(maxRight, rect.right - window.innerWidth);
      maxLeft = Math.max(maxLeft, -rect.left);
      const containedHorizontalScroller = element.parentElement && window.getComputedStyle(element.parentElement).overflowX.match(/auto|scroll|clip/);
      if (!containedHorizontalScroller && (rect.right > window.innerWidth + 1 || rect.left < -1)) offenders.push({ tag: element.tagName.toLowerCase(), className: typeof element.className === "string" ? element.className.slice(0, 120) : "", right: Math.round(rect.right), left: Math.round(rect.left) });
    });
    return { documentClientWidth: documentElement.clientWidth, documentScrollWidth: documentElement.scrollWidth, horizontalOverflowPx: Math.max(0, documentElement.scrollWidth - documentElement.clientWidth), maxRightOverflowPx: Math.max(0, maxRight), maxLeftOverflowPx: Math.max(0, maxLeft), offenders: offenders.slice(0, 12) };
  });
}

// Every capture records BOTH axe scopes (reviewer P0-2): full-page keeps the
// baseline's full-page numbers comparable; .em-storefront isolates the surface.
async function capture(page: Page, name: string, viewport: { width: number; height: number }, manifest: Array<Record<string, unknown>>, options: { elementSelector?: string } = {}) {
  // M12 pixel review MAJOR-1: the label must be the RENDERED viewport — apply
  // it here rather than trusting call-site setViewportSize sequences (the
  // 390 receipt/preview captures silently ran at the previous 1440 state).
  await page.setViewportSize(viewport);
  const axeFull = await new AxeBuilder({ page }).analyze();
  const axeScoped = await new AxeBuilder({ page }).include(".em-storefront").analyze();
  const overflow = await measure(page);
  // M12 §10(h) regression lock: no list element (incl. the global Sonner
  // toaster ol) may extend beyond the rendered viewport width.
  expect(overflow.offenders.filter((o: { tag: string }) => o.tag === "ol").length, `${name}: ol element exceeds viewport bounds`).toBe(0);
  const screenshot = resolve(OUT_DIR, `${name}.png`);
  if (options.elementSelector) {
    await page.locator(options.elementSelector).screenshot({ path: screenshot });
  } else {
    await page.screenshot({ path: screenshot, fullPage: true });
  }
  const report = {
    name,
    viewport,
    screenshot: `${ARTIFACT_ROOT}/${FINAL_DIR}/${name}.png`,
    screenshotMode: options.elementSelector ? "element" : "fullPage",
    axe: {
      scopes: ["full-page", ".em-storefront"],
      fullPage: { violations: axeFull.violations.length, details: violationDetails(axeFull) },
      scoped: { violations: axeScoped.violations.length, details: violationDetails(axeScoped) },
    },
    overflow,
  };
  writeFileSync(resolve(OUT_DIR, `${name}.a11y-overflow.json`), JSON.stringify(report, null, 2));
  manifest.push(report);
}

async function fillCheckoutForm(page: Page) {
  await page.fill("#buyer-name", "রহিম উদ্দিন");
  await page.fill("#buyer-phone", "01712345678");
  await page.fill("#buyer-district", "ঢাকা");
  await page.fill("#buyer-upazila", "মিরপুর");
  await page.fill("#buyer-street-address", "বাড়ি ৯, রোড ৩, মিরপুর ১০");
  await page.locator("#buyer-consent").check();
  await page.locator("#buyer-quote-confirmation").waitFor({ state: "visible", timeout: 15000 });
  await expect.poll(async () => page.locator("#buyer-quote-confirmation").isDisabled(), { timeout: 15000 }).toBe(false);
  await page.locator("#buyer-quote-confirmation").check();
}

test("M12 final-tree buyer and merchant evidence capture (all states, both axe scopes)", async ({ browser }) => {
  test.setTimeout(900_000);
  mkdirSync(OUT_DIR, { recursive: true });
  const artifacts: Array<Record<string, unknown>> = [];

  // ── Buyer: catalog + detail dialog across the full viewport matrix ──
  const browseContext = await browser.newContext({ viewport: VIEWPORTS[1], locale: "en-US" });
  await browseContext.addInitScript(() => window.localStorage.setItem("easymod_lang", "bn"));
  const browse = await browseContext.newPage();
  await setupBuyer(browse);
  for (const viewport of VIEWPORTS) {
    await browse.setViewportSize(viewport);
    await browse.goto(`/store/night-live?c=live-night&lang=bn`);
    await expect(browse.getByRole("heading", { name: "Rina Saree Boutique" })).toBeVisible();
    await capture(browse, `buyer-catalog-bn-${viewport.width}x${viewport.height}`, viewport, artifacts);
    await browse.goto(`/store/night-live?c=live-night&p=${PRODUCT_ID}&lang=bn`);
    await expect(browse.getByRole("dialog", { name: /জামদানি শাড়ি/ })).toBeVisible();
    await browse.waitForTimeout(400);
    await capture(browse, `buyer-detail-bn-${viewport.width}x${viewport.height}`, viewport, artifacts);
  }
  await browseContext.close();

  // ── Buyer funnel: cart → checkout filled → checkout error → order confirmed → receipt ──
  const funnelContext = await browser.newContext({ viewport: VIEWPORTS[1], locale: "en-US" });
  await funnelContext.addInitScript(() => window.localStorage.setItem("easymod_lang", "bn"));
  const funnel = await funnelContext.newPage();
  await setupBuyer(funnel);
  await funnel.goto("/store/night-live?c=live-night&lang=bn");
  await expect(funnel.getByRole("heading", { name: "Rina Saree Boutique" })).toBeVisible();
  await funnel.getByRole("radio", { name: /লাল/ }).click();
  await funnel.getByRole("button", { name: "কার্টে যোগ করুন" }).click();
  await expect(funnel.getByRole("heading", { name: "আপনার কার্ট" })).toBeVisible();
  await capture(funnel, "buyer-cart-bn-390x844", VIEWPORTS[1], artifacts);
  await funnel.setViewportSize(VIEWPORTS[4]);
  await capture(funnel, "buyer-cart-bn-1440x900", VIEWPORTS[4], artifacts);

  await funnel.setViewportSize(VIEWPORTS[1]);
  await fillCheckoutForm(funnel);
  await capture(funnel, "buyer-checkout-bn-390x844", VIEWPORTS[1], artifacts);
  await funnel.setViewportSize(VIEWPORTS[4]);
  await capture(funnel, "buyer-checkout-bn-1440x900", VIEWPORTS[4], artifacts);

  // Server-side checkout failure (stock) → localized alert + pending-recovery banner.
  await funnel.setViewportSize(VIEWPORTS[1]);
  const checkoutFail = async (route: Route) => route.fulfill({
    status: 409, contentType: "application/json",
    body: JSON.stringify({ success: false, error: { code: "STOCK_UNAVAILABLE", message: "sold out during live sale" } }),
  });
  await funnel.route("**/api/storefront/public/night-live/checkout", checkoutFail);
  await funnel.getByRole("button", { name: /ক্যাশ অন ডেলিভারি অর্ডার করুন/ }).click();
  await expect(funnel.getByRole("alert").filter({ hasText: /স্টক/ })).toBeVisible();
  await expect(funnel.getByRole("heading", { name: "আগের অর্ডারটি নিশ্চিত করুন" })).toBeVisible();
  await capture(funnel, "buyer-checkout-error-bn-390x844", VIEWPORTS[1], artifacts);
  await funnel.setViewportSize(VIEWPORTS[4]);
  await capture(funnel, "buyer-checkout-error-bn-1440x900", VIEWPORTS[4], artifacts);

  // Explicit start-new + re-confirm + successful checkout (mock returns no order_id).
  await funnel.setViewportSize(VIEWPORTS[1]);
  await funnel.unroute("**/api/storefront/public/night-live/checkout", checkoutFail);
  await funnel.getByRole("button", { name: "নতুন অর্ডার শুরু করুন" }).click();
  await expect.poll(async () => funnel.locator("#buyer-quote-confirmation").isDisabled(), { timeout: 15000 }).toBe(false);
  await funnel.locator("#buyer-quote-confirmation").check();
  await funnel.getByRole("button", { name: /ক্যাশ অন ডেলিভারি অর্ডার করুন/ }).click();
  await expect(funnel.getByText("অর্ডার নিশ্চিত — ORD-AB12CD34-000001")).toBeVisible();
  await capture(funnel, "buyer-order-confirmed-bn-390x844", VIEWPORTS[1], artifacts);
  await funnel.setViewportSize(VIEWPORTS[4]);
  await capture(funnel, "buyer-order-confirmed-bn-1440x900", VIEWPORTS[4], artifacts);

  await funnel.goto(`/store/night-live/receipt/${RECEIPT_TOKEN}?lang=bn`);
  await expect(funnel.getByText("ORD-AB12CD34-000001")).toBeVisible();
  await capture(funnel, "buyer-receipt-bn-390x844", VIEWPORTS[1], artifacts);
  await funnel.setViewportSize(VIEWPORTS[4]);
  await capture(funnel, "buyer-receipt-bn-1440x900", VIEWPORTS[4], artifacts);
  await funnelContext.close();

  // ── Buyer: persisted-cart staleness warning (SF-11) ──
  const staleContext = await browser.newContext({ viewport: VIEWPORTS[1], locale: "en-US" });
  await staleContext.addInitScript(() => {
    window.localStorage.setItem("easymod_lang", "bn");
    window.localStorage.setItem("em-storefront-cart:night-live", JSON.stringify({
      savedAt: Date.now(),
      items: [{ productId: "p-gone-after-live", quantity: 1 }, { productId: "11111111-1111-4111-8111-111111111111", variantId: "v-red", quantity: 1 }],
    }));
  });
  const stale = await staleContext.newPage();
  await setupBuyer(stale);
  await stale.goto("/store/night-live?c=live-night&lang=bn");
  await expect(stale.getByRole("alert").filter({ hasText: /আর অর্ডার করা যাবে না/ })).toBeVisible();
  await expect(stale.getByText("আর পাওয়া যাচ্ছে না")).toBeVisible();
  await capture(stale, "buyer-stale-cart-bn-390x844", VIEWPORTS[1], artifacts);
  await stale.setViewportSize(VIEWPORTS[4]);
  await capture(stale, "buyer-stale-cart-bn-1440x900", VIEWPORTS[4], artifacts);
  await staleContext.close();

  // ── Merchant: editor matrix, slug-confirm dialog, preview, stats ──
  const merchantContext = await browser.newContext({ viewport: VIEWPORTS[1], locale: "en-US" });
  await merchantContext.addInitScript(() => {
    window.localStorage.setItem("easymod_lang", "en");
    window.localStorage.setItem("easymod:business-setup:default:complete-dismissed", "1");
    window.localStorage.setItem("easymod:business-setup:shop-1:complete-dismissed", "1");
  });
  const merchant = await merchantContext.newPage();
  await setupMerchant(merchant);
  await merchant.goto("/storefront");
  await expect(merchant.getByRole("checkbox", { name: /Cotton shirt/ })).toBeVisible();
  for (const viewport of VIEWPORTS) {
    await merchant.setViewportSize(viewport);
    await capture(merchant, `merchant-editor-en-${viewport.width}x${viewport.height}`, viewport, artifacts);
  }

  await merchant.setViewportSize(VIEWPORTS[4]);
  await merchant.fill("#storefront-slug", "market-one-new");
  await merchant.getByRole("button", { name: "Save profile" }).click();
  await expect(merchant.getByRole("dialog", { name: "Change link name?" })).toBeVisible();
  await capture(merchant, "merchant-slug-confirm-en-1440x900", VIEWPORTS[4], artifacts);
  await merchant.setViewportSize(VIEWPORTS[1]);
  await capture(merchant, "merchant-slug-confirm-en-390x844", VIEWPORTS[1], artifacts);
  await merchant.getByRole("button", { name: "Cancel" }).click();
  await merchant.fill("#storefront-slug", "market-one");

  await expect(merchant.getByTestId("storefront-stats-row")).toBeVisible();
  await capture(merchant, "merchant-stats-en-390x844", VIEWPORTS[1], artifacts, { elementSelector: 'section[aria-labelledby="storefront-stats-heading"]' });
  await merchant.setViewportSize(VIEWPORTS[4]);
  await capture(merchant, "merchant-stats-en-1440x900", VIEWPORTS[4], artifacts, { elementSelector: 'section[aria-labelledby="storefront-stats-heading"]' });

  await merchant.getByRole("button", { name: "Preview" }).click();
  await expect(merchant.getByRole("dialog", { name: "Market One" })).toBeVisible();
  await capture(merchant, "merchant-preview-en-390x844", VIEWPORTS[1], artifacts);
  await merchant.setViewportSize(VIEWPORTS[4]);
  await capture(merchant, "merchant-preview-en-1440x900", VIEWPORTS[4], artifacts);
  await merchantContext.close();

  const baselineAvailable = BASELINE_CANDIDATES.filter((name) => existsSync(resolve(BASELINE_DIR, name)));
  const baselineMissing = BASELINE_CANDIDATES.filter((name) => !existsSync(resolve(BASELINE_DIR, name)));
  writeFileSync(resolve(OUT_DIR, "comparison-manifest.json"), JSON.stringify({
    generatedAt: new Date().toISOString(),
    finalDirectory: `${ARTIFACT_ROOT}/${FINAL_DIR}`,
    baselineDirectory: `${ARTIFACT_ROOT}/storefront-baseline-20261212`,
    axeScopes: ["full-page", ".em-storefront"],
    baselineAvailable,
    baselineMissing,
    merchantBaselineAvailable: false,
    caveats: [
      "baselineAvailable is computed with fs.existsSync against the baseline directory, not hardcoded (reviewer A3).",
      "Only 6 baseline PNGs exist; buyer-catalog-bn-1440x900 and every 320/768/1024 and all merchant baseline captures are missing, so those final states are after-only comparisons.",
      "The previous set storefront-m12-after-20261212 is SUPERSEDED: it was captured before the final receipt-contract (order_id removal) and readiness-i18n review fixes.",
      "Baseline captures ran axe full-page only; final captures record both full-page and .em-storefront scopes so baseline full-page numbers remain comparable (reviewer P0-2).",
      "Baseline checkout/order-confirmed/receipt predate the review-fix funnel (no order_id contract, no server-quote review+confirm step); pairs are honest before/after, not like-for-like UI states.",
      "All screens run on synthetic mock fixtures (fake tokens, fake phone); no real PII or tokens.",
    ],
    after: artifacts,
  }, null, 2));
});
