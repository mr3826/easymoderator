# Pilot feature register — proposed delta (canonical register absent)

Checked at 2026-12-22 (UTC). The canonical `EasyModerator_Pilot_Feature_Register.md` was not present in this checkout (`origin/main` at mission start `f6c2df59`, after #435 merge `3a6e5588`). This file is a clearly labelled **proposed delta**, not a second canonical register. Owner of the canonical register must merge accepted rows and evidence links.

## Status vocabulary (kept separate)

| Dimension | Current observed/documented value |
|---|---|
| Code deployment | Production runs `456faeb6bd4adbcfd99556749548e7416d849391` (version + ready probes returned it; 92 migrations; PostgreSQL/Redis connected). Later main commits (`f6c2df59` receipt, `3a6e5588` Android harness fix, backend/meta docs changes) are not deployed; **no deployment required or performed for this mission**. |
| Effective production flags | Documented OFF in `09-deployment-receipt-m02r.md` (`META_PORTFOLIO_DISCOVERY_ENABLED=false`, `META_HISTORY_PREVIEW_ENABLED=false`, portfolio login config empty, standard config preserved). Public endpoints cannot prove private flags; repo-level Actions variables not set (404). Effective live runtime values re-read from this session = **UNKNOWN**. |
| Provider verification | Live Meta OAuth/portfolio/history T-01–T-11 = **NOT RUN**; no TestApp registered, no credentials copied, no live Graph calls. `pages_read_engagement` remains HOLD; `business_management` only opt-in portfolio path; baseline permissions unchanged. |
| Mobile artifact readiness | Historical: run `50928441009` production runtime proof passed; preview runtime proof cancelled at 35-min job timeout; candidate preview artifact retained. Current: merge `3a6e5588` triggered Mobile Release run `51149097119`; attempt 1 preview failed `ADB_TIMEOUT stage=install` (180s), attempt 2 rerun passed preview + production + Mobile Release Gate (run conclusion success, source `3a6e5588`). Recorded as "recovered on rerun, original cause undetermined" in `02-android-runtime-proof.md`. iOS, real-device APK and Maestro remain separate/unverified surfaces. |
| Commercial acceptance | Founder UAT = **DEFERRED**. Pilot decision = **RESERVED FOR FOUNDER**. No `PILOT_GO`. |

## Proposed capability rows

| Capability | Merchant benefit | Authority / flag | Current state | Evidence | Limitations / next owner |
|---|---|---|---|---|---|
| Ordinary Facebook Page connection | Existing merchant Page connection remains available | Existing standard Login Configuration + three-permission baseline | Synthetic/security PASS; live provider UNVERIFIED | `meta-oauth.service.test.js`, preflight/OAuth synthetic tests, `meta-portfolio-gates.test.js` | Live TestApp consent evidence; founder/operator |
| Business Portfolio discovery | Opt-in bounded discovery of owned Pages | `META_PORTFOLIO_DISCOVERY_ENABLED` (server-only, OFF in prod) + distinct `META_LOGIN_CONFIG_ID_PORTFOLIO` | Synthetic PASS; live UNVERIFIED / T-01–T-11 NOT RUN | `10-testapp-isolation-checklist.md`, #437 preflight/tests | Dedicated TestApp stack + live evidence; founder/operator |
| Read-only history preview | Small explicit preview for eligible conversations | `META_HISTORY_PREVIEW_ENABLED` (server-only, OFF in prod) | Synthetic PASS with noted gaps (local Customer requirement, malformed 200, no M2-06 runtime negative control); live UNVERIFIED | `10-testapp-isolation-checklist.md`, existing history suites | Close gaps + live run; founder/operator |
| TestApp isolation readiness | Prevent test traffic reaching production merchant/worker/data | Offline preflight manifest + local disposable harness | Local synthetic PASS; live NOT_VERIFIED | #437 script/fixtures, `10-testapp-isolation-checklist.md` | Provision dedicated hosts/DB/Redis/queues/workers/storage/credentials; owner |
| Merchant payment/order-session truth | Uncertain message never becomes confirmed order/verified payment | Existing production code unchanged | Synthetic/integration PASS (new 5-scenario suite + existing reconciliation/owner tests); live payments untouched | #436 `merchant-payment-scenarios.integration.test.js`, existing webhook/claim/owner tests | No policy change; live merchant UAT deferred; founder |
| Android release runtime proof | Installable signed APK reaches sign-in twice | Protected `Mobile Release` workflow | See `02-android-runtime-proof.md` for run `51149097119` result; historical preview failure recovered only if new run passes | Run `51149097119` attempts/jobs/artifacts | iOS/real-device/Maestro separate; founder/operator |
| Backend test hygiene / quarantine | No silent coverage exclusion; discoverable tests | Required unit + integration lanes | Quarantine `0 entries / ceiling 0`; 606/606 tracked tests have one execution home | #436 + `01-backend-quarantine-reconciliation.md` | Root `/health` dedicated unit test and Bangla-script explicit-switch edge noted as residual |
