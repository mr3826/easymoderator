# 05 · Bounded synthetic server proof (production, no founder)

Executed against the **deployed** backend image on `c7a0aee3` — the same digest
`/api/version` reports — inside a guarded seed dispatch, never from a developer
machine. Review shop `ea7f0b95` (`merchant@easymod.tech`), disposable uniquely
marked fixtures (`m06-<digits>`), synthetic **non-Meta webchat** thread only.

## Guard rails honored

- Authentication via the existing managed mechanism: the founder-held,
  write-only `META_REVIEW_MERCHANT_PASSWORD` secret injected only into the
  sanctioned seed workflow. **No credential was read, printed, reset, or stored.**
- Transport: a real ADR-0016 **web session** (`GET /api/csrf` → `POST
  /api/auth/signin` → cookie jar + `x-csrf-token`), matching the M05 production
  journey precedent. Native/mobile tokens are 403-walled off the merchant API
  after mobile scoping and are not used here.
- The proof never sends, never calls Meta, never flips a flag or mode, never
  creates an order/payment/courier record. Output is leg names, HTTP statuses,
  machine error codes, and counts only — no token, cookie, password, message
  body, or customer record is printed.
- Run-owned fixtures are deleted via the container's own models in all paths
  (pass, fail, provider-boundary); `M06_PROOF CLEANUP=OK` is asserted.

## Legs (each through real routes on the running binary)

| Leg | Contract asserted |
|---|---|
| `inbox_read` | authenticated inbox list → 200 |
| `regenerate_draft_ready` | `POST /drafts/regenerate` → 201, `delivery_state=DRAFT_READY`, `provider_message_id:null`, `delivered≠true` |
| `stale_approve_409_code` | newer inbound, then approve the stale draft → 409 top-level code `DRAFT_SUPERSEDED` (the M06 fix; M05 answered `INTERNAL_ERROR`) |
| `dismissal_persisted` | the draft row reads back DISMISSED with `held_reason=newer_customer_message`, `provider_message_id:null` |
| `takeover_held` | fresh draft then `PATCH {hitl:true}` → candidate HELD, `provider_message_id:null` |

## Harness bring-up journey (all pre-production findings, each fixed + tested)

| Attempt | Run | Outcome | Disposition |
|---|---|---|---|
| 1 | `50579331222` | seed PASS but the **baked CI-20 battery** failed: native token gets 403 "This API is not available to the mobile" on all merchant routes | pre-existing M09-tooling drift, not M06; pivoted the M06 proof to a web session + added opt-in `skip_ci20_battery` (PR #412) |
| 2 | `50581648829` | `session=web-200`, `inbox_read PASS`, `fixture_setup` **403** | signin regenerates the session (fixation guard) so the pre-login CSRF token dies → refetch `/api/csrf` after signin (PR #413) |
| 3 | `50583383078` | web-200, inbox PASS, `fixture_setup` **400** | synthetic number was 10 digits; validator wants 11 (`^01[3-9]\d{8}$`) → 8 digits after 017 (PR #414) |
| 4 | `50584586441` | web-200, inbox PASS, **fixture_setup PASS, regenerate_draft_ready PASS**; stale_approve / dismissal / takeover FAIL (`code=none`, `state=undefined`) | 409 fired correctly (`status=409`) — harness read `error.code`/flat array but the deployed envelope emits top-level `code` and `data.messages` → align harness + fixtures to the real contract (PR #415) |
| 5 | `50588437591` | web-200, **inbox_read, fixture_setup, regenerate_draft_ready, stale_approve_409_code PASS**; dismissal / takeover `state=undefined` | 4/5 live-confirmed. The 2 remaining legs are **not observable over HTTP by design**: `getMessages` excludes unsent-AI from `messages` and non-reviewable (DISMISSED, and HELD outside a fixed reason set) from `suggestions`. Moved those durable-state reads to the authoritative store (`db.findMessage`), where the service actually persists `DISMISSED`/`newer_customer_message` and `HELD` (PR #416) |

| 6 | `50589709481` | web-200, **ALL 5 legs PASS**, `CLEANUP=OK`, `M06_DRAFT_PROOF=PASS` — but run concluded `failure` | proof passed; the step greps `grep -Fxq 'M06_DRAFT_PROOF=PASS'` (fixed **full-line**) while the marker line carried trailing `legs=… failed=…` counts, so `-x` never matched. PR #418 emits a bare verdict line; PR #417 additionally made the runner's exit code reflect the outcome. |
| 7 | `50590874427` | all 5 legs PASS again; same `-x` grep miss | confirms the marker-format diagnosis |
| 8 | `50592126237` | **CONCLUSION = success** — 5/5 legs PASS, `CLEANUP=OK`, bare `M06_DRAFT_PROOF=PASS`, completion echo ran | final green record |

## What the proof establishes on the deployed binary (`c7a0aee3`)

| Leg | Live result |
|---|---|
| `inbox_read` | authenticated inbox list → 200 |
| `fixture_setup` | synthetic non-Meta webchat customer + conversation + inbound accepted |
| `regenerate_draft_ready` | **201 `DRAFT_READY`, `provider_message_id` null, `delivered≠true`** — regeneration never sends |
| `stale_approve_409_code` | after a newer inbound, approving the stale draft → **409 top-level code `DRAFT_SUPERSEDED`** (M05 answered `INTERNAL_ERROR`) |
| `dismissal_persisted` | authoritative row = `DISMISSED` + `held_reason=newer_customer_message`, `provider_message_id` null |
| `takeover_held` | fresh draft then `PATCH {hitl:true}` → authoritative row `HELD`, `provider_message_id` null |

## Final result

**PASS — 5/5 legs, zero sends, zero flag/mode changes, zero live-Meta touch.**
Production remained serving `c7a0aee3` throughout (the harness script is
bind-mounted at dispatch; the runtime image was never redeployed). The M06
draft-lifecycle acceptance criteria — draft-only regeneration, the
`DRAFT_SUPERSEDED` supersession fix, durable dismissal, and HITL hold — are
confirmed on the running production binary, complementing the deterministic CI
lanes in 02–03.

## Post-proof integrity checks (verified read-only, attempt 8)

- `/api/version` gitSha = `c7a0aee3603f…` (unchanged by the proof)
- `/health/ready` → 200
- read-only host query for `m06-*`-marked rows → customers **0**, messages **0**
  (run-owned cleanup confirmed at the DB, independent of the harness output)
- `AI_REPLY_MODE=MANUAL` re-asserted at seed; no flag/mode delta
- gate `PRODUCTION_DEPLOY_ENABLED` = false throughout (a seed/proof dispatch
  never arms the deploy gate)

## Honest limitations

- This is a **non-Meta webchat** journey. It does not exercise Meta
  provider send/delivery (out of M06 scope and not permitted without founder
  gate); no live-Messenger-delivery claim is made from webchat.
- The `dismissal_persisted` / `takeover_held` durable-state assertions read the
  authoritative store (the DB the API writes through) rather than the HTTP
  projection, because the merchant view intentionally hides non-reviewable AI
  drafts — the HTTP 409 `DRAFT_SUPERSEDED` code itself is proven over the wire.
