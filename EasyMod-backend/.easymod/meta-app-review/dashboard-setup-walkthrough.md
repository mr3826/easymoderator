# Meta Dashboard Setup Walkthrough

**App:** EasyModerator
**Last updated:** 2026-12-23 (five-permission target addendum; original 2026-07-28 steps preserved below)

> **2026-12-23 addendum — read before changing any Dashboard configuration:** The founder approved pursuing the five-permission Messenger target since the 2026-07-28 walkthrough was written. The ordinary production Login Configuration (`1685388446490514`) **must remain unchanged** for now; never add permissions at runtime via `scope`, and do not replace it with an unverified five-permission configuration.
> - Baseline production login: `pages_show_list`, `pages_messaging`, `pages_manage_metadata` (approved).
> - Target additions: `pages_read_engagement` and `business_management` — pursue through separate server-selected Login Configurations (A/B/C) only in an isolated TestApp environment after Meta clarifies requestability/eligibility/screencast requirements.
> - Current blocker: latest supplied parent response says `can_submit:false` ("Cannot submit to App Review while a previous submission is in review"); permission diagnostics show `eligible_actions:[]`, `requirements:["ACCESS_VERIFICATION"]`, API testing `NOT_STARTED`. The founder's Meta support ticket is already submitted — do not duplicate it.
> - Access Verification is retired (2026-10-09) — do not start or await it; do not change Tech Provider classification without Meta guidance/founder authorization.
> - Review the existing packet at `docs/meta-review-readiness-20261223/` before Dashboard actions; newer Graph API examples should pin an explicit verified version rather than blindly using `v22.0` below.
> - The original "Do not request" lines below are superseded for the five-permission target; they remain historical production-baseline guidance (do not mix new permissions into the ordinary configuration).

This walkthrough configures the Meta app for the initial launch. EasyModerator supports Facebook Page Messenger DMs only. Do not configure comment/feed automation or Instagram products for this version.

## Permissions (original launch baseline)

Request only in the ordinary production configuration:

- `pages_show_list`
- `pages_messaging`
- `pages_manage_metadata`

Do not request in the ordinary configuration / do not add unrelated permissions:

- `pages_read_engagement` — founder-approved target; pursue separately via server-selected configuration only after Meta eligibility/evidence clarity (see packet)
- `pages_manage_engagement`
- `business_management` — founder-approved target; dependency/use-case path documented; same blocker
- Any `instagram_*` permission

## Webhook Product

Configure the `page` object callback:

- Callback URL: `https://api.easymod.tech/webhooks/meta`
- Verify token: production `META_WEBHOOK_VERIFY_TOKEN`
- Subscribed field: `messages`

Do not subscribe to `feed`.

## Facebook Login For Business

Set the valid OAuth redirect URI to the production `META_OAUTH_REDIRECT_URI`.

The reviewer flow is:

1. Merchant logs in to EasyModerator.
2. Merchant opens **Chat Settings** (`/manage-shop/channels`).
3. Merchant clicks **Connect Facebook Page**.
4. Facebook Login requests the three permissions above.
5. EasyModerator lists Pages via `GET /me/accounts`.
6. Merchant selects a Page.
7. EasyModerator subscribes the Page to `messages`.
8. Channel health shows webhook active after `GET /{page-id}/subscribed_apps` verification.

## App Review Demo

Demonstrate only direct Messenger DMs:

1. Send a DM from the tester customer account to the connected Page.
2. Show the message in Shared Inbox.
3. Show AI auto-reply delivered through Messenger.
4. Show manual reply from the inbox.

Do not demonstrate Page post comments, keyword comments, public comment replies, or private replies to comments.

## Graph API Explorer Checks

With the Page token:

```bash
curl -X GET "https://graph.facebook.com/v22.0/me/subscribed_apps?access_token=$PAGE_TOKEN"
```

Expected: the app is subscribed and `subscribed_fields` contains `messages`.

Manual subscription command, if needed:

```bash
curl -X POST "https://graph.facebook.com/v22.0/$PAGE_ID/subscribed_apps" \
  -d "access_token=$PAGE_TOKEN" \
  -d "subscribed_fields=messages"
```

Expected: `{"success":true}`.

## Development Mode Caveat

In Development mode, Meta delivers webhook events only for accounts with an app role. Add the customer tester account under App Roles -> Testers before recording the demo.
