# M03 Meta permission submission readiness — decision

**Checked:** 2026-12-22 23:45 UTC / 2026-12-23 05:45 Asia/Dhaka (initial inspection 22:39 UTC / 04:39 Dhaka)
**Packet freshness:** evidence valid through **2026-12-30 23:45 UTC** (recheck all time-sensitive Meta requirements immediately before founder submission)
**Main baseline inspected:** `dcd1c1427ed4d7541fdc5fbc853c9cb43d18e6e9`; merged M03 state at final verification: `b443c05838283e4f68e1d655c8383cf13c966ac5`
**Public backend from prior snapshot (not re-verified live):** `456faeb6` with 92 migrations

## Overall verdict

**META_REVIEW_BLOCKED**

The portfolio objective is implemented and the offline/synthetic engineering gaps in scope are closed by the PRs below, but **no live Meta evidence could be collected in this session**. There is no Meta Social Technologies connector configured in this environment, no authenticated access to the parent Dashboard or TestApp, and the brief forbids automating Facebook login or requesting credentials in chat. Every gate that requires provider facts, live calls, a reviewer-accessible environment or human captures remains open and is listed below.

This is not a conditional GO. Meta alone approves permissions.

## Exact requested set and dependency sequence

| Item | Status | Notes |
|---|---|---|
| Parent app alias | `saas-easymod` (from brief; **not independently verified** in Dashboard) | Prior approval covers only the historical baseline, not a new draft. |
| TestApp alias | `saas-easymod - TestApp` (from brief; **not independently verified**) | Existing app; never create a duplicate. Activity does not count on the parent. |
| Proposed new permission | `business_management` | Required for the existing opt-in Business Portfolio Page discovery flow; allowed use must be confirmed against Meta's current guidance. |
| Dependency permission | `pages_read_engagement` | **HOLD / unresolved.** Meta's reference lists it as a dependency of `business_management` (along with baseline `pages_show_list`). The app has no standalone operation for it. Do not add to the draft or Login Configuration until the founder obtains an authoritative dependency-only disposition. |
| Baseline preserved | `pages_show_list`, `pages_messaging`, `pages_manage_metadata` | Approved on parent per brief; no runtime scope negotiation added; fresh live baseline verification **NOT RUN**. |
| Excluded | `pages_manage_engagement`, Page content writes, Instagram, Ads, WhatsApp, insights, profile fields, history preview | Not requested; keep history preview disabled and outside the submission. |

## Binding policy decision points (require founder + Meta)

1. **`business_management` screencast mismatch.** Meta's permissions reference (retrieved 2026-12-22T22:05Z) lists screencast requirements about ads performance data (Impressions, Conversions, Spend, Clicks, Reach) and an allowed usage of managing business assets / claiming ad accounts. EasyModerator's workflow is owned-Page discovery, not ads. Do not invent an exemption or record unrelated ads data; a founder-ready Meta support question is in `04-submission-copy.md`.
2. **`pages_read_engagement` dependency treatment.** The same reference lists it as a dependency of `business_management` and describes post/follower content access with its own screencast requirement (Page post content). The repository previously held it for lack of a standalone operation. Determine whether Meta accepts a dependency-only justification or requires a separate eligible operation; if the latter and no legitimate operation exists, the portfolio request is blocked or must be staged.
3. **History preview** remains a separate disabled read-only feature. It is not part of this submission and must stay OFF in production (`META_HISTORY_PREVIEW_ENABLED=false`). Effective production runtime values are **UNKNOWN** (not inferable from public health, defaults or absent Actions variables).

## Parent vs TestApp evidence separation

| Question | Environment | State |
|---|---|---|
| Does the isolated TestApp behave safely and deterministically? | `saas-easymod - TestApp` + dedicated non-production web/API origins | **NOT RUN LIVE.** Offline preflight passes on a synthetic fixture only; bounded live verifier exists and refuses to run without `--confirm-live`. |
| Is the parent submission draft complete and are calls credited? | `saas-easymod` Dashboard | **NOT INSPECTED.** No live call attribution, no recording, no draft fields populated. Contact verification and data-deletion URL/callback state from the brief remain to be reconciled in Dashboard. |
| Can a reviewer reach the portfolio flow without operator help? | Authorized reviewer environment | **NO SUPPORTED PATH TODAY.** Production gates are documented OFF; there is no hidden reviewer bypass and none was added. A supported isolated/authorized reviewer build is required before GO. |

## Current completion state

- **Engineering PRs (all required checks green; merged):**
  - [#444](https://github.com/mr3826/easymoderator/pull/444) — narrow axios 1.23.0 high-advisory patch required for Security Scan; merged as `602789ae7905151cce707cfb3df3e79ac0aa15da`.
  - [#443](https://github.com/mr3826/easymoderator/pull/443) — T-04 mapping, malformed-200 handling, history caps, M2-06 controls, T-05/T-11 tests; merged as `736386bb66e348fe1f7f5519207a419307406fbb`.
  - [#442](https://github.com/mr3826/easymoderator/pull/442) — #437 trailing-dot hostname fix + bounded live verifier + Redis DB binding plumbing; merged as `a66fa1cc284c5bb59f67251c9b82a8df08ef040f`; #437 finding reply posted at [discussion r5025327022](https://github.com/mr3826/easymoderator/pull/437#discussion_r5025327022).
  - [#445](https://github.com/mr3826/easymoderator/pull/445) — this packet + deterministic `meta-review-readiness.js`; merged as `5928d38a53e94a3364876c11ba8c3cc0c84accfc`.
  - [#446](https://github.com/mr3826/easymoderator/pull/446) — separate secondary P1 Bangla product-switch fix (not part of the Meta review candidate); merged as `b443c05838283e4f68e1d655c8383cf13c966ac5`.
- **Dashboard draft:** not inspected; treat as **incomplete/unpopulated**. No attestation, transfer or submission was performed. **Submission by this agent: NO.**
- **Founder UAT:** DEFERRED. **PILOT_GO:** RESERVED FOR FOUNDER. **Meta approval for new permissions:** not requested — observed status: N/A / none.

## Smallest remaining steps (owner order)

1. **Founder — policy decision (no credentials needed).** Answer the two Meta policy questions in `04-submission-copy.md`, or authorize sending the drafted support question from the founder's own account (not sent by this agent). Decide `pages_read_engagement`: include with an accepted dependency-only justification, stage separately, or stop the portfolio request.
2. **Founder/operator — Dashboard inventory (parent `saas-easymod`).** Confirm app identity/business ownership, current privilege grant list, review requirements/draft state, contact email verification, privacy policy URL, data deletion URL/callback, app icon, webhook configuration, screencast requirements and compliance status. Save sanitized captures to approved private storage; record app alias, time and source.
3. **Founder/operator — isolated TestApp.** Authorize and configure dedicated non-production web/API origins with exact `/channels/oauth-callback`, `/webhooks/meta` → internal `/api/webhooks/meta`, distinct Login Configurations, six distinct Redis DBs (10–15) or a dedicated Redis instance, dedicated PostgreSQL, isolated storage/egress, secret injection, roles, scoped business and two owned Pages. Then run `node EasyMod-backend/scripts/meta-testapp-live-verifier.js --manifest <live-manifest.json> --confirm-live` and review every manual item privately.
4. **Founder/tester — live proof on the parent app.** Make the smallest legitimate qualifying API calls for each requested permission within 30 days of submission (allow up to 2 days for logging; verify Dashboard credit), complete the clean-session reviewer rehearsal, and capture compliant recordings per approved requirements. No real customer messages; no founder credentials to reviewers.
5. **Founder — finish and submit.** Paste approved copy, attest legal facts, click Submit. The agent must not perform this step.

## Evidence index

See `07-verification.md` for commands/PR evidence and the per-file index in this directory: `00-decision.md`, `01-permissions.md`, `02-isolation.md`, `03-scenarios.md`, `04-submission-copy.md`, `05-reviewer-steps.md`, `06-recordings.md`, `07-verification.md`, `readiness.json`.

## Resume checkpoint

- Worktree: `D:\easymod\_wt-m03-20261223` (clean branches listed above; primary `D:\easymod\easy-moderator` remains untouched/dirty from prior work).
- Resume after founder policy answer + operator Dashboard/TestApp evidence: re-run the readiness checker (`node EasyMod-backend/scripts/meta-review-readiness.js --bundle docs/meta-review-readiness-20261223/readiness.json`) and the bounded live verifier; update `readiness.json` with live references and timestamps; re-evaluate verdict. Do not repeat successful live mutations on resume.
