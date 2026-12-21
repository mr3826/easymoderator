# Reviewer Package

## Review Intent

Mission 02 adds an opt-in, path-bound Business Portfolio discovery branch and a
separately gated, read-only history preview without changing ordinary OAuth,
connect authorization, webhook ingestion, or live Inbox state.

## Review Checklist

- Confirm ordinary OAuth URL and reconnect behavior remain byte-identical.
- Confirm the browser supplies only `connectionPath`; server code resolves and
  re-checks configuration IDs.
- Confirm standard callbacks make zero portfolio Graph calls.
- Confirm portfolio discovery is bounded, owned-only, token-redacted, and uses
  the status/reason whitelist.
- Confirm Page credentials are required server-side for connect and that
  portfolio membership is never treated as a credential.
- Confirm history preview is gate-first, tenant-scoped, rate-limited, read-only,
  opaque-keyed, text-only, and free of token/provider IDs in its DTO.
- Confirm no history result enters live Inbox tabs, counts, SSE sorting, queues,
  persistence, consent events, or billing usage.
- Confirm EN/BN controls are capability-driven and no send/reply control appears
  in the preview section.

## Local Receipts

- `npm run test:security:meta-pages`: 15 suites / 361 tests PASS.
- `npm run test:discovery`: 603 tracked tests, every test has exactly one home.
- Frontend `npm run test:unit`: 184 files / 2,249 tests PASS.
- Frontend mock browser proof: 4 tests PASS (`meta-oauth-contract.spec.ts` and `meta-portfolio-connect.spec.ts`).
- Dedicated backend Meta-shaped E2E: infrastructure-blocked, 7 suites / 115 tests could not connect to PostgreSQL `127.0.0.1:55433`; no feature assertion ran.
- Frontend `npm run build`: PASS.
- Root `npm run verify:claims`: 8/8 checks PASS.
- Backend `npm run build`: PASS.
- Backend integration: 58 suites / 539 tests PASS against isolated PostgreSQL 16 and Redis 7 services after explicit `REDIS_URL`/`REDIS_PORT` injection and a clean database reset.
- Dedicated backend Meta-shaped E2E: 7 suites / 115 tests PASS against a separate isolated PostgreSQL 16 and Redis 7 service pair.
- Live Meta Graph/TestApp behavior: UNVERIFIED.

## Short Recording Scripts

### Portfolio happy path

1. Open Chat Settings with the portfolio gate enabled.
2. Show the ordinary connection action and the separately labeled portfolio action.
3. Select the portfolio action, complete consent, and show the business selector.
4. Select a verified Page, connect it, and show the existing connection result.
5. Show that a portfolio-only unverified Page is disabled and cannot connect.

### Denied and partial paths

1. Repeat with `business_management` absent and show `DENIED / PORTFOLIO_PERMISSION_MISSING`.
2. Simulate a bounded Graph refusal and show `UNAVAILABLE / PORTFOLIO_READ_FAILED`.
3. Show that partial discovery is labeled partial, never “no Pages”.

### History preview

1. Open the separate Earlier conversation preview panel in Inbox.
2. Select one connected Page and open the preview.
3. Show read-only messages, direction, timestamps, and partial/unavailable copy.
4. Show there is no composer, send button, reply button, unread-count change,
   live-thread insertion, or persistence side effect.

All recordings must be labeled INTERNAL ONLY until the TestApp reviewer confirms
the app, permissions, account roles, and current screen-recording policy.

## External Review Blockers

- TestApp setup values in `03-testapp-setup-sheet.md` are still unresolved.
- Live permission/App Review status is not available in this environment.
- No production deployment, gate arm, lease claim, or merchant-data change was performed.
