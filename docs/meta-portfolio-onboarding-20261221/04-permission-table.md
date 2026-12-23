# Permission and Evidence Table

> **2026-12-23 update:** Mission 02's implementation-scope verdicts are updated for the founder-approved five-permission Messenger strategy. `business_management` and `pages_read_engagement` are both in the target set; provider eligibility, grants, API testing and App Review submission remain blocked (see `docs/meta-review-readiness-20261223/00-decision.md`, `01-permissions.md`, `08-evidence-register.md`). Do not create another Meta application (existing TestApp `4064125980563451`).

The table distinguishes local implementation evidence from provider verification.
No permission is considered production-ready solely because a mocked test passes.

| Candidate | Merchant need / operation | Token class | Implemented surface | Local evidence | Provider/live verdict |
| --- | --- | --- | --- | --- | --- |
| `pages_show_list` | List Pages the consenting user can select | User token grant plus Page discovery | Existing ordinary callback and portfolio hydration | Grant interpreter and Meta security lane | Mock-verified; live UNVERIFIED |
| `pages_messaging` | Send Messenger messages after a Page is explicitly connected | Page token minted during connect | Existing `connectPage` and provider send path | Existing provider/security suites; no new send behavior | Existing local contract; live UNVERIFIED |
| `pages_manage_metadata` | Read Page metadata and verify webhook subscription | Page token / Page task evidence | Existing connect eligibility and subscription hard-verify | Existing provider/security suites | Existing local contract; live UNVERIFIED |
| `business_management` | Read Business Portfolio ownership during opt-in portfolio callback | User token from portfolio Login Configuration | Path-bound consent, callback `debug_token` grant gate, bounded `/me/businesses` + `owned_pages` pass | Portfolio discovery/gate suites | TestApp required; live UNVERIFIED |
| `pages_read_engagement` | Five-permission Messenger target (founder-approved 2026-12-23); dependency prerequisite of `business_management`; no standalone production operation implemented | Not yet verified; supplied diagnostics report Standard Access true / Advanced absent, `eligible_actions:[]`, `requirements:["ACCESS_VERIFICATION"]`, API testing 0/1 | Not injected at runtime; target requestability/evidence disposition pending Meta response | Negative scope tests + current source/tests; conditional read-only Page-post workflow documented only | **PURSUE — BLOCKED** (M03 packet `01-permissions.md`; not HOLD) |

## Contract Notes

- `business_management` is never added as a runtime `scope` parameter. It is
  owned by the server-selected portfolio Login Configuration and proven from the
  callback token snapshot.
- Portfolio membership is discovery evidence only. It cannot mint a Page token
  or authorize a connect by itself.
- The history preview uses the stored Page token server-side and does not add a
  new OAuth permission. Graph support for the conversations/messages edges is
  still provider-verified only after the TestApp run.
- A missing or unprovable grant fails closed with the design reason taxonomy;
  the UI must not show an empty success-shaped state for a refusal.
