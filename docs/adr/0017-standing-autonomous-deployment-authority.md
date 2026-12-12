# ADR-0017: Standing Autonomous Deployment Authority for Approved Missions

Status: Accepted<br>
Date: 2026-12-13<br>
Owners: Engineering + Founder<br>
Amends: `CONTRIBUTING-AI.md` §3 human-gate list (production deployment approval and
deploy-gate operation move from per-release approval to standing founder-approved authority)

## Context

The founder issued a standing directive (2026-12-13): approved missions execute
autonomously end to end — discovery → implementation → validation → PR → merge →
production deploy → runtime verification — with **no repeated human checkpoints for
routine qualified releases**. The terminal engineering verdict for such a mission is
`DEPLOYED_RUNTIME_VERIFIED_FOUNDER_REVIEW_READY`; business acceptance and `PILOT_GO`
remain founder-owned decisions.

Until now `CONTRIBUTING-AI.md` §3 required a per-release human gate for production
deployment approval and for arming `PRODUCTION_DEPLOY_ENABLED`. In practice the founder
granted those approvals window by window (M12, M01, and earlier release windows), which
added no safety beyond the mechanical guards — the gate's protection lives in the
workflow conditions, environment approval, digest pinning, and rollback floor, not in
the calendar delay. What the directive changes is **who may pull the trigger for an
already-approved mission**, not **what has to be true before and after**.

The M12 storefront window (2026-12-12/13) exercised the full loop under this
understanding — dispatch → environment approval → deploy → runtime verification →
disarm — proving the mechanics work end-to-end without a mid-window human pause.

## Decision (founder-approved 2026-12-13)

For any **approved mission** (a scoped mission the founder has accepted the plan for),
engineering — including a coding agent operating under this authority — MAY, without a
new per-release approval:

- implement, test, push, open, and (when required contexts are green on the exact head)
  squash-merge the mission PR;
- compute and record immutable image digests for the merged SHA;
- own an exclusive production release window for the mission (one writer per surface,
  one window at a time — see Consequences);
- dispatch the paired release with the exact `DEPLOY-<full main SHA>` confirmation
  marker, arm `PRODUCTION_DEPLOY_ENABLED` for the window, approve the `production`
  environment for the run, and **re-arm the gate to `false` with an effective-state
  read-back immediately after the window**;
- execute the two-stage window: restore-floor stage → paired promotion stage, with
  digest-pinned images only;
- run bounded **synthetic** production verification (synthetic review-shop orders,
  replay proofs, count-only secret checks — never real merchant data, never outbound
  sends beyond explicitly whitelisted opt-out proofs);
- roll back to the recorded floor if verification fails (fail-safe behavior of the
  workflow itself is unchanged);
- restore branch protection / configuration if a window temporarily altered it;
- commit deployment receipts and feature-register updates documenting the window.

### What does NOT change — the guards stay armed

This authority grants **trigger ownership**, not guard relaxation. Every mechanical
protection remains mandatory and untouched:

- `PRODUCTION_DEPLOY_ENABLED` still defaults to `false` and must be read back as `false`
  after every window; a dispatch while `false` still silently skips the deploy.
- Exact-SHA binding: the dispatch must carry `DEPLOY-<full main SHA>`
  (`.github/workflows/ci-cd.yml` deploy job `if:` block, `inputs.deploy_confirmation ==
  format('DEPLOY-{0}', github.sha)`, `vars.PRODUCTION_DEPLOY_ENABLED == 'true'`, main
  ref, CI-result conjunction) and the restore-floor job mirrors the same conjunction
  (`ci-cd.yml` `deploy.if` ~line 1762, `restore-floor.if` ~line 3260).
- The `production` GitHub environment still requires reviewer `mr3826`
  (`required_reviewers: [mr3826]`, `prevent_self_review=false`).
- Rollback-floor, digest-equality, provenance, and render-site guarantees remain pinned
  by `EasyMod-backend/src/security/__tests__/workflow-deploy-guard.test.js`
  (e.g. "Stage 2 promotion requires an exact pair and a patched reader rollback floor",
  "build and deploy jobs are restricted to main", "pull requests can run tests but
  cannot build deployable images", "renders the web-sessions flag and dedicated TOTP key
  at both production render sites").
- All CI, security-scan, tenant-isolation, and branch-protection gates remain exactly as
  `CONTRIBUTING-AI.md` §3 defines them for merges.

### Escalation boundaries — human gate RETAINED (unchanged list, restated)

A human (founder) decision is still REQUIRED before:

- destructive production data operations;
- any action that requires administrative permissions the current identity does not have;
- commercial-policy changes, including production AI-mutation / automation-mode
  activation (these are commercial decisions, not routine releases);
- any new Meta permission request or app-review scope change;
- secret disclosure, custody, or rotation;
- any branch-protection bypass;
- cross-tenant or security exceptions;
- irreversible infrastructure actions;
- explicit architecture exceptions to the normative documents.

Business acceptance, founder UAT sign-off, and any `PILOT_GO` remain founder-owned and
are never implied by a deployment receipt.

### Parallel-agent discipline

- **One writer per surface.** No two concurrent sessions may edit the same file set,
  mission record, register, or shared guard.
- **Exclusive production ownership.** Exactly one session holds the deploy window at a
  time; a session discovering an unexpected branch/workflow advance outside its own
  writes stops and escalates rather than racing.
- Receipts and registers are appended per mission through their own PRs — never edited
  retroactively by a later mission.

## Platform-permission statement

The `production` environment (id `19839163724`) is already configured as this authority
assumes: `required_reviewers: [mr3826]`, `prevent_self_review=false` (self-approvable by
the account holding the mandate), branch policy present. The operating CLI identity is
the founder's own authorized account `mr3826` (scopes `repo`, `workflow`). The agent
acts **as** that identity **under the founder's explicit standing mandate** — there is no
impersonation and no shadow credential. **No additional administrative configuration is
required to execute this authority; existing environment and repository configuration are
unchanged by this ADR.**

## Evidence (pilot window run under this model)

M12 storefront two-stage window, 2026-12-12 UTC (founder-mandate day 2026-12-13):

- Stage 1 restore-floor run `49030588606` → floor pair confirmed and host healthy;
- Stage 2 paired promotion run `49031524319` → environment deployment `8502857575`
  (`production`, self-approved under `mr3826`), deploy job success 22:15:26Z;
- full runtime verification battery and residuals:
  [`docs/storefront-excellence-v1/07-deployment-receipt.md`](../storefront-excellence-v1/07-deployment-receipt.md);
- gate read back `PRODUCTION_DEPLOY_ENABLED=false` (verified again 2026-12-13 via
  repository-variables API).

## Consequences

- Routine qualified releases inside an approved mission no longer wait for a founder in
  the loop; the loop's output is a receipt the founder reviews, not a request the founder
  answers.
- The operator duty sequence (arm → dispatch → approve → verify → disarm + read-back) is
  mandatory in the same way the human gate was — skipping any step is a contract
  violation, not a shortcut.
- `CONTRIBUTING-AI.md` §3 is amended accordingly by the smallest documented change in the
  same PR as this ADR.
- This is a deliberate, founder-approved policy amendment — not a silent weakening of any
  guard. Every hard condition named above remains enforced in YAML and pinned by tests.

## Rollback

Revert the `CONTRIBUTING-AI.md` §3 amendment to the per-release human-gate form and
supersede this ADR (revert this PR). No workflow, environment, or secret configuration
changed, so no infra rollback is involved.
