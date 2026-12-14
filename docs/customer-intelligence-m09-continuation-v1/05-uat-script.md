# M09 Continuation — Founder UAT script (flag-ON, production review shop)

Engineering-verified ≠ founder-accepted. These journeys are FOUNDER-owned and
must be walked with the pilot flag ON on the review shop before any `PILOT_GO`
thought. Every figure shown here carries its definition in-product — read it,
don't memorize ours.

Preconditions: activation done (flag ON, audit row present), the seeded review
shop with its fixtures (orders `ci20-*` marked synthetic where applicable).

## U1 — Segments (CI-06)
1. `/customers` → the six chips render; hover each → the SERVER definition
   appears as the tooltip (no client-side text).
2. Click each chip: URL gains `?segment=…`; the list reloads; the disclosure
   line under the chips states the definition (+ lower-bound sentence when the
   2000-scan truncates). Open a detail from a filtered list → works normally.
3. `?segment=repeat_buyer` shared/bookmarked from another tab → lands
   pre-filtered.
4. Cross-check one member: open the customer detail, count delivered orders
   from the orders table — must agree with the chip membership (same
   classifier, one authority).
5. Returned-before must include a customer whose later orders were delivered —
   segment independence visible.

## U2 — Insights (CI-02/13/14)
1. `/customers` → Insights tab (or `?tab=insights`). Window selector
   7/30/90/180 → both panels refetch.
2. Lead outcomes: conversion rate shows **Unavailable** while nothing resolved
   (never 0%). After a decision appears (synthetic or real), the % appears
   with the `x of y decided` note.
3. When `converted_outcomes` truncates, every outcome count shows `+` and the
   warning line names the scanned order count.
4. Demand table: three column groups visible (Asked/Views·Carts/Ordered·
   Delivered). Hover each header → server definition. Variant column shows
   only recorded variants; unrecorded stay on the product line. Deleted
   products show name + `deleted` chip and keep counts.
5. Read the variant-questions line: shop-level, explicitly NOT linked to
   products. Confirm the note reads right against your expectations.
6. No number anywhere claims revenue — flag anything that reads like one.

## U3 — Opportunity workspace (CI-08)
1. Sales opportunities tab: filters (Status incl. History, Strength, Order) — Order caption
   shows the server sort_definition; switching to Newest reorders.
2. Live card shows the expiry chip (relative) with absolute in tooltip, and
   the contactability window chip (open/closed/opted-out).
3. Mark contacted → badge persists after refresh (ACTIONED), the acting user
   id recorded (check via API if curious; UI deliberately shows no names).
4. Dismiss with a reason → row leaves the open list; History shows it with the
   resolution line. Insights dismiss-reasons counts update.
5. Expiry: nothing actionable should silently vanish — a row past
   `expires_at` disappears after the next sweep with status EXPIRED in
   History.

## U4 — Detail honesty (CI-10)
1. A phone-associated order whose number is shared shows the **Shared
   number** chip (amber) + tooltip; the timeline event repeats it.
2. A delivered order whose delivered time was derived (no `delivered_at`)
   shows the approximate suffix on both the last-delivery stat and the
   timeline event.
3. Directly-linked orders show NO ambiguity chip (absence is meaningful).

## U5 — Dashboard + shell (CI-17/18)
1. Flag ON: Business health shows the fifth tile "Lead follow-ups open" with
   the exact open count, note + link to the opportunities tab. Kill the overview request
   (devtools offline) → tile says Unavailable, never 0.
2. Flag OFF (after restore posture): the tile and any opportunities text are
   GONE from the dashboard; Customers nav shows no badge (by design —
   documented in useNavBadges).
3. Visual: walk list / detail / Insights on 390px and 1440px, en + bn;
   numerals localized (bn-BD), no overlap, motion calm (reduced-motion
   respected), tablist/aria states correct. Capture any mismatch as an issue.
4. i18n: switch en→bn on every new surface — no key leakage (`customer360.*`
   raw keys must never render), bn numbers stay Bengali numerals where the
   locale dictates.

## Acceptance
Record here: which journeys passed, which surfaced issues (issue numbers), and
the verdict line `M09 CONTINUATION FOUNDER UAT: PASS/FAIL — <date/UTC>`. This
file stays unaccepted until that line is written by the founder.
