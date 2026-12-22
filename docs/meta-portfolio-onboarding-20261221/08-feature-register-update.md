# Mission 02 Feature Register Update Proposal

> **Historical proposal — status ceiling superseded 2026-12-22.** Production now runs `456faeb6` with both M02 gates documented OFF and portfolio config empty ([09-deployment-receipt-m02r.md](09-deployment-receipt-m02r.md)); PR #430's backend contract job was skipped on #430 and passed on updated #429. Live Meta provider verification/T-01–T-11 remains NOT RUN ([10-testapp-isolation-checklist.md](10-testapp-isolation-checklist.md)); mobile preview proof status is tracked in [Android runtime proof](../pilot-engineering-readiness-20261222/02-android-runtime-proof.md). Canonical register file remains absent from this checkout; the proposed delta in [03-feature-register-proposed-delta.md](../pilot-engineering-readiness-20261222/03-feature-register-proposed-delta.md) is not a second canonical register.

The canonical `EasyModerator_Pilot_Feature_Register.md` was not present in this
checkout. This is a protected-path proposal for the owner of the canonical
register; it is not a competing source of truth.

| Capability | Merchant benefit | Authority / flag | Current state | Evidence | Limitations / next owner |
| --- | --- | --- | --- | --- | --- |
| Ordinary Facebook Page connection | Existing merchant Page connection remains available | Existing three-permission Login for Business configuration | **PASS / live provider UNVERIFIED** | Existing OAuth tests, focused Playwright, integration/security lanes | Live Meta consent and App Review evidence; founder/operator |
| Business Portfolio discovery | Opt-in discovery of owned Pages before selection | Server-only `META_PORTFOLIO_DISCOVERY_ENABLED`; separate `META_LOGIN_CONFIG_ID_PORTFOLIO` | **PASS synthetic / live UNVERIFIED** | Bounded callback tests, grant/status matrix, browser proof | Isolated TestApp grant and fixed Graph-version evidence; founder/operator |
| Portfolio Page authorization | Prevent membership from bypassing Page tasks/token eligibility | `connectPage` authorized callback set + credential + task/granular evidence | **PASS static/synthetic** | Authorization, hydration, tenant and non-connectable tests | Live Page task behavior; founder/operator |
| Read-only history preview | Small, explicit preview for eligible known conversations | Server-only `META_HISTORY_PREVIEW_ENABLED` | **PASS synthetic / live UNVERIFIED** | Tenant-scoped adapter/controller tests, opaque DTO tests, read-only browser proof | Live Graph edge support; founder/operator |

## Status Ceiling

`M02_DRAFT_BLOCKED`

The implementation is locally validated and the hosted browser regression from
the prior head is repaired with explicit disabled-capabilities fixture handlers.
The branch must not be marked founder-accepted, `PILOT_GO`, AUTO-enabled, Meta
submitted, or production-feature-enabled. Production deployment is eligible
only as a default-off application release after protected checks and ADR-0017
qualification.

## Evidence Separation

- **Synthetic:** provider mocks, disposable PostgreSQL/Redis lanes, and mock-only Playwright.
- **Hosted:** GitHub checks on the exact pushed PR head.
- **Runtime:** not performed for the new capabilities.
- **Actual provider:** UNVERIFIED; no Meta consent, asset, history read, message, webhook, or App Review action occurred.
