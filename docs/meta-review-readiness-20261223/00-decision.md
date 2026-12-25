# 00 — Decision

**Bundle:** Meta App Review readiness (M03, revised mission 2026-12-23)
**Checked:** 2026-12-23 07:55 UTC (13:55 Asia/Dhaka)
**Freshness window:** expires 2026-12-30 07:55 UTC
**Baseline inspected:** `d971aab6d26e29f5b9d1a601241b0401dd1794a0` (`origin/main` before PR #448)
**Merged engineering state (verified on `origin/main`):** PR #448 squash-merged as `5f4e58ea16e2a13e5bd66009a0761af2e02811ca` (reviewed head `18ec823c2131b035251bad63606f0fe3b3e91b6c`; includes `045b1101` and `b20a0f43`)
**M03 workstream state:** **PROVIDER_RESPONSE_WAITING** — engineering closure complete; no further speculative troubleshooting, API experiments, polling or implementation until new Meta evidence.
**Owner frame:** EasyModerator CTO / Meta platform integration architect / security reviewer / independent auditor
**Authority:** founder retains final authority over permission submissions, production activation, architectural changes and pilot launch.

## 2026-12-24 founder authorization (limited suspension lift)

The founder lifted the M03 suspension **only** for the bounded repo-side work items in the 2026-12-24 brief:

1. read-only Meta API test script (GET only, env tokens, `debug_token` first, `appsecret_proof`, sanitized output, `--dry-run`);
2. read-only Page post reference for `pages_read_engagement` behind a default-off flag (building it is explicitly authorized **without waiting** for Meta's answer);
3. verification/fixes for the portfolio flow behind `META_PORTFOLIO_DISCOVERY_ENABLED` and `META_LOGIN_CONFIG_ID_PORTFOLIO`, including granted/denied/partial/no-business coverage;
4. draft privacy-policy changes for both permissions in a separate commit marked for founder/legal approval;
5. compliance tests confirming bad signatures are rejected by both GDPR webhook routes;
6. isolated reviewer environment setup steps, synthetic seed, updated reviewer material, `readiness.json`, evidence register and preflight run;
7. tree and git-history exposure scan (report file and line only; no history rewrite).

Guardrails unchanged: branch + PR only (no merge/deploy), no production flag/secret/Login Configuration/webhook/dashboard/visibility change, no App Review submission, no new Meta ticket, three baseline permissions and existing merchant connections preserved, no runtime `scope`, no secrets/PII printed/logged/committed, no mock/HTTP 200 reported as live verification. Meta-dependent steps remain **PROVIDER_RESPONSE_WAITING**; the overall verdict remains **META_REVIEW_BLOCKED**.

### 2026-12-24 follow-up authorization (Main App review path)

The founder's follow-up brief authorizes bounded repo-side work on PR #450: fix the Page post partial warning; move the unapproved privacy draft out of #450 into a separate draft PR (#451, new commit, must be approved/merged/deployed before submission); replace the TestApp review plan in `14-founder-handoff.md`, `16-reviewer-environment.md`, `05-reviewer-steps.md` and `06-recordings.md` with the **Main App production review path** (Main App `saas-easymod`/`2040799330176198`; webhook callback `https://api.easymod.tech/webhooks/meta` must not be redirected); reuse the existing `shop_pilot_features` per-shop rollout mechanism as the allowlist for both new Meta features (default false, enforced server-side); document that the allowlisted shop uses the new five-scope Main App Login Configuration `META_LOGIN_CONFIG_ID_PORTFOLIO` while existing shops keep the current `META_LOGIN_CONFIG_ID`; extend the GET-only API test script/runbook to confirm Main App identity, all five scopes and Test Page/Test Portfolio access with sanitized output; update the continuous screencast script and reviewer login instructions (EasyModerator test merchant login, password entered privately in the Meta form, no Facebook login credentials). Guardrails above still apply; no production flags/rows/secrets/webhook/dashboard/visibility change, no merge/deploy, no App Review submission, no live Meta call.

### 2026-12-25 scope decision (part 2 of 2 implementation)

The founder approved the past-Messenger-chat import into the normal inbox and superseded the read-only Page post reference and the history preview (both removed from backend/frontend/tests; existing migrations/columns kept). The import is gated server-side by `META_HISTORY_IMPORT_ENABLED` **and** per-shop `shop_pilot_features.meta_history_import` (both default off), runs only for Pages connected through the portfolio Login configuration (`meta_channels.connection_path='portfolio'`), imports conversations updated in the last 90 days (max 200 per Page, latest 20 messages each) as read-only partial history, downloads no attachment files (placeholder metadata only), excludes imported rows from AI/order context, unread/needs-reply, usage billing, analytics, notifications and live events, and follows existing disconnect/deletion/deauthorization behavior. The ordinary `META_LOGIN_CONFIG_ID` is unchanged; ordinary Reconnect for a history-enabled shop uses the portfolio configuration and never silently drops the grant. The privacy policy update (past messages read and stored; how far back; deletion; `pages_read_engagement` for conversation history; Page post wording removed) is in a separate draft PR and must be approved/merged/deployed before submission. Guardrails above still apply: no merge/deploy, no production settings/Meta configuration changes, no App Review submission, no live Meta call; everything is synthetic/local until the allowlisted production rehearsal.

## Overall verdict

**`META_REVIEW_BLOCKED`** — engineering fixes and readiness documentation are substantially improved, but Meta administrative, permission-eligibility, API-testing, reviewer-environment and production-activation readiness are not satisfied. The app must **not** be described as App Review-ready or production-ready for the five-permission target yet.

| Readiness dimension | Verdict | Basis |
|---|---|---|
| Engineering readiness | **CLOSED — MERGED (PR #448)** | Code merged to `origin/main` as `5f4e58ea` after reviewed head `18ec823c` passed required CI checks and branch protection (`PR Merge Gate`, `Security Scan`). O14 **FIXED** (explicit transaction ownership + 34/34 focused tests); O16 **PARTIALLY_FIXED** (accepted bounded process-local dedupe residual while `META_USER_PROFILE_ENABLED` remains disabled by default; distributed concurrency is a pre-activation review requirement, not an immediate task). Some pre-existing repository type errors remain outside changed files; no live provider run claimed. |
| Meta administrative readiness | **BLOCKED** | Latest supplied parent response: current submission `2254673688788760` is `UNSUBMITTED`, `pending:false`, submitted time null, requested privileges none, `can_submit:false` with blocking reason "Cannot submit to App Review while a previous submission is in review." This contradicts the historical 2026-12-10 `ACTIONED`/`can_submit:true` snapshot. Support ticket already submitted, awaiting response (`SUBMITTED_AWAITING_META_RESPONSE`; case ref/timestamp not yet recorded). |
| API testing readiness | **BLOCKED** | Official requirement verified (≥1 successful API call per permission within 30 days; attribution up to 2 days). Supplied diagnostics say `api_testing: NOT_STARTED`, 0 of 1 successful calls for both new permissions. Calls mapped in `09-api-testing-plan.md`; no authorized Meta token/test assets available here; none executed. |
| TestApp readiness | **NOT READY / BLOCKED** | Existing TestApp `saas-easymod - TestApp` / `4064125980563451` confirmed present (do not create another); `NO_SUBMISSION`, empty privileges, Business Verification not passed. Synthetic isolation preflight and bounded verifier tests pass offline, but no isolated live TestApp environment/credentials/assets were provisioned or verified (`02-isolation.md`). |
| App Review submission readiness | **NOT READY / BLOCKED** | Submission blocked by provider state; `business_management`/`pages_read_engagement` requestability/eligibility contradiction unresolved; required recordings absent; reviewer environment does not exist; privacy policy currently describes only three permissions. No submission attempted. |
| Production activation readiness | **NOT READY — PLAN ONLY** | `12-production-activation-rollback.md` documented; twelve gates unverified; production flags/configs/permissions unchanged; five-permission grants/runtime not verified. |
| Independent merchant onboarding readiness | **NOT VERIFIED / BLOCKED** | No live UAT for independent merchants without App Role; merchant test matrix and measurable pass/fail criteria prepared in `12-production-activation-rollback.md`; live TestApp prerequisites unresolved. |

## Five-permission decision summary (target baseline)

Founder-approved target: preserve the three approved permissions and pursue `pages_read_engagement` and `business_management`. This target is a **policy/engineering goal**, not confirmation of current requestability, approval, token grant or runtime authorization.

| Permission | Latest reported state | Disposition | Verdict / blocker |
|---|---|---|---|
| `pages_show_list` | Advanced Access approved (historical live, parent) | **Preserve** | Approval preserved; preserve baseline config; fresh dashboard/token proof pending |
| `pages_manage_metadata` | Advanced Access approved (historical live, parent) | **Preserve** | Same |
| `pages_messaging` | Advanced Access approved (historical live, parent) | **Preserve** | Same; documented `MESSAGING` + `MODERATE` Page-task rule vs code check requires live validation |
| `pages_read_engagement` | Standard Access reported true; Advanced Access absent; tier BASIC; `requirements:["ACCESS_VERIFICATION"]`; `eligible_actions:[]`; `supporting_use_cases:[]`; `api_testing:NOT_STARTED`, 0/1; prerequisite `api_testing_required` + `pages_show_list` | **Pursue (founder-approved)** | BLOCKED — eligibility/API-testing/submit blocker/support response; dependency of `business_management`, prerequisite `pages_show_list`; standalone read-only Page-post reference built repo-side 2026-12-24 behind a default-off flag, live behavior unverified (`15-conditional-product-opportunity.md`) |
| `business_management` | Same supplied diagnostics; no historical privilege entry in Dec 10 `review_privileges` | **Pursue (founder-approved)** | BLOCKED — dependency of `pages_messaging`/`pages_show_list` per overview, required for Messenger use case; screencast ads-wording mismatch unresolved |

## Binding operating decisions

- **Target set:** five permissions above; do not dismiss either new permission solely because EasyModerator lacks an existing feature. Preserve existing three approvals throughout.
- **Support ticket:** SUPERSEDED/CLOSED TO NEW TICKETS — founder already submitted the Meta Developer Support request covering (1) missing requestable permissions, (2) retired `ACCESS_VERIFICATION` requirements, (3) API testing prerequisites, (4) contradictory App Review eligibility, (5) current Tech Provider classification/migration status, (6) dependency-specific App Review/screencast requirements. Status **`SUBMITTED_AWAITING_META_RESPONSE`**; reference/timestamp not yet recorded. Do not duplicate, resend or instruct the founder to repeat it.
- **Access Verification:** official legacy page (retrieved 2026-12-23) says "Access Verification is no longer required" and the Oct 9, 2026 retirement notice is referenced; however the accessible Permissions reference, App Review guide and Messenger use-case page still contain conflicting access-verification/Tech-Provider wording, and diagnostics still report `requirements:["ACCESS_VERIFICATION"]`. Do not claim the retirement caused the submission blocker; do not initiate/await the retired process; do not change classification. Meta response must reconcile this.
- **App Review state:** do not cancel drafts, delete submissions, change app classification or attempt unsupported administrative workarounds. Current blocker appeared after the Dec 10 snapshot if both observations are accurate.
- **Token/config safety:** preserve configuration-driven OAuth (`config_id` server-owned); never add runtime `scope` parameters to Login Configurations; never replace production Login Configuration 1685388446490514 (existing user token) or modify preserved Business Integration System User config 35885387384409543 without explicit authorization; reverify both before relying on them (not re-read this run). Do not treat Business Portfolio ownership/membership as permission to connect or message through a Page.
- **Evidence discipline:** no live provider call, HTTP 200, mock run or TestApp activity is reported as parent-app App Review evidence. TestApp activity never counts as parent-app testing completion.
- **Scope limits:** no new Meta application; no duplicate ticket; no retired Access Verification application; no unrelated ads/content feature; no production deployment/activation/flag change; no App Review submission; no permission revocation; no secrets/PII in docs, commits, logs or screenshots; no synthetic evidence presented as live.
- **Conditional product work:** the read-only merchant Page post reference workflow for `pages_read_engagement` was **built repo-side behind a default-off flag** on 2026-12-24 under the founder's limited authorization above (`15-conditional-product-opportunity.md`). It is not activated in production and no live provider call was made. Business Asset User Profile Access remains a separate future workstream; customer-profile enrichment stays opt-in/OFF.

## Current application inventory and evidence separation

| Item | Value known | Verification state |
|---|---|---|
| Parent app | `saas-easymod`, ID `2040799330176198`, Business, Live, Business Portfolio `HexaByte Technologies` / `1268762121859445` | Founder-supplied latest inventory + historical provider evidence (2026-12-10: live_mode). Not independently re-read this session. |
| Parent compliance | No open violations or required actions; Business Verification passed in latest supplied requirements response; historical 2026-12-10: compliant, 0 violations/actions, `business_verification_passes:true` | Founder-supplied latest + historical provider evidence; current Dashboard not accessed. |
| Previous approved submission | `2046630626259735`, approved September 20, 2026 (historical evidence `submitted_time` epoch 1789279443, completed epoch 1789918679; status ACTIONED) | Historical provider evidence (2026-12-10 package). |
| Current App Review response (supplied) | Submission `2254673688788760`, status `UNSUBMITTED`, pending false, submitted time null, requested privileges none/empty, `can_submit:false`, blocking reason "Cannot submit to App Review while a previous submission is in review." | Founder-supplied latest provider observation; not independently reproduced. |
| Existing TestApp | `saas-easymod - TestApp`, ID `4064125980563451`, `NO_SUBMISSION`, privileges empty, Business Verification not passed | Brief latest + historical evidence 2026-12-10 (dev_mode, empty privileges, BV false). Do not create another app. |
| Historical Login Configurations | Production user access token config `1685388446490514`; preserved Business Integration System User config `35885387384409543` | Supplied inventory; **not reverified**; do not modify without explicit authorization. |
| Historical evidence package | `EasyModerator-Meta-Review-Kit.zip`, dated 2026-12-10, revision `6b4561ce` | Original archive preserved and inspected; superseded where conflicting with this mission (see `13-historical-review-kit-reconciliation.md`). |
| Current build under test | `91d5e9a7` (PR #448; includes `045b1101`, `b20a0f43`) plus this docs bundle | Focused transaction/profile tests 34/34 pass; prior full local/CI checks pass; CI status for review correction recorded in `07-verification.md`. |

## Work-recovery and ownership boundary

- Active worktree: `D:\easymod\_wt-m03-20261223`, branch `fix/meta-m03-five-permission-reconciliation-20261223`, created from `d971aab6` (clean tree before changes). No uncommitted changes were found at start; prior M03 PRs #442–#447 remain intact on main.
- The container root `D:\easymod` is not a git repo; unrelated worktree `D:\easymod\easy-moderator` has pre-existing dirty deletions and was **not** modified. No other agents/branches/worktrees were interrupted.
- Work performed under earlier/incorrect constraints included active docs asserting `pages_read_engagement` HOLD/not-justified, `business_management` outside review scope, and a DRAFT support question. Valid engineering/evidence was preserved; conflicting active instructions were reconciled to the founder-approved five-permission strategy without destructive resets (see `01-permissions.md`, `04-submission-copy.md`, and active-doc addenda).
- PR / commit references: PR [#448](https://github.com/mr3826/easymoderator/pull/448) **MERGED** (squash) at `2026-12-23T07:51:47Z`; reviewed head `18ec823c2131b035251bad63606f0fe3b3e91b6c`; merge commit on `origin/main` `5f4e58ea16e2a13e5bd66009a0761af2e02811ca`; included code commits `b20a0f437d10dee46be320a1efd7ac3d996eaa1f` (privacy/profile fixes), `045b1101e433d98d8070eda5722c3d7b27c6ab4d` (safe opaque customerId validation), `91d5e9a78d3726ac3831b49c984f1bc1d3b03869` (explicit transaction ownership for locked profile read + update). Branch protection was not bypassed; head was unchanged at merge; no concurrent `main` change or active agent session existed. This packet update is a docs-only closure commit.

## Controlled A/B/C comparison

Methodology retained and documented in `10-abc-comparison-plan.md`: Configuration A = three baseline permissions; B = A + `pages_read_engagement`; C = B + `business_management`. Same isolated TestApp, build, Graph version, identities/assets, consent cache reset. **Not executed**; configuration eligibility/IDs and isolated TestApp environment are blocked. A successful A run does not waive mandatory five-permission requirements or grant Advanced Access.

## Completion state and smallest remaining steps

Engineering-readiness work for M03 is **CLOSED and merged** (PR #448 → `5f4e58ea` on `origin/main`); M03 is now in **PROVIDER_RESPONSE_WAITING** state. Meta-dependent P2 items remain blocked. No further M03 engineering work, speculative troubleshooting, repeated API experiments, or polling should proceed until new evidence arrives from Meta. The remaining externally gated sequence is:

1. Founder waits for / forwards Meta support response (already submitted; do not duplicate) and resolves App Review submission blocker with Meta.
2. Verify Dashboard compliance fields (contact email, deletion URL/deauth, current privileges/diagnostics) and rotate exposed reviewer credentials; approve privacy-policy/legal updates.
3. Execute mapped parent-app API calls on controlled assets and verify attribution (up to 2 days) after eligibility/access is available.
4. Provision/validate isolated TestApp environment and run A/B/C comparison, reviewer-environment rehearsal, and UAT matrix.
5. Record final permission-specific screencasts after Meta answers; obtain founder approval; submit App Review only when eligibility and evidence are complete.
6. Activate production permissions only after all twelve gates and founder authorization; preserve baseline approvals and existing merchant continuity.
Full prioritized actions: `14-founder-handoff.md`.

## Evidence index

- `readiness.json` — deterministic readiness bundle (machine-checked)
- `01-permissions.md` — five-permission requirement/dependency matrix and permission-specific decisions
- `02-isolation.md` — TestApp isolation design, offline validation and blockers
- `03-scenarios.md` — historical risk/scenario coverage and synthetic results
- `04-submission-copy.md` — per-permission copy, support ticket record, prohibited claims
- `05-reviewer-steps.md` — reviewer environment design and rehearsal status
- `06-recordings.md` — per-permission storyboards and recording status
- `07-verification.md` — changes, tests, CI status and verification commands
- `08-evidence-register.md` — single consolidated evidence register with categories
- `09-api-testing-plan.md` — qualifying API call prerequisites and candidates
- `10-abc-comparison-plan.md` — controlled A/B/C methodology and status
- `11-compliance-audit.md` — compliance/config audit and founder attestation boundaries
- `12-production-activation-rollback.md` — activation gates, UAT matrix, rollback
- `13-historical-review-kit-reconciliation.md` — Dec 10 vs current App Review and risk dispositions
- `14-founder-handoff.md` — concise prioritized founder actions
- `15-conditional-product-opportunity.md` — `pages_read_engagement` read-only Page post reference (built 2026-12-24, flag off)
- `16-reviewer-environment.md` — Main App production review environment for the allowlisted test shop (replaces the isolated TestApp plan; prepared, not provisioned; guarded isolated seed remains non-production rehearsal only)
- `17-exposure-scan.md` — tree and git-history exposure scan (file and line only; no history rewrite)

## Resume checkpoint

- Merged main: `5f4e58ea16e2a13e5bd66009a0761af2e02811ca` (PR #448, from reviewed head `18ec823c2131b035251bad63606f0fe3b3e91b6c`).
- M03 state: `PROVIDER_RESPONSE_WAITING`; distribution concurrency review for profile enrichment is a **pre-activation requirement**, not immediate work.
- Next actor: founder/operator only after new evidence from Meta (support response / restored submission eligibility) or explicit authorization; then Dashboard/API-testing prerequisites, isolated TestApp, A/B/C, reviewer environment and activation gates.
- Do not re-open speculative M03 engineering work without new evidence.
