# 04 — Submission copy (paste-ready drafts, observed facts only)

**Status:** drafts for founder review. No Dashboard field was populated and no App Review submission was made. Do not send until the two policy decisions in `00-decision.md` are answered and a reviewer-accessible environment exists.

## Meta support question — `business_management` screencast & allowed use (DRAFT — NOT SENT)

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

## `pages_read_engagement` — CONDITIONAL / DO NOT SUBMIT until dependency disposition is decided

If Meta confirms the dependency-only treatment in writing, use the dependency wording below; otherwise do not include this permission or this copy.

| App Review field | Draft response (conditional) |
|---|---|
| Merchant problem | This permission is requested only as a dependency of `business_management` for the same Business Portfolio owned-Page discovery flow. EasyModerator has no separate feature that reads Page posts, followers or insights. |
| What the merchant does | The merchant grants it only as part of the same opt-in Business Portfolio consent. The app does not call any post, follower or insights edge. |
| Why the permission is necessary | Meta's Permissions reference lists `pages_read_engagement` as a dependency of `business_management`. `pages_show_list` is already approved on our app. |
| Data used | None beyond the owned-Page discovery described for `business_management`; no posts, comments, follower names/PSIDs, profile pictures, metadata or insights are requested or read. |
| Merchant benefit | Enables the dependent `business_management` request for owned-Page discovery. |
| Retention | Same as `business_management`: short-lived OAuth callback state only. |
| Deletion | Same as `business_management`: state expires; Page Disconnect clears credentials. |
| Fallback if not granted | Standard Page connection remains available. |

**Warning:** the reference's screencast requirement for `pages_read_engagement` asks to show Page post content displayed in the app. EasyModerator does not implement that workflow and must not build or record unrelated post/follower/insight views to satisfy it. If Meta requires that evidence, this permission is blocked.

## Other Dashboard fields (prepared wording; must match verified app facts)

- **How can reviewers test your app?** *BLOCKED — no reviewer-accessible portfolio environment exists yet. Do not paste until an authorized isolated reviewer environment is deployed with portfolio discovery enabled, synthetic review merchant data, documented entry URL and test login procedure from `05-reviewer-steps.md`. Never provide founder credentials.*
- **Data handling / deletion:** state actual verified retention/deletion only. Confirm `data_deletion_url` or deletion-callback instructions in Dashboard Basic settings; a null field in a requirements response alone is not proof of non-compliance, but the mechanism must be verified before submission. No legal attestation was made by the agent.
- **App verification / platform settings:** confirm in Dashboard; instructions must point to the reviewer environment, not production admin access or an internal shell.
- **App icon / privacy policy / category / contact email:** verify in Dashboard; contact email verification is a founder action. Privacy policy URL must match implemented behavior (no contradiction between policy and code/operator facts).

## Prohibited claims (do not use)

- Do not claim ads management, asset claiming, catalog management, Page content publishing, Instagram, WhatsApp, analytics or insights.
- Do not claim the portfolio recording satisfies the ads-performance screencast unless Meta confirms.
- Do not state that Dashboard fields are populated, that calls are credited, or that a recording exists until verified.
