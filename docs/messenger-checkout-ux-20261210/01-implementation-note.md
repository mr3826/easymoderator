# Messenger Checkout & Product Interaction Improvements — Implementation Note

Date: 2026-12-10 · Branch: `feat/messenger-checkout-ux-20261210` · Base: `eaaa4e9c` (= origin/main, identical to the founder mission's inspected baseline)
PR: focused backend PR for founder UAT — **not merged, not deployed** (founder owns the release decision).

## 1. SHAs, findings, root causes, evidence classes

- Base/tested SHA: `eaaa4e9c` (mission baseline revalidated 2026-12-10: `origin/main` head matched exactly; exploration worktree diffs confirmed the mission's cited files are byte-identical between `c32146ce` and `eaaa4e9c`).
- Every production finding below is **code inference reproduced by automated tests** (unit on the real modules; integration on disposable Postgres/Redis with only external HTTP boundaries mocked). **No live Messenger verification was performed** — the production flag `interaction_choices` stays OFF and no real pilot shop was touched (mission §1). Live/device evidence rows in the matrix are NOT_RUN by design.

Findings (all CONFIRMED, fixed here unless noted):

| # | Finding | Root cause (file) | Class |
|---|---|---|---|
| F1 | ADD_MORE forces typing "শেষ"/"done"; no "add another" action; labels vague | `interaction.contract.js` registry + prompts in `order-session-standalone.service.js` (buildAddMorePrompt) | Confirmed defect / UX |
| F2 | Bare "না" at COLLECTING_NAME is STORED as the customer's name | `order-session-standalone.service.js` name guard checks only BARE_CONFIRMATIONS | Confirmed defect |
| F3 | "ক্যানসেল করবেন না" matches no negation rule → reaches the field machine | `ai/intent/stage2-rules.js` isNegatedCancel/isNegatedMutation lack the Bangla-script loanword | Confirmed defect |
| F4 | "না, ২টা না, একটা" → quantity 2 (first number wins) | `extractQuantity` first-match semantics | Confirmed defect |
| F5 | A delivered Confirm tap can commit a cart edited after approval when price/stock don't move | `confirmed_summary_hash` written only inside a confirm attempt; cart writes never clear it | Confirmed defect (invariant 4/5) |
| F6 | Text+QR ACK + card body failure ⇒ chips visible but row stays GENERATED; every tap rejected | worker marks SENT only after the whole multi-body send | Confirmed defect |
| F7 | Typed digits 10–13 never reach `findNumberedLivePayload` (1–13) | worker gate regex `/^[1-9]$/` | Confirmed defect |
| F8 | Detail button hardcoded English "View details" while every other card string is language-aware | `MetaMessengerProvider.js` | UX improvement |
| F9 | Resume after an informational question/handover never re-presents choices; resume-chip tap on an ACTIVE question-deferred session answers "your order is no longer active" (false — it is active) | worker authoring keyed only to continue/started; `resumeSession` flips SUSPENDED only | Confirmed defect |
| F10 | Typed bare digits were hijacked by live NON-picker rows (a stale CHECKOUT_RESUME row swallowed the quantity answer "1") | `findNumberedLivePayload` accepted any live row outside COLLECTING_* versions | Confirmed defect (reproduced end-to-end in J10) |
| F11 | Older contract `docs/pilot-plus-v1/03` §4.4/DEC-D2 ("no buttons/postback") contradicts shipped code | code evolved (postback ingress, card web_url buttons) behind the flag | Documentation conflict — annotated as superseded, not rewritten |
| — | Product continuity, images, handover/escalation, observability (mission §7) | traced; existing question-shape protection, suspend/resume fences, handover records, grounding evidence + lifecycle logs found **already satisfactory**; no changes (see §4 reused capabilities) | Already satisfactory |
| — | n8n G0–G3 / Make Zones 1/5/8/9 audits; "contextual-commerce §6/§9", "founder mission 2026-12-09" documents cited by code comments | **absent from the repository** — provenance unavailable; findings here stand on code evidence only, nothing invented | Unverified (provenance gap) |

## 2. Frozen state/action contract (interaction/1.0.0 → 1.1.0, additive)

Migration note: persisted rows keep their authoring-time `options[]`; membership is validated against the row; op keys are stable, so deployed SENT rows stay resolvable. No schema change, no data migration. `checkout.add_more` appears only on newly authored proposals.

### CHECKOUT_DECISION at ADD_MORE (incomplete checkout, `confirmEligible:false`, bound ACTIVE session)

| Label bn / en | Operation | Eligibility at dispatch | Result | Typed fallback |
|---|---|---|---|---|
| চেকআউট করুন / Checkout | `checkout.continue` | re-checks `current_step === 'ADD_MORE'` | `processStep('done')` → COLLECTING_NAME; never commits | শেষ / done / না (DONE set) |
| আরও পণ্য যোগ করুন / Add another product | `checkout.add_more` (new) | same ADD_MORE re-check | `processStep('add')` → ADDING_PRODUCT, cart retained | add / আরো / হ্যাঁ (bare-add) |
| পরিবর্তন / Change something | `checkout.continue`… (existing `checkout.change`) | bound session | prompt only | typed edit → detectCartEdit |
| বাতিল করুন / Cancel checkout | `checkout.cancel` | bound session | **gated** cancelSession → CANCELLED (preorder only, never a committed order) | বাতিল |

Never rendered at ADD_MORE: `checkout.confirm`, `checkout.review` (no verified summary). Wrong-step taps: existing honest no-op copy, zero mutation.

### CHECKOUT_DECISION at ORDER_SUMMARY (`confirmEligible:true`) — legacy four, confirm label amended

| Label bn / en | Operation | Eligibility | Result | Fallback |
|---|---|---|---|---|
| আবার দেখুন / Review order | `checkout.review` | bound session | read-only summary | honest copy if gone |
| পরিবর্তন / Change something | `checkout.change` | bound session | prompt only | typed edit |
| বাতিল করুন / Cancel checkout | `checkout.cancel` | bound session | gated cancel | honest failure copy |
| অর্ডার নিশ্চিত করুন / Confirm order | `checkout.confirm` | ACTIVE + `bound_context_version == step:confirmed_summary_hash` (hash now cleared on EVERY cart write) | full revalidation + Action Gate + idempotent create — exactly one order | typed YES/হ্যাঁ |

**Amended semantics (all states):** a bare typed digit consults ONLY live PRODUCT_SELECTION rows (the numbered picker); decision/resume/support chips are unnumbered buttons, so digits are real field answers. Range 1–13. Corrections ("X না, Y") resolve before generic yes/no. Bare "না"/negations/control words are never stored as name and get one neutral clarification at the summary (never auto-cancel). A successful resume (typed or tap) at ADD_MORE/ORDER_SUMMARY re-authors the state-appropriate chips; the "pick an option below" line is appended ONLY when a row was actually authored and will be sent.

### Before/after customer journeys (bn)

1. **Add-another:** Before: "আর কিছু? …না লাগলে 'শেষ' লিখুন" → customer types না/শেষ, or can't add without naming. After: chips [চেকআউট করুন · আরও পণ্য যোগ করুন · পরিবর্তন · বাতিল করুন] + one appended line "অথবা নিচের অপশন থেকে বেছে নিন।"; tapping যোগ keeps the cart (J10 integration verifies lines `[2,1]` survive). Typing শেষ/না still works (flag OFF unchanged).
2. **Quantity correction:** Before: "না, ২টা না, একটা" → cart 2. After: cart 1 (last-value-wins); ambiguous cases still clarify.
3. **Negated control:** Before: "না" at name step stored as name; "ক্যানসেল করবেন না" captured as data. After: name re-asked; bridge answers "অর্ডারটি বাতিল … হয়নি" honestly; "এখনই অর্ডার করবেন না" joins the (gated) negated-purchase family — never an order.
4. **Stale approval:** Before: same-price setqty tap could confirm an unapproved cart. After: hash cleared → old chip → INTERACTION_STALE_CONTEXT honest copy; fresh chip confirms (pilotplus-v1 integration).
5. **Partial send:** Before: visible chips rejected "option no longer active". After: delivered chips stay tappable; message still finalizes FAILED with component evidence.
6. **Resume re-presentation:** Before: after "ডেলিভারি চার্জ কত?" interruption, resume left no chips. After: resume restores ADD_MORE honestly and re-presents the four chips (J10).
7. **Card/detail label:** discovery/single/carousel unchanged except button label বিস্তারিত দেখুন on bn cards; image-less cards still ship no button; all URL authorities unchanged.

## 3. Changed files / contracts

- `modules/interactions/interaction.contract.js` — op `checkout.add_more`, titles, `KIND_OPERATIONS` order, render rule, CONTRACT_VERSION 1.1.0.
- `modules/interactions/interactions.service.js` — add_more dispatch; digit equivalence restricted to PRODUCT_SELECTION; resume metas (+session_id); resumeAwaitingStep fallback.
- `modules/order/order-session-standalone.service.js` — control-word guard, neutral summary reply, detectQuantityCorrection + hooks in COLLECTING_QUANTITY/detectCartEdit, invalidateSummaryApproval on every cart write, resumeAwaitingStep.
- `modules/ai/intent/stage2-rules.js` — RULESET_VERSION 1.2.0; loanword/honorific negations.
- `modules/conversation/order-flow.service.js` — resumed meta carries session_id.
- `modules/conversation/conversation.controller.js` — approve leg carries detail_label with the same authority.
- `jobs/message-worker.js` — resume re-authoring, option line, digit range 1–13, markSent-on-partial.
- `modules/channel-providers/providers/MetaMessengerProvider.js` — carriesQuickReplies component marker, localized button title with fallback.
- `modules/ai/product-experience/product-presentation.js` — detail_label emission.
- Tests: `interaction.contract.test.js`, `interactions.service.test.js`, `order-session-standalone.steps.test.js`, `intent-stage2-rules.test.js`, `order-flow.service.test.js`, `message-worker.reply-mode.test.js`, `MetaMessengerProvider.test.js`, `product-presentation.contract.test.js`, `conversation.draft-approve-surface.test.js`, `commerce-journey.integration.test.js` (J10 extended), `pilotplus-v1.integration.test.js` (stale-edit spine).
- Docs: this note + supersession annotation in `docs/pilot-plus-v1/03-architecture-and-interaction-contracts.md`.

Reused capabilities (nothing re-implemented): `p1:` zero-authority payloads + resolver scope/expiry/CAS/version fences; Action Gate + `authorizeSessionMutation` W2/W3 clamps; `deriveCreateOrderIdempotencyKey`/`findOrderByIdempotencyKey`; supersession + stranded-EXECUTING reclaim; flag re-read at dispatch; card/image/URL wire checks; postback ingress; question-shape protection; handover records.

Deferred / rejected (with reasons): zone/payment quick-reply chips (new proposal kinds; free-text lists already work — follow-up, medium effort, low risk); `product.info`/`variant.info` authoring (dispatch exists, UI value unproven); `textFallback` consumption (no production call site renders it); attachment-only+QR loss (no production path authors attachment-only with a proposal — verified worker always sends text/card); positive Bangla-script cancel vocabulary ("ক্যানসেল করুন" as a command — needs founder language-QA per PENDING_BANGLA_LANGUAGE_QA_LITERALS rule); Meta subscription changes (forbidden here; postbacks ride existing opportunistic probe); API version bump (v22.0 unchanged); intent-router/memory/cart/vision/analytics redesigns (mission §4 deferred).

### Whole-branch review (independent reviewer, most capable model)

Verdict: **APPROVE_WITH_FINDINGS** — no Critical; all frozen safety invariants (zero-authority payloads, tenant/scope fences, exactly-once CAS, one-order idempotency, hash invalidation, no resurrection, flag-OFF byte-identity, caps, no new REST surface, no PII in logs) verified against source. Findings 1–3 fixed in commit `ae9c811a` (danda-safe correction parser; danda-safe negation boundaries; current-step digit guard incl. product-bound discovery offers), each with RED→GREEN tests. Minors accepted as rulings (below), not fixed:

- Option line is appended at authoring time; a (rare) quick-reply RENDER failure after successful creation would leave the line mentioning chips that then fall back to plain text. Guarding post-render would reorder the send pipeline; the fallback remains usable (chips degrade to text, the line is advisory). Founder-visible.
- `resumeAwaitingStep` replaces the step_data snapshot conditioned on ACTIVE status — mirrors the machine's existing read-modify-write pattern (`markAwaitingResume`, `handleCurrentStep`); no row lock exists anywhere in this layer. Narrow race, inherited, not novel.
- Reviewer declined-to-judge list (retained as rulings): "না ২টা" stays on the legacy first-match path (plan-pinned); positive ক্যানসেল vocabulary deferred to language-QA; rate-limit partial-ACK keeps row GENERATED until retry (unchanged retry semantics); PROVIDER_NO_SEND component attach is defensive-only (Meta provider throws per-body); NFC/NFD danda family-wide pre-existing; `customerConfirmationValid` tautology pre-existing (resolver version fence is the backstop); confirm dispatch has no separate step re-check (mirrors typed confirm; version fence + revalidation guard).

## 4. Verification matrix

Commands (EasyMod-backend unless noted): focused jest per area; full lanes `npm run test:backend`, `npm run test:backend:integration:docker`, `npm run test:backend:meta:e2e:docker`, `npm run test:security --workspace=easymod-backend`, `node scripts/pr-docs-check.js`. All rows below on tested commits `eaaa4e9c..61a0428a`; integration rows on the disposable docker stack (real Postgres/Redis, only Graph HTTP mocked).

| Mission §9 scenario | Evidence | Result |
|---|---|---|
| First product → checkout tap | J10 (commerce-journey.integration) Turn 6 | PASS (db-integration) |
| Add another → product → checkout; both lines | J10 Turns 4–6 (`[2,1]` cart) | PASS |
| Edit cart → resume with fresh choices | J10 Turn 3b resume re-presentation; steps suite edits | PASS |
| Verified summary → confirm; duplicate/concurrent delivery | pilotplus-v1 double-delivery exactly-once; J5 typed confirm | PASS |
| Cancel before commit; committed order untouched | J10 Turn 10 cancel spine; cancelSession gated paths | PASS |
| bn/en/Banglish; state-specific "না" | steps suite (23-name matrix), stage2 matrix, J10 multilingual | PASS |
| Quantity correction; negated confirm/cancel | steps + detectCartEdit cases; intent-stage2 matrix | PASS |
| Control text never stored as field; genuine names pass | steps suite incl. Noor/Nahid/নাফিসা/Nayi Noor | PASS |
| Flag off/on; null/error proposals; expired/consumed choices | reply-mode byte-identity tests; interactions.service matrix; J10 | PASS |
| Wrong shop/customer/channel; forged option; malformed payload | interactions unit AC-scope tests + contract parsePayload rejections (re-run green) | PASS |
| Cart/price/stock change after summary; same-step edit stale | pilotplus-v1 new stale-edit spine | PASS |
| Takeover/reply-mode/mutations-off/emergency stop | message-worker action-gate + emergency-stop suites | PASS |
| Provider serialization; inbound quick replies; postbacks | MetaMessengerProvider + webhook durability suites | PASS (mocked provider; contract shapes real) |
| Text+cards sequencing; missing image/link; partial send | provider component test + reply-mode T8 tests | PASS |
| Commit then send failure (no order loss/false claim) | post-create-receipt suite (unchanged, re-run) | PASS |
| Multi-turn product reference; question interruption | J10 Turns 3/3b + existing contextual suites | PASS |
| Real Messenger rendering on device; live pilot shop config | requires founder device + a real page | **NOT_RUN (UAT)** |
| Full CI lanes | see §5 as completed | pending final run below |

## 5. Configuration, rollback, founder decisions

- **Flag:** `interaction_choices` remains default **OFF** (pilot-features.service.js:28). Enabling it per shop is a founder decision (SUPER_ADMIN write; per-shop kill switch; dispatch re-reads it so rollback is immediate and complete — in-flight rows stop executing).
- **Rollback:** revert is clean (no migrations, no schema, no persisted-shape breaks — old SENT rows resolve under stable op keys). Or flip the flag off per shop.
- **Founder decisions:** (1) per-shop enablement; (2) honorific negated purchase ("এখনই অর্ডার করবেন না") now routes into the existing gated cancel family — intentional, pinned; (3) partial-send copy: no extra customer-facing message is sent when a later body fails (delivered text remains authoritative) — decide whether HITL follow-up copy is wanted; (4) Bangla QA review of new literals (নিচের অপশন…, অথবা line, control-word set) per repo convention.
- **Meta docs (mission §6):** quick replies ≤13/20/1000 and `message.quick_reply.payload` shape are already what the code enforces (provider drop-guard + registry). The generic-templates page remained unreachable during planning; the shipped wire shape (elements ≤10, image required for buttons — honored by the existing image-less fallback) needs a live-page spot check during UAT. Graph v22.0 unchanged.

## 6. Founder UAT script (live)

1. Enable `interaction_choices` for one pilot shop; from a real Page send: product question → order intent.
2. At "আর কিছু?" verify chips exactly [চেকআউট করুন · আরও পণ্য যোগ করুন · পরিবর্তন · বাতিল করুন] + option line; tap Add-another, add a second line, checkout.
3. Interrupt with "ডেলিভারি চার্জ কত?", tap অর্ডার চালান → chips re-presented, cart intact.
4. At summary type "না" → neutral clarification (no order); type "না, ২টা না, একটা" → quantity 1; tap পরিবর্তন flow.
5. After a material change (edit merchant price), tap an OLD confirm chip → honest stale copy; new chip → one order, correct totals.
6. Send "ক্যানসেল করবেন না" mid-checkout → "not cancelled" reply; verify name/address never became control text in Inbox.
7. If any card lacks an image: no button ships; bn cards show বিস্তারিত দেখুন linking to the storefront product.
