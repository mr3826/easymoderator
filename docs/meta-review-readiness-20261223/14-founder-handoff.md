# 14 — Founder handoff (prioritized, concise)

**Updated:** 2026-12-24 (Main App review path; replaces the TestApp plan). Status remains **META_REVIEW_BLOCKED**; this PR does not change production flags, secrets, Login Configurations, webhooks, the Meta dashboard or repo visibility, and does not submit App Review. Meta-dependent work remains **PROVIDER_RESPONSE_WAITING** except for the bounded repo-side changes recorded in `00-decision.md` and `07-verification.md`.

**All review testing and screencasts use the Main App `saas-easymod` (`2040799330176198`), not TestApp `4064125980563451`.** The Main App webhook callback points to production `https://api.easymod.tech/webhooks/meta` and **must not be redirected or changed**. The review path is therefore **production with both new features limited to an allowlist of one test shop** (`shop_pilot_features.meta_portfolio_discovery` / `meta_page_post_reference`, default false; see `16-reviewer-environment.md`). Existing shops keep the current Login Configuration, see no UI or API change, and are not asked to reconnect. Never put Tester/Test Page/Test Portfolio URLs, numeric IDs, passwords, tokens or other private values in Git, the PR, chat or public evidence; use the labels **Tester**, **Test Page** and **Test Portfolio** in repo files and supply numeric IDs only through environment variables.

**Separate privacy track:** PR #450 no longer contains the unapproved privacy-policy text. The draft five-permission policy is in **draft PR #451** (`legal/privacy-policy-five-permissions-draft-20261224`). PR #451 **must be approved, merged and deployed before App Review submission** (step 7). Do not merge or publish it without founder/legal approval.

**Existing Meta blocker (unchanged):** the "previous submission is in review" conflict with submission `2254673688788760` is still tracked through the one Meta support ticket already submitted (`SUBMITTED_AWAITING_META_RESPONSE`). Do not open a new ticket, cancel drafts or change app classification. Resolve that blocker before step 10.

**Repo-side work now available to these steps:** read-only Main App API test script `EasyMod-backend/scripts/meta-review-api-test.js`; past Messenger chat import behind `META_HISTORY_IMPORT_ENABLED` + per-shop `meta_history_import` (migrations `20261224_001_meta_review_pilot_flags` and `20261225_001_meta_history_import`); server-enforced per-shop allowlists for portfolio discovery and history import; portfolio-flow coverage; continuous screencast script (`06-recordings.md`); reviewer steps (`05-reviewer-steps.md`); Main App production review environment (`16-reviewer-environment.md`). The read-only Page post reference and history preview are removed. Privacy policy update (past messages read and stored + pages_read_engagement for conversation history, Page post wording removed) is in a separate draft PR and must be merged/deployed before submission.

## Human handoff (10 steps)

### 1. Add the Tester to the Main App as Tester (or higher) and accept the invite

- **Owner:** Founder / Meta app admin; Tester accepts.
- **Instructions:** Add the person you designate **Tester** to the **Main App `saas-easymod` (`2040799330176198`)** — not TestApp — as Tester (or higher) and have them accept the invite. The person must be an employee or acting for you under an agreement. Keep their identity and account details in the private evidence store, not in the repo.
- **Evidence:** redacted role/invite timestamps and Tester acceptance.
- **If it fails:** If Facebook will not grant an unapproved permission to the Tester, stop and check the app's mode and roles. Do not switch app mode without assessing the effect on live merchants.

### 2. Give the Tester full control of the Test Page

- **Owner:** Founder / Tester (Meta Page settings).
- **Instructions:** Give the Tester full control (all Page tasks/access needed for messaging and metadata) of the **Test Page**, and prepare a real synthetic past Messenger thread with the second role account while the Page is not connected through EasyModerator (so the history import has data to fetch). Record the Test Page only as "Test Page" in repo docs.
- **Evidence:** redacted Page task/access confirmation.

### 3. Create the Test Portfolio, make the Tester its admin, and have it own the Test Page

- **Owner:** Founder / Tester in Meta Business settings.
- **Instructions:** Create a dedicated **Test Portfolio**; make the Tester its admin; have the Test Portfolio own the **Test Page**. Do not use real merchant portfolios, real customer Pages or unrelated Pages.
- **Evidence:** redacted Business Portfolio/Page ownership and admin-role confirmation.

### 4. Publish a few text posts on the Test Page; use a second role account to send test messages

- **Owner:** Founder / operator.
- **Instructions:** Publish a few text-only posts on the **Test Page** (no real customer or sensitive content). Prepare a second role account to send test messages to the Test Page; keep the second account's credentials private and never in the repo/PR.
- **Evidence:** redacted post IDs/timestamps in the private store; test-message plan; confirmation no real customer data is used.

### 5. Create the Login Configuration on the Main App

- **Owner:** Founder (Meta Dashboard → Facebook Login for Business).
- **Instructions:** Create a **new, distinct** Login Configuration on the **Main App** (`2040799330176198`) that grants exactly the five review permissions: `pages_show_list`, `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`, `business_management`. Record its ID only in the private operator store and set it server-side as **`META_LOGIN_CONFIG_ID_PORTFOLIO`**; never add a runtime `scope`. **Existing shops keep the current configuration:** production `META_LOGIN_CONFIG_ID` (historically `1685388446490514`; not reverified; do not modify) stays for ordinary login and the standard connection path. The allowlisted test shop uses `META_LOGIN_CONFIG_ID_PORTFOLIO` for its opt-in **Find Pages in a Business Portfolio** path, which shows the five-permission consent dialog. Do not modify the existing production configuration, webhook URLs or redirect URIs.
- **Evidence:** redacted Login Configuration ID/creation time/scope list; confirmation existing config untouched; confirmation server env contains the new ID (presence boolean only).

### 6. Make the three test calls; wait up to 2 days; submit within 30 days

- **Owner:** Founder/operator generates tokens and runs the script; Founder checks Dashboard attribution.
- **Instructions:** Using the Main App and its five-scope Login Configuration, generate a user token for the Tester and a Page token for the Test Page. Set privately: `META_GRAPH_API_VERSION` (explicit, e.g. `v27.0`), `META_REVIEW_APP_ID=2040799330176198`, `META_APP_SECRET`, `META_REVIEW_BUSINESS_ID`, `META_REVIEW_PAGE_ID`, `META_REVIEW_USER_TOKEN`, `META_REVIEW_PAGE_TOKEN`. Never commit or log tokens, secrets or test asset IDs. From the repo run `node EasyMod-backend/scripts/meta-review-api-test.js --dry-run` (validates config; zero network calls), then `node EasyMod-backend/scripts/meta-review-api-test.js`. The script is **GET only** and confirms, with sanitized output (endpoint template, status, sanitized error code, timestamp only): each token belongs to the **Main App** (TestApp IDs are rejected), the user token has **all five scopes** (page-scoped granular grants for the Test Page accepted), the Page token has `pages_read_engagement`, and both tokens can access the **Test Portfolio** and **Test Page** via `GET /{business-id}?fields=id,name` and `GET /{page-id}?fields=id,name`. It also makes the three mapped read calls: `GET /me/businesses?fields=id,name`, `GET /{business-id}/owned_pages?fields=id,name` (user token) and `GET /{page-id}/posts?fields=id,message&limit=1` (Page token). Exit `0` = all checks passed; `1` = check failed; `2` = invalid config. Keep `limit=1`, no writes and no unrelated data. Do **not** point it at production customer data; only the Test Page/Test Portfolio assets. Check the Dashboard API-testing/attribution state; Meta may take **up to 2 days** to credit calls; submit within **30 days** of the successful calls (step 10).
- **Evidence:** sanitized JSON-line output (no tokens/secrets/asset IDs), a written summary of app-id/validity/scopes only, Dashboard API-testing screenshots/timestamps, and the call timestamp for the 30-day window.

### 7. Approve the privacy draft, merge and deploy

- **Owner:** Founder/legal approves; Engineering publishes through the normal release process.
- **Instructions:** Review draft PR #451 (`PrivacyPolicy.tsx`: five-permission disclosures for `pages_read_engagement` and `business_management`, conditional-service wording, retention rows, updated date; marked `[FOUNDER/LEGAL APPROVAL REQUIRED]`). It is **separate from PR #450**, which restores the currently published three-permission text. Only after founder/legal approval: edit/remove the DRAFT marker if needed, approve and merge PR #451, deploy it, and verify the published privacy-policy URL and Last Updated date. **PR #451 must be approved, merged and deployed before App Review submission.** Do not publish before approval.
- **Evidence:** approval record (approver/date/text hash), merged PR/SHA, deployment receipt, published live privacy-policy screenshot showing both permissions and the date.

### 8. Approve deployment and set the flags and allowlist for the test shop only

- **Owner:** Founder approves production deployment; Operator/Engineering executes the allowlisted production setup from `16-reviewer-environment.md`.
- **Instructions:** Merge/deploy the approved review build through the normal manual production release gates (no auto-deploy on merge). Prepare a dedicated production **review merchant/shop** with synthetic data only and an EasyModerator test merchant login (no auth bypass; never copy real merchant/customer data; do not run the isolated seed script against production). Create the review merchant's password privately and keep it out of Git/PR/chat. In production set the env master switches `META_PORTFOLIO_DISCOVERY_ENABLED=true` and `META_HISTORY_IMPORT_ENABLED=true` (keep `META_USER_PROFILE_ENABLED=false`), `META_LOGIN_CONFIG_ID_PORTFOLIO=<step 5 id>`, and set **only the review shop's** per-shop allowlist flags `meta_portfolio_discovery=true` and `meta_history_import=true` through the audited SUPER_ADMIN admin endpoint/UI (`PATCH /api/admin/shops/:shopId/pilot-features`) or the equivalent audited admin surface. Default is off for every other shop. Verify `GET /api/channels/meta/oauth/capabilities` returns `portfolioDiscoveryEnabled:true` and `historyImportEnabled:true` for the review shop and `false`/no portfolio reason for a control non-allowlisted shop; confirm existing shops are not asked to reconnect. Imported history only runs for a Page connected through the portfolio configuration; ordinary/legacy channels show reconnect guidance and are never imported. **Do not redirect or change** the Main App webhook endpoint `https://api.easymod.tech/webhooks/meta`, data-deletion/deauthorize URLs or OAuth redirect. Rehearse `05-reviewer-steps.md` and record per `06-recordings.md`.
- **Evidence:** deployment receipt (SHA/flags/presence booleans), allowlist shop ID kept privately, admin audit entry, capabilities responses for review shop (true) and control shop (false), no reconnect prompt check, confirmation webhook/redirect unchanged, rehearsal record, reviewer login prepared (password private only).

### 9. Make the repo private and re-check branch protection

- **Owner:** Founder decides visibility; Engineering checks branch protection.
- **Instructions:** Read `17-exposure-scan.md` (file/line references only; no values). Decide whether the repository stays public; if changed to private, immediately re-check that `main` protection still requires the PR checks (`PR Merge Gate`, `Security Scan`), blocks force-pushes/deletions and requires review; restore any lost rule. Do not rewrite git history.
- **Evidence:** dated visibility decision; branch-protection settings before/after; disposition of scan findings.

### 10. Record the screencasts, complete the submission, and submit

- **Owner:** Founder/operator records and submits in Meta App Dashboard.
- **Instructions:** Record the **single continuous flow** in `06-recordings.md`: merchant signs in to EasyModerator → connects Facebook showing the permission dialog → picks the **Test Portfolio** and **Test Page** → imports past chats (Import past chats / automatic) and opens the partial-history conversation with attachment placeholders → sends and replies to a live test message → shows the same past Messenger thread on the second device. No tokens, passwords, real customer data, unrelated Pages or private IDs on screen; use the allowlisted production review shop and Test Page only. **Reviewer instructions:** give an **EasyModerator test merchant login** (merchant email in the Meta form; password entered privately in the Meta form/approved private form field, never in the repo, PR or chat). **Do not include Facebook login credentials or founder credentials.** Complete Data Use Checkup, request Advanced Access and submit using policy-confirmed wording from `04-submission-copy.md` only after the existing Meta blocker is resolved and API calls are credited; submit within **30 days** of the calls. Never claim calls/recordings/approvals that do not exist. Also confirm Basic Settings data-deletion/deauthorization URLs/contact email and privacy URL (step 7) before submitting.
- **Evidence:** screencast file references/hashes/durations; redacted submission answers; submission ID/status and timestamp; Data Use Checkup timestamp.
- **After submission:** disable the review shop's per-shop flags (or use the audited per-shop flag update; do not use global disable-all if it would disturb other approved pilots) and keep webhook/redirect/config unchanged for existing merchants. Record cleanup owner and rollback per `12-production-activation-rollback.md`.

**If Facebook will not grant an unapproved permission to the Tester, stop and check the app's mode and roles. Do not switch app mode without assessing the effect on live merchants.**
