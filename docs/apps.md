# Apps

An **app** is a small web app a teammate makes and saves in the library: a dashboard for a campaign,
a board to review and approve generated clips, a tracker, a form that feeds a thread. People open it
beside a page or a thread and work in it. Where a design is for looking at, an app is for doing:
through `window.brigade` it lists library folders, keeps state, calls App accounts people attached
to it, and sends messages to its thread.

Apps are behind the `apps` feature (docs/feature-flags.md) while the team tries them.

## Names

Apps were called tools until 27 Nov 2026; the code still calls them tools (`ToolView`, `ToolState`,
`tool-view.tsx`, `toolFolderOf`), since `App` there already names connected apps (the `App`
model, `/api/connections/apps`). What people and teammates see says app: a `<name>.webapp`
folder with `app.json` (not `.app`: Finder takes a folder so named for an application, and the
library's copies are on Macs), `save_app` and `read_app_state`, the `brigade-apps` skill, the
`apps` feature and `/api/apps/*`. In the dashboard, the integrations people connect (App accounts)
show as **Connected apps**, so that **Apps** names these. "App" with a capital in this document
means a connected app.

## What a member sees

- **Library → Apps**: every app, newest first, with its picture. In Files, an app's folder is one
  row ("App · …") that opens it. From the library, an app opens in the document panel, as a
  Markdown document does: it stays open from page to page, and Minimize (⌄, ⌘.) folds it into
  the panel's round button, its page kept as it was. A thread's mention of it opens it beside
  the thread.
- **The app's panel**: its page fills the panel (Expand for the whole window). The title's menu
  says who made it and where its messages go, opens it in the library or in a new tab (outside
  Brigade, where its calls fail), and reloads it.
- **Kept while away**: an app beside a thread stays loaded, hidden, while another thread shows,
  as a thread's preview does (`apps/web/components/kept-previews.tsx`): back on the thread, its
  page is as it was left (what was typed, where it was scrolled), not loaded again. The latest
  three hidden ones are kept; one closed, or replaced by another file beside its thread, goes. A
  app minimized in the document panel is kept hidden the same way until it is back.
- **Ask <teammate>**, outside a thread: talks about the app as about any library file, in the
  thread that saved it last when the member may write there, else in a new thread with the
  teammate that saved it; the reply box holds the app's mention. On a wide screen the app moves
  to the document panel first, so it stays beside that thread.
- **Select an element** (the pointer button, once the page says it can): as in a thread's preview
  (docs/previews.md), a click on an element of the app puts it in a thread's reply box, with its
  picture, for the person to say what should change there and send it with their other edits. It
  goes to the thread the app is beside, else, in the document panel, to the thread open last
  (`apps/web/lib/element-pickers.ts`); with none open, the button opens the app's thread first,
  as Ask does, when the person may write there. Otherwise it does not show: a new thread's
  composer takes no elements until its first message is sent. Its `page` is the app's file in the library (`<folder>/index.html`), never the
  page's address, which carries its token. The sandbox host adds the same script as the preview's
  proxy to the app's pages, after the bridge (`elementSelectScript` in contracts'
  `element-select.ts`), and serves modern-screenshot under the app's own address
  (`/t/<token>/__brigade/screenshot.mjs`, from `src/generated/screenshot.ts`), the only place its
  scripts may come from. The page's origin is opaque, so the library cannot read default styles
  from a frame of its own: it writes every style out instead.
- **Its mention** opens the app, wherever it is clicked: in a message, the reply box or a
  document. The document panel shows an app's folder, or its `index.html`, as the app.
- **Accounts**, when the app asks for Apps: each App it asks for, the accounts attached for it,
  and those the member may attach. A warning shows on the button while one is missing, or while
  the app changed since its accounts were attached.
- **Share**, in the panel's bar (and Share publicly… in a Library card's menu): the app's public
  link, live for anyone who opens it (Public links, below).
- **Confirmations**: before an app writes to an App, or sends a message to its thread, Brigade
  asks in a dialog of its own, outside the app's frame: the operation, the account and its input,
  or the message. Nothing goes unless the person allows it.

## How a teammate makes one

The `brigade-apps` skill (apps/runner/src/instructions.ts), for teammates who can save to the
library in threads whose starter has the feature. An app is a folder on the teammate's computer:

- `index.html`, its scripts, styles and assets, linked by relative paths;
- `app.json`: `title`, `description`, `reads` (library folders it lists and loads; its own
  always), `apps` (Apps it calls: `{ kind, access: "read" | "read_write", why, operations }`,
  `operations` the names of those it calls, `queries` its reads by name (Queries, below))
  and `hosts` (public APIs its script calls directly, as
  https origins). Lenient: a bad entry is left out, and an `operations` it cannot read allows none.

A `<script src="https://…">` from a public CDN is pinned as `save_app` saves the app
(`apps/runner/src/pin-scripts.ts`): the runner downloads it, checks it against the tag's
`integrity` when it has one, saves it in the app's `_pinned/` folder (named by its content's hash)
and points the tag there, with `data-pinned-from` saying where it came from. Only real script
tags are, as an HTML parser finds them: not a `<script-…>` custom element, nor one written in a
comment, CDATA, a `<textarea>` or another element whose content is text. Pins are saved before the
pages that point to them. Named by content, a pin is never written over with other bytes: a page
saved before keeps loading what it was saved with, whatever its CDN sends later or another save
pins. Nothing is ever removed by a save, since a page saved before may still load a pin; those in
the library that a save neither has nor pins are named in its result (`pinnedBefore`). Every file of the folder is saved, its
pins too: nothing a page may load is ever left out. A copy of the saved app keeps the pins of
earlier saves; when they take it past 200 files, `save_app` refuses and names those no other file
of the folder mentions, for the teammate to remove. Pages are read one at
a time, and only those rewritten are kept (20 MB in all); one over 2 MB is not looked at. A pin's
name is cut to fit the library's 500-character paths. The folder on the
teammate's computer stays as it was, so each save downloads the scripts again. A script that
cannot be pinned stays as it was, refused when the page opens as before, and `save_app` says why
(`notPinned`): not https, not one of the CDNs (`PINNED_HOSTS`: jsdelivr, unpkg, cdnjs, esm.sh,
jspm, Skypack, jQuery's, Google's, Tailwind's, d3js.org, Plotly's), an answer that is not a script,
over 5 MB (20 MB and 20 scripts a save), bytes that do not match its `integrity`, or a module that
imports other files.

`check_design` renders it like a design, with the bridge added as outside Brigade
(`brigade.inBrigade` false: the app shows sample data). `save_app` saves the folder to a library
path ending in `.webapp` (with a `thumbnail.png` when Chrome is there) and returns the mention of its
`index.html`, labelled with the folder, which opens the app. `read_app_state` gives the teammate an
app's shared state and the own state of the person the thread works for.

## The bridge

The sandbox host adds a script first in the head of an app's pages (`toolBridgeScript`,
`@brigade/contracts` tool.ts). It gives the page `window.brigade`:

| Call                                      | What it does                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `me()`                                    | The viewer: `{ memberId, name }`.                                                                            |
| `files.list(folder)`                      | The files of a folder `reads` lists, each with a `url` on the sandbox host (a few hours).                    |
| `state.get/list/set/delete`               | The viewer's own keys; `list(prefix, { after })` gives `{ entries, next }`, about 1 MB of values a page.     |
| `shared.get/list/set/delete`              | Keys shared by everyone who opens the app; `set(key, value, { version })` writes over the version read only. |
| `apps.list()`, `apps.operations(account)` | The attached accounts, and an account's operations with their input schemas.                                 |
| `apps.query(name, values, account?)`      | Runs one of its `app.json`'s queries, filled in by the API with typed values (Queries, below).               |
| `apps.call(account, operation, input)`    | Calls an operation (named as the teammate's own app for it); an account by kind or id. For writes.           |
| `thread.send(text)`                       | Sends a message to the thread, as the viewer, said to come from the app.                                     |
| `badge.set(count)`, `badge.clear()`       | The app's count on its own icon, once installed on a Mac (below); `{ shown }` says whether it shows.         |

Each returns a Promise and rejects with an `Error` whose `code` says why when it matters
(`conflict`, `declined`, `tool_changed`, `not_declared`, `not_usable`, `no_account`, `no_thread`,
`app_error`).

The page talks only to the dashboard around it: its origin is opaque, it has no cookies, and its
CSP lets it call nothing of the API (`toolCsp`). As it runs, the bridge opens a `MessageChannel` of
its document's own and sends the dashboard one end, with the key the host wrote into the script for
the app's address (`bridgeKey`, which the dashboard gets with the view). A frame keeps its window
when it navigates, so a check on the window alone would let a site the app links to inherit the
bridge: without the key, no channel opens. Calls and answers go over that channel only, so an answer
never reaches a document that replaced the page; the page says `bye` as it goes, and what it was
waiting for (a question to the person included) is dropped. The dashboard
(`components/tool-view.tsx`, `lib/tool-host.ts`) checks each call again and makes it with the
person's session (`/api/apps/*`).

## Queries

An app reads through queries its `app.json` writes in full, never through text its page builds. In
an `apps` entry, `queries` names each: `{ "visits": { "operation": "posthog_execute-sql", "input":
{ "query": "SELECT … >= toDateTime('{{from:date}} 00:00:00')", "context": "Daily visits" } } }`.
Its strings hold typed parameters `{{name:type}}` (`date`, `datetime`, `int`, `number`, `word`:
short values that cannot end a quoted string or add to a query; no free text). The page runs one
with `brigade.apps.query("visits", { from: "2026-11-01" })`; the API fills it in (`fillQuery` in
contracts: every parameter given, of its type, and no other, else `bad_params`) and calls the
operation as `apps.call` would, reads only (`POST /api/apps/query`, `queryTool`). Queries are in the
hashed files, so changing one waits for the app to be allowed again. `apps.call` stays for writes,
which a person confirms, and members' own reads; through a public link it is refused
(`use_query`): there only queries run.

## Public links

A member shares an app through a public link (docs/public-links.md), and it stays **live** for
whoever opens it, signed out: the numbers it reads through the workspace's accounts are as fresh as
for a member. Since its bridge has no person behind it, the server decides what it may do
(`apps/api/src/public-tools.ts`), never the app:

- **Who acts.** The link acts as its sharer: the member who turned it on, or last chose what it may
  call (`createdByMemberId`). Its calls run with the accounts attached to the app, as that member's
  calls through the app would (a personal account of someone else's is not offered), and the link
  answers as off once they leave, become a viewer or lose the `apps` feature.
- **What it may call.** Only the app's queries (Queries, above), of reads. Nothing to pick: Share
  shows each account the app uses on the member's behalf (`GET /api/library/:id/share/app`), and
  turning the link on keeps the reads that its `app.json` names in that App's `operations`
  (`namesOperation`) and that some of its queries run; writes never. An App asked for without
  `operations` gives none. A read the app makes without a query does not load through the link,
  and the panel says so. They are kept on the link (`LibraryShare.appOperations`), with the
  app's files then (`appRevision`): once the app changes, its public calls are refused
  (`tool_changed`) until a member shares it again, even if its accounts were allowed again for the
  dashboard. The page, its files and the folders it reads are served from the app as checked
  against `appRevision` at that request (`serveToolFile`'s `snapshot`), and a call is made only on
  that same app (`callToolOperation`'s `revision`): a save in between, even one whose accounts
  were allowed again at once, never runs or opens a folder through the old link. A query of an
  operation outside the list is refused (`not_allowed`), and a write is refused even if one
  got in (`read_only`, `callToolOperation`'s `readOnly`). The page names accounts by references of
  the link's own (`account-1`) or their App's kind: no account's or member's id is published.
- **Only the app's own queries.** A visitor's page asks a query by name with values
  (`/api/shared/:token/app/query`, `publicQuery`), filled in on the server from the `app.json`
  shared. A value of the wrong type, or a parameter the query does not take, is refused
  (`bad_params`) before it is counted or made, and an operation with an input of the page's own
  (`/app/call`) never runs (`use_query`). So a link to an app that runs SQL runs only its own
  SQL, whatever a visitor sends.
- **Nothing written.** State is the shared keys, read (`state.get` and `state.list` with
  `shared`); a visitor's own keys are always empty, and a write is refused. No message to the
  thread, no badge. Library files only from the folders `reads` names, under the link's own
  address (`/s/<token>/_library/<path>`).
- **Limits.** 60 App calls a minute through one link and 20 from one visitor (a member's is 120),
  counted in the database: each call is an audit entry (`tool.public_call`, as the sharer, with the
  link's id, the operation and a keyed hash of the visitor's address, never the address) written
  before it runs, by one statement after a lock on the link, so a burst never passes the last
  place twice. Beside that, 240 requests a minute from one visitor in each API process.
- **Off at once.** Every request of the link reads its row and its sharer: turned off, or its
  sharer gone, its view, calls, state, files and page answer 404 from the next request. Nothing it
  serves is kept by a browser (`no-store`), and large or media library files are streamed through
  the API rather than through a signed bucket address that would outlive the link.
- **Where it runs.** On the sandbox origin under `/s/<token>/` (`sharedAppFiles`), as a shared
  design, with the app's CSP (`toolCsp`, scripts from that address only) and a bridge key of the
  link's own; no select mode. The public page (`apps/web/app/s/[token]`, `components/public-app.tsx`,
  `lib/public-tool-host.ts`) is the bridge's other end: it posts to `/api/shared/:token/app/call`,
  `/operations`, `/state` and `/files` without credentials. The page has no cookie and reaches
  nothing of the API beyond those routes.

## Installed apps

In Brigade.app (apps/desktop), an app can be installed on the computer, so that it opens in a window
of its own, from an icon of its own, as Chrome's installed web apps and Claude's installed
artifacts do. Behind the `apps` feature, like apps themselves. Not in a browser: a web install (a
PWA manifest per app) is a separate change.

- **What a member sees.** The app's title menu (`components/tool-view.tsx`) has **Install as app**
  (marked Beta), in Brigade.app's dashboard window only, when its bridge has `apps` (an older
  Brigade.app shows nothing). Brigade.app asks first, in its own dialog ("Install “Clip review”
  as an app?"), then opens the app. Once installed, the menu has **Open in its own window** and
  **Uninstall from this computer** instead.
- **The window** shows the dashboard's `/app/apps/window?path=<folder>&id=<index.html id>&workspace=<id>`
  (`app/app/apps/window/page.tsx`): the app alone (`ToolWindow`), its Accounts button and the
  confirmations, without the panel's Ask, Select, library link or minimize. It loads in Brigade.app's
  own session: no second sign-in. The window stays on that page: any other dashboard address
  opens in the dashboard window, a signed-out page included.
- **Its app, by id.** It finds the app by its document id only, so an app moved in the library
  still opens. Every request for an app names its id beside its folder (`id` in contracts'
  `ToolId`: the view, state, files, operations, calls and accounts, from the panel and the window
  alike), and its page's signed address carries it too: once another app is saved at that folder
  (the app moved, its folder reused), the requests answer 409 `app_moved` and the address 410,
  never the other app. The address serves its files from one read of the folder, the entry
  checked in it, so a move while a page is asked for never mixes the two. The window then looks the id up again. A deleted app says so,
  with an Uninstall button; a lookup that fails (offline, the API restarting) offers to try
  again. Never the folder it once had: another app may be there now.
- **Its workspace, pinned.** Every call of the window carries `x-brigade-workspace: <id>`
  (`pinnedWorkspace` in `lib/api.ts`), and the API makes it in that workspace, whichever the
  session shows, after checking the person is a member of its organization now (refused
  otherwise, never taken for the session's: `userFrom` in `apps/api/src/scope.ts`). The session
  is never switched: the dashboard window stays where it was, and two app windows of two
  workspaces, even of two organizations, each keep to their own. The window needs no AI account
  of the person's (no onboarding there). Access taken away (removed from the organization): the
  window says so, with Uninstall, rather than trying again.
- **Its bridge** (`preload.ts`) has `info` (`window: 'app'`), `apps.setBadge` and
  `apps.uninstall` (its own app only) only: no
  captures, no sign-in, no notifications, no computer use (`ipc.ts` refuses them to an app
  window). The dashboard there behaves as in a browser (`desktopBridge()` is undefined;
  `appWindowBridge()` gives the badge).
- **The icon** is drawn by the dashboard (`lib/desktop-apps.ts`): the app's `thumbnail.png`
  cropped to a square, or a gradient of its own with the title's first letter, in a rounded
  square (with macOS's margin on a Mac), 1024px. Brigade.app reads it as an image and writes each
  system's format.
- **Names.** The title as a file name every system takes; " (<workspace>)" when an app of that
  name from another workspace is installed; " (App)" when it would pass for Brigade's, Apple's,
  Microsoft's or a system app; " 2", " 3"… when the name is taken. Nothing is written over.
- **What Brigade.app keeps**: `installedApps` in `~/.brigade/desktop.json` (`installed-apps.ts`):
  for each install a random install id (16 bytes, hex), the app's document id and folder, its
  workspace, the path of what was written, the bundle's cdhash on macOS and the icon's path on
  Windows and Linux. A bundle, shortcut or entry deleted by hand is forgotten the next time the
  list is read. Brigade's menu (the menu bar's, and the app menu's File on macOS) lists them under
  **Installed apps**, each with Open and Uninstall…, even once the app is gone from the library.
- **Only what is still Brigade's.** At each start, and before launching a shim, Brigade checks
  that what the list names is still what it wrote, and never a link: the bundle's install id and
  its signature, whole (`codesign --verify --strict`) and with the cdhash kept; the shortcut's
  arguments; the launcher entry's install id (rewritten through a file beside it, renamed over
  it). Anything put in its place is
  forgotten and left as it is: never rewritten, signed, launched or removed. A second Install of
  the same app while the first asks does nothing; settings that could not be saved take back
  what the install just wrote.

### macOS: an app shim

Electron 45's app shims (`app.startAppShimServer`, `AppShimHost`, `BrowserWindow({ appShim })`,
marked experimental), as Chrome and Claude use (`app-install-mac.ts`, `app-windows.ts`):

- `~/Applications/Brigade Apps/<name>.app`: `Contents/MacOS/app` is a copy of Electron's
  `app_shim_loader` (`Electron Framework.framework/Versions/A/Helpers/`), its Info.plist names the
  install (`BrigadeAppInstallId`, bundle id `ai.brigade.desktop.app.<installId>`) and Brigade.app
  (`ElectronAppShimHostPath`, `ElectronAppShimHostBundleIdentifier`, `ElectronAppShimServerName`
  `brigade-apps`, `ElectronAppShimHostArguments` `--app-shim`), its icon is an .icns made with
  `sips` and `iconutil`. It is made in Brigade.app's own folder, signed ad hoc on the Mac
  (`codesign --sign -`, its cdhash kept), then moved in under a name claimed first, registered with
  Launch Services and opened. The folder is refused when it is a link or someone else's.
- Launched, the shim loads Brigade.app's framework and connects to it, starting it first if it is
  closed: Brigade then starts with `--app-shim`, without its own window or Dock icon until one of
  its own windows opens (`startHidden`). Brigade.app gives a window only to a shim whose bundle
  names a known install and whose running process has that install's cdhash
  (`satisfiesCodeRequirement('cdhash H"…"')`, which binds its Info.plist too); any other is told
  to quit. Any process of the account can connect to the server, so nothing opens without both.
- The window is made in the shim's process: its own Dock icon, ⌘-Tab entry, menu bar (the app's
  name with Open in Brigade, which opens it in the library by its id and in its workspace
  (`/app/library?app-id=…&workspace=…`; the dashboard switches to it first, even in another of
  the person's organizations, and says so when the app is gone or no longer theirs), Uninstall…, Hide and Quit; Edit; View; Window) and badge
  (`brigade.badge.set`). Closing the window quits the shim; its Dock icon, clicked, opens it again.
- Updates keep Brigade.app's path, so shims keep working. A Brigade.app that moved rewrites each
  shim's host path at start and signs it again. A shim launched after Brigade.app was updated
  while running cannot connect (`app-shim-version-mismatch`): Brigade offers to restart.

### Windows: a Start menu shortcut

`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Brigade Apps\<name>.lnk`
(`app-install-win.ts`): Brigade's executable with `--app=<installId>`, an .ico of 16 to 256px
(PNG entries, `encodeIco`) and the AppUserModelID `ai.brigade.desktop.app.<installId>`. Launched
with Brigade closed, Brigade starts without its own window; running, `second-instance` gets the
argument. The window gets the same id and the relaunch command (`setAppDetails`), so the taskbar
gives it its own button, with its icon, which pins and relaunches the app. Brigade's own count
stays off it: Electron draws `app.setBadgeCount` on every window's button, so Brigade takes it off
the apps' windows again, and its dashboard sets the count through the bridge only, never the
Badging API too (`badge.ts`, `components/notifications.tsx`). A Brigade that moved rewrites the
shortcuts' target at start.

### Linux: a launcher entry

`~/.local/share/applications/brigade-app-<installId>.desktop` (`app-install-linux.ts`): Exec runs
the AppImage (`$APPIMAGE`) or Brigade's binary with `--app=<installId>`, Icon is the app's PNG in
Brigade's own folder, `StartupWMClass=brigade-app-<installId>`. Rewritten at each start, since an
AppImage's path changes with updates. On X11 the window's `WM_CLASS` is set to match before it is
shown (through the `x11` package), so the dock groups it under its own icon. GNOME Shell reads a
new entry only 5 s after it is written, so a window opened right after its install first groups
under Brigade's icon: any window of it open then sets its WM_CLASS again 7 and 15 s after the install, and Shell then moves it to its
own (`WM_CLASS_AGAIN_MS`). On Wayland a window
can't be given its own app id: it groups under Brigade's icon, and its launcher entry still opens
it. No badge on Windows and Linux (`badge.set` answers `{ shown: false }`).

### Uninstall

From the app's menu in the dashboard, Installed apps in Brigade's menu, its own window when its
app was deleted, or Uninstall… in its own menu on macOS, after Brigade.app asks. Only what the list names is removed, after checking it is Brigade's: a bundle in the apps
folder whose `BrigadeAppInstallId` matches, a shortcut in the Brigade Apps folder whose arguments
name the install, an entry of Brigade's whose `X-Brigade-App-Install-Id` matches.

### Checked

Unit tests (`apps/desktop/test/installed-apps.test.ts`): the list, `--app=`, names and imitation
names, the Info.plist and its escaping (read back by `plutil` on macOS), the `.ico`, the desktop
entry's quoting (and `desktop-file-validate` on Linux). The packaged app's smoke test
(`test/e2e/smoke.mjs`, CI on the three systems) installs an app through the bridge, checks what
was written (the signed shim and its plist; the shortcut read back; the entry validated), the app
window's bridge, and uninstalls.

## Decisions

- **An app is a library folder, served like a design.** Same sandbox origin (`DESIGN_URL`), same
  kind of signed four-hour address, under `/t/<token>/` with a key of its own (a design's address
  never opens an app). Library files it reads are under `/t/<token>/_library/<path>`, only in the
  folders it declares, served never to run (`content-security-policy: sandbox`); video and large
  files from the bucket's own address. No hosted backend: an app is a page, its data is Brigade's.
- **An app may go fullscreen and play sound.** Its frame, in the dashboard and behind its public
  link, carries `allow="fullscreen; autoplay"` (`TOOL_FRAME_ALLOW`, `lib/tool-host.ts`), so a deck
  or a film made as an app can be presented, and its sound can start without a click in the frame
  once the person has clicked in the page around it. In the desktop app, a frame on another origin asks the session's permission
  handler itself; it grants fullscreen when the window's page is the dashboard
  (`apps/desktop/src/windows.ts`), and Chromium only lets the frame ask when that `allow` is there.
- **State is not a library file.** Each save of a library file is a new version, and two people
  saving one file overwrite each other. `ToolState` keeps a key's JSON per app (by its
  `index.html` document, so it follows the app when it moves) and per owner: `shared`, or a
  member. A write over a version is one conditional statement; a key that changed meanwhile answers
  409 with what is there now. A deleted key stays as a tombstone, one version on, so a write over
  a version read before it was deleted (and made again) is refused too. Up to 100 KB a value and
  2000 keys an owner. A listing reads the values' sizes first and only as many values as fit in
  about 1 MB (a page, with `next`): an API isolate has 128 MB in all. Viewers keep their own state
  and read the shared; they change nothing everyone sees.
- **Apps through operations, not a proxy.** An app calls an attached account's operations by name,
  the same catalog teammates use (`grantOperations`, `connectors`, `mcpOperation`), never a URL with
  a token added. Brigade knows which operations write, and no credential ever reaches the page.
  Operations that send files, and Brigade's own Apps (Email), are not available to apps.
- **An app declares each operation it calls**, as Claude's artifacts declare each connector tool
  they call. An App's `operations` in `app.json` is what the person attaching an account sees
  ("Only calls …", per account as the API decides it: `operations` on the view's accounts, null
  for any). Attach and Allow send the view's `revision` (its files' hash) and are refused (409
  `app_changed`) once the app changed since, so what is allowed is what the panel showed. Those
  operations are the only ones its page may list (`apps.operations`) or call: any
  other is refused before anyone is asked to confirm it (403 `not_declared`). The list is in the
  hashed files, so a save that widens it waits for the app to be allowed again. Left out, every
  operation of the attachment's access, as before it existed; a list it cannot read allows none.
  Two entries of one App: what either lists, or any operation when one lists none
  (`declaredOperations` in contracts).
  Claude also asks each viewer to allow an artifact, since each viewer's own connectors run there;
  here the account is attached once by who may give it, so that would add a click and no guard.
- **Attaching an account is giving it.** Every member who may use the account can then call it
  through the app, so attaching follows giving an account to a teammate: its owner, or an owner or
  admin for a shared one; a personal account only by its owner. Calls follow using an account in a
  thread: a shared account for every member (not viewers), a personal one for its owner only.
- **A changed app asks again.** An attachment keeps the hash of the app's files (its picture
  aside). Once a save changes them, the app's code may do something else than what the person who
  attached the account saw: its calls are refused (`tool_changed`) until a member who may attach the
  account allows the app again. This is the guard against an app's script being changed to send an
  account's data elsewhere: a sandboxed page can always load an image from anywhere, so the CSP is
  not one. So that the hash is the code that runs, scripts come only from the app's own address
  (`script-src` its `/t/<token>/` path, and scripts written in its pages): no script loaded from
  a CDN as the page opens, which can change without the app changing, no `eval`, no script from a
  `blob:` or `data:` address. A CDN script is pinned when the app is saved instead (above): its
  bytes are then one of the app's files, in the hash, and a CDN that changes it later, or a
  version tag that moves, changes nothing the app runs. Claude's chat artifacts load CDN scripts
  as they open, but reach no account; with an account behind the page, that would let whoever
  controls the CDN read what the account returns and send it away, so Brigade does not. Library files it reads, under the same path, are never served as a script type (with
  `nosniff`, a browser refuses to run them). An app's own code can still build a script from text
  it fetched on purpose: that is in the hashed code, for the person allowing it to see.
- **Writes and messages wait for the person.** A write needs a `read_write` attachment and the
  person's confirmation in the dashboard's own dialog (`confirmed`, which only the dashboard sends:
  the page cannot reach the API). A message to the thread too. Reads go without asking: what the
  page shows is what the person opened it for.
- **Limits.** 120 App calls a minute for each member through apps (in each API process). Writes
  through an app, and attaching, taking off and allowing accounts, are in the audit log
  (`tool.app_write`, `tool.account_attached`, `tool.account_detached`, `tool.change_allowed`).
- **Public links act as the sharer and only read.** Live, not a snapshot, as the member chose: a
  frozen copy of the page would show numbers of the day it was shared. So the person behind the
  bridge is the sharer, and the server enforces the rest (Public links, above).
- **Queries are written in the app, filled in on the server.** A page that builds its query
  lets whoever runs the page send another; checking a page's input against templates still let the
  page write the query. Named queries keep the text in `app.json`, hashed with the app, and take
  only typed values, the same for members and visitors. Recording the queries members' calls sent
  instead would break each day nobody opened the app (a query's date moves).
- **Nothing to pick when sharing.** Ticking reads asked the sharer a security question they could
  not judge; once only the app's own queries run, the safe set is known: its queries' reads.
- **Not yet.** A vault credential for an API without an App (a proxy that adds a key only for its
  base URL), and an app's own AI calls (the teammate is its AI: the app sends to the thread).

## Where it is

- Contracts: `packages/contracts/src/tool.ts` (manifest, requests, bridge script).
- API: `apps/api/src/tools.ts` (views, state, files, accounts, calls, the sandbox host's `/t/`),
  `apps/api/src/public-tools.ts` (public links: what they may call, their calls, `/s/` for apps),
  `apps/api/src/routes/tools.ts` (`/api/apps/*`, behind the feature), `ToolState` and
  `ToolAccount` (`prisma/schema.prisma`), `tool_state` in `src/library-calls.ts`.
- Runner: `save_app`, `read_app_state` (`apps/runner/src/harness/tools.ts`), pinning CDN scripts
  (`src/pin-scripts.ts`), the skill and section (`apps/runner/src/instructions.ts`), the bridge in
  `check_design` (`src/design-shot.ts`).
- Dashboard: `components/tool-view.tsx`, `lib/tool-host.ts`, `components/tool-gallery.tsx`, and
  apps in `components/library-browser.tsx` and `components/file-panel.tsx`; installing,
  `lib/desktop-apps.ts` and `app/app/apps/window/page.tsx`.
- Brigade.app: `apps/desktop/src/app-windows.ts`, `installed-apps.ts`, `app-install-mac.ts`,
  `app-install-win.ts`, `app-install-linux.ts`.
- Sample: the Acme workspace's `Projects/Fall launch/visual-review.webapp` (`prisma/seed-tool.ts`).
- Tests: `apps/api/test/tools.test.ts`, `apps/api/test/public-tools.test.ts`,
  `apps/web/test/tool-host.test.ts`, `apps/web/test/public-tool-host.test.ts`,
  `apps/desktop/test/installed-apps.test.ts`,
  `apps/runner/test/save-app.test.ts`, `apps/runner/test/pin-scripts.test.ts`,
  `packages/contracts/test/tool.test.mjs`.
