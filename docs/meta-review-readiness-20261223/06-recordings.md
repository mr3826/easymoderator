# 06 — Screen recordings (NONE CAPTURED)

## 2026-12-23 revised-mission addendum — five-permission storyboard status

No recording exists for the five-permission target. Final recordings must not be made until the applicable Meta requirements (dependency vs standalone Page-post evidence; business_management screencast wording) and reviewer environment are established. All fields below remain **ABSENT / BLOCKED**; unrecorded screencasts are never labelled complete.

| Permission | Storyboard requirement (prepared) | Status / dependency |
|---|---|---|
| `business_management` | Show merchant opting into **“Find Pages in a Business Portfolio”**, consent via server-selected configuration, app calling `GET /me/businesses` and listing owned Pages under **Business Portfolio**, explicit Page selection, verification/connect/subscription; do not show ads performance data or claim ads functionality. | **ABSENT / BLOCKED** — support ticket asks whether dependency framing satisfies screencast; Meta answer needed. No invented ads screens. |
| `pages_read_engagement` | If dependency-only accepted: dependency consent/flow only, no post-reading screen. If standalone evidence required: show authorized merchant opening **Recent Page posts** in the Inbox for their own connected test Page, viewing the read-only post list with the catalog source-of-truth note, and confirming no catalog/price/stock change (steps in `05-reviewer-steps.md` section D). | **ABSENT / BLOCKED** — read-only workflow built repo-side 2026-12-24 behind default-off `META_PAGE_POST_REFERENCE_ENABLED`; recording still requires Meta's answer, isolated reviewer environment and flag enabled there only. Do not fabricate states. |
| `pages_show_list`, `pages_manage_metadata`, `pages_messaging` | Baseline Page selection/connect, Page management/webhook subscription (metadata), Messenger inbound/outbound with automated-experience disclosure. Prior submission approval does not prove new five-permission recordings are accepted; historical requirements snapshot showed screencast steps incomplete. | **ABSENT / NOT RUN** for the new submission/build; record only if Dashboard requires re-proof. |

**Evidence placement:** recordings belong in founder-approved private storage outside Git; this directory holds sanitized engineering evidence only. Every permission-specific recording needs its own description and narration; do not copy the same video across permissions; never show tokens, reviewer credentials, real merchant names/customers or unnecessary PII.

## Original recording inventory (preserved)

**Status:** no recording exists. All per-permission recording fields are **ABSENT** and block META_REVIEW_GO. Recordings, dashboard captures, sensitive app/asset identifiers, test login material and restricted proof must live in approved private storage **outside Git**; this directory holds only sanitized engineering evidence and references.

## Recording inventory

| Permission | Private file reference | Recording date | Environment | Covers permission | Redaction QA | Reviewer rehearsal | Status |
|---|---|---|---|---|---|---|---|
| `business_management` | NONE | — | — | — | — | NOT RUN | **ABSENT** |
| `pages_read_engagement` | NONE | — | — | — | — | NOT RUN | **BLOCKED / ABSENT** (read-only UI built, gate off by default) |
| Baseline (if Dashboard requires re-proof) | NONE | — | — | — | — | NOT RUN | **NOT RUN** |

**Private storage reference convention:** after capture, store files outside Git in the founder-approved private storage location and record opaque references in `readiness.json` (e.g. `private:meta-review/20261223/<opaque-file-id>`). The checker requires `evidence.privateVerificationProcess === "approved"` and lists every private reference for manual review. Never commit recordings, raw access tokens, app/asset IDs, reviewer credentials or dashboard screenshots containing them.

## Required shots (after Meta policy resolution and reviewer environment deployment)

Per the App Review submission walkthrough (retrieved 2026-12-22T22:28Z): English UI where available (captions/tooltips for any Bangla), 1080p+, clear mouse actions, omit audio, show app user granting each requested permission and how the app uses it, each permission gets its own description/recording, no personal credentials, no mock UI or stitched results.

### `business_management` (pending resolution of ads-performance screencast mismatch)

1. Reviewer entry URL and clean sign-in start (private credentials via approved channel; never shown).
2. Actual Meta consent screen granting `business_management` via the existing opt-in portfolio configuration (show business/owned-Page permission grant, not ordinary login only).
3. Merchant clicks **“Find Pages in a Business Portfolio”**; visible Business Portfolio/owned-Page grouping after discovery.
4. Explicit Page selection and **“Connect (1)”**; visible **“Connected successfully.”** / **“Connected”** result.
5. Optional negative: a Page that cannot be verified is not connectable; denial/unavailable messaging if legitimately reproducible.
- **Open issue:** Meta's current reference literally requires ads performance data footage for
  `business_management`. Do not record mock ads data or unrelated functionality; wait for authoritative
  Meta answer (support ticket already submitted 2026-12-23; status SUBMITTED_AWAITING_META_RESPONSE; record in `00-decision.md`/`04-submission-copy.md` — do not duplicate).

### `pages_read_engagement` (only if included per disposition)

- If Meta accepts dependency-only justification, confirm its specific recording instruction in writing before capture.
- If Meta requires Page post content displayed in the app, the repo-side read-only workflow is now available behind the default-off `META_PAGE_POST_REFERENCE_ENABLED` flag (`15-conditional-product-opportunity.md`). Record exactly the existing UI in the isolated reviewer environment (never production, never a mock screen):
  1. Reviewer entry URL and clean sign-in (synthetic review merchant; credentials never shown).
  2. Inbox with the connected test Page; panel **“Recent Page posts”** visible with the **“Connected Page”** selector and **“View Page posts”** button.
  3. Click **“View Page posts”**: show loading **“Loading recent Page posts...”**, then up to 10 published post cards from that Page with timestamps, plus **“Read-only reference. Posts cannot be edited, published or used to change products.”** and **“Facebook posts are unverified reference text, not confirmed prices, stock or availability. Your product catalog remains the source of truth.”**
  4. Show that no catalog/price/stock control exists in the panel and that the product catalog is unchanged; show **“Hide posts”** closing the list.
  5. Only if genuinely reproducible: one denied/revoked/empty/error state from real provider behavior — never scripted or faked.
- Record this only after Meta confirms the standalone evidence requirement and after the founder enables the flag in the **isolated reviewer environment**; do not enable it in production for recording. Mark **BLOCKED** until then.

## Redaction and QA checklist (required before marking a recording valid)

- [ ] No passwords, access tokens, app secrets, login-config IDs, cookies or sensitive redirect parameters visible.
- [ ] No real merchant/customer data; synthetic review merchant only.
- [ ] No raw Page IDs/PSIDs beyond what Meta permits for the review flow; no dashboard captures with sensitive app IDs in Git.
- [ ] English UI or concise English captions; exact visible labels match `05-reviewer-steps.md`.
- [ ] No founder credentials, production admin access, hidden route, injected switch or hardcoded demo.
- [ ] All frames/audio reviewed; no stitched results/edited outcomes; no audio needed.
- [ ] Recording date within validity window (recorded within 30 days of planned submission; recheck immediately before submission).
- [ ] Clean-session replay of the recorded steps succeeds.

## Validity and re-record triggers

- Recordings must be current for the submitted build and Dashboard requirements. Re-record if the review build SHA, UI labels, consent configuration, permission set, reviewer environment URL, or Meta recording instructions change; if the environment is redeployed after recording; or if a policy decision changes `pages_read_engagement` inclusion.
- Evidence owner: founder/operator (TBD). Expiry/cleanup plan: store privately through the App Review window; delete per retention plan after decision; keep reviewer assets usable during review; never revoke shared credentials or disconnect another merchant's Page.
