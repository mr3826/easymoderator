# 07 · Deployment receipt — two-stage promotion to production

Executed 2026-12-19/20 under ADR-0017 in an exclusive owned window. All
identities are immutable digests; approval and read-backs went through the
managed mechanisms only.

## Candidate and anchors

| Item | Value |
|---|---|
| Mission branch | `fix/m06-draft-grounding-20261219`, PR **#408** (protected squash-merge, `PR Merge Gate` + `Security Scan` green on exact head) |
| Candidate commit | `c7a0aee3603fc2a1fc8fe34aa0f54bb81ee0e403` |
| Candidate BE image | `sha256:5043897b65d8431210a4de32058b01dd1ab18c89f7381322ad71678ded9a72cc` |
| Candidate FE image | `sha256:def9e48bc676ecf0adb5acfc554c65db2c9d6b6852ede24bfe58feadfaa59216` |
| Floor (qualified rollback anchor, reader pair) | BE `sha256:5a308ae6597adbd6e2c68d2bd6c465055d34b167901993d208076cfbc66b5fbb` (revision label `ad79cd9c`) / FE `sha256:9f1262d5c3dab6e40ab4a92fd0cce9bfca3ba141b5263e4966e2cf9c5ff61213` |
| Prior running pair (incumbent before window) | `829ff0e4…` / `acf6dfd6…` (`a9cd0226`) |
| Digest source | Build-run log (buildx push lines) of run `50521355439`; publication independently attested by CI green on the exact main SHA |

## Window sequence

1. Pre-flight: gate read **false**; release-window planner run against live
   facts (`planner-check` 8/10 ok; two blockers ruled host-registry-auth
   artifacts — the deploy jobs authenticate to GHCR themselves; wrong digests
   would fail the deploy job regardless).
2. Lease claimed: owner `m06-draft-grounding-window`, candidate `c7a0aee3603f`,
   read-back verified. (Ruling: planner `--claim-lease` is inert due to a
   `parseArgs` camelCase bug — lease written manually in the tool's exact
   payload format; fix owed, see 06.)
3. Gate armed **true** inside the owned window before dispatch (DELETE+POST
   managed mechanism).
4. **Stage 1** restore-floor run `50523650242` — job conclusions asserted (not
   just run status), host verified on floor pair.
5. **Stage 2** paired promotion run `50524295204` FAILED a single frontend
   quality job (`AutomationGuardrails.test.tsx:267`, known load flake: same
   tree green in `50521355439` + PR CI; M06 touches no automation-guardrail
   code). Ruling: bounded single re-dispatch with identical inputs — no blind
   third attempt if it recurred.
6. **Stage 2** rerun `50525456124` SUCCESS: `reuse_qualification=true`,
   environment approval via pending-deployments API (integer environment id),
   all expected jobs executed.
7. Read-backs: `/api/version gitSha = c7a0aee3603f…`; API/worker/web service
   images digest-match the candidate pins; `/health/ready` 200; migrations
   **92**; flags/modes unchanged (`AI_REPLY_MODE=MANUAL` preserved); floor pair
   cached locally as the rollback anchor.
8. **Window closed**: gate disarmed immediately after protected ops and read
   back **false**; only the own lease released, absence verified.

## Post-window harness PRs (ops tooling only, same protected path)

| PR | Main commit | Purpose |
|---|---|---|
| #409 | `a05f728b` | M06 draft-lifecycle proof harness (module + standalone runner + seed-workflow opt-in step + guard inventory 10→11) |
| #412 | `657c2bcf` | web-session transport pivot + `skip_ci20_battery` opt-in |
| #413 | `cf9b6260` | CSRF refetch after signin |
| #414 | `0ea51b7b` | 11-digit synthetic customer number |
| #415 | `1a04b133` | harness aligned to the deployed wire envelope (top-level `code`, `data.messages`) |
| #416 | `565c8bbb` | durable DISMISSED/HELD observed via `db.findMessage` (the view hides them by design) |
| #417 | `e8ae0302` | runner exit code reflects the proof outcome only |
| #418 | `df410fce` | bare exact `M06_DRAFT_PROOF=PASS` marker line (the actual green-run blocker) |

Harness changes never altered the deployed runtime (the script is bind-mounted
at dispatch time); production stayed serving `c7a0aee3` throughout and the gate
stayed false. The bounded production proof reached a fully green run
(`50592126237`: 5/5 legs + `CLEANUP=OK`) against `c7a0aee3`, with run-owned
fixtures confirmed absent on the host afterwards — see 05-production-proof.md.

**Terminal status: `M06_DEPLOYED_RUNTIME_VERIFIED_FOUNDER_REVIEW_READY`.**

## Rollback reference

Floor pair above is the qualified rollback target; the stage-1 restore-floor
workflow mode has been executed successfully against exactly these digests in
this window (run `50523650242`), so the rollback path is proven, not asserted.
