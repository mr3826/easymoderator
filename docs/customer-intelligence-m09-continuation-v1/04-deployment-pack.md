# M09 Continuation — Deployment Pack (ONE window, ADR-0017)

Preconditions (verify at window start): main = PR2 merge SHA; candidate build
digest-pinned for BOTH images (FE-unchanged → forced `target=all` build-only
at gate=false pattern); SSH works (proven 2026-12-13); review shop facts:
shop `ea7f0b95-4e21-5c98-9c64-f850a47fcd84`, owner `b40b668d`
(merchant@easymod.tech, TOTP false), `customer_intelligence=false`,
`action_queue=false`, 5 synthetic orders, 88 migrations.

## Procedure (exact, two-stage, job-level assertions)
1. **Preflight (read-only)**: `/api/version` SHA, migrations=88, flags row,
   admin role + TOTP re-confirm, `user_shops` owner, orders count.
2. Arm `PRODUCTION_DEPLOY_ENABLED=true` → read back true (vars freeze at run start).
3. **Stage 1 restore-floor** — inputs (ALL FOUR digests, the M09 trap):
   `existing_backend_digest=sha256:5a308ae6…` `existing_frontend_digest=sha256:9f1262d5…`
   (qualified reader floor) + `expected_rollback_backend_digest` /
   `expected_rollback_frontend_digest` = RUNNING writer pair digests (read from host at
   window start). Wait success → host ON FLOOR + healthy.
4. **Stage 2 paired promotion** — `target=all`, `deploy_confirmation=DEPLOY-<full main SHA>`,
   `existing_backend/frontend_digest` = candidate digests, `existing_candidate_sha=<main SHA>`,
   `expected_rollback_*` = stage-1 pinned pair, `reuse_qualification=true`. Environment
   approval POST **with comment**. Assert job-level conclusions (not run status).
5. **Post-deploy assertions**: host images == candidate digests; version SHA; migrations
   still 88; `WEB_SESSIONS_ENABLED=true`; TOTP key count=1; `AUTH-20` boot warnings 0;
   health/edges 200; 0 error-level logs since deploy; M12 continuity (catalog 200,
   unknown-slug 404); rollback manifest dir exists.
6. **Flag enable (CI-20 activation)**: host-side
   `sudo docker exec -i easymod-backend-1 node - < EasyMod-backend/scripts/pilot-review-shop-activation.js enable --shop <uuid>`
   (admin API, audited) → read back true → audit row `admin:pilot_features_update` →
   next 10-min sweep shows `detector_run_complete shops:1`.
7. **Synthetic chain (marked `ci20-<runid>`, disclosed)**:
   create 1 synthetic customer + conversation + 2-3 backdated purchase-intent messages
   (quiet ≥30 min) → sweep detects HIGH → owner-session `POST contacted` (manual,
   ADR-0008) → public storefront checkout with the same phone (CSRF + Idempotency-Key)
   → unambiguous convert (hook) → order transitioned to delivered →
   `summary.converted_outcomes.delivered` increments. Second order cancelled-after-
   dispatch → counts `cancelled`, never `returned`. Opt-out probe → next sweep resolves
   the live row `OPTED_OUT` (CI-03 live proof). Clean conversation/messages/customer;
   KEEP orders as marked fixtures (M12 precedent). Exact counts in the receipt.
8. **Authenticated merchant battery**: re-dispatch `seed-meta-review-merchant.yml`
   (`expected_sha` = main tip, confirm `META-REVIEW-SEED`, gate false) → idempotent seed
   + NEW post-seed verification phase runs the feature-ON battery as the review-shop
   owner inside the container (counts-only log).
9. **Restore posture**: activation `disable` → read back false → zero-gated-reads
   re-check (opportunities stay 0 after disable except marked fixture rows; document
   residual synthetic orders) → gate disarm + re-read false.
10. **Receipt PR**: `07-receipt.md` + register + #389 comment (20-item dispositions).

## Rollback
Floor pair `5a308ae6…`/`9f1262d5…`; manifest dir `.cutover-rollback/<run>-1`; same
restore-floor procedure (four-digest contract) if a revert is needed.

## Fail-closed expectations (from the previous window — do not paper over)
- Missing any of the four stage-1 digests → silent exit at "Qualify floor images" (pre-SSH).
- Missing `existing_candidate_sha` → silent failure at "Set image tags".
- Restoring-to the RUNNING writer pair instead of the READER floor → floor qualification rejects.
