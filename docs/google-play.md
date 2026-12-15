# Google Play

The Google Play App lets a workspace connect a Google account that has access to a Play Console
developer account, and gives teammates its apps' releases, store listings, reviews, products and
Android vitals. It is behind the `google_play` feature (docs/feature-flags.md) until Google has
verified its scopes.

Code: `apps/api/src/connectors/google-play.ts` (operations), `google-oauth.ts` (scopes). Tests:
`apps/api/test/google-play.test.ts`.

## How an account connects

Like Search Console, Analytics and Google Ads, Google Play signs in on Brigade's Google client
(`GOOGLE_CLIENT_ID`), with its own consent:

- `androidpublisher`: the Google Play Developer API (releases, listings, images, reviews,
  products);
- `playdeveloperreporting`: the Play Developer Reporting API, for the app list (the publisher API
  has none) and Android vitals;
- `userinfo.email`, which names the row.

No service account and no JSON key: calls run as the person who signed in, with their own Play
Console permissions (Users and permissions in Play Console). An app they cannot see, or a
permission they lack (such as Release to production), fails as it would for them. There is no
picker of apps: the account reaches every app its login reaches. The account is personal by
default.

Brigade's Cloud project (the one that owns `GOOGLE_CLIENT_ID`) needs the **Google Play Android
Developer API** and the **Google Play Developer Reporting API** enabled, and both scopes on its
OAuth consent screen. Until Google verifies them, Google warns at sign-in that the app is
unverified and caps new users, so the App stays behind `google_play`.

## Tools

Reads: `play_list_apps`, `play_get_releases` (a track's releases and their lifecycle state, read
without an edit), `play_get_listing` (store listing per language, with the app's contact details), `play_list_reviews` (Play keeps about the
last week of reviews with text here), `play_list_products` (one-time products, legacy in-app products or subscriptions),
`play_vitals` (crash or ANR rates per day, by version, Android version, device or country), and
`play_error_issues` (crash and ANR clusters).

Writes, each through the usual App-write approval: `play_upload_bundle` (an `.aab` sent with the
call, put on a track as a new release, a draft by default), `play_update_release` (promote, start,
widen, halt or complete a rollout, change release notes), `play_update_listing`,
`play_upload_image` (screenshots and graphics, or a whole set replaced) and `play_reply_review`.

Every change except a review reply goes through an **edit**: the connector opens one, makes the
change, and commits it; a failure deletes it rather than leave it open. Play keeps one open edit
per app and Google account: opening one loses another still open under the same account (an
upload in progress in Play Console or fastlane). Releases are read without an edit for that
reason; the API reads a store listing only through one, so `play_get_listing` counts as a write: only a
read-write grant has it, and a person approves each call.

Two changes from Brigade never overlap on one app: each edit runs under a lease on the app
(`ConnectorLease`, key `google_play:<package>`, `apps/api/src/connector-leases.ts`), whichever
connection or workspace the call comes from, so the same Google login connected in two
workspaces shares it. A second call while one holds it is refused at once, before it opens an
edit, saying to try again in a few minutes. A running call moves its lease on every minute, so a
slow upload keeps it; a lease no call renews (a call that died) expires five minutes later and is
taken over. A call that cannot renew (the database out of reach), or whose renewal finds another
holder, is stopped 30 seconds before the last expiry it confirmed: its Play request under way is
aborted and none starts after, so it never touches an edit opened by the call that takes over.
Edits opened outside Brigade (Play Console, fastlane) under the same Google account can
still lose an edit of Brigade's, and the reverse: the API gives no way to see them.

A commit never cancels a review under way unless asked: it sends
`changesInReviewBehavior=ERROR_IF_IN_REVIEW` (Google's default is `CANCEL_IN_REVIEW_AND_SUBMIT`),
and the tools take `cancelReview: true` for the other. When an app's changes are sent for review
by hand (Publishing overview in Play Console), Play refuses a commit unless it says
`changesNotSentForReview`: the tools take `sendForReview: false` for that. Each refusal's error
says which to use.

`play_update_release` replaces the track's release with the one given, keeping from the track's
release of the same bundles what the call does not say: its country targeting while the rollout stays
in progress (a rollout widened from 10% to 20% in France stays in France; Google takes no countries
on a halt or completion), its in-app update priority, and its name and notes.

A file a teammate sends is limited to 25 MB (`ATTACHMENT_MAX`), as for every App. Bigger bundles
go through EAS Submit (the Expo App) or Play Console.

Not in the API, so not in the App: creating an app, policy declarations (content rating, data
safety form, target audience, ads, trader status), appeals and the Play Console inbox.
