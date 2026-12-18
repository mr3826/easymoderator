# M08 — 05 CI / Merge / Deploy Receipt

## Protected merge

| Item | Receipt |
|---|---|
| PR-1 backend | [#401](https://github.com/mr3826/easymoderator/pull/401), merged squash at `16f223b1` |
| PR-2 surfaces | [#402](https://github.com/mr3826/easymoderator/pull/402), merged squash at `0fe02622` |
| Test-only e2e stabilization | [#403](https://github.com/mr3826/easymoderator/pull/403), merged squash at `b56b418e` |
| Final main SHA | `b56b418ecc2f1ff8ee99d227aef559da610fd40a` |
| Merge method | squash; no admin/bypass; protected checks + environment rules respected |

## Pre-merge evidence

- Backend unit: 517 suites / 7524 tests green after review pass.
- Full backend integration: 56 suites / 526 tests green locally; M08 battery 16/16 on disposable PG16+Redis.
- Frontend vitest: 174 files / 2130 tests green with file parallelism disabled (the default parallel run had a pre-existing ECONNREFUSED/ProfileTab load flake; isolated and serial run green).
- Mobile jest: 35 suites / 301 tests green; mobile `tsc --noEmit` zero errors.
- Orders Playwright: 30/30 across guardrails, management, and M08 workspace; CI's full 260-test job required a test-fixture update for the new activity route and a semantic COD assertion; final protected run green.
- Independent engineering/security review: C-1 + 10 major findings fixed; residual limitations recorded in 07.
- Independent product/visual review: B-1/B-2 + M-3…M-19 fixed or registered; seven visual artifacts captured.

## Release window

| Stage | Run | Result |
|---|---|---|
| Main build/publish candidate | `50377843885` (final SHA build) | success; candidate images published |
| Stage 1 restore-floor | `50353180049` | success; floor pair verified and promoted before candidate |
| Stage 2 paired promotion | `50382711113` | success; exact candidate pair deployed |
| Authenticated runtime proof | `50389040584` | 17/18 checks pass; designated merchant credential returned 401 (see 06) |

Final candidate digests:

- Backend: `sha256:cd2967f314337f837c09bacc8aa185c367ee3de3dd08dd623248b0095b67b54e`
- Frontend: `sha256:4cdf19556f483df94af02e94350a4c4263f503f6d413353502b99d7d4e8a9748`

Rollback floor pair used by Stage 1/2:

- Backend: `sha256:5a308ae6597adbd6e2c68d2bd6c465055d34b167901993d208076cfbc66b5fbb`
- Frontend: `sha256:9f1262d5c3dab6e40ab4a92fd0cce9bfca3ba141b5263e4966e2cf9c5ff61213`

The failed early dispatches were fail-closed validation attempts (missing paired
digests, then wrong candidate-vs-floor pairing); none deployed. The final release
used the authoritative stage-1 floor → stage-2 paired promotion contract.

## Gate state

`PRODUCTION_DEPLOY_ENABLED=false` after proof. The production environment approval
was recorded by `mr3826`; no gate remains armed.
