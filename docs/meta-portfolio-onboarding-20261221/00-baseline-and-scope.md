# Mission 02 — Meta Business Portfolio Onboarding + App Review Preparation
## 00 — Baseline & Scope

Mission: **Meta Business Portfolio onboarding and App Review preparation** (Workstream A:
portfolio-aware Page connection; Workstream B: separately gated earlier-conversations preview).
Branch: `feat/meta-portfolio-onboarding-m02-20261221`
Worktree: `D:/easymod/_wt-mission02-20261221`
Baseline captured BEFORE any code change, 2026-12-21.

> **Sanitized:** no access tokens, app secrets, OAuth codes, Page IDs, business IDs,
> login-configuration IDs, new merchant identifiers or customer content appear in this
> packet. (The test-asset name quoted in `02-evidence-reconciliation.md` §R.3 is from
> mission §8, not a new identifier.) Identifiers that already exist in older repo docs
> are referenced by file:line pointer only. Every API example in `01-design.md` uses
> explicitly FICTITIOUS IDs.
>
> **Evidence classes** (kept distinct, per mission §3): **CODE** = traced in this
> checkout at the base SHA, file:line given. **DOC-CLAIM(dated)** = a repo document or
> the mission spec asserts it at the stated date; not re-verified live here.
> **LIVE** = re-read this session via a read-only public/GitHub endpoint.
> **UNVERIFIED** = cannot be answered from this session; the row states who must check.

---

## 1. Baseline facts

| Fact | Value | Class / source |
|---|---|---|
| Base SHA (mission worktree HEAD) | `085a6773f061d432995fa7875fe8843a921c27bd` | LIVE — `git rev-parse HEAD` this session; `git status` clean; branch `feat/meta-portfolio-onboarding-m02-20261221` |
| Base == origin/main tip | yes (controller-verified at worktree creation; worktree already existed — no `git worktree add`/`fetch` performed by this task) | DOC-CLAIM(2026-12-21, controller decision) |
| Deployed production SHA | `10701d4fa2b8ff3409d4c49a61851673551b8050` | Re-read from the newest deployment receipt: `docs/chat-storefront-consolidation-20261221/04-deployment-receipt.md` §4 (`/version` `gitSha=10701d4f…`, migrations `count=92`, latest `20261216_001_invoice_subscription_nullable`). NOT hardcoded from memory. |
| Candidate-vs-deployed delta | `085a6773` = `10701d4f` + exactly one docs-only commit (`docs(chat-storefront): deployment receipt for 10701d4f window (#428)`; 3 files: receipt + 2 re-shot PNGs) | LIVE — `git log/diff --stat 10701d4f..085a6773` this session. Zero runtime delta; the deployed app and this baseline run identical code. |
| Deploy gate | `PRODUCTION_DEPLOY_ENABLED = false`, `updated_at 2026-12-21T10:24:38Z` | LIVE — `gh api repos/mr3826/easymoderator/actions/variables/PRODUCTION_DEPLOY_ENABLED` this session (read-only). Fail-closed: a dispatch while false skips the deploy. |
| Production runtime reference | migrations 92; backend+worker digest `bfaf43ce…`, frontend `bbf8dbe7…`; qualified rollback floor `5a308ae6…`/`9f1262d5…` | DOC-CLAIM(2026-12-21) — receipt §3–4; not re-probed from this session (no host access attempted). |
| Meta surface baseline | Three configuration-owned permissions (`pages_show_list`, `pages_messaging`, `pages_manage_metadata`); `config_id`-driven Login for Business, no inline `scope`; Graph default `v22.0` | CODE — `MetaMessengerProvider.js:46-61,484-524`; full map in `docs/chat-storefront-consolidation-20261221/03-meta-readiness-appendix.md` §C.1, re-verified against this checkout (see `01-design.md` §2). |
| meta_devtools connector | UNAVAILABLE this session (sign-in refused; non-interactive) | See §4 below. Every live Meta dashboard row stays UNVERIFIED. |

## 2. Overlap register (read-only inspection this session)

Open PRs against `mr3826/easymoderator` (LIVE — `gh pr list --state open`, 22 total):

| PR | Branch → base | State | Disposition for this mission |
|---|---|---|---|
| **#222** "feat(meta): add progressive business discovery probes" | `test/meta-business-portfolio-permissions` → `main` | OPEN | **Inspect-only. Do NOT merge wholesale.** Touches `EasyMod-backend/scripts/meta-page-discovery-probe.js` (+ its test) and `MetaPortfolioMessengerProvider.test.js`. Its live A/B experiment ran on the **TestApp at Graph v25/v26**, not production v22 — version drift means its results cannot be compared to production behavior without alignment (mission §4). Its findings are reconciled in `02-evidence-reconciliation.md` §R.4; the current code equivalents (`MetaPortfolioMessengerProvider`, `meta-activation-evidence.test.js`) are the authority. |
| #209 "draft: validate mobile pilot release gates" | `mobile/execution-release-readiness` → `main` | OPEN (draft) | Mobile lane — out of mission scope; no file overlap with channel-providers/channels UI. |
| #411, #410, #400, #399, #398, #384, #349, #348, #345, #337, #336, #335, #320, #316, #315, #314, #261, #260, #250, #242 | dependabot | OPEN | Dependency bumps (frontend/backend/mobile/growth/pip). No Meta-surface overlap. Not touched by this mission. |

Worktree map (LIVE — `git worktree list`): ~95 worktrees of one repo. The `main` branch
checkout is `D:/easymod/_wt-chat-storefront-20261221` at `085a6773`; this mission writes
ONLY in `D:/easymod/_wt-mission02-20261221`. One writer per surface (ADR-0017): no other
session may edit the channel-providers Meta surface, the channels UI, or this packet
while this mission holds them. No `git stash` anywhere (repo rule); work is committed.

## 3. Skill-availability report (mission §3)

Checked against the session's available-skills listing; no software was installed to
satisfy a skill name.

| Skill | Available | Used in Task 1 | Intended use in Tasks 2–9 |
|---|---|---|---|
| `fullstack-guardian` | YES (also `fullstack-dev-skills:fullstack-guardian`) | **INVOKED** — three-perspective security pass applied to `01-design.md` (§13) before any coding task starts | Frontend+backend+authorization design lens for each implementation task |
| `react-expert` | YES | not yet | Channels UI / Inbox preview components |
| `test-master` | YES | not yet | Invariant/failure-path test design (repo gate) |
| `playwright-expert` | YES | not yet | M2-07 desktop+390px EN/BN specs |
| `code-reviewer` | YES | not yet | Final-diff review gate |
| `sre-engineer` | YES | not yet | Release-window/rollback verification design |
| `security-reviewer` | YES | not yet | Authorization/tenant/PII/provider-boundary gate |
| `karpathy-guidelines` | YES | not yet | Minimal-surgical-change gate |

The four repository gates (`karpathy-guidelines`, `security-reviewer`, `test-master`,
`code-reviewer` — CONTRIBUTING-AI.md §2) are all available. Skills support the repository
documents; they do not override them.

## 4. meta_devtools — UNVERIFIED note

The meta_devtools MCP sign-in was refused this session (non-interactive; founder-held
auth). **No Meta dashboard, Graph API or auth action was attempted**, per the mission
boundary. Consequences:

- Every dashboard-side fact (app mode, review history, Login Configuration contents,
  access levels, webhook subscriptions, deletion-callback mode, API-usage counts) is
  **UNVERIFIED** for current state. The 2026-12-21 appendix
  (`docs/chat-storefront-consolidation-20261221/03-meta-readiness-appendix.md` §C.3)
  is the dated context; its eight unknown rows carry forward unchanged.
- The Dec-21 readback facts quoted by the mission spec are recorded as
  **DOC-CLAIM(2026-12-21)** rows in `02-evidence-reconciliation.md` §R.2, each with a
  live re-check marked UNVERIFIED.
- Coding continues on synthetic fixtures and mocked Graph (mission §3: "If unavailable,
  use the supplied baseline as dated context, mark live rows UNVERIFIED and keep coding").

## 5. Claim-row template (one row per claim, mission §3)

Every proof row in this packet and its successors uses this shape:

| Claim | Source (file:line / run ID / doc) | SHA | Environment | Graph version | Expected | Actual | Verdict |
|---|---|---|---|---|---|---|---|
| _what is asserted_ | _CODE citation, CI run, or DOC-CLAIM(date)_ | _exact checkout/release SHA_ | _local-mock / CI / isolated-Postgres+Redis / TestApp-live / production-read-only_ | _v22.0 default; record the version actually used per operation_ | _predicted result_ | _observed result_ | **PASS / FAIL / UNVERIFIED** |

Rules:
- **Implemented ≠ mock-verified ≠ provider-verified ≠ production-enabled.** The four
  states are never collapsed (mission §8). A green mocked run is never provider evidence.
- TestApp results cannot establish production-app API prechecks (mission §8).
- INCONCLUSIVE is recorded (not PASS) for consent carryover, denied consent,
  unavailable combinations or version drift in any later authorized comparison.
- Real data (tokens, Page IDs, customer text, recordings) stays in the approved private
  evidence location — never in this packet, source, logs, chat or PR artifacts.

## 6. Packet map

| File | Content | Status |
|---|---|---|
| `00-baseline-and-scope.md` | this file — baseline, overlap, skills, claim template | Task 1 |
| `01-design.md` | mission §5 smallest-viable design for BOTH workstreams; integration map; owner/role matrix; API examples (fictitious IDs); grant/token lifecycle; retention; error states; rollback; test plan; assumptions; fullstack-guardian security pass | Task 1 — drives Tasks 2–9 |
| `02-evidence-reconciliation.md` | mission §4 reconciliation rows (supersession register, Dec-21 readback DOC-CLAIMs, TestApp unknowns, PR #222/#351 + incident design consequences) | Task 1 |
| `03-…` onward | implementation evidence, verification receipts, deployment receipt | appended by later tasks through their own PRs; never rewritten retroactively (ADR-0017) |

§4 supersession annotations were applied additively to the active reviewer-path docs
named in `02-evidence-reconciliation.md` §R.1; historical incident/receipt records were
preserved untouched.

## 7. Scope guardrails (binding, from mission §2 + plan Global Constraints)

- Both new capabilities **default OFF, server-controlled**; the baseline three
  permissions and the ordinary connect/reconnect flow are unchanged. No inline `scope`;
  no browser-specified config ID, tenant, token, provider URL or Graph version.
- No durable User-token storage; no raw tokens or provider paging URLs to the client.
- Portfolio membership is **discovery evidence only** — never authorizes a connection.
- Workstream B is **preview-only**: zero persistence, zero ingestion side effects; never
  enters webhook ingestion/AI/draft queues/unread/consent; zero sends/AI/billing;
  caps 10 threads × 20 messages.
- Do NOT touch M06, FU-M06-02, M08, billing policy, ad reporting, comments, Instagram,
  gender/profile enrichment, native apps, or unrelated UI debt. No new permissions
  beyond the `business_management` + `pages_read_engagement` candidates. No tokens/PII/
  customer text in any committed file.
- Meta dashboard changes, live provider tests, subscriptions, real history reads,
  Advanced Access requests and submission are **founder-only** acts (mission §2).
  Deploy authority for qualified default-off code follows ADR-0017; enabling either
  capability in production, changing OAuth scopes or AI modes is NOT covered by it.
