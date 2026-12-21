# Permission and Evidence Table

The table distinguishes local implementation evidence from provider verification.
No permission is considered production-ready solely because a mocked test passes.

| Candidate | Merchant need / operation | Token class | Implemented surface | Local evidence | Provider/live verdict |
| --- | --- | --- | --- | --- | --- |
| `pages_show_list` | List Pages the consenting user can select | User token grant plus Page discovery | Existing ordinary callback and portfolio hydration | Grant interpreter and Meta security lane | Mock-verified; live UNVERIFIED |
| `pages_messaging` | Send Messenger messages after a Page is explicitly connected | Page token minted during connect | Existing `connectPage` and provider send path | Existing provider/security suites; no new send behavior | Existing local contract; live UNVERIFIED |
| `pages_manage_metadata` | Read Page metadata and verify webhook subscription | Page token / Page task evidence | Existing connect eligibility and subscription hard-verify | Existing provider/security suites | Existing local contract; live UNVERIFIED |
| `business_management` | Read Business Portfolio ownership during opt-in portfolio callback | User token from portfolio Login Configuration | Path-bound consent, callback `debug_token` grant gate, bounded `/me/businesses` + `owned_pages` pass | Portfolio discovery/gate suites | TestApp required; live UNVERIFIED |
| `pages_read_engagement` | No independent Mission 02 operation | Not justified | Not requested or injected by this implementation | Negative scope tests and prior evidence reconciliation | HOLD / not justified for this mission |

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
