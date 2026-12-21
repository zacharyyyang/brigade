# Product analytics

Brigade measures where its members come from and which features they use, in PostHog's EU
cloud. The tracking plan (the library's `Projects/Brigade/decisions/analytics-tracking-plan.md`)
records why; this page says what the code sends.

Three rules hold everywhere:

- **No content.** No message text, title, name, file path, repository, email address or URL.
  Only ids, counts and values of a closed list (`kind`, `harness`, `provider`…).
- **No cookies.** The website runs PostHog in `cookieless_mode: 'always'`, with nothing kept in
  the browser. No session replay, no autocapture, anywhere.
- **The important steps come from the API**, not the browser: many developers block trackers,
  so sign-ups, activation and payments are sent by the API.

## Settings

| Variable                            | Where                                        | What                                                                                                                                                                                               |
| ----------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POSTHOG_KEY`                       | `brigade-api` secret (`wrangler secret put`) | The project's API key (`phc_…`). Without it the API sends nothing.                                                                                                                                 |
| `POSTHOG_HOST`                      | `brigade-api`, optional                      | Ingestion address. Default `https://eu.i.posthog.com`.                                                                                                                                             |
| `POSTHOG_INTERNAL_EMAIL_DOMAINS`    | `brigade-api` secret, optional               | Domains, and whole addresses for the team's accounts on a shared domain (`someone@gmail.com`), comma-separated, whose people are Brigade's own: their events carry `internal: true`.               |
| `NEXT_PUBLIC_POSTHOG_KEY`           | `brigade-web` build variable (Workers Build) | The same key, inlined into the website at build time. Without it the site loads nothing. Never in the demo.                                                                                        |
| `GOOGLE_ADS_CUSTOMER_ID`            | `brigade-api` secret                         | The Google Ads account's id (`123-456-7890`). With the next three, sign-ups and subscriptions from Google ads are sent to it (below).                                                              |
| `GOOGLE_ADS_LOGIN_CUSTOMER_ID`      | `brigade-api` secret, optional               | Its manager account's id, when the service account reaches the account through one.                                                                                                                |
| `GOOGLE_ADS_SIGNUP_ACTION_ID`       | `brigade-api` secret                         | The id of the conversion action for sign-ups (Goals → Conversions; type "Import from clicks").                                                                                                     |
| `GOOGLE_ADS_SUBSCRIPTION_ACTION_ID` | `brigade-api` secret                         | The id of the conversion action for subscriptions, of the same type.                                                                                                                               |
| `GOOGLE_ADS_SERVICE_ACCOUNT`        | `brigade-api` secret                         | The JSON key of a Google Cloud service account with access to the Google Ads account, in a project where the Data Manager API is on.                                                               |
| `NEXT_PUBLIC_GOOGLE_TAG_ID`         | `brigade-web` build variable (Workers Build) | **Temporary trial, to be removed.** Google's tag (`GTM-…` or `G-…`) on the site's public pages. Unlike PostHog it sets cookies, and no banner asks first. Empty: nothing loads. Never in the demo. |

Locally, in tests, previews and self-hosted Brigades none is set, so nothing is sent. PostHog's
project must have cookieless mode turned on in its settings, or it drops the website's events.

## The website

`components/landing/site-analytics.tsx`, mounted in the site's header (`/`, the
legal pages). Never in the dashboard (`/app`), the sign-in pages or the demo's build: only
those pages import it, `posthog-js` loads with a dynamic import once the page runs, and
`next.config.ts` empties the key in the demo's build.

- `$pageview`, on each page, including the site's client-side navigations.
- `cta_clicked` with `location` (`header`, `hero`, `pricing`, `final`, `footer`…, from the
  section's `aria-labelledby`) and `target` (`sign_up`, `sign_in`, `github`, `demo`, `install`).

## Attribution

Without cookies, PostHog cannot tie a visit to a later sign-up. The origin travels in the
address instead (`lib/signup-source.ts`):

1. The first page of a visit reads its `utm_source`, `utm_medium`, `utm_campaign`, the
   referrer's host when it is another site's (`ref`), its own path (`lp`), and whether an ad's
   click id was there (`paid`).
2. The site's Sign up and Sign in links carry them (`components/landing/auth-link.tsx`):
   `/sign-up?utm_source=hn&ref=news.ycombinator.com&lp=%2Fchangelog`.
3. The sign-up and sign-in pages send them to the API: with the code
   (`signupSource` in `POST /api/auth/sign-in/email-otp`), or through Google's round trip
   (`additionalData.signupSource`, kept in the OAuth state).
4. When better-auth makes the user, the API (`recordSignup`, `src/analytics.ts`) checks them
   (`src/signup-source.ts`), keeps them on `User.attribution` once, never changed after, and
   sends `signed_up`.

A directory's own tag in the first page's address (`?via=macaiapps`, `?ref=producthunt`) stands
for `utm_source` when the link has none.

### Downloads

Brigade.app knows nothing of the site: its sign-in, in a browser tab the app opens (Google or a
code), or as a guest (docs/guests.md), would always be `direct`. The site's download button (`components/landing/download-button.tsx`) sends the
visit's source with a beacon to `POST /api/downloads` (no session; plain-text JSON), and the API
keeps it 3 days under a keyed hash of the visitor's IP address, never the address itself
(`DownloadSource`, `src/download-source.ts`; one row a visitor, the latest download's: a direct
one clears it). When
a sign-up says nothing of where it came from, whatever its method, a download from the same
address in those days gives it, once (claimed and deleted in one statement), marked `fromDownload: true` on `User.attribution` and
`signup_from_download` on the person. A guess: one address can be several people. A Google ad's
click id is not kept for it, so such a sign-up is never reported to Google Ads.

The channel is `utm_source`'s when there is one, else the referrer's:

| Referrer                                                         | Channel              |
| ---------------------------------------------------------------- | -------------------- |
| `x.com`, `t.co`, `twitter.com`                                   | `twitter`            |
| a Google ad's click id (`gclid`, `gbraid`, `wbraid`), any source | `google_ads`         |
| `google.*` (no ad click)                                         | `google_organic`     |
| `news.ycombinator.com`                                           | `hacker_news`        |
| `producthunt.com`                                                | `product_hunt`       |
| `github.com`                                                     | `github`             |
| `reddit.com`, `linkedin.com`                                     | `reddit`, `linkedin` |
| `chatgpt.com`, `perplexity.ai`, `claude.ai`, `gemini.google.com` | `ai_search`          |
| `bing.com`, `duckduckgo.com`                                     | `other_search`       |
| any other                                                        | `other`              |
| none                                                             | `direct`             |

Links posted for a launch carry their own UTM (`?utm_source=hn&utm_medium=social&utm_campaign=launch`):
HN and X often drop the referrer.

The person's properties, set once by `signed_up`: `signup_channel`, `signup_source`,
`signup_medium`, `signup_campaign`, `signup_referrer`, `signup_landing_page`, `signup_method`
(`email_code`, `google`, `password`, `guest`: Brigade.app started without a sign-in, docs/guests.md). Each event of a person also carries `internal`, as an event
property and set on the person: PostHog's test-account filter (project settings → Filter out
internal and test users) is `internal` is not `true`, on the event, so it holds for past events
whatever the person later became. Events of no person (`workspace:<id>`) carry none. `onboarding_answered` sets what they answered to
onboarding's questions (`@brigade/contracts`' `ONBOARDING_QUESTIONS`, also kept on
`User.onboardingAnswers`): `role`, `team_size`, `first_work` and `heard_from`, each an option's id;
a question skipped sets nothing.

## Google Ads

A visit from a Google ad has a click id in its address (`gclid`, or `gbraid`/`wbraid` on iOS).
Unlike other networks' (which only set `paid`), Google's travel with the rest of the source to
sign-up, and `parseSignupSource` keeps them on `User.attribution.adClick`, with the channel
`google_ads` (also for `utm_source=google&utm_medium=cpc`). They never go to PostHog.

`src/google-ads.ts` then reports two conversions to Google Ads, each once per person: `sign_up`
and `subscription` (the first one started, with its price). Each is an `AdConversion` row,
written with what it counts: the subscription's in `savePlan`'s transaction (`src/billing.ts`),
so the plan is not saved without it and Stripe sends the event again; the sign-up's right after
the attribution in `recordSignup`, and when that write fails (the sign-up still succeeds), the
job's next run writes it from the attribution, at the user's creation (`recoverSignups`). The `ad-conversions` job
(every 10 minutes) sends the rows to Google's Data Manager API (`events:ingest`, the way Google
takes offline conversions from new integrations since June 2026), as the service account
(`GOOGLE_ADS_SERVICE_ACCOUNT`, scope `datamanager`). Only the click id, the time, the row's id
(Google's `transactionId`, so a row sent twice counts once) and the price: no email address or
name.

- A row is first sent 6 hours after it happened (`sendAfter`): Google refuses a click it has
  not processed yet.
- Google takes a request at once and processes it later. The row keeps the request's id; from
  half an hour on, each run reads its status (`requestStatus:retrieve`): `SUCCESS` (or a
  duplicate) sets `confirmedAt`; a click too recent, Google's internal error or an account too
  new sends it again 6 hours later; any other reason gives it up (`failedAt`, `error`). A
  request with no final status after 3 days is sent again.
- A 400 when sending is the event's own fault: that row is given up. Anything else (the key,
  access, quota, Google down) stops the run, counts an attempt and is reported
  (`noteFailure('google-ads')`); after 20 attempts, or past Google's 90 days, the row is given
  up.
- Without the settings above, rows wait and go once they are set.
- No consent signal is sent: the site has no consent banner. Google may then not attribute
  conversions of people in the EEA, the UK and Switzerland.

Setting it up: in Google Ads, create the two conversion actions (Goals → Conversions → New →
Import → "Other data sources or CRMs" → Track conversions from clicks); in a Google Cloud
project, turn on the Data Manager API, create a service account and add its email as a user of
the Google Ads account (Admin → Access and security, Standard access); then set the five values as `brigade-api` secrets (`wrangler secret put`): a deploy drops plain variables missing from `wrangler.jsonc`.

## The API's events

`src/analytics.ts` queues events and sends them together to PostHog's `/batch/` a moment later,
never waited on, never failing a request. On Cloudflare, the Durable Objects stay up to send them;
a run in the Worker's own isolate (the cron, the jobs' queue, stateless reads) waits for them
before it ends (`flushAnalytics`, `src/worker.ts`).

- **`distinct_id`** is the user's id. A teammate's or the system's action is the member's whose
  thread it is in; with no thread, it is `workspace:<id>`, with no person profile.
- **Group `workspace`**: every event of a workspace carries it. Its properties (`member_count`,
  `plan`, `created_at`, never its name) are sent when the workspace is made or changed, its
  organization's members change, or its plan changes.
- **`first`**: the funnel's events (`FIRST_EVENTS` in `src/analytics-events.ts`) say whether it
  is the person's first, from one row per person and event in `AnalyticsFirst`. People who were
  here before analytics have every row already (the migration), so none of theirs counts.
- **Activation** is a first `turn_completed` within 7 days of `signed_up`.

### From the audit log

Most events come from `audit()` (`src/audit.ts`): `AUDIT_EVENTS` in `src/analytics-events.ts`
maps an audit action to its event, its `feature` and the properties it picks from the entry's
data. A property goes only if its key is in `SAFE_KEYS` and its value is a number, a boolean or
a short word (`ENUM_VALUE`); the rest is dropped, whatever a rule returns.

| Feature            | Events (audit action)                                                                                                                                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `onboarding`       | `workspace_created`, `computer_chosen` (`runner.link_code_issued`, `kind` from the browser: `mac`, `linux`, `chromeos`…; Checkout from onboarding and `POST /computers/cloud`: `cloud`), `runner_connected` (`computer.linked`: `kind` `own_machine` or `cloud`, `os`)                                 |
| `billing`          | `checkout_started` (`billing.checkout_started`, with `from`, `tier` and `trial`)                                                                                                                                                                                                                       |
| `threads`          | `thread_started` (`origin`: `member`, `schedule`, `trigger`, `child`, `teammate` (start_thread; `task` before the Tasks board went), `email`; `harness`), `message_sent` (`thread.prompted`, and a member's new thread), `thread_interrupted`, `thread_retried`, `thread_handed_off`, `files_attached` |
| `teammates`        | `teammate_created` (`harness`), `teammate_updated`, `teammate_archived`                                                                                                                                                                                                                                |
| `projects`         | `project_created`, `project_repositories_set` (`repo_count`)                                                                                                                                                                                                                                           |
| `library`          | `library_file_created`, `library_file_edited` (a file replaced), `library_folder_created`                                                                                                                                                                                                              |
| `designs`          | `design_edited`, `design_picked`                                                                                                                                                                                                                                                                       |
| `previews`         | `preview_started`, `preview_opened`                                                                                                                                                                                                                                                                    |
| `pull_requests`    | `review_requested` (`by`), `pull_request_merged` (`by`: `button` or `teammate`)                                                                                                                                                                                                                        |
| `apps`             | `app_connected`, `app_removed` (`app`)                                                                                                                                                                                                                                                                 |
| `vault`            | `credential_created` (`kind`), `credential_used`                                                                                                                                                                                                                                                       |
| `routines`         | `schedule_created`, `schedule_run` (run now), `trigger_created`, `trigger_received` (`app`)                                                                                                                                                                                                            |
| `playbooks`        | `playbook_installed`, `playbook_dry_run`, `playbook_activated`, `playbook_uninstalled` (`playbook`: its slug)                                                                                                                                                                                          |
| `email`            | `email_address_enabled`, `email_domain_added`, `email_sent`                                                                                                                                                                                                                                            |
| `tickets`          | `ticket_answered` (`kind`, `outcome`, `response_s`)                                                                                                                                                                                                                                                    |
| `memory`, `skills` | `memory_written` (`kind`), `skill_proposed`, `skill_approved`                                                                                                                                                                                                                                          |
| `computer`         | `takeover_started`                                                                                                                                                                                                                                                                                     |
| `team`             | `member_invited`, `member_joined` (`role`)                                                                                                                                                                                                                                                             |

Both checkout routes emit `checkout_started` when they create a Stripe Checkout session.
The `trial` flag is true for a Starter trial and false for a direct purchase, including paid Starter.
Onboarding also emits `computer_chosen` for Cloud. Settings does not. Count distinct users
across both paths for checkout reach. A retry can create another session, and `first` applies
across all plans. Older trial attempts were untracked and older paid checkouts lack the flag.

### Sent from elsewhere

| Event                                                                                                                                                                         | Where                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signed_up` (`method`, `channel`)                                                                                                                                             | `recordSignup`, from better-auth's `databaseHooks.user.create.after` (`src/auth.ts`)                                                                                                                                                                                                          |
| `guest_saved`                                                                                                                                                                 | `recordGuestSaved` in `src/analytics.ts`, when a guest saves their account with an email (`src/guests.ts`)                                                                                                                                                                                    |
| `turn_completed` (`harness`, `duration_s`, `outcome`: `done`, `interrupted`, `error`)                                                                                         | `trackTurns`, once a run of a thread's events is stored (`src/hub/runner-messages.ts`)                                                                                                                                                                                                        |
| `ticket_opened` (`kind`: the ticket's type)                                                                                                                                   | Every ticket made through a scoped client (`onScopedWrite` in `src/analytics.ts`)                                                                                                                                                                                                             |
| `pull_request_opened` (`by`)                                                                                                                                                  | `notePullRequestCall` in `src/pull-requests.ts`, when a teammate opens one                                                                                                                                                                                                                    |
| `ai_sign_in_started` (`provider`, `kind`, `os`)                                                                                                                               | `trackSignInStarted`, when a sign-in command is actually sent to a runner: immediately (`startLogin` in `src/logins.ts`) or once a waking computer connects (`flushQueue` in `src/hub/workspace-hub.ts`)                                                                                      |
| `ai_account_connected` (`provider`, `method`: `sign_in` or `machine`, `kind`, `os`, `duration_s` on `sign_in`, `first`)                                                       | `trackAccountConnected`, once an AI account transitions to ready: after a sign-in succeeds (`finishLogin` in `src/hub/runner-messages.ts`) or when a runner finds a working login on the member's own computer (`syncMachineLogins` in `src/hub/thread-events.ts`)                            |
| `ai_sign_in_failed` (`provider`, `reason`: `error`, `offline`, `restarted`, `removed`; `step`: `starting`, `installing`, `open_url`, `verifying`; `kind`, `os`, `duration_s`) | `trackSignInFailed`, when a sign-in ends without signing in (`noteLogin`, `giveUpLoginsAway` and the runner's hello in `src/hub/runner-messages.ts`, `flushQueue` in `src/hub/workspace-hub.ts`, `cancelLogin` in `src/logins.ts`). Never the error's words: those go to the API's logs alone |
| `first_meeting_viewed` (`kind`: `setup`, `chief`, `teammate`)                                                                                                                 | `POST /me/first-meeting` (`src/routes/workspaces.ts`), once per teammate and window, when a teammate's first meeting shows (`components/first-meeting.tsx`)                                                                                                                                   |
| `onboarding_answered` (`count`, `role_position`, `team_size_position`, `first_work_position`, `heard_from_position`: where each answer showed in its shuffled list)           | `recordOnboardingAnswers`, once, when a new project's creator answers or skips onboarding's questions (`POST /me/onboarding`, `src/routes/workspaces.ts`)                                                                                                                                     |
| `trial_started` (when Stripe confirms `trialing`)                                                                                                                             | `savePlan` in `src/billing.ts`                                                                                                                                                                                                                                                                |
| `subscription_started` (`plan`, `currency`, `amount`), `subscription_canceled` (`months_active`, `reason`), `payment_failed` (`status`)                                       | `savePlan` in `src/billing.ts`, when Stripe's status changes                                                                                                                                                                                                                                  |

## Errors

PostHog's error tracking gets the errors Brigade meets, as `$exception` events
(`src/error-tracking.ts`), through the same queue, so nothing is sent without `POSTHOG_KEY`.
They feed the backlog's daily triage (the library's `Projects/Brigade/backlog.md`).

- **The API's**: a request that failed with a 500 (`app.onError`, `kind` `api:<method> <route>`),
  or with a 5xx it threw on purpose (an `HTTPException`, such as a provider that did not answer,
  sent as handled; refusals under 500 are not sent),
  a hub's operation that threw (`hub-op:<name>`, sent from the object it ran in, not again where
  it was asked), and every failure the ops checks count that carries an error (`noteFailure`
  with an `Error`: `job:<name>`, `resend-webhook`, `held-calls`…). With its stack and causes,
  `source: 'api'`, the build (`BRIGADE_BUILD_ID`) and the workspace's group when there is one.
- **The dashboard's**: errors nothing caught and promises nobody handled in `/app` and
  `/onboarding` (`components/error-reports.tsx`), and what `/app`'s error boundary caught
  (`app/app/error.tsx`). `lib/error-reports.ts` sends them to `POST /api/errors`
  (`src/routes/errors.ts`, signed in), never to PostHog from the browser: nothing of a third party
  loads in the dashboard, and blockers do not drop them. Left out there: the API's own refusals
  and failures (`ApiError`, reported by the API), the network gone, cancelled requests, a script
  of an older build gone after a deploy (`ChunkLoadError`), cross-origin `Script error.` and the
  browser's harmless `ResizeObserver loop completed with undelivered notifications.`; the
  same message once per page load, 20 at most. The API drops a report whose stack holds none of
  the dashboard's scripts (a browser extension's), and takes 30 a minute per person at most:
  past that, it answers without reading the body. It reads a body only up to 32 KB, however it
  comes (a length or chunks): the API's object holds every workspace's requests.
  `source: 'dashboard'`, `how` (`uncaught`, `unhandled_rejection`, `boundary`), `build`, `path`.

**No content, as far as an error allows.** A message, and each of its causes, loses its keys and
tokens, even masked as Stripe's errors show them (`redact()`, `src/connectors/types.ts`, and JWTs),
its email addresses, and keeps only the
site of each link (`https://api.github.com/…`), a page only its first two segments
(`/app/pulls`, never a repository's name), a stack frame its file's query. The same error goes at
most 5 times a minute from one process, so a loop that fails cannot spend PostHog's quota. The
dashboard's frames are its minified scripts: no source maps are uploaded yet.

## Adding an event

1. For an action already audited: add its line to `AUDIT_EVENTS` (`src/analytics-events.ts`),
   named `object_verb`, with its `feature`. Data the audit entry lacks goes in `audit()`'s
   `track` (enums and counts), which is not kept in the log.
2. For anything else: `trackLater(person, event, scope, properties)` from `src/analytics.ts`,
   with `personOfMember` or `personOfThread`.
3. A new property key goes in `SAFE_KEYS`. Never add one that could hold content.
4. A new funnel step that should say `first` goes in `FIRST_EVENTS`, with a migration that adds
   its row for the people already there.
5. `test/analytics.test.ts` checks every rule against data full of content.

## Not sent yet

- `demo_interacted`: the demo runs in another site's frame, whose clicks the page cannot see.
- `app_tool_called`, `computer_use_session`, `email_received`, `desktop_app_installed`,
  `pwa_installed`, `push_enabled`, and `runner_connected`'s `via` (the runner's link does not
  say whether Brigade.app or install.sh made it).
- `payment_failed`'s `attempt`: the subscription does not carry it.
