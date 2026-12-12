# M09 — Founder UAT Script (founder-owned, authenticated, real device)

Engineering verified everything observable without a human credential. These journeys
require the founder's authenticated session on the review account and remain **open**
after the window — they gate business acceptance, never the deployment verdict.
Pilot flags stay OFF per shop; run U1 against the review shop with the flag ON only when
the founder chooses (activation posture unchanged — engineering does not flip flags).

## U1 — Flag-ON merchant journey (opportunity → order → outcome)
1. Enable `customer_intelligence` for the review shop via admin path (founder decision).
2. Create the lead: message the connected page with purchase intent, go quiet ~35 min.
3. Inbox → opportunity appears (HIGH, signals WITHOUT message text leaking into the UI).
4. Manually reply / place the order through the normal flow (ADR-0008: the suggested
   action is a link, not an auto-send).
5. Opportunities page → summary shows the conversion; **converted_outcomes.delivered**
   moves only when the order actually delivers — check after a real or provider-marked
   delivery.
6. Cancel a dispatched synthetic order → summary counts **cancelled**, never **returned**
   (this is the A4-G2-10 closure seen through the merchant's own eyes).

## U2 — Flag-OFF posture (default production reality)
1. Any shop without the flag: `/customer-intelligence` surfaces absent; API answers
   409 `FEATURE_DISABLED` on routes, `/status` still answers `false`.
2. Verify the mission changed nothing observable for flag-off shops.

## U3 — Mobile / real device
Customer 360 + Opportunities pages on a real phone (not emulation): tap targets, Bangla
numerals, loading states. (App-wide first-paint work is tracked separately as
`docs/storefront-excellence-v1/08-followup-tasks.md` FU-M12-2 — out of M09.)

## Not UAT blockers, founder-owned decisions unchanged from before
- SF-19 pool sizing (FU-M12-1), A4-G2-43 partial-return commercial semantics (ADR-0011),
  products-side Option-A acceptance, Meta live-send validation items.
- `PILOT_GO` requires U1–U3 plus prior mission acceptance items; M09 adds none.
