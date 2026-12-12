# WEB_SESSIONS_ENABLED Activation Runbook (M01 D-AUTH-04 Option A — ADR-0016)

Status: PREPARED, NOT EXECUTED. The activation window is a separate founder
authorization; issuance stays OFF until then (deployed 2026-12-11 at
`a8193e21` with `WEB_SESSIONS_ENABLED=false`).

## Preconditions (verify every item before the flip)

1. **Renderer pass-through is live** — PR #383 (`.github/workflows/ci-cd.yml`
   wires `vars.WEB_SESSIONS_ENABLED` and the render emits an explicit
   `WEB_SESSIONS_ENABLED=` line). Without it a flip can only be host-appended
   and the next deploy would silently destroy it (proven 2026-12-11 with
   `TOTP_ENCRYPTION_KEY`).
2. **Cutover re-derivation (blocking check).** `auth.constants.js` fixes
   `WEB_SESSIONS_LEGACY_CUTOVER_MS = 2027-01-01T00:00:00Z`. The sid-less legacy
   refresh fallback is accepted only when the flag is ON **and**
   `decoded.iat * 1000 < cutover`. Every pre-flip session must therefore get at
   least one refresh before the cutover:
   `activation_date + JWT_REFRESH_EXPIRES_IN (prod: 7d) ≤ 2027-01-01`
   → activation must happen **on or before 2026-12-25**, otherwise raise the
   constant in a reviewed PR first (backdated-iat tests keep proving the bound).
   Re-read the live `JWT_REFRESH_EXPIRES_IN` from `.env.prod` at activation
   time; do not trust this document's copy if lifetimes were ever changed.
3. **TOTP_ENCRYPTION_KEY configured** (prerequisite from D-AUTH-20, so a
   mid-window JWT secret rotation can never orphan TOTP state): verify the
   backend logs contain no `M01 AUTH-20` boot warning. Do **not** rotate
   `JWT_ACCESS_SECRET` until enrolled users' secrets have lazy-re-encrypted
   under the dedicated key (zero enrolments today → nothing to wait for, but
   re-check `users.settings->>'totp_secret'` count before any rotation).
4. Rollback floor is the channel-aware image (`a8193e21` or newer). Rolling
   back past the floor after activation forces web re-login (accepted,
   documented in ADR-0016).

## Execution (founder window)

1. `gh variable set WEB_SESSIONS_ENABLED --repo mr3826/easymoderator --body true`
2. Run the standard protected two-stage release (restore-floor → paired
   promotion) on the chosen SHA; gate armed for the window only, then
   re-armed false with read-back.
3. Confirm the deployed host's rendered line:
   `grep '^WEB_SESSIONS_ENABLED=' /opt/easymod/.env.prod` → `true`.

## Post-flip runtime verification (synthetic accounts only — never a real merchant)

- **Issuance**: fresh web sign-in creates a `user_sessions` row with
  `channel='web'`; access token carries `sid` + `chan:'web'`.
- **Independence**: two isolated browser profiles for the same user both stay
  logged in; refresh in one never affects the other (per-session CAS; stale
  concurrent use of the same jar → 409 → 250ms retry → 200).
- **Logout isolation**: logging out browser A leaves browser B working
  (session-scoped row revoke, epoch untouched).
- **Replay**: presenting a rotated refresh outside the 5s grace deactivates
  ONLY that row (`deactivated_reason='refresh_token_reuse_detected'`), audit
  `WEB_REFRESH_TOKEN_REUSE_DETECTED` is session-scoped, other browsers survive.
- **Revocation**: revoke-others kills other rows (next-request death for web
  sessions); reset-password / suspension / revoke-all still kill everything
  (account-wide epoch unchanged).
- **Merchant continuity**: a session created BEFORE the flip (sid-less cookie)
  keeps refreshing and switching shops until its 7d refresh expires;
  `POST /api/shop/switch` rebinds the row to the shop and reissues access under
  the SAME sid; switching to a shop the user is not a member of → 403.
- **Native**: app sign-in/refresh/logout byte-identical (fixture guard);
  native endpoints refuse web-channel rows with 401.
- **Growth OS**: internal-only scope unchanged; growth login and control-plane
  behave exactly as before (`GROWTH_OS_ENABLED` gate is untouched by this flip).

## After activation

- Watch auth audit events (`TOKEN_REFRESH_CONFLICT`,
  `WEB_REFRESH_TOKEN_REUSE_DETECTED`) and 401/409 rates for the first merchant
  sign-in cycle.
- **Legacy cleanup (tracked maintenance, not a pilot blocker)**: once
  `cutover + 7d` has passed with no legacy refresh traffic, open the ledgered
  PR removing the sid-less refresh fallback (~2027-01-08 for the current
  constant).

## Rollback of the window

Set the variable back to `false` and redeploy. Acceptance is
flag-INDEPENDENT, so already-issued web sessions keep working; only new
issuance stops. No forced merchant logout at any step.
