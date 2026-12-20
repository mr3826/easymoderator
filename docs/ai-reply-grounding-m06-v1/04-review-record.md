# 04 · Review record

Fresh whole-branch review of the candidate (most capable model available,
reviewing the complete branch package + ledger rulings, not the author's
summary): verdict **WITH FIXES — 0 Critical, 9 Important**, plus 11 Minor and
7 declined-to-judge items. Reviewer ran real-gate probes against the code.
Severity was re-graded by effect on a reasonable user, then one bounded
fix-pass, each fix TDD (failing test first) with the suite re-greened.

## Important findings — dispositions

| # | Finding | Disposition |
|---|---|---|
| 1 | F-11 class gaps: refund/negative/mixed-clause exchange claims could send | FIXED — `m06-exchange-policy.test.js` +8 RED→GREEN; 7 grounding suites 324/324 |
| 2 | Prior "STOP superset" claim was FALSE at claim time; 9 keywords missed by classify on the regenerate path | FIXED — exact full-turn set wired into classify; `m06-opt-out-phrases` RED 10F→GREEN; bd-eval corpus outcomes byte-identical (ruleset 1.3.0, no metric drift) |
| 3 | Controller read no durable opt-out before actions | FIXED — durable Meta consent read before branches, fail-closed on read failure; webchat exempt per legacy doctrine (ruling below) |
| 4 | Null/missing shop resolved ACTIVE | FIXED — fail-closed `MANUAL` + `allow_order_creation:false` + `shop_safety_state_unavailable` |
| 5 | Onboarding clamp applied to reply surface but not mutations | FIXED — `isOnboarding` before `mutationsAllowed` |
| 6 | Worker inner catch swallowed retryable consent error → opt-out lost | FIXED — re-throw to BullMQ; +3 tests RED→GREEN; jobs regression 390/390 |
| 7 | Backorder order path lacks customer-facing pre-order disclosure | RULED (not fixed in M06): pre-existing order-session behavior; M06 reply layer labels প্রি-অর্ডার (R6 met); path not live on automation-OFF config; charter boundary forbids unrelated commercial module edits. Follow-up owed to order-flow owner (06) |
| 8 | R4 regen×approval race had no executable proof | FIXED — +2 barrier tests (approve-first, regenerate-first) on real PG; outbox exactly-1 / 0; isolated rerun exit 0 |
| 9 | R7 send-failure/toast/reload crossed threads | FIXED — source scoping + 5 new interleaving tests; two-tree RED (3F/7P pre-fix) → GREEN 10/10 |

## Declined-to-judge rulings (reviewer set aside; decided here)

1. **Webchat durable opt-out persistence** — stands: legacy doctrine exempts
   non-Meta; no autonomous webchat provider send; merchant reviews every draft.
2. **Worker's absent onboarding DRAFT window** — stands: pre-existing upstream
   mode resolution; controller clamp added; automation OFF on deployed config.
   Follow-up row to worker owner.
3. **Edited-approval shipping revalidated original product cards** — stands:
   pre-existing card-UX doctrine; cards revalidated against live catalog, so
   truth preserved.
4. **Bangla backorder wording প্রি-অর্ডার vs ব্যাকঅর্ডার** — stands:
   founder-owned localization; R6 distinctness satisfied.
5. **Mobile/native consumers of `product_card` arrays** — stands: mobile
   workspace untouched per boundary; wire shape unchanged since card-UX deploy.
6. **T04/T08 narrow sub-cases absent from the new matrix** — stands: covered by
   existing grounding-boundary + history-projection suites (residual noted,
   labeled).
7. **Single-attribute checkout first-match** — stands: pre-existing semantics
   extended to composite; fail-closed-on-ambiguity logged as minor.

## Minors deferred (11)

Vestigial `dismissMessageId` param (accepted, ignored); test-helper
`factsJson` strips all commas; projection id tie-break localeCompare at
identical timestamps; `availabilityAssertion` BACKORDER-before-polarity
(over-holds, fail-safe — follow-up: check negation first); 409-regenerate
doesn't refresh thread (SSE delivers); single-attribute first-match ambiguity;
unit emergency-stop test exercises pre-generation guard (integration covers
real interleaving); worker burst-flush lock-order (pre-existing pattern);
two leading-space indentation lines in `conversation.ts`; frontend unit-lane
flake hygiene (see 07 stage-2 note); bd-eval receipt living-artifact regen
policy (confirmed intentional, pinned by `bd-eval-receipt.test.js`).

## Baseline tsc residuals (pre-existing, untouched files)

`CourierBookingModal.test` TS18048, `Customer360.test` TS2322,
`Customer360Page` TS6133, `M05InboxExcellence.test` TS2322,
`OrderRow` TS6133 — listed for completeness; zero errors in M06-new or
M06-changed files.

## Post-merge proof-path findings (P7)

- Native tokens 403 on the merchant API after mobile scoping → proof pivoted
  to a real ADR-0016 web session (PR #412).
- Signin regenerates the session (fixation guard) → CSRF token must be
  refetched post-login (PR #413, proven: 403→400).
- Synthetic customer number length bug in the runner (PR #414; validator
  example itself is 11 digits).
- **Harness wire-shape vs test-fake drift** (PR #415): the proof asserted against
  an assumed envelope (`error.code`, flat `data` array) instead of the deployed
  one (top-level `code`, `data.messages`). The unit fakes encoded the same wrong
  shape, so the suite was green against a contract production never had — a
  textbook case of fakes not mirroring the real wire. Corrected both.
- **Durable state is not on the HTTP view** (PR #416): DISMISSED and HELD drafts
  are deliberately excluded from `getMessages` (transcript hides unsent AI;
  `suggestions` hides non-reviewable). The correct durable-state assertion reads
  the authoritative store, not the projection — stronger, not weaker.
- **A green proof can still fail its step on a grep format** (PR #418):
  `grep -Fxq 'M06_DRAFT_PROOF=PASS'` needs a bare full line; trailing count
  fields on the same line silently failed an otherwise-passing run across two
  attempts before diagnosis. Lesson: the assertion and its matcher must share a
  contract. (PR #417 exit-code determinism was kept but was not the real cause.)

**Verification note:** the whole P7 harness journey (6 follow-up PRs) is exactly
the systematic-debugging discipline — each attempt's single observable failure
was root-caused to the deployed contract before the next change, never patched
blind, and never by weakening an assertion about production behavior.
