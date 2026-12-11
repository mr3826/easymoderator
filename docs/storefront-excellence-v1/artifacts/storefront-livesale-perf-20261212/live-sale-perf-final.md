# Live-sale perf — FINAL tree, post font-fix (idle-machine capture, 2026-12-12 late)

Regenerated `measure-live-sale-perf.mjs` run on the **final committed tree** after the
founder-mandate closure wave: M12 + review fixes **plus** the shared-surface font fix
(`index.html` `display=swap` → `display=optional`, SF-12 root cause). Raw machine data in
`live-sale-perf-final.json` (this capture, 20:07Z — supersedes the 19:36Z capture whose tail
overlapped concurrent build/test jobs); earlier captures kept as trail:
`live-sale-perf.json` (contended, display=swap) and `live-sale-perf-fontfix.json`
(first post-fix proof). The receipt token in the harness mock is a synthetic low-entropy
placeholder (`mocktoken…01`), never a credential (Gitleaks-clean by design).

## Environment

| Item | Value |
|---|---|
| Machine | Windows_NT 10.0.26300, 8 logical CPUs, dedicated single-writer session (no concurrent build/test/capture in this worktree) |
| Server | `vite preview` of `npm run build` output (`VITE_API_BASE_URL=/api`) served at `http://127.0.0.1:4291` |
| Network | CDP cellular4g: 150 ms latency, 1.6 Mbps down, 750 Kbps up |
| CPU | 4× throttle; Bengali locale; deterministic 12-product live-sale fixture |
| Trials | 3 × 390×844 + 3 × 1440×844 |
| Funnel | deep link → catalog → detail → add-to-cart → quote → COD submit → forced CHECKOUT_TOTAL_CHANGED drift (409) → re-confirm → order → direct receipt |

## Headline — the mandated fix verified on this tree

| Metric (390) | display=swap era | **display=optional (this run, 20:07Z, post-review build)** |
|---|---|---|
| Catalog-phase CLS, all 6 trials | 0.331–0.333 | **0.000 (0 shifts, 0/6)** |
| Deep-link document CLS | 0.059–0.216 | **0.000 (0/6)** |
| Detail-open / add-to-cart CLS | 0 / 0 | 0 / 0 |
| Checkout-phase CLS | ≤0.003 | **0.0482** identical in all three 390 trials (≤0.0178 at 1440) — quote→summary panel insert shifts the sticky CTA block; expected content change, inside the good band (<0.10), no catalog-phase contribution |
| fonts.ready | ≈1.5–2.7 s post-paint swap | **1.34–1.45 s — still BEFORE first SPA paint (~5 s boot)**, applied pre-render, brand font preserved |

Same 0.000 at 1440 (deep-link LCP 4 488–6 260 ms, median 4 660). The remote-font layout-shift
impact is eliminated at the shared root with a one-line, non-behavioral markup change — no
storefront component was altered for it.

## Interaction medians (390 | 1440)

- Detail open 239 | 352 ms · Add to cart 474 | 670 ms · Quote update (incl. app 500 ms debounce) 1 252 | 1 081 ms
- Drift detected 357 | 401 ms · Re-confirm → confirmed 318 | 331 ms · Checkout end-to-end (incl. 409 drift): 390 median 0.86 s (max 1.09 s) | 1440 median 0.88 s (one 1.84 s outlier trial — boot contention within the 4× throttle, not the checkout path)
- Receipt direct load LCP ≈0.9 s | 1.1 s · content-visible ≈3.1 s | ≈3.1 s

## Initial-render attribution (unchanged conclusion)

Deep-link LCP band this capture 4.5–6.3 s (median 4 848 at 390; 4 660 at 1440) — back inside
the 4.4–5.7 s band of the earlier captures; **TTFB is 5–15 ms
(localhost)** so all boot time is client-side: 2.4–4.3 s pre-hydration long-task mass per
deep-link load dominated by the app-wide **607 kB index chunk** (vendor), while the storefront
route chunk is 9.8 kB. The storefront adds no measurable first-render work of its own;
code-splitting the boot chunk is an app-wide decision deliberately NOT folded into this branch
(deferred, disclosed).

## Disclosures

- **`GET /api/auth/me` fires 7–8× per anonymous buyer session** on public `/store/...` routes —
  app-wide auth bootstrap (Auth-owned); storefront pages add zero auth calls of their own.
  Handoff spec, not fixed here (Auth mission not reopened).
- **Global error-toast double-reporting removed on buyer pages (SF-20, post-review build):**
  the app-wide Sonner error toaster used to echo the deliberate 409 quote-drift (serious
  full-page color-contrast finding — portal toasts escape the scoped gate). All 9 buyer
  storefront API calls now set the client's `__skipGlobalErrorToast` escape hatch; inline
  banners are the only buyer-facing error surface. Re-captured checkout + checkout-error 390
  sidecars: **0 violations both scopes**. Earlier captures in this dir predate the fix and
  keep the disclosure honestly as history.
- This final capture runs on the **post-pixel-review build** (leading-৳ money format, toast
  suppression, cart-count honesty fix).
- **Mock latency**: `page.route` fulfil bypasses network emulation — API responses are instant;
  static assets see the 4G profile. Absolute load times are pessimistic for network, optimistic
  for API latency vs production. Mock browser timings do NOT establish production capacity —
  see the real-backend burst lane receipt (docs 03, SF-19).
- 409 drift is forced by fixture design (checkoutAttempts=2 in every trial — the re-confirm UX
  path under measurement).
- Headless Chromium on Windows; real Android / Facebook in-app field check remains open for
  founder UAT.
