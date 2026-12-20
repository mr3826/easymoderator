# M06 — AI Reply Grounding Truth & Draft Parity · evidence packet (v1)

Mission: `M06_AI_REPLY_GROUNDING_AND_DRAFT_PARITY` (resume, validate, deploy).
Executed 2026-12-19 → 2026-12-20 under ADR-0017 standing authority.

## Outcome (one line)

The resumed M06 change set was repaired, fully re-validated from a clean
locked environment, independently reviewed (0 Critical / 9 Important — all
fixed or ruled), merged as PR #408 → main `c7a0aee3`, promoted to production
via a two-stage exclusive window, and proven on the deployed binary with a
bounded synthetic web-session harness. Machine paths and raw logs stay local;
this packet carries only redacted, reproducible facts.

## Index

| File | Contents |
|---|---|
| [01-baseline-and-findings.md](01-baseline-and-findings.md) | Baseline facts, handoff dispositions, findings F-01…F-11, acceptance requirements R1–R8 with dispositions |
| [02-test-evidence.md](02-test-evidence.md) | RED evidence, GREEN runs, the full validation battery with final counts |
| [03-acceptance-matrix.md](03-acceptance-matrix.md) | T01–T11 journey matrix → exact test names |
| [04-review-record.md](04-review-record.md) | Whole-branch review record: 9 Important (fix pass), deferred minors, declined-to-judge rulings |
| [05-production-proof.md](05-production-proof.md) | Bounded synthetic server proof: harness, guard rails, run history, results |
| [06-feature-register-update.md](06-feature-register-update.md) | Feature-register rows + follow-up owners |
| [07-deployment-receipt.md](07-deployment-receipt.md) | Two-stage promotion receipt: SHAs, digests, runs, lease, gate read-back |

## Terminal status

Recorded verbatim in 05 and 07: deployment and runtime verification facts,
with every unverified item labeled. **Founder testing deferred · Founder
acceptance pending · Pilot launch undecided.**

## Scope boundaries honored

No live Meta calls or sends, no flag/mode activation, no real customer
conversations, orders, payments or courier activity, no schema redesign, no
vector-store migration, no Growth OS / mobile / billing / unrelated module
changes, no credential access beyond the existing managed seed mechanism.
