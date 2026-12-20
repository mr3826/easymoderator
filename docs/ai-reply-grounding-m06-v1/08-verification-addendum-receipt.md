# 08 · Verification addendum receipt (2026-12-20)

Executes the M06 Verification Addendum issued 20 Dec 2026: prove that the
REGENERATED ANSWER (not just the lifecycle) survives Regenerate, make proof
cleanup part of the result, close FU-M06-01, then run the bounded runtime
proof and record what is and is not verified. The completed deployment
(`c7a0aee3`, migrations 92, gate disabled) and the earlier green draft-lifecycle
receipt (runs `50592126237`) are retained; historical receipts 00–07 are
unchanged.

## Register

| Claim | Verdict | Evidence |
|---|---|---|
| Regenerated replacement draft is fact-faithful on all three surfaces (returned draft, persisted row, rendered merchant preview) | **PASS** (offline, real harness) | PR #422 `m06-draft-grounding-parity.test.js` T12–T17, 27/27 green locally + CI `Meta-shaped E2E` green on exact head; Bengali-digit/price normalization; negative controls T17 prove each unfaithful shape fails with its predicted reason code |
| Unapproved drafts never supply prior evidence; only DELIVERED turns are eligible history | **PASS** (offline) | T13 against the real unstubbed `loadEligibleConversationHistory` over real rows. Honest scope: these product turns answer via the deterministic presentation path (zero model fetch during the regen leg — asserted in-test), so the proof is on the exact history object the Regenerate service feeds the router, not a captured wire prompt |
| Stock change → replacement answers from LIVE facts; superseded row byte-frozen (no stale rewrite) | **PASS** (offline) | T14: explicit "currently out of stock" replacement; content+metadata+provider byte-equality of the superseded row through the change |
| Quoted older card regenerates on the quoted product; ambiguous pair keeps clarifying | **PASS** (offline) | T15 (tee name/price banned), T16 (refs resolve to 0 or ≥2 products, never silently one) |
| Cleanup is part of the result: awaited exactly once from a real finally path; ownership-proof-gated deletes; failed/unverified cleanup blocks PASS; zero residue | **PASS** (offline) and **PASS** (production) | PR #420 unit suite 28/28; production run `50616909566` demonstrated the gate live: fact legs FAILed → `M06_DRAFT_PROOF=FAIL` with `CLEANUP=OK messages=6 conversation=1 customer=1`; post-run read-only DB check: 0 `m06-*` customers/conversations |
| FU-M06-01 release-window planner (flags inert / non-atomic lease) | **PASS** | PR #421: parseArgs strict matrix + mutually-exclusive modes, flock atomic compare-and-claim/compare-and-remove keyed on owner+window, true mutation-free `--check-only` (zero-pull/zero-write audit), two-claimant race (1 claim write, loser 0), 40/40 unit tests; runbook updated. The old "never repeat the manual lease workaround" debt is closed — `--claim-lease` now works |
| Bounded runtime proof against production (regenerate = 201 DRAFT_READY no-send; stale approve = 409 DRAFT_SUPERSEDED; dismissal durable; takeover held; regenerated product+attribute facts match LIVE review-shop evidence) | **PASS** | Run `50618446234` (dispatch head `bb670f92`, prod runtime `c7a0aee3` verified via `/version` pre-step): `legs=7 failed=none unverified=none cleanup=ok`, bare marker `M06_DRAFT_PROOF=PASS`, session=web-200 (ADR-0016), `M06_PROOF PASS regenerate_product_facts` + `PASS regenerate_attribute_facts` reading live numeric prices; zero `m06-*` residue after |
| First production attempt | **FAIL — harness, not application** (recorded honestly) | Run `50616909566`: `WRONG_PRICE_FIGURE` on both fact legs because `products.price` is `numeric(10,2)` (Sequelize string `'1290.00'`) while the visible reply asserts `৳1,290` → figure `1290`. Diagnosed with a READ-ONLY prod query (no repeated production attempts used to discover it); fixed via `buildAllowedFigures` (PR #423, unit-tested prod-shaped regression); single re-dispatch went green |
| Live Meta Messenger delivery of regenerated answers; AUTO-mode production; founder UAT | **UNVERIFIED / not in scope** | Never substituted with synthetic webchat results; no real messaging, no live Graph call, no order mutation, no secret or automation-mode change occurred in this addendum. Deploy gate stayed disabled throughout (proof-only runs; no application deployment was justified or performed) |

## Revisions reconciled

| Lane | Branch head (exact CI head) | Merged squash SHA (main) |
|---|---|---|
| #420 fix(m06) proof runner cleanup + facts legs | `23f3bc7d` | `fce1a4c0` |
| #421 fix(tooling) FU-M06-01 planner/lease | head `42c0b0eb`, rebased `91c99f53` | `4c051450` |
| #422 test(m06) parity T12–T17 | `46ecc793` | `b34f7828` |
| #423 fix(m06) DECIMAL fact-leg correction | `449843bb` | `bb670f92` (current main) |

All four merged through protected merge with `PR Merge Gate` + `Security Scan`
green on the exact head; squash merges only; no admin bypass.

Test counts at these revisions: runner unit suite **28/28** (was 25 at #420;
+3 buildAllowedFigures regressions), planner suite **40/40**, parity suite
**27/27** (T01–T08, T10–T17; T09 lives in the races file).

## Terminal M06 status

M06: **M06_DEPLOYED_RUNTIME_VERIFIED_FOUNDER_REVIEW_READY** — the previous
PARTIAL gap (regenerated-answer faithfulness UNVERIFIED) is closed: proven in
the real harness offline (#422) and against live production evidence in the
bounded runtime proof (`50618446234`). Not claimed: `PILOT_GO` (founder-owned),
live Meta Messenger delivery verification, AUTO production mode, founder UAT
acceptance. M08 was explicitly not started.

## Skills

Applied per CONTRIBUTING-AI and the addendum's named set:
`karpathy-guidelines` (surgical scope, success criteria first),
`security-reviewer` (no secret exposure in any log line; ownership-proof-gated
deletes; fail-closed gates), `test-master` (negative controls predicting reason
codes; never relaxed to status-only), `code-reviewer` (reviewed each diff before
push), `fullstack-guardian` (webhook→queue→worker→router→HTTP surfaces kept
real; only Graph/Llm transports stubbed), `sre-engineer` (bounded blast radius:
marker-scoped fixtures, cleanup-in-result, read-only post-run verification).
`debugging-wizard` methodology drove the numeric(10,2) root-cause. No required
skill was missing from the installed set at execution time.
