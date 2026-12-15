# M09 — Deployment Pack (under ADR-0017 standing authority)

Authority: founder standing directive (2026-12-13), [ADR-0017](../adr/0017-standing-autonomous-deployment-authority.md)
(+ `CONTRIBUTING-AI.md` §3 v1.1.0). Approved mission → autonomous deploy + bounded synthetic
runtime verification. **No new per-release approval requested or required.** Business
acceptance / `PILOT_GO` stay founder-owned (05-uat-script.md).

## What is promoted
Backend-only diff on `03e902a5`-descendant main SHA: additive read-model extension in
`opportunity.service.js summary()` + tests + contract docs + ledger/mission records.
Zero frontend, zero workflow, zero migration, zero flag, zero secret change. The paired
release workflow still ships BE+FE images; FE image is identical-by-lineage to the M12
promotion (docs-only commits since — images re-tag by SHA, contents behaviorally unchanged).

## Why this window is the safest class
- **Additive read-only API**: no write path, no schema change (migration count stays **88**),
  no new route — response shape strictly additive.
- **Both rollback directions trivially safe**: old app + new prod = same DB, same behavior;
  new app + rolled-back digest — nothing persisted to interpret. `migrate` step no-ops at 88.
- Blast radius (shared classifier, detector, delivery-tracking, billing) untouched by design.

## Window procedure (ADR-0017 operator duty — every step recorded)
1. PR green on exact head (required contexts `PR Merge Gate` + `Security Scan`; full CI lanes on exact SHA).
2. Squash-merge → record main SHA.
3. Compute/record candidate digests from the main-push build (never assumed; read from build log).
4. Arm: `gh variable set PRODUCTION_DEPLOY_ENABLED --body true`.
5. Stage 1: dispatch `target=restore-floor` with `DEPLOY-<full main SHA>` → confirm host on floor pair, healthy.
6. Stage 2: dispatch `target=all` paired promotion, same exact-SHA marker; approve `production`
   env for the run (self-approval under mandate, deployment comment recorded).
7. Runtime verification battery (below) — bounded, synthetic, identified.
8. Disarm: `PRODUCTION_DEPLOY_ENABLED=false` + **effective-state read-back false** (API).
9. Rollback manifest dir recorded; floor pair = stage-1 images.

Rollback floor: `169527c0` (M12 pair BE `98978df063d2…`/FE `97766ecc4b49…` — lineage ≥ Auth
floor `a8193e21`). Rollback = redeploy floor pair (release workflow), no data step.

## Runtime verification battery (post-deploy, production host + public edges)
- `/api/version`: gitSha == merged SHA; migrations count **88**, latest unchanged
  (`20261212_001_storefront_receipt_capability`).
- Running images == approved digests (digest-equality, read-back; never assumed).
- `/health/ready` 200 (database+redis); containers healthy; error-log scan since deploy = 0.
- Settings count-only checks (M12 pattern): `WEB_SESSIONS_ENABLED=true` survives render,
  `TOTP_ENCRYPTION_KEY` count 1, no `M01 AUTH-20`; gate var read false after window.
- **401 walls**: every `/api/customer-intelligence/*` route unauthenticated → 401;
  authenticated synthetic review account without the pilot flag → `/status` answers,
  opportunities summary → 409 `FEATURE_DISABLED`.
- **Flag true-count unchanged** (ShopPilotFeatures count before/after via psql count —
  M09 flips nothing).
- Sweep cadence: `opportunity-detector` job ticks ~10 min, 0 failures in deploy-window logs.
- Synthetic verification only, identified as synthetic; **no merchant data, no sends**
  (ADR-0008 posture: recommendedAction is manual-only; `test:meta:e2e` opt-out deny covers
  send-boundary in CI).

## Receipts
Window + battery results land in `07-receipt.md` (receipt-commit pattern per #363: small
docs PR into this mission folder after the window).
