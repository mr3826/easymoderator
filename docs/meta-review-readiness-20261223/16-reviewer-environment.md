# 16 — Main App production review environment (allowlisted test shop)

**Status:** prepared 2026-12-24; **not deployed, not provisioned, not verified live**. This document replaces the earlier isolated TestApp reviewer-environment plan. No production flag, secret, Login Configuration, webhook, Dashboard field or repo-visibility change was made by the implementing PR.

## 1. Why the Main App runs on production

- **Main App identity:** `saas-easymod`, app ID `2040799330176198`. TestApp `4064125980563451` is **not** used for review testing or screencasts.
- **Webhook constraint:** the Main App's Messenger webhook callback points to production `https://api.easymod.tech/webhooks/meta` and **must not be redirected or changed**. An isolated non-production origin could not receive Main App webhook events without redirecting the production callback, which is prohibited.
- **Safer option selected:** run App Review testing on the production Main App, with **both new features limited to an allowlist of one production test shop ID**. Existing shops keep the existing Login Configuration and see no feature/UI/API change; they are not asked to reconnect. Test assets and the review merchant shop contain synthetic/test data only; no real customer conversations or unrelated Pages are used.
- **No production change yet:** this is a plan; the founder/operator executes steps 5–8 of `14-founder-handoff.md` only after approvals and deployment authorization.

## 2. Production facts and invariants

| Item | Value / rule |
|---|---|
| Main App | `saas-easymod` (`2040799330176198`) |
| Merchant app origin | Production `https://app.easymod.tech` (unchanged; do not use an isolated origin) |
| API origin | Production `https://api.easymod.tech` (unchanged) |
| Main App webhook callback | `https://api.easymod.tech/webhooks/meta` — **must not be redirected or changed** |
| Data deletion / deauthorize URLs | Existing production routes `https://api.easymod.tech/webhooks/meta/data-deletion` and `/deauthorize` (unchanged; reject bad signatures per existing tests) |
| OAuth redirect URI | Existing production redirect URI for the Main App (e.g. `https://app.easymod.tech/channels/oauth-callback`); unchanged |
| Standard Login Configuration | Existing production `META_LOGIN_CONFIG_ID` (historically `1685388446490514`; not reverified; do not modify). Existing shops keep this configuration. |
| Review (allowlisted) Login Configuration | New, distinct Main App Login Configuration with `pages_show_list`, `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`, `business_management`; server-side `META_LOGIN_CONFIG_ID_PORTFOLIO` only (no runtime `scope`). The allowlisted shop uses this config for its opt-in **Find Pages in a Business Portfolio** path. |
| Production flags (off until step 8) | `META_PORTFOLIO_DISCOVERY_ENABLED=false` and `META_PAGE_POST_REFERENCE_ENABLED=false` in the repo defaults; operator sets both to `true` as master switches only when enabling the review shop. `META_HISTORY_PREVIEW_ENABLED=false`, `META_USER_PROFILE_ENABLED=false`, no `META_DEBUG_WEBHOOKS`. |
| Graph version | Explicit `META_GRAPH_API_VERSION` (e.g. `v27.0`; pin after checking current Meta docs). Never rely on the provider default. |
| Database / Redis | Existing production PostgreSQL/Redis; no production data copy or parallel production schema. `20261224_001_meta_review_pilot_flags` is additive and default-off. |
| Review shop allowlist | `shop_pilot_features.meta_portfolio_discovery=true` and `meta_page_post_reference=true` for the review shop only; all other shops/rows default false. |

## 3. Per-shop allowlist (reuses ADR-0009 `shop_pilot_features`)

The existing platform-controlled per-shop rollout table (`shop_pilot_features`) is reused; no new rollout mechanism was invented.

- Migration `EasyMod-backend/src/database/migrations/20261224_001_meta_review_pilot_flags.js` adds two additive `BOOLEAN NOT NULL DEFAULT FALSE` columns:
  - `meta_portfolio_discovery`
  - `meta_page_post_reference`
- Default/missing row = **off**. The two env flags remain global **master switches**. Effective availability is:
  - portfolio: env `META_PORTFOLIO_DISCOVERY_ENABLED` **AND** shop flag `meta_portfolio_discovery` **AND** valid distinct `META_LOGIN_CONFIG_ID_PORTFOLIO`; otherwise `{ available: false, reason: null }` (the exact pre-feature response).
  - Page post reference: env `META_PAGE_POST_REFERENCE_ENABLED` **AND** shop flag `meta_page_post_reference`; otherwise `409 FEATURE_DISABLED` for that shop.
- Enforcement is **server-side** in `meta-portfolio-discovery.service.js`, `meta-oauth.controller.js`, `meta-oauth.service.js` (initiate + callback re-check) and `meta-channel.controller.js`. Frontend controls are UX only and are hidden when the shop-scoped capability is false.
- An unlisted shop receives `portfolioDiscoveryEnabled: false, portfolioReason: null, pagePostReferenceEnabled: false` from `GET /api/channels/meta/oauth/capabilities`: its screen, endpoints and reconnect state are unchanged; it is not asked to reconnect.
- Operator sets flags through the audited SUPER_ADMIN surface: Admin UI (Founder pilot approval gates) or `PATCH /api/admin/shops/:shopId/pilot-features` with `{ "meta_portfolio_discovery": true, "meta_page_post_reference": true }`. `POST /api/admin/pilot-features/disable-all` flips every pilot flag off as a global kill switch (do not use casually if other approved pilots depend on it).
- Rollback: set both fields false for the review shop (or restore the previous row state), then optionally set the two env master switches false. Existing merchant rows are never touched.
- Do **not** run `EasyMod-backend/scripts/seed-review-environment.js` against production. That guarded script is for isolated non-production rehearsal only and intentionally refuses production-looking database names. Create the production review merchant/shop through the normal signup/shop setup flow with synthetic/test products and no real customers; never add an auth bypass or hardcoded login.

## 4. Provisioning sequence (operator; after the approvals in `14-founder-handoff.md`)

1. **Confirm Main App/admin prerequisites:** Main App `saas-easymod` is Live; Tester added to the Main App; Tester has full control of Test Page; Test Portfolio exists with Tester as admin and owns Test Page; Test Page has a few text posts; second role account ready for test messages. Do not change the Main App webhook URL or redirect it.
2. **Create the Login Configuration:** create a new Main App Login Configuration containing the five review permissions; store its ID privately as `META_LOGIN_CONFIG_ID_PORTFOLIO`. Keep the existing `META_LOGIN_CONFIG_ID` configuration unchanged for existing shops. Re-check redirect URI matches production. No runtime `scope` anywhere.
3. **Create the production review merchant/shop:** dedicated shop + EasyModerator test merchant login with synthetic data only (no real customer conversations/products); record the shop ID and merchant email in the private store. Choose a unique password; enter it only privately (never repo/PR/chat/screenshots).
4. **Deploy the approved build:** merge only the approved PRs, then run the normal manual production deployment gates (`workflow_dispatch` with the approved `DEPLOY-<sha>`/environment approval) for the merged SHA that includes the allowlist migration and Meta changes. Run migrations; verify health/version. **Do not** auto-deploy or redirect webhooks.
5. **Set server-side configuration:** production secret values for Main App app id/secret, existing `META_LOGIN_CONFIG_ID`, new `META_LOGIN_CONFIG_ID_PORTFOLIO`, explicit `META_GRAPH_API_VERSION`; set `META_HISTORY_PREVIEW_ENABLED=false`, `META_USER_PROFILE_ENABLED=false`; keep webhook callback URLs unchanged.
6. **Enable master switches + per-shop allowlist only for the review shop:** set `META_PORTFOLIO_DISCOVERY_ENABLED=true` and `META_PAGE_POST_REFERENCE_ENABLED=true`; set `meta_portfolio_discovery=true` and `meta_page_post_reference=true` only on the review shop's `shop_pilot_features` row. Do not enable any other shop. Keep `meta_portfolio_discovery`/`meta_page_post_reference` absent/false everywhere else.
7. **Verify isolation before recording:** with the review merchant session, `GET /api/channels/meta/oauth/capabilities` returns `portfolioDiscoveryEnabled: true`, `portfolioReason: null`, `pagePostReferenceEnabled: true`; with a control non-allowlisted shop (or a second test shop left off the allowlist), the same endpoint returns those fields false/null and the channel connection screen shows no portfolio control and no reconnect prompt. Confirm existing channels/shops do not require reconnect. Rehearse `05-reviewer-steps.md` in a clean browser session.
8. **Set reviewer instructions:** in the Meta Dashboard private form, use the EasyModerator test merchant login email and enter its password privately in the form; provide **no** Facebook login credentials and no founder credentials. Instruction wording is prepared in `04-submission-copy.md` / `05-reviewer-steps.md`.
9. **Record:** follow `06-recordings.md` one continuous flow; no tokens, real customer data, unrelated Pages or IDs on screen.
10. **Cleanup/expiry:** after submission/decision, disable the review shop's two pilot flags (audited), remove the temporary reviewer access if no longer needed, and record owner/rollback. Optionally set the env master switches false if the feature is not approved for production; leave the production webhook/redirect unchanged.

## 5. Reviewer login and access rules

- Provide an **EasyModerator test merchant login** for the allowlisted production review shop: merchant email in the Meta review instructions; password entered privately in the Meta form. Never put the password in the repository, PR, chat, screenshots or recordings.
- **Never provide Facebook login credentials.** The Tester/Test Page/Test Portfolio setup (steps 1–4 of `14-founder-handoff.md`) and the Tester/second role account are used by the founder/operator to prepare and record the continuous flow; reviewers use their own Meta access plus the EasyModerator test merchant login. Do not include founder credentials or tokens.
- The review merchant shop shows only synthetic/test data and the Test Page; no other merchants' conversations, Pages or products are visible.

## 6. Evidence to capture

- Deployment receipt (SHA, timestamp, approval actor) and migration applied.
- Redacted flags/presence booleans (`META_PORTFOLIO_DISCOVERY_ENABLED`, `META_PAGE_POST_REFERENCE_ENABLED`, `META_LOGIN_CONFIG_ID_PORTFOLIO` present, existing config unchanged, webhook URL unchanged).
- Allowlist row for review shop only (shop ID in private store; admin audit entry); default-off confirmation for control shop.
- Capabilities responses for review shop (true) and control shop (false/null, no reconnect) with timestamp; admin UI/API audit log.
- Rehearsal record in `05-reviewer-steps.md`; screencast hashes/durations; cleanup owner/expiry.

## 7. Blockers still open (do not report ready)

This environment is not provisioned or live-verified. App Review submission remains blocked by the pre-existing Meta ticket/eligibility issues in `00-decision.md`; production flags remain off; the privacy draft PR #451 must be approved/merged/deployed before submission; API calls remain uncredited/not executed; no screencast exists yet; no production review shop/allowlist entry exists yet.
