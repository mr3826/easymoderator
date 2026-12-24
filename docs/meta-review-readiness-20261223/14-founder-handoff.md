# 14 — Founder handoff (prioritized, concise)

**Updated:** 2026-12-24. Status remains **META_REVIEW_BLOCKED**; the 2026-12-24 repo-side PR does not change production flags, secrets, Login Configurations, webhooks, the Meta dashboard or repo visibility, and does not submit App Review. M03 remains suspended for all Meta-dependent work (**PROVIDER_RESPONSE_WAITING**); the founder lifted the suspension only for the bounded repo-side work listed in `00-decision.md`.

**Repo-side work now available to these steps:** read-only API test script `EasyMod-backend/scripts/meta-review-api-test.js`; read-only Page post reference behind `META_PAGE_POST_REFERENCE_ENABLED` (default off); portfolio-flow frontend coverage; privacy-policy draft in a separate commit marked for founder/legal approval; GDPR webhook bad-signature tests; reviewer-environment setup (`16-reviewer-environment.md`) and synthetic seed `EasyMod-backend/scripts/seed-review-environment.js`; exposure scan `17-exposure-scan.md`.

Each step below lists its **Owner**, **exact instructions**, **evidence to capture** and **what it unblocks**. Do not skip ahead: several steps depend on Meta's response.

## 1. Resolve the "previous submission is in review" conflict through the existing Meta ticket

- **Owner:** Founder (Meta admin / ticket submitter); Engineering records the outcome.
- **Instructions:** Reply on / wait for the **one ticket already submitted** — do not open a new ticket. Reference current submission `2254673688788760` (`UNSUBMITTED`, `pending:false`, requested privileges none, `can_submit:false` — "Cannot submit to App Review while a previous submission is in review") and ask Meta to reconcile it with the historical 2026-12-10 `ACTIONED`/`can_submit:true` snapshot. Do not cancel drafts, delete submissions, change app classification or use administrative workarounds.
- **Evidence to capture:** Meta ticket/case reference and message timestamps; Meta response (export/redacted screenshot); fresh `can_submit`/submission-state response; who recorded it and when.
- **Unblocks:** App Review submission eligibility; `dashboard.canSubmit`, `dashboard.requirementsReconciled`; steps 10 and 11.

## 2. Create a test Business Portfolio and test Page, and assign an app-role test user

- **Owner:** Founder/operator in Meta Business settings and App Roles (development).
- **Instructions:** In the isolated TestApp context (`4064125980563451`; never production merchant assets), create or designate a dedicated test Business Portfolio and one test Page that has the required Page tasks (`MESSAGING` + `MANAGE`, or the verified granular-provenance path). Optionally add a second owned Page without direct tasks for the negative eligibility test. Assign a dedicated Meta test user the app role and the business/Page roles needed to administer them. Never copy production credentials, merchants or conversations.
- **Evidence to capture:** redacted test Business Portfolio ID/name, test Page ID/name and task list, test user role assignments, timestamp/operator. Keep asset IDs and user details in the private evidence store, not in public screenshots.
- **Unblocks:** step 3 API calls on controlled assets; portfolio reviewer rehearsal (`05-reviewer-steps.md` section B) including the negative second-Page rejection.

## 3. Generate tokens with `pages_show_list`, `pages_read_engagement`, `business_management`; run the test script against the parent app; check the dashboard after up to 2 days; submit within 30 days of the calls

- **Owner:** Founder/operator generates tokens and runs the script; Founder checks the Dashboard attribution.
- **Instructions:**
  1. Using the **parent app** `saas-easymod` (`2040799330176198`) and a server-side Login Configuration that grants the three scopes above (never add a runtime `scope` parameter), generate a long-lived user token for the test user and a Page token for the test Page.
  2. Set these environment variables privately (never in Git/chat/PDF): `META_GRAPH_API_VERSION` (explicit, e.g. `v27.0`), `META_REVIEW_APP_ID=2040799330176198`, `META_APP_SECRET`, `META_REVIEW_BUSINESS_ID`, `META_REVIEW_PAGE_ID`, `META_REVIEW_USER_TOKEN`, `META_REVIEW_PAGE_TOKEN`.
  3. From the repo: `node EasyMod-backend/scripts/meta-review-api-test.js --dry-run` (validates config, zero network calls), then `node EasyMod-backend/scripts/meta-review-api-test.js`. The script is GET-only, calls `GET /debug_token` first for each token (app id, validity, expiry, required scope), sends `appsecret_proof`, performs `GET /me/businesses?fields=id,name`, `GET /{business-id}/owned_pages?fields=id,name` (user token) and `GET /{page-id}/posts?fields=id,message&limit=1` (Page token), and prints only endpoint, status, sanitized error code and timestamp. Exit code `0` means all checks passed; `1` a check failed; `2` invalid config. Never use it against production data.
  4. Check the App Dashboard API-testing/attribution state; Meta may take **up to 2 days** to credit calls. Record whether each permission shows a credited successful call. Submit the permission requests **within 30 days** of the successful calls (step 10).
- **Evidence to capture:** sanitized JSON-line script output (contains no tokens/secrets), a summary of each `debug_token` result (app id match, valid, scopes only — not the token), Dashboard API-testing screenshots/timestamps showing the credited calls, and the call timestamp used for the 30-day window.
- **Unblocks:** `permissions.business_management.callCredited` / `pages_read_engagement.callCredited` and attribution fields; the 30-day submission window; step 10.

## 4. Create the portfolio Login Configuration and set its ID and flag in the reviewer environment

- **Owner:** Founder creates the Login Configuration in the Meta Dashboard; Operator/Engineering sets the isolated reviewer environment variables.
- **Instructions:** Create a **new, distinct** Facebook Login for Business configuration for the portfolio path granting `pages_show_list`, `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`, `business_management` (server-side `config_id` only; no runtime `scope`). Do not modify the production standard configuration or production flags. In the isolated reviewer environment set `META_LOGIN_CONFIG_ID` (standard), `META_LOGIN_CONFIG_ID_PORTFOLIO=<new id>`, `META_PORTFOLIO_DISCOVERY_ENABLED=true`, and — if the reviewer flow needs standalone `pages_read_engagement` evidence — `META_PAGE_POST_REFERENCE_ENABLED=true` (default off everywhere else); pin `META_GRAPH_API_VERSION=v27.0` after checking current Meta docs. Verify `GET /api/channels/meta/oauth/capabilities` reports `portfolioDiscoveryEnabled: true`, `portfolioReason: null` and the expected `pagePostReferenceEnabled`.
- **Evidence to capture:** redacted Login Configuration ID and creation time; environment variable names with presence/booleans only (no secret values); capabilities response from the isolated environment; confirmation production values were untouched.
- **Unblocks:** reviewer-environment portfolio flow and Page post reference rehearsal; step 9; `reviewEnvironment.portfolioGateEnabled`.

## 5. Approve the privacy policy text and publish it

- **Owner:** Founder/legal approver; Engineering publishes through the normal release process after approval.
- **Instructions:** Review the draft changes to `EasyMod-frontend/src/app/components/PrivacyPolicy.tsx` delivered in a **separate commit marked for founder/legal approval** (rows for `pages_read_engagement` and `business_management`, data received/used/not-used text, retention rows, conditional-service status, updated date, DRAFT marker). Confirm the wording matches the code: read-only Page posts fetched live and not stored; Business Portfolio discovery held only in the 15-minute OAuth state and only selected Pages stored; no comments/followers/insights, no writes, no catalog/price/stock auto-fill, no ads/billing access. Approve or edit, remove the DRAFT marker in a follow-up change, and publish. Do not publish before approval.
- **Evidence to capture:** approval record (approver, date, version/hash of the text), published privacy-policy URL and screenshot showing both permissions and Last Updated date, confirmation the privacy-policy URL in Basic Settings points to it.
- **Unblocks:** privacy-policy consistency evidence; Data Use Checkup answers; step 10 submission copy.

## 6. In Basic Settings, confirm the data deletion URL, deauthorization URL and contact email

- **Owner:** Founder (Meta App Dashboard → Basic Settings).
- **Instructions:** Confirm the Data Deletion Request Callback URL is `https://api.easymod.tech/webhooks/meta/data-deletion` (public path rewritten to the internal `/api/webhooks/meta/data-deletion`; status page at `/webhooks/meta/data-deletion/status/<code>`), the Deauthorize Callback URL is `https://api.easymod.tech/webhooks/meta/deauthorize`, the contact email is verified, and the privacy-policy URL is the approved published policy. Do not rely on a null API field alone; read the live Dashboard. Repository tests now confirm both routes reject missing/malformed/wrong-secret/wrong-algorithm/expired `signed_request` values and return 503 when the app secret is unavailable.
- **Evidence to capture:** redacted Basic Settings screenshots with timestamps showing both URLs, verified contact email, and privacy-policy URL; note any discrepancy for engineering.
- **Unblocks:** `dashboard.basicSettingsVerified`, `dashboard.contactEmailVerified`, `dashboard.dataDeletionMechanismVerified`; Data Use Checkup.

## 7. Rotate the reviewer password exposed in the September PDF

- **Owner:** Founder/operator.
- **Instructions:** Treat every credential in the September review PDF as exposed. Choose a new unique password (no reuse; never written to Git, chat, tickets, recordings or docs), deliver it only through the approved private secret channel, verify the old password is rejected and the reviewer account remains active. Use a new random value as `META_REVIEW_MERCHANT_PASSWORD` for the isolated seed (step 9). No auth bypass or hardcoded login may be added.
- **Evidence to capture:** rotation timestamp, confirmation the old credential fails, reviewer account status (redacted), private delivery receipt reference (no password value).
- **Unblocks:** security hygiene for reviewer access; step 9 login rehearsal; Data Use Checkup/security evidence.

## 8. Decide whether the repo stays public (changing visibility can remove branch protection; re-check it)

- **Owner:** Founder decides; Engineering checks branch protection and records the result.
- **Instructions:** Read `17-exposure-scan.md` (file and line references only; no values recorded). Decide whether the repository stays public. If visibility is changed, immediately re-check that `main` branch protection still requires the PR checks (`PR Merge Gate`, `Security Scan`), blocks force-pushes/deletions, and requires review; restore any lost rule. Do not rewrite git history. If the scan finds a real live secret/PII, rotate/remove it through the owning system before any other action.
- **Evidence to capture:** dated visibility decision; branch-protection settings (screenshot/API response) before and after any visibility change; disposition of each scan finding (rotated/acceptable/removed).
- **Unblocks:** repository exposure decision and protection of the review path from an unprotected default branch.

## 9. Provision the reviewer environment and record the screencasts

- **Owner:** Operator/Engineering provisions the isolated environment; Founder/operator records the screencasts.
- **Instructions:** Follow `16-reviewer-environment.md` and `02-isolation.md`. Deploy the review build (this PR's merge SHA after merge) on dedicated non-production web/API origins with the existing TestApp (`4064125980563451`), separate PostgreSQL, six distinct Redis DBs or a dedicated instance, dedicated storage/workers, standard + portfolio Login Configurations, `META_PORTFOLIO_DISCOVERY_ENABLED=true`, `META_LOGIN_CONFIG_ID_PORTFOLIO=<step 4 id>`, `META_PAGE_POST_REFERENCE_ENABLED=true` only if needed for Page-post evidence, `META_HISTORY_PREVIEW_ENABLED=false`, fixed Graph version. Run migrations, then the guarded synthetic seed: `META_REVIEW_ENVIRONMENT=isolated META_REVIEW_SEED_CONFIRMATION=ISOLATED-REVIEW-SEED META_REVIEW_EXPECTED_DB_NAME=<isolated db> META_REVIEW_MERCHANT_PASSWORD=<private> node EasyMod-backend/scripts/seed-review-environment.js` (refuses production DB names; seeds the synthetic merchant/products only; creates no Meta channel, no customer data, no auth bypass). Rehearse `05-reviewer-steps.md` in a clean browser session including ordinary connect, portfolio granted/denied/partial/no-business, and Page post reference loading/empty/denied/revoked/error states; record the screencasts per `06-recordings.md` storyboards, redacting tokens/secrets/IDs. Fill the rehearsal record and name a cleanup/expiry owner.
- **Evidence to capture:** deployment receipt (build SHA, redacted isolated origins, DB name, flags/presence booleans), seed output (`REVIEW_ENV_SEED=PASS`, product count, `META_PAGE_CONNECTED=NO`, `AUTH_BYPASS=NO`), capabilities response, rehearsal table, screencast file references/hashes/durations, cleanup owner/expiry.
- **Unblocks:** `INACCESSIBLE_REVIEWER_FLOW` / `reviewEnvironment.*` issues; `permissions.*.recording`; step 10 submission.

## 10. Update Data Use Checkup answers, request Advanced Access and submit

- **Owner:** Founder (Meta App Dashboard), using engineering-provided copy and evidence from steps 1–9.
- **Instructions:** Reconcile Data Use Checkup answers with the approved privacy policy and actual code (data used only for the stated Messenger/portfolio/Page-post reference purposes; no ads, no sale, no AI training on Meta data; retention/deletion as published). Once step 1 clears the submission conflict and step 3 shows credited successful calls, request Advanced Access for `pages_read_engagement` and `business_management`; paste only policy-confirmed text from `04-submission-copy.md` (updated for the implemented read-only Page post reference where Meta confirms it is usable); attach/link the recordings from step 9; submit **within 30 days** of the successful calls. Do not claim uncredited calls, unrecorded screencasts or unapproved policy text. Record submission ID and timestamp.
- **Evidence to capture:** Data Use Checkup submitted timestamp/screenshots; Advanced Access request state and timestamp; App Review submission ID/status and exactly submitted answers/recording links; confirmation all five permission dispositions are settled.
- **Unblocks:** `dashboard.dataHandlingAnswersComplete`, `dashboard.canSubmit`; Meta review start.

## 11. After approval, decide on production activation and merchant testing

- **Owner:** Founder decides; Operator/Engineering execute only after all gates and the decision are recorded.
- **Instructions:** Review Meta's approval scope and conditions. Verify all twelve gates in `12-production-activation-rollback.md` have independent evidence, including a passing UAT matrix on an independent merchant (without App Role). Decide whether and which production settings change (`META_PORTFOLIO_DISCOVERY_ENABLED`, `META_LOGIN_CONFIG_ID_PORTFOLIO`, `META_PAGE_POST_REFERENCE_ENABLED`), keeping the three baseline permissions and existing merchant connections working without forced blanket reauthorization. Ensure rollback is ready and monitor after a staged activation; if the Page post reference is activated, confirm a Page token without the new grant degrades to the localized permission-denied message rather than affecting messaging.
- **Evidence to capture:** approval record (redacted), completed gate evidence table, merchant UAT results, activation/rollback decision record, post-activation health/error checks, merchant communication if needed.
- **Unblocks:** production activation and merchant rollout.

## What the 2026-12-24 repo-side PR added (no live verification claimed)

- `EasyMod-backend/scripts/meta-review-api-test.js` + tests — GET-only API test script with explicit Graph version/test asset IDs, `debug_token` first, `appsecret_proof`, four-field sanitized output and `--dry-run`.
- Read-only Page post reference: `meta-page-posts.service.js`, provider `listPagePosts`, `GET /api/channels/meta/:channelId/page-posts`, `META_PAGE_POST_REFERENCE_ENABLED` (default off), Inbox `PagePostReferencePanel` with Bangla/English loading/empty/permission-denied/revoked/error/partial states, tests.
- Portfolio-flow frontend test coverage for granted/denied/partial/no-business and the starting control; existing backend gates re-verified.
- Draft privacy-policy changes in a separate commit marked for founder/legal approval.
- GDPR route tests for bad signatures on `/webhooks/meta/data-deletion` and `/webhooks/meta/deauthorize`.
- `16-reviewer-environment.md` setup steps and `seed-review-environment.js` guarded synthetic seed.
- `readiness.json`, evidence register and this handoff updated; readiness preflight output recorded in the PR.
- `17-exposure-scan.md` — tree and git-history scan (file and line only; no history rewrite).

**No provider approval, qualifying API call credit, live TestApp isolation, recording, App Review submission, production activation or independent-merchant UAT is claimed complete.**
