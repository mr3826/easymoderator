# M08 — 06 Authenticated Runtime Receipt

Runtime proof timestamp: 2026-12-18 UTC. Final main SHA:
`b56b418ecc2f1ff8ee99d227aef559da610fd40a`.

## Public Exact-SHA And Readiness

`GET https://api.easymod.tech/api/version`

```json
{
  "gitSha": "b56b418ecc2f1ff8ee99d227aef559da610fd40a",
  "gitShortSha": "b56b418e",
  "buildTime": "2026-12-18T20:25:30Z",
  "startedAt": "2026-12-18T21:00:19.192Z",
  "migrations": { "count": 92, "latest": "20261216_001_invoice_subscription_nullable" }
}
```

`GET https://api.easymod.tech/health/ready`

```json
{
  "service": "easymod-backend",
  "status": "ready",
  "database": "connected",
  "redis": "connected",
  "redis_details": {
    "session": "ready", "cache": "ready", "rateLimit": "ready",
    "legacy": "ready", "ssePub": "ready", "sseSub": "ready"
  },
  "commit": "b56b418ecc2f1ff8ee99d227aef559da610fd40a",
  "version": "1.0.0"
}
```

## Authenticated Production-Proof Workflow

Workflow: [run 50389040584](https://github.com/mr3826/easymoderator/actions/runs/50389040584)
with `EXPECTED_SHA=b56b418ecc2f1ff8ee99d227aef559da610fd40a`,
`EXPECT_MOBILE_API=enabled`, `RUN_DEVICE=false`.

17/18 checks passed:

- Exact API commit identity.
- PostgreSQL + all Redis readiness clients.
- Web and Growth pages.
- Cookie-less, malformed, forged-token, CSRF, unknown-account, 2FA, native-route
  and native-write authorization walls.
- Super-admin native read-only boundary.
- Native session cleanup path.

One check failed: the designated merchant identity (`merchant@easymod.tech` with
the repository's `META_REVIEW_MERCHANT_PASSWORD` secret) returned HTTP 401. No
synthetic order/customer/return mutation was attempted after that authentication
failure, and the proof workflow cleanup still ran. This is an operational
credential/account-rotation blocker for the authenticated mutation half of UAT,
not a runtime health or authorization-wall failure. The secret must be rotated
or the designated merchant account restored before claiming authenticated
merchant mutation proof.

## Gate And Rollback

- `PRODUCTION_DEPLOY_ENABLED=false` verified after the proof workflow.
- Stage-1 floor and stage-2 candidate promotion succeeded before this receipt.
- Final candidate backend/frontend digests and rollback floor are recorded in 05.
- No production database wipe/seed was requested or executed.

## Runtime Limitation

Because the designated proof identity returned 401, Phase E has a **partial
authenticated receipt**: public exact-SHA/readiness and negative authorization
proof are complete; authenticated create-confirm-amend-return synthetic UAT is
blocked pending credential repair. Do not mark `order.fromchat` as production
verified from this receipt alone.
