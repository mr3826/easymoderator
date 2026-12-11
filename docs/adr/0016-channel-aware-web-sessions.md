# ADR-0016: Channel-aware web sessions on the shared session authority

Status: Accepted (2026-12-12)
Amends: docs/mobile/adr/M-004-native-auth.md (the "web tokens carry no sid" invariant)
Context: M01 auth audit → founder decision D-AUTH-04 (docs/auth-pilot-readiness-v1/30-D)

## Decision

Browser (web) sessions become first-class rows in the existing
`user_sessions` authority, partitioned by an additive `channel` column
(`native` default | `web`), instead of continuing to share one user-level
refresh slot (`users.refresh_token`).

- **Tokens**: web access/refresh JWTs issued while `WEB_SESSIONS_ENABLED`
  carry `{sid, chan:'web'}` (refresh also `{generation}`). The row stores the
  SHA-256 hash of the current refresh token + generation — the exact lineage
  model proven by native auth (M-004), reused, not duplicated.
- **Middleware**: the `sid` branch of `authenticate` is channel-aware. The
  row's `channel` is authoritative and must agree with the `chan` claim
  (mismatch = 401). Web rows get the full web method surface and are NOT
  subject to `MOBILE_API_ENABLED` or the native read-only perimeter; native
  rows keep M-004/M-010 treatment byte-for-byte, including the flag gate
  before any session lookup for tokens without `chan:'web'`.
- **Rotation**: per-session compare-and-swap (row id + presented hash +
  generation). Concurrent same-cookie refresh: one winner, one 409
  `AUTH_REFRESH_CONFLICT`, no mutation. A per-session grace marker
  (`refresh_prev:{sid}`, 5 s) keeps the documented same-browser stale-jar
  retry a benign 409; an out-of-grace replay of a rotated token revokes ONLY
  that session (row deactivated, session-scoped audit + ops alert). The
  epoch (`users.token_version`) stays the account-wide kill for password
  reset, suspension, membership removal, TOTP disable, and revoke-all.
- **Revocation semantics**: logout of a session browser revokes exactly that
  row (legacy sid-less logins keep the slot-null behavior while the fallback
  window is open); revoke-others with a session caller kills every other row
  plus the legacy slot without touching the caller; revoke-all remains the
  account-wide kill. `GET /api/auth/sessions` reports
  `webSessionModel: 'per_session'` and honest `isCurrent` via the caller's
  sid, plus `channel`/`shopId` per row.
- **Shop context**: `POST /api/shop/switch` (previously a dead client path)
  rebinds the caller's row and reissues the access token with the same
  lineage; the old-shop token dies on the next request via the binding
  check. Other browsers never move.
- **Native isolation**: native refresh/logout-proof/switch-shop refuse
  `channel='web'` rows; web endpoints refuse native rows. Response shapes
  unchanged; the ADR M-003 fixture guard stays green.

## Migration (bounded, no forced re-login)

- One additive migration (`20261211_001_web_session_channel`): column +
  partial active index; runs against the live schema before service swap;
  rollback never downs the schema.
- `WEB_SESSIONS_ENABLED` gates ISSUANCE only. **Acceptance of web-sid
  tokens is unconditional**, so rolling back to this image with the flag off
  still honors issued sessions (no merchant interruption).
- Dual-write: while issuance is on, new web logins ALSO refresh the legacy
  slot, keeping pre-flip sid-less cookies valid; the slot path accepts
  sid-less tokens only if issued before `WEB_SESSIONS_LEGACY_CUTOVER_MS`
  (a fixed date after the approved flip window). With a 7-day refresh TTL,
  no acceptable legacy token can exist one week after cutover — the fallback
  is provably bounded and its branch is removed in a ledgered follow-up PR.
- Rollback floor: the channel-aware image. Rolling back PAST it after the
  flag flip forces browser re-authentication (~7 pilot users; documented).

## Consequences

- The repo's historically most-protected auth invariant is deliberately
  rewritten (founder-approved); the tests that pinned it
  (`auth-web-session.integration.test.js` logout/supersession pins) were
  changed on purpose with the legacy path moved to an explicit
  flag-off suite, and per-session semantics gained new integration coverage.
- `MOBILE_API_ENABLED=false` no longer affects browser sessions (it never
  should have; it was coupled through "any sid = native").
- Session caps are per channel (native 3 unchanged, web 10), so browsers can
  no longer evict devices.
- ADR-0012 cross-cutting review applies (auth middleware + modules/auth
  touched); mobile native contracts and CI proof lanes are re-run green.
