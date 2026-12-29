# The panel beside a thread

An expanded thread has one panel on its right, made of tabs: what the thread has
open there, one shown at a time. It replaces the preview's globe and the
details panel that each took the place of the other.

## Tabs

- **Surfaces** (`components/side-tabs.tsx`, `SURFACES`): Preview, Browser, Device,
  Changes, Files, Terminal, Computer, Side chat, Thread details (the Details tab). The + menu lists those
  that can work here, each with a letter that opens it while the menu is open
  (no bare-letter shortcut outside it). A surface that cannot work is never
  offered: Browser outside Brigade.app, Device on a cloud computer or without
  the `devices` flag, Changes with no code checked out, Terminal without the
  right to open one (`Thread.mayTerminal`), Computer on a member's machine.
- **Files** is the thread's folder on its computer as a tree (`CodeTree`, the one beside the
  code of a preview): folders load as they open, its filter finds files by name or, after
  `?`, lines; a file opens as a tab of its own. What the thread made is listed in Details.
- **Device** opens a tab per simulator or emulator, as t3code does: + opens a new
  one to pick its device in, named after it with its platform's mark while it runs
  (`components/platform-logos.tsx`). Each keeps its own view and stream while another
  shows (`DeviceTab` in `components/preview-panel.tsx`). A device that starts running,
  opened by the teammate or the member, comes in front in its own tab, else in a tab
  showing none yet, else in a new one (`sideOpenDevice`); one picked that another tab
  shows brings that tab in front instead (`deviceShown`). A new tab takes up a device the
  thread has open that no other tab shows. Closing a tab leaves its device running.
- **Files a thread names** (a design, an app, a file) open as tabs of their
  own. A Markdown file, the library's included, stays in its tab, shown exactly as the
  documents panel shows it: the same `DocumentView` (`components/document-panel.tsx`),
  with its menu, Save, sharing, history, undo, redo and Ask, less what the tab bar does
  (minimize, expand, close) and its name, which the tab's label gives: its menu is a ⋮ at the
  end of a header with no title. Other library files still open in the
  documents panel, in front of the tabs, which stay as they were behind it.
- **Remembered per thread, in this browser** (`lib/thread-side.ts`): the tabs,
  the one in front and whether the panel is open, under one localStorage key for
  the latest 200 threads. Tab rules are pure functions there, tested in
  `test/thread-side.test.ts`: a new tab opens after the one in front, closing
  the one in front brings the one before it. A tab dragged along the bar (past a
  few pixels, so a press stays a click), or moved with ⌥⇧←/→, takes its new
  place (`sideMove`).
- **One bar for every panel.** Each tab is the panel it was before tabs (the
  preview, the design canvas, the changes…), and `SideTabsSlot`
  (`components/side-panel.tsx`) makes the bar their first row. Inside it, a
  panel leaves out its own × and expand (`useInSideTabs`); the bar has them.
- **Kept whole, shown at once.** The panel is rendered by the dashboard, not
  the conversation (`components/kept-previews.tsx`): the preview, a design and
  an app as before, and the rest of the panel (`KeepSide`) for the latest six
  threads left. Every tab open stays in the page, hidden unless in front
  (`SideAway`), so going to another tab or thread and back shows it at once, as
  it was left: shells go on, browser pages stay where they were. Only the
  computer's screen, which streams, and a file other than the one in front,
  render again. A shell that ends while its thread is away closes its tab in
  what is remembered.
- **Showing it.** The round button at the thread's top right, or ⌥⌘B
  (Ctrl+Alt+B), shows or hides the panel; its dot says a preview or a device
  runs. The thread's title pill opens the Details tab, and closes the panel when
  Details is in front. With no tab open, the panel lists the surfaces.
- **⌘W in Brigade.app** closes the tab in front (or the document over it), never the
  window: the app's menu sends it to the page (`tabs.onClose` on the bridge). ⇧⌘W closes
  the window. In a web browser ⌘W stays the browser's.

## Side chat

A conversation beside the thread, in a tab of its panel, modelled on t3code's: ask a side
question while the thread keeps working.

- **Opening one.** "Side chat" (letter S) in the + menu, for who may write in the thread, on any
  thread that is not a side chat itself. `POST /threads/:id/side-chats` (`apps/api/src/side-chats.ts`)
  makes a thread of its own with no message yet: `Session.side`, under the thread (`parentId`), on
  the teammate asked last, the same computer, account (when it is the opener's), harness, model and
  effort, private and shared as the thread is. Titles go "Side chat", "Side chat 2"…; 20 per thread
  at most. A computer whose runner is older than protocol 66 (`SIDE_CHAT_PROTOCOL`) refuses it, and
  a message to one there too (`sideChatRefusal`); a command for one queued while its computer was
  away waits, pending, for a runner that is updated (`sidesFor` in `sendKept`), rather than reach
  an older one that would start it afresh in a folder of its own.
- **Where it works.** In the thread's own folder on that computer (`sideFolder` in
  `apps/runner/src/threads.ts`): it sees the thread's files and may edit them; it is not read-only.
  It keeps the instructions, memory and skills written there. While it works, the thread's folder is
  in use (`Threads.inUse`), so disk tidying never archives it under the side chat's turn.
- **Where it runs.** On its thread's computer only: it cannot move alone, and once its thread moved
  (or while it moves) it takes no message (`sideChatRefusal`): its folder and conversation are on
  the other computer now, and a new side chat opens there.
- **Where its conversation starts** (`sideStart` in `apps/runner/src/harness/index.ts`): on its first
  turn the runner reads the thread's saved state on that computer. Claude Code and Codex fork the
  thread's saved conversation when it is on the same account and harness (`SIDE_CHAT_ENV`, the
  bridge patches' `BRIGADE_FORK_KEEP`): Claude Code forks once, under a new session id the side
  chat then resumes; Codex forks into a thread it keeps, with the turn's own sandbox. Otherwise, and
  always on Pi and Antigravity, the new session is told the thread's conversation as written (its
  transcript). A fork that finds no conversation falls back to the written one.
- **What its first turn is also told** (`sideChatNote`, `sideDigest` in
  `packages/contracts/src/side-chats.ts`, built by code, no model): that it is a side chat, that
  the thread may still be running in the same folder, and not to continue or redo its task; then a
  digest of what the thread did since its last finished turn (the person's and teammate's messages,
  the tools it ran, failures), 8,000 characters at most, oldest lines cut first. The API builds it
  from the thread's stored events (`ThreadSpec.side.digest`) for the first turn only.
- **The tab** (`components/side-chat.tsx`) shows the side chat's own conversation and composer
  (`ThreadConversation` with `embedded`: no panel of its own, what it opens goes to the thread's
  tabs), a "Context from · <thread title>" divider linking to the thread, "Mention in thread" and a
  trash. Each side chat is its own tab (`side-chat:<id>`), kept in the page while hidden, with a
  dot while it works. Messages run there while the thread keeps working.
- **Mention in thread** puts the side chat's mention in the thread's composer, for the next message: the
  thread's teammate reads the side chat itself, as any mentioned thread. No summary is made.
- **Trash** deletes the side chat for good. **×** only closes the tab: the side chat stays,
  listed in Details once a message was sent in it. Deleting one that looked unused raced its first message (accepted, or held
  by a cap, between the check and the delete, and lost with it), so nothing is deleted there.
  Instead, "Side chat" takes up one this member opened and never used (idle, no event, no
  ticket, no command for its computer) and has no tab open on (the dashboard sends those, `open`)
  rather than making another (`openSideChat`), so none piles up, while "Side chat" beside an
  empty one still opens a second tab. `POST /threads/:id/side-chats/:chatId/close` stays for older dashboards and deletes
  nothing. A tab whose side chat is gone (deleted elsewhere) goes once the thread's side chats
  are known (`sideChatsKept`).
- **Where they are listed.** Not in the sidebar, nor in the thread's sub-threads or Tree: in
  `Thread.sideChats` and the "Side chats" section of the thread's Details, which opens one as a tab.
  Details leaves out those never used (`used` false): "Side chat" in the + menu opens them again.
  They go when the thread is deleted. Their tickets flag the thread at the top (`rootId`), as a
  sub-thread's do.
- **Never a report.** A side chat has a parent but never reports to it nor wakes it, and `report`
  is refused there (`apps/api/src/children.ts`, `runner-messages.ts`).
- Not built yet: t3code's `/side` and `/btw` commands and "Ask in side chat" on a passage of a reply.

## Terminal

- **One with the panel**: no box or bar of its own; its colours are read from the panel
  (`themeOf` in `components/terminal.tsx`) and follow a change of theme. The tab bar names
  it; small buttons in its corner split it, open another and close it.
- **Split**: a terminal tab holds up to four shells, side by side (⌘D) or stacked (⇧⌘D);
  closing its last closes the tab (`terminalSplit`, `terminalClosePane` in
  `lib/thread-side.ts`). A thread has eight shells at most, the API's cap.
- ⌘K clears it. The Option key stays Option, so accented and AZERTY characters type.

## Browser, in Brigade.app

The dashboard draws the tab, its toolbar and an empty area
(`components/browser-panel.tsx`); the app lays a real Chromium view over that
area (`apps/desktop/src/browser.ts`) through `window.brigadeDesktop.browser`.

- **Its own cookies**: one persistent session (`persist:brigade-browser`), never
  the dashboard's. "Clear browsing data" clears it, the sites' permissions and
  the recently used pages.
- **Placed by the page**: the dashboard sends the area's rectangle on each
  change and hides the view when the tab is not on screen. A menu or dialog of
  the dashboard over it would sit under the native view: meanwhile the view is
  a still picture of itself (`freeze`). Tooltips are left under it.
- **At most six live views**: the app lets the least recently shown go and says
  so (`discarded`); shown again, it loads its last address anew.
- **Links in a thread** open as a Browser tab in Brigade.app; ⌘-click, or in a
  web browser, they open in the computer's own browser as before.
- **To the composer**: an element picked in the page goes as a picked element
  (as from a preview), a screenshot as an attachment.
