# Meta Page-Activation P0 — Verification Ledger (2026-12-01)

PR #342 · branch `fix/meta-activation-20261201` · base `main` @ 551b086d.
Engineering verdict: **IMPLEMENTATION_READY_PROVIDER_VALIDATION_PENDING**.
Sanitized for the public repository: no tokens, OAuth codes/params, secrets,
customer message content, or full merchant identifiers. Production forensics
were read-only; no production Meta config, App Review submission, DB write,
merge, or deploy was performed.

## 1. Scope

Reliable Facebook Page-owner onboarding before pilot. Two external-merchant
incidents: "Tilyon" (2026-11-27/28, full server trace captured — see
`docs/incidents/2026-09-22-meta-login-unavailable.md` for the earlier Login-for-Business
contract fix; the 11-28 packet lived only in the private evidence dir and is
summarized here) and "Errand Label" (recording + logs recovered 2026-12-01).

## 2. Incident evidence (limitations stated honestly)

M1 ("Tilyon"): Login-for-Business consent granted; `debug_token` showed
**EXPLICIT** `target_ids` for the intended Page on all three permissions;
`GET /me/accounts` returned **0 rows**; both direct Page-node hydration reads
rejected with **Graph code 100, subcode null**. The app behaved as designed:
fail-closed, honest empty picker, no channel row.

M2 ("Errand Label"): signup, display name, and client IP are **consistent
with the same person operating a second Facebook identity/account** (recorded
2026-11-28 23:05Z from the same IP). **Identity is NOT asserted from IP
match alone** (review correction). Caddy access logs (retained since 11-21)
show **15 authorization attempts across 4 days (desktop and mobile, both
accounts/shops)**; every `POST /channels/meta/oauth/callback` returned
**HTTP 200 with the identical 165-byte empty-picker response** (1.5–2.9 s,
i.e., full exchange→debug→/me/accounts→hydration executed), versus 1223 bytes
for a successful internal connect the same day. Zero `meta_channels` /
`meta_user_identities` rows ever.

**Limitation:** backend container logs for the M2 attempts were already
rotated at inspection time (container recreated at the 12-01 09:20Z deploy),
so the Graph-level cause for M2 is **unproven** — candidate causes include
(i) the same role-inheritance/code-100 shape as M1, (ii) the portfolio
base-wipe defect fixed in this PR, (iii) partial permission grant. M2 is
therefore **not** classified as legitimate Meta denial, and **not** claimed
fixed by this PR. The FU-MD-01 capture added here makes the next attempt
self-diagnosing.

## 3. Defects proven in code and fixed in this PR

| ID | Defect | Fix | Test pins |
|---|---|---|---|
| FU-MD-01 | Graph error `message`/`fbtrace_id` captured only under canary; minimal-hydration catch logged NOTHING | sanitized, ungated capture (`graphErrorSummary` + per-call-site secret lists incl. app-token proofs); canary diagnostics remain numeric-only (security contract) | redaction sentinel + capture tests |
| FU-MD-02 | redundant second `debug_token` probe could **wipe successful base discovery** (`mode!==EXPLICIT → []`) | preserve base on inconclusive UNKNOWN; still fail closed on token-invalid (throw 190/463 **and HTTP-200 `is_valid:false`**) and explicit NONE | preserve/fail-closed matrix |
| FU-MD-03 | discovery probe modeled ALL-grant as empty target set → false PASS | probe now uses the production grant interpreter; PASS requires ≥1 usable Page | (tool script; smoke-verified) |
| FU-MD-04 | reason conflation (`NO_DISCOVERABLE…` also for hydration failures; `…NO_PAGE_TOKEN` for grant-filtered listings), NOT_ATTEMPTED shown as 0, two unreachable branches | new `AUTHORIZED_PAGE_HYDRATION_FAILED` / `LISTED_PAGES_OUTSIDE_GRANT_SCOPE`, `ME_ACCOUNTS_ATTEMPTED:false`, dead branches removed | classification tests |
| Contract | computed failure reason never reached the frontend | callback returns enum-whitelisted `discoveryReason` + UUID-gated `supportRef` | service tests (incl. raw-string rejection) |
| UX | empty picker always blamed "Meta Business access" and prescribed removing the integration (unsupported attribution; the Errand Label screen) | evidence-bounded variants (permission / read-refused / token-invalid / no-pages / honest generic), EN+BN; support reference | ChatSettings + route tests |
| UX | popup opened after `await` loses user activation (mobile); same-tab return could not resume | synchronous `about:blank` popup; marker-gated same-tab redirect resume consumed once, nonce-verified; COOP-severed popup can't queue duplicate exchange | hook + route integration tests |

## 4. Token lifecycle conclusion (review Task 2)

Per current official Meta docs (fetched 2026-12-01, VERIFIED_DOCUMENTATION):
**long-lived Page access tokens have no scheduled expiry** and are minted by
listing Pages with a long-lived User token; the user token (~60 d) is only
the mint mechanism. Therefore this PR **does not** substitute the user-token
expiry into `meta_channels.token_expires_at`. Rationale for the reversal:
`meta-token-refresh.job.js` selects non-NULL expiring rows and its catch
marks `TOKEN_EXPIRED` + clears webhook verification for ANY failure —
including network errors or an unsupported `fb_exchange_token` call on a
Page token — so a fabricated expiry would create a **delayed merchant
disconnection regression** (~day 46). Existing valid-credential behavior is
preserved (NULL = "no scheduled expiration"). Invalidation detection and a
safe proactive refresh design are a **separately scoped follow-up**; no
production expiry values were backfilled. The user-token expiry is stored
server-side in the callback payload as informational metadata only.

## 5. Test commands + results (branch candidate)

```
# backend (EasyMod-backend)
npm run test:security                 # 61 suites, 1028 passed
npm run test:security:meta-pages      # incl. new activation files: green
npx jest src/modules/channel-providers --coverage=false   # 22 suites, 397 passed (pre-reversal HEAD)

# frontend (EasyMod-frontend)
npx vitest run --pool=threads         # 168 files, 2001 passed (pre Task-1-edit HEAD)
npx tsc --noEmit -p tsconfig.json     # clean
```
Post-Task-1/2/3 runs for the final HEAD are recorded in the PR discussion
(exact candidate SHA = final PR head; CI run IDs in §6).

## 6. A5 findings → disposition

A5 independent review (CONCUR_WITH_NOTES): app-token proof in scrub sets
(F1/F2) → fixed+tested; `is_valid:false` 200-shape fail-closed (F3) → fixed+
pinned; reason precedence (F4) → fixed; existing-row backfill (F5) → founder
register (no prod write); ceiling doctrine vs refresh job (F6) → resolved by
Task 2 reversal + documented; dead min()/silent NULL (F7) → removed with the
reversal; label honesty (F8) → renamed `STRICT_PROBE_TECHNICAL`; token-invalid
copy (F9) → dedicated variant; client-echoed supportRef (F10) → UUID-gated;
stale comment (F11) → fixed. Codex r4755415332 (same-tab resume never mounted)
→ route fix + integration test, resolved after demonstration.

## 7. Mandatory acceptance matrix (status)

See §3 tests for UNIT pins. LIVE statuses: desktop+mobile callback round-trips
observed (caddy); cross-tenant rejection observed (409); internal app-role
connect proven 2026-11-22 (pre-change code). **The three eligible-owner
external scenarios remain BLOCKED_EXTERNAL** — no external (no-app-role)
merchant has ever completed a connect on production, and none has been run
against this branch (undeployed, founder-gated). No mocked run is counted as
provider evidence.

## 8. Founder action register

- **FA-1** Merge+deploy per release guardrails, then ONE controlled external
  eligible-owner connect (independent owner; portfolio owner whose personal
  account has the direct role; one mobile leg; one reconnect) — the only path
  to `PAGE_OWNER_ONBOARDING_VERIFIED`. Backend logs now self-record the exact
  Graph cause on any empty result (ungated sanitized capture).
- **FA-2** Screenshot Login-for-Business Configuration `1685388446490514`
  asset-selection (all-pages vs pinned) — closes the last unexcluded internal
  hypothesis (RC-2) for both incidents. Not machine-readable via MCP.
- **FA-3** For any merchant retry that fails again: check the connecting
  person holds a DIRECT Page role (docs-confirmed user-token model is
  role-inherited) — Meta-side requirement, not an app workaround.
- **FA-4** Decide separately-scoped Page-token lifecycle follow-up (§4) incl.
  refresh-job failure taxonomy (never mark TOKEN_EXPIRED on network/
  unsupported-operation errors).
- **FA-5** Caddyfile updated in this PR to strip `code/state/error` query
  params from access logs (applies at next deploy; historical logs already
  contain expired single-use codes — no action possible retroactively).
- **FA-6** Latent: `require_app_secret` is off; if enabled, code-exchange
  lacks appsecret_proof (loud, not silent) — pair with any future toggle.
- **FA-7** Graph v22→v27 upgrade tracked separately (docs currently show v27).

## 9. Not done (scope discipline)

No `business_management`/BISU/agency/billing/v27 changes (founder brief §
scope restrictions); no invitation system; no parallel transports; no
production writes of any kind.
