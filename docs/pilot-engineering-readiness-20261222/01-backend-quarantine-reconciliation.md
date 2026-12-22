# Backend quarantine reconciliation — Mission Pilot Readiness (2026-12-22)

PR: #436 (`fix/pilot-backend-quarantine-20261222`, head `38ee1212`, base `f6c2df59` → updated with `3a6e5588`, merged as `96bed2be32103fd916e1fcd5a5fe6050ed9b0316`).

## Result

- Quarantine registry: before `2 entries / ceiling 2`; after **`0 entries / ceiling 0`** (`tests/quarantine.json`).
- Retired files: `EasyMod-backend/src/modules/ai/__tests__/chatbot-rag.test.js` (30 cases), `EasyMod-backend/tests/smart-payment-detection.test.js` (8 cases), plus dead Mocha runners `tests/payment-test-runner.js`, `tests/run-payment-tests.js`.
- `npm run test:quarantine` now runs `scripts/run-quarantine.js`: prints `0 quarantined` and exits 0 without invoking Jest when empty; for nonempty lists it runs the existing `jest.quarantine.config.js` and propagates Jest's exit code unchanged. No global `passWithNoTests`, no changed execution gates.
- Discovery script `scripts/check-test-discovery.js` is now injectable for synthetic verification and treats empty quarantine as allowed (not a disabled coverage suite); nonempty/orphan/duplicate/untracked/ceiling/undocumented/stale detection is preserved.
- Discovery counters on the staged/committed head: **606 tracked test files, 606 with exactly one home, 606 counted as coverage, 0 quarantined**; curated security 61/61; one "0 quarantined" report line. New tests are git-tracked (not staged-only exclusions); clean-checkout verification performed from the commit.

## Dangerous-path safety

The legacy payment suite contained `sequelize.sync({ force: true })` and required an unconfigured/legacy database; it was never executed during this mission. The old quarantine command was not run while that file remained; it was deleted atomically with its replacement, and the replacement integration suite runs only under `jest.integration.config.js` (`tests/integration/env.js` + `tests/helpers/disposable-database.js` guard, disposable database name containing `test`/`e2e`, dedicated disposable PostgreSQL/Redis). The integration suite was exercised locally only against a disposable Docker PostgreSQL/Redis (`easymod_pilot_it_test` on loopback 55432/56379) after migrations; no production/staging/developer data or secrets were used.

## Before → after case map — chatbot (30 cases)

| # | Retired case | Current owner / replacement | Disposition |
|---|---|---|---|
| 1 | GET /health returns 200 | Root handler `src/app.js:179`; current health/readiness contracts in `src/routes/__tests__/health-readiness-http.test.js` (`/health/live`, `/health/ready`, `/health/detailed`) | Mapped; root `/health` has no dedicated unit test (residual minor debt) |
| 2 | GET /health/live alive | `health-readiness-http.test.js` "liveness is independent of Redis and database state" | Existing coverage |
| 3 | FAQ answer source=faq, high confidence | `chatbot-retired-behavior.test.js` FAQ at/above threshold tests | Replaced |
| 4 | FAQ hit counter incremented | `chatbot-retired-behavior.test.js` boundary tests assert `incrementFaqHit` | Replaced |
| 5 | exact-match threshold 0.82 | Stale: live rule is `score >= 0.3 OR hitCount >= 2`; tested below/at/above/2-hit override | Retired expectation replaced |
| 6 | full LLM when RAG empty | `chatbot-retired-behavior.test.js` empty-knowledge test | Replaced |
| 7 | LLM failover first→second | Existing `gemini-first-routing.test.js` provider-chain failover + new FAQ-tier provider-failure fallback | Existing + new |
| 8 | RAG unavailable falls through to LLM | `chatbot-retired-behavior.test.js` RAG failure (`knowledgeFailed=true`, LLM called, no invented charges/prices) | Replaced |
| 9 | identical message cached | `chatbot-retired-behavior.test.js` tenant/reply-context cache replay tests | Replaced |
| 10 | missing shop_id → 400 | Old HTTP route unmounted (route-perimeter pinned); current exact shop scope in `chatbot-process-new-intent.migration.test.js` | Retired API |
| 11 | invalid platform → 400 | Old route retired; current channel/platform resolution in `ai-chatbot.routing.test.js`, `conversation-state.ingestion-meta-channel.test.js` | Retired API |
| 12 | message >4000 → 400 | Old route retired; legacy HTTP validation removed; no live 400 endpoint | Retired API (noted residual) |
| 13 | empty message no attachments → 400 | Old route retired; worker burst/image path in `burst-coalescer.test.js` | Retired API |
| 14 | supplied channel id into ingestion, no shop-wide fallback | `chatbot-process-new-intent.migration.test.js` exact scope; existing `ai-chatbot.routing.test.js` + `conversation-state.ingestion-meta-channel.test.js` | Replaced + existing |
| 15 | order keyword starts order session | `chatbot-process-new-intent.migration.test.js` order fallback exact tenant/channel/customer scope; existing `ai-chatbot-fallback-safety.test.js` D-P2-01 | Replaced + existing |
| 16 | active order session continued | Existing `order-flow.service.test.js` (`handleOrderFlow` active session; worker owns live flow) | Existing coverage |
| 17 | below threshold triggers clarification | Existing `confidence-gate.test.js`, `m06-controller-grounding-safety.test.js`, worker low-confidence hold tests | Existing coverage |
| 18 | Bangla greeting detected/routed | Existing `conversation-state-language.test.js` + `intent-router.test.js` Bengali tests + new regression | Existing + new |
| 19 | mixed Banglish handled | New `chatbot-bangla-variant-context.test.js`; existing `m05-inbox-excellence.test.js` corpus | Existing + new |
| 20 | POST /api/knowledge/faqs requires auth | `knowledge.auth-boundary.test.js` real authenticate 401 before write | Replaced |
| 21 | GET /api/knowledge/faqs requires auth | `knowledge.auth-boundary.test.js` 401 before FAQ read | Replaced |
| 22 | POST /api/knowledge/query requires auth | `knowledge.auth-boundary.test.js` 401 before RAG query | Replaced |
| 23 | buildSystemPrompt injects business info + FAQs | `chatbot-process-new-intent.migration.test.js` forwards knowledge/relevantFaqs/operating context; existing `build-system-prompt.test.js` | Replaced + existing |
| 24 | system prompt contains FAQ list | `chatbot-retired-behavior.test.js` asserts LLM receives FAQ context; existing `build-system-prompt.test.js` | Replaced + existing |
| 25 | product query injects live product data | Existing `intent-router.test.js` grounded catalog tests + new Bangla regression live price/variants | Existing + new |
| 26 | product response price/stock from DB not hallucinated | Existing `grounding-boundary.test.js` + new Bangla regression exact price/size checks | Existing + new |
| 27 | greeting does not inject product context | Existing `context-reference-integrity.test.js`/greeting tests | Existing coverage |
| 28 | product search DB failure falls back safely | Existing `grounding-boundary.test.js` retrieval-failure tests | Existing coverage |
| 29 | multiple matching products appear in context | Existing `intent-router.test.js` multi-product tests + new two-product ambiguity test lists both/asks which | Existing + new |
| 30 | product query hits stage-1 cache | Obsolete for verified-product LLM replies (`isCacheable` requires `productStatus=NONE && !knowledgeFound`); replacement cache isolation on cacheable FAQ path | Retired expectation replaced |

## Before → after case map — payments (8 cases)

| # | Retired case | Current owner / replacement | Disposition |
|---|---|---|---|
| 1 | COD only + skip payment step | `merchant-payment-scenarios.integration.test.js` COD-only (`['cod']`, reaches `COLLECTING_NOTES`, `payment_method=cod`) | Replaced |
| 2 | Complete COD order flow | Existing `commerce-journey.integration.test.js` real COD confirm → order unpaid; new test proves COD payment progression | Existing + new |
| 3 | Detect Self-MFS + COD options | New COD+self-MFS integration (`['cod','self-mfs']`, prompt lists both, no merchant claim) | Replaced |
| 4 | "all methods incl. bKash merchant + self-MFS" | Legacy `smart-payment-detection.service.js`/`bkash-merchant` deleted by redesign; new test proves `merchant_gateway` inert without `BKASH_ENABLED`/`live_certified` and distinct from self-MFS wallet; `payment-taxonomy.test.js` pins vocabulary | Retired API; replacement safety proven |
| 5 | Self-MFS selection + owner confirmation | New integration: selection creates no claim; claim intake unverified `payment_claimed`; real owner-confirmation route is only paid/confirmed transition | Replaced |
| 6 | payment method extraction from inputs | New integration: "বিকাশে পাঠাব" → self-mfs; "টাকা পাঠিয়েছি" → no gateway/claim; existing `order-session-standalone.steps.test.js` | Replaced + existing |
| 7 | shop with no payment configs | New integration: no config → documented `['cod']` fallback; disabled account ignored | Replaced |
| 8 | validate payment method availability | New integration: `paypal` refused (re-prompt, no `payment_method`), self-MFS without wallet → notes fallback, no silent substitution | Replaced |

## Bangla/Banglish regression added

Synthetic products with overlapping Colour/Size variants (jeans: Blue/Black, 32/40; shirt: White/Blue, M/40; other-tenant jeans with 333 price) exercise the exact sequence: "এই জিন্সটার দাম কত?" → "আর কী রঙ আছে?" → "সাইজ চল্লিশ আছে?" (unique selection stays selected), ambiguous two-product context asks which product (and colour referent clarification suppresses cards), explicit product switch ("shirt tar dam koto?") replaces context, and a simulated cross-tenant search leak never enters verified evidence/reply.

Observed residual edge (not fixed here; scope separation): an explicit Bangla-script "শার্টটার দাম কত?" does not replace a jeans context because `EXPLICIT_PRODUCT_REFERENCE` lacks `শার্ট` (Banglish `shirt` and English names switch correctly). No production behavior was changed for this coverage migration; owner decision needed before changing language regex policy.

## Verification summary

- New unit tests: `chatbot-process-new-intent.migration.test.js` (5), `chatbot-retired-behavior.test.js` (10), `chatbot-bangla-variant-context.test.js` (4), `knowledge.auth-boundary.test.js` (3) = **22 new unit tests**; discovery suite **37 tests** (incl. 11 new synthetic/runner tests).
- Local full backend unit suite (`npx jest --coverage=false --forceExit --maxWorkers=2`): **540/540 suites passed; 7955 passed, 2 pre-existing skipped, 7957 total** (316.891 s).
- New integration tests: `merchant-payment-scenarios.integration.test.js` — **5 tests**, locally passed on disposable Docker PostgreSQL/Redis after migrations (all external provider calls absent; synthetic credentials only; disposable container/network torn down after).
- Local `npm run test:quarantine` = `0 quarantined` exit 0; `jest --config jest.quarantine.config.js --listTests` = zero files.
- Hosted PR #436 checks observed on head `41b54357`: `Quality fast` pass (4m17s), `Backend integration (PostgreSQL + Redis)` pass (4m43s), `Meta-shaped E2E` pass (2m44s), `Security Scan` pass, plus isolation/secret scan/dependency audit. Post-merge main verification and quarantine-step "0 quarantined" log evidence are recorded in the main pilot receipt.
