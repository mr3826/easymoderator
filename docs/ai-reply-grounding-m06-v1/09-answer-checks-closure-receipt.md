# M06 · Close the Two Production Answer Checks — Dated Receipt (2026-12-20)

Mission: strengthen the Regenerate production proof so the two answer checks
(named price / size follow-up) can no longer false-pass. Proof-only change:
no app deployment, no catalog/mode/flag/secret change, no M08, no founder
testing, no AUTO activation, no real sends, no live Meta calls.

## Exact SHAs and runs

| Item | Value |
| --- | --- |
| Baseline main | `6d6b20395d87fabdb295355baa690f7be24d3c92` (receipt 08) |
| Change branch head | `bf9ce0bfed366b7289f3759c5a3a3d37c0db2d32` (PR #425) |
| Merge commit (main) | `8f33e4deb876bc5e4592ea0d73ca3cf9f8936ce4` |
| Production runtime under proof | `c7a0aee3603fc2a1fc8fe34aa0f54bb81ee0e403` (unchanged before AND after — read-back `/version`) |
| Proof workflow run | [50626599259](https://github.com/mr3826/easymoderator/actions/runs/50626599259) (head `8f33e4de`, marker `m06-606762`, conclusion `failure` — honest) |
| PR gates | `PR Merge Gate` + `Security Scan` SUCCESS on exact head `bf9ce0bf`; squash-merged via protected path, no admin bypass |
| Deploy gate | `PRODUCTION_DEPLOY_ENABLED=false` (read-back before dispatch; untouched) |

## What was wrong (reproduced first, tests before code)

Run 50618446234 (receipt 08) passed `regenerate_attribute_facts` while the
checker (`m06-draft-lifecycle-proof.js` L134–152) only rejected
contradictions. With a VALID jeans product reference, both of these passed:

- bare refusal `আমি জানি না।` (asserts nothing), and
- `লাল ৩২ স্টকে আছে।` (no red variant was ever verified — the old
  `falseColorClaim` only hunted `কালো|black`).

Failing unit tests were added FIRST against the real exported
`evaluateRegeneratedFacts` AND the production runner path, using the mission
fixture (Blue/32 available, Black/34 available, Red/32 nonexistent) with the
expected product reference kept on EVERY negative example so each failure is
for the FACT reason, never the reference reason. 28 → 54 unit tests; both
false-pass shapes were observed red before the checker rewrite.

## What the strengthened proof does now

1. **Mode-aware expectations**: `evaluateRegeneratedFacts(draft, facts, ask)`
   with `{mode:'price'}` or `{mode:'color_for_size', size:'32'}`. Empty
   output, bare refusal, price-only answer to a color question, and
   deflections now fail `MISSING_PRICE` / `MISSING_COLOR_EVIDENCE` — status +
   refs alone can never satisfy; the answer must POSITIVELY state the asked
   fact on the customer-visible surface (text + product-card visible strings;
   ids/urls/timestamps excluded, so source references alone are insufficient).
2. **Color×size truth**: clause-local EN+BN color lexicon with size pairing
   verified against live per-size availability; a color may only be claimed
   positive for a size the shop actually stocks (Red/32, Black/32-when-only-
   Black/34, stale-stock all → `FALSE_COLOR_PROMISE`); honest negations stay
   allowed; correct card + contradictory text still fails.
3. **Value, not rounding**: amounts compared via `canonicalAmount`
   (`1290.00 ≡ ৳1,290` by value; `1290.50` never gains an integer alias).
4. **Shop-scoped live reader**: review shop resolved from THIS proof's
   conversation (authenticated context); `(shop_id, sku)` must match a UNIQUE
   product row; variant shop-ownership cross-verified; full columns read
   (`option_name/option_value/price/quantity/is_active` + product
   `allow_backorder/ai_color_primary`); canonical availability =
   active ∧ (stocked ∨ backorder). Anything unestablishable → legs UNVERIFIED.
5. **Truly unnamed follow-up**: the attribute inbound is now
   `৩২ সাইজে কোন রংটা স্টকে আছে?` — no "জিন্স", no SKU, no product name —
   and the leg asserts the replacement is a NEW draft row, `DRAFT_READY`,
   provider-null, not delivered (id-reuse or provider-id → hard fail).

Preserved untouched: the five lifecycle legs' contracts, cleanup-in-result
(ownership-before-delete, single awaited cleanup, residue blocking), planner
repair (FU-M06-01), T12–T17 parity suite, historical receipts 00–08.

## Offline controls (all as predicted)

- `src/scripts/__tests__/m06-draft-lifecycle-proof.test.js` — **54/54**:
  named-price must-pass (exact figure, valid range, Bangla digits/separators,
  card-only price) and must-fail (empty, bare refusal, unrelated card,
  missing price, incorrect price, correct-card+contradictory-text); size
  follow-up must-pass (real Blue/32 text, "Blue / 32" pairing, card evidence,
  true Black/34 extra) and must-fail (refusal, Red/32, price-only,
  generic deflection, Black/32-when-only-34, stale stock, different product,
  no-requested-fact, contradictory price in color mode) — each with its
  predicted reason code.
- Full `src/scripts/__tests__` lane — **100/100**.
- Parity T12–T17 on isolated containers (PG `127.0.0.1:55434` / Redis
  `127.0.0.1:56381`) — **27/27**.
- Incorrect product/price/color and stale-stock controls are OFFLINE ONLY per
  mission (the live catalog must never be manipulated for negatives).

## Single qualified production proof (after offline controls passed)

Seed workflow dispatch `8f33e4de` against verified runtime `c7a0aee3`
(`skip_ci20_battery=true`, `run_m06_proof=true`, existing synthetic-verification
authority; the seed step is idempotent over the synthetic review shop and
writes no real merchant data; no app deploy). Result — **FAIL, honest**:

```text
M06_PROOF PASS inbox_read
M06_PROOF PASS fixture_setup (marker redacted in logs)
M06_PROOF PASS regenerate_draft_ready
M06_PROOF PASS regenerate_product_facts      ← strengthened price check LIVE-GREEN
M06_PROOF FAIL regenerate_attribute_facts MISSING_COLOR_EVIDENCE
M06_PROOF PASS stale_approve_409_code
M06_PROOF PASS dismissal_persisted
M06_PROOF PASS takeover_held
M06_PROOF CLEANUP=OK messages=6 conversation=1 customer=1
M06_DRAFT_PROOF=FAIL  (legs=6, failed=regenerate_attribute_facts, unverified=none)
```

Cleanup verification: read-only prod query immediately after the run —
customers/conversations/messages matching the marker = **0 / 0 / 0** (zero
residue). Runtime `/version` after the run still `c7a0aee3…` (no deploy).

## Outcome per check

| Check | Offline | Live (c7a0aee3) | Verdict |
| --- | --- | --- | --- |
| Named price answer | must-pass + must-fail matrix green | PASS with POSITIVE evidence required (live text/card states the real ৳1,290) | **CLOSED LIVE** |
| Size follow-up (unnamed) | must-pass + must-fail matrix green | **FAIL — MISSING_COLOR_EVIDENCE** | **NOT closed live** |
| Five lifecycle legs | preserved, 54/54 + 100/100 | all PASS | preserved |
| Cleanup-in-result | preserved | CLEANUP=OK, zero residue read-back | preserved |

## Cause attribution for the live attribute FAIL

Not fixture, not checker wiring:
- **Fixture**: facts were fully established (shop-scoped unique product,
  5 stocked size variants, `ai_color_primary='Blue'` → size-32 eligible
  colors = {blue}); the leg EVALUATED rather than skipping.
- **Checker**: the response projection was verified in the deployed source
  (`mapMessage` → `projectMessageEvidence` → `projectPublicMessageMetadata`
  keeps `metadata.product_card` per the merchant inbox contract), so the leg
  evaluated exactly the text+card surface a merchant sees from the API; the
  offline matrix shows every supported positive spelling of "Blue/32 is in
  stock" passes.
- **Demonstrated application defect**: the regenerated answer to the truly
  unnamed `৩২ সাইজে কোন রংটা স্টকে আছে?` keeps the correct product context
  (references passed) but does NOT positively state the in-stock color on
  the customer-visible surface. The earlier "pass" of this leg was the false
  pass this mission set out to prove; with a faithful checker the live app
  answer is insufficient. This is an answer-quality defect (grounding exists
  in the catalog — the fact was available — the reply generation does not
  surface it for this phrasing), NOT a proof-harness artifact.

Caveat recorded honestly: the checker parses SUPPORTED fixture formats only
(EN+BN lexicon; text + product-card visible strings). An exotic phrasing
outside the lexicon could in principle be misread as missing evidence; the
exact wording of this run's failed draft is NOT re-inspectable afterwards —
the row was removed by the proof's own scoped cleanup, and re-running the
live proof to observe it is forbidden by the single-qualified-run /
no-ad-hoc-production-retry rule. This limitation is recorded, not papered
over.

Evidence-surface distinction: the proof asserts on the **API response payload
+ durable DB row** (the same projected metadata the merchant UI consumes).
**No browser-rendered preview assertion was made** in this run; browser-level
verification is NOT claimed.

## Final verdict

- The strengthened proof is merged and live-verifiable at main `8f33e4de`.
- The **named-price production answer check is closed** (positive-evidence,
  live-green).
- The **size follow-up production answer check is NOT closed**: the proof now
  fails HONESTLY against runtime `c7a0aee3` with
  `MISSING_COLOR_EVIDENCE`, identifying a demonstrated app answer-quality
  defect. Per mission rules **no app fix was deployed in this proof-only
  task**, and no second live dispatch was made (single qualified proof; no
  ad-hoc production retries).
- **M06 is therefore reported PARTIAL (not fully review-ready)** under the
  mission's own gate ("review-ready only if BOTH factual checks and the prior
  lifecycle checks pass"): lifecycle + price check + cleanup all pass live;
  the color-for-size live answer check is a demonstrated app defect awaiting
  a separate fix mission.
- No founder UAT, no founder acceptance, no PILOT_GO claimed here.
