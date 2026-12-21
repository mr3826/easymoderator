# Meta TestApp Setup Sheet

Status: **READY TO EXECUTE, NOT RUN**. This sheet records known repository
values and separates unresolved Meta Dashboard values from facts proven locally.

## Known Callback Values

| Setting | Value | Authority |
| --- | --- | --- |
| OAuth redirect URI | `https://app.easymod.tech/channels/oauth-callback` | production-config validator and OAuth state tests |
| Public Meta webhook URL | `https://api.easymod.tech/webhooks/meta` | `src/app.js` and bootstrap script |
| Internal webhook route | `/api/webhooks/meta` | `src/app.js` |
| Development webhook URL | `https://<your-tunnel>/api/webhooks/meta` | bootstrap script; replace only for a disposable tunnel |

Do not register `/app/channels/oauth-callback`; the production validator rejects
that obsolete path.

## Dashboard Values Still Required

- TestApp ID and app mode: **UNRESOLVED**.
- Isolated Login Configuration ID for the portfolio consent: **UNRESOLVED**.
- TestApp HTTPS host certificate and exact redirect allowlist entry: **UNRESOLVED**.
- Test Page IDs and Business Portfolio ownership: **UNRESOLVED**.
- Tester roles and Business Manager assignments: **UNRESOLVED**.
- Current Graph API version approved for the TestApp: **UNRESOLVED**.
- User Data Deletion URL and contact email: **UNRESOLVED; verify in Dashboard**.
- Access Verification / App Review state for each permission: **UNRESOLVED**.

No value above may be copied from production. The operator must fill the values
from the isolated TestApp dashboard and record the retrieval time.

## Safe Setup Sequence

1. Create or select an isolated TestApp and fixed Graph version.
2. Register only the known OAuth redirect URI and webhook URL after confirming the TestApp host.
3. Add test users, the test Business Portfolio, and test Pages with the minimum roles required by the scenario matrix.
4. Enable portfolio/history gates only in the isolated environment.
5. Run the scenarios in `04-permission-table.md` and `05-reviewer-package.md`.
6. Remove test Page subscriptions and revoke TestApp credentials after capture.

## Secret Handling

- Store App Secret and tokens in the existing secret manager/environment only.
- Never put them in this sheet, browser storage, screenshots, terminal output, or a PR description.
- Redact Page IDs and page-scoped user IDs in reviewer-facing artifacts unless a server-only diagnostic requires them.
