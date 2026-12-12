# M12 — Founder / Live UAT Script (Deliverable F)

Run against the deployed paired BE/FE on the review shop `ea7f0b95` / slug `easystyle` (synthetic data only). Each step states the expected honest outcome.

## A. Merchant workspace
1. Sign in as the review-shop owner. **Expect:** a "Storefront" entry in the workspace rail (entitled pilot shop). On a non-pilot shop, **expect no entry** (hidden, not "off").
2. Open `/storefront`. **Expect:** readiness strip (page created / published / products ready / link works / Messenger), live-sale bar, profile, delivery, picker, publish, analytics.
3. Copy the shopping link. **Expect:** the URL uses the PERSISTED slug. Edit the slug field WITHOUT saving, copy again → still the persisted slug (SF-08).
4. While published, change the slug and Save. **Expect:** a confirmation dialog warning that shared links break; Cancel keeps the old slug; confirm persists.
5. Upload a logo. **Expect:** image uploads via the existing product-image path; Save profile applies it.
6. Picker: search, select-all/none, move a product up/down, Save. **Expect:** order persists (position = array order); reload shows the same order.
7. Analytics: switch window 7/30/90. **Expect:** the summary reports the actual window; the campaign table lists per-campaign orders + delivered revenue (delivered only).
8. Preview. **Expect:** a preview of your current draft selections (unsaved edits included), labeled as not the live page.

## B. Buyer journey (public, no auth)
9. Open `/store/easystyle`. **Expect:** Bangla/English catalog, honest stock (sold-out variants disabled, unknown stock not faked).
10. Add a variant to cart, enter name/phone/district/area/address, consent. **Expect:** a server-quoted total appears.
11. Phone formats: try `+8801XXXXXXXXX`, `8801…`, and Bangla digits `০১৭…`. **Expect:** all normalize to canonical `01XXXXXXXXX` on blur/submit; an invalid number shows an honest error.
12. Place a COD order. **Expect:** committed order summary from the SERVER (not the client price), a durable receipt link, cart cleared. No online payment / courier claim.
13. **Repeat purchase:** place the SAME cart again with a fresh session. **Expect:** a DISTINCT receipt link resolving to the NEW order (SF-01 — the old bug returned the first order's link).
14. **Lost-response recovery:** start checkout, reload mid-flight. **Expect:** the committed order is recovered (same order number + receipt), NOT a duplicate (SF-03).
15. **Price drift:** (simulate via lab) change a price after quote, submit. **Expect:** 409 → updated total shown → explicit reconfirm required; never a silent charge.
16. Messenger handoff: "Message seller" → copy. **Expect:** real selections copied; opens m.me; "paste and send" guidance (never claims a send). If clipboard fails, **expect** a manual-copy fallback and NO copied metric.
17. Stale cart: (simulate) remove a product from the storefront, reload with it in cart. **Expect:** a "no longer available" row + remove; it is excluded from checkout.

## C. Receipt
18. Open the receipt link. **Expect:** Bangla product names + variant labels render (SF-17), order number, COD/unpaid status, store title. No buyer PII beyond what the order shows.
19. Open a LEGACY `easystyle` receipt (pre-M12 order). **Expect:** it still resolves (hash lookup), proving backward compatibility.

## D. Inbox handoff (Journey C)
20. Open a conversation in Inbox. **Expect:** a "Shopping link" button (entitled shop). Click → a ctx link with expiry; copy works. Sending it to the buyer and opening it restores conversation context only when the buyer enters the SAME phone.

## E. Safety / isolation
21. Try another shop's slug with a known checkout key / receipt token. **Expect:** 404 / not found — never cross-tenant leakage.
22. Unpublish the storefront. **Expect:** public page degrades to a calm unavailable message; existing receipts still resolve; nav/manager reflect unpublished.
23. Suspend the shop, then attempt checkout. **Expect:** 409 SHOP_SUSPENDED at commit; no order created.

## Sign-off
Record pass/fail per step + the deployed commit SHA + migration receipt. Any failure → halt promotion, forward-fix or rollback per `04-founder-deployment-pack.md`.