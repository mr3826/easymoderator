# 04 — Submission copy (paste-ready drafts, observed facts only)

**Status:** drafts for founder review, updated 2026-12-24 for the founder-approved five-permission strategy and the repo-side read-only Page post reference (default-off flag; not live-verified, not activated in production). No Dashboard field was populated and no App Review submission was made. Do not submit until the Meta administrative blocker is resolved, permission requestability/eligibility is settled, API testing is credited and a reviewer-accessible environment exists.
**Support ticket:** the founder has **already submitted** the Meta Developer Support request; status `SUBMITTED_AWAITING_META_RESPONSE`; support case reference and submission timestamp not yet recorded. Do **not** resend or create another ticket. The question text below is preserved as the record of what was submitted.

## Meta support question — submitted record (status: SUBMITTED / AWAITING RESPONSE)

The submitted ticket covers the six mission topics: (1) missing requestable permissions; (2) retired `ACCESS_VERIFICATION` requirements; (3) API testing prerequisites; (4) contradictory App Review submission eligibility; (5) current Tech Provider classification and migration status; (6) dependency-specific App Review and screencast requirements. The previously prepared `business_management`/`pages_read_engagement` question text below is retained as the historical basis; do not duplicate it.

> **Subject:** business_management App Review requirements for owned-Page discovery (non-ads app)
>
> Hello Meta App Review team,
>
> We are preparing an Advanced Access request for `business_management` on our app `saas-easymod`. Our use case is **not** ads management. Merchants who administer a Facebook Page inside a Meta Business Portfolio opt in from our existing Facebook Page connection screen (a button labelled **“Find Pages in a Business Portfolio”**). After granting `business_management` through our Facebook Login for Business configuration, the app calls `GET /me/businesses` and lists the Pages the merchant's business owns, so the merchant can choose which owned Page to connect to EasyModerator for customer messaging. We do not request ad accounts, ad performance data, catalogs or Page content.
>
> However, the current Permissions reference for `business_management` says:
>
> - Allowed usage: “Manage business assets such as an ad account. Claim ad accounts.”
> - Screencast requirements: “Demonstrate how a business can access ads performance data on your app platform after granting the permission. Showcase that the ads performance data, such as Impressions, Conversions, Spend, Clicks, and Reach, are displayed successfully on your app platform.”
>
> Please confirm: (1) whether owned-Page discovery/administration for an existing merchant Page connection is an accepted use of `business_management`; (2) what exactly our screen recording must show for this use case, since our app displays owned Pages, not ads performance data; and (3) whether `pages_read_engagement`, which the reference lists as a dependency, must be requested separately for this use case when our app does not read Page post content, followers, or insights, or whether a dependency-only justification is accepted.
>
> Thank you.

## `business_management`

Founder-approved target permission; official overview lists it as a dependency of `pages_messaging`/`pages_show_list` and instructs calling that out in the App Review submission; Messenger use-case page marks it Required (cannot remove). Supplied diagnostics: Standard Access true, Advanced Access absent, tier BASIC, `requirements:["ACCESS_VERIFICATION"]`, `eligible_actions:[]`, `supporting_use_cases:[]`, `api_testing: NOT_STARTED`, 0 of 1 successful calls, prerequisites `api_testing_required` and `pages_read_engagement`/`pages_show_list`. Screencast/ads-wording vs dependency-use-case conflict is in the submitted support ticket; this copy is not ready to paste until Meta answers and eligibility/recording exist.

| App Review field | Draft response (use only after policy confirmation) |
|---|---|
| Merchant problem | Merchants who manage their Facebook Pages inside a Meta Business Portfolio cannot reliably see or connect those Pages from EasyModerator's standard Page list, because the standard list only reflects Pages the signed-in user manages directly. |
| What the merchant does | In our existing opt-in connection screen, the merchant clicks **“Find Pages in a Business Portfolio”**, signs in with Facebook Login for Business for that configuration, and grants the permission. EasyModerator then lists the businesses the merchant administers and the Pages owned by those businesses, grouped under **“Business Portfolio”**, so the merchant can explicitly select and connect an eligible Page. |
| Why the permission is necessary | `business_management` is required to identify the business the merchant administers and read the Pages owned by that business (`GET /me/businesses` then `GET /{business-id}/owned_pages` with `fields=id,name`). Ordinary Page listing cannot return business-owned Pages that are not directly managed by the signed-in user. The standard Page connection remains unchanged and the permission is never added to the ordinary login configuration. |
| Data used | Business ID and name, owned Page ID and name, and the ownership relationship. After explicit selection, the existing Page connection flow verifies the merchant's Page access and Page tasks (or verified granular-permission provenance) and a server-held Page credential before connecting and subscribing the Page. We do **not** request or use ad accounts, ads performance/insights data, catalogs, Page posts, followers, or profile fields. |
| Merchant benefit | Merchants can discover and connect Pages they already administer inside a Business Portfolio using the same explicit selection, verification and connection flow, instead of being unable to find them. |
| Retention | Business/Page discovery results are held only in the short-lived, single-use OAuth callback record in Redis (15-minute TTL) and are not persisted to merchant records. Connected Page metadata follows the existing connection model. |
| Deletion | The short-lived OAuth state expires automatically. A connected Page is disconnected and its stored credential cleared through the existing Disconnect flow; merchant data deletion follows our published privacy policy and data-deletion mechanism. |
| Fallback if not granted | If the permission is denied or discovery is unavailable, the existing standard Page listing and connection flow remains available and unchanged. |

## `pages_read_engagement` — PURSUE (founder-approved); read-only Page post reference built repo-side (flag off)

Founder approved pursuing the five-permission Messenger baseline on 2026-12-23 and on 2026-12-24 authorized building the read-only Page post reference without waiting for Meta's answer (`00-decision.md`, `15-conditional-product-opportunity.md`). It lives behind the default-off `META_PAGE_POST_REFERENCE_ENABLED` flag and was not activated in production; no live Meta call was made. Supplied diagnostics: Standard Access true, Advanced Access absent, tier BASIC, `requirements:["ACCESS_VERIFICATION"]`, `eligible_actions:[]`, `supporting_use_cases:[]`, `api_testing: NOT_STARTED`, 0 of 1 successful calls, prerequisites `api_testing_required` + `pages_show_list`. Request eligibility and the dependency-only vs standalone evidence requirement remain unresolved in the submitted Meta support ticket.

| App Review field | Draft response (use only after Meta confirms dependency/standalone disposition; keep the enabled-state wording truthful) |
|---|---|
| Merchant problem | Requested as part of EasyModerator's five-permission Messenger baseline. Official dependencies list `pages_read_engagement` as a prerequisite of `business_management`, and merchants who handle customer inquiries need to check what their own connected Page recently published (for example a current offer) without leaving the Inbox. |
| What the merchant does | The merchant grants it through the server-configured Facebook Login for Business consent path (no runtime scope). When the optional feature is enabled for a shop, the Inbox shows a **Recent Page posts** panel for the merchant's own connected Page; the merchant chooses **View Page posts** to read a short list of that Page's recent published posts. Nothing is published, copied to the catalog, or sent automatically; the merchant remains in control. |
| Why the permission is necessary | `pages_read_engagement` is listed in the Messenger Platform five-permission overview and as a dependency/prerequisite of `business_management`; the read-only post reference also reads only the Page's own published posts (`GET /{page-id}/posts` with `fields=id,message,created_time`, at most 10), which requires this permission. |
| Data used | Connected Page only: post text, post ID and creation time, fetched live from Meta per request and not stored by EasyModerator. No comments, followers, insights, other Pages, or ad data are read. The product catalog, prices and stock are never auto-filled from posts. Test/demo evidence must use the synthetic reviewer environment with the flag enabled there; production activation remains a separate founder decision. |
| Merchant benefit | Enables the dependent five-permission Messenger/portfolio discovery baseline, and — where enabled — lets the merchant read their own Page's recent published offers as unverified reference text beside the catalog, reducing tab-switching without making Facebook captions a source of commercial truth. |
| Retention | If only dependency consent: short-lived OAuth callback state only. Page post text is fetched live for the read-only panel and is not stored. Selected connected Page metadata follows the existing connection model. |
| Deletion | OAuth state expires; Page Disconnect clears credentials; post content is not stored to delete; existing data-deletion/deauthorization mechanisms apply. |
| Fallback if not granted | Standard Page listing/connection flow remains available unchanged. If the feature is enabled and the connected Page token lacks the grant, the panel shows localized permission-denied guidance and messaging features continue; existing merchants are not forced to reconnect. |

**Warning:** the reference's screencast requirement for `pages_read_engagement` asks to show Page post content displayed in the app. The repo-side read-only panel now exists behind the default-off flag and may be shown in the isolated reviewer environment only after Meta confirms the requirement and the founder enables it there — never in production for recording, never with a mock/fabricated screen. Page post states are local/mock-tested only and remain **NOT VERIFIED LIVE**; no recording may claim this evidence exists until it is captured against the isolated environment.

## Other Dashboard fields (prepared wording; must match verified app facts)

- **How can reviewers test your app?** *BLOCKED — no reviewer-accessible portfolio environment exists yet. Do not paste until an authorized isolated reviewer environment is deployed per `16-reviewer-environment.md` with portfolio discovery enabled, synthetic review merchant data from `seed-review-environment.js`, documented entry URL and test login procedure from `05-reviewer-steps.md` (including the Page post reference steps in section D if Meta confirms that scope). Never provide founder credentials.*
- **Data handling / deletion:** state actual verified retention/deletion only. Confirm `data_deletion_url` or deletion-callback instructions in Dashboard Basic settings; a null field in a requirements response alone is not proof of non-compliance, but the mechanism must be verified before submission. No legal attestation was made by the agent.
- **App verification / platform settings:** confirm in Dashboard; instructions must point to the reviewer environment, not production admin access or an internal shell.
- **App icon / privacy policy / category / contact email:** verify in Dashboard; contact email verification is a founder action. Privacy policy URL must match implemented behavior (no contradiction between policy and code/operator facts).

## Prohibited claims (do not use)

- Do not claim ads management, asset claiming, catalog management, Page content publishing, Instagram, WhatsApp, analytics or insights.
- Do not claim the portfolio recording satisfies the ads-performance screencast unless Meta confirms.
- Do not state that Dashboard fields are populated, that any call is credited, that a recording exists, or that a permission is requestable/approved/granted until verified.
- Do not claim the Access Verification application was submitted, pending or required; do not claim a Tech Provider classification change occurred.
- Do not claim TestApp activity counts as parent-app App Review evidence.
- Do not claim the Page post reference is live-verified or active in production; it is implemented repo-side behind a default-off flag and tested only locally/mocked. Do not claim any `business_management` advertising features exist.
- Do not claim the published privacy policy discloses the two new permissions until the founder/legal-approved draft is published; the current published text lists three permissions.
