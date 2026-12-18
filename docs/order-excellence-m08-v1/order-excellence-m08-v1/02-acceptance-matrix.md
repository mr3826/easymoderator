# M08 — 02 Acceptance Matrix

Branch `feat/order-excellence-m08-20261215` @ base `dff31f3e`. Evidence classes:
**UT** = backend jest unit, **IT** = docker PostgreSQL integration
(`order-excellence.integration.test.js`, 13/13), **FE** = frontend vitest,
**E2E** = repo Playwright mock-only, **MOB** = mobile jest, **TSC** = typecheck,
**MIG** = migration tests + live `npm run migrate` on disposable PG16.

| ORD | Acceptance | Evidence | Result |
|---|---|---|---|
| ORD-01 | Variant required when concrete variants exist on every creation path; variant-bound last-unit oversell impossible | UT (validator/service pins incl. new ProductVariant mocks); IT #3/#4 (refusal + concurrent last-unit 201/409, variant row moved, product row untouched); IT #12 provenance snapshot | PASS |
| ORD-02 | Cancel/return/RTO restore exactly the recorded deductions, once | IT #6 (cancel restore-once, double cancel no-move), IT #7 (receive restores once, repeat no-op), UT returns suite (51 tests), UT webhook restore pins (called once on returned; never on partial) | PASS |
| ORD-03 | confirm is atomic+locked, accepts draft\|pending, replay-safe; no invalid states writable | IT #5 (concurrent confirm → one invoice), UT confirm suite (replay/409/404/pending), finalizeOrder removed (UT absence), vocab module single authority (UT money/phone/vocab suites) | PASS |
| ORD-04 | Invoice in-tx (never lost); email/courier failures durably audited post-commit | IT #5 invoice count; UT `ORDER_CONFIRM_EFFECT_FAILED` audit path; latent NOT NULL invoice bug found+fixed (MIG 20261216_001 + IT #5 green = invoice actually persists) | PASS |
| ORD-05 | Poisha-exact totals, honest guards | UT money.util (0.1+0.2, half-up, guards); IT #1 (30.6 exact persisted), IT #2 (discount>total → 400) | PASS |
| ORD-06 | Idempotency never lies | UT mobile replay (NX gates removed, state-verified); IT #13 (bulk batch replay → same order id, no duplicates); existing core payload-hash replay IT unchanged | PASS |
| ORD-07 | Deduction provenance recorded and consumed | IT #3 metadata.inventory_deductions present; restore paths consume facts (IT #6/#7) | PASS |
| ORD-08 | Stock-cache invalidation strictly post-commit on create/cancel/return/webhook | Code: deferInto sinks + post-commit fire (create/cancel/return/webhook); legacy in-call kept only for callers without sinks; UT invalidation-order pins via mocked setImmediate removal | PASS |
| ORD-09 | Search finds snapshot/unlinked orders incl. BD phone spellings | IT #9 (+88 stored, 017 typed → found; name found; meta.total honest), UT worklist search-shape pin | PASS |
| ORD-10 | Quote/commit TOCTOU closed (M12 — pin only); bare predicate price claims grounded | UT grounding gate (predicate branch + phone-run exclusion + full hardening suite), existing storefront drift IT unchanged | PASS |
| ORD-11 | Mobile manual order: address persists, variant passes, catalog-backed picker, vocab parity | UT mobile contract pins (delivery_address), MOB ManualOrderScreen suite (picker, variant flow, payload product_id), IT D1 co-deploy via #379 | PASS |
| ORD-12 | Bulk: validated, bounded, per-row idempotent | UT controller bounded workers + `bulk:<batch>:<idx>` keys, IT #13 (validator reject-all, 207 summary, replay stability) | PASS |
| ORD-13 | Paid-at-create authority; no env auth bypass; auto-order cap enforced | IT #10 (staff 403 / owner-no-evidence 403 / owner+evidence 201), UT createOrderInternal testAuthority lane (implicit bypass gone; 403 otherwise), UT action-gate 18-check contract + cap fail-closed | PASS |
| ORD-14 | One returns lifecycle; approve≠receive; scoped; owner-gated | IT #7/#8 (full lifecycle + member 403 + list from rows), UT returns suite (state machine, no-restock-on-approve, marker survives mirror) | PASS |
| ORD-15 | Usage reserved in-tx; no lost updates | UT order.service (reservation path), IT creates all reserve in-tx (13/13 with usage present/absent both green) | PASS |
| ORD-16 | Server export: filter parity, cap, formula escaping | IT #12 (escaping `'`= prefix), E2E export download via /api/order/export, FE UT domain | PASS |
| ORD-17 | Amendments reconcile stock/totals; gated; audited | IT #11 (quantity PATCH refused, amend 4→2 restores 2, totals 200−50=150, activity shows amendment), E2E amendment editor round-trip | PASS |
| ORD-18 | Workspace truth: server pagination + honest total, chip bn numerals, variant snapshot, dead modal removed | E2E 5/5 workspace spec (47-results honesty, ৪৭ under bn, variant label, panel flows), FE guardrails 7/7 + order-management 18/18, FE full vitest | PASS |
| ORD-19 | conversation_id provenance + activity endpoint | MIG 20261215_002 (backfill join verified on PG), UT activity merge, IT #11 activity feed, E2E detail activity render | PASS |
| ORD-20 | CI outcome classification unchanged | UT customer-intelligence suites green unmodified (order-outcome re-export identity pin) | PASS |
| ORD-21 | Returned/RTO visibility + stock truth | IT #7, UT webhook suite (restore-once pins, partial never restores) | PASS |
| ORD-22 | Provenance-backed confidence | order-confidence IT unchanged + conversation_id column available to CI joins | PASS |
| ORD-23 | Acceptance battery | BE UT 516 suites/7521 tests; IT 13/13 docker PG; FE vitest (see 05); E2E 30/30 orders specs; MOB 12/12 orders; TSC: FE no new errors, MOB 0 | PASS |
| ORD-24 | Deploy + runtime verification | Phase D/E — see 05/06 (pending at time of this matrix revision) | PENDING |

## Deviations from plan (recorded honestly)

- **D11/D19/E-1/E-2 evidence was stale** (planning read a Dec-9 tree): M12 #382 had
  already closed quote/commit TOCTOU and made handoff-ref atomic; order-flow false-incident
  copy was already remediated. Dispositions: PIN / LIMIT / REVERIFY→closed.
- **D19 scope narrowed** to the invoice/email silent-loss half (fixed durably); the ref-race
  half is closed by M12's atomic increment.
- **ORD-18 bulk confirm/dispatch**: the current workspace has no bulk-action toolbar
  (removed by the earlier worklist redesign the plan's evidence predated); per-row
  eligibility + honest errors are covered by the confirm/dispatch paths themselves
  (IT #5, courier claim gates). Not re-added speculatively.
- **Latent production bug found during IT** (not in the plan): `invoices.subscription_id`
  NOT NULL silently killed every order-confirm invoice since schema creation — the old
  swallow made it invisible. Fixed via entity + migration 20261216_001; IT #5 is the proof.
- **ORD-15 tolerance**: shops without a subscription ledger keep creating orders (legacy
  parity, logged), while limit rejections now genuinely roll back — the plan's fail-closed
  intent applies where a ledger exists.
