# Feature flags

Some features stay hidden until they are ready, open only to the people trying them. Brigade
keeps this in its own database: no outside service, nothing sent anywhere, and it works the same
locally, in previews and on a self-hosted Brigade.

## Declaring a feature

Each feature is declared in `packages/contracts/src/features.ts`, with whether people have it
when the database says nothing of it (`default`):

```ts
export const FEATURES = {
  gmail: { description: 'Connect Gmail accounts…', default: false },
  …
}
```

A feature with `default: false` is hidden from everyone until a row opens it.

## Opening it to people

One `FeatureFlag` row per feature (`apps/api/prisma/schema.prisma`) says who has it. A person
has it when any of these holds:

| Column         | Opens it to                                                       |
| -------------- | ----------------------------------------------------------------- |
| `everyone`     | Every person.                                                     |
| `emails`       | These sign-in addresses, or whole domains written `@example.com`. |
| `workspaceIds` | Every member, while they are in one of these workspaces.          |

`note` says why, for whoever reads the table. Without a row, the declared default applies.
Rows are read on every request, never cached: a change applies at once.

```sql
-- Open Gmail to two people and to the whole team's domain.
INSERT INTO "FeatureFlag" ("key", "emails", "note")
VALUES ('gmail', ARRAY['ada@example.com', 'bob@example.com', '@chaindesk.ai'], 'Google test users until CASA')
ON CONFLICT ("key") DO UPDATE SET "emails" = EXCLUDED."emails", "note" = EXCLUDED."note", "updatedAt" = now();

-- Add one more address.
UPDATE "FeatureFlag" SET "emails" = array_append("emails", 'carol@example.com'), "updatedAt" = now()
WHERE "key" = 'gmail' AND NOT 'carol@example.com' = ANY("emails");

-- Ready for everyone: open it, then remove the flag from the code in a later change.
UPDATE "FeatureFlag" SET "everyone" = true, "updatedAt" = now() WHERE "key" = 'gmail';
```

Addresses are compared without case. Locally, `prisma/seed.ts` opens every hidden feature to
everyone, as before it was hidden; set a row's `everyone` to false to see the feature as people
without it do.

## Using it

In the API (`apps/api/src/features.ts`):

- `featuresOf({ email, workspaceId })`, `featuresOfUser(userId, workspaceId)` and
  `featuresOfMember(memberId, workspaceId)` give the features a person has.
- `requireFeature(features, 'x')` answers 404 to someone without it, for a route that should not
  seem to exist.

In the dashboard, `GET /api/me` gives the person's features (`Me.features`): hide a page, a menu
entry or a button with `me.features?.includes('x')`. The dashboard only hides; the API must refuse
too.

## Apps behind a feature

`APP_FEATURES` ties an App to a feature. For someone without it:

- `GET /api/connections` lists the App in `hidden` and marks it not `available`: the catalog
  does not offer it (unless the workspace already has it, whose accounts stay in reach), and its
  Add and Connect buttons are off, saying it is not available to their account yet;
- `POST /api/connections/google` refuses to start its sign-in (403);
- a teammate's `list_apps` does not offer it to connect, when the person its thread works for
  lacks it.
- the thread's spec names it in `closedApps` when its starter lacks it and the workspace has no
  active account of it the thread could be granted (one shown there, as `list_apps` shows them), and the
  runner refuses an access ticket that asks for it: the teammate gets back that the App is not
  open to the person's account yet, with why, instead of a ticket nobody could grant (it once asked
  a new member for Gmail, which they could not connect, and the ticket stayed open). A mailbox an
  owner with the feature shared stays askable. The runner reads the list from the thread's latest
  spec at each call, in Claude Code's and Codex's ticket tools alike.

Accounts already connected keep working, for everyone the workspace gives them to.

## Features now

| Feature                | Why it is hidden                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gmail`                | Gmail's restricted scope (`gmail.modify`) needs Google's CASA audit. Until then Google blocks every account that is not a test user of the Google app: open it to those same addresses.                                                                                                                                                                                                                                                                                                                                                                     |
| `google_drive`         | Drive's full `drive` scope is restricted like Gmail's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `preview_machines`     | A machine of its own for each thread (docs/previews.md): its preview runs there, and its teammates run heavy commands there (`run_on_machine`). Tried by the team first, before other workspaces. A member who has it sees "Keep heavy work off the shared computer" in Preferences, off by default.                                                                                                                                                                                                                                                        |
| `google_workspace_mcp` | The Google Drive (MCP), Google Docs (MCP) and Google Sheets (MCP) Apps, on Google's own MCP servers (drivemcp, docsmcp, sheetsmcp.googleapis.com). They are in Google's Workspace Developer Preview Program, whose terms forbid giving pre-GA features to users outside the developer's company: open it to the team only (`@chaindesk.ai` and Brigade's own workspace). Brigade's Google client for agents (`GOOGLE_MCP_CLIENT_ID`, project brigade-511113) is registered in the program. At GA, open it to everyone and replace the REST Apps with these. |
| `google_ads`           | The Google Ads App (docs/google-ads.md). Until Brigade's Google Cloud project has Explorer or Basic access, Google Ads reaches test accounts only or allows few calls a day; until the `adwords` scope passes Google's verification, Google warns at sign-in that the app is unverified and caps new users. Open it to the team first, then to everyone once both are done.                                                                                                                                                                                 |
| `google_play`          | The Google Play App (docs/google-play.md). Until the `androidpublisher` and `playdeveloperreporting` scopes pass Google's verification, Google warns at sign-in that the app is unverified and caps new users. Open it to the team first, then to everyone once verified.                                                                                                                                                                                                                                                                                   |
| `meta_ads`             | The Meta Ads App (docs/meta-ads.md). Brigade's Meta app is in development mode and has no business portfolio: only people with a role on the Meta app can sign in. Open it to the team first, then to everyone once Meta's business verification and App Review (Advanced Access to `ads_read` and `ads_management`) are done.                                                                                                                                                                                                                              |
| `apps`                 | Apps (docs/apps.md): small web apps teammates save in the library, that read library folders, keep state, call connected apps attached to them and write to their thread. Tried by the team first.                                                                                                                                                                                                                                                                                                                                                          |
| `missions`             | Missions (docs/missions.md): ongoing work delegated to a teammate, its planned actions and outputs, on a Missions page. An experiment, tried by the team first.                                                                                                                                                                                                                                                                                                                                                                                             |
| `themes`               | Themes (docs/themes.md): a member restyles their own dashboard by talking with a teammate (colours, fonts, a stylesheet, images), live in their windows only. Tried by the team first.                                                                                                                                                                                                                                                                                                                                                                      |
| `shared_browsers`      | Shared Chrome browser profiles on cloud computers: named profiles (`bp-<id>`) that authorized teammates can use per thread or as their default via a host-side filtered CDP relay, without sharing private profiles or reading cookies from disk. Tried by the team first.                                                                                                                                                                                                                                                                                  |
| `project_chat`         | Project chat (docs/project-chat.md): one conversation per person and project, whose teammate leads threads of its own, hears their reports in one inbox and writes only when it matters. An experiment, tried by the team first.                                                                                                                                                                                                                                                                                                                            |
