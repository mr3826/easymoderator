# Meta TestApp Setup Sheet

Status: **READY TO EXECUTE, NOT RUN**. This sheet records known repository
values and separates unresolved Meta Dashboard values from facts proven locally.

## Isolated Callback Values

**Registration status: BLOCKED until dedicated non-production HTTPS origins,
routing, app identity, session state, queues/workers, PostgreSQL, Redis, and
credential injection are independently verified. Do not register production
hosts from this document.**

| Setting | Non-operational placeholder | Authority |
| --- | --- | --- |
| OAuth redirect URI | `https://<ISOLATED_TESTAPP_WEB_HOST>/channels/oauth-callback` | production route contract; host must be TestApp-only |
| Public Meta webhook URL | `https://<ISOLATED_TESTAPP_API_HOST>/webhooks/meta` | public route shape; host must be TestApp-only |
| Internal webhook route | `/api/webhooks/meta` | `src/app.js` |
| Development webhook URL | `https://<ISOLATED_HTTPS_TUNNEL>/api/webhooks/meta` | disposable tunnel only |

Replace placeholders only after verifying that DNS, TLS, routing, session state,
queues/workers, PostgreSQL, Redis, and credentials are isolated from
production. Do not register `app.easymod.tech`, `api.easymod.tech`, or
`/app/channels/oauth-callback` for a TestApp.

## Dashboard Values Still Required

- TestApp ID and app mode: existing TestApp is `saas-easymod - TestApp` / `4064125980563451` (supplied latest identity; do **not** create another app). App mode not re-read live; historical 2026-12-10 evidence showed `dev_mode`.
- Isolated Login Configuration ID for the portfolio consent: **UNRESOLVED**.
- TestApp HTTPS host certificate and exact redirect allowlist entry: **UNRESOLVED**.
- Test Page IDs and Business Portfolio ownership: **UNRESOLVED**.
- Tester roles and Business Manager assignments: **UNRESOLVED**.
- Current Graph API version approved for the TestApp: **UNRESOLVED**.
- User Data Deletion URL and contact email: **UNRESOLVED; verify in Dashboard**.
- App Review state: TestApp latest supplied status `NO_SUBMISSION`, privilege inventory empty, Business Verification not passed. Access Verification was retired by Meta on 2026-10-09 — do not start or await it; legacy documents may still mention it. Current parent eligibility/diagnostics are blocked and tracked in `docs/meta-review-readiness-20261223/` (2026-12-23 revision).

No value above may be copied from production. The operator must fill the values
from the isolated TestApp dashboard and record the retrieval time.

## Safe Setup Sequence

1. Use the existing TestApp `saas-easymod - TestApp` (`4064125980563451`) and pin an explicit supported Graph API version — **do not create another Meta application**. (2026-12-23 correction: the TestApp already exists.)
2. Register only the known OAuth redirect URI and webhook URL after confirming the TestApp host.
3. Add test users, the test Business Portfolio, and test Pages with the minimum roles required by the scenario matrix.
4. Enable portfolio/history gates only in the isolated environment.
5. Run the scenarios in `04-permission-table.md` and `05-reviewer-package.md`.
6. Remove test Page subscriptions and revoke TestApp credentials after capture.

## Secret Handling

- Store App Secret and tokens in the existing secret manager/environment only.
- Never put them in this sheet, browser storage, screenshots, terminal output, or a PR description.
- Redact Page IDs and page-scoped user IDs in reviewer-facing artifacts unless a server-only diagnostic requires them.
