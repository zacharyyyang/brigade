# Projects

A project groups the work of one venture or line of work inside a workspace: its threads,
library folder, GitHub repositories and their saved previews. It is for organizing
and for context, not for isolation. Every workspace resource stays shared: teammates,
computers, AI accounts, connections, the vault, caps and members. A teammate works across
all projects; the **thread** carries the project, and with it the project's context.

This is not the `Project` removed in `6410284` ("remove projects", migration
`20261011040000_remove_projects`). That one wrapped a single GitHub repository and its
checkout setup, and a GitHub connection made it redundant. The name is free again.

## Decisions

- **Organizing, not a boundary.** No permissions, no caps and no member visibility per
  project. When something needs separate people, secrets or billing, it is a workspace.
  When it shares those and only separates the work, it is a project.
- **Not part of scope.** `AuthSession` keeps only the organization and workspace;
  `scoped()` does not change. Pages filter by project through the URL (`?project=<id>`).
- **Optional everywhere.** `projectId` is nullable. A thread without a project
  works as one does today, and existing rows need no backfill. Workspaces that never make a
  project see no difference beyond the sidebar section.
- **Things keep their natural owner; the project collects them.** Only what starts work
  (threads, schedules, triggers) stores a `projectId`. Everything else is reached
  through its thread, its repository or its library folder.
- **One project per item**, like a folder. Not tags.
- **A project focuses, it does not restrict.** A project thread is given the project's
  repositories, folder and preferred connections as defaults. The teammate still reads
  the whole library it is granted and every repository its grants reach.

## What belongs where

| Stores `projectId`      | Reached through the thread or repository           | Shared, never grouped                     |
| ----------------------- | -------------------------------------------------- | ----------------------------------------- |
| `Session` (threads)     | `Ticket`, via `sessionId`                          | `Teammate`, `Computer`, `Runner`          |
| `Schedule`              | `PullRequest`, via its thread, else its repository | `Account`                                 |
| `Trigger`               | `PreviewRecipe`, via its repository                | `Connection`, `Grant`, vault, credentials |
| `DesignSystem` (target) | `Attachment`, `Comment`, `SessionEvent`            | `Member`, caps                            |
|                         | `ConnectionCall`, `AuditEntry`, thread summaries   |                                           |
|                         | Library files, by path under the project's folder  |                                           |

## Data

```prisma
model Project {
  id             String    @id @default(cuid())
  organizationId String
  workspaceId    String
  name           String
  /// One letter or an emoji, shown in the sidebar.
  icon           String?
  /// Given to every thread in the project: what it is, its stack, who it is for.
  brief          String    @default("")
  /// The project's library folder, e.g. "Projects/Acme web". Files belong to it by path.
  folder         String?
  /// Connection ids to prefer in its threads. A hint in the thread spec, not a grant.
  preferredConnectionIds String[]
  archivedAt     DateTime?
  createdAt      DateTime  @default(now())
  updatedAt      DateTime  @updatedAt
  repositories   ProjectRepository[]
  sessions       Session[]
  tasks          Task[]
  schedules      Schedule[]
  triggers       Trigger[]

  @@unique([workspaceId, name])
  @@index([workspaceId])
}

/// A GitHub repository the project works on. A repository may be in several projects.
model ProjectRepository {
  organizationId String
  workspaceId    String
  projectId      String    // Project, onDelete: Cascade
  /// owner/name, lowercase, as PreviewRecipe and PullRequest store it.
  repository     String
  createdAt      DateTime  @default(now())

  @@id([projectId, repository])
  @@index([workspaceId, repository])
}

// Session, Task, Schedule, Trigger gain: projectId String? (Project, onDelete: SetNull), indexed with workspaceId
// DesignSystem gains: projects String[] (project ids it applies to)
// DocumentKind gains: project_memory (path projects/<id>.md)
```

### Repositories

There is no `Repository` table, and projects do not add one. A repository exists for
Brigade while an active GitHub connection's installation reaches it
(`workspaceRepositories` in `apps/api/src/git.ts`). Rows refer to it by its lowercase
`owner/name`: `PullRequest`, `PreviewRecipe`, and now `ProjectRepository`.

- Linking a repository to a project picks one from that live list and stores the string.
- A linked repository that drops out of reach stays linked and shows as not reachable.
- A rename on GitHub orphans every row keyed by the old name, project links included.
  This is already true of saved previews and pull requests. The fix, when it matters, is a
  `Repository` row created lazily the first time state attaches to a repository, keyed by
  GitHub's numeric repository id.

### Saved previews

`PreviewRecipe` stays keyed by `(workspaceId, repository)`. The project shows the saved
preview of each of its repositories; it does not own it. A repository in two projects shows
the same recipe in both. A per-project override (an optional `projectId` on
`PreviewRecipe`, preferred over the repository's) waits for a real monorepo case.

## Threads in a project

- **The spec carries the project:** its name, brief, memory, library folder path,
  repositories (as defaults to check out) and preferred connections.
- **Memory gains a fourth kind:** `projects/<id>.md`, beside `workspace.md`,
  `teammates/<id>.md` and `threads/<id>.md`. It loads into every thread in the project.
  When a thread goes quiet, the memory step chooses where each fact goes: the project,
  the teammate or the workspace. A project fact never lands in teammate memory, so a
  teammate does not carry one project's facts into another's threads. A thread without a
  project writes memory as today.
- **Design systems** gain the project as a target. The order becomes: named in the
  message, then folder, repository, **project**, teammate, default.
- **Inheritance.**
  - A thread started from a project page, or from a schedule or trigger with a project, gets
    that project; one a teammate starts (`start_thread`), the project it names, else its list's,
    else its starting thread's (docs/hand-offs.md).
  - A thread started anywhere else gets none, unless the composer's picker sets one.
- **Moving a thread** to another project, or out of one, sets `projectId`. Its next turn
  gets the new context. Earlier turns and the thread's summary stay as they were.

### Project chat

Behind the `project_chat` feature, each member may have one chat per project, whose teammate leads the
work there: [project-chat.md](project-chat.md).

## Mentions

A project is mentionable like a teammate or a repository: `@[Acme web](project:<id>)`.

- The composer's and the document editor's `@` menus list projects (not archived),
  second after teammates. In messages and documents the chip opens the project page.
- Every thread's spec carries the workspace's projects (`projects`: name, id,
  shortened brief, folder, repositories), and the teammate's instructions list them,
  so a mention of any project can be followed, not only the thread's own.
- Mentioning a project does not move the thread into it: the project picker does.
- Messages from before projects used `project` for a repository, with an
  `owner/name` id. `isLegacyProjectMention` tells them apart by the slash, and
  they still render as repositories.

## Interface

### Sidebar (option B)

```
Support · Acme            ⌄
Search…
Work
  Today
  Tickets
  Threads
  Pull requests
  Library
  Routines
Projects                  +
  A  Acme web
  B  Beta app
AI teammates              +
  Chief
  …
Workspace settings
```

- Work pages stay global, each gaining a project filter that includes "No project".
- Setup pages (Connections, Secrets, Security, AI accounts, Computers) move under
  **Workspace settings**, a collapsible section at the bottom of the sidebar, open
  while one of its pages is showing. They are not about any project.
- The Projects label links to `/app/projects`, which lists every project, the
  archived ones in their own section. Archived projects leave the sidebar.

### Project page

`/app/projects/<id>` is one page, with no tabs (2 Nov 2026). It says what only the project
can say, and leaves what the rest of the dashboard already shows: its threads are in the
sidebar (clicking the project filters them), what needs a person is in the sidebar and on
Today, and its pull requests, files and routines are the workspace's pages, filtered on it.

- **Header:** icon, name, brief on one line, and the library folder with its file count,
  which opens the library at that folder. A settings button (gear) opens `…/settings`; on
  the settings, the same button goes back.
- **Composer:** a new thread in the project, as before.
- **Lists:** the project's lists (those whose file is under its folder, docs/lists.md),
  the ones something moves on (an item in progress or waiting on a person), else the last
  changed, four at most. "All" opens Lists. With none, a line says how to start one.
- **Runs on its own:** its playbooks, schedules and triggers, a dot for each one's health
  and when it runs or last ran. "All" opens Routines filtered on the project.
- Whichever of the two has something comes first.
- **Decisions:** its specs, notes and designs with their status (see Decisions below), Open
  ones first (draft, accepted, and any that looks behind), then Shipped and All. A row opens
  the file, or the design. A project with none shows nothing.

The settings (`…/settings`) are one page in sections, with a nav beside them that follows the
scroll (a row above them on a phone): **General** (name, logo or letters, website, brief, library
folder), **Repositories** and their saved previews (once a tab of their own), **Code review**,
**Apps** (preferred accounts), **Email** (mailboxes), **Memory**, and **Archive or delete**
(2 Nov 2026). Each change saves on its own, as the workspace's settings do: a text field when it
loses focus, a choice at once; there is no Save button.

- **Set up the project:** a checklist above the sections while something is missing: the brief, a
  library folder, a repository, a saved preview. Each missing step scrolls to its field. It goes
  once all four are done, or when someone hides it (for that project, in that browser, since a
  project without code never links a repository).
- **Preferred accounts:** one choice per App that has more than one account (grouped by App, so two
  custom MCP servers are never offered as alternatives), "Let the teammate pick" by default. Apps
  with a single account are only counted: there is nothing to choose. Picking an account replaces
  any other preferred account of the same App; preferences on single-account Apps stay as they are.

The old tabs' addresses still work: `…/threads` opens the project page, `…/pulls` the Pull
requests page and `…/routines` the Routines page with `?project=<id>`, `…/library` the
library at the project's folder, `…/repos` the settings at `#repositories`. The Pull requests
and Routines pages read `?project=<id|none>` as their opening filter.

What the page showed before and why it went: the latest threads and Needs you repeated the
sidebar; the pull requests box repeated its tab, and for a project with an old repository
listed years-old pull requests; Context (brief length, memory lines) repeated the settings;
This week's numbers led to no decision.

### Decisions

A project's library folder holds two kinds of documents, kept apart (5 Nov 2026, from the
trial on Brigade's own folder: `Projects/Brigade/decisions/project-library-spec.md` in the
library). A **decision** (a spec, a proposal, a note, a design) says what was chosen and why, at
a date, with a status; once shipped it is history. The **reference** says what is true today:
the repository's `docs/` for a project with code, `reference/` in the folder otherwise. How
teammates file them is the built-in skill `brigade-library` (docs/skills.md), which an admin can
turn off.

Nobody keeps an index: Brigade reads the status from the files (`src/decisions.ts`,
`GET /api/projects/:id/decisions`), from the `text` the library already keeps for search.

- **A spec's status line** is its third line: `Spec, 2026-10-19. Status: shipped (#241). …`,
  one of six words (draft, accepted, shipped, paused, dropped, superseded), always English
  (`parseStatusLine` in `packages/contracts/src/decisions.ts`). Any Markdown file under the
  folder with such a line is a decision; one under `decisions/` without it shows as **No
  status** (its `README.md` aside), so it gets fixed rather than missed.
- **A design's status** is in its `design.json`: `status`, same words, and `pullRequests`.
  A design with one is a decision; one under `designs/` without it shows as No status.
  Options (`*.options/`) are not decisions.
- **Flags** say what looks behind: still draft or accepted though a pull request linked to it
  (below) is merged; shipped with no reference named on its line (a path in backticks, or a
  link).

**A merge ships the spec.** `github_create_pull_request` takes
`specs: { ships: [path], partOf: [path] }`, library paths of Markdown files or design folders,
kept as `SpecPull` rows when the author may change them; a path it may not is told back in the
thread. When the pull request is merged (by Brigade or on GitHub), `settleSpecsOnMerge`
writes its number on each, under the file's lock, credited to its author: those it `ships`
get `shipped`, the others keep their status. Each link is settled once done, or for good when
the file is gone, out of the author's reach, or has no status line to change (the thread is
told to fix it); the others are tried again every 10 minutes (`spec-merge-sweep`). Its thread
is told what changed and asked to name the reference on each shipped spec.

### Repository page

`/app/pulls/<owner>/<name>` is new. It shows a repository's open PRs and its saved
preview, whether or not the repository is in a project. The project's settings link to
it. Saved previews leave the Computers page: `<SavedPreviews />` comes out of
`apps/web/app/app/computers/page.tsx`, and `docs/previews.md` is updated to match.

### Composer

The new-thread form has a project picker, never required. It defaults to
the project the person is in, else "No project".

## From a website

A new project may start from its website. The dialog shows only the address first; once it is
given (pasted, Continue or Enter), each step shows as it runs (reading the site, finding its
logos, writing its name and brief), and the fields appear filled in, to edit. They are not there
while they are being filled, so nothing typed is lost; "Fill it in myself" stops waiting.

- **A first guess** comes from the HTML, read by the API (`src/project-sites.ts`): the name from
  `og:site_name` or the title, the meta description, and the logos the site offers, best first:
  `apple-touch-icon`, the manifest's icons, `<link rel="icon">`, the `<img>` and `<svg>` named
  "logo" or linking to the home page, `og:image`, `/favicon.ico`. Only public HTTPS addresses,
  every redirect checked, a size cap per read.
- **The name, the brief and the logo** come from the member's own account, never another's: the
  API sends the site's text (home page, plus `/about` or `/pricing` when linked) and each logo
  said in words (where it is, its alt, its file) to a runner where the member has an account with
  usage left (`project.describe`, protocol 24). The run uses the harness's small model with no
  tools at all, since the text is a stranger's, and answers in JSON. With no such account or
  computer online, the first guess and the site's description fill in, and the dialog says why.
- **The logo** is shrunk by the dashboard to 256 px at most (some sites serve a 2 MB PNG for a
  28 px logo), kept in the bucket (`project-logos/<projectId>`) and shown instead of the icon
  everywhere; settings can upload another, take it from the website again, or remove it. Deleting
  the project deletes it.

## API

- `GET/POST /api/projects`, `GET/PATCH /api/projects/:id`, archive and unarchive.
  Any member creates and edits a project; it is audited like other workspace changes.
- `PUT /api/projects/:id/repositories`: replaces the list. Only repositories that
  `workspaceRepositories` returns are accepted.
- `GET /api/projects/:id/overview`: the overview's sections in one response.
- `?project=<id|none>` on the threads, tickets, pull requests, schedules and triggers
  lists.
- `PATCH` on a thread accepts `projectId`, so items can be moved.

## Edge cases

- **Archiving a project** keeps its threads, folder and repository links. Its
  schedules and triggers keep firing; the project page says so, and pausing them is a
  separate action.
- **Deleting a project** sets `projectId` to null on its threads, schedules and triggers,
  and deletes its repository links and memory file. The library folder and the
  repositories stay.
- **A project folder moved or renamed** in the library updates `Project.folder` in the
  same transaction as the path rewrite.
- **Teammates creating schedules** from a project thread give the schedule that project.
  When the thread moves to another project, its child threads and the schedules reporting
  to it move with it.

## Not now

- Per-project caps, connection access or member visibility. These are signs a workspace
  is needed instead.
- A project scope switcher (option A). It could be added on top: selecting a project
  would scope the work pages until cleared.
- Tags, or an item in several projects.
- A `Repository` table, until renames or per-repository state call for it.
- Per-project saved preview overrides.

## Status

Built in that order (migration `20261012150000_projects`). Checked on a test API
and web build: creating, linking repositories, moving threads and tasks, the
filters, archiving, deleting, and the project's spec, instructions and memory
prompt. Threads that actually ran in a project, and the memory step choosing the
project file in a live run, are not tested yet. Cloud computers get the runner side
(project section, project memory) once the runner bundle is rebuilt.

## Build order

1. Schema and migration: `Project`, `ProjectRepository`, `projectId` columns,
   `project_memory`.
2. API: project CRUD, repository links, the `?project=` filter on lists, moving items.
3. Sidebar: the Projects section, and setup pages moved under Workspace settings.
4. Project page: Overview, then tabs reusing the existing lists.
5. Thread spec and runner: brief, project memory, folder, repositories, preferred
   connections. The memory step chooses the project file.
6. Repository page; saved previews leave Computers.
7. Design system target; schedules and triggers with a project.
