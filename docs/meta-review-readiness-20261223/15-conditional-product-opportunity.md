# 15 — Conditional product opportunity: read-only merchant Page post reference

**Status:** CONDITIONAL CANDIDATE — **NOT IMPLEMENTED**. Awaiting Meta's answer and a separate founder decision under mission §17. No code, UI or permission request was added for this workflow.

## Why this exists

`pages_read_engagement` is in the founder-approved five-permission target, but EasyModerator currently has no standalone feature that displays Page-post content. Official Messenger use-case documentation lists `pages_read_engagement` as optional, while the permissions reference allowed-usage text and screencast wording expect Page content visibility. The Meta support ticket asks whether dependency-only justification is accepted. If Meta requires an independently demonstrable use case, a merchant-controlled read-only reference workflow is the narrowest legitimate candidate; we must not invent advertising functionality or unrelated content scraping.

## Proposed workflow (if separately approved)

- An authorized merchant, while handling customer inquiries in the Inbox, can view a read-only list of **their own connected Page's published posts** (or selected post references) to reference current offers.
- Use only the explicitly authorized connected Page; read only that Page's published content with the approved Page token and permission.
- Display the reference beside the existing product picker; the merchant manually decides whether to quote/copy anything into a reply or create a product.
- Preserve the existing product catalog as the commercial source of truth. Facebook captions are unstructured reference text, not verified prices, stock, variants or availability.
- No write operations, no automatic order/catalog creation, no scraping of other Pages, no follower/comment/insights collection, no engagement automation.

## Guardrails if later implemented

- **Authorization:** only connected/authorized Page content; server-side config-driven login remains unchanged; no new runtime `scope`; tenant and Page isolation enforced on every read/write.
- **Data handling:** respect provider retention/deletion and token lifecycle; no raw metadata exposure; sanitize rendered content; avoid storing post content beyond what the feature needs; define deletion handling.
- **Catalog integrity:** require explicit merchant review/confirmation before creating or updating catalog records; label Facebook text as unverified customer-facing reference; never auto-populate price/stock/variants from captions.
- **UX/UI guardrails:** accessible, minimal, bilingual (Bangla/English) copy, honest empty/denied/loading/error states, no dark patterns, no hidden authorization bypass; graceful degradation if permission revoked or Page unavailable.
- **Evidence:** any implementation must add focused tests, a reviewer flow, and record the permitted Page-content use in privacy policy and App Review copy.

## Evaluation for Bangladeshi merchants

Potential value is real for Facebook-native live-commerce sellers who publish offers and price posts and answer Messenger inquiries manually. It reduces tab-switching and copy errors while keeping the merchant in control. The value is only realized if Meta confirms `pages_read_engagement` is needed as standalone evidence or if merchants later need this reference workflow; it should not be built merely to "manufacture" permission eligibility.

## Decisions required before any implementation

1. Meta's authoritative answer on dependency-only justification for `pages_read_engagement` and screencast requirements.
2. Founder approval of a separate scoped product workstream (not part of M03) including UX, data handling, privacy copy and test plan.
3. Confirmation of retention/deletion wording with legal.

Keep **Business Asset User Profile Access** as a separate future permission workstream. Exclude unrelated Instagram, WhatsApp, Ads, public Page scraping and engagement automation from this mission.
