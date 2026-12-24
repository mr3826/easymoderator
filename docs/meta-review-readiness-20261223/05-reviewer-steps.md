# 05 — Reviewer steps (expected flow; rehearsal BLOCKED)

## 2026-12-24 addendum

- **Repo-side Page post reference built (flag off by default):** the read-only `pages_read_engagement` workflow is now implemented behind `META_PAGE_POST_REFERENCE_ENABLED` (default off; see `15-conditional-product-opportunity.md`). The isolated reviewer environment may enable it for standalone evidence if Meta confirms that path. It was **not** enabled in production, no Login Configuration was changed and no live Meta call was made. All existing merchants keep working without reconnecting.
- **Reviewer environment setup:** exact deployment, environment, seed and verification steps are in `16-reviewer-environment.md`; the guarded synthetic seed is `EasyMod-backend/scripts/seed-review-environment.js` (refuses production DB names, creates the synthetic review merchant/products only, no Meta channel, no customer data, no auth bypass).
- **Portfolio flow:** verified end-to-end in repo tests (backend gates + frontend control/statuses); the frontend control is covered for granted, denied, partial and no-business outcomes. Live rehearsal remains **NOT RUN**.
- **Rehearsal:** still **NOT RUN**; needs the deployed isolated environment and clean-session verification. Acceptance criteria/UAT matrix are in `12-production-activation-rollback.md`.
- **Expected step adjustments for reviewer flow:** show (1) standard Page connect/consent with approved baseline permissions; (2) explicit opt-in "Find Pages in a Business Portfolio" discovery through the test Business Portfolio, listing owned Pages and selecting one eligible Page; (3) verification/connect and webhook subscription; (4) inbound message → visible Inbox → manual reply/AI disclosure as applicable; (5) denial path using a non-eligible/second Page or denied permission; (6) if the Page post reference is enabled for the isolated environment and Meta accepts standalone evidence, show the read-only Page posts panel in the Inbox (section D). Do not claim production data or ads functionality.

## 2026-12-23 revised-mission addendum

- **Target environment (not yet deployed):** isolated reviewer environment running the review build on the existing TestApp (`4064125980563451`) with seeded synthetic review merchant, authorized test Business Portfolio/Pages, dedicated least-privilege reviewer credentials delivered only via approved private dashboard/channel, documented entry URL, and exact OAuth/webhook callbacks. Production `https://app.easymod.tech` is not a reviewer entry while portfolio gates are OFF; production gates/configs remain unchanged (effective runtime flags not reverified).
- **Five-permission consent in the reviewer flow:** ordinary standard login continues using approved baseline config; portfolio opt-in uses the server-selected configuration only in the isolated environment once Meta permits it. The read-only `pages_read_engagement` screen (section D) exists only behind the server-side flag and is shown only in the isolated reviewer environment when enabled; no hidden route, auth bypass, injected switch or fabricated feature exists.
- **Credential hygiene:** do not reuse or reproduce credentials from the September review PDF; treat them as compromised and rotate. Never provide founder/admin credentials; use Meta test accounts and synthetic environment data.
- **Local UI changes in this mission** (order deep-link PII removal, recipient suggestion hint, Inbox avatar/avatar fallback) are existing-product privacy fixes, not a reviewer workaround, auth bypass or new permission workflow.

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

## D. Read-only Page post reference (conditional `pages_read_engagement`; reviewer environment only)

Prerequisite: the isolated reviewer environment has `META_PAGE_POST_REFERENCE_ENABLED=true` and the portfolio/search Login Configuration grants `pages_read_engagement`; the test Page is connected and has at least one recent published text post (create synthetic posts on the test Page only — never on a real merchant Page). This section applies only if Meta confirms it can serve as standalone evidence or the founder includes it in the review scope. The feature is default-off in production and makes no writes.

1. After connecting the test Page (section A or B), open the **Inbox** for the synthetic review shop.
2. Expected visible panel: title **“Recent Page posts”**, description ending “Nothing here changes your catalog or sends a message.”, a **“Connected Page”** selector, and a **“View Page posts”** button. When the gate is off in the environment, this panel does not render at all (verify the negative while gate is off, if feasible).
3. Click **“View Page posts”**. Expected loading text **“Loading recent Page posts...”**, then up to 10 post cards containing the test Page's recent post text and timestamp. Expected notices: **“Read-only reference. Posts cannot be edited, published or used to change products.”** and **“Facebook posts are unverified reference text, not confirmed prices, stock or availability. Your product catalog remains the source of truth.”** The button changes to **“Hide posts”**.
4. Confirm no control exists in the panel to edit/publish posts, import catalog products, or change prices/stock; the product catalog is unchanged before and after. No comments, followers or insights are displayed.
5. Optional truthful states (only if reproducibly triggered in the isolated environment, never fabricated):
   - empty: **“No recent text posts were available for this Page.”**
   - permission not granted (`PAGE_POSTS_PERMISSION_DENIED`): **“Facebook has not granted permission to read this Page's posts. Reconnect the Page to grant access, or ask your admin to review Page access.”**
   - revoked token (`PAGE_POSTS_TOKEN_INVALID`): **“This Page connection has expired or was revoked. Reconnect the Page to view its recent posts.”**
   - error: **“Recent Page posts are temporarily unavailable.”**
6. Bangla copy is available when the merchant switches UI language to Bangla (panel title **“সাম্প্রতিক Page পোস্ট”**); recordings should use English UI or add concise English captions.

**Retry/reset:** **“Hide posts”** closes the list; the same button re-opens it and fetches live again (nothing is stored). If the page shows the permission-denied or reconnect message, the test Page can be reconnected through the normal flow using the review Login Configuration; do not add a hidden grant or bypass.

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
| Portfolio no-business result | NOT RUN |
| Second-owned-Page rejection result | NOT RUN |
| Page post reference result (flag on) | NOT RUN |
| Page post reference flag-off negative | NOT RUN |
| Replay from written steps by second reviewer | NOT RUN |
| Cleanup/expiry owner | Founder/operator (TBD before submission) |
