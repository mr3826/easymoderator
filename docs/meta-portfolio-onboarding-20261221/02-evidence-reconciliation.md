# Mission 02 — 02 · §4 Evidence Reconciliation (once)

> **2026-12-23 M03 addendum:** The Mission 02 runtime verdicts `business_management` = HOLD and `pages_read_engagement` = NOT JUSTIFIED were implementation-scope decisions. The founder has now approved pursuing both as part of the five-permission Messenger strategy; they are no longer on hold as a product decision, while provider eligibility, requestability, API testing, grants and App Review remain **BLOCKED/UNVERIFIED** (latest diagnostics report `eligible_actions:[]`, `requirements:["ACCESS_VERIFICATION"]`, API testing 0/1; parent response `can_submit:false` due to previous submission in review; support ticket already submitted). Preserve the historical reconciliation below; current authoritative matrix and evidence are in `docs/meta-review-readiness-20261223/01-permissions.md` and `08-evidence-register.md`.

Mission §4 reconciliation, performed 2026-12-21 at base `085a6773`. These rows are
**documentary/evidence reconciliation**, kept distinct from CODE evidence (the code map
lives in `01-design.md` §2 and the 2026-12-21 appendix §C.1). Classes: CODE / DOC-CLAIM(dated) /
LIVE / UNVERIFIED as defined in `00-baseline-and-scope.md`.

Inputs read: `docs/chat-storefront-consolidation-20261221/03-meta-readiness-appendix.md`
(the code-grounded baseline), PR #222 (OPEN, inspected read-only via `gh pr view`),
PR #351 (MERGED 2026-12-02, inspected read-only), and
`docs/incidents/2026-12-01-meta-page-activation-verification.md`.

---

## R.1 Supersession register — Meta retired separate Tech Provider Access Verification

**Finding (mission §4, row 1):** Meta's October 9, 2026 announcement
(<https://developers.facebook.com/blog/post/2026/10/09/retiring-access-verification-for-tech-provider-apps/>,
link supplied by the mission spec — **DOC-CLAIM(2026-10-09)**, not fetched this session)
retired the separate Tech Provider Access Verification process. Active instructions that
say to await that review or its 2026-11-21 deadline are superseded.

**What is NOT superseded (stays binding):**
- Business Verification, App Review, privacy obligations and Data Use Checkup.
- The distinct **internal safety gates**: pilot envelope (DRAFT/manual, flags OFF),
  ADR-0013 narrow-only ceiling, founder-owned automation-mode activation and `PILOT_GO`.
  **Retiring a Meta checklist item NEVER enables AUTO.** No annotation below changes any
  flag, mode, or internal gate.
- The honest external-merchant posture: no external (no-app-role) merchant has ever
  completed a connect on production (incident §7, DOC-CLAIM 2026-12-01). Whether
  external merchants are now unblocked is **UNVERIFIED** — it is answered by App Review /
  Advanced Access state and actual token grants, not by the retired process.

### R.1a Active docs annotated (additive dated annotations; historical text preserved)

| File | Stale claim (preserved in place) | Annotation applied |
|---|---|---|
| `docs/META_APP_REVIEW_MASTER_GUIDE.md` | header ":6" NOT STARTED / deadline 2026-10-19; status note ":18" submitted/in review, deadline 2026-11-21; running-order rows 1 & 8; §1a procedure; acceptance-checklist item (§7) | Dated supersession block after the 2026-09-22 status note + one-line pointers at §1a and the §7 checklist item. All original text kept. |
| `docs/meta-app-review.md` | ":10" Access Verification submitted/in review, deadline 2026-11-21 | Dated supersession note after the header block. |
| `docs/meta-app-review-submission.md` | ":13" status note (in review, deadline 2026-11-21); pre-submit checklist item 12 (NOT STARTED, deadline 2026-10-19) | Dated supersession note after the status note + inline annotation on item 12. |
| `EasyMod-backend/.easymod/meta-app-review/business-verification.md` | ":11-12" remaining gate = Access Verification, deadline 2026-10-19; §6 "OPEN"; checklist lines ":235-236" | Dated supersession note after the status block + pointer at the §6 header. Business-verification procedure (§§0–4) remains valid and complete. |

The other five `.easymod/meta-app-review/*` docs were grepped: no Access-Verification /
deadline strings; no annotation needed. Their stale nav/constant strings are already
catalogued in appendix §C.4 (reviewer-path corrections applied by the consolidation
mission); this mission does not re-open them.

### R.1b Historical records found, PRESERVED untouched (superseded by pointer only)

These are dated incident/receipt/authorization records. Per mission §4 ("preserve
historical records") and the controller's annotation scope, they are **not edited**;
this row is their supersession pointer.

| Record | What it says (as of its date) | Disposition |
|---|---|---|
| `docs/incidents/2026-09-22-meta-login-unavailable.md` (:97-98, :124, :185) | Access Verification submitted/in review, deadline 2026-11-21 | Incident record of 2026-09-22; the Login-for-Business `config_id` contract it established remains binding. Superseded re: the retired process by R.1. |
| `docs/pilot-authorization-closure-v1/*` (00, 06, 08, proof.json) | D-2 Access Verification due 2026-11-21; AI auto-reply gated until it clears | Signed founder authorization record (2026-11-14). The **internal** AI-mode gate it records stays in force regardless of Meta's process retirement; only the external Meta-process reference is superseded. |
| `docs/launch-readiness/2026-07-26/18_FOUNDER_ACTION_CHECKLIST.md` (Step 6b) | Access verification NOT STARTED | Dated launch-readiness packet; historical. |
| `docs/architecture/channel-settings-redesign/BASELINE.md` (:48), `KNOWN_LIMITATIONS.md` (:8) | Access Verification pending 2026-11-21 gates AI enablement | Dated redesign baseline; the narrow-only ceiling itself is unaffected (ADR-0013). |
| `docs/launch/PRODUCTION_TRUTH.md` (:213) | Access Verification deadline 2026-11-21 | Outside the controller's named annotation scope; recorded here as superseded-by-pointer. A future truth-gate refresh should retarget this row. |
| `docs/adr/0013-channel-automation-ownership.md` (:128) | "Meta Access Verification pending" in a rejected-alternative rationale | Normative ADR — the rejection rationale stands on the pilot envelope, not on the Meta process; no edit. |

## R.2 December-21 readback facts — dated DOC-CLAIM rows, live re-check UNVERIFIED

Source for every row: mission spec §4 row 2 (a readback reported to the mission on
2026-12-21). The meta_devtools connector was unavailable this session, so **each live
re-check is UNVERIFIED**; the founder (or a later authorized session) must re-read each
fact separately from the dashboard. Review eligibility, app access level, configured
login grants, actual token grants, Page selection and effective Page tasks are
**different evidence** — one row never proves another.

| # | Claim | Source | SHA | Environment | Graph version | Expected on re-check | Actual | Verdict |
|---|---|---|---|---|---|---|---|---|
| R2-1 | Production app is **Live** | DOC-CLAIM(2026-12-21, mission §4) | n/a (dashboard) | production app dashboard | n/a | App Mode = Live | not re-read | **UNVERIFIED** (live) / DOC-CLAIM recorded |
| R2-2 | Business verification **passed** | DOC-CLAIM(2026-12-21, mission §4); corroborates MASTER_GUIDE:5 (2026-08-20) | n/a | dashboard | n/a | Business portfolio shows Verified | not re-read | **UNVERIFIED** (live) |
| R2-3 | Compliance clear | DOC-CLAIM(2026-12-21, mission §4) | n/a | dashboard | n/a | no outstanding compliance items | not re-read | **UNVERIFIED** (live) |
| R2-4 | `pages_show_list`, `pages_manage_metadata`, `pages_messaging` at **Advanced Access** | DOC-CLAIM(2026-12-21, mission §4); corroborates MASTER_GUIDE:14 (2026-09-22) | n/a | dashboard | n/a | three permissions Advanced | not re-read | **UNVERIFIED** (live) |
| R2-5 | `business_management` **not** in the returned privilege list | DOC-CLAIM(2026-12-21, mission §4) | n/a | dashboard privilege list | n/a | absent from returned privileges | not re-read | **UNVERIFIED** (live). Note: appendix §C.2 row 1 records Standard-access auto-grant + small dashboard traffic counts (2026-08-20) — "not in the returned privilege list" and "no Standard-access auto-grant" are different claims; re-read both. |
| R2-6 | `pages_read_engagement` **not** in the returned privilege list | DOC-CLAIM(2026-12-21, mission §4) | n/a | dashboard privilege list | n/a | absent from returned privileges | not re-read | **UNVERIFIED** (live). Same Standard-access nuance as R2-5 (appendix §C.2 row 5). |
| R2-7 | Active Login Configuration's actual permission list | appendix §C.3 row 3 | `085a6773` | dashboard | n/a | config owns exactly the three permissions; whether either candidate rides along is invisible to code | not re-read | **UNVERIFIED** — the single row that decides what the consent dialog grants. |

## R.3 TestApp unknowns — setup-sheet inputs (mission §4 row 3)

DOC-CLAIM(2026-12-21, mission §4): the TestApp exposed **no redirect list** and returned
**zero app-level webhook subscriptions**. These are inputs to the TestApp setup sheet
(mission §8 deliverable), not conclusions:

| Input | What the setup sheet must specify | Honest state |
|---|---|---|
| Valid OAuth Redirect URI(s) | the exact isolated HTTPS redirect for the TestApp's own callback host; never a live merchant path; character-for-character match with the TestApp's `META_OAUTH_REDIRECT_URI` | UNVERIFIED — re-read the TestApp settings before treating an absent field as definitively missing (the connector may not expose the list). |
| Webhook callback + verify token | the TestApp's own isolated callback URL + its own verify token; subscribe `messages` on the `page` object only | UNVERIFIED — zero app-level subscriptions observed; founder configures per sheet. |
| Login configuration | a TestApp-owned User-access-token configuration (distinct from production's); portfolio path needs its own allowlisted configuration if the comparison runs | UNVERIFIED — existence/contents not readable this session. |
| Test asset ownership | an isolated portfolio-owned Page + tester with DIRECT Page tasks; Easy Style Fashion only if confirmed isolated and available, otherwise an unused test Page (mission §8) | UNVERIFIED — founder confirms. |
| Isolation rule | **Never point TestApp events at a live merchant path.** TestApp results cannot establish production-app API prechecks (mission §8). | binding design constraint |

## R.4 PR #222 / PR #351 + incident lessons → design consequences

### R.4a What the earlier evidence actually showed

| Evidence | Class | Content (sanitized) |
|---|---|---|
| PR #222 (OPEN, `test/meta-business-portfolio-permissions`) | LIVE inspection this session (`gh pr view`) | Progressive read-only discovery probes (`scripts/meta-page-discovery-probe.js` + mocked tests). Live A/B on the **TestApp**: config A (no business access) — `/me/accounts` empty, direct minimal/token lookup succeeded, rich fields Graph 100; config B (`business_management` granted) — `/me/accounts` and `owned_pages` showed the Page, minimal lookup still succeeded, rich fields still Graph 100. **Explorer ran v25/v26, production runs v22.** Conclusion recorded by the PR: business access changed collection/business-edge **visibility**, not direct Page-token access. |
| PR #351 (MERGED 2026-12-02T10:01:29Z) | LIVE inspection this session | An **explicitly selected** Page (EXPLICIT grant, `selected_target_ids=1`) still failed: `/me/accounts` 0 rows, direct id-read 400/code 100. Named the shape `GRANTED_PAGE_NOT_PERSONALLY_ACCESSIBLE` (CODE today: `MetaMessengerProvider.js:831-837`) — BISU/portfolio asset selection does not create the personal Page-task assignment Meta's Pages API requires. Honest recovery UX, no Facebook-blaming attribution. |
| Incident 2026-12-01 (M1/M2) | DOC-CLAIM(2026-12-01) + CODE fixes | M1: EXPLICIT grants on all three permissions, `/me/accounts` 0 rows, both hydrations code 100 — app failed closed correctly. M2: 15 attempts, identical empty-picker 200s; Graph-level cause unproven (logs rotated). FU-MD-01..04 fixed (sanitized capture, preserve-base-on-technical-probe-failure, grant-interpreter probe, reason taxonomy). |
| Incident §4 token lifecycle | DOC-CLAIM(2026-12-01, VERIFIED_DOCUMENTATION per that record) | **Long-lived Page tokens have no scheduled expiry**; the ~60-day user token is only the mint mechanism. Fabricating an expiry would arm the refresh job's failure path into a delayed (~day 46) merchant disconnection. CODE today honors this: `meta-oauth.service.js:345-359` (no substituted expiry), `:219-226` (user-token expiry informational-only), `MetaMessengerProvider.js:994-1023` (`debug_token`-evidenced stamp only). |

### R.4b Design consequences (binding on `01-design.md`)

1. **Five separate evidence stages:** discovery ≠ eligibility ≠ credential ≠
   subscription ≠ delivery. Each gets its own measurement and its own honest failure
   state; a success at one stage is never reported as another. Portfolio discovery
   improves stage 1 (visibility) only — it cannot mint a credential the person's Page
   tasks don't allow (PR #351), and it cannot prove delivery.
2. **Do not promise to fix missing Page tasks.** A portfolio-owned Page whose connecting
   person lacks the direct task stays non-connectable with the evidence-bounded
   `GRANTED_PAGE_NOT_PERSONALLY_ACCESSIBLE`-class recovery copy. The design surfaces the
   gap; it does not work around Meta's authorization model.
3. **Align Graph versions before comparing experiments.** PR #222's v25/v26 TestApp
   results are not comparable to production v22 behavior. Any later authorized
   comparison holds the version constant per operation and records it in every claim
   row; version drift ⇒ INCONCLUSIVE.
4. **Do not merge PR #222 wholesale.** Its probe script predates the current reason
   taxonomy and grant interpreter; the current equivalents (`MetaPortfolioMessengerProvider`,
   `meta-page-grants.js`, `meta-activation-evidence.test.js`) are the authority. Ideas
   worth keeping (progressive stage classification, sanitized A/B) are already shipped
   or are re-implemented against current code in the comparison harness (mission §8).
5. **Never fabricate Page-token expiry; never store a durable User token.** Discovery
   runs only inside the authorized callback where the exchanged user token is in scope;
   only sanitized mappings + existing protected Page credentials are retained
   (mission §6.3; incident §4).
6. **Rich-read code 100 is not a role diagnosis.** The minimal triplet can succeed where
   rich fields fail (PR #222 both configs); the existing rich→minimal degradation and
   `GRANULAR_PERMISSIONS` provenance stay. UI copy never claims a specific missing role
   from code 100 alone (mission §6.6).

## R.5 Permissions-table dependency finding (mission §4 row 5)

DOC-CLAIM(mission §4): Meta's permissions table lists `pages_read_engagement` and
`pages_show_list` as **dependencies of `business_management`**; generic review examples
may ask about ads or posts. Consequences for the reviewer package (later tasks):

- Check the **actual use-case form** for the submitting app before writing justification
  text; explain the dependency honestly and present the actual Page benefit (portfolio
  discovery for A; prior-conversation preview for B, if supported).
- If the form demands irrelevant proof (ads/posts metrics), seek the applicable review
  route — **never invent metrics, build a sham dashboard, or claim approval.**
- A dependency-only permission gets a dependency-only explanation; no fabricated
  independent feature (mission §8 permission table).
- Current runtime verdicts stand until live proof: `business_management` = **HOLD**,
  `pages_read_engagement` = **NOT JUSTIFIED today** (appendix §C.2 rows 1, 5). The
  mission's two candidates are exactly these; the design adds no other permission.

## R.6 Mission 02 local implementation receipt

The local implementation now includes the path-bound portfolio callback flow,
the effective capabilities endpoint, and the gated read-only history preview.
The authoritative evidence matrix is in `04-evidence-matrix.md`; the authorized
Meta TestApp execution packet is in `05-testapp-readiness.md`.

- Local Meta security lane: **PASS**, 15 suites / 361 tests.
- Test discovery: **PASS**, 603 tests assigned to explicit homes.
- Frontend unit lane: **PASS**, 184 files / 2,249 tests.
- Claims verification: **PASS**, 8 checks.
- Live Graph contract and permission review: **UNVERIFIED**, pending an authorized TestApp run at a fixed Graph version.
