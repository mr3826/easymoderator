# Deliverable E — Feature Register Update Proposal (M01 Authentication)

The canonical `EasyModerator_Pilot_Feature_Register.md` was NOT found in the repository or on the local disk at execution time (searches: repo tree at `6b4561ce` + `d:/easymod` top levels). Per mission §16, this file is an exact Markdown update for the founder to apply into the canonical register — do not treat it as a competing source of truth. Module M01 is NOT marked founder-accepted.

```markdown
## M01 — Authentication (pilot module)

Status: ENGINEERING_READY_FOR_MERGE_DEPLOY_PENDING — branch auth-pilot-readiness-m01,
merge commit <PR SHA> on main; production deploy PENDING (founder window).
Apply DEPLOYED_ENGINEERING_READY_UAT_PENDING only after the deploy window completes.
Baseline audited: 6b4561ce (= prod SHA at audit). Evidence: docs/auth-pilot-readiness-v1/.
Accepted by: —  (pending founder UAT)

| Finding | Title | Status | Evidence / disposition |
|---|---|---|---|
| AUTH-01 | Account suspension enforcement | CLOSED (fixed+verified) | is_active enforced at signin/refresh/native/TOTP/perimeter + audited admin suspension API; RED/GREEN on real PG16/Redis7 (evidence/AUTH-01-*) |
| AUTH-02 | Web session revocation effectiveness | CLOSED (fixed+verified) | revoke-all/others now truly invalidate (strict fail-closed); isCurrent real; logout semantics pinned + audited (evidence/AUTH-02-*) |
| AUTH-03 | Concurrent refresh / rotation | CLOSED (fixed+verified) | CAS rotation, 409 contract + client retry, conservative replay revocation, jti uniqueness (evidence/AUTH-03-*) |
| AUTH-04 | Multi-device session contract | CLOSED (fixed+verified) | Option A implemented per founder decision (ADR-0016): channel-aware web sessions on user_sessions, per-session CAS refresh + grace + session-scoped replay revocation, session-scoped logout/revoke-others, per-channel caps (native 3 / web 10), working POST /api/shop/switch; flag-gated migration (WEB_SESSIONS_ENABLED), dual-write, cutover-bounded legacy fallback with ledgered removal PR |
| AUTH-05 | Signup consistency / post-commit | CLOSED (fixed+verified) | never rolls back committed txn; degraded-success honest w/ audit+alert (evidence/AUTH-05-*) |
| AUTH-06 | Account ownership / activation | DECISION PENDING | no verification exists (verified); activation options → D-AUTH-06; pilot gate: founder-controlled cohort |
| AUTH-07 | Redis outage / security degradation | VERIFIED EXISTING | fail-closed matrix documented (Deliverable C §redis); bounded accepted: blacklist loss on Redis restart ≤15m; limiter init fallback unreachable in prod |
| AUTH-08 | Password reset invalidation | CLOSED (fixed+verified) | strict in-txn invalidation (no ≤60s window, 503-unconsumed on failure); email-failure honest signal+alert (evidence/AUTH-08-*) |
| AUTH-09 | Effective token lifetimes | VERIFIED EXISTING | prod already 15m/7d aligned; cookie maxAge derived from config; keep-decision → D-AUTH-09 |
| AUTH-10 | Privileged MFA | ENGINEERING CLOSED / policy DECISION | enable replay-claim+invalidation, disable password re-auth (verified); enforcement policy incl. 2026-11-15 founder decision conflict → D-AUTH-10-policy |
| AUTH-11 | Tenant isolation / role revocation | CLOSED (gap fixed)+core VERIFIED | suspension now enforced at perimeter (402 writes, reads/billing reachable); JWT-only shopId + live membership proofs re-run green (evidence/AUTH-11-*) |
| AUTH-12 | Password policy consistency | VERIFIED EXISTING | single documented contract; no relaxation; client parity incl. byte rule (see AUTH-13) |
| AUTH-13 | bcrypt 72-byte truncation | CLOSED (fixed+verified) | >72-UTF-8-byte new credentials refused at all 3 entries + hash guard; legacy compare preserved; runtime truncation proof (evidence/AUTH-13-*) |
| AUTH-14 | Credential exposure | CLOSED (fixed+verified) | digest blacklist keys w/ 30-day legacy dual-read; logs/diagnostics verified clean; removal ticket = follow-up |
| AUTH-15 | MFA recovery | DECISION PENDING | none exists (verified); CLI recovery design + interim runbook → D-AUTH-15 |
| AUTH-16 | Durable terms acceptance | CLOSED (fixed+verified) | settings.terms_acceptance in signup txn + audit; version/retention designation → D-AUTH-16-policy |
| AUTH-17 | Auth observability | CLOSED (fixed+verified) | signin/signup/reset/lockout/TOTP/logout/reuse/conflict audit events, redaction-tested; ops-alert fan-out; no metrics-stack build (proportionality) |
| AUTH-18 | Performance baseline | CLOSED (measured) | disposable-stack baseline incl. bcryptjs event-loop pressure under 10 concurrent logins (C-verification/perf-baseline.*) |
| AUTH-19 | Webhook secret header fallback | CLOSED (hardened; never mountable) | zero importers proved; header source removed |
| AUTH-20 | TOTP key coupled to JWT access secret | CLOSED (fixed+verified) | dedicated key chain + lazy migration; prod secret setting → D-AUTH-20 |
| AUTH-21 | Session route double-mount / dead machinery | ACCEPTED (documented) | no consumers; URL cleanup deferred with rationale |
| AUTH-22 | No session/token purge job | DEFERRED (post-pilot) | read-time filtering safe at pilot scale |
| AUTH-23 | Lockout DoS surface | ACCEPTED RISK (pilot) | per-email backoff ≤4h; per-IP layers; documented |
| AUTH-24 | Dead auth mechanisms cleanup | DEFERRED (post-pilot) | non-use evidence recorded; no runtime effect |

Pilot gates owned by this module (founder): UAT of signup→signin→2FA→refresh→
logout/revoke flows on deployed build; decisions D-AUTH-06/09/10/15/16/20 (D-AUTH-04 RESOLVED — Option A shipped, flag-gated rollout pending founder window);
deploy window with TOTP key set (D-AUTH-20) BEFORE any secret rotation.
```

## Dated addendum — M01 state re-confirmation during the M12 window (logged 2026-12-13)

- **2026-12-13 (window 2026-12-12 UTC):** M12 production window re-confirmed the M01
  activation survived promotion intact — `WEB_SESSIONS_ENABLED=true` preserved through the
  `.env.prod` re-render (the #385 regression class), `TOTP_ENCRYPTION_KEY` count-verified
  (1, never printed), **no `M01 AUTH-20` boot warning**, anonymous `/api/auth/me` → 401
  session-continuity contract unchanged. Flag activation is already **effective in
  production** (`WEB_SESSIONS_ENABLED=true` observed at the pre-deploy read-back of that
  window; repo variable re-verified true 2026-12-13). Legacy sid-less fallback removal clock
  (~2027-01-08 per `WEB_SESSIONS_LEGACY_CUTOVER_MS + 7d`) unchanged. M01 engineering status
  is FROZEN — no open engineering items; remaining items are founder UAT and the ledgered
  post-cutover removal PR. Evidence: `docs/storefront-excellence-v1/07-deployment-receipt.md`
  §6 (runtime settings / session continuity rows).
