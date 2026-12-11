# Deliverable A — Baseline and Auth Architecture (M01_AUTH_PILOT_READINESS)

Mission date: 2026-12-11. Executed by A0 (mission lead) with three parallel read-only
exploration passes and one design pass; personas A1–A5 executed sequentially inline
(single-writer constraint on `auth.service.js`), A6 independence preserved via a fresh
reviewer agent (see 30-C ledger / attestation file).

## 1. Source/runtime provenance

| Item | Value | Evidence |
|---|---|---|
| Previous audit baseline SHA | `6b4561ce34046ccc04b8cde39ba3e99dba1e0748` | mission text |
| origin/main at execution start | `6b4561ce` (same) — zero drift | `git fetch` + `git rev-parse origin/main` |
| Production SHA (independently verified) | `6b4561ce` | read-only SSH to OCI host 130.210.21.100: backend container GIT_SHA/APP_VERSION=`6b4561ce`; images BE/worker `sha256:2a9f4438d914…`, FE `sha256:2cc8a878e3ad…`, growth `sha256:c3f4e90ca4fe…` |
| Execution worktree | `D:/easymod/_wt-auth-pilot-20261211`, branch `auth-pilot-readiness-m01` | created from `6b4561ce` |
| Main CI at baseline | Security Scan success; Release/Production success; Production Watch success; Database Backup success | `gh run list` 2026-12-10 |
| Deploy gate | `PRODUCTION_DEPLOY_ENABLED=false` | `gh api` read |
| Previous audit report / Pilot Feature Register | **not found** in repo or local disk | searches documented in 40-E |

## 2. Effective production auth configuration (non-sensitive reads only)

| Setting | Effective value (prod) | Code default |
|---|---|---|
| JWT_ACCESS_EXPIRES_IN | **15m** | 1d |
| JWT_REFRESH_EXPIRES_IN | **7d** | 30d |
| Web refresh cookie maxAge | 7d (hard-coded `auth-cookies.js:68`) | 7d |
| Web access cookie maxAge | 24h (hard-coded `auth-cookies.js:55`) | 24h |
| Native access TTL | 15m (`native-token.util.js:20`, fixed) | same |
| Reset token expiry | 1h (`RESET_TOKEN_EXPIRY_MS`) | same |
| MFA challenge TTL | 300s (Lua-consumed) | same |
| MAX_LOGIN_ATTEMPTS / LOGIN_LOCKOUT_MINUTES | 5 / 15m (backoff 15→240m cap) | same |
| MAX_LOCKOUT_MINUTES | unset → default 240 | 240 |
| MOBILE_API_ENABLED | **true** | env |
| GROWTH_OS_ENABLED | **false** (Growth surface dormant in prod) | env |
| APP_SECRET / JWT_SECRET / dedicated TOTP key | **unset** → TOTP AES-GCM key derives from JWT_ACCESS_SECRET | — |
| COOKIE_DOMAIN | unset (validator rejects it) | — |

Secrets present (presence only, values never read): JWT_ACCESS_SECRET, JWT_REFRESH_SECRET,
SESSION_SECRET, RESEND_API_KEY, REDIS_URL, DATABASE_URL.

## 3. Auth architecture (as implemented)

### Identities (separate concerns)
- **End-user (merchant) identity**: `users` (email UNIQUE; `is_active` present but unenforced; `is_verified` present, never read, no verification flow; `token_version` = global credential epoch; `platform_role` nullable SUPPORT_ADMIN/SUPER_ADMIN).
- **Tenant/shop membership**: `user_shops` (role owner/admin/staff, is_active, UNIQUE(user,shop)); `shops.is_active`; `tenants`.
- **Session authority**: web = httpOnly cookies `access_token`(JWT)+`refresh_token`(JWT) + single user-level refresh slot (`users.refresh_token` = SHA-256); native = `user_sessions` rows (per-device, refresh hash+generation lineage, max 3, `sid` claim); express-session (Redis `sess:` 7d) = CSRF/session identifier only — NOT a parallel auth authority. Three token stores, one effective authority per surface (web slot, native row) + token_version cross-cutting.
- **Provider identities**: Meta OAuth (page tokens on `meta_channels`; webhook HMAC via app secret) — separate realm, does not issue EasyModerator credentials; Growth OS = same user identity, permission table `growth_os_user_roles`, shop context forbidden.

### Request perimeter (`app.js` chain)
helmet → asymmetric CORS → global IP limiter 500/15m → `/api/auth` limiter 10/min (skips GET /me) → webhooks mounted pre-body-parse (Meta HMAC on rawBody, constant-time) → body parser (rawBody capture) → XSS sanitize → cookieParser → request-context logger → mobile client tag → express-session(Redis) → CSRF double-submit (+Origin binding on anonymous cookie-issuing auth paths in prod) → 30s timeout → routes.

### `authenticate` (auth.middleware.js:100-296)
Bearer or access cookie → HS256 verify → Redis blacklist → `token_version` (Redis cache 60s, DB fallback) → native `sid` branch (session row active+unexpired+user/shop match, read-only allowlist + flag-gated writes, live membership) or web branch (**shopId from JWT claim only**; live uncached `findActiveMembership` join UserShop.is_active+Shop.is_active; temporary-password gate) → attaches req.user/req.shop/req.userRole/req.activeMembership. Unexpected errors fail closed 503.

### Revocation primitives
`invalidateUserSessions` (session-invalidation.service.js): FOR UPDATE row lock → token_version+1 → refresh slot null → **strict Redis setStrict+getStrict read-back inside the txn** → 503 abort on cache failure. Consumers: membership removal, TOTP disable, temp-password change, Growth role changes, admin scripts. NOT consumers: web logout, resetPassword (own bump, non-strict delete), session-revoke APIs (pre-M01 state).

### Fail-open/closed matrix (Redis dependency)
Fail-closed prod: TOTP replay (503 `TOTP_REPLAY_PROTECTION_UNAVAILABLE`), native 2FA counter, Growth role + distributed limits, invalidateUserSessions read-back, middleware unexpected errors, token_version DB fallback (correctness preserved), express-session boot throw, v7 rate-limit runtime store errors. Fail-open (dev/test only, prod boot makes unreachable): lockout helpers/blacklist when client null; limiter INIT failure → pass-through on fp/refresh (runtime errors still fail-closed).

### Duplicated/obsolete mechanisms identified (documented, not removed — see ledger AUTH-21/24)
Double-mounted `/api/auth/sessions/sessions*`; dead `validateSession`/`session_token` cookie-header machinery (`isCurrent` always false); unused `sessionRedis`/`legacyRedis`; dead `jwtResetSecret`; legacy `users.two_fa_*` columns + plaintext reset-token columns (nullable).

## 4. Security/runtime access limitations
- Production access: read-only SSH (deploy key, docker inspect + non-sensitive env names only). No production DB writes, no load tests, no gate arming.
- Native Maestro device proofs and Play-store paths out of scope unless shared contracts change (they do not — native auth modules untouched).
- bcryptjs internal truncation behavior probe pending `npm ci` (planning probe asserted 72-byte silent truncation; re-verified in Task 11/12 evidence).

## 5. Mutation boundaries
Writes only in `_wt-auth-pilot-20261211` on branch `auth-pilot-readiness-m01`. Files avoided (PR #379 concurrent writer): commercial/*, shop/shop.controller.js, mobile/mobile-order.controller.js, Dashboard*. Canonical worktree untouched. Never: git stash (shared stack warning), force-push, gate arming, production mutation.
