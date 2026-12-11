# Live-sale storefront performance measurement — 2026-12-12

Workload evidence for SF-12 / D11: real storefront **load + interaction timings** under the
public-funnel-v4 profile, complementing the chunk-size-only baseline recorded earlier in
`03-verification-evidence.md`. This is observed data — **no pass/fail thresholds are applied
against the landing-page targets**; the funnel runs through the mock/E2E harness, not a real network.

## Profile (reused from `scripts/measure-public-funnel-v4-perf.mjs`, not re-invented)

- Viewports **390×844** (isMobile, hasTouch) and **1440×844**, deviceScaleFactor 1
- CDP `Network.emulateNetworkConditions`: 150 ms latency, 1.6 Mbps ↓, 750 Kbps ↑, `cellular4g`
- CDP `Emulation.setCPUThrottlingRate` **4×**
- LCP (+element tag), CLS (no-recent-input), long tasks, paint timings, TTFB, DCL, load,
  resource count/bytes/top-5, console errors — same `addInitScript` observers as v4, extended with
  per-phase long-task snapshots
- Chromium via Playwright, headless; fresh browser context per trial (clean storage)

## Harness

- **Production build** served by `vite preview` (same frontend mock/E2E harness mode as
  `tests/e2e/storefront-m12-evidence.spec.ts`: every `/api/**` storefront endpoint fulfilled by
  Playwright route handlers; unmocked API fails closed with 501)
- Deterministic **12-product live-sale fixture** (Bangla names/descriptions, two color variants
  each, one sold-out variant on 4 products), campaign **`night-live-1203`**
- Deep link: `/store/night-live?lang=bn&c=night-live-1203&p=<uuid>` (product #7) — M12 auto-opens
  its detail dialog
- Funnel per trial: deep-link first paint → 2nd nav (catalog grid) → detail open → variant select →
  add-to-cart → delivery fields → address-driven **quote update** → submit → deterministic
  **CHECKOUT_TOTAL_CHANGED drift (+৳50)** → re-confirm → **order confirmed** → **receipt page load**
- All waits are role/label/id-selector auto-waits (`expect`/`waitFor`); no arbitrary sleeps
- Mock checkout enforces the same invariant as the server: 201 only when `expected_total` matches
  the drifted quote total; all trials recorded exactly 2 checkout attempts (drift then commit)

## Commands (reproducible)

```powershell
# from D:\easymod\_wt-storefront-m12-20261212\EasyMod-frontend
$env:VITE_API_BASE_URL = '/api'
npm run build                                            # ✓ built in 1m 12s
npx vite preview --host 127.0.0.1 --port 4286 --strictPort
node ..\docs\storefront-excellence-v1\artifacts\storefront-livesale-perf-20261212\measure-live-sale-perf.mjs
# (run from EasyMod-frontend so @playwright/test resolves; LIVE_PERF_TRIALS/LIVE_PERF_BASE_URL overridable)
```

Machine: Windows 11 host, Chromium via Playwright 1.58, Node 25.6.1. Captured 2026-12-12 ≈13:32–13:35 UTC.

## Observed results — medians over 3 trials (min–max spread)

### Campaign deep-link first paint (`/store/night-live?lang=bn&c=night-live-1203&p=<uuid>`, 372 KB / 26 requests)

| Metric | 390 (mobile) | 1440 (desktop) |
|---|---|---|
| LCP | **5 912 ms** (5 096–8 684) | **5 052 ms** (4 880–5 392) |
| FCP | 3 868 ms (3 512–7 268) | 3 384 ms (3 380–3 448) |
| TTFB (navigation) | 12 ms (11–348) | 11 ms (7–14) |
| CLS | **0.216** (0.185–0.261) | **0.011** (0.011–0.011) |
| Long tasks (total) | 3 402 ms (2 939–4 162) | 3 011 ms (2 733–3 101) |
| Store h1 visible (wall) | 8 217 ms (7 075–8 869) | 6 850 ms (6 707–7 208) |
| Deep-link dialog visible (wall, from goto) | 8 234 ms (7 093–9 453) | 6 868 ms (6 726–7 230) |

LCP element: `<p>` (store description / campaign line) at 390 in all trials; mixed `<H1>`/`<P>` at 1440.
All 6 navigations returned HTTP 200.

### Interaction timings (catalog session, CPU-throttled JS work; wall ms)

| Step | 390 | 1440 |
|---|---|---|
| Product detail open (click → dialog) | 347 (323–391) | 369 (294–385) |
| Add to cart (click → cart section shown) | 496 (481–622) | 610 (540–714) |
| Quote update (last address field → complete-address server total on screen; includes the app's own 500 ms debounce) | 1 438 (1 325–1 548) | 1 383 (1 358–1 475) |
| Checkout submit → drift notice (409 → re-quoted total) | 519 (477–590) | 326 (320–335) |
| Re-confirm → order confirmed | 367 (309–396) | 284 (279–370) |
| Checkout end-to-end (first submit → confirmed screen) | 1 151 (1 047–1 201) | 849 (775–868) |

### Receipt page load (direct document load, assets warm from same-session catalog nav)

| Metric | 390 | 1440 |
|---|---|---|
| LCP | 1 268 ms (1 116–1 392) | 1 068 ms (856–1 116) |
| FCP | 1 024 ms (896–1 056) | 856 ms (684–872) |
| TTFB | 7 ms (7–8) | 6 ms (4–7) |
| CLS | 0.0019–0.0029 | 0.0013 |
| Order number visible (wall) | 3 085 ms (2 991–3 204) | 2 873 ms (2 709–2 962) |

Per-run detail (all six trials, every raw field): `live-sale-perf.json`.
Measurement script kept with the artifact: `measure-live-sale-perf.mjs`.

## Observations (data only — no thresholds applied)

- Under this profile the storefront is **transfer- and main-thread-bound on first paint**
  (~5–6 s LCP): the initial document pulls ~372 KB gzipped across 26 requests and ~3 s of long
  tasks before hydration finishes. Interaction work after hydration is small (all ≤ ~0.7 s except
  the quote step, which is dominated by the app's deliberate 500 ms re-quote debounce).
- **CLS is viewport-dependent**: ~0.19–0.26 on 390 vs ~0.01 on 1440 during the same render —
  the mobile header/campaign region shifts more as async content lands. Cause not attributed in
  this run; flagging it as the largest observed regression-risk signal for follow-up.
- Receipt page (token URL, tiny DOM) paints in ~1 s LCP with negligible CLS.
- 390 trial 1 is an outlier (LCP 8 684 ms, nav TTFB 348 ms): it absorbed the first request against
  the freshly started preview server while concurrent backend Jest workers were running on this host.

## Caveats — read alongside the numbers

1. **Mock harness, not real network.** Storefront API responses are fulfilled by Playwright route
   handlers at the protocol boundary — they bypass the CDP network emulation and carry ~0 ms
   server time. TTFB/latency here reflect localhost static-asset delivery only; real-world API
   latency (and the reconfirm round-trip timing) will be **worse than measured**. The 4G profile
   does apply to every JS/CSS/font asset fetched from `vite preview`.
2. **Desktop machine, headless Chromium, 4× CPU throttle** — a proxy for a mid-range phone, not a
   device measurement. Field data (CrUX/real devices) was not available at capture time.
3. **Machine noise**: a concurrent backend test suite (7 Jest workers) ran on this host during
   capture; the deep-link numbers above carry that contention. Spread is reported per metric
   instead of hiding it.
4. Interaction timings are Node-side wall-clock around auto-waited selector transitions and include
   Playwright overhead; they bound responsiveness from above.
5. Receipt timings assume a warm asset cache from the same-session catalog navigation (a buyer
   arriving straight from Messenger would pay the full cold-transfer cost).
6. 8 console errors per trial are harness artifacts, not app faults: 7 × 501 from the intentionally
   unmocked `/api/auth/me` shell probe and 1 × 409 from the deliberate drift reconfirm test.

## Relationship to the previous SF-12 claim

This replaces the earlier "no live-load measurement taken; chunk sizes only" note in
`03-verification-evidence.md` § Performance baseline. For reference, the chunk sizes of **this**
build (all M12 follow-ups included): StorefrontBuyer 56.04 kB raw / **15.03 kB gzip**,
StorefrontManager 34.34 / 8.39 kB, StorefrontReceiptPage 9.59 / 3.38 kB, storefrontUtils
9.66 / 3.38 kB. The previously recorded 9.83 kB buyer figure predates the review follow-ups;
no new dependency was added either way.
