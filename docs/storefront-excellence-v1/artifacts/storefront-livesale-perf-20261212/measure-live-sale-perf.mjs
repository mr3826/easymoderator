import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import os from "node:os";
import { chromium } from "@playwright/test";

const BASE = process.env.LIVE_PERF_BASE_URL || "http://127.0.0.1:4286";
const OUT = resolve(process.cwd(), "..", "docs", "storefront-excellence-v1", "artifacts", "storefront-livesale-perf-20261212", process.env.LIVE_PERF_OUT_FILE || "live-sale-perf.json");
const SLUG = "night-live";
const CAMPAIGN = "night-live-1203";
const TRIALS = Number(process.env.LIVE_PERF_TRIALS || 3);
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1440, height: 844 },
];

// Deterministic 12-product live-sale fixture (ids are hex UUID-shaped to match readProductDeepLink).
const NAMES = [
  ["Jamdani Saree", "জামদানি শাড়ি", "Handloom jamdani with gold buti", "হাতে বোনা সোনালি বুটি জামদানি", 3200],
  ["Half Saree Set", "হাফ শাড়ি সেট", "Blouse and patlicloth included", "ব্লাউজ ও প্যাটলিক্লথ সহ", 1450],
  ["Cotton Three Piece", "কটন থ্রি পিস", "Block-print cotton three piece", "ব্লক প্রিন্ট কটন থ্রি পিস", 1190],
  ["Katan Saree", "কাতান শাড়ি", "Soft silk katan saree", "নরম সিল্ক কাতান শাড়ি", 2450],
  ["Lehenga Choli", "লেহেঙ্গা চোলি", "Embroidered lehenga set", "এমব্রয়ডারি লেহেঙ্গা সেট", 4300],
  ["Off-Shoulder Top", "অফ-শোল্ড টপ", "Comfy daily wear top", "দৈনন্দিন আরামদায়ক টপ", 690],
  ["Silk Saree", "সিল্ক শাড়ি", "Tussar silk with zari border", "জরি বর্ডার তুসার সিল্ক", 3800],
  ["Khadi Saree", "খাদি শাড়ি", "Handspun khadi, breathable", "হাতে কাটা খাদি, আরামদায়ক", 1750],
  ["Brocade Saree", "ব্রকেড শাড়ি", "Heavy brocade for weddings", "বিয়ের ভারী ব্রকেড", 5200],
  ["Kurti Pant Set", "কুরতি প্যান্ট সেট", "Everyday two-piece kurti set", "প্রতিদিনের টু-পিস কুরতি", 850],
  ["Muslin Saree", "মসলিন শাড়ি", "Fine-count muslin drape", "সূক্ষ্ম মসলিন বসন", 4800],
  ["Paithani Saree", "পাইটানি শাড়ি", "Peacock-pallu paithani", "ময়ূর পাল্লুর পাইটানি", 3600],
];
const COLORS = [["লাল", "red"], ["নীল", "blue"], ["সবুজ", "green"], ["বেগুনি", "violet"], ["গোলাপি", "pink"], ["কমলা", "orange"]];
const hex2 = (n) => n.toString(16).padStart(2, "0");
const PRODUCTS = NAMES.map(([name, nameBn, description, descriptionBn, price], index) => {
  const i = index + 1;
  const colorA = COLORS[index % COLORS.length];
  const colorB = COLORS[(index + 2) % COLORS.length];
  return {
    id: `d0a10000-${hex2(i)}00-40${hex2(i)}-80${hex2(i)}-0000000000${hex2(i)}`,
    name,
    name_bn: nameBn,
    description,
    description_bn: descriptionBn,
    price,
    image_url: null,
    images: [],
    available: null,
    variants: [
      { id: `v-a-${i}`, option_name: "রং", option_value: colorA[0], price, available: true },
      { id: `v-b-${i}`, option_name: "রং", option_value: colorB[0], price: price + 200, available: index % 3 !== 1 },
    ],
  };
});
const DEEP_LINK_ID = PRODUCTS[6].id; // #7 (index 6) — Tussar silk silk saree
const CLICKED_ID = PRODUCTS[3].id; // #4 katan saree, price 2450, first variant available
const CLICKED_PRICE = PRODUCTS[3].variants[0].price;
const DELIVERY_FEE = 60;
const DRIFT_DELTA = 50;
// Synthetic mock-only receipt token: low-entropy repeating placeholder (Gitleaks
// generic-api-key clean), not a credential, never issued by the server
// (still satisfies /^[A-Za-z0-9_-]{32,64}$/ for the mock flow).
const RECEIPT_TOKEN = "mocktokenmocktokenmocktokenmocktoken01";
const ORDER_NUMBER = "ORD-PERF12AB-000001";
const RECEIPT_PATH = `/store/${SLUG}/receipt/${RECEIPT_TOKEN}`;

const STORE = {
  slug: SLUG,
  title: "Rina Saree Boutique",
  description: "Live sale",
  logo_url: null,
  settings: { delivery_fee: null, delivery_fee_mode: "merchant_zones", delivery_note: "ডেলিভারি ২-৩ দিন" },
};

const money = (value) => new Intl.NumberFormat("bn-BD", { style: "currency", currency: "BDT", maximumFractionDigits: 2 }).format(value);
const json = (data) => ({ success: true, data });
const send = (route, data, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });

function quoteFor(itemsPayload, drift) {
  const items = Array.isArray(itemsPayload?.items) ? itemsPayload.items : [];
  const address = itemsPayload?.delivery_address || {};
  const addressComplete = Boolean(address.district && address.upazila && address.street_address);
  let subtotal = 0;
  const lines = [];
  for (const item of items) {
    const product = PRODUCTS.find((entry) => entry.id === item.product_id);
    if (!product) continue;
    const variant = item.variant_id ? product.variants.find((entry) => entry.id === item.variant_id) : undefined;
    const unit = variant ? Number(variant.price) : Number(product.price);
    subtotal += unit * (Number(item.quantity) || 1);
    lines.push({
      product_id: product.id, variant_id: variant?.id ?? null, name: product.name, name_bn: product.name_bn,
      option_name: variant?.option_name ?? null, option_value: variant?.option_value ?? null,
      quantity: Number(item.quantity) || 1, unit_price: unit, line_total: unit * (Number(item.quantity) || 1), available: true,
    });
  }
  const fee = (addressComplete ? DELIVERY_FEE : 90) + (drift ? DRIFT_DELTA : 0);
  return { items: lines, subtotal, delivery_fee: fee, delivery_zone: addressComplete ? "inside_dhaka" : "outside_dhaka", delivery_source: "zone", total: subtotal + fee, currency: "BDT" };
}

function receiptView() {
  const product = PRODUCTS[3];
  const unit = product.variants[0].price;
  const line = { name: product.name, name_bn: product.name_bn, option_name: "রং", option_value: product.variants[0].option_value, quantity: 1, unit_price: unit, line_total: unit };
  return {
    order_number: ORDER_NUMBER, placed_at: "2026-12-12T13:00:00.000Z", order_status: "confirmed", payment_status: "unpaid",
    payment_method: "COD", fulfillment_status: "unfulfilled", store_title: STORE.title, items: [line],
    subtotal: unit, delivery_fee: DELIVERY_FEE + DRIFT_DELTA, total: unit + DELIVERY_FEE + DRIFT_DELTA, currency: "BDT",
    assistance: { available: true, mme_url: "https://m.me/1120001", page_name: STORE.title },
  };
}

async function setupMocks(page, state, unexpected) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const method = request.method();
    const pathName = new URL(request.url()).pathname;
    if (!pathName.startsWith("/api/")) return route.fallback();
    if (pathName === "/api/csrf" && method === "GET") return send(route, json({ csrfToken: "live-perf-csrf" }));
    if (pathName === `/api/storefront/public/${SLUG}` && method === "GET") return send(route, json(STORE));
    if (pathName === `/api/storefront/public/${SLUG}/products` && method === "GET") return send(route, json(PRODUCTS));
    if (pathName === `/api/storefront/public/${SLUG}/handoff` && method === "GET") return send(route, json({ available: true, mme_url: "https://m.me/1120001", page_name: STORE.title }));
    if (pathName === `/api/storefront/public/${SLUG}/quote` && method === "POST") return send(route, json(quoteFor(safeJson(request.postData()), state.drift)));
    if (pathName === `/api/storefront/public/${SLUG}/events` && method === "POST") return send(route, json({ recorded: true }), 202);
    if (pathName === `/api/storefront/public/${SLUG}/checkout` && method === "POST") {
      state.checkoutAttempts += 1;
      const payload = safeJson(request.postData());
      const computed = quoteFor(payload, state.drift).total;
      if (!state.drift && state.checkoutAttempts === 1) {
        state.drift = true;
        return send(route, { success: false, code: "CHECKOUT_TOTAL_CHANGED", message: "Prices changed. Confirm the updated total." }, 409);
      }
      if (payload.expected_total !== computed) {
        return send(route, { success: false, code: "CHECKOUT_TOTAL_CHANGED", message: "Prices changed. Confirm the updated total." }, 409);
      }
      return send(route, json({
        order_number: ORDER_NUMBER, total: computed, payment_status: "unpaid", order_status: "confirmed",
        payment_method: "COD", receipt_token: RECEIPT_TOKEN, receipt_path: RECEIPT_PATH, summary: quoteFor(payload, state.drift),
      }), 201);
    }
    if (pathName === `/api/storefront/public/receipt/${RECEIPT_TOKEN}` && method === "GET") return send(route, json(receiptView()));
    unexpected.push(`${method} ${pathName}`);
    return send(route, { success: false, error: `Unmocked live-sale perf request: ${method} ${pathName}` }, 501);
  });
}

const safeJson = (text) => { try { return JSON.parse(text || "{}"); } catch { return {}; } };

async function applyProfile(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 150,
    downloadThroughput: (1.6 * 1024 * 1024) / 8,
    uploadThroughput: (750 * 1024) / 8,
    connectionType: "cellular4g",
  });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
}

const VITALS_INIT = () => {
  window.__lsPerf = { lcp: null, lcpTag: "", cls: 0, longTasks: [], shifts: [], fontsReadyAt: null, fontResourceEndMs: null };
  const describe = (node) => {
    if (!node) return "unknown";
    if (node.nodeType === 3) { const parent = node.parentElement; return `${parent ? describe(parent) : "text"}>#text`; }
    if (node.nodeType !== 1) return String(node.nodeName || "unknown").toLowerCase();
    let sel = String(node.tagName || "el").toLowerCase();
    if (node.id) sel += `#${node.id}`;
    else if (typeof node.className === "string" && node.className.trim()) sel += `.${node.className.trim().split(/\s+/).slice(0, 2).join(".")}`;
    return sel;
  };
  new PerformanceObserver((entries) => {
    for (const entry of entries.getEntries()) {
      window.__lsPerf.lcp = entry.startTime;
      window.__lsPerf.lcpTag = entry.element?.tagName || "";
    }
  }).observe({ type: "largest-contentful-paint", buffered: true });
  new PerformanceObserver((entries) => {
    for (const entry of entries.getEntries()) window.__lsPerf.longTasks.push({ startTime: entry.startTime, duration: entry.duration });
  }).observe({ type: "longtask", buffered: true });
  new PerformanceObserver((entries) => {
    for (const entry of entries.getEntries()) {
      if (entry.hadRecentInput) continue;
      window.__lsPerf.cls += entry.value;
      window.__lsPerf.shifts.push({
        value: Number(entry.value.toFixed(4)),
        startTimeMs: Math.round(entry.startTime),
        sources: (entry.sources || []).slice(0, 6).map((src) => ({ selector: describe(src.node), value: Number((src.value || 0).toFixed(4)) })),
      });
    }
  }).observe({ type: "layout-shift", buffered: true });
  document.fonts.ready.then(() => { window.__lsPerf.fontsReadyAt = Math.round(performance.now()); });
};

async function drainShifts(page) {
  return page.evaluate(() => {
    const shifts = window.__lsPerf.shifts.slice();
    window.__lsPerf.shifts = [];
    return {
      clsSum: Number(shifts.reduce((a, s) => a + s.value, 0).toFixed(4)),
      fontsReadyAtMs: window.__lsPerf.fontsReadyAt,
      shifts,
    };
  });
}

async function readVitals(page) {
  return page.evaluate(() => {
    const navigation = performance.getEntriesByType("navigation")[0];
    const resources = performance.getEntriesByType("resource");
    const paints = performance.getEntriesByType("paint");
    const lt = window.__lsPerf.longTasks;
    const fontEntries = resources.filter((entry) => /fonts\.(googleapis|gstatic)\.com/.test(entry.name));
    return {
      lcpMs: window.__lsPerf.lcp,
      lcpTag: window.__lsPerf.lcpTag,
      cls: Number(window.__lsPerf.cls.toFixed(4)),
      shifts: window.__lsPerf.shifts.slice(0, 30).map((shift) => ({ ...shift, sources: shift.sources.map((s) => `${s.selector} (${s.value})`) })),
      fontsReadyAtMs: window.__lsPerf.fontsReadyAt,
      fontResourceCount: fontEntries.length,
      fontResourceMaxEndMs: fontEntries.length ? Math.round(Math.max(...fontEntries.map((entry) => entry.responseEnd))) : null,
      paintTimingsMs: Object.fromEntries(paints.map((entry) => [entry.name, Math.round(entry.startTime)])),
      ttfbMs: Math.round(navigation.responseStart),
      domContentLoadedMs: Math.round(navigation.domContentLoadedEventEnd),
      loadMs: Math.round(navigation.loadEventEnd),
      resourceCount: resources.length,
      resourceTransferBytes: resources.reduce((sum, r) => sum + r.transferSize, 0),
      largestResources: resources.slice().sort((a, b) => b.transferSize - a.transferSize).slice(0, 5)
        .map((r) => ({ url: new URL(r.name).pathname, transferBytes: r.transferSize, durationMs: Math.round(r.duration) })),
      longTaskCount: lt.length,
      longTaskTotalMs: Math.round(lt.reduce((sum, e) => sum + e.duration, 0)),
    };
  });
}

const now = () => Date.now();

async function runTrial(browser, viewportWidth, trial) {
  const mobile = viewportWidth <= 390;
  const context = await browser.newContext({
    viewport: { width: viewportWidth, height: 844 },
    deviceScaleFactor: 1,
    isMobile: mobile,
    hasTouch: mobile,
    locale: "en-US",
  });
  await context.addInitScript(VITALS_INIT);
  await context.addInitScript(() => window.localStorage.setItem("easymod_lang", "bn"));
  const page = await context.newPage();
  page.setDefaultTimeout(120_000);
  await applyProfile(context, page);
  const unexpected = [];
  const consoleErrors = [];
  page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push({ phase: "catalog", text: msg.text().slice(0, 200) }); });
  page.on("pageerror", (err) => consoleErrors.push({ phase: "page", text: String(err).slice(0, 200) }));
  const state = { drift: false, checkoutAttempts: 0 };
  await setupMocks(page, state, unexpected);

  const out = { trial, viewportWidth, mobileEmulation: mobile };

  // Phase A — campaign deep link first paint.
  const deepUrl = `${BASE}/store/${SLUG}?lang=bn&c=${CAMPAIGN}&p=${DEEP_LINK_ID}`;
  let t0 = now();
  const deepResp = await page.goto(deepUrl, { waitUntil: "networkidle" });
  const storeH1 = page.getByRole("heading", { name: STORE.title });
  await storeH1.waitFor();
  out.storeHeadingVisibleMs = now() - t0;
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("heading", { name: PRODUCTS[6].name_bn }).waitFor();
  out.deepLinkDialogOpenMs = now() - t0;
  out.httpStatus = deepResp?.status() ?? null;
  out.deepLink = await readVitals(page);
  out.deepLink.url = `/store/${SLUG}?lang=bn&c=${CAMPAIGN}&p=<uuid>`;

  // Phase B — product detail open (fresh catalog nav, click a different product card).
  t0 = now();
  await page.goto(`${BASE}/store/${SLUG}?lang=bn&c=${CAMPAIGN}`, { waitUntil: "networkidle" });
  await storeH1.waitFor();
  out.catalogHeadingVisibleMs = now() - t0;
  const card = page.locator(`#product-${CLICKED_ID}`);
  await card.waitFor();
  out.catalogGridReadyMs = now() - t0;
  out.catalogPhaseShifts = await drainShifts(page);
  const detailBtn = card.getByRole("button", { name: /বিস্তারিত দেখুন/ });
  t0 = now();
  await detailBtn.click();
  const detailDialog = page.getByRole("dialog");
  await detailDialog.getByRole("heading", { name: PRODUCTS[3].name_bn }).waitFor();
  out.detailOpenMs = now() - t0;
  out.detailPhaseShifts = await drainShifts(page);

  // Phase C — variant select + add to cart (cart section appears).
  const variantButton = detailDialog.getByRole("radio", { name: new RegExp(`^রং: ${PRODUCTS[3].variants[0].option_value}`) });
  await variantButton.click();
  t0 = now();
  await detailDialog.getByRole("button", { name: /কার্টে যোগ করুন/ }).click();
  await page.locator("#storefront-cart-heading").waitFor();
  out.addToCartMs = now() - t0;
  out.addToCartPhaseShifts = await drainShifts(page);
  await detailDialog.getByRole("button", { name: /বিস্তারিত বন্ধ করুন/ }).click();

  // Phase D — fill delivery details; quote update timing from last field fill to confirmed total.
  await page.getByLabel(/আপনার নাম/).fill("Rina PerfTester");
  await page.getByLabel(/ফোন নম্বর/).fill("01712345678");
  await page.getByLabel(/^জেলা/).fill("Dhaka");
  await page.getByLabel(/এলাকা \/ থানা/).fill("Mirpur");
  const expectedQuoteTotal = CLICKED_PRICE + DELIVERY_FEE;
  t0 = now();
  await page.getByLabel(/বিস্তারিত ঠিকানা/).fill("House 9, Road 3, Mirpur 10");
  // inside_dhaka zone only appears once the server quote for the COMPLETE address resolves —
  // earlier (incomplete-address) rounds render outside_dhaka, so this is the true final-round signal.
  await page.getByText(/ঢাকার ভেতরে/).first().waitFor();
  const confirmationBox = page.locator("#buyer-quote-confirmation");
  await confirmationBox.waitFor({ state: "attached" });
  await confirmationBox.evaluate((el) => {
    if (el.disabled) return new Promise((res) => {
      const obs = new MutationObserver(() => { if (!el.disabled) { obs.disconnect(); res(); } });
      obs.observe(el, { attributes: true, attributeFilter: ["disabled"] });
    });
  });
  out.quoteUpdateMs = now() - t0;

  await page.locator("#buyer-consent").check();

  // Phase E — submit → CHECKOUT_TOTAL_CHANGED drift → reconfirm → order confirmed.
  await confirmationBox.check();
  t0 = now();
  await page.getByRole("button", { name: /^ক্যাশ অন ডেলিভারি অর্ডার করুন/ }).click();
  const reconfirmNote = page.getByText(/চাইলে এই বাটনে/);
  await reconfirmNote.waitFor();
  out.driftDetectedMs = now() - t0;
  // The "confirm again" announcement only lands after the post-409 refetched quote resolves;
  // waiting on it prevents re-confirming against the pre-drift total.
  await page.locator("#storefront-quote-status").filter({ hasText: /আবার নিশ্চিত করুন/ }).waitFor();
  await confirmationBox.evaluate((el) => {
    if (el.disabled) return new Promise((res) => {
      const obs = new MutationObserver(() => { if (!el.disabled) { obs.disconnect(); res(); } });
      obs.observe(el, { attributes: true, attributeFilter: ["disabled"] });
    });
  });
  // Re-checking the total-confirmation checkbox itself clears the needsReconfirm flag
  // (confirmDisplayedQuote -> setNeedsReconfirm(false)), so the submit button returns to
  // its standard "ক্যাশ অন ডেলিভারি অর্ডার করুন" label carrying the drifted total.
  await confirmationBox.check();
  const t1 = now();
  await page.getByRole("button", { name: /^ক্যাশ অন ডেলিভারি অর্ডার করুন/ }).click();
  const orderHeading = page.locator("#storefront-order-heading");
  await orderHeading.getByText(ORDER_NUMBER).waitFor().catch(() => orderHeading.waitFor());
  await page.getByText(ORDER_NUMBER).first().waitFor();
  out.reconfirmToConfirmedMs = now() - t1;
  out.checkoutEndToEndMs = now() - t0;
  out.catalogFinalCls = (await readVitals(page)).cls;
  out.checkoutPhaseShifts = await drainShifts(page);

  // Phase F — receipt page load (direct document load at the token URL).
  t0 = now();
  const receiptResp = await page.goto(`${BASE}${RECEIPT_PATH}?lang=bn`, { waitUntil: "networkidle" });
  await page.getByText(ORDER_NUMBER).first().waitFor();
  out.receipt = await readVitals(page);
  out.receipt.contentVisibleMs = now() - t0;
  out.receipt.httpStatus = receiptResp?.status() ?? null;
  out.receipt.url = `/store/${SLUG}/receipt/<token>?lang=bn`;

  out.consoleErrors = consoleErrors;
  out.unexpectedApiRequests = unexpected;
  out.checkoutAttempts = state.checkoutAttempts;
  await context.close();
  return out;
}

const median = (xs) => { const s = xs.slice().sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const summarize = (runs, pick) => {
  const values = runs.map(pick).filter((v) => typeof v === "number" && Number.isFinite(v));
  if (!values.length) return null;
  return { n: values.length, values, median: median(values), min: Math.min(...values), max: Math.max(...values), spread: Math.max(...values) - Math.min(...values) };
};

const browser = await chromium.launch({ headless: true });
const runs = [];
for (const viewport of VIEWPORTS) {
  for (let trial = 1; trial <= TRIALS; trial += 1) {
    process.stdout.write(`viewport=${viewport.width} trial=${trial} start=${new Date().toISOString()}\n`);
    runs.push(await runTrial(browser, viewport.width, trial));
  }
}
await browser.close();

const byViewport = {};
for (const viewport of VIEWPORTS) {
  const subset = runs.filter((r) => r.viewportWidth === viewport.width);
  byViewport[viewport.width] = {
    trials: subset.length,
    deepLinkLcpMs: summarize(subset, (r) => r.deepLink.lcpMs),
    deepLinkFcpMs: summarize(subset, (r) => r.deepLink.paintTimingsMs?.["first-contentful-paint"]),
    deepLinkTtfbMs: summarize(subset, (r) => r.deepLink.ttfbMs),
    deepLinkCls: summarize(subset, (r) => r.deepLink.cls),
    deepLinkLongTasks: summarize(subset, (r) => r.deepLink.longTaskTotalMs),
    deepLinkResourceBytes: summarize(subset, (r) => r.deepLink.resourceTransferBytes),
    detailOpenMs: summarize(subset, (r) => r.detailOpenMs),
    addToCartMs: summarize(subset, (r) => r.addToCartMs),
    quoteUpdateMs: summarize(subset, (r) => r.quoteUpdateMs),
    driftDetectedMs: summarize(subset, (r) => r.driftDetectedMs),
    reconfirmToConfirmedMs: summarize(subset, (r) => r.reconfirmToConfirmedMs),
    checkoutEndToEndMs: summarize(subset, (r) => r.checkoutEndToEndMs),
    receiptLcpMs: summarize(subset, (r) => r.receipt.lcpMs),
    receiptFcpMs: summarize(subset, (r) => r.receipt.paintTimingsMs?.["first-contentful-paint"]),
    receiptTtfbMs: summarize(subset, (r) => r.receipt.ttfbMs),
    receiptContentVisibleMs: summarize(subset, (r) => r.receipt.contentVisibleMs),
    catalogPhaseShiftCls: summarize(subset, (r) => r.catalogPhaseShifts?.clsSum),
    detailPhaseShiftCls: summarize(subset, (r) => r.detailPhaseShifts?.clsSum),
    addToCartPhaseShiftCls: summarize(subset, (r) => r.addToCartPhaseShifts?.clsSum),
    checkoutPhaseShiftCls: summarize(subset, (r) => r.checkoutPhaseShifts?.clsSum),
  };
}

const shiftSources = {};
const collectSources = (bucket, shifts) => {
  for (const shift of shifts ?? []) {
    for (const src of shift.sources ?? []) {
      const sel = typeof src === "string" ? src.split(" (")[0] : src.selector;
      const val = typeof src === "string" ? Number(src.match(/\(([\d.]+)\)$/)?.[1] ?? 0) : src.value;
      bucket[sel] = Number(((bucket[sel] ?? 0) + val).toFixed(4));
    }
  }
};
for (const viewport of VIEWPORTS) {
  const bucket = {};
  for (const r of runs.filter((run) => run.viewportWidth === viewport.width)) {
    collectSources(bucket, r.deepLink?.shifts);
    collectSources(bucket, r.catalogPhaseShifts?.shifts);
    collectSources(bucket, r.detailPhaseShifts?.shifts);
    collectSources(bucket, r.addToCartPhaseShifts?.shifts);
    collectSources(bucket, r.checkoutPhaseShifts?.shifts);
  }
  shiftSources[viewport.width] = Object.fromEntries(Object.entries(bucket).sort((a, b) => b[1] - a[1]).slice(0, 10));
}

const report = {
  measuredAt: new Date().toISOString(),
  subject: "M12 live-sale storefront workload (production bundle + mock API harness)",
  baseUrl: BASE,
  environment: {
    browser: "Chromium via Playwright (headless)",
    network: "CDP emulateNetworkConditions: 150 ms latency, 1.6 Mbps down, 750 Kbps up, cellular4g",
    cpuThrottleRate: 4,
    viewports: VIEWPORTS.map((v) => `${v.width}x844`),
    mockHarness: "page.route fulfills all /api/** storefront endpoints instantly (Playwright route fulfil bypasses CDP network emulation); static assets/JS/CSS from vite preview DO see the 4G profile",
    server: "vite preview (npm run build output, VITE_API_BASE_URL=/api), production code-split bundle",
    fieldData: false,
    machine: { cpus: os.availableParallelism(), platform: `${os.type()} ${os.release()}`, note: process.env.LIVE_PERF_MACHINE_NOTE || "machine load not declared" },
  },
  fixture: {
    store: STORE.title,
    products: PRODUCTS.length,
    deepLinkProduct: DEEP_LINK_ID,
    interactionProduct: { id: CLICKED_ID, name: PRODUCTS[3].name, variantPrice: CLICKED_PRICE },
    checkout: "COD single item; quote = price + 60 delivery; mock drifts +50 once (CHECKOUT_TOTAL_CHANGED) to exercise the reconfirm path",
    campaigns: [CAMPAIGN],
  },
  totals: {
    expectedQuoteTotal: CLICKED_PRICE + DELIVERY_FEE,
    expectedConfirmedTotal: CLICKED_PRICE + DELIVERY_FEE + DRIFT_DELTA,
  },
  runs,
  medians: byViewport,
  clsAttribution: {
    note: "layout-shift sources aggregated across catalog+detail+cart+checkout phase drains; per-phase clsSum isolates when shifts happen",
    topSourcesByViewport: shiftSources,
  },
};
mkdirSync(resolve(OUT, ".."), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`written ${OUT}\n`);
