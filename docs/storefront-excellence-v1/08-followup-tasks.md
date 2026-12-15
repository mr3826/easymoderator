# M12 — Scoped Follow-up Tasks (post-deployment residuals)

Source: [07-deployment-receipt.md](07-deployment-receipt.md) residual disclosures +
[02-findings-register.md](02-findings-register.md) deferral rows. These are **tasks, not
work-in-progress**: nothing here is implemented in the M12 window, and none may be folded
into another mission's diff without its own scope decision (ADR-0017 parallel-agent
discipline: one writer per surface).

## FU-M12-1 — Production DB pool sizing for live-sale bursts (SF-19)

| Field | Value |
|---|---|
| Owner | **Founder** (runtime-infrastructure decision) — engineering provides data + execution |
| Type | Production runtime configuration — **not code**, not a migration |
| Status | OPEN (unchanged from `06-feature-register-update.md`; SF-19 stays OPEN until the founder sizing decision) |
| Evidence | `storefront-burst.integration.test.js` lanes `m12-live-sale-burst` + `m12-replay-burst` (03 §closure-wave item 6) |

**Measured facts (production DEFAULT regime, pool max 5 / 60 s acquire):** 24-way burst on
16 stock commits **4/16**; remaining 20 buyers fail after ~60 s with honest
`Operation timeout`/`USAGE_TRACKING_FAILED`. **Override regime (pool 32):** all 16 units
sell in ≤7.6 s worst-case, 8 honest `INSUFFICIENT_STOCK` rejections, zero timeouts.
Integrity invariants hold under BOTH regimes (no oversell, exact stock math, one order /
one ORIGINAL receipt token per idempotency key, 12-way replay → single order) — every
rejection is an honest failure class. Default envelope ≈ 4 concurrent checkout commits per
hot product.

**Trigger for the decision:** any pilot launch where a single shop could face
double-digit concurrent buyers on one product (flash sale, campaign push), or founder
observation of timeout-class checkout failures at real traffic.

**Acceptance when decided:** pool (and/or replicas) raised via config in the backend
service env — never speculative pre-launch tuning; re-run the burst lane against the new
envelope; record the chosen sizing + rationale in this register row; SF-19 → CLOSED.

## FU-M12-2 — Mobile first paint / boot-chunk splitting (app-wide)

| Field | Value |
|---|---|
| Owner | Engineering (app-wide frontend surface — NOT a storefront-scoped PR) |
| Type | Performance work item, app-wide shared surface |
| Status | DEFERRED (measured + disclosed; CLS root cause was fixed in M12 at the shared root, first-paint was not) |
| Evidence | `artifacts/storefront-livesale-perf-20261212/live-sale-perf-final.{json,md}` (4G-emulated, idle machine) |

**Measured facts:** mobile LCP median **5.22 s** — an improvement over baseline, not
complete mobile excellence. Boot is dominated by the app-wide **607 kB** vendor/index
chunk; the storefront code-split chunk itself is only **9.8 kB** (storefront-owned work
done; the remaining gap is shared-shell boot).

**Scope boundary (why this was NOT done in M12):** app-wide code-splitting touches the
shared boot graph of every workspace page — a dedicated mission with its own bundle-diff +
e2e receipts, not a fold-in under a storefront mandate.

**Acceptance:** defined split plan for the boot graph (vendor/app-shell/routes), bundle
report before/after committed, no new lazy-load regressions in the Playwright lanes,
re-captured 4G-emulated LCP on the final tree; mobile real-device field confirmation is a
separate founder UAT item and stays one.
