# 50-F — M01 Deploy Closure Receipt (2026-12-11 window)

Founder-authorized two-stage release of `a8193e21…` (PR #380 M01 hardening +
PR #381 independent web sessions) with independent web-session issuance
initially OFF. Verdict: **DEPLOYED + RUNTIME_VERIFIED**. No PILOT_GO, no
founder acceptance claimed.

## Deployed identity

| Item | Value |
|---|---|
| DEPLOYED_COMMIT | `a8193e21ad8c9156b8af87e89b7acbed5b0ca497` |
| Backend/worker image | `sha256:de21eac4350ff1268d0553198c5a191afab12431c2e64180d7ee7d269e18f576` |
| Frontend image | `sha256:8680950515a37b8fe173af3b8a0cd310f470643f38a795d059356c9d3c8ea97d` |
| Growth OS image | `sha256:ebc050e83b3419bb3e2ad770efd4d64f97978283fd84745d0eeec2b42a16d92c` |
| Rollback floor (snapshotted) | backend `sha256:5a308ae6…`, frontend `sha256:9f1262d5…`, growth `sha256:c3f4e90c…` |
| Host manifest | `/opt/easymod/.cutover-rollback/48898662358-1/`, `deployment-metadata.json` |

Run chain: stage-1 restore-floor `48889931356` → candidate publication
`48893569077` → promotion attempt-1 `48895834540` (deploy step failed the
growth build-info↔commit binding **pre-cutover**; guard auto-restored floor; no
downtime, schema untouched) → promotion attempt-2 `48898662358` **deploy job
success** at `2026-12-11T23:42:01Z`.

## Migration state

- `20261211_001_web_session_channel` applied additively **before** the service
  swap (ADD COLUMN `channel` default `native` + partial index); ledger top via
  live DB and `/api/version` (`migrations.count=87`).
- Rollback never downs schema; old code ignores the column.

## Effective flags (host-rendered `.env.prod`, 2026-12-11)

| Flag | State |
|---|---|
| `WEB_SESSIONS_ENABLED` | unset in rendered file → issuance **OFF** (acceptance of any web sid unconditional; repo variable set `false` for the activation window) |
| `MOBILE_API_ENABLED` | `true` (unchanged) |
| `GROWTH_OS_ENABLED` | `false` — identical in ALL rollback snapshots, predates this deploy; internal-only scope untouched |
| `TOTP_ENCRYPTION_KEY` | **configured** (see below) |
| `JWT_ACCESS_EXPIRES_IN` / `JWT_REFRESH_EXPIRES_IN` | `15m` / `7d` (unchanged; D-AUTH-09 untouched) |
| `JWT_ACCESS_SECRET` | **NOT rotated** (founder directive) |

## TOTP_ENCRYPTION_KEY incident + closure

The key appended earlier in the window was destroyed by the deploy: `.env.prod`
is fully re-rendered by `render-production-env.js` from CI inputs, which had no
pass-through for it (proof: all three rollback snapshots contain the line, the
live file — rewritten 23:43:12 during run `48898662358` — did not; backend
logged `M01 AUTH-20`). Closure:

1. Key regenerated on-host (`openssl rand -hex 32`, value never printed),
   appended, backend+worker recreated on the **same pinned digests**; AUTH-20
   warning gone from both boot logs.
2. Legacy decryption + rollback compatibility PROVEN in the prod container with
   synthetic material: pre-dedicated-derivation blob (scrypt of the signing
   secret) decrypts via the fallback chain (`legacyIndex=1`); fresh
   encrypt→decrypt roundtrips under the dedicated key (`legacyIndex=0`);
   `dedicatedKeyConfigured=true`. Prod has **0 users with `totp_secret` /
   `totp_pending`** → nothing re-encrypted under the dedicated key → rollback
   compatibility holds trivially today; the JWT-rotation ordering constraint
   lives in the activation runbook precondition 3.
3. Durable fix: PR #383 renders `TOTP_ENCRYPTION_KEY` (64-hex validated,
   fail-closed) + `WEB_SESSIONS_ENABLED` (strict boolean) from CI inputs, so
   both survive every future deploy (incl. the parallel M12 storefront
   release). The active key value was mirrored into the `TOTP_ENCRYPTION_KEY`
   repository secret with a SHA-256 prefix comparison against the host file
   (match; values never surfaced).

## Runtime verification

- Containers: all four running the exact candidate digests (docker inspect).
- `https://api.easymod.tech/health` → 200 `status:ok`, `commit=a8193e21…`.
- `https://api.easymod.tech/api/version` → 200, `gitSha=a8193e21…`,
  migrations 87 / latest `20261211_001_web_session_channel`.
- `https://app.easymod.tech/` → 200; `https://growth.easymod.tech/` → 200.
- Backend+worker recreated healthy post-TOTP-key (healthchecks `healthy`).

## Release-gate closure

`PRODUCTION_DEPLOY_ENABLED` re-armed **false** after the window
(delete+recreate, read-back `false`). Exclusive deployment ownership released
to the M12_STOREFRONT_EXCELLENCE mission on merge of PR #383 — its next deploy
will carry the M01/WS images and the durable env pass-through.

## Founder UAT checklist (flag still OFF — exercises M01 hardening + native paths)

1. Sign in on web (existing user) → dashboard loads; note no forced re-login.
2. Second browser signs in same account → both work (single-slot model still
   active until the activation window).
3. Shop switch between memberships (merchant with ≥2 shops) → lands on target
   shop (path restored by WS-A2).
4. Sessions page lists sessions; revoke-others keeps current session working.
5. Log out → new sign-in required; other browser unaffected until its slot is
   reissued (current model semantics).
6. Password reset → old refresh stopped; fresh sign-in works.
7. Mobile app: sign-in/refresh/shop-switch unchanged; mobile session list
   unaffected by web activity.
8. Growth OS: operator login unchanged (internal-only).

## Remaining (founder-owned, tracked)

- **Activation window** for `WEB_SESSIONS_ENABLED=true`: runbook
  `docs/deployment/WEB_SESSIONS_ACTIVATION_RUNBOOK.md` (preconditions incl.
  cutover re-derivation — activation ≤ 2026-12-25 at 7d refresh TTL, else raise
  the 2027-01-01 constant first).
- Legacy fallback removal PR ≈ `cutover + 7d` (~2027-01-08) — tracked
  maintenance, not a pilot blocker.
- Outstanding D-AUTH policy decisions unchanged (06/09/10/15/16/20 register).
- No PILOT_GO issued; M01 acceptance awaits explicit founder approval.
