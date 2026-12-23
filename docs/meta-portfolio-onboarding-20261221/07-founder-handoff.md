# Mission 02 Founder Handoff

> **2026-12-23 revised-mission note:** This is the preserved Mission 02 handoff. The founder has since approved pursuing the five-permission Messenger strategy; the existing TestApp `saas-easymod - TestApp` (`4064125980563451`) already exists (do not create another), and the Meta Developer Support ticket has already been submitted (do not duplicate). Current state is blocked by App Review administrative eligibility, permission requestability/API testing, retired-Access-Verification conflicts and reviewer/isolation prerequisites. Use the current handoff in `docs/meta-review-readiness-20261223/14-founder-handoff.md` and evidence register `08-evidence-register.md`; earlier instructions here to create/select a TestApp or await Access Verification/Tech Provider steps are historical and superseded.

Status: **Engineering implementation complete; external provider validation and
App Review readiness remain unverified.** This handoff contains no credentials,
tokens, customer data, or dashboard mutation instructions beyond the exact
values required for an authorized isolated setup.

## 1. Isolated TestApp Settings

Fill these from the isolated TestApp dashboard and record the retrieval time:

- TestApp ID: **UNRESOLVED**.
- App mode: Development/test only.
- Fixed Graph API version: **UNRESOLVED**; the repository default is `v22.0`.
- Isolated Login for Business configuration ID: **UNRESOLVED**.
- Test Business Portfolio ID and owned test Page IDs: **UNRESOLVED**.
- Test user roles and Business Manager assignments: **UNRESOLVED**.
- App Review / Advanced Access state for each requested permission: **UNRESOLVED**.

Do not copy production App ID, App Secret, Page tokens, or real merchant assets
into this packet.

## 2. Isolated Callback Values

Registration is **BLOCKED** until the dedicated non-production origins and
handler ownership are verified. Never copy production hosts into TestApp
settings.

- OAuth redirect URI: `https://<ISOLATED_TESTAPP_WEB_HOST>/channels/oauth-callback`
- Isolated webhook callback URL: `https://<ISOLATED_TESTAPP_API_HOST>/webhooks/meta`
- Internal webhook route represented by that public URL: `/api/webhooks/meta`

For a disposable local tunnel only, replace the API host with
`<ISOLATED_HTTPS_TUNNEL>` after verifying that it cannot route to production.
Never register `app.easymod.tech`, `api.easymod.tech`, an HTTP callback, or the
obsolete `/app/channels/oauth-callback` path for a TestApp.

## 3. Roles and Login Configuration

- TestApp operator: App administrator/developer/tester as required by the
  consent scenario.
- Test Business Portfolio operator: Business admin with ownership of the test
  Pages used in the portfolio scenario.
- Direct Page connect scenario: the consenting user must have the Page tasks
  required by the existing ordinary connect flow.
- External-merchant scenario: use a separate test identity without an App role
  only after the isolated TestApp permissions and review state are confirmed.
- Login for Business configuration owns the portfolio grant. The browser must
  not add `business_management` to a runtime `scope` parameter.
- Existing ordinary Page permissions remain the three-permission baseline:
  `pages_show_list`, `pages_messaging`, and `pages_manage_metadata`.
- Portfolio discovery additionally requires the selected configuration to
  provide `business_management`; the server verifies the callback token grant.

## 4. Graph-Version Evidence

- Repository source default: `META_GRAPH_API_VERSION || 'v22.0'` in the Meta
  provider.
- Local tests pin the request contract and bounded behavior against that source
  default.
- Effective production Graph version: **UNVERIFIED** until the deployment
  environment is inspected through the authorized release procedure.
- Recommended comparison version: use `v22.0` for the first isolated TestApp
  run because it is the repository default; record the dashboard-selected
  version before comparing results.

## 5. Credential Placement

- Put App Secret, webhook verify token, encryption keys, and access tokens only
  in the existing deployment secret manager or environment injection path.
- Do not paste credentials in chat, issues, PR descriptions, screenshots,
  browser storage, fixture files, or TestApp recordings.
- The history preview keeps Page tokens server-side and returns only opaque
  per-response thread/message keys.

## 6. Minimum Controlled Live Procedure

1. Confirm the isolated TestApp values and fixed Graph version.
2. Keep both production feature flags false.
3. Run the TestApp scenario matrix in `05-testapp-readiness.md`.
4. Capture sanitized status/reason values, request counts, elapsed time, and
   fixed-version evidence; redact provider IDs and credentials.
5. Verify ordinary OAuth and reconnect before portfolio consent.
6. Verify a denied grant, a partial discovery, a non-connectable Page, and a
   history refusal. Do not connect real merchant assets or send messages.
7. Revoke test access and delete test artifacts after capture.

This procedure does not authorize Meta submission, App Review submission,
production permission activation, AUTO, or founder UAT.

## 7. App Review Evidence Still Required

- Current App Dashboard permission state and Login for Business configuration
  ownership, captured at a fixed time.
- Ordinary Page connect recording showing the existing three-permission path.
- Opt-in portfolio recording showing the separate action, grant denial, bounded
  partial result, and no credential minting from membership alone.
- Read-only history recording showing no send/reply control, no live Inbox
  mutation, and sanitized opaque response keys.
- Webhook verify-token and `messages` subscription evidence for the test Page.
- Deauthorization/data-deletion callback reachability evidence.
- Current Business Verification, privacy, Data Use Checkup, and App Review state.
- A clear statement that Tech Provider Access Verification launch instructions
  were superseded by Meta's 2026-10-09 retirement announcement; active docs no
  longer treat that retired process as a blocker.

## Current Decision

Engineering may continue PR/CI and default-off release qualification. The
provider remains **UNVERIFIED** until the founder supplies the isolated TestApp
settings and captures the controlled live evidence. No secret or dashboard
action is requested in chat.
