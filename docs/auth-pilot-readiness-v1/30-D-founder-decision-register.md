# Deliverable D — Founder Decision Register (M01, consolidated handoff)

Every decision below is PRODUCT POLICY or a deploy action. None blocks pilot ENGINEERING closure except where marked. Precedent format: `docs/pilot-authorization-closure-v1/06-owner-decisions-d1-d7.md`.

## D-AUTH-04 — Web multi-browser session model
- **Decision required:** keep hardened single-slot (implemented) or fund per-browser sessions post-pilot.
- **Current behavior (after M01):** one shared web refresh slot per user; CAS rotation + replay revocation + immediate global kill via revoke-all; logout in browser A ends refresh for all browsers (access dies ≤15m prod); per-cookie shop context fixes cross-device shop interference; session list honest (`webSessionModel:'single_slot'`).
- **Recommendation:** Option B as shipped — pilot-appropriate; ~7 prod users; repo's most protected invariant ("web tokens carry no sid") untouched.
- **Alternative (A):** per-browser sessions on `user_sessions` reusing native lineage — 4–6 days, rewrites that invariant + shared native session cap, needs mobile contract re-proof. B's primitives are A's building blocks; no rework cost to defer.
- **Blocks pilot engineering closure?** No.
- **RESOLVED — founder approved Option A (2026-12-11/12).** Independent per-browser web sessions implemented on `user_sessions` (channel partition, ADR-0016). Migration as approved: flag-gated gradual (`WEB_SESSIONS_ENABLED` gates issuance only; acceptance unconditional), dual-write + cutover-bounded legacy fallback (no forced re-login), removal PR ledgered after cutover+7d. Rollback floor = the channel-aware image; rolling back past it after the flip forces browser re-auth (~7 users, accepted). Ops follow-ups: deploy this build (flag OFF), later flip the flag in a founder window, and set `TOTP_ENCRYPTION_KEY` (D-AUTH-20) in the same or an earlier window.

## D-AUTH-06 — Account ownership verification / activation
- **Current:** no email/phone verification exists; `is_verified` is dead; signup → instant full access (only the AUTH-01 admin suspension lever, now real).
- **Options:** (1) minimal email-link verification reusing the reset-token infra + Resend (~1 day; BD email deliverability becomes a signup dependency → grace period); (2) founder-controlled activation for the pilot cohort (zero code: invite the cohort, keep others suspended via the new lever or simply manual onboarding); (3) defer.
- **Recommendation:** (2) for the controlled pilot + (1) as the pilot-EXIT criterion before open signup.
- **Blocks pilot engineering closure?** No.

## D-AUTH-09 — Token lifetimes
- **Effective prod:** access 15m, refresh 7d (cookie-aligned), reset 1h, MFA challenge 300s — already inside/below prior-audit proposals; merchant interruption controlled by silent refresh + 409-retry contract.
- **Options:** keep (recommended) / extend refresh to 14d for convenience (config-only, one env change in the deploy window).
- **Blocks closure?** No.

## D-AUTH-10-policy — Privileged MFA enforcement
- **Conflict surfaced verbatim:** the mission prefers mandatory admin MFA; `growth-os.middleware.js:144-148` records an explicit FOUNDER DECISION (2026-11-15) that Growth authorization does NOT require the MFA assertion. Growth OS is also disabled in production today (`GROWTH_OS_ENABLED=false`). Engineering slice (enrollment replay/invalidation, disable password re-auth) is fixed regardless.
- **If reversed:** ship D-AUTH-15 recovery FIRST, then enrollment window + require `mfaVerified` in `requireGrowthOsAccess`/`requirePlatformAdmin` (~1 day + operator comms). Existing operators must enroll before enforcement flips or be locked out.
- **Blocks closure?** No (current state = enrollment optional, documented).

## D-AUTH-15 — MFA recovery
- **Current:** none — losing an authenticator means no self-service or admin path; Growth admin password-reset keeps `totp_enabled` → lockout; compounds AUTH-20.
- **Recommendation:** support-assisted recovery CLI (identity checklist, audit `MFA_RECOVERY_PERFORMED`, `invalidateUserSessions`, clear TOTP settings, issue temp password) ~1 day; recovery codes at enrollment = post-pilot improvement. Interim runbook: founder clears `settings->totp_enabled` at the DB with a written receipt.
- **Blocks closure?** No for controlled pilot; recommend before pilot EXPANSION.

## D-AUTH-16-policy — Terms version + retention
- **Engineering done:** every signup now durably records `{version, accepted_at, source}`.
- **Founder needed:** designate the canonical terms document the constant `TERMS_VERSION='2026-12-11'` refers to, and the retention period for consent evidence (suggest: life of account + statutory).
- **Blocks closure?** No.

## D-AUTH-20 — Production TOTP key rotation runbook (deploy action)
- Set a dedicated `TOTP_ENCRYPTION_KEY` (≥32 chars) in the production environment during an approved deploy window; existing secrets migrate lazily on next use (no forced re-enrollment). Until then, DO NOT rotate `JWT_ACCESS_SECRET` — rotation without the dedicated key locks out every MFA-enrolled account (recovery = D-AUTH-15 runbook).
- **Blocks closure?** No; blocks any secret-rotation operation.

## Blacklist legacy dual-read removal (housekeeping)
- The raw-key blacklist fallback (AUTH-14) must stay ≥30 days after the M01 deploy, then be removed (follow-up ticket in ledger AUTH-14 row).

## Register-level statement
No decision above blocks merging the M01 branch through CI; all are pre-pilot-acceptance or post-pilot items. Engineering dissent recorded: none material — Option B was chosen under the mission's own proportionality rule.
