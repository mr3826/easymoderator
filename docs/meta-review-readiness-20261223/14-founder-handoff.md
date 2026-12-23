# 14 — Founder handoff (prioritized, concise)

No duplicate Meta ticket, no new production app, no retired Access Verification application, no production configuration/flag change and no App Review submission were performed. Current status is **META_REVIEW_BLOCKED**; PR #448 is **MERGED** on `origin/main` as `5f4e58ea16e2a13e5bd66009a0761af2e02811ca`, engineering scope is closed, and M03 is suspended in **PROVIDER_RESPONSE_WAITING** state. Do not re-open speculative M03 engineering work without new evidence from Meta. O16 distributed profile-enrichment concurrency is a pre-activation review requirement while `META_USER_PROFILE_ENABLED` remains disabled by default.

## Priority 1 — Meta admin / support (you are the only actor)

1. **Wait for Meta's response** to the ticket you already submitted. Do not open another ticket. When available, record the support case reference and submission timestamp in this packet. Six questions are already in scope: missing requestable permissions; retired `ACCESS_VERIFICATION` requirements; API testing prerequisites; contradictory App Review eligibility; current Tech Provider classification/migration status; dependency-specific App Review/screencast requirements.
2. **Resolve the App Review submission blocker** with Meta if needed: current submission `2254673688788760` is `UNSUBMITTED` with `can_submit: false` ("Cannot submit to App Review while a previous submission is in review"), contradicting the historical 2026-12-10 `ACTIONED`/`can_submit: true` state. Do not cancel drafts, delete submissions or change classification without Meta guidance and your explicit decision.
3. When access is available, **capture current Dashboard evidence**: parent app identity/mode, privilege table for all five permissions, `can_submit` response, and permission diagnostics (including `requirements` and API testing status). Reconcile with `01-permissions.md` and `08-evidence-register.md`.
4. **Do not start or await the retired Access Verification process** and do not change Tech Provider classification; wait for Meta's authoritative answer and record it here.

## Priority 2 — Compliance/founder approvals and account hygiene

5. Verify the **contact email** in App Dashboard Basic Settings (records conflict between `info@easymod.tech` and unverified status; published privacy contact is `privacy@easymod.tech`).
6. Inspect **Data Deletion Callback / Data Deletion Instructions URL** in Basic Settings: the source callback exists (`https://api.easymod.tech/webhooks/meta/data-deletion`), but the latest known API field was null. Configure/confirm the accepted URL and deauthorization URL; do not rely on the null field alone.
7. **Rotate reviewer credentials** from the September review PDF (treat as exposed) and verify the reviewer account remains active/valid; never reuse plaintext credentials in the new reviewer environment. Confirm Business Verification remains passed for the parent and do not submit TestApp evidence as parent evidence.
8. **Review and approve** privacy-policy/legal/data-handling updates for the two new permissions if Meta approves the five-permission path, plus current processor/location/retention statements and Data Use Checkup answers. The published policy currently lists only the three baseline permissions.

## Priority 3 — Qualifying API calls and isolated TestApp (after Meta guidance/access)

9. Authorize an operator (or Meta connector) to execute the mapped API tests in `09-api-testing-plan.md` on the **parent app** with a controlled test Business Portfolio/Page: `GET /me/businesses?fields=id,name`, `GET /{business-id}/owned_pages?fields=id,name` (user token) and `GET /{page-id}/posts?fields=id,message&limit=1` (Page token). Record sanitized proof and verify Dashboard attribution (up to 2 days); do not treat HTTP 200 as credited.
10. Approve provisioning of the **existing TestApp** (`4064125980563451`) isolated environment per `02-isolation.md`: dedicated non-production web/API origins, separate Login Configurations A/B/C (server-side config IDs; not runtime scopes), isolated PostgreSQL/Redis/workers/storage, synthetic review merchant/test Business Portfolio/Pages/roles, exact callback/webhook routes, explicit Graph version (proposed v27.0; production currently defaults to v22.0 and effective value is unverified). Never copy production credentials, merchants or conversations.
11. After Meta answers dependency/screencast requirements, authorize creation/rehearsal of the reviewer environment (`05-reviewer-steps.md`) and final recordings (`06-recordings.md`). Do not claim unrecorded screencasts or uncredited calls are complete.

## Priority 4 — Decisions and activation

12. Decide separately whether to implement the conditional read-only merchant Page-post reference workflow (`15-conditional-product-opportunity.md`) **only if** Meta requires standalone `pages_read_engagement` usage. Do not add unrelated ads/content functionality.
13. Submit App Review only when eligibility is restored, all five permission dispositions are settled and reviewer evidence exists; founder approval is required.
14. Activate production permissions/configuration only after all twelve gates in `12-production-activation-rollback.md` have independent evidence, merchant UAT passes on the matrix, and rollback is ready. Preserve existing three approvals and do not force blanket reauthorization of existing merchants.

## What engineering already completed in this mission

- Reconciled prior M03 docs with the founder-approved five-permission target; recorded the submitted support ticket status; documented stale/conflicting official guidance and the retired Access Verification process.
- Fixed O14 (explicit transaction ownership for locked read + write, verified by focused tests) and O15; O16 is PARTIALLY_FIXED with a documented process-local dedupe residual (cross-worker simultaneous calls can duplicate before persisted marker). Also fixed Inbox profile-picture projection/privacy and order-navigation PII; focused and full frontend tests pass (see `07-verification.md`). PR #448 merged to `origin/main` as `5f4e58ea`; M03 is closed for engineering and suspended pending Meta response.
- Prepared five-permission dependency matrix, A/B/C comparison plan, API-testing plan, compliance audit, reviewer evidence addenda, activation/rollback and UAT criteria, and the consolidated evidence register.

**No provider approval, qualifying API call, live TestApp isolation, recording, App Review submission, production activation or independent-merchant UAT is claimed complete.**
