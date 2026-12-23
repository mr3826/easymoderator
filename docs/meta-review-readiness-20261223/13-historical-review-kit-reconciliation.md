# 13 — Historical review kit reconciliation (December 10, 2026 package)

**Archive:** `EasyModerator-Meta-Review-Kit.zip` (historical evidence package dated 2026-12-10, prepared against revision `6b4561ce`). The original archive was preserved; its contents were inspected in a temporary directory and are not treated as current instructions where they conflict with the 2026-12-23 mission. No plaintext credentials from the historical review PDF were reproduced.

## 1. Historical decisions superseded by this mission

- The kit assumed a three-permission scope and stated that `pages_read_engagement` must not be added without a founder decision and that `business_management` is outside the current review scope. The founder has now approved pursuing the five-permission Messenger integration strategy; both permissions are in the target baseline (eligibility/approval still unverified).
- The kit/appendix treated Access Verification as a future/possible process. Meta's October 9, 2026 retirement notice and the official Access Verification page ("Access Verification is no longer required", retrieved 2026-12-23) supersede active instructions to start/await it; legacy diagnostic strings and stale official pages still reference it (conflict documented in `01-permissions.md`, `08-evidence-register.md` R14).
- The support request was a draft in the previous M03 packet. The founder has **already submitted** the Meta Developer Support ticket covering the six mission topics. Status: `SUBMITTED_AWAITING_META_RESPONSE`; case reference/submission timestamp not yet recorded. **Do not send another ticket.**

## 2. App Review state: December 10 snapshot vs current observation

Verified from the archive's `evidence.json` (`as_of: 2026-12-10`):

| Field | December 10, 2026 (archive) | Latest supplied observation (2026-12-23) |
|---|---|---|
| Submission ID | 2046630626259735 | 2254673688788760 |
| Submission status | `ACTIONED`, approved (`is_approved: true`) | `UNSUBMITTED` |
| Pending review | `false` | `false` |
| Submitted time | present (epoch 1789279443) | `null` |
| Requested privileges | 3 baseline Page permissions | None / empty |
| `can_submit` | `true` | `false` |
| `cannot_submit_reason` | `null` | "Cannot submit to App Review while a previous submission is in review." |
| Requirements/app settings | privacy policy true, Business Verification passes true; compliance `compliant`, 0 violations/actions | not re-read; brief reports no open violations/required actions; parent BV passed |
| Call volume 24h/30d | 0 / 0 | supplied diagnostics: 0 of 1 successful calls for both new permissions, `api_testing: NOT_STARTED` |

**Conclusion:** the previous-submission-in-review blocking state is a post-December-10 change (or at least post-dates that snapshot) and contradicts the historical `ACTIONED`/`can_submit: true` state. The cause is **not proven**; the October Access Verification retirement must not be assumed to be the cause. No drafts were cancelled, submissions deleted, app classification changed, or unsupported administrative workarounds attempted. This state blocks App Review submission and is escalated through the existing support ticket.

## 3. Historical risk dispositions (current main / candidate `045b1101`, includes `b20a0f43`)

| Finding | Disposition | Evidence | Residual note |
|---|---|---|---|
| O14 — late profile response overwriting newer merchant edits | **FIXED** | `customer-profile.service.js:136` re-reads the scoped customer in a transaction row lock before writing; merges only profile metadata onto fresh metadata; updates name only if still placeholder; aborts if row/identity changed; fallback write reloads first (`meta-webhook-events.handler.js:189`). Tests: `customer-profile.service.test.js:221` (merchant edit preserved), `:248` (deleted/foreign row aborts), `:262` (tenant/sender mismatch rejected) — 31 profile tests pass. | Optional Postgres concurrency test in isolated lane; enrichment flag remains OFF. |
| O15 — stale profile metadata skipping appropriate refresh | **FIXED** | `needsProfileRefresh` (`customer-profile.service.js:75`) refreshes complete profiles after 24 h TTL; handler now calls refresh for real names when stale (`meta-webhook-events.handler.js:237-241`). Test `:178` asserts stale complete record refreshes picture URL without overwriting name. | No live Graph profile call; Business Asset User Profile Access remains a separate future permission. |
| O16 — repeated profile API requests while profile remains incomplete | **FIXED** | Incomplete/negative records use `profile_last_attempt_at` retry window (1 h); Graph failures/empty responses record a negative marker; in-flight map deduplicates concurrent calls (`customer-profile.service.js:195-209`). Tests `:271`, `:286`, `:297`. | No live Graph calls; keep flag off. |
| Missing profile-picture projections in Inbox | **FIXED** | `conversation.service.js:776-799` returns explicit customer fields and an HTTPS-only `profile_pic`, omitting raw `metadata`; `InboxThreadList.tsx:130` renders avatar with graceful fallback; `UnifiedInbox.tsx:1224` handles live `profile_pic` updates; tests `conversation.service.test.js:401-448` pass; full frontend suite 2250 tests pass. | Visual verification in merchant UAT; enrichment remains off so avatars appear only when metadata is populated. |
| Customer name and phone exposure through order-navigation URLs | **FIXED** | `CustomerContextPanel.tsx:278-288` no longer writes name/phone; `Orders.tsx:261-306` strips legacy query PII, ignores spoofed query values and loads recipient suggestions via tenant-scoped `GET /api/customer/:id` using a validated opaque customerId, preserving user edits; explicit hint added (`Orders.tsx:1187`, en/bn); tests `Orders.test.tsx:538`, `:560`, `CustomerContextPanel.test.tsx:278` pass; Playwright mock route updated. | Playwright E2E updated but not executed in this session; run before UAT. |
| Conflation of Messenger identity and delivery-recipient identity | **PARTIALLY_FIXED** | Recipient suggestions are server-loaded, editable, never auto-committed; explicit submit required; new en/bn hint states Messenger display name is only a suggestion (`Orders.tsx:1187`); mobile `OrderDraftModal` already requires review and shows an editable caution note. | Residual: no separate explicit recipient-confirmation checkbox; mobile caution note is hardcoded English; validate in UAT; follow-up if product requires stronger confirmation. |
| Cross-Page and cross-tenant identity isolation | **FIXED** (source/unit evidence) | `Customer.meta_channel_id` + unique partial index (`customer.entity.js`); channel-scoped customer resolution; identity re-checks in profile service (`customer-profile.service.js:110-118`); `plainCustomer` tenant-scoped; tests: webhook "does not adopt a customer already pinned to another Page", postback "same postback body delivered to two Pages stays scoped to each shop", M05 multi-Page integration spec, new profile tenant-mismatch test; webhook suites (150 tests) and metadata/auth suites pass. | Full PG/Redis integration suite and live two-Page TestApp test remain activation gates (R24/R37). |

## 4. Historical facts preserved / not revived

- Historical March/July/September/December artifacts in `EasyModerator-Meta-Review-Kit.zip`, `docs/meta-portfolio-onboarding-20261221/`, `.easymod/meta-app-review/`, and incidents remain historical records. They are not deleted.
- The historical review PDF's plaintext reviewer credentials are treated as compromised material; never copy them into docs, commits, logs or screenshots. Rotation is a founder action (`11-compliance-audit.md`).
- Other historical kit findings outside the required risk list are preserved for follow-up; this mission fixes only confirmed in-scope defects and does not expand M03 into unrelated product work.
- Customer-profile enrichment was **not enabled** in the course of these fixes; it remains opt-in (`META_USER_PROFILE_ENABLED` unset/false by default) and requires a separate permission/data-handling decision.
