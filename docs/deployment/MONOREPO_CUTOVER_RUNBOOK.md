# EasyModerator monorepo cutover runbook

This is the authoritative cutover contract for the monorepo deployment path.
It intentionally supersedes the retired Cloud Run deployment procedure; that
historical procedure is not part of the current checkout.

## Safety gates

Production deployment remains disabled until every gate below is evidenced:

- Repository variable `PRODUCTION_DEPLOY_ENABLED=false` during preparation.
- Required production configuration is present: database, Redis, JWT/session/
  CSRF/HMAC, Meta, payment/channel encryption, email, and at least one alert
  sink. Secret values must never be committed or printed.
- Required deployment credentials are present under the canonical names
  `DEPLOY_HOST` and `DO_SSH_PRIVATE_KEY`. The SSH contract is `root@host` and
  `/opt/easymod`.
- Production environment reviewers and main-branch restrictions are verified;
  if the GitHub plan cannot provide them, the cutover remains blocked.
- A fresh database backup and a restore check are recorded before the first
  migration against the live database.
- `npm ci`, backend security/unit tests, backend integration tests, frontend
  unit/build checks, the Growth OS typecheck and build, and the historical
  secret scan are green.

The trusted post-merge entrypoint is `.github/workflows/release.yml`. It calls
the guarded CI/CD engine only from `main` or an operator workflow dispatch.
Pull-request validation remains non-publishing and non-deploying; the
production deploy path requires the existing `PRODUCTION_DEPLOY_ENABLED`
control, exact `DEPLOY-<main SHA>` confirmation, and the production environment.

Telegram is disabled by default. It is an optional integration and may be
enabled only by setting the `TELEGRAM_ENABLED` repository variable and adding
all three Telegram secrets. bKash is likewise disabled unless explicitly
enabled and fully configured.

## Non-deploy dry run

The safe dry run must not use SSH and must not alter the live droplet:

```bash
npm ci
npm run test:backend:integration:docker  # disposable Postgres 16 + Redis 7; Docker required
npm run test:backend
npm run test:frontend
npm run test:growthos
docker compose --env-file .env.prod -f docker-compose.prod.yml config
```

The final compose command is valid only with a local, untracked `.env.prod` and
the immutable image references supplied by the deployment job:
`GHCR_IMAGE_BACKEND` and `GHCR_IMAGE_FRONTEND`. The deployment workflow itself
does not run when `PRODUCTION_DEPLOY_ENABLED` is false. It renders and validates
the environment before SSH only when the operator later enables the guarded
deployment path.

`scripts/render-production-env.js` writes Docker-native `KEY=value` lines and
rejects newline/NUL injection. The runtime decodes legacy JSON-quoted values
before production validation so an older `.env.prod` fails safely only when its
underlying value is actually invalid; malformed quoting remains rejected.

When Docker is unavailable, CI is the authoritative integration execution: the
`meta-e2e` job provisions the same disposable PostgreSQL 16 and Redis 7 services
and runs `npm run test:integration` at Node 20. The integration suite deliberately
does not start Qdrant; it verifies the documented safe-empty vector degradation.

## Image and migration rules

- Application services must use the candidate SHA image tag or a captured
  `RepoDigest`, never a mutable `latest` fallback.
- Qdrant is pinned by digest in both Compose files.
- The candidate backend image is config-validated before service replacement.
- Only additive, backward-compatible migrations may run during cutover. Do not
  run `migrate:down` against production as a rollback mechanism.
- After the candidate migration, the deploy job runs `npm run schema:audit`
  against the target database before replacing any service. A migration ledger
  row is not sufficient proof that the entity-backed schema is complete; any
  missing table, column, incompatible type, required-column drift, or enum
  value fails the rollout closed.
- The deploy job must capture the currently running backend/frontend digests
  before replacement and keep the backup available until the health gate is
  complete.

## Growth OS first rollout

Growth OS is built and published by `growth-os.yml`, not by `ci-cd.yml`. The
deploy job therefore has no build-job digest for it: it reads the digest of the
running `easymod-growth-frontend-1` container and carries it forward unchanged.

That means `ci-cd.yml` fails closed the first time, before Growth OS has ever
run on the droplet — by design, because a tag would make the deploy
irreproducible and the rollback meaningless. Obtain and verify the first image
digest with:

```bash
cd /opt/easymod
docker pull ghcr.io/mr3826/easymoderator-growth-os:REPLACE_WITH_COMMIT_SHA
docker image inspect -f '{{index .RepoDigests 0}}' \
  ghcr.io/mr3826/easymoderator-growth-os:REPLACE_WITH_COMMIT_SHA
```

Set the repository variable `GROWTH_BOOTSTRAP_DIGEST` to the printed bare
`sha256:...` value, then deploy normally. The production environment file is
regenerated on every deploy, so a value written there is discarded. A running
Growth container always takes precedence over the bootstrap variable, so it
self-disarms after the first rollout. If the first rollout fails, the restored
pre-Growth Compose snapshot removes the Growth container during rollback.
After the first successful rollout, unset the repository variable
`GROWTH_BOOTSTRAP_DIGEST`; if the container is later lost, leaving it set could
resurrect a stale image instead of failing closed.

The placeholder above is an operator input, not a credential.

## Automatic rollback

The workflow stages config in a private per-attempt directory. Under the host
deploy lock, it verifies the captured checksums and image digests and installs
the rollback trap before activating any staged config. On ordinary failure,
the trap restores and verifies the prior config and images. The candidate still
fails; exit 70 means recovery itself needs operator attention. The workflow does
not change `PRODUCTION_DEPLOY_ENABLED`.

An `active` record under `/opt/easymod/.cutover-rollback` blocks a new cutover
after an interrupted or failed recovery. An authorized operator must reconcile
the recorded snapshot, checksums, image refs, running release and health checks
under the deploy lock before clearing it. Do not remove the marker to retry an
unverified cutover. Keep snapshot contents on the host; the environment file can
contain credentials. This is an application rollback only; a schema rollback
requires a reviewed forward fix or a database restore after confirming data-loss
impact.

Keep the current rollback set until the release observation window closes and
the release owner confirms recovery is no longer required. Do not prune its
images or purge snapshots while an active marker or unresolved incident exists.
After that point, retire completed snapshots using the host's approved secrets
and backup retention policy; do not upload credential-bearing files as evidence.

Manual recovery, if the workflow runner is unavailable:

```bash
cd /opt/easymod
export GHCR_IMAGE_BACKEND='REPLACE_WITH_CAPTURED_BACKEND_REPODIGEST'
export GHCR_IMAGE_FRONTEND='REPLACE_WITH_CAPTURED_FRONTEND_REPODIGEST'
export GHCR_IMAGE_GROWTH='REPLACE_WITH_CAPTURED_GROWTH_REPODIGEST'
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --no-build --remove-orphans
curl --fail https://api.easymod.tech/health/ready
curl --fail https://api.easymod.tech/health
```

The Compose file renders the Growth service from an environment variable too,
so all three immutable shell exports above are mandatory — omitting the third
fails interpolation, and a service-filtered `up` never removes an orphaned
service from the running set. Export the Growth reference in the shell only;
never add it to the regenerated host environment file.

The executable non-production rehearsal runs from the repository root in the
CI `Deployment configuration dry run` job:

```bash
bash scripts/rollback-rehearsal.sh
```

It resolves real `node:20-alpine` and `node:22-alpine` RepoDigests at runtime,
extracts the digest, checksum and restore functions directly from the shipped
`ci-cd.yml`, and stages synthetic
previous/candidate files under an owned `/opt/easymod` layout. The rehearsal proves the candidate state is
rejected, then proves the actual rollback restores both captured image
references, the environment hash, Compose, the Caddyfile, and both health checks;
it also proves missing previous images fail closed. This does not prove that a
specific previous application image is compatible with a candidate schema. Its
`rollback-rehearsal-evidence` artifact is a machine-readable receipt. It must not run `migrate:down`:
application rollback can restore images, while a schema change requires a reviewed
forward migration or an isolated database restore.
The current production source and its tags remain the operator's rollback
inputs; this repository must not be required to boot in order to execute that
recovery.

## Restore-floor recovery

A Stage 2 promotion requires the qualified reader-only floor to be the running
incumbent, and a verified floor restore is also the last-resort recovery when a
promoted writer must be taken out of service. Use the guarded `ci-cd.yml`
dispatch (`target=restore-floor`) instead of a manual SSH interlude:

- Dispatch on `main` with `deploy_confirmation=DEPLOY-<current main SHA>` and
  `PRODUCTION_DEPLOY_ENABLED=true`. The job additionally runs only on a direct
  `ci-cd.yml` `workflow_dispatch` and sits behind the production environment
  approval.
- `existing_backend_digest` and `existing_frontend_digest` are reinterpreted as
  the qualified floor pair to restore, not a new candidate build.
- `expected_rollback_backend_digest` and `expected_rollback_frontend_digest`
  are the backend/worker and frontend digests currently running on the writer.
  The restore refuses to activate unless the live containers match them
  exactly, so the running release is provably the rollback target.
- Leave `wipe_db_first`, `seed_admin`, `expect_schema_drift`, and
  `growth_image_override` empty; the runner rejects the dispatch otherwise.
  Growth is carried forward from the running container.

Before any SSH the runner resolves the floor image's `linux/arm64` OCI revision
label, requires it to be a 40-hex ancestor of the dispatch main SHA, verifies
the floor's reader-only projection source, and verifies the dispatch SHA is
still the writer projection. On the host the restore reuses the deploy
machinery: the same lock, the same active-transaction refusal (exit 70), the
same incumbent snapshot, transaction marker, image/identity/health/queue gates,
and the same rollback path. It stages no candidate configuration, copies no
candidate files, and runs no migrations; the floor images boot against the
unchanged live configuration.

After every attempt — success, automatic rollback, or exit 70 — the operator
sets `PRODUCTION_DEPLOY_ENABLED` back to false through the repository control
plane; the workflow never mutates it. Any retained `active` record under
`/opt/easymod/.cutover-rollback` must be reconciled against its transaction
record, snapshot checksums, image references, running release, and health
checks before the next cutover.

The placeholders above are operator inputs, not credentials and must never be
replaced in committed documentation.

## Release-window preflight (`release-window-plan`)

Before ANY two-stage dispatch, generate the plan from live facts instead of
reconstructing digest relationships by hand (the 2026-12-14/15 window proved
why — three fail-closed dispatches came from manual input mistakes):

```bash
node EasyMod-backend/scripts/release-window-plan.js \
  --candidate <full-main-sha> \
  --floor-backend sha256:<qualified-floor-be> --floor-frontend sha256:<qualified-floor-fe> \
  --ssh-target ubuntu@<host> --ssh-key ~/.ssh/easymod_oci_deploy \
  --owner <agent-id> [--window <window-id>] \
  [--check-only | --claim-lease [--takeover-stale] | --release-lease]
```

FU-M06-01 (closed 2026-12-20): boolean flags are now parsed into the fields
the code actually reads, unknown/malformed/repeated flags exit 2 before any
host or GitHub adapter exists, and the three modes are mutually exclusive.
`--check-only` is strictly read-only — it never pulls probe images, never
touches the lease or the gate, and lists what it could not prove under
`incomplete_evidence` instead of pretending. `--claim-lease` runs the full
preflight first and refuses to claim while ANY blocker (including an
unreadable gate state or a competing run) is open; the claim itself is one
`flock`-guarded compare-and-create (temp file + rename) and the planner then
re-reads `/opt/easymod/.deploy-lease.json` to verify what the host actually
persisted. `--release-lease` needs only `--owner` plus the exact window
identity (`--window`, or the leading 12 chars of `--candidate`): it never
requalifies the candidate, so a failed deployment can always release its OWN
lease after main has moved; owner AND window must both match in the same
locked compare-and-remove, otherwise the lease is KEPT. A stale lease is
never silently taken over — after confirming no live run, opt in explicitly
with `--takeover-stale` (age is re-checked under the lock). A corrupt lease
is always refused: inspect it, confirm no live run, and remove it out of
band — the planner will not delete what it cannot attribute. Exit codes:
0 clean plan, 1 blockers, 2 argument/usage contract violated (writes were
impossible), 3 crash.

It verifies: candidate == main tip; exact-SHA qualification lanes + Security
Scan; candidate `:sha` tags resolve to arm64 images whose revision labels
equal the candidate (host pull, content-addressed); the floor pair is
reader-only, arm64 and an ancestor of the candidate; the running incumbent is
classified (floor / candidate / other writer); lease-based exclusive ownership
(plain `docker rmi` only — force-remove detaches `RepoDigests` from running
images and breaks the deploy guard); competing release runs; live gate and
runtime baseline. Output: complete Stage 1 (unless already on floor) and Stage
2 `workflow_dispatch` input JSONs, or fail-closed blockers BEFORE dispatch.
Floor digests are inputs from the last receipt (never re-derived from "latest",
which is a writer). After deploying, the lease is released (`--release-lease`).

### Why the two-stage (floor rehearsal → paired promotion) contract is kept

Evaluation 2026-12-15, per the CI/CD recovery mission §6. The guard set is
intentional, not accidental:

1. Stage 2 requires `expected_rollback_*` == the pair RUNNING on the host
   (rehearsal proof — the deploy job refuses to promote when the live
   containers drifted from the rehearsed rollback state).
2. Stage 2 additionally requires that rollback revision to be READER-ONLY
   (no `reply-confidence.service.js` writer surface) and a merge-base ancestor
   of the candidate, and re-verifies the candidate carries the writer
   projection.

Together they guarantee every promotion is preceded by a proven, healthy
restore to a recovery revision that cannot leak writer-AI behaviour — the
property the reader/writer split exists for (hardened message projection,
reply-confidence gating). Replacing it with "promote directly, roll back to
the previous writer" would delete the rehearsal and let a promotion roll back
onto an image whose reader-safety was never re-proven in production. The
original reader/writer transition is ALSO the reason the current floor
(ad79cd9c lineage) is older than recent writer releases — trimming the
contract is an architecture exception requiring independent security review;
it was NOT taken. Operational fragility instead moved into tooling: the
preflight above emits the exact inputs, and the guard messages now have a
documented failure-class table (this receipt + 07-receipt incident notes).

### Failure-aware retry policy (window-observed classes)

| Class | Signature | Disposition |
| --- | --- | --- |
| Deterministic test failure | `Customer360.test.tsx` async pin | fix source; never rerun |
| Invalid two-stage inputs | "rehearsed rollback digest", "not a reader-only recovery revision" | re-run preflight; restore floor first; never swap writer for floor |
| Security/compat rejection | projection/ancestor guard errors | satisfy the contract or stop — do not widen inputs |
| Transient infra | QEMU `signal 4 (Illegal instruction)` exit 132 in emulated arm64 layer; runner cache collisions | bounded targeted retry of THAT job; if the head moved, qualify the new head instead (superseded) |
| Host state drift | "running services are not backed by content-addressed images" | re-pull the running digests (restores `RepoDigests`, no restart); investigate which tool force-removed tags |
| Flaky lane on exact SHA | rerun flips success/failure, no source delta | one full rerun max per head, then root-cause |

Reuse (`reuse_qualification=true`) is honored only when the qualification
record is still valid per `verify-candidate-qualification.js` TTL/security
rules — the platform enforces this server-side; never hand-approve around it.
