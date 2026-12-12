# M12 — Production Deployment Receipt (window 2026-12-12 UTC)

Verdict: **M12_STOREFRONT_DEPLOYED_RUNTIME_VERIFIED_FOUNDER_REVIEW_READY**. Not founder-accepted; no PILOT_GO. Founder UAT open (05-uat-script.md + items below).

## Release chain
- Candidate branch head `d583aa2211d68d86e4e83add9eafdb9aae43093f` — all mandatory CI green on that exact SHA (PR Merge Gate, Security Scan, Quality fast, Playwright, Backend integration, Historical secret scan, Deploy-config dry run, Docker build, Meta-shaped E2E, Growth gates, Isolation/Protected paths).
- Squash-merged to `main` as **`169527c05e5e01417fb506eff787d7ea36cd8e8e`**; main-push CI green after one retry of the transient QEMU arm64 exit-132 in image build; candidate qualification recorded on `169527c0`.
- Two-stage floor window (Dec-12 `653b1541` playbook):
  - Stage 1 `target=restore-floor` — run **49030588606** → floor pair BE `sha256:5a308ae6597a…` / FE `sha256:9f1262d5c3da…`; incumbent-before = `81c3e56e049d…`/`800be06e25d5…`; host confirmed on floor, healthy.
  - Stage 2 paired promotion `target=all` — run **49031524319**, `reuse_qualification=true`, DEPLOY-pin = main tip, environment approval via run-level POST (deployment `8502857575`; approval body requires `comment`).
- Rollback manifest dir: `/opt/easymod/.cutover-rollback/49031524319-1`; rollback floor pair = `5a308ae6`/`9f1262d5` (≥ Auth floor `a8193e21` lineage satisfied by promotion ancestry).

## §6 runtime verification (all on production host, 2026-12-12 ~22:2x UTC, post deploy-job completion 22:15:26Z)
| Check | Result |
|---|---|
| Running images | BE+worker `ghcr.io/mr3826/easymoderator-backend@sha256:98978df063d2…`, FE `@sha256:97766ecc4b49…` — equal to approved candidate digests (read from build log, never assumed); Growth carried `@sha256:9c904dc2…` |
| Revision label | `org.opencontainers.image.revision = 169527c05e5e…` |
| Migration | `20261212_001_storefront_receipt_capability` applied; count 87→**88** |
| Runtime settings | `WEB_SESSIONS_ENABLED=true` preserved at pre-deploy value; `TOTP_ENCRYPTION_KEY` present (count 1; value never printed); **no `M01 AUTH-20` boot warning** |
| Session continuity | anonymous `/api/auth/me` → 401 contract; flag rendered through `.env.prod` (CI-rendered file, #385 guard sites intact) |
| Legacy receipts | 3 pre-M12 rows: `token_hash` present, `token_encrypted` NULL → permanent hash-lookup path; founder-side confirmation of the 3 delivered links is a UAT item |
| Synthetic COD order | `POST checkout` → **201 `ORD-EA7F0B95-000005`**, total ৳1,650 (quote ৳1,590 + ৳60 zone delivery), `COD/unpaid`, receipt token issued; **same-key replay → byte-identical 201**; inventory **19→18 = exactly one deduction**; `orders` rows for the order number = 1 |
| Receipt capability | newest receipt `token_encrypted NOT NULL` (AES-256-GCM recovery live); `GET /api/storefront/public/receipt/<token>` → 200 with correct order/status |
| Entitlement boundaries | published entitled shop `easystyle` → catalog 200; unentitled/unknown slug → **404** (`STOREFRONT_NOT_FOUND`; entitlement denial = `STOREFRONT_UNAVAILABLE`; gate-read failure = 503 fail-closed — pinned by integration lane) |
| Stability | backend/worker log scan since deploy: **0 error/fatal**; all containers healthy; edge 200 |
| Deployment protection | `PRODUCTION_DEPLOY_ENABLED` re-armed→**false**, effective state re-read = false |

## Residual disclosures
- Mobile LCP median 5.22 s (4G-emulated, idle machine) — improvement, not complete mobile excellence; app-wide 607 kB boot chunk deferral disclosed.
- SF-19: production DB pool default max 5 → ~4 concurrent checkout commits on a hot product; honest rejections only; **founder runtime-sizing decision**.
- Anonymous `/api/auth/me` bootstrap pings: Auth-owned handoff unchanged.
- TOTP usability with the founder's real credential = founder UAT (engineering verified provisioning only).

> Provenance: authored in the M12 window session; committed via the follow-up docs PR
> `docs/standing-deploy-authority-20261213` (receipt-commit pattern, precedents #363/#326).
> Dated 2026-12-13 in the window author's local day; all timestamps here normalized to UTC
> against Actions-API facts (promotion run 49031524319 deploy job 22:13:34→22:15:26Z,
> deployment 8502857575 created 22:09:16Z).
