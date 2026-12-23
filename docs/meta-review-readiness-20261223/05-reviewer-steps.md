# 05 — Reviewer steps (expected flow; rehearsal BLOCKED)

## 2026-12-23 revised-mission addendum

- **Target environment (not yet deployed):** isolated reviewer environment running the review build on the existing TestApp (`4064125980563451`) with seeded synthetic review merchant (`seed-meta-review-merchant.js`), authorized test Business Portfolio/Pages, dedicated least-privilege reviewer credentials delivered only via approved private dashboard/channel, documented entry URL, and exact OAuth/webhook callbacks. Production `https://app.easymod.tech` is not a reviewer entry while portfolio gates are OFF; production gates/configs remain unchanged (effective runtime flags not reverified).
- **Five-permission consent in the reviewer flow:** ordinary standard login continues using approved baseline config; portfolio opt-in uses the server-selected five-permission configuration only in the isolated environment once Meta permits it. For `pages_read_engagement`, do not show a Page-post reading screen unless Meta requires it and the founder separately approves the conditional workflow (`15-conditional-product-opportunity.md`); no hidden route, auth bypass, injected switch or fabricated feature.
- **Credential hygiene:** do not reuse or reproduce credentials from the September review PDF; treat them as compromised and rotate. Never provide founder/admin credentials; use Meta test accounts and synthetic environment data.
- **Local UI changes in this mission** (order deep-link PII removal, recipient suggestion hint, Inbox avatar/avatar fallback) are existing-product privacy fixes, not a reviewer workaround, auth bypass or new permission workflow.
- **Rehearsal:** still **NOT RUN**; needs deployed isolated environment and clean-session verification. Acceptance criteria/UAT matrix are in `12-production-activation-rollback.md`.
- **Expected step adjustments for reviewer flow:** show (1) standard Page connect/consent with approved baseline permissions; (2) explicit opt-in "Find Pages in a Business Portfolio" discovery through the test Business Portfolio, listing owned Pages and selecting one eligible Page; (3) verification/connect and webhook subscription; (4) inbound message → visible Inbox → manual reply/AI disclosure as applicable; (5) denial path using a non-eligible/second Page or denied permission. Do not claim production data or ads functionality.

**Original scope note — rehearsal status: NOT RUN.** There is no supported reviewer-accessible environment with portfolio discovery enabled at snapshot time: the M02 snapshot documents `META_PORTFOLIO_DISCOVERY_ENABLED` and `META_HISTORY_PREVIEW_ENABLED` OFF in production, and the mission forbids adding a hidden route, injected switch, hardcoded demo, reviewer impersonation or enabling production gates. A clean-session rehearsal requires an authorized isolated reviewer deployment running the review build. No UI was added or changed.

**Entry URL:** *BLOCKED — approved private value to be supplied after reviewer environment deployment.* Production `https://app.easymod.tech` is **not** a valid reviewer entry for the portfolio flow while the portfolio gate is OFF. Do not point reviewers at production admin access or founder credentials.

## Reviewer account and asset prerequisites (to be provisioned by founder/operator)

- Meta App Review test account (Meta's own test accounts per the submission walkthrough; never the founder's Facebook credentials).
- Reviewer role on the parent app `saas-easymod` (or test user role as appropriate for the review build) and an EasyModerator review merchant account on the isolated reviewer environment with synthetic data only.
- For portfolio flow: a scoped Meta Business Portfolio assignment for the test business with **one eligible owned Page** (Page tasks such as `MESSAGING`/`MANAGE`, or verified granular provenance) and where possible a **second owned Page without direct tasks** to demonstrate negative eligibility; Page webhook subscription capability; test business must not touch real merchants.
- Isolated environment configured per `02-isolation.md`: dedicated test web/API origins, dedicated PostgreSQL, dedicated Redis with six distinct DBs (10–15) or dedicated instance, distinct standard + portfolio Login Configurations, fixed Graph version, secrets injected securely (never in Git/logs/chat).
- Grant/consent must be performed by the tester interactively. The agent never automates Facebook login.

## A. Standard Page connection (baseline; existing flow, unchanged UI)

Current English labels from the existing locale (`EasyMod-frontend/src/i18n/locales/en.json`); exact control placement must be confirmed during rehearsal.

1. Open the reviewer entry URL in a clean browser profile. Sign in to the review merchant account (credentials delivered by founder via approved private channel, never chat/Git).
2. Navigate to the existing connection screen; expected page title **“Connect Facebook Page”** with **“Connect Facebook Page”** / **“Connect your first Page”** entry when no channels exist.
3. Click the Facebook connection control and complete Meta sign-in for the already-approved baseline permissions (`pages_show_list`, `pages_messaging`, `pages_manage_metadata`). Expected consent is the standard Facebook Login for Business configuration; no portfolio or business permission is requested on this path.
4. Expected visible result: the list of directly managed Pages; hint **“Select the Pages you want to connect (one or more)”**; select the eligible Page; button **“Connect (1)”**.
5. Expected result: **“Connected successfully.”**, channel status **“Connected”**, Page appears with connection status and token expiry information when available.

**Retry/reset:** use **“Reconnect & refresh access”** / **“Reconnect Facebook Page”** for expired access; **“Disconnect”** (modal **“Disconnect {{name}}?”** → **“Yes, Disconnect”**) to reset the Page. Do not disconnect other merchants' shared credentials.

## B. Opt-in Business Portfolio flow (requires reviewer environment + approved Meta policy)

Prerequisite: environment has portfolio discovery enabled only in the isolated reviewer build (never production), a valid distinct portfolio Login Configuration, and the tester's Meta account has the scoped test business/page roles.

1. In the same **“Connect Facebook Page”** screen, click **“Find Pages in a Business Portfolio”** (existing opt-in entry; no forced injection into ordinary login/reconnect).
2. Complete Meta consent for the server-selected portfolio Login Configuration. The tester grants `business_management` (and `pages_read_engagement` only if the founder/Meta disposition includes it). Confirm the expected permissions appear in the Meta consent dialog before approving.
3. Expected visible result: discovered Pages grouped under **“Business Portfolio”** / **“All discovered Pages”** with only verified Pages selectable; partial/denied/unavailable outcomes must show the existing messages:
   - partial: **“Some portfolio Pages could not be verified. Only verified Pages can be connected.”**
   - denied: **“Business Portfolio access was not granted. You can retry with the required Business permission.”**
   - unavailable: **“Business Portfolio discovery was unavailable. You can retry without changing your existing Page connections.”**
4. Select the eligible owned Page and click **“Connect (1)”**. Expected result: **“Connected successfully.”**, Page status **“Connected”**; the server verifies Page tasks/granular provenance, server-held Page credential, Page subscription and reads back subscribed fields. The owned Page appears under the business grouping.
5. Negative eligibility check (if second owned Page without direct tasks exists): that Page cannot be connected; the server rejects with `META_PAGE_TASKS_REQUIRED` and no token/subscription/shop mutation. No hidden bypass is provided.

**Retry/reset:** retry discovery from the same button after a denial; disconnect the test Page with **“Disconnect”**; if sign-in state is stale, start a fresh browser session and repeat consent. Keep authorized reviewer assets usable through the review window; record expiry and cleanup owner privately.

## C. Expected visible outcome for `business_management` App Review

The recording must show the reviewer-accessible entry URL, the tester logging in/granting the permission through the actual Meta consent screen, the existing **“Find Pages in a Business Portfolio”** opt-in, discovered business/owned-Page grouping, explicit selection, connection, and the merchant-visible connected outcome. **Do not record** an internal shell, admin-only UI, production feature flag bypass, fake data screen or founder session. Whether this satisfies Meta's ads-performance screencast wording is unresolved (see `01-permissions.md` / `04-submission-copy.md`).

## Private credential delivery instructions (founder-owned)

- Deliver reviewer test account credentials only through an approved private secret channel; never paste into Git, PRs, chat, tickets or recordings.
- Credentials must not be founder's personal Facebook credentials. Use Meta's permitted test-account arrangement for the reviewer environment.
- Do not place tokens, app secret, login-config values or raw redirect parameters in screenshots/recordings; use redaction QA (`06-recordings.md`).

## Rehearsal record (to fill after a clean-session run)

| Field | Value |
|---|---|
| Date/time UTC / Dhaka | NOT RUN |
| Reviewer environment URL | BLOCKED |
| Build SHA tested | NOT RUN |
| Ordinary flow result | NOT RUN |
| Portfolio flow result | NOT RUN |
| Negative/denied/unavailable result | NOT RUN |
| Second-owned-Page rejection result | NOT RUN |
| Replay from written steps by second reviewer | NOT RUN |
| Cleanup/expiry owner | Founder/operator (TBD before submission) |
