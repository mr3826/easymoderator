# M05 — Production Deployment Receipt (Pending Step 8b Execution)

**Mission:** `M05_INBOX_CONVERSATIONAL_COMMERCE_EXCELLENCE`
**Authority:** ADR-0017 Standing Autonomous Deployment Authority
**Target Verdict:** `M05_INBOX_DEPLOYED_RUNTIME_VERIFIED_FOUNDER_REVIEW_READY`

## Release Contract (populated post-deploy in receipt PR)

- **PR / Candidate Branch Head:** pending Step 8a
- **Merged `main` SHA:** pending Step 8a
- **Qualified Reader Floor (unchanged):**
  - Backend: `sha256:5a308ae6597adbd6e2c68d2bd6c465055d34b167901993d208076cfbc66b5fbb`
  - Frontend: `sha256:9f1262d5c3dab6e40ab4a92fd0cce9bfca3ba141b5263e4966e2cf9c5ff61213`
- **Candidate Immutable Digests (arm64):** pending Step 8b
- **Exclusive Lease Owner:** `m05-inbox-window` (`/opt/easymod/.deploy-lease.json`)
- **Stage 1 (`restore-floor`) Run / Deployment ID:** pending Step 8b
- **Stage 2 (`target=all`) Run / Deployment ID:** pending Step 8b
- **Gate Read-Back (`PRODUCTION_DEPLOY_ENABLED`):** pending Step 8b (must be `false`)
- **Migrations:** zero new M05 migrations (count preserved)

## Runtime Verification Matrix (populated post-deploy)

| Check | Result |
|---|---|
| `/api/version` `gitShortSha` & migrations count | Pending |
| Running container digests & OCI revision label | Pending |
| `/health/ready` & `https://app.easymod.tech/inbox` `200` | Pending |
| `WEB_SESSIONS_ENABLED=true` & `TOTP_ENCRYPTION_KEY` count=1 (never printed) | Pending |
| Post-deploy `ERROR`/`FATAL` logs & `AUTH-20` warnings == `0` | Pending |
| Unauthenticated `401` walls & M12 `easystyle` continuity (`200`/`404`) | Pending |
| Authenticated review-shop synthetic journey (`m05-<runId>`) | Pending |
| Live headless Playwright check on `https://app.easymod.tech/inbox` | Pending |
| Fixture cleanup & baseline review-shop posture restored | Pending |
