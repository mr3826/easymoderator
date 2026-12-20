# 01 · Baseline, handoff dispositions, findings register

## Baseline (verified read-only, 2026-12-19)

- Production runtime: `a9cd0226` (M05-era, release run `50414201018` SUCCESS),
  migrations 92, floor reader pair `5a308ae6…` / `9f1262d5…`,
  `PRODUCTION_DEPLOY_ENABLED=false`, no competing releases, mission branch
  never pushed.
- Resumed change set: exactly 15 modified source files + 1 untracked helper
  (`conversation-history.projection.js`, 235 lines); no new tests; lockfile and
  manifests untouched; diff 622+/239−. Matches the handoff snapshot.

## Handoff log dispositions (none trusted as evidence)

| Claim | Disposition |
|---|---|
| Focused Jest 7 suites / 419 PASS | Lead only — re-run on final tree (done, see 02) |
| Full backend Jest log "passed" | **Not a pass** — 2.8 MB log has no final summary (truncated). Full re-run executed |
| tsc 2061 errors | Re-measured on a clean locked install: 5 pre-existing errors in untouched files; the 2061 figure was a partial-install artifact. 2 errors introduced by M06 test files were fixed; zero remain in M06 paths |
| R8 flag (global `AppError.statusCode` alias) | KEPT — real controller-local catches read it (`conversation.controller.js` update/bulk, customer notes/tags, order-session error reads); compatibility test `app-error-statuscode-compat.test.js` pins it |

## Findings fixed in the candidate (PR #408 → main `c7a0aee3`)

| ID | Finding | Fix | Pinning tests |
|---|---|---|---|
| F-01 | Consent: STOP/opt-out keywords incomplete on regenerate + worker paths; retryable consent-store error silently swallowed | Stage-2 `STOP_OPT_OUT_PHRASES` extended incl. full-turn Banglish; `isFullTurnStop` wired into classify (ruleset 1.3.0); worker inner catch re-throws `consentErr.retryable` to BullMQ | `m06-opt-out-phrases.test.js`, `message-worker.r1-safety.test.js`, `intent-stage2-rules.test.js` |
| F-02 | Authority: null/missing shop resolved as ACTIVE; onboarding 48h clamp not applied before mutations; durable Meta consent read absent on controller path | Controller fails closed (`shop_safety_state_unavailable`, MANUAL + `allow_order_creation:false`); `isOnboarding` computed before `mutationsAllowed`; durable `messaging_consent[platform].opted_out_at` read before branches | `m06-controller-grounding-safety.test.js` |
| F-03 | Draft lifecycle: explicit `dismissMessageId` overrode canonical reviewability (could touch SENT/SEND_PENDING/protected rows) | Dismiss restricted to `isReviewableSuggestion`; explicit-ID exception removed; commit-tx fences (closed/archived 409, takeover 409, emergency-stop re-read, pending-turn compare, newer draft → 409 `DRAFT_SUPERSEDED`) | `m06-regenerate-guards.test.js`, races matrix |
| F-04 | Regenerate guards missing before generation (shop inactive, emergency stop, opt-out, handoff) | Pre-generation guards → 409 `SHOP_INACTIVE` / `EMERGENCY_STOP_ACTIVE` / `CUSTOMER_OPTED_OUT` / `HUMAN_HANDOFF_REQUIRED`, 503 `SHOP_NOT_FOUND`-family fail-closed; generation runs outside locks, fences at commit | `m06-regenerate-guards.test.js` |
| F-05 | Variant truth: single-attribute matching could silently answer a different SKU ("black 32" vs catalog Blue/32+disabled Black/32) | Multi-attribute rule: ≥2 mentioned components must land on ONE eligible variant → `EXPLICIT_UNAVAILABLE` honest answer; disabled-variant values widen mention detection; backorder labeled distinct (প্রি-অর্ডার) | `m06-variant-truth.test.js`, `m06-router-variant-truth.test.js` |
| F-06 | Shared history: quoted-target / AI-row eligibility recomputed ad hoc at consumers | Canonical projection helper with real columns before provider IDs; shop/thread scoping; legacy rows preserved; bounded scan never silently substitutes | `m06-history-projection.test.js` (22 tests) |
| F-07 | Inbox isolation: send-failure status/toasts/reloads applied to the CURRENT thread, not the originating one | Scope to originating conversation/shop + selection-ref guards; 409 recovery targets correct thread | `M06InboxIsolation.test.tsx` (10), `M06ProductCards.test.tsx` (7) |
| F-08 | R8 alias audit — see above | kept | `app-error-statuscode-compat.test.js` |
| F-09 | Negated read-only inquiry triggered order machinery | `handled:false` / `no_mutation` on negated read-only intents | `m06-negated-inquiry.test.js` |
| F-10 | **Review-found (real defect):** exclusion phrasing "X বাদ দিয়ে Y দেখান" dropped the REQUESTED product Y → false NOT_FOUND for a sold row | Quote check made noun-scoped (`quotesRowName(candidate, excludedHaystack)`) | `m06-exclusion-scope.test.js` RED 2F → GREEN 179/179 incl. WS-C M4/M7 controls |
| F-11 | **Review-found (real defect):** fabricated exchange/return conditions ("7 days no questions asked") passed the outbound gate and auto-sent | `EXCHANGE_RETURN_TERMS`/`ASSERTION` + noun-scoped exchange branch mirroring the proven delivery authority | `m06-exchange-policy.test.js` RED 2F → GREEN 316/316 across grounding suites |

## Acceptance requirements R1–R8 — dispositions

| Req | Disposition |
|---|---|
| R1 consent fail-closed | VERIFIED fixed (F-01, F-02; worker + controller + queued-retry paths, zero forbidden calls under uncertainty) |
| R2 effective authority | VERIFIED fixed (F-02; caller matrix, unknown ≠ permission) |
| R3 draft lifecycle truth | VERIFIED fixed (F-03; protected rows, supersession code 409 `DRAFT_SUPERSEDED` replaces M05 `INTERNAL_ERROR`) |
| R4 concurrent regeneration | VERIFIED fixed (F-03 fences + real-PG race proofs, one winner, zero duplicate sends) |
| R5 shared history | VERIFIED fixed (F-06) |
| R6 variant truth | VERIFIED fixed (F-05) |
| R7 inbox isolation | VERIFIED fixed (F-07, frontend + Playwright) |
| R8 error-shape audit | VERIFIED existing-with-justification (kept, pinned) |
