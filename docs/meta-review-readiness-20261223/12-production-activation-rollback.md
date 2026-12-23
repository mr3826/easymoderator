# 12 — Controlled production activation and rollback plan

**Status:** PLAN ONLY — **NOT EXECUTED**. Production flags, Login Configurations, permissions, deployments and merchant grants were not changed. Founder retains final authority over activation.

## 1. Activation gates (all must have independent evidence)

A gate is satisfied only by recorded evidence in the evidence register, not by source presence or an assertion.

1. All five target permissions granted at the applicable app access level (`META_APPROVED` per permission; existing three approvals preserved).
2. Correct Login Configuration ownership and permission selection verified in the Dashboard; production ordinary config unchanged unless an explicitly approved change plan exists; five-permission config is server-selected and not injected as runtime `scope`.
3. Actual user consent and token grants observed on the test environment (`debug_token` scopes/granular permissions, matching app ID) for each configuration used.
4. Authorized Business Portfolio and Page discovery verified for the intended merchant types; denial/unavailable/partial states behave honestly.
5. Required Page tasks and granular authorization verified for each tested role, including the documented `MESSAGING` + `MODERATE` task question (R11/R21).
6. Verified Page connection and webhook subscription read-back on the isolated environment.
7. Successful inbound and outbound Messenger interaction in both directions, including the 24-hour window guard and automated-experience disclosure where applicable.
8. Existing merchants and reconnect continuity verified: existing connections continue working; reconnect does not require blanket reauthorization or change existing Page identity.
9. Cross-tenant and cross-Page isolation verified on real isolated PostgreSQL/Redis (two Pages, same PSID shape across Pages, two shops, denied cross-tenant access).
10. Independent merchant onboarding without an EasyModerator App Role verified (fresh user, no app role; correct permissions and role-based access).
11. Permission-denial and revocation behavior verified: denied permission does not create a phantom connection; revoked token marks channel disconnected/unavailable; data deletion/deauthorization still works; no silent fallback using another shop's token.
12. Production monitoring and rollback readiness verified: dashboards/alerts, error-rate thresholds, feature gates, config rollback steps, owner on call, and a go/no-go record approved by the founder.

## 2. Merchant test matrix (must pass before activation)

| Merchant scenario | Authorization | Discovery | Connect | Webhook | Messenger | Isolation/denial |
|---|---|---|---|---|---|---|
| No Business Portfolio (direct Page admin) | Continue standard login through approved baseline config; portfolio opt-in not forced | Standard Page list works | Connect eligible Page | Read-back verified | Inbound + outbound | Cross-shop access denied |
| Business Portfolio-owned Page(s) | Portfolio path available only when enabled and server config resolved; fallback to standard login remains | Businesses/owned Pages returned; explicit Page selection | Connect selected Page after task/grant verification | Read-back verified | Inbound + outbound | Non-selected Pages not connectable |
| Different legitimate Page roles/tasks (MESSAGING vs MESSAGING+MODERATE vs MESSAGING+MANAGE) | Consent completes; denied permission path honest | Eligible/ineligible Page reasons accurate | Only eligible Pages connect | Only connected Page receives webhook | Only connected Page sends | Unauthorized Page denied |
| Merchant managing multiple Pages | Consent covers intended set | All eligible Pages discovered; no cross-Page tag mix | Explicit per-Page selection; no implicit multi-connect | Each subscription verified separately | Messages stay in correct Page/shop | Same PSID on two Pages remains two identities |

**Measurable pass/fail UAT criteria**

- Every row above has an explicit PASS/FAIL and a recorded sanitized observation (date, environment, build, test asset aliases, error codes) in approved private storage.
- A row fails on: wrong Page/shop association, token in logs/screenshots/URLs, connection without verified grant/task, webhook delivered to unconnected Page, unexpected production data, or UI claiming success without a verified Meta response.
- UAT is not complete with any FAIL, any unverified row, or missing evidence. Existing-merchant continuity checks must include at least one pre-existing connection and one reconnect.

## 3. Activation sequence (after all gates pass and founder approval)

1. Freeze candidate build SHA and configuration IDs in a change record; confirm production ordinary config still serves baseline login.
2. Enable feature gates only for intended surfaces in staging/first cohort; keep unapproved permission functionality unavailable.
3. Apply approved config/flag changes through the normal controlled deploy pipeline (no ad-hoc destructive commands).
4. Verify health, login success rate, webhook receipt, send success, Graph error codes and isolation alerts.
5. Canary/cohort verification with the merchant matrix; record observations before widening.
6. Do not force existing merchants to reauthorize; offer opt-in new capability behind gates where applicable.

## 4. Rollback procedure (must be ready before activation)

- **Trigger conditions:** increased login/connect failures, unexpected permission prompts, webhook/send failures, cross-tenant/asset mismatch, token/PII exposure, Meta approval/restriction change, or merchant complaints tied to the change.
- **Immediate:** disable the new feature gate(s) / route new traffic back to the approved baseline configuration; stop cohort expansion; preserve logs and evidence.
- **Configuration:** restore previous server-side config ID/flags from the recorded pre-change snapshot; never delete historical submissions or production credentials; never rotate/revoke all merchant tokens.
- **Data:** do not bulk-delete merchant data; follow data-deletion/support procedures for affected records; keep audit trail.
- **Communication:** notify founder, affected test/merchant contacts through approved channel; document incident and Meta-side status.
- **Recovery validation:** baseline login, existing connection messaging, webhook receipt, isolation tests pass before re-attempting activation.

## 5. Explicitly prohibited in this mission

- No production activation, deployment, flag change, permission revocation, Login Configuration replacement, App Review submission or Meta administrative workaround.
- No blanket reauthorization request to existing merchants.
- No hiding unresolved Meta requirements behind a green engineering report.

**This plan remains unexecuted until Meta administrative blockers are resolved, required evidence is recorded, and the founder explicitly approves activation.**
