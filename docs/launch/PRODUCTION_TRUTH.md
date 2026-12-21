# Production Truth — EasyModerator

The single record of **what is running in production** and **how it got there**.
Update this file on every production deploy and on every infrastructure cutover.

**Last verified:** 2026-12-12T23:16Z by live probes: production runs main `169527c0`
(88 migrations, latest `20261212_001_storefront_receipt_capability`; `api/version` +
`health/ready` 200 with database and Redis connected) — the M12 paired BE/FE promotion,
window runs 49030588606→49031524319, deployment `8502857575`, full battery in
`docs/storefront-excellence-v1/07-deployment-receipt.md`. Earlier: 2026-11-15 by live
probes after the static zero-landing frontend deploy (run `43657934293`, main
`b17e3b64`, PR #264 / ADR-0014); backend identity re-confirmed unchanged at `5256853f`
(77 migrations). Earlier: 2026-11-14 post-cutover audit + `d427f143` batched deploy
launch check (receipts below).
**Verification method:** live probes against the public hosts — `https://api.easymod.tech/api/version`
(git SHA and migration ledger), `https://api.easymod.tech/health/ready` (database and
Redis readiness), public DNS resolvers for all five A records, and the served TLS
certificate dates. Claims that rest on a dated run receipt are labelled with that
run; nothing below is inferred from an older receipt alone.

Two health-probe traps are recorded here because they have caused false passes:

- `app.easymod.tech/health` is **not** a health endpoint. The SPA answers any path
  with HTML 200. The real signals are `api.easymod.tech/health/ready` and
  `api.easymod.tech/api/version`.
- `growth.easymod.tech/api/health` is 404 by design (allowlist proxy).

## Rules (launch freeze, effective 2026-07-23)

1. `origin/main` is the only deployable source of truth. Main pushes run
   verification and GHCR image publication; the production cutover happens **only**
   via a protected manual `workflow_dispatch` from `main` with the bounded deploy
   confirmation.
2. No manual code changes on the OCI host. `/opt/easymod` holds only
   `docker-compose.prod.yml`, `Caddyfile`, and `.env` — all rendered by CI.
3. `docker-compose.prod.yml` is the single production process definition. The PM2
   path (`ecosystem.config.js`, `commerce-ai.service`) is retired — Docker Compose
   services (`backend`, `worker`, `frontend`, `growth`, `postgres`, `redis`,
   `qdrant`, `caddy`) are the only supported runtime.
4. Image tags are the version identity: CI tags every changed image with the full
   commit SHA (`ghcr.io/mr3826/easymoderator-backend`, `...-frontend`,
   `...-growth-os`). Backend and worker share one image (different commands), so
   worker version == backend image tag. Production deployment must not use
   `:latest`.

## Current runtime (2026-11-15)

| Field | Value |
|---|---|
| Cloud | Oracle Cloud Infrastructure (OCI) — sole production host |
| Public host | `130.210.21.100` |
| Instance | `easymod-oci-prod-a1` — `ocid1.instance.oc1.ap-mumbai-1.anrg6ljrgdua7wacrqez7xvw2rcim7e6g2jw6u7lytm4yeum4a3erh3sticq` |
| Shape | `VM.Standard.A1.Flex`, 2 OCPU / 12 GB |
| OS / arch | Ubuntu 24.04 LTS, aarch64 |
| Region / tenancy | `ap-mumbai-1` / `ocid1.tenancy.oc1..aaaaaaaahdl6usyhhi6jc4bghpvz3rlbrhyuplj6xyrsf7b4ggrcj3635nva` |
| Object Storage namespace | `bm1siqos8k1u` |
| Deploy root | `/opt/easymod` (Docker Compose) |
| Stack | `backend`, `worker`, `frontend`, `growth`, `postgres`, `redis`, `qdrant`, `caddy`; Caddy is the only public listener and terminates TLS |
| Running commit (backend) | `5256853f` — "fix(frontend): marketing entry QueryClientProvider — apex landing outage" (PR #262, merged 2026-11-14T21:59Z); backend container NOT restarted by the 2026-11-15 frontend deploy |
| Runtime identity | `/api/version` reports `gitSha=5256853fd3e87753d92468be2f652355ae79d65e`, `startedAt=2026-11-14T22:42:03.124Z` (canonical API-origin path `/version`) |
| Migrations | 77 applied (latest `20261114_005_shop_ai_emergency_stop`); applied at the `a4f9324a` deploy (run `43637079206`), unchanged since |
| Apex surface | `easymod.tech/` serves the STATIC zero-landing `EasyMod-frontend/public/landing-zero.html` via Caddy internal rewrite (ADR-0014, PR #264); other apex paths + `app.easymod.tech/` serve the React SPA |
| Readiness | `/health/ready` HTTP 200; database `connected`; Redis `connected` (all six sub-channels ready) verified by actual PING |
| Cutover deploy | Latest protected `workflow_dispatch` run `43657934293` — success 2026-11-15T00:33:47Z, frontend-only at main `b17e3b64` (PR #264); backend pinned to digest `sha256:8f073dfe…` / candidate `5256853f`. Prior: `43645713275` (5256853f), `43637079206` (a4f9324a), `43543879447` (d427f143) |
| Image digests | Frontend for `b17e3b64` = `sha256:0917b8e7…` (deployed); backend pinned `sha256:8f073dfe…`; growth carried forward from running container. Deploy pulls digest-pinned GHCR images only |

## Domain and DNS authority

Canonical domain: **`easymod.tech`**. The old `easymoderator.com` name does not
exist (NXDOMAIN) and must not be used in any production URL.

| Host | Role | DNS |
|---|---|---|
| `easymod.tech` (apex) | Static zero-landing at `/` (ADR-0014), pricing, privacy, terms | A → `130.210.21.100` |
| `www.easymod.tech` | 301 → apex | A → `130.210.21.100` |
| `app.easymod.tech` | Merchant/admin SPA | A → `130.210.21.100` |
| `api.easymod.tech` | JSON API, webhooks, health, uploads, SSE | A → `130.210.21.100` |
| `growth.easymod.tech` | Growth OS staff frontend | A → `130.210.21.100` |

- DNS authority is **Cloudflare** for the `easymod.tech` zone. Every A record is
  **grey-cloud / DNS-only** (`proxied=false`), TTL 300, so Caddy owns TLS and ACME
  end to end.
- MX, TXT (SPF/DMARC/DKIM) and Resend rows were preserved unchanged through the
  2026-11-13 cutover; transactional mail continues through Resend.
- `www` answers 301 to the apex. Caddy host blocks live in the repo-root
  `Caddyfile` (`www`, `api`, `app`, apex, `growth`).
- Apex `/` is an **internal rewrite** to `/landing-zero.html` (the founder-approved
  static landing shipped in `EasyMod-frontend/public/`, ADR-0014) — URL stays `/`,
  no redirect. Other apex paths still serve the React marketing SPA. The app
  hostname's `/` is untouched and keeps serving the merchant SPA root loader.
  `/privacy` 301s to `/privacy-policy`.

## TLS and certificate renewal

- Five Let's Encrypt certificates (issuers YE1/YE2), one per host, issued during
  the cutover window 2026-11-13T01:59–02:58Z and valid until **2027-02-11T01:59Z**.
- Caddy **v2.11.3** manages issuance and renewal with **ACME HTTP-01**. Records
  stay grey-cloud so ports 80/443 reach the host directly.
- ARI renewal windows are 2027-01-11/12. `caddy_data` is a Docker named volume and
  persists across container restarts (proven on the OCI host).
- Certificate expiry is a founder-owned risk: the certificates expire 2027-02-11,
  **19 days after** the Namecheap registration expires (2027-01-22).

## Deploy pipeline and gates

- Repository: `mr3826/easymoderator` (renamed from `easymoderator-monorepo`; the old
  name 307-redirects). The repository is public; it was briefly flipped private on
  2026-11-12 and restored the same day.
- Main pushes run the required test/build gates and publish **multi-arch
  (amd64+arm64)** GHCR images tagged by full commit SHA:
  `ghcr.io/mr3826/easymoderator-backend`, `...-frontend`, `...-growth-os`.
- Production cutover is a separate protected `workflow_dispatch` (Release/Production)
  from `main`:
  - Repo variable `PRODUCTION_DEPLOY_ENABLED=false` (last armed for the M12 window
    2026-12-12 and re-armed→false with read-back at window close; previously
    2026-11-13T03:14:43Z). Re-verify the live value via the Actions variables API —
    never from this document alone.
    **A dispatch while `false` silently SKIPS the deploy job** — it does not fail
    and does not deploy.
  - The dispatch must carry the exact `DEPLOY-<full main SHA>` confirmation marker.
  - The `production` GitHub environment requires reviewer `mr3826`
    (`required_reviewers: [mr3826]`, `prevent_self_review=false`, so it is
    self-approvable).
  - Only digest-pinned images are pulled and started; `:latest` is invalid.
- `DEPLOY_HOST` holds the OCI IP (rotated 2026-11-13T02:06:50Z).
  `DO_SSH_PRIVATE_KEY` and `DO_SSH_KNOWN_HOSTS` intentionally keep their historical
  names; their **values** are OCI's. `known_hosts` must remain ECDSA-first (see
  `scripts/oci/README.md`).
- Health gating uses `api.easymod.tech/health/ready` and `/api/version`; never
  `app.easymod.tech/health`.

## Backup and disaster recovery

- **Nightly off-site backup:** the `Database Backup` workflow (`backup.yml`). Its
  schedule is declared at 02:00 UTC, but GitHub fires it with multi-hour drift
  (observed 08:0x–17:2x UTC). Since PR #368 (merged 2026-12-08) the job runs
  **unattended** on the dedicated `backup-ops` environment (protected-branch policy
  only, no reviewers). The previous `production`-environment approval gate (founder
  decision 2026-11-14, "keep manual") proved a single point of failure: the Dec 1 run's
  restore-drill job sat unapproved for a week holding the `production-backup`
  concurrency group, so the Dec 2–7 scheduled backups were auto-cancelled and no new
  dump existed. Production **deployment** protection is untouched — releases remain
  gated by `PRODUCTION_DEPLOY_ENABLED` and the `production` environment reviewers.
- **Off-site destination:** OCI Object Storage bucket `easymod-backups-prod`
  (namespace `bm1siqos8k1u`), S3-compatible endpoint
  `https://bm1siqos8k1u.compat.objectstorage.ap-mumbai-1.oraclecloud.com`.
  - `NoPublicAccess`; 30-day DELETE lifecycle on the `db/` and `uploads/` prefixes.
  - Credentials: OCI Customer Secret Key `easymod-backup-s3-20261114`.
  - Lifecycle and privacy are audited nightly through restricted read-only OCI
    identity `easymod-backup-audit` (group `easymod-backup-auditors`, policy
    `easymod-backup-audit-read`). Lifecycle execution depends on IAM policy
    `objectstorage-lifecycle-easymod-v2`.
  - The job fail-closes on a failed `head-bucket` / credential probe before any
    dump runs.
- **First OCI-era run + isolated restore drill:** run `43397427527`, success
  2026-11-13T09:35Z. The SSH host fingerprint was
  `SHA256:s68VTR/KVo5rQvBhVPaPf24Nb9ieSqbmy4mMtloi3zY` (OCI host ECDSA key); every
  pre-cutover run pinned `SHA256:S7VfelwQ19Q9FVVQ0twlKM/XmEoM2OjLa61ItW7g8iI`
  (the destroyed DigitalOcean droplet).
- **Boot-volume backups:** boot volume
  `ocid1.bootvolume.oc1.ap-mumbai-1.abrg6ljrxr3a7t5iaa6uzes2oepoh6vqojlwthwh76yxx62eoxngkaye2mgq`
  has custom policy `easymod-prod-boot-gold`
  (`ocid1.volumebackuppolicy.oc1.ap-mumbai-1.amaaaaaagdua7waa5jbwy2anttm24ora3bg6mb3wub5q5gyqubbpszxbw7ga`):
  weekly FULL Sunday 04:00 UTC retained 30 days + daily INCREMENTAL 05:00 UTC
  retained 7 days.
- **Restore-drill contract:** after any change to the backup path, a backup
  produced on OCI must be uploaded, read back from OCI Object Storage, decrypted,
  integrity-checked and restore-listed. Current proofs are the unattended green
  schedule runs after PR #368 — `48319342217` (2026-12-09), `48590299187` (2026-12-10),
  `48836676212` (2026-12-11), `48996955130` (2026-12-12) — each completing both the
  `Backup PostgreSQL` and `Isolated PostgreSQL restore drill` jobs; run
  `43397427527` remains the first OCI-era proof.
- The DO Spaces bucket and `DO_TOKEN` are retained only until the first green OCI
  off-site run. After that run they are deleted and the DO account can close
  (founder action).

## Rollback

- **No rollback to DigitalOcean exists.** The droplet `easymod-prod` (`572180595`,
  `139.59.249.141`, `s-2vcpu-4gb`, `sgp1`) was **DESTROYED 2026-11-13 (~10:27 UTC)**
  on explicit founder confirmation. The product is pre-launch with no real
  merchants, so DO-era data was declared moot. The droplet list was verified empty
  and OCI health was re-verified immediately after. Any runbook section that says
  "start the DO stack" or "keep the droplet stopped but intact" is void.
- The only rollback is **redeploy-from-GHCR to the OCI host**: re-dispatch
  Release/Production with `PRODUCTION_DEPLOY_ENABLED=true`, the exact
  `DEPLOY-<sha>` marker, and `production` environment approval. It pulls the
  digest-pinned `ghcr.io/mr3826/easymoderator-{backend,frontend,growth-os}` images
  for the target SHA and restarts the stack.
- A rollback is a code/SHA rollback only. It does not restore DO-era data, which no
  longer exists anywhere.

## History timeline

| Date | Event |
|---|---|
| 2026-09-26 | Production ran on the DigitalOcean Singapore droplet `139.59.249.141`; runtime `e6bf0c7e`, 58 migrations. |
| 2026-11-02 | DigitalOcean-era production runtime `91c0558e`. |
| 2026-11-12/13 | `3dda3037` → `90e66d65` (multi-arch image builds, PR #246 merged 2026-11-12T22:13Z); OCI cutover deploy run `43353881466` succeeded 2026-11-13T02:48:55Z. |
| 2026-11-13 ~10:27 UTC | DigitalOcean droplet `easymod-prod` destroyed on founder confirmation; OCI became the only production host. |
| 2026-11-14 02:19Z | `6b367939` → `d427f143` (env-driven Caddy ACME contact + PING-verified Redis readiness, PR #252); protected deploy run `43543879447` succeeded. |
| 2026-11-14 ~20:32Z | `d427f143` → `a4f9324a` (PR #258 channel automation + #256 commercial cutover + #257 landing); deploy run `43637079206`; migrations `20261114_001..005` applied (77 total). |
| 2026-11-14 ~22:17Z | `a4f9324a` → `5256853f` (PR #262 marketing-entry QueryClientProvider hotfix after apex outage); deploy run `43645713275`. |
| 2026-11-15 ~00:33Z | Frontend-only deploy at main `b17e3b64` (PR #264, ADR-0014): apex `/` now serves the static zero-landing; backend pinned `5256853f`/`8f073dfe` (not restarted); deploy run `43657934293`, deployment `7796144473`. |

## Open founder actions

| Action | Why | Current evidence |
|---|---|---|
| Verify Namecheap auto-renew | Registration expires **2027-01-22**, 19 days before the certificates (2027-02-11). Registered 2026-01-22, never renewed, auto-renew unverified. | Namecheap panel; only `clientTransferProhibited` status |
| ~~Add CAA record~~ **Done** | `0 issue "letsencrypt.org"` + `0 issuewild "letsencrypt.org"` live (verified via DoH 2026-11-14, alongside Cloudflare's edge-managed Universal-SSL CAA records). | Cloudflare DNS |
| Consider DNSSEC + registry lock | Zone is not DNSSEC-signed; transfer lock is only `clientTransferProhibited`. | Cloudflare / Namecheap |
| ~~Meta Tech Provider Access Verification~~ **Retired** | Meta retired the separate process on 2026-10-09; do not start or await it. External-merchant access remains UNVERIFIED pending current App Review/Advanced Access and token-grant evidence. | `docs/meta-portfolio-onboarding-20261221/02-evidence-reconciliation.md` §R.1 |
| Close the DigitalOcean account | All DO resources are deleted (droplet, Spaces bucket + key, `DO_TOKEN`, and the 4 orphaned weekly backups via convert→snapshot→delete on 2026-11-14). Only account closure remains. | DO dashboard |

## Receipts

### 2026-11-13 — OCI production cutover

- `DEPLOY_RUN`: `43353881466` (`workflow_dispatch`, success
  `2026-11-13T02:48:55Z`).
- `RUNTIME_SHA`: `90e66d65`; `/api/version` matches; 72 migrations with latest
  `20261103_001_courier_collection_recon_state`.
- `READINESS`: `/health/ready` HTTP 200.
- `DNS`: five A records at `130.210.21.100`, grey-cloud, TTL 300; non-A mail rows
  unchanged.
- `TLS`: five Let's Encrypt certificates live, valid to `2027-02-11T01:59Z`.
- `DEPLOYMENT_GATE`: `PRODUCTION_DEPLOY_ENABLED=false` re-armed
  `2026-11-13T03:14:43Z`.

### 2026-11-13 — first OCI-era backup and isolated restore drill

- `BACKUP_RUN`: `43397427527`, success `2026-11-13T09:35Z`.
- `HOST_PROOF`: SSH fingerprint
  `SHA256:s68VTR/KVo5rQvBhVPaPf24Nb9ieSqbmy4mMtloi3zY` (OCI host ECDSA key).
- `RESTORE_DRILL`: isolated restore drill passed — backup read back, decrypted,
  integrity-checked and restore-listed.

### 2026-11-14 — post-cutover audit

- The 11-agent adversarial audit confirmed the runtime, DNS, TLS and backup facts
  above. It also found and recorded the health-probe traps at the top of this file,
  the missing external uptime monitoring (now covered by `production-watch.yml`) and
  the over-reported Redis readiness field (fixed in this PR: the `redis` field now
  reports `connected` / `degraded` / `not_configured` from per-client
  classification).

### 2026-11-14 — batched deploy receipts (`d427f143`)

- `DEPLOYED_SHA`: `d427f1431c68f6c16a398daa223961f3a0a28dd8` (PR #252), deployed
  via protected `workflow_dispatch`.
- `DEPLOY_RUN`: `43543879447` (`CI / CD`, `workflow_dispatch`, success — dispatched
  `2026-11-14T02:00:47Z`, completed `2026-11-14T02:19:28Z`).
- `SEED_RUN`: `43538146002` (`Seed Meta Review Merchant`, `workflow_dispatch`,
  success `2026-11-14T01:31:47Z`, head `6b367939`).
- `LAUNCH_CHECK`: **5/6 gates PASS**. `launch-readiness` exits 1 solely on the
  expected pre-pilot activation gate:
  - PASS — Infra up: `/health/ready` HTTP 200,
    `commit=d427f1431c68f6c16a398daa223961f3a0a28dd8`.
  - PASS — DB + Redis + vector store: `db=connected redis=connected
    vector=available qdrant`.
  - PASS — Auto-reply DLQ empty: `dlq=0`.
  - PASS — Inbound webhook DLQ empty: `deadLettered=0 held=0`.
  - PASS — Auto-reply canary fresh: last ok 45s ago.
  - FAIL (expected, pilot-pending) — Activation >= 2 shops: unverified;
    `/api/analytics/growth` returns 503 pre-pilot.
- `REDIS_READINESS`: the readiness `redis` field now reflects an actual PING rather
  than only per-client classification (PR #252); production reports `connected`.
- `ACME_CONTACT`: **registered** — the Caddy ACME account contact is supplied from
  the environment instead of being hard-coded (PR #252).
- `WATCH`: `production-watch.yml` green for the deployed SHA.
- `MOBILE_PROOF`: **PASS — API and device proof green at the deployed SHA.** Run
  `43549565230` (success 2026-11-14T03:15Z).
  - API checks: 50 total — 47 passed, 0 failed, 3 skipped (benign: no order /
    conversation entities on production Home pre-launch). Production
    `gitSha=d427f1431c68f6c16a398daa223961f3a0a28dd8` confirmed via HTTP 200 on the
    commit check; `database=connected redis=connected`.
  - Signed artifact: the first proof attempt (`43545688253`) failed before the
    emulator steps because the signed `mobile-release-production-<sha>` artifact
    had expired from Actions storage (its API half was already green). The
    artifact was re-produced by `mobile-release.yml` run `43546632124` (source
    `79743ded41103b54e8ad34b5207fb97bf75359ab`, 90-day retention; EasyMod-mobile
    unchanged since the previous signed build). `verify-android-artifact.js`
    `RESULT=PASS`, `SIGNING=DISTRIBUTABLE`: signer SHA-256 `9d8e323c…` = the pinned
    upload key, schemes v2+v3, ABIs arm64-v8a/armeabi-v7a/x86/x86_64, version
    1.0.0 (1345), `DEBUGGABLE=null CLEARTEXT=false`, embedded config source
    `79743ded…`.
  - Device (API 34 x86_64 emulator, Maestro 2.6.0): `01-journey=PASS`,
    `05-logout-relogin=PASS`, `app-crashes=0`, 1/1 flow passed (52 s). Deeplink
    flows SKIP — no order/conversation on production Home pre-launch.

## Verification limits

The receipts above prove the deployed SHA, the migration ledger as of the
2026-11-13 cutover, readiness, DNS
ownership, TLS issuance and the off-site backup/restore path. They do **not** prove
an authenticated operator walkthrough, a human-visible Sentry receipt, worker
canary behavior, media restore, Qdrant recovery, Redis recovery, or a live
production rollback execution. No claim is made for those boundaries.

## Post-deploy verification (run against the OCI host after each deploy)

```bash
# What is actually running, and since when
ssh root@130.210.21.100 "docker ps --format '{{.Names}}\t{{.Image}}\t{{.CreatedAt}}'"

# Cross-check against the canonical repository main ref
git ls-remote https://github.com/mr3826/easymoderator.git refs/heads/main

# Application-reported release and migration ledger summary. This is not schema proof.
curl --fail --silent --show-error https://api.easymod.tech/version

# Entity-backed schema contract (read-only; must return no drift)
ssh root@130.210.21.100 "cd /opt/easymod && docker compose --env-file .env.prod -f docker-compose.prod.yml run --rm --no-deps -T -e RUN_MIGRATIONS_ON_STARTUP=false backend npm run schema:audit"
```

## Launch-freeze exception log

| Date | Exception | Resolution |
|---|---|---|
| 2026-07-23 | Prod had been running `f1c7ee5` from unmerged branch `codex/messenger-production-recovery` | PR #73 merged as `3f878e3`; the canonical `main` deployment workflow completed successfully and restored the source-of-truth invariant |
