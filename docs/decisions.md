# Decisions where the spec is silent

The product spec lives outside this repository ("Brigade product spec", Oct 9, 2026). This page records the
choices made where it is silent. The code and the other pages in [docs/](.) are the truth about what ships.

- **Name clashes with better-auth.** better-auth's `session` and `account` tables are `AuthSession` and `AuthAccount`;
  the spec's `Session` (a thread) and `Account` (a harness login) keep their names.
- **Scope lives in the auth session.** `AuthSession.activeOrganizationId` / `activeWorkspaceId` are the only source of
  scope. `scoped()` in `apps/api/src/db.ts` adds the organization and workspace to every query and create. Switching
  workspace goes through `POST /api/workspaces/switch`, which checks membership. A fresh sign-in defaults to the first
  organization and workspace.
- **Append-only logs** are enforced in PostgreSQL by triggers on `AuditEntry`, `SessionEvent` and `ConnectionCall`.
  Rows go only when their workspace or thread is deleted (cascade), and `SessionEvent` rows also when the transaction
  that records a chunk of a quiet thread's events, once the bucket holds it, removes those it moved (see "Cold
  events"): it names the thread (`brigade.cold_session`), and the trigger lets go only rows a recorded chunk covers.
  No row is ever changed. `AuditEntry.workspaceId` is null for organization-level actions.
- **Runner link codes** reuse better-auth's `Verification` table (hashed code, 10 minutes, one use). Runner tokens are
  stored as SHA-256 hashes. Linking also records an `Account` ("Claude on <machine>") for the member; its status turns
  `ready` after a successful turn and `needs_sign_in` on an auth error. The credential is never seen.
- **Sequence numbers are assigned by the runner**, including for the user's prompt (`message.user`, an addition to the
  spec's `AgentEvent` list) and `approval.resolved` (with the member who answered). The API stores them idempotently by
  `(sessionId, seq)` and acks the highest contiguous one.
- **Thread status is derived from events** (`message.user` → running, `approval.requested` → waiting,
  `turn.completed` → idle, `error` → failed), so it survives disconnects and replays.
- **Event mapping.** Reasoning becomes `raw` with `source: "reasoning"`. Claude Code's `rate_limit_event` becomes
  `usage.updated` with 5-hour and 7-day utilization and reset times. Low-level `stream_event` echoes are dropped.
  A reply's streamed text goes out every 200 ms (`DELTA_EVERY_MS` in `apps/runner/src/harness/events.ts`), as one
  `message.delta` for what came meanwhile, and always before any later event: the stream gives a piece every 12
  characters or so, and each delta is a row of its own (two thirds of all events before). The harness's copies of
  sub-agents' messages (`raw`, `source: "harness"`) go out without their thinking blocks' signatures, encrypted
  blobs only Anthropic's API reads.
- **Permission mode.** `allow-all` on every computer: Brigade does not ask a person before an action unless the
  teammate opens a ticket (see "Tickets from teammates"), or its policy for connector writes says `ask`.
- **Thread directory** on a member's machine: `~/.brigade/teammates/<teammate>/threads/<thread>/`. Repositories are
  checked out inside it (see "Code from GitHub"). Idle harness sessions are stopped after 5 minutes and resumed from saved state.
- **Attachments.** A file given to a thread, uploaded in the dashboard (picked, dropped or pasted) or taken from a
  connection (an email's attachments, fetched once per file even when several triggers match), is an `Attachment`:
  bytes in the bucket, its type checked against its bytes. With R2 the browser uploads straight to the
  bucket: the API signs a PUT URL for 10 minutes that takes exactly the declared size and type (the bucket's CORS
  rule must allow the dashboard's origins, method `PUT`, header `content-type`), then reads the file back to check
  it. A member's file can be up to 500 MB, of any type, as on Claude and ChatGPT (500 and 512 MB), 10 to a message:
  the API never holds it whole (its size from the bucket, its SHA-256 and text as it streams by), and the dashboard
  and the runner get a large one, audio or video from a signed bucket URL the API redirects to; the runner writes it
  to its cache as it arrives, kept a week for the thread's other teammates. A file of 100 MB or more is not cached:
  on a cloud computer, whose disk every teammate shares, it would be there twice. It streams straight into the
  teammate's folder, hashed on the way, under a name of its own beside its place (`.brigade-<id>.part`, written over
  by the next try when a download is cut), then moves there once its SHA-256 matches; another teammate of the thread
  fetches it again from the bucket. A folder's deliveries run one after the other. Cleaning the cache (at each start)
  removes any large file a runner before this one kept there, however recently it was used. Files from a connection or a teammate stay at 25 MB (Gmail's own limit; the API or the
  runner holds them), 50 MB in all. Without R2 uploads go through the API, up to 25 MB. Unfinished uploads go after an hour, unsent ones after a day. `ThreadAttachment` puts it in a thread at
  `attachments/<name>` (`-2` on a clash). The thread's spec lists all of them; before each turn the runner copies the
  ones a teammate's folder lacks, once (its edits stay), never executable, and the prompt says where they are.
  A folder brought from another computer (a moved thread) already holds them: a file found there with its SHA-256
  is kept, not fetched again. While a turn fetches its folder or files before it starts, the thread says
  "<teammate> is getting this thread's files ready on this computer" (a `turn.preparing` raw event, which
  `turn.started` ends), even when no message made the thread busy.
  Programs and installers are not taken from outside, and small inline images (signatures) are left out; a file not
  kept is still named to the teammate, with why. Connector calls can bring files in (`gmail_read_attachment`) and send
  them (`gmail_send`'s `attachments`: paths the runner uploads first). Runners need protocol 7.
- **Approvals are answered inline** in the thread; ticket rows and the ticket queue come with steps 6–7.
- **The chief.** Every workspace has one teammate of kind `chief`, named `Chief` (people mention it as @Chief, or @chief); it
  can't be renamed or archived. Its role lives in the runner (`instructions.ts`), not in the database. It interviews a
  new workspace's owner and proposes a team with `propose_team`, shown as a card a person edits and creates
  (`POST /api/teammates/team`): those teammates run on the chief's agent, start with connector writes on `ask`, and
  get the connections they need that the workspace has. The chief answers what one reply settles; a teammate it
  @mentions joins the thread and answers next (only the chief can bring in teammates not yet in a thread, protocol
  18), and bigger work gets a thread of its own (`start_thread`, docs/hand-offs.md). Onboarding names the project (organization and first workspace), then asks
  for an AI account: the dashboard stays closed until the member has one that has worked in that workspace.
  Chief also keeps each member's rules, which every teammate working for them reads, and, with their daily pass on,
  goes through what waits on them each morning, answering in their name what their rules settle; off, as a member's
  preference, it does none of it (docs/chief-answers.md).
- **Sign-in is Google or a code mailed to the address** (`src/sign-in-code.ts`, better-auth's emailOTP), which
  also signs up a new address: an account is only made by someone who reads its mail, and an invitation is only taken
  by a proven address. Passwords are off (`PASSWORD_SIGN_IN`), except locally and in previews for the dev accounts.
  Sign-in requests are rate-limited per visitor (`cf-connecting-ip`, counted in the `RateLimit` table), and with
  `TURNSTILE_SECRET_KEY` (API) and `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (dashboard) a code is mailed only after
  Cloudflare Turnstile's check.
- **Teammates' traffic out of a cloud computer is limited, and abuse goes to operators, not members** (docs/abuse.md):
  no port 25, no cloud metadata, no bursts of new connections, no mining pool's protocol, set in the kernel by
  root at each boot; miners are killed on sight. Members are told nothing: an operator decides.
- **The runner ships its own pinned pnpm** (10.x), because the Claude Code adapter installs its bridge with
  `pnpm install --frozen-lockfile` and older global pnpm versions reject its lockfile.
- **Threads run the Claude Code and Codex each harness bridge installs**, not the `claude` or `codex` on the
  computer (those only sign in and read Codex's usage limits). Each adapter pins them in its bridge's `package.json`
  and lockfile (`dist/bridge/pnpm-lockfile.yaml`), installed per OS user under `~/.ai-sdk-harness/.harness-bootstrap/`.
  On a cloud computer the runner installs each bridge once, with the adapter's own recipe, into
  `/opt/brigade/bridges/<harness>-<identity>` (readable by every teammate, writable by none), and each teammate's
  bootstrap folder becomes a link to it (`apps/runner/src/shared-bridges.ts`): 600 to 900 MB per teammate were copies
  of the same files, plus the versions each update left. A teammate's own copy is replaced only while none of its
  bridges or installs runs. Without a shared copy (its install failed, or `BRIGADE_SHARED_BRIDGES=0`), the link is
  taken away and the adapter installs in the home as before. An older shared copy goes a day after a newer one
  replaced it, once no teammate's folder points to it and no process runs from it: a bridge started through a link
  keeps the copy it started from when the link moves on, so the runner notes those processes beside the copy
  (`.holders`, by pid and start time). The runner's tidy (every 6 hours) also moves on the links of teammates idle since
  an update, which a turn would otherwise move: each one kept its old copy (680 MB) for good.
- **An install counts only once its native program is there.** pnpm takes a CLI's program for this platform
  (`@openai/codex-<platform>-<arch>`, Claude's Agent SDK and Claude Code's) for an optional package: when its download
  fails, `pnpm install` still ends well, and the CLI then exits at once on every turn. Brigade's patch of
  `@ai-sdk/harness` (`applyBootstrapRecipe`) looks for the programs of a recipe's `nativePackages` before it writes the
  `.bootstrap-<identity>.ok` marker, installs once more from nothing when one is missing, then fails the turn saying so.
  The marker names the programs it found and each turn only tests that they are still there; a marker from an older
  runner, which names none, is checked once. Shared copies go through the same recipe.
- **Teammates find the runner's Node first** (`asTeammate` in `apps/runner/src/thread-net.ts`). sudo gives what a
  teammate runs the computer's `secure_path`, whose `node` is the system's (v20 on Ubuntu 24.04), too old for the
  workspace's projects: each teammate, and the preview scripts, downloaded a Node of their own. Turns, previews,
  terminals and file reads now run through a shell that puts the runner's Node (`/opt/brigade/node/bin`, 24) first;
  a project that needs another one still puts its own first.
  New adapter releases can keep pinning old CLIs, so Brigade's patches of the adapters (`patches/`) set the versions it
  runs; the lockfile covers every platform's binary (Linux and macOS, both CPUs). Upgrading the adapters means
  redoing those patches. Since harness-claude-code 1.0.180 the adapter gives Claude Code the user's settings alone
  (`settingSources: ["user"]`), and Claude Code then skips every CLAUDE.md: the bridge patch gives it all three
  again (user, project, local), since Brigade's instructions are the CLAUDE.md in the thread's folder
  (`claude-bridge-settings.test.ts`).
- **Sign-in never needs access to the computer** (changes the spec's "sign in through takeover"). The runner runs the
  vendor's own login command into a config directory per account (`~/.brigade/accounts/<id>`, via
  `CLAUDE_CONFIG_DIR` / `CODEX_HOME`). Codex uses its device-code flow: the dashboard shows the vendor URL and code,
  and nothing comes back through Brigade. Claude has no device flow: the dashboard opens Claude's page, Claude shows a
  one-time code, and the member pastes it into the dashboard. The API relays that code to the computer without storing
  or logging it. It is bound to a PKCE verifier that never leaves the computer, so it is useless on its own.
- **On the workspace computer a Claude account is a long-lived token.** There the runner signs in with
  `claude setup-token` (in a pseudo-terminal, as it draws a terminal UI) instead of `claude auth login`, and keeps the
  token it prints in `<account dir>/.oauth-token`, mode 600, readable only by the runner. Each turn gets it as
  `CLAUDE_CODE_OAUTH_TOKEN`. It lasts a year and never refreshes. `claude auth login` does not work there: its access
  token is short-lived and each refresh rotates the refresh token, while every teammate user has its own copy of the
  login, so the first teammate to refresh left the others with a dead one (a "Sign in again" ticket about once a day).
  The token is inference-only, so Brigade does not learn the account's plan, nor its email unless the member gives it
  with the sign-in code. A teammate can still see its
  own account's token, as it could see the shared login file before. Accounts signed in before still use their
  config-directory login until they are signed in again. On a member's machine (one user, one config directory)
  Claude's own login keeps working, and is still used.
- **The runner never sends a login anywhere, and reads none but those tokens.** The adapters get an empty auth
  environment (`auth: {}`), so they add no credential of their own; the vendor CLI uses the account's token or its
  login from the account's config directory.
- **Machine logins.** On a member's own machine the runner reports, on connect, which harnesses are signed in there
  (from `claude auth status` / `codex login status`, never a credential). The API keeps an account per login.
- **Stacking and switching.** A thread runs on the starter's chosen or default account on its computer. When the
  harness reports the account is out of usage, the runner continues on the next usable account of the same member,
  in a new harness session in the same directory, whose first message is a summary of the thread so far. With none
  left the thread pauses (`account.switched` with no target) and a `usage_limit` ticket is opened, keeping what the
  provider said (`message`), shown on the pause. A limit that says not when it ends (a third-party endpoint behind
  Claude Code rate-limits so, and lets go within the hour) does not pause at once: the turn fails as
  `RATE_LIMITED`, and the runner tries it again on its own after 1, 5, 15 and 30 minutes on the same account, as
  after a passing error; only then does it pause. Claude's and Codex's own limits say when they reset, and pause at
  once, as do credits spent (`EventMapper.outOfCredits`) and a limit on a fallback the turn moved to. A runner that
  stops while such a try waits pauses the thread instead, since its timer goes with it.
- **Codex** threads run with built-in tools allowed: the adapter cannot ask before them (spec known limit).
- **Claude Code's own ways are off where Brigade has its own.** Its schedules (Cron, ScheduleWakeup), its memory,
  other sessions on the computer (ListAgents), workflows, cloud routines, phone notifications, worktrees and its design
  sync would work outside Brigade, where nobody sees them. The runner gives them to Claude Code as settings above every
  settings file (`apps/runner/src/harness/claude-settings.ts`, read by the bridge patch from `BRIGADE_CLAUDE_SETTINGS`);
  a member's own `~/.claude` on a Mac keeps the rest of what it sets. The bridge joins them with the settings it makes
  itself (the permission rules of its permission mode), never replaces them. Sub-agents stay, with SendMessage to go
  on with one; fork sub-agents, on by default in SDK sessions since Claude Code 2.1.302, stay off
  (`CLAUDE_CODE_FORK_SUBAGENT=0`) until that is decided on its own. Its bundled skills stay: Claude Code turns a skill
  off by name, whatever it comes from, so it would also turn off a member's or a repository's skill of the same name.
  Its privacy mod (`cc-plugin-privacy@builtin`, since 2.1.317) is off (`enabledPlugins`): it asks before a shell or
  web call that holds the signed-in account's email and may leave the computer (a curl with the member's address, on
  a Mac signed in to their own Claude), and a thread asks before nothing, so the call failed with "canUseTool callback
  is not provided" where it had run. `enabledPlugins` joins a member's own, so their plugins stay as they set them.
- **Brigade's tools reach Claude Code as JSON** (the bridge patch). The adapter served them through the MCP SDK's
  `McpServer`, which keeps a zod schema per tool for the whole turn; zod objects are heavy, and a teammate's App tools
  (883 tools, 3.8 MB of JSON, on the workspace computer) held about 600 MB in each running turn's bridge. The patch
  serves them from a small MCP server of its own: each tool's schema is converted once, exactly as `McpServer`'s
  tools/list did, and only a plain copy of the JSON is kept (the conversion's result holds its zod schema in a hidden
  `~standard` property); a tool's zod schema is built again when it is first called, to check the call's input as
  before. Converting them still took about 235 MB at each turn's start (a 384 MB peak with 883 tools), so the
  converted schemas are kept in the user's home (`~/.ai-sdk-harness/.tool-schemas/<bridge version>.json`, the version being a hash of the bridge, its `package.json` and
  the dependencies' lock the bootstrap installed beside it, each under
  the SHA-256 of the schema it came from) and a later turn reads them (a 149 MB peak); a schema no turn used for 30
  days goes, and so does another bridge version's file left 3 days. In the home, not a shared folder: the schemas
  become tool descriptions, so another user must not be able to plant them. Tested in
  `apps/runner/test/claude-bridge-tools.test.ts`.
- **The memory guard stops only what helps** (`apps/runner/src/memory-guard.ts`). On a computer stuck waiting for
  memory, it stops running work of the runner's (a turn, a running preview, a browser in use) only while that work holds
  at least 30% of the memory in use (`OWN_SHARE`); below it, the stall comes from the rest of the computer, and a turn
  lost would not end it. On Nov 4 Boat's own services held about 6 of 8 GB, and the guard stopped seven turns of 0.3 to
  0.9 GB in an hour, some 20 s apart. It still stops what costs nothing (a frozen preview, an idle browser), and anything
  when memory and swap are nearly gone. A turn waiting for memory to start says so at once (`turn.memory`): the thread
  shows "waiting for this computer to have memory free" where it showed "reading your message" for the whole wait.
- **A person's message during a turn goes into that turn** (`autoSteer` in `apps/runner/src/threads.ts`), as in a chat
  and as Claude Code does in a terminal: the runner steers it in at the turn's next step, waiting while the turn's
  session starts, and the turn's reply covers it. On Nov 4, with seven messages sent in a row, the turn answered only
  the first, tried to close the thread, and was refused for the six waiting; the member compared it with a chat bot
  that answers what was sent while it worked, together. Side replies (asides) are off unless `BRIGADE_SIDE_REPLIES=1`.
  A message the turn cannot take (Brigade's own, one to several teammates, a turn waiting on an approval or ending
  meanwhile) waits quietly and is read with the others in the next turn. The dashboard shows a person's messages not
  read yet as they look once read, at the end of the thread above its Working line, where the turn will read them, with
  the status under them; their actions sit in a menu shown while the pointer is over one (always on phones).
- **A message is read at the turn's next step, so no step may hold it for minutes.** On Nov 6 a teammate sent 24 KB
  of audio to OpenRouter's transcription by writing it into the call as base64: 2 minutes 30 and 23,000 output
  tokens per call, twice, and the person's question waited for the first. Two changes:
  - A file goes to an MCP App as a link, never through the API (`apps/api/src/file-links.ts`). A tool that takes a
    file's address beside the file itself (an `_url` field with a `_base64` one, or one that takes data URLs; an
    `_urls` list) gets a field of Brigade's beside it (`audio_path`): the teammate names a file in its folder, the
    runner uploads it straight to the bucket (the operation's `filesFields`, as an email's attachments go), and the
    call gives the App a link signed for an hour. The bytes never reach the workspace's hub, a Durable Object
    whose memory all of a workspace's work shares; a tool that takes only base64 gets no such field. An address the
    tool requires is not required in the schema the teammate gets, which the harness checks before anything is
    uploaded: the path may fill it, and the API asks for one of the two. The file stays with the thread, as an email's
    attachment does.
  - A wait on the thread's machine ends when a message comes in (`apps/runner/src/harness/arrivals.ts`):
    `run_on_machine` and `machine_run` answer with the command still running, and the turn reads the message with
    that result. The model reads it only once every result of its step went back and it writes again: until then a
    wait of the same step ends at once too, one that starts late (its credentials released) included. What the harness
    shows as a call of its own (a file a patch changed, a compaction) is neither a result nor the model writing. Only they: `start_preview` stops the app it starts when its wait is cut, `check_preview` is the
    check itself, and `email_wait` waits two minutes at most in the API.
  - So does one when an update hands the turn over (`handOver`). The harness lets go of a turn only once its host's
    calls are done, so a wait on a render held it past `HAND_OVER_MS`: the turn was stopped and started again, and
    the command's id went with its call (Nov 6, 7 turns cut at 6 merges touching the runner; under Bash, before
    `run_on_machine`, the update handed such commands over). The call now answers with the command's id and a note
    to wait for it again, kept for the next runner to give the turn, and a wait that starts while the runner leaves
    ends at once.
- **A turn a person writes into reads as a chat** (`layoutThread` in `apps/web/components/thread-view.tsx`,
  `lib/chat-turn.ts`). Seen on Nov 4 at 13:45, once messages went into the running turn: every one carried "Steered
  into Riley's running turn", and each cut the turn's steps into pieces between them ("Searched once", "Ran cat …",
  "Searched 3 times"). Now:
  - A message steered in says nothing under it, and does not cut the turn: its steps stay in its one Working line, then
    one "Worked for" over the whole turn, under the person's messages and above the answer. A turn that answered since
    its last step (one that only waited on its background work) or a report woke still starts afresh there.
  - A question the turn can answer at once gets its answer at once: a person's message steered in tells the teammate
    to answer it in a line with `answer_message`, then go on (`steeredText`). On Nov 4, "what's my name?" waited 36 s
    for research to end. The runner records the call as the teammate's message, word for word, which answers the
    message given to the turn last (`message.done`'s `answers`, `EventMapper`), kept in the thread's saved state so a
    restart or a hand-over before the answer keeps it (`SavedState.steered`); the call shows no step. That answer
    stays in sight once the turn ends (`quickReplies`), wherever it falls among the steps. At first it was the text
    right after the message, before the next step: the teammate reads a message only at its next step, so a step it
    had already started came between the two ("Searched once" between "comment je m'appelle ?" and its answer, on Nov 4) and the answer folded away with the work; text written between steps can also reach the person only as the
    server's summary of it (narration). That rule stays for text from a runner without the tool.
  - A shell command's step reads what it does (`commandSummary`): `cat …/threads/x.md 2>/dev/null || find …` reads
    `cat x.md`; the step's details and an approval card keep the whole command.
  - A thread declared done shows as its Done line, not as a step, unless Brigade refused it (something still open):
    then a step says "Not marked done" and what is open (`closingStep`, `closeLine`). The Done line hides while the
    teammate works again or a message is on its way.
- **A teammate declares its thread done in its reply, not with a call** (`replyCard`'s `done`,
  `apps/runner/src/harness/outbox.ts`; docs/board.md, Done). Calling `complete_thread`, then writing the reply, cost a
  model round trip just to close: from Nov 2 to 4, 7.1 s median from the call to the reply's first words, 0.5 s of it
  the call itself, the rest the model starting again. Writing the reply first, then the call, was tried and dropped in
  review: text written before a tool
  call may reach the person only as the server's summary of it (narration, 80 of 656 texts in Riley's threads from Nov
  1 to 4), so a draft written there could be lost. Now the reply ends with a `done` block, one line on what was
  delivered; the runner sends it as `complete_thread` as the reply ends, and the turn's end waits for Brigade's answer
  (15 s at most), so the thread reads as before. The cost: a refusal (23 of 169 calls from Nov 2 to 4: something still
  open, a line too long) comes after the reply, so the teammate cannot deal with it in that turn. The person sees why,
  and the thread stays open until what blocked it wakes the teammate again (a merge, a report, an answer). A line too
  long is cut to fit instead (`doneLine`). The tool stays, no longer loaded up front, for a teammate used to it.
- **Messages queued during a turn are read together** (`joinQueued` in `apps/runner/src/threads.ts`). When a turn
  ends, the next turn of the same teammate reads every message queued for it right behind the first, in one turn, on
  the spec of the last (the thread as it is now, every file sent with them). One turn per message made seven messages
  take seven turns one after the other (3 min 42 s in a test on Nov 4), each answering messages already outdated. It
  stops at the first message that cannot go with them (another teammate's, one held for a person, one being steered),
  so the thread keeps the order they were written in. The dashboard shows queued messages at the end of the thread,
  under the running turn, as the person's messages marked Queued: a message no longer moves between an Aside it was
  guessed to get, a card above the composer and the thread.
- **Background work holds the turn; sub-agents work for the thread.** A Claude Code teammate's background work
  (sub-agents started with the Agent tool, shells and Monitors run in the background) reports back in a turn Claude
  Code starts by itself, and dies with Claude Code's process. So the bridge patch keeps the turn open, and the process
  alive, while any of it runs and until the teammate has answered the last result: the thread stays Working, lists
  that work, and a person's message goes straight in (`brigade_waiting`). The session is not parked while the turn is
  open. Only the memory guard, a runner stop or a person's Stop cut it short, and the runner's own check below.
  - **Only work in the background holds it.** A command Claude Code runs in the foreground is a task too
    (`is_backgrounded: false`), whose result is its tool call's: it holds nothing unless it is moved to the background.
    Taken for background work, it kept the 2026-11-06 health check's turn open for 7 hours (60 s each since #757).
  - **The runner ends a wait nothing will end.** A turn the bridge says waits on background work, while none runs as
    the runner sees it (`background_tasks_changed`) for 5 minutes since the later of that word and the end of its last
    work, ends, answered (`staleWait`); never while a person's message steered into it is still unanswered. A bridge's process
    outlives runner updates, so a fix to the bridge never reaches a turn already stuck in an older one; the wait goes
    over with a handed-over turn, for the next runner to end. Threads running with nothing from a connected runner
    for an hour raise the `turn-silent` alert (docs/monitoring.md).
  - **Thread-level tools are refused to sub-agents.** A sub-agent inherits every Brigade tool but sees only its part
    of the work: one that called `report` sent its partial result to the parent as the child's final one. Claude Code
    gives a PreToolUse hook `agent_id` only for a sub-agent's call, so the bridge's hook refuses the tools that act for
    the whole thread (`apps/runner/src/harness/thread-tools.ts`, passed as `BRIGADE_THREAD_TOOLS`): its result and
    end (`report`, `playbook_triage`, `playbook_report`, `complete_item`, `complete_thread`), what it waits on and what
    wakes it (`start_child`, `cancel_child`, `set_wakeup`, `cancel_wakeup`, `request_review`, `start_dry_run`), what
    it says to people and other threads (`open_ticket`, `message_thread`), and work the thread then owns (`start_thread`,
    `file_idea`, schedules, triggers, playbooks, and GitHub's create, ready-for-review, review and merge of pull requests, by the
    tool's bare name with one GitHub account and suffixed with several). The refusal says only the thread may call it, and to give the result in the sub-agent's final answer.
    The tools that do the work (files, code, searches, the library, previews, Apps) stay the sub-agent's.
  - **A child's report waits for its own sub-agents.** Called while the thread's own sub-agents are at work, `report`
    is refused ("Not sent: … still at work"), and the teammate reports once their results are in. Background commands
    do not hold it. The report reaches the parent when the turn ends, which the hold above puts after the background
    work.
  - **A turn the memory guard stops** loses its background work with Claude Code's process. Its error event says
    `retrying` when the runner tries the turn again on its own (stopped for memory, a passing error, tries left), and
    then a child's report is not sent: it waits for the try's end, where the work goes on. The try is told what was
    running in the background, and to resume each sub-agent with SendMessage to its id (Claude Code keeps their
    transcripts and names the stopped ones) rather than start it over.
  - **Codex.** Codex's sub-agents (its `multi_agent` feature, on by default in 0.166) are threads of their own in its
    app-server. The bridge serves Brigade's tools only to the thread's own turn, so a sub-agent's call to any Brigade
    tool is refused, with a reason that says to give the result to the thread (the Codex bridge patch); before, the
    same refusal said only "a tool for an inactive turn". Codex's sub-agents run inside its turn, which Codex ends
    itself: the bridge does not hold a Codex turn for background work, and the thread does not list it. Codex reports
    no background tasks, so the report gate never holds a Codex child. None of this was checked in a real Codex
    session. harness-codex 1.0.198 waits, before a turn ends, until the Codex thread has no background terminal left;
    the Codex bridge patch takes that wait out: a dev server or watcher left running would hold the turn open for
    good, with nothing coming, until the runner's stall check failed it (`codex-background.test.ts`).
- **Codex's own memory is off** (`apps/runner/src/harness/codex-settings.ts`, in the config every Codex run starts
  with): off by default, but a member's own `config.toml` could turn it on, and Brigade's memory is its own.
- **Cloud computer install.** The API creates the VM through `ComputerProvider` (no account secrets reach it), then
  runs a generic Ubuntu bootstrap (`apps/api/src/cloud-bootstrap.ts`): a `brigade` user, Node.js and the runner in
  `/opt/brigade` from the API's own bundle (`pnpm --filter @brigade/runner bundle`), a one-time link code, and a
  systemd service. The runner's token stays in `/home/brigade` (mode 700).
- **Cloud snapshots skip Node dependencies.** On a new Boat VM, including a replacement, bootstrap
  makes a copy of `/etc/skel` for teammate users only. Its `~/.boatignore` excludes `/threads/**/node_modules/`
  and `/.local/share/pnpm/store/`. These trees can add hundreds of thousands of paths per install and
  leave deletion records in incremental snapshots after cleanup. They still share a filesystem for hard
  links. After a cold resume the directories can still exist but be empty. Previews and user services
  should check for the files they need and reinstall missing dependencies on startup. The runner
  never runs project install scripts just because the computer woke up.
  Keep the rules out of setup updates on existing VMs. In a fork test, excluding a previously saved
  path brought back the old contents on restore. The rules prevent new entries and do not compact history.
- **Teammate Linux users.** On the workspace computer each teammate runs as `bt-<id>` with a private home; its threads
  live in `~/threads/<thread>`. The runner may only call a small root helper (`/usr/local/sbin/brigade-teammate`) and
  run commands as teammate users. Account logins live in `/var/lib/brigade/accounts`. A Claude account's token stays
  readable by the runner only and reaches a teammate in its turn's environment. Codex logins (and Claude logins from
  before tokens) are readable by teammate users (one trust zone, per the spec). Each teammate gets a private config
  directory per account that links only the login file, so conversation history stays private; a login refreshed
  during a turn is moved back to the shared place without being read.
- **Takeover.** Take over (after the current turn, or now) stops the teammate; prompts are refused meanwhile. The
  desktop comes from the provider. The terminal runs as the teammate in the thread's directory, through `script`, and
  is relayed over the runner's existing socket. Each command run is logged as a `terminal.command` event under the
  member's name. Hand back sends the note and the files changed since takeover as the teammate's next message.
- **Terminals** (from protocol 65, `TERMINAL_PROTOCOL`; `src/terminal-access.ts` in the API). Several per thread, each
  its own `terminalId`, at most `TERMINALS_PER_THREAD` (8) open per member and thread. On the cloud computer, a terminal
  needs no control: exactly the members who may take control (`controlRefusal`: not a viewer, nobody else in control)
  open one, and the teammate keeps working; with an older runner, only in control, as before. On a member's own
  computer, only its owner (`Computer.memberId`), never on Windows: the runner starts their login shell as them
  (`$SHELL`, else their account's, else zsh on a Mac and bash on Linux) under `script` (BSD's on a Mac, util-linux's on
  Linux) in the thread's folder, with startup files of Brigade's that run theirs and then record each command (zsh's
  `preexec`, bash's `PROMPT_COMMAND`; other shells record nothing). The thread's `mayTerminal` says whether the
  dashboard may offer one. `terminal.resize` sets the size the dashboard shows on the shell's own terminal: the shell
  writes its name (`tty`) as it starts, and the runner runs `stty -F` (`-f` on a Mac) on it, as the shell's user, which
  makes the kernel send SIGWINCH; the API sends no resize to an older runner. When a terminal ends (exit, close, the
  dashboard gone) while nobody has control of the thread, its commands (clipped) and the files changed in its folder
  since it opened go to the thread as Brigade's note (`thread.note`, `terminalNote`), which its teammates read with
  their next turn; in control, the hand back tells, as before. Opening one is audited as `takeover.terminal_opened`
  in control, else `thread.terminal_opened`.
- **Idle stop.** Every minute the API stops cloud computers with no running thread and no activity for
  `IDLE_STOP_MINUTES` (default 30). Commands for a stopped computer start it and wait in memory (10 minutes) until its
  runner reconnects. boat trial accounts also impose a 2-hour auto-stop (`BOAT_AUTO_STOP_SECONDS`).
- **Restarts.** A turn cut off when its computer or runner stops goes on by itself once the runner is back (protocol
  16). The welcome names, for each thread the API has as running or waiting there, the teammate whose turn it is
  (with its spec), and each message shown as queued (with its text and teammates). The runner continues each turn its
  saved harness state says was cut off (one waiting on a connector call's approval included), answers a message read
  but not yet answered, and closes a running thread with neither; then it queues those messages again in order. What
  its outbox still holds (a turn that ended, a message read or cancelled) is not redone. A stop the runner sees (`systemctl stop`, a reboot, an update) freezes the turn, which goes
  on where it stopped; on a cloud computer systemd signals the runner alone (`KillMode=mixed`) and waits up to a minute.
  After a stop without warning (power, out of memory, a crash) the harness resumes the conversation (Claude Code: the
  newest in the thread's directory, the cut-off turn included; Codex: its saved thread, else a new session told the
  thread so far) and the teammate is told to check what is already done before carrying on. A turn cut off by three
  restarts in a row is closed instead. A cloud computer its provider stopped while a thread ran is started again.
  A conversation Claude Code no longer has when resumed (it deletes those older than its `cleanupPeriodDays`, 30 days
  by default) goes on in a new session in the same folder, told the thread so far from the runner's saved transcript,
  as after a switch to another account, instead of failing on every message.
  A turn that failed on a passing error (a full disk, the network, Claude's API down or overloaded) is tried again
  on its own after 1, 5 and 15 minutes, a full disk only once 1 GB is free; a message, a stop or a person taking over
  cancels the next try. Any failed turn's error shows Try again, which runs the turn again (`thread.retry`, protocol
  33). Either way the teammate is told the error and to check what is already done before carrying on.
  The runner's state files are replaced whole, and an outbox line cut short is dropped, so a crash cannot keep it from
  starting. Not continued: a harness approval or question pending when the runner died without warning (as before,
  answering it fails), the later teammates of a message several were asked, and a turn whose start never reached the
  API before the runner died.
- **A resumed conversation keeps its tools' old definitions; the next message gives the new ones**
  (`apps/runner/src/harness/tool-changes.ts`). Neither harness lets a conversation take a tool's new description or
  input once it has it. Claude Code (2.1.319) sends a deferred tool's definition as it first sent it for the rest of
  the conversation, in each new process too: it reads them back from the transcript's `deferred_tools_record` rows
  ("seeded … deferred tool(s) the previous process sent"), and a new tool search finds the kept one again. So on
  Nov 15, after the update that gave `computer_act` its `steps`, a Mac thread's requests to Claude's API still had
  the old `computer_act` 40 minutes later, while the bridge served the new one. Codex keeps a thread's dynamic tools from
  its `thread/start` (0.167: `thread/resume` and `turn/start` take none). Starting a new conversation would lose the
  old one, and rewriting Claude Code's transcript would depend on its internals. Instead, the runner keeps a hash of
  each tool's definition the conversation was given (`tools` in the thread's state file), and the first message
  to the session after one changed (an update, an App's operation described anew) starts with a
  `<brigade-tool-changes>` note: each changed tool's current description and input schema (40,000 characters at
  most; the rest by name). Calls with the new inputs work: the harness checks them against the tools as they are now.
  The hashes are written once a turn with the note ran (idle or waiting), so a turn that failed tells it again. A
  conversation started anew is given the tools as they are, and told nothing. One resumed from a state saved before
  this (no `tools`) cannot say what changed: its first message gives the current definitions of Brigade's own tools
  (not the Apps', which an update of the runner does not bring), smallest first, the rest by name. A turn frozen
  or handed over by the update goes on with the definitions it started with, which keeps it lossless (`withTools`
  drops them only when a tool's name changed); the note comes with the next message. Codex's adapter started a new
  thread, without the conversation, whenever any tool's definition changed (its turn configuration fingerprint);
  the Codex patch makes that fingerprint cover the instructions and the tools' names only ("v3:"), and a "v2:" one
  saved before restarts nothing. A tool added or removed still starts a new Codex thread, as before: one it did not
  start with cannot reach it otherwise (told the thread so far: below). Tested in `apps/runner/test/tool-changes.test.ts`, through the patched
  bridges and their stand-ins.
- **A Codex thread whose tools changed goes on in a new session told the thread so far, never in a blank thread**
  (`apps/runner/src/harness/codex-restart.ts`). Codex gives a thread only the tools, instructions and skills of its
  `thread/start`, so a tool added since (an App granted from a ticket, a second account) or a skill approved needs a new
  Codex thread, which Codex's harness started silently, without the conversation. On Nov 17 a GPT-6.2 turn answering a
  ticket that granted Neon came back in such a thread, told only that its `open_ticket` call was answered: it redid the
  work it had finished and closed the thread, and never ran the investigation it was asked for. Brigade's patch on the
  harness now refuses that restart before anything is sent (`CODEX_THREAD_RESTART`), and the runner treats it as a lost
  conversation (`EventMapper.sessionLost`): the turn starts anew, its first message the thread so far, then what the turn
  had to say (the ticket and its answer, or the person's message). Keeping the old thread was no option: it cannot call
  the new tools. Changed definitions of tools it has still go in the same thread (above).
- **Commands to runners** (`apps/api/src/runner-commands.ts`). Each command with a `commandId` (a message, a
  person's answer, a retry, a takeover) is a `RunnerCommand` row before it is sent. It is still sent at once; the row
  is the safety net. Runners from protocol 43 (`OUTBOX_PROTOCOL`) acknowledge each by id (`command.ack`) and ignore an
  id they have seen (`apps/runner/src/seen-commands.ts`, kept on disk), so the API sends what is not acknowledged again
  when the runner says hello and, while it stays connected, two minutes after each send. Commands for a cloud computer
  that is starting wait in the table however long it takes, across API restarts, and a computer that never came up is
  started again each minute. A command not through in 24 hours fails and opens a ticket in its thread (a thread left
  starting goes back to idle); an interrupt or a browser window is dropped after 10 minutes instead, being moot. An
  older runner takes each command once, as before. Rows are deleted 3 days after they settle. A thread's person's word
  and Chief's answers are kept under the thread's lock, and kept and sent one at a time by its hub, so its computer
  reads them in the order they were kept (`apps/api/src/chief-order.ts`, docs/chief-answers.md).
- **Vault.** AES-256-GCM, with each organization's key derived (HKDF) from `VAULT_KEY`; the workspace id is bound
  in as authenticated data, so a secret cannot be moved to another workspace. Decrypted only inside the API, per call.
- **Connector calls** (`apps/api/src/connector-calls.ts`). The runner passes granted operations to `HarnessAgent` as
  AI SDK tools; each `execute` sends `connector.call` over the runner's socket. The API checks the thread is on that
  runner's computer, the grant, read vs write, and the teammate's policy for writes (`allow`, `ask`, `deny`; default
  `allow`). `ask` opens an approval ticket and the call waits; the thread shows it as an approval, answered from the
  thread or the Tickets page by the thread's starter or an admin. Every call, refused ones included, is recorded in
  `ConnectionCall`. A call waiting for a decision (a write, a cap, a credential, a trigger) is a `HeldCall` row beside
  its ticket (`apps/api/src/held-calls.ts`): the decision is acted on whenever it comes, after any restart of the API
  or the runner, once (the row is claimed). Its result goes to the teammate's tool while that still waits on the same
  connection, else to the thread as a message, through a wake-up, as an email's reply does; a released secret never
  goes in one (the teammate is told to ask again, which the approval now allows). An identical call (same thread,
  teammate, tool and arguments) while the ticket is open joins it rather than open a second one, and a call cut off by
  a connection that dropped tells the teammate it still waits, not to try again. A decided call a restart left is
  made by the minute's tick; one a restart cut off while it was being made is not made again, and the thread is told
  to check. Vendor errors are scrubbed of anything that looks like a key or token before they are logged or
  returned, since Stripe echoes a masked key.
- **Apps a teammate can ask for** (`list_apps`, `apps/api/src/app-calls.ts`). A thread's spec gives only the
  accounts granted to its teammate, as tools. `list_apps`, a `schedule.call` operation, lists Apps by name, one line
  each and no tools: the accounts the spec gives (`usableGrants`, shared with `specFor`), the workspace's accounts
  not granted to it, and the catalog's Apps with no account it may use (those this server can connect,
  `availableApps`), plus MCP servers added by URL. Each comes with the `app.kind` of an `open_ticket` access ask:
  `askableKinds()`, every App of the catalog but custom apps (they only receive webhooks) and the Email App (given from
  its own pages), which a test keeps equal to `open_ticket`'s enum. An MCP server added by URL is asked for by its
  App's id (`app.server`), as two can share a name (staging and production both "Team Notes") or have none: the
  ticket's grant step and its account picker find that server by it. Never by its URL, whole or in part, which
  `list_apps` does not even read: some providers put the server's key in its path, which would reach the server
  around every grant. For an API from before `app.server`, which drops the field, the runner also gives such an ask
  a URL no server has (`serverOnlyUrl`, `https://brigade.invalid/…`): it then finds no server and grants nothing,
  rather than the first server of the ask's name. It is scoped to the person the thread works for
  (`shownAccounts()` in `thread-spec.ts`, from `askedBy`), never to the teammate, which works for every member and in
  threads events start: shared accounts, and the starter's own (reach `mine`) while no other member asks in the
  thread; no member's own once one does. `list_triggers` and `create_trigger` take the same rule from that one
  function (docs/automations.md), and so do the schedule tools (whose schedules a thread makes, lists and changes),
  so a change to who may see whose accounts is made once. A
  playbook's run has no `list_apps` (the runner leaves it out and the API refuses it): it has only the Apps the
  playbook declares. In Claude Code it stays deferred, like Brigade's other tools: its name is in the deferred list
  and the instructions name it, so it costs a tool search when a person needs an App rather than its description in
  every request. An API from before it cannot read the call; the runner says so instead of "try again differently".
- **Connections** are kept as `removed` when disconnected, so their call log survives; the credential is deleted
  from the vault and revoked at the provider. A Google token is revoked only when no other active connection, in any
  workspace, signs in to the same Google account: revoking one token revokes the whole grant, every Brigade Google App
  of that account. Gmail and Google Calendar connect through Google OAuth; Stripe
  signs in on Stripe's MCP server (`mcp.stripe.com`, its own OAuth). Each call there names a Stripe account
  (`stripe_context`) and a mode (`livemode`); a Brigade account is one of each, as a key was: a sign-in that reaches
  several is refused, and Brigade adds both to every call (left out of the tools' schemas, a call naming others
  refused), so grants and triggers never reach an account added to the sign-in later. The server hides customers'
  details from keys (not from OAuth), so an account connected with a key before asks its owner to sign in again;
  signing in to the same account and mode takes its row over, with its access and triggers.
- **Caps** (`apps/api/src/caps.ts`) are counted from the logs, per UTC day: threads created, working time (from a
  prompt or approval to the end of the turn or the next approval request), and write calls made per connection.
  Reaching a cap pauses the work and opens a `cap` ticket that only an admin answers. "Allow once" runs the held
  turn or connector call; "Deny" ends a never-started thread or drops the call. Raising the cap is a teammate edit.
- **Tickets.** Built-in tool approvals from the harness are tickets too (closed when the runner reports the answer),
  so the queue holds every approval. Expired logins open a `sign_in` ticket for the account's owner, closed by the
  next successful sign-in. A pause for usage closes when the thread is prompted again. One function,
  `resolveTicket` (`apps/api/src/decide.ts`), answers tickets for both the Tickets page and the thread view.
- **Status timeline and run log** (`apps/api/src/timeline.ts`) are computed on request from `SessionEvent`,
  `ConnectionCall`, `Ticket` and `AuditEntry`. A turn held by a cap has no events yet, so its ticket marks it blocked.
- **Cold events** (`apps/api/src/cold-events.ts`, the `cold-events` job, every 10 minutes for 20 seconds at most). A
  thread with no new event for 30 days (`Session.updatedAt`, not while starting or running) has its events kept cold:
  in chunks of up to 1,000 events or about 4 MB of JSON (what a run holds to write one, measured on the events as text,
  not as the database compresses them: a log repeated over 1 MB is 12 kB there), every event of a range as gzipped
  JSON lines, in its files folder in the bucket (`coldEventsKey`, deleted with the thread), and the heavy ones leave
  `SessionEvent`: streamed text, tool calls but those whose calls show what a thread made (`isOutputTool`) and its
  reply and choices cards, and `raw` events from the harness or reasoning. The rest stays, so whatever reads them
  there (lists, Home, a page's start and context, the timeline, open asks) reads them as before. `Session.coldSeq`
  says how far the bucket holds the thread, and `ColdEventChunk` the chunks. A run reads where its chunk ends, then its
  events, and leaves the thread to another run when they changed in between (another kept them cold). It puts the
  chunk in the bucket under a key of its own (`attempt`), so that a run that lost the race never overwrites the
  winner's copy, and checks its size there. Then one transaction records it, moves `coldSeq` over it (only from the
  value it read: a run that lost the race stops, and removes its copy) and removes its heavy events. A copy goes only when
  its transaction surely rolled back, never once its COMMIT was sent: a lost answer leaves the outcome unknown, even to
  a read made just after, and a copy nothing refers to does no harm. One thread that fails holds back none of the
  others in the run. Pages, the replay
  to a dashboard and the run log read events with `threadEvents`: up to `coldSeq` from the chunks, a line at a time,
  in batches of at most 500 events or about 4 MB; after it from the database, read again from the bucket when a chunk
  was recorded while a batch was being read (also one that came back empty). A chunk the bucket no longer has, or
  cannot read, is shown as the database holds it: its messages and turns without their work, and its operators are
  alerted (`job:cold-events`). Events a runner sends again at or below `coldSeq` (an ack lost long ago) are not stored
  again. A thread that comes back writes its new events to the database, and they go cold in their turn once it is
  quiet again. Then the database grows with the threads at work, and with the light events, not with every event ever
  written: on Nov 4, 2026, those that go were 93% of the rows and 94% of their data (22 MB stayed of about 390 MB).
- **Event volume** (`apps/api/src/event-volume.ts`). What threads write is counted as their checkpoint moves over
  it, once per event: `WorkspaceEventDay` by workspace and UTC day (events, deltas among them, bytes as stored and the
  largest), `ThreadEventVolume` by thread (in a table of its own: a `BigInt` in `Session` would go wherever a thread
  is sent as JSON). The counting is not awaited and never holds a thread back; a failure leaves those events
  uncounted. The database's monthly check reads growth and the largest threads from them instead of reading every
  event again. The days before it were filled from the events' own times when it shipped.
- **Triggers** (`apps/api/src/triggers.ts`, `routes/triggers.ts`). Each connector declares a catalog of events
  that can start a thread (Gmail: email received; Stripe: payment received or failed, new or canceled
  subscription, dispute, refund; GitHub: issue, pull request, review request, comment, push; Calendar: event
  created, changed, invitation), with options such as a Gmail search or a repository. A custom app connection has
  one: any event posted to the trigger's URL (`POST /hooks/<random token>`, HMAC `X-Brigade-Signature` or the URL
  alone). Each match starts one thread on the workspace computer, on the accounts of the admin who created the
  trigger: a short summary, then the raw event. Retries with the same event id start no second thread. Its
  writes follow the teammate's grants, policy and caps like any thread's: an event can ask for anything, so grant
  a triggered teammate only what it needs, or set it to `ask`. When a thread cannot start, the
  trigger's creator gets a ticket and the event is offered again (Stripe retries; Gmail and Calendar keep their
  cursor).
- **Awaited replies** (`apps/api/src/replies.ts`). An email a teammate sends with `gmail_send` from a member's
  thread (or its child) starts a `ReplyWatch` on its Gmail conversation, for 14 days after the last email it sent
  there; `gmail_send`'s result tells the teammate so it does not set a wake-up to check the inbox. The inbox reader
  hands each new email to the watches first: a reply in the conversation is a `Wakeup` of kind `reply`, fired at
  once with the email in a trigger event's form (the dashboard shows it as a mail), once per email. Automatic
  replies (`Auto-Submitted` and the like) wake nobody, and a thread woken `WAKEUPS_IN_A_ROW` times with no word
  from a person stops waiting. The mailbox is read while a watch runs even without triggers, and then only the
  awaited conversations' emails. The thread's panel lists them under Waiting for replies, where a member stops one.
- **Email** (`apps/api/src/mail/`, `connectors/email.ts`, `routes/email.ts`, design in `docs/email.md`). Agents'
  own addresses on Brigade's mail domain, received and sent through Resend: `riley@`, `riley.<project>@` per project,
  sign-up addresses for one thread, and projects' inboxes that a company's own address is forwarded to. Names are
  unique across Brigade and never given again. Each mail goes to one place: a thread waiting on it, its conversation's
  thread, a member's request, the address's first matching rule, or its box for 30 days. The Inbox (`src/inbox.ts`, `/app/inbox`)
  lists every mailbox's mail across agents, projects and sources (Brigade's addresses, Gmail), with where each went,
  and lets a person mark one done or hand it to a teammate.
- **Projects** (`apps/api/src/projects.ts`, `routes/projects.ts`, design in `docs/projects.md`). A project
  groups a workspace's work: threads, schedules and triggers carry a `projectId`; it owns a library folder
  and links repositories by `owner/name`. Everything else stays shared. A thread in a project gets its brief,
  memory (`projects/<id>.md`), folder, repositories and preferred connections in its spec; a quiet thread's
  memory run writes project facts there, never for a private thread. Lists take `?project=<id|none>`.
- **Schedules** (`apps/api/src/schedules.ts`, `routes/schedules.ts`, design in `docs/automations.md`). A teammate
  prompted with the same instructions on a cron schedule (five fields plus an IANA timezone, runs at least 5 minutes
  apart), each firing in a fresh thread on the accounts of the member who owns it. A minute tick moves `nextRunAt`
  with a conditional update, which is the claim: a firing starts once, and missed firings collapse into one. A firing
  is skipped while the previous run is still going, or waits on a person (itself or a sub-thread it waits for) since
  less than 20 hours, when the routine fires less than 20 hours apart (not on Run now, nor a playbook's;
  docs/automations.md); one that cannot start opens a ticket for the owner. Only the owner edits a schedule; admins
  may pause, run or delete it. Teammates create, list and change schedules with their tools,
  only from a member's thread (never a trigger's or a schedule's), owned by that thread's starter, and only that
  member's: never another member's, whose id reads as unknown, and none in a thread several people ask in
  (`shownAccounts()`), since a schedule's runs follow its instructions on its owner's accounts for good.
- **Subscriptions** (`apps/api/src/subscriptions/`). Brigade subscribes the vendor itself, synced whenever a
  connection's triggers or awaited replies change: a Stripe webhook endpoint per connection listing the events
  needed, made through Stripe's MCP server (which creates, updates and disables endpoints but deletes
  none: with no trigger left an endpoint is turned off and kept; its signing secret goes to the vault); the GitHub
  App's one webhook;
  a Gmail `users.watch` through Pub/Sub (`GMAIL_PUBSUB_*`, renewed before its seven days run out), or, without
  Pub/Sub, a check every minute; a Calendar push channel per watched calendar, renewed before it expires. Vendor
  pushes arrive at `/events/stripe/:id`, `/events/gmail` and `/events/google-calendar`, each verified: a Stripe
  event by its endpoint's signing secret, or, for an endpoint without one (the server hides it from keys), read
  again from Stripe on the endpoint's account, so only what Stripe has counts (at most 120 reads a minute per
  endpoint). Gmail and
  Calendar pushes only say something changed: the mailbox's history and the calendar's sync token say what; a read
  sets `Subscription.retryAt` first and clears it once done, so the minute's tick reads again after a failure or a
  restart that cut a read off. Stripe's events, a custom app's and the GitHub App's are kept as they come
  (`InboundEvent`, unique by source and the vendor's id, `apps/api/src/inbound.ts`), answered 2xx, then processed
  from the row, at once and again on the minute's tick (1, 2, 4… minutes, up to a day, then operators are alerted).
  A custom app's event without an `id` field or `X-Request-Id` counts once per body within five minutes. Each
  trigger takes an event once (`TriggerDelivery`, unique by trigger and event id, claimed before its thread starts,
  and taken over when a try failed or a crash left it starting for ten minutes), so retries and concurrent tries
  start one thread. Every ten minutes the GitHub App's deliveries of the last six hours that failed and were never
  kept are asked for again through GitHub's API. Resend's mail follows the same pattern in `MailMessage`.
  Pushes need a public HTTPS `API_URL`. Brigade's own writes (a teammate's sent mail, calendar changes, GitHub
  actions by the app) start nothing.
- **Teammate browser** (`apps/runner/src/browsers.ts`). On the workspace computer each teammate has one Chrome,
  running as its Linux user with its profile in `~/.browser`, shown on the computer's desktop. The root helper
  starts it, lets that user draw on the display, and adds a firewall rule so only that user can reach its
  DevTools port (`20000 + uid`, localhost). The harness gets Playwright's MCP server (`@playwright/mcp`, through
  the adapters' native `mcpServers` setting), so Brigade writes no browser tool. On a member's own machine nothing
  is configured: the harness uses whatever browser access the member has set up.
- **One browser, a tab set per thread** (`apps/runner/src/browser-relay.ts`). Playwright's MCP server would adopt
  every open tab, so each thread reaches the browser through a small DevTools relay that shows it only the tabs it
  opened and their popups. The harness restarts MCP servers between turns, so a thread's tab ids are kept in
  `~/.browser-tabs/<thread>.json`; tabs of threads idle for a day are closed. The desktop shows all the threads'
  tabs in the same windows, so watching a thread's desktop brings the tab it opened last to the front
  (`browser-focus.ts`, `browser.focus`), unless a person is using the screen: in control of a thread, or recording a
  task. A browser stops while its thread waits (unused for 15 minutes, the computer out of memory or asleep), so the
  relay also keeps the addresses of the thread's pages (`~/.browser-tabs/<thread>.pages`, 30 days), and taking control
  starts the browser and opens the last one again when none of the thread's tabs is left (`openThreadPage`): a ticket
  asking for a CAPTCHA finds its page, loaded anew. Chrome starts without its "Restore pages?" bubble, since a stopped computer cuts it off.
- **The browser's MCP server starts at the first browser tool call** (`apps/runner/src/lazy-mcp.ts`). The harness
  starts its MCP servers with each turn, and Playwright's held about 130 MB in every running turn, browsing or not.
  The relay answers the harness's handshake and tool list itself with what the server answered that same handshake
  (same program, arguments, `PLAYWRIGHT_MCP_*` settings and client handshake; nothing is kept when a config
  file is named, since its contents can change under the same name) in an earlier turn, kept in `~/.browser-tabs/.mcp/`; at the first
  other request it starts the server, gives it the harness's handshake again and passes everything through. A
  handshake with no answers kept goes to the server, started at once, and its answers are kept if no tool was called
  before its tool list (a call can add a page's own tools). The first browser call of a turn waits for the server to
  start (about 0.3 s). Claude Code (2.1.316) opens with a probe of a later protocol, `server/discover`, before
  its handshake: Playwright refuses it, so the refusal is kept with the handshake and answered by the relay, and a
  server started late gets only the handshake; a server that takes the probe may skip the handshake, so then
  nothing is kept. Tested in `apps/runner/test/lazy-mcp.test.ts`.
- **Sign-in through the dashboard.** "Open <teammate>'s browser" (teammate page, and the takeover panel) opens a
  window of that teammate's Chrome on the desktop, optionally at a URL, and shows the desktop. Whatever a person
  signs in to stays in that teammate's profile only.
- **Questions.** When the harness asks a person something, the thread waits and a `question` ticket opens; the
  answer goes back as the tool's result. Every harness asks with Brigade's `ask_user` tool. On Codex, Antigravity
  and Claude Code it opens the question without waiting: its answer comes as a message, with option labels rather
  than ids (see Asks on Codex, below); on Pi the turn waits for it. Claude Code's own question tool
  (`AskUserQuestion`) is turned off (`claude-settings.ts`): it went through a hook Claude Code gives up on after 10
  minutes, while Brigade still waited on the person. On Nov 28 a question left unanswered that long had Claude Code
  go on alone, unseen, until its next call of a Brigade tool (`answer_message`), which nothing served, held the turn
  53 minutes until the member stopped it (`asksOpenAtOnce` in `apps/runner/src/harness/codex-asks.ts`). Its tickets
  still pause the turn: `open_ticket` is a call of Brigade's own tool, not a hook. A question asking for a secret takes options, a
  credential picked from the vault (sent as its mention, never its value) or a decline. A site that signed the
  teammate out shows up this way, as the teammate asking a person to sign it in again.
- **Tickets from teammates.** Both harnesses get Brigade's `open_ticket` tool. On Claude Code it has no `execute`,
  so the turn pauses on it; on Codex it opens the ticket and returns at once (Asks on Codex, below). A ticket holds 1–6 asks, each with a type: `approval` (sign-off on a draft or plan: Approve, or Request
  changes with a note, sent back to the asking teammate or another one, who gets the draft and the note as a
  message), `decision` (one button per option, or Approve / Decline), `access` (a connection or credential: open
  Connections or the Vault, then Mark granted), `action` (something only a person can do, with an optional
  checklist: I've done this) and `input` (Provide details; a secret one takes a credential from the vault). It
  opens a `request` ticket (`ticket.opened`); the answer, sent once every ask has one, goes back as the tool's
  result (`ticket.answered`). From the Tickets page it can only be declined. Invalid input is returned to the
  teammate as a tool error instead of pausing the turn.
- **Asks on Codex open without waiting** (`apps/runner/src/harness/codex-asks.ts`). Codex calls Brigade's tools from
  the scripts it runs (code mode's `exec`), which go on in the background after a second or so; the model then writes
  its reply and ends its turn, whatever a call still waits on. A ticket that paused the turn as on Claude Code left
  Brigade waiting on a call Codex had given up. On Nov 17 a GPT-6.2 turn sat 76 minutes after its X sign-in ticket was
  answered, until the member wrote again, and what the teammate wrote after that ticket and a second one (a whole
  investigation) never reached the thread, since a paused turn reads nothing more. So on Codex, `open_ticket` and
  `ask_user` open their ask and return at once, telling the teammate to end its turn and not to do what it asked about
  until the answer comes. The ask stays open for the person as one set aside for a message (`later` in the thread's
  state, below), the turn ends with `turn.completed` `waiting` (the thread shows Needs you), and the answer comes as a
  message of its own (`answerLater`) in the same Codex thread. As for an ask set aside, no turn waits on it: a new
  message, or a hand back after a takeover, runs at once. Codex could always go on after a ticket; now the thread sees
  what it does. Claude Code keeps its pausing tools, on which it does wait. The ask is kept in the thread's state
  before anything learns of it: Codex hears it opened, and the thread shows it, only once that state is written, so an
  answer given at once, or after the runner stopped, always finds the ask it is to. A write slower than 10 seconds no
  longer holds the thread's other events: the ask shows once it is written, after them. One that could not be written
  (a full disk) never shows, and Codex is told it could not be opened. Over with an ask still open (`turn.completed`
  `waiting`), a sub-thread has not ended its work: it reports from the turn the answer brings (`noteChildEvents`), and
  a playbook dry run's event waits as one paused on an ask would (`noteDryRunEvents`).
- **Writing instead of answering.** A person may write to a teammate whose turn waits on its own ticket or
  question, to ask about it without declining it (`apps/runner/src/harness/aside.ts`, runners from
  `ASIDE_PROTOCOL`). The message goes in at once as the waiting call's result, which says the ask is still open;
  the ask stays open in the thread and in Needs you, and the turn that answers the message ends with
  `turn.completed`'s `waiting`, so the thread still waits on a person. The answer, whenever it comes, reaches the
  teammate as a message of its own. A call that waits on a decision (an approval before a built-in tool, an App
  write, a credential, a trigger) is not set aside: a message waits for the decision, as before.
- **Credentials** (`apps/api/src/credentials.ts`, `apps/runner/src/credentials.ts`). Members keep website logins,
  databases, API keys and other secrets in the vault from the Vault page; only non-secret details (URL, username,
  host) are ever returned. A teammate gets `list_credentials`, `use_credential` and, with a browser,
  `fill_credential`. The API releases a secret to the thread's runner once a member mentioned the credential in
  that thread (`@[Name](credential:id)` in a message or an answer; a trigger's event has no member, so it cannot)
  or a person approves an approval ticket; every release is audited and listed under the credential's uses. A
  website password is typed into the thread's own tab by `credential-fill`, running as the teammate's user, only
  when the page's host is the credential's host or a subdomain, then Enter is pressed: the model never sees it,
  though it could still read the field back from the page. Other kinds become a `0600` env file outside the
  working directory (`DATABASE_URL`, `PG*`, `API_KEY`, `SECRET`), removed when the thread parks; the model gets
  the path and variable names, and can read the file if it chooses.
- **Watching the desktop** (`apps/api/src/desktop-proxy.ts`). A thread on the workspace computer can show its
  desktop beside it, view only, without stopping the teammate or waking a stopped computer. The provider's desktop
  URL logs in with a cookie that browsers drop inside a third-party iframe, so the API logs in itself and relays the
  noVNC page and its socket under a random view id that lapses after an hour unused. The browser never sees the
  provider's URL. View only is noVNC's own setting, not a boundary: any member may take over anyway.
- **Updating the root helper.** See "Root setup on cloud computers" below: the API reapplies it when it changes.
- **Threads with several teammates.** Mentioning a teammate (`@[Name](teammate:id)`) in a member's message brings it
  into the thread (`ThreadTeammate`) and has it answer; several mentions answer one after another, in order. A
  message with no mention goes to the teammate asked last. The thread keeps its starting teammate (`Session.teammateId`),
  computer and the starter's accounts; each teammate runs its own harness session, in its own directory and Linux user,
  on an account of its own harness. Before each turn the runner tells the teammate what was said since its last one
  (members' messages and the other teammates' replies, kept in `~/.brigade/state/<thread>.team.json`); a thread with
  one teammate reads exactly as before. A message Brigade wrote to a teammate (a sub-thread's report, a wake-up, a
  routine's run) reaches it as it is, and the others as a note from Brigade, never as a person's message, which
  alone can approve a merge or a send. A teammate told the report of a sub-thread it ran itself (a review) hears that
  it is its own, which it does not remember there, and that `read_child` gives it whole. Harness events carry `teammateId`, and each turn starts with `turn.started`
  (teammate and account), so tickets, connector grants, caps, usage and the timeline are each teammate's own. A
  trigger's event summons nobody. On a runner below protocol 2 the API sends turns only to the starting teammate.
- **Runner updates** (`apps/runner/src/updater.ts`). The API's runner bundle is the only version that counts: a
  runner reports the SHA-256 of the bundle it was installed from (the installer stamps it, after checking it against
  the API's `x-bundle-sha256` header), and the API names the one it serves in `welcome`, and in `update.available`
  when the file changes. A runner with another bundle waits until no turn is running or queued and no terminal or
  sign-in is open, disconnects, parks its threads (as on any stop) and runs the API's own installer into its install
  directory, then exits with code 75. The installer's wrapper (`bin/brigade-runner`) starts the new runner on that
  code; systemd restarts it anyway; a runner started by an older wrapper starts the new one itself, once. Rollbacks
  work the same way, since any different bundle counts. A failed install keeps the old runner (directories are
  swapped last) and is not retried for an hour. Runners started from source never update; `BRIGADE_AUTO_UPDATE=0`
  turns it off. Cloud runners from before self-update (protocol below 3) are reinstalled once per bundle through
  the provider while idle.
- **Library** (`apps/api/src/library.ts`). Each save of a file writes its bytes to an object of its own in the one
  bucket, `<organization>/<workspace>/library-objects/<document id>/<object id>`, never changed after (`LibraryObject`,
  `apps/api/src/library-objects.ts`; Cloudflare R2 through its S3 API; without `R2_*`, development uses
  `apps/api/.bucket`). The file's row points to it (`Document.objectKey`), and that row update is the save's only
  commit, so a write that lands late (past its lock's lease, or from a save that crashed) is never read. A sweep every
  10 minutes finds objects at least an hour old that no file or version points to, and deletes them an hour later,
  bytes before their row. An object's row is made before its bytes are written, and only while its workspace is
  there; an hourly sweep lists the folder of every workspace that has had library objects, deleted ones included
  (`LibraryObjectFolder`, kept for good), and deletes bytes no row names, however late a write landed. Files not
  saved since keep their bytes at the legacy key, `<organization>/<workspace>/library/<document id>`, until their
  next save. `Document` keeps path, type, size, SHA-256 and the text (UTF-8 files, PDFs and Word, Excel and
  PowerPoint files; others are kept but not searchable). Any member uploads (files or a whole folder, or by dropping them on the page), edits, moves and
  deletes from the Library page; every change is audited. Folders exist through their files' paths, and as
  `LibraryFolder` rows when someone makes an empty one or sets access on it; moving a folder rewrites every path
  under it at once. Each file records who added it and who changed it last (a member, or a teammate and its
  thread). Every save leaves a `DocumentVersion` pointing to the save's object (versions from before have their bytes
  under `<organization>/<workspace>/library-versions/<id>`); saves by one author from one place within 10 minutes
  fold into one version, and the newest 50 are kept. A restore saves the old bytes as a new version. Deleting moves a
  file to the trash: its path becomes `.trash/<id>/<path>` (no live path starts with "."), so nothing else finds
  it; restore puts it back (beside a file that took its place), and the hourly sweep deletes it 30 days on. A file
  is served inline only for types that cannot run script (`Content-Security-Policy: sandbox` always); anything else
  downloads. A file can be up to 500 MB, from a member or a teammate (`LIBRARY_FILE_MAX`): its bytes go straight to
  the bucket and are copied inside it, never held whole by the API. Audio, video and files over 25 MB
  (`LIBRARY_READ_MAX`) are served from a signed bucket URL the API redirects to, which answers a player's ranges, as
  are the files runners mirror. A file saved again at its path keeps its id and content URL, so the browser keeps that
  redirect only on a URL naming its current version (`?v=`, `libraryContentVersion`); otherwise a replaced video
  played its old bytes; the runner writes them as they arrive, and stages a teammate's save on its disk to
  send it as it streams. Past 25 MB a file is not previewed nor opened as text, and a restore copies its version
  inside the bucket. A library video or sound a teammate's reply mentions plays under the text that names it
  (`apps/web/lib/played-files.ts`). Word documents, spreadsheets and decks are read on the API
  (`apps/api/src/previews.ts`) for previews: Word as HTML in a frame that runs no script, the first rows of each
  sheet, the text of each slide.
- **Editing documents** (`apps/web/components/document-editor.tsx`, `apps/api/src/collab.ts`, `apps/collab`). Markdown
  library files and memory open in one BlockNote editor, live: everyone with a document open sees the others'
  edits and cursors, and edits save as people type. Each document is a room on the collab server (a Durable
  Object, its Yjs state in SQLite); the API signs a 10-minute token for the room (`POST /api/library/edit`) and
  stays the only writer of documents. A room asks the API for the stored text as a Yjs update and saves its state
  back (`/collab/documents/:id`, authenticated by `COLLAB_SECRET`); the API converts with `@blocknote/server-util`
  and skips saves that only reformat. When a teammate or a thread writes a document, the API tells its room, which
  merges the change: the API diffs top-level blocks from the room's last saved state to the new text, so edits
  people have not saved yet survive. Without `COLLAB_SECRET`, the editor works alone with a Save button. A room
  that matched the stored text before opens on what it has and checks it behind (`?early=1`): the editor stays
  read only until the room says `checked`, as a change it finds can replace a whole block. A document opens
  before it shows (`apps/web/lib/live-documents.ts`, `apps/web/lib/prepare-document.ts`): a search row picked a
  moment, a library row or panel tab under the pointer, or the panel opening it start its session and its room's
  socket at once, and it stays open 5 minutes once its panel closes (at most 6 unused, presence cleared
  meanwhile, none reused once someone else signs in or the workspace changes), so the editor shows it with
  nothing to wait for. Shown again, it is read only until its room checks again on request (`check`). BlockNote is patched
  (`patches/@blocknote__react@0.56.0.patch`): its virtual-keyboard hook restyled the whole page 4 to 5 times
  each time an editor mounted. Media: files dropped, pasted or picked
  into a document go to the bucket under `<organization>/<workspace>/assets/<id>` (`DocumentAsset`; direct
  uploads with R2, through the API without) and are read through 5-minute signed URLs, so video seeks. The document
  refers to them as `asset:<id>`. The hourly sweep removes files no document refers to after a day (a block copied
  into another document moves the file there, as does its own document going to the trash while a live one refers
  to it: `moveFilesOfTrashed`), unfinished uploads after an hour, and a deleted file's at once. A Markdown file
  longer than the text kept for search (up to what the editor opens) is read from its bytes, once per sweep, for
  the files it refers to past that text (`laterReferrers`).
  Mentions: `@` in a document names a library file, teammate, thread, connection or repository, stored as
  `@[label](kind:id)` like messages. `@brigade/editor` (`packages/editor`) holds the editor schema and the Markdown
  forms that survive a round trip (`![name](asset:id)`, `[name](asset:id "video")`), shared by the API and the web. It deploys
  with the other Workers on a push to `main` (`scripts/deploy/workers.sh`), with the API's `COLLAB_SECRET`; set
  the API's `COLLAB_URL` to the Worker's URL.
- **Library on computers** (`apps/runner/src/library.ts`). The runner keeps a read-only mirror per teammate, of
  only what it may read, at `<library>/bt-<teammate id>` under `/var/lib/brigade/library` on the workspace computer
  and `~/.brigade/library` on a member's machine: hard links into one store of the files' bytes (`.files`, by
  SHA-256, the runner's alone). Each sync links again a mirror file that is a copy of its store file rather than
  the file itself (a disk put back without its hard links: the computer replaced on Nov 18 kept one copy per
  teammate, 20 GB of 25), and leaves it a copy where no link can be made. A mirror on disk that the runner's index
  (`library-views.json`) no longer lists, for a teammate the manifest still names, is taken back on the next sync
  rather than left unsynced until that teammate runs there again (Dec 4: a disk put back with two such mirrors, a
  5.6 GB copy of their own): its files enter the index with unknown bytes, so each is linked again and those the
  teammate may no longer read are removed. On the workspace computer the root helper makes each mirror for the teammate
  user's own group, so no other teammate opens it; on a member's machine every teammate runs as the member, so
  the split keeps teammates to their folders but is not a security boundary. A teammate's mirror is filled
  before its first thread there. The runner fetches a manifest from `GET /runner/library` (runner token) on
  every connect, when the API sends `library.changed`, and every 15 minutes; runners before protocol 13 get only
  the files every teammate may read. A teammate's grant on the library is `read_write` (default) or `read`;
  folders override it: an admin sets a teammate's access to a folder (`LibraryFolderGrant`), and a restricted
  folder reaches only the teammates granted access to it or to a folder inside. The deepest folder with a rule
  wins (`libraryAccessFor` in `@brigade/contracts`). Search, `save_to_library` and the mirror all follow it, and
  the teammate's instructions name the folders where its access differs. Members see the whole library. The
  files put in a library file's documents are in the manifest too, beside it at `<document>.files/<id>/<name>`
  (`mirroredAssets`): those read back after their upload, whose SHA-256 the runner checks, fetched by their id
  from the same route; a library file of the same path wins. An upload that lands tells the runners at once
  (`library.changed`), so a line handed over right after finds its file (docs/lists.md). Videos, audio and files
  over 100 MB (`onDemand`) are downloaded only when a teammate asks: until then the mirror holds
  `<name>.not-downloaded`, a note saying to call `library_fetch`, which syncs at once with that file asked for and
  gives its path. A fetched file is linked into every mirror that may read it and stays while its bytes were
  fetched or read in the last 7 days (`library-fetched.json`, and the store file's access time); then it goes back
  to its note and its bytes leave the store. Files in a `.design` or `.webapp` folder are always mirrored, since
  their page loads them by path. Dec 8: media were 5.8 of the library's 5.9 GB, copied to every computer, while
  teammates read text and images; search, the API and R2 are unchanged.
- **Designs** (`apps/api/src/designs.ts`, `@brigade/contracts` `design.ts`). A design is a library folder named
  `<name>.design` with `index.html` and `design.json` (title, description, design system, viewports, `boards`; a
  deck sets `kind: "slides"` and marks slides with `data-slide` and `data-notes`) at its top, and optionally
  `knobs.json`. `boards` lists its pages for the canvas (file, title, width, an optional height and place); without
  it, `designBoards` shows `index.html` once per viewport.
  Teammates make them as plain HTML in any harness. `check_design` renders the folder with the computer's Chrome
  (`apps/runner/src/design-shot.ts`, run as the teammate, the folder served on a private port) and returns
  screenshots per board (else per viewport) or slide and the page's errors; `save_design` saves the folder (one
  `save` call per file) with a rendered `thumbnail.png` when Chrome is there. It first asks the API which files a
  person edited since this thread last saved them (`library.call` `design_edits`) and refuses, saving nothing,
  unless `overwrite: true`; an API that does not know the question answers an error, read as none. The library
  shows each design folder as one item and in a Designs gallery (without design systems' previews, which their
  cards open), and opens it on a canvas beside the page or the thread (`components/design-view.tsx`,
  `design-canvas.tsx`): its boards pan and zoom, one frame per board, mounted near the view; an options set shows
  one row per option. Its page runs the
  teammate's script, so it is served only from `DESIGN_URL`, another host pointing at the API
  (`designs.localhost:<port>` in development), under a signed four-hour address (`POST /api/designs/view`, then
  `/v/<token>/...`), with a `sandbox` CSP that makes its origin opaque,
  `connect-src` limited to itself and public CDNs, and no form submissions. On that host nothing else of the API
  answers. Use a separate domain in production. The host numbers the elements a page's `<body>` was written with
  (`apps/api/src/design-source.ts`, parse5 source locations) and marks each `data-bid="<n>:<line>:<text
fingerprint>"`, sending the page `no-store`, and adds a bridge script first in its head
  (`apps/api/src/design-bridge.ts`), which the canvas talks to by `postMessage`. In Select a clear layer over each
  board takes the pointer and asks the page what is under it; the bridge describes an element (computed and
  inline styles, attributes, whether a person can change it: an element a script made, cloned or retyped is
  "made by the page's script"), reports the page's height (a page sized by `vh` keeps a screen's height and
  scrolls), forwards the wheel, shows changes before they are saved, retypes a text in place, tries knob values
  live, prints to PDF, and captures PNGs with html-to-image (html2canvas cannot run in an opaque-origin
  sandbox). A person's changes (inline styles, text, links and images) go to `PATCH /api/designs/edit` with the
  sha256 of the page they were made on: one at a time per file, refused with 409 when it was saved since,
  spliced into the original text and saved as a new version by the member (`design.edited` audit); the canvas
  undoes by sending the reverse change, and saves a new `thumbnail.png` (`PUT /api/designs/thumbnail`) after
  the first board's page changes. A comment is a message to the thread that saved the design last (the files'
  `updatedInSessionId`, when the member may prompt it), else a new thread to the same teammate. Beside its
  thread, a comment waits instead in the thread's composer as a pending edit (a numbered pin on its element),
  with the elements picked in the preview, and they all go in one message: the teammate makes every change and
  saves once, and the person can reread, change or remove each before it goes. Knobs are saved
  into `knobs.json` (`PUT /api/designs/knobs`) and applied to the page as `:root:root` custom properties.
  Export: the folder as a zip (`GET /api/designs/zip`), PDF, PNG, and for decks PowerPoint (one picture per
  slide with its notes, pptxgenjs). A message mentions a design as `@[path](design:path)`; Hand off starts a
  thread that builds it. **Design systems** are `DesignSystem` rows over a library folder (`README.md` rules,
  `tokens.css`, assets, an optional `preview.design`), shown in a line above the designs in Library → Designs, and managed in a panel beside it (Manage). Each says where it
  applies: library folders, repositories, teammates, or the workspace default. Every thread's spec carries the
  catalog, and the teammate's instructions say how to pick one: named in the message, then folder, repository,
  teammate, default; it asks when none applies. A teammate makes one with `save_design_system`: it saves the
  folder, then a `library.call` registers it (by name, so saving again updates it), which needs write access to
  that folder and is audited as the teammate; the workspace's first is the default. "Ask a teammate" in that
  panel drafts that thread.
- **Tools** (`apps/api/src/tools.ts`, `@brigade/contracts` `tool.ts`, design in `docs/tools.md`), behind the `tools`
  feature. A tool is a library folder named `<name>.tool` with `index.html` and `tool.json` (the library folders it
  reads, the Apps it calls, the public hosts its script fetches): a small web app people work in. It is served like a
  design, from the sandbox origin under a signed address of its own (`/t/<token>/`), with a bridge script that gives the
  page `window.brigade`; the dashboard answers it by `postMessage` with the person's session. Its state is `ToolState`
  rows (shared, or a member's own; conditional writes over a version), not library files. App accounts are attached to
  it (`ToolAccount`) by those who may give them; calls go through the same operations as teammates', for members who
  may use the account, only while the tool's files hash as when it was attached, and a write only once the person
  confirmed it in the dashboard's dialog.
- **Memory** (design in `docs/memory.md`) is four kinds of Markdown `Document` with no bucket object: workspace
  (`workspace.md`), project (`projects/<id>.md`), teammate (`teammates/<id>.md`) and thread summaries
  (`threads/<id>.md`). A memory file is in layers: the lines before its first `## ` heading are its core, which every
  thread loads; each `## ` section is a topic, which a thread reads when its work touches it (`parseMemoryFile` in
  `@brigade/contracts`). Each line has a `MemoryLine` row, kept by its text: when and in which thread it was learned,
  whether a person wrote it, when a thread last confirmed it, and once it left the file, why (the archive). The rows
  follow the text on every write, a person's included (`planLineSync`); a line a person takes out minutes after
  writing it was a draft and leaves no archive.
- **Loading memory.** The runner writes `CLAUDE.md` (Claude Code) or `AGENTS.md` (Codex) into the thread's directory
  each time a harness session starts, with each memory's core, every line ending with its date, and its topics as
  files in `.brigade-memory/`, listed by name, description, size and path (`memory-layers.ts`). What every thread
  loads is the size of the cores (4,000, 5,000 and 3,000 characters), however much memory holds; a core far past its
  budget, before a tidy run fixes it, keeps its newest lines and puts the older ones in a topic file. A file of that
  name Brigade did not write is left alone. Codex is allowed to read all of a long AGENTS.md (`project_doc_max_bytes`).
  Lines other threads teach while a session runs are told at the start of its next turn, once (`memoryNews`); a parked
  session loads them when it resumes.
- **When a thread ends** is when it goes quiet: 5 minutes after its last turn (`BRIGADE_QUIET_MS` overrides, for
  tests), the runner runs the thread's harness once more, outside the thread, with no tools, on the same account,
  in an empty directory (`memory.ts`). It reads what was said since the last time and each memory file it may change
  whole, its lines numbered and dated under their core or topic, and answers with a summary and, per file, new
  lines with their topic, corrected lines (`replace`), lines to archive with why, and lines it found still true
  (`confirm`, which moves their date). Memory is not a log: at most three new lines a file per run, only what a
  teammate would need in an unrelated thread and could not find with its tools (never the thread's progress, what
  Brigade or a repository already shows, or what emails and websites said). The API applies the edit
  (`changeMemoryFile`) one file at a time, so threads ending together never overwrite each other or people's edits.
  A private thread (set by its starter) leaves workspace and project memory alone, and its summary is searchable
  only by the starter. One-off runs like this one use Claude Code's 5-minute prompt cache, since their prompt is read
  once.
- **Tidy runs** (`memory-tidy.ts`) lay a memory file out again when its core is past budget, the file past 40,000
  characters, a file never tidied reaches 30 lines, or a week after the last tidy once lines changed; never twice in
  six hours. The run, on the account of the thread that went quiet and beside it rather than in its queue, answers
  with the core, the topics with their descriptions, merges and lines to archive with why (`memory.tidy`; the API
  drops it when the file was tidied again since, `layOutMemoryFile`). A layout that would take away more than 40 % of
  the file (60 % past 40,000 characters) is not applied. Lines it leaves out stay where they were.
- **The archive** holds the lines removed from memory: replaced, merged, outdated or removed by a person. Teammates no longer load them;
  `search_workspace` and the dashboard's search find them, and the Memory tab lists them per file, with why, when,
  by whom and the thread they were learned in, and puts one back under its topic.
- **Search** is PostgreSQL full text: a generated `tsvector` (path weighted over text; `english` stemming for text,
  `simple` for paths) with a GIN index, queried with `websearch_to_tsquery`; archived memory lines have their own,
  and a few come after the files. Teammates get `search_workspace` (answered like a connector call); a teammate
  finds its own memory, never another teammate's. The `@` menu (a message's or a library document's) matches what
  the page loaded, which holds only the 100 last active threads, and once typing pauses asks the dashboard's search
  (`/search`) for threads (`apps/web/lib/mention-search.ts`), so any thread can be mentioned, archived ones and
  sub-threads too. Those it finds join below the rows shown, which never move or go, so the row selected stays the
  one Enter picks. A thread mention opens the thread, and `search_workspace` gives each thread summary its
  mention, which teammates name the thread by in a reply.
- **Code from GitHub** (`apps/api/src/git.ts`, `apps/api/src/routes/git.ts`, `apps/runner/src/repos.ts`). GitHub is
  the source of truth; a computer's disk is a cache. Git reaches GitHub only through the API, which proxies git's
  smart HTTP protocol at `/git/<owner>/<name>.git` and adds the installation token there, so no GitHub credential
  reaches a computer (hard constraint 4). A teammate granted a GitHub connection gets `git` in its thread spec: the
  proxy URL and a token signed by the API (HKDF from `BETTER_AUTH_SECRET`, 7 days) naming the thread, teammate and
  computer. Every request is checked again: the thread on that computer, the teammate in it, a grant whose
  installation reaches the repository (public repositories outside any installation are readable anonymously, so
  dependencies keep working). Pushes need a `read_write` grant and a policy other than `deny`, count toward the write
  cap, and may only update branches under `brigade/` or create a tag (never move or delete one) whose commit is
  already on the default branch, checked with GitHub's compare API, so a lightweight tag (an annotated tag's object
  isn't on GitHub before the push); anything else is refused the way GitHub refuses a protected branch
  (`! [remote rejected]`). Propose changes with `github_create_pull_request`, which asks as usual. Each clone or
  fetch (`git_fetch`) and push (`git_push`) is a `ConnectionCall`. The runner passes git its settings as
  `GIT_CONFIG_*` environment, never a file: the token as an `extraHeader` for the proxy URL only, and on the workspace
  computer `github.com` URLs rewritten to the proxy and the teammate as commit author. Each teammate keeps a bare
  cache per repository (`~/.repos/<owner>/<name>.git`, never pruned and `gc.auto=0`; `~/.brigade/repos` on a
  member's machine), cloned into a hidden sibling folder before moving into place and automatically rebuilt the same
  way when a packfile goes missing (e.g. an incomplete disk restore) or git reports object corruption, cleaning up
  leftover `tmp_pack_*` files on failed fetches; `checkout_repository` clones into the thread's directory with
  `--reference` to it, on `brigade/<teammate>-<thread>`. When a thread goes quiet the runner backs up unpushed commits
  and changes to tracked files (`git stash create`, so the teammate's branch and files are untouched) to
  `brigade/wip/<thread>/<teammate>/<folder>` (`git_backup`, not counted toward caps). Untracked files are not backed
  up, since they may hold secrets. When GitHub will not take the backup (a read-only grant, say), the runner sends a
  `git bundle` of what GitHub lacks to `PUT /runner/backups/...` (runner token, threads on its computer only), kept in
  the bucket at `<organization>/<workspace>/repos/<owner>/<name>/<thread>/<teammate>/<folder>.bundle`. A new checkout
  in the same thread restores the backup (GitHub's first, then the bucket's) unless the pushed branch moved past it.
  Cloned and fetched through a real installation; pushes to GitHub, and all of it on a cloud computer, are untested.
- **Repositories need only a GitHub connection.** There is no list of projects to keep: a message mentions any
  repository the workspace's connections reach (`@[owner/name](repository:owner/name)`, offered from
  `GET /api/repositories`; older messages' `project:` mentions still render). How to set a repository up and work
  on it is the repository's own business: after `checkout_repository` the teammate reads its `AGENTS.md`,
  `CLAUDE.md` or README and installs what it needs. Brigade runs no setup script of its own.
- **Push webhook** (`apps/api/src/routes/github-webhook.ts`). With `GITHUB_APP_WEBHOOK_SECRET` set and the app's
  webhook at `{API_URL}/github/webhook` (event "Push"), a push sends `repos.changed` to every online computer
  (protocol 5) of the workspaces using that installation, found by the connection's settings URL ending in
  `/installations/<id>`. It carries a fetch-only token per granted teammate, valid ten minutes and tied to no thread
  (not in any thread's call log); the runner fetches only caches it already has, and the message never wakes a stopped
  computer or postpones its idle stop. Installation events reset the repository lists and the connections' status.
- **Pull requests follow a renamed repository** (`apps/api/src/pull-requests.ts`). A pull request's row keeps its
  repository's name as last seen and its GitHub id (`repositoryId`, from `github_create_pull_request` or any read),
  which a rename or a transfer keeps. A `pull_request` event under the new name finds the row by that id; the app's
  "Repository" event (`renamed`, `transferred`) moves every row under the old name. A row kept under a name the
  repository no longer has is still read: GitHub answers the old name with the repository, and Brigade sends its
  calls to the name it has now, then moves the row. Before refusing `complete_thread` for a pull request still open,
  Brigade reads the thread's open ones again on GitHub, so a merge or close it missed is known.
- **Disk sweep** (`sweep` in `apps/runner/src/repos.ts`, every 6 hours). Threads are never archived, so the runner
  removes a checkout when its thread is not in use there, its git files are 14 days old, and it holds nothing GitHub
  lacks: no changes or untracked files (`git --no-optional-locks status`, so looking does not refresh the index), no
  stash, no commit outside the remote branches. Then caches no remaining checkout borrows from, untouched for 30 days.
  A thread that comes back checks its repository out again and continues its branch or backup.
- **Thread folders as a cache** (`apps/runner/src/folders.ts`, cloud computers, every 5 minutes). Threads never end,
  so a computer cannot wait for them to: once `/home` is 80% full (space or inodes), the runner archives the folders
  of the threads quiet longest (none active in the last hour, in use, or with a preview) until it is down to 65%. The
  archive keeps each git repository's `.git` and every file but those in folders git ignores (`.env` stays;
  `node_modules`, `dist`, `.venv`, `target` go), and everything outside repositories but `node_modules`. It is written
  to a file and streamed to R2 through a signed URL (`POST /runner/folders/<thread>/<teammate>/upload`, up to 4 GB;
  through the API up to 200 MB without R2), and the folder is removed only once `…/done` finds all of it in the
  bucket. Going back, `GET` redirects to a signed URL and the runner streams it to a file. Whatever next needs it (a turn, a
  preview started from the dashboard, a takeover, a terminal, a file read) puts it back first and deletes the
  archive; the teammate's next turn fetches the caches its checkouts borrow from if they were swept, and is told to
  reinstall dependencies. A folder that cannot be put back stops the turn rather than start over in an empty one.
  Disk then grows with the threads active at once, not with all threads.
  While boat still restores a resumed computer's disk (`/var/lib/ascii-lazy/mounted` written since the boot, no
  `hydration-done` since, for at most 3 hours), the runner frees nothing and does not say the disk is full
  (`restoring` in `disk.ts`): a file removed then leaves the disk only once the restore is done, and an archive adds
  its own file meanwhile. Every `disk_full` ticket from Oct 22 to Nov 5 opened in that window, after a resume. However empty the disk, a thread quiet
  for 6 hours (not in use, no preview) loses its dependency and build folders (`node_modules`, `.next`, `dist`…
  where git ignores them), and its teammate's next turn is told to reinstall: boat snapshots a computer every minute
  or two and goes over every path on its disk each time, and on our first cloud computer `node_modules` were about
  1.6M of its 2.4M paths (about 100,000 per Brigade checkout), while the snapshot agent took close to a core and
  2–3 GB of memory. Every 6 hours, however empty the disk, each teammate's home is tidied (`tidyHome` in
  `apps/runner/src/disk.ts`): the harness's folders of sessions untouched for 3 days (`~/.ai-sdk-harness/.agent-runs`,
  a few MB per turn that the adapters never remove: 1.8 GB in a week for one teammate), except those of threads in
  use, and the packages npx installed and has not run for 14 days (`~/.npm/_npx`), except those a process runs from.
  Playwright's browsers stay: a project pinned to an older Playwright would find its browser gone.
  A disk still full once all this ran (from 80% until back under 75%) is kept on the computer for Brigade's
  operators (`Computer.disk`, the `disk:` alert, docs/monitoring.md), with the largest entries of teammates' homes;
  members are no longer asked to act (until Nov 5 a ticket asked them to delete threads or get a larger disk):
  deleting threads frees no more than archiving their folders did, and a larger disk is not theirs to choose. On
  Nov 5 the disk reached 98%, and about 5 GB of it were files a teammate had left outside its thread folders (raw
  video frames, a clone), which nothing frees on its own. Those are not removed automatically,
  as a teammate's cron jobs, services and tools may run from its home; teammates are told instead to keep what they
  make in their thread's folder (`## Your files` in their instructions, cloud computers only).
- **Containers by thread** (`apps/runner/src/containers.ts`, cloud computers). Each teammate's rootless Docker is shared
  by its threads, so each thread gets its own Compose project (`COMPOSE_PROJECT_NAME=t<thread id>`, for the harness,
  previews and takeover terminals): two threads on one repository no longer share containers or a database volume. A
  container belongs to the thread whose folder holds its Compose file or is mounted into it, or whose project it is.
  On the same 5-minute check, the running containers of threads quiet for an hour (and not in use) are stopped, data
  kept, and the teammate's next turn is told to start them again. Archiving a thread's folder first removes its
  containers and their volumes. When the disk is full, each teammate's Docker is pruned (`docker system prune --all
--volumes`: what no container uses) before any folder is archived.
- **Root setup on cloud computers.** The helper and the library folder are one versioned setup script
  (`setupScript` in `cloud-bootstrap.ts`). A cloud runner reports the setup it has on connect; the API reapplies the
  current one through the provider when they differ. This replaces reinstalling the helper by hand.
- **Threads' namespaces and boat's restore** (`lazy_gone` and `sync_holder` in the thread helper,
  `syncHoldersAfterRestore` in `apps/runner/src/thread-net.ts`). While boat restores a resumed computer's disk, its
  system folders (`/home/*`, `/opt/brigade`, `/var/lib/brigade`…) are `ascii-lazyfs` FUSE mounts over the disk; once
  their files are all there, boat moves each aside on the host (it "retires" them) and may cut one off later. A
  thread's holder has a mount namespace of its own: one started during the restore kept those mounts, as a move reaches
  no other namespace (with private or slave propagation alike, checked on a VM), and when boat cut one off on Nov 22,
  17 minutes after the restore, every command of the thread failed ("can't cd to" its own folder) until the holder was
  taken down. So `enter` first brings a holder in line with the host when they differ: the lazyfs mounts the host no
  longer has at the same place are unmounted in it lazily, as the host did, and its `/tmp` and `/var/tmp`, bound from
  one of them, get the thread's folders on the disk bound over them (never unmounted first, so they are never the
  host's for a moment). A mount detached under a running process breaks it all the same: the path of its folder no
  longer resolves (`getcwd` fails) and new clients no longer find the sockets it listens on in `/tmp`. So while the
  thread runs anything besides its holder (a preview, a turn), only the mounts that were cut off ("not connected") are
  dropped (`sync_plan`); one that merely stalls is kept and tried again by the next command. The rest go once it runs
  nothing, as its next turn starts. Every command entering a holder not in line waits for the helper's lock and keeps
  it until it is in the holder's PID namespace, where that check sees it: a watcher on the host lets go of it once
  `nsenter` has forked the command (`handoff`), not the command itself, whose first step a stalled mount in the thread
  could hold, and the global lock with it. An idle holder that cannot be mended in place (its `/tmp` folder deleted
  under it) is started again, with nothing in it to lose. That also mends a holder whose mount was cut off already. The
  runner does the same for every holder (`brigade-thread sync`) a minute and five minutes after boat says the disk is
  restored, and once after it starts, so a quiet thread nobody enters lets go of them too. Starting every holder again
  instead would kill what runs in them, and holding namespaces back until the restore ends would leave threads without
  their own `/tmp` and processes for up to an hour.
- **Files in a thread.** A file path in a teammate's reply (inline code such as `faq/support.md` or `src/a.ts:42`, or a
  relative Markdown link) opens in a panel beside the thread, in the desktop panel's place (a bottom sheet on narrow
  screens). `GET /api/threads/:id/file` serves a library path from the library, so it opens while the computer is
  stopped; anything else is read by the runner (`thread.file.read`) from the replying teammate's working folder for
  that thread (then the others'), or the library mirror, after resolving links, as the teammate's user, text only, up
  to 1 MB. It never wakes a stopped computer.
- **Pull requests** (`apps/api/src/pull-requests.ts`, `routes/pulls.ts`, the Pull requests page). GitHub keeps the
  code and the pull request; `PullRequest` keeps who wrote it (from the thread's `github_create_pull_request`, or,
  for older ones, the call log by branch), its review and where a merge a person asked for stands. The list reads,
  live from GitHub, every repository where a teammate opened a pull request; a person's pull request elsewhere is
  not listed. A pull request's page shows its description, checks, reviews and diff. Until the workspace has a
  working GitHub connection, the page shows how to connect one. Any member asks a teammate to review a pull
  request; only owners and admins merge. Teammates merge only when a person asks, or Brigade does for Auto-merge. A pull request that conflicts
  goes back to the teammate that wrote it (Resolve conflicts): when its turn ends, Brigade merges it once GitHub
  allows it, checked every minute; failed checks and new conflicts go back to the author, three turns at most,
  then a ticket. What the author pushed must leave its review's approval standing (`resolverDone`): when the lines
  the pull request itself adds and removes are as the approval read them (GitHub's compare of its base with each
  head, without the lines around them, which merging its base in moves), and what changed since the approval is,
  line for line, what its base brought between the commits each head starts from, in the same places of its base's
  lines (`changedSinceApproval`: a line of its own moved elsewhere, or a change its base also made applied
  elsewhere, shows there), and its base brought no lines where its own go (in an order only a look can judge),
  the approval holds for the new head (`PullRequest.approvalCarriedTo`, shown as kept). A
  file GitHub shows no patch for (binary, too big) counts by its blob; one it cannot list (300 files or more), a
  rewritten branch or GitHub failing to answer count as changed. Else Brigade asks the reviewer to look at what was pushed, in
  its review's thread as `message_thread` would (one of its looks), and the merge waits for that verdict: an
  approval of its head merges it, changes asked for stop it with a ticket, as does a look it cannot ask (none
  left, no thread). Merges are squash by default, audited as `pull_request.merged`. A merge leaves a note in the
  thread that opened it, and wakes its teammate once to declare the thread done or say what remains
  (`wakeOnMerge` in `apps/api/src/thread-done.ts`, docs/board.md): a person's or a trigger's thread at the top, not
  at work, done or archived, with no other pull request of it open.
- **Auto-merge** (`autoMerge` in `apps/api/src/pull-requests.ts`, Preferences). An owner or admin may turn it on
  for themselves (`Member.autoMerge`, off by default). When a teammate's turn ends, Brigade looks at the pull
  requests teammates opened in that member's threads (that thread, its children, or reviewed there): once the
  thread is done with nothing asked (a child's, once its report reached its parent and the parent is done too), no
  review is starting or under way, its latest review (if any) approved its head, and on GitHub it is open and no draft,
  it is set merging (`PullRequest.autoMergeAt`) and merges once its checks pass, as a merge a person asked for.
  One that conflicts or fails a check goes back to its author as a person's merge does (`resolving`, three turns at
  most for the pull request, then a ticket), and is not in Needs you meanwhile; once fixed, it merges when the fix
  kept its approval, else it waits on its review again, which the reviewer's look at the fix is, and merges once
  that review approves its head. An author that pushes nothing leaves it to a person, with a ticket, unless its
  failed checks were run again and no longer fail. Once a person stops the merge, its author is not asked again
  until something new is pushed (`stoppedAt`). Failed checks went to nobody at first: the merge turned itself
  off with only an audit entry, and a pull request held by a flaky test sat there until the person asked why. The
  cost is a few turns spent on failures the pull request did not cause. Anything else never goes back to the author
  nor opens a ticket: a rule GitHub enforces, its thread back at work or two hours without GitHub allowing it, and
  it waits on a person again (`pull_request.auto_merge_stopped`). Teammates are told when it is on
  (`ThreadSpec.autoMerge`), and offer no merge button for what merges on its own. It does not reach pull requests that already
  waited when it was turned on, until their thread's next turn ends. Checks it cannot read are never taken for
  checks that passed: GitHub failing to list them, it tries again; without the GitHub app's Checks permission, it
  never merges on its own.
- **Reviews** (`apps/api/src/reviews.ts`). Another teammate reviews a pull request in a child thread of the thread
  that opened it, which Brigade starts with a standard brief rather than the author's: the pull request, how that
  thread started, and whether the repository runs checks (then the reviewer reads the logic and leaves the rest to
  them; without, it also runs the typecheck and the tests). The reviewer is another teammate that can post on the
  repository, preferably on another model than the author's; with nobody else, the author itself in a fresh
  context. Its verdict (`github_review_pull_request`) is posted on GitHub and kept as a `PullRequestReview`; its
  report wakes the author, which fixes what it rightly found and asks it to look again (`message_thread`) while each
  look finds fewer problems that block the merge, and stops to tell the person what is open once it goes in circles
  (a fixed problem back, a disagreement that outlasts one exchange). A review takes 8 looks at most
  (`REVIEW_LOOKS`): past them, the API refuses `message_thread` and the author's `request_review`, and only a person
  has it read again (Review again). The pull request waits on a person (Needs you, with one push) once its review is done. A project's
  Code review setting (`Project.reviewPolicy`) says who decides there is one: the teammate that opens a pull
  request, in `github_create_pull_request`'s `review` (wanted, and a reason shown on it), or only someone who asks
  (`request_review` in the thread, or Ask for a review on the pull request's page). A child thread follows its
  project's setting too: its pull request is reviewed in a child of that child, the one thread below a child, whose
  report wakes the child, which fixes and asks again itself. The child reports to its parent only once the review is
  done (it approved, or the child stopped it): meanwhile the end of its turn sends nothing and `report` is refused
  (`reviewHold`), and its parent's wait outlasts the review's. Before, the review ran beside the child and reported
  to the parent, which had to relay each fix while the child, never told of it, said none had started. The parent
  may still ask for a review of its child's pull request, which runs under the child the same way and waits for the
  child again. What waits on a person in such a review (a ticket) marks the thread at the top, as a child's does,
  and archiving, Later and done go by that thread (`src/thread-root.ts`). A playbook's run starts none on its own. One opened outside Brigade is reviewed in a thread of its own, which becomes the pull request's. Closing a
  pull request stops its review; one merged meanwhile keeps it, as what it finds is still worth a follow-up. Every
  teammate acts as the GitHub App, and GitHub refuses a verdict on the app's own pull request, so there a review is
  a comment that starts with the verdict, and the verdict itself lives in Brigade. A repository requiring an
  approving review needs a person to approve on GitHub, or the app allowed to bypass the rule. In the thread, the
  report shows as a grey line ("Cody's review came in ›", like Worked's) that unfolds what the reviewer said and
  opens the review: the pull request's card already says the verdict, so the line never repeats it.
- **A teammate's reply costs little more than its harness's own time.** Claude Code's process stays from one turn
  to the next in its thread's bridge (the patched bridge's `liveQuery`): a turn answered with nothing left running
  leaves it waiting, its input open, and the next turn with the same options (tools, model, effort, instructions,
  environment) gives it its prompt as the next message, rather than a new process that starts its binary, resumes
  the session from its file and connects its MCP servers (the host's tools, 6 MB with many Apps, and the browser's
  relay). Measured with the installed Claude Code against a stand-in for Anthropic's API and a thread's 1,247 tools,
  a turn's prompt reached the API 660 ms after the turn's start before, 110 to 140 ms after (2.8 to 5.2 s before, on a
  busy cloud computer). It is kept only where nothing else waits on the host (permission mode allow-all, no side
  reply's fork, no structured output, no deferred approval), and ends after `BRIGADE_CLAUDE_KEEP_MS` without a turn
  (2 minutes; 0 keeps none), when the session stops or parks, and with a turn that ends otherwise than answered (an
  error, a stop, work left in the background): the next starts anew, as before. Kept, it holds Claude Code's memory
  (250 to 430 MB) for those 2 minutes, so the runner keeps at most `WARM_SEATS` idle sessions running (3, the latest
  to have answered; `BRIGADE_WARM_SEATS`): the others park at once, rather than after 5 minutes as every idle session
  did, and a turn that starts while the computer is short of memory parks every idle one but its own. Work nobody
  waits on as it runs (`inBackground`: child threads, so reviews too, and schedules', triggers' and playbooks' runs)
  is never kept warm (its idle session parks after 10 s) and its turns wait while memory is short even when few turns
  run, so a person's turns go first; titles, memory and tidy runs, each a harness process of its own, wait for
  memory too. In Claude Code, the thread's browser relay (about 60 MB) starts at the first browser tool call: the
  bridge lists its tools as the relay listed them last time (`lazy` in the MCP server's config, the list kept under
  that key) and hands everything to the relay once it runs. The host's tools are kept by their hash and not converted again, and the
  bridge's `start-config.json` no longer holds them. Codex's app-server already stays across turns. Brigade's tools
  that end most turns (`complete_thread`, `open_ticket`, `show_widget`, `widget_guide`, a child's `report`,
  `search_workspace`) are always loaded in Claude Code (`alwaysLoad`), never behind a tool search,
  which cost a model round trip of its own. And a turn waits for memory only past the first `TURNS_ALWAYS` turns, or
  after the memory guard stopped one lately: the cloud computer's own services hold most of its memory, so it read
  short of it most of the time, and turns waited 6 to 46 s with few others running.
- **A thread's App tools, light enough for every thread to keep every App.** By the member's choice there is no
  per-project limit on Apps, so the tools themselves got lighter (`connectorTools`). An App granted with several
  accounts has one tool per operation, its `account` parameter listing the accounts whose grant has it (a read-only
  grant has no writes); an operation whose schemas differ between accounts keeps a tool per account. An App whose
  operations' schemas weigh more than 300 KB (PostHog, Resend, RevenueCat) goes behind a catalog of three small
  tools, always loaded in Claude Code: `<app>_find` returns the operations for a task, `<app>_describe` gives one's
  schema, `<app>_run` calls one; the API checks each call by its operation as before (scope, approvals). Both answers
  stay under what Claude Code takes as a tool result (25,000 tokens; past it, the result goes into a file the teammate
  must read in pieces): a search answers in 30k characters at most, with the start of each description (600) and the
  schemas while they fit; a description past 60k keeps its schema's notes only near its top, then none, what the
  schema accepts whole, and the start of the operation's own description. On Nov 4 a PostHog search came to 133k
  characters and the trends query's description to 115k; with these limits, 30k and 60k. Apps the dashboard shows cards for by tool name (GitHub, Gmail, email) keep their
  tools. The bridge keeps the tools it was sent, and a turn whose finish said so (`toolsKept`) is followed by turns
  that send only their hash (`toolsHash`), until they change or a turn fails. On a thread with 1,247 tools (6.7 MB),
  this left 504 (0.6 MB): the tool names in each request went from 68k to 26k characters, Claude Code's process from
  about 380 to 260 MB, its bridge from about 230 to 150-180 MB.
- **Side chats fork on Claude Code and Codex only.** A side chat ([side-panel.md](side-panel.md#side-chat)) starts
  from a copy of its thread's conversation where the harness can fork one through what Brigade already uses for side
  replies: Claude Code through the Agent SDK's session fork (unmodified binary), Codex through `thread/fork`, both
  behind the bridge patches (`BRIGADE_FORK_SESSION`, and `BRIGADE_FORK_KEEP` to keep the fork). Pi and Antigravity,
  and a thread whose saved conversation is on another account or harness, get a side chat anyway, told the thread's
  conversation as written (its transcript) rather than none: the side question is still answerable, with less of the
  thread's tool output. Every side chat's first turn also gets the framing note and the digest of what the thread did
  since its last finished turn, both built by code, no model. It works in the thread's folder (not read-only, as in
  t3code), so a side chat is a thread of its own (`Session.side`) under the thread rather than a sub-thread: no
  report, out of the sidebar and the Tree.
