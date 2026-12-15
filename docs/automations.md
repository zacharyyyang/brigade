# Automations

In visible text this page and its sidebar item are called **Routines**, at `/app/routines`
(`/app/automations` redirects there); the code, the API and this spec keep the names
automations and schedules.

Automations are work that starts without anyone typing a message. Triggers already
do this from events (`apps/api/src/triggers.ts`). This step adds **schedules**: a
teammate is prompted with the same instructions on a cron schedule. Each firing
starts a fresh thread.

The name is "schedule" because a **task** then meant an item on the Tasks board (gone since:
docs/hand-offs.md).

## Decisions

- **A new `Schedule` model.** A `Trigger` needs a connection and an event; a schedule
  has neither.
- **Cron plus a timezone.** The editor's presets write cron, so "Daily at 09:00" means
  09:00 in the schedule's timezone, DST included. The timezone defaults to the
  browser's. Runs are at least 5 minutes apart.
- **The owner's accounts.** A run uses the AI accounts of the member who created the
  schedule (`ownerMemberId`), the same way a trigger uses its creator's. Only the owner
  edits it. Admins may also pause or delete any schedule.
- **A run is an ordinary thread.**
  - The first message is the instructions, after one line saying which schedule
    this is, when it was due, and that nobody is watching live.
  - The origin is `schedule`.
  - It has the teammate's grants, policy, caps, memory and library.
- **The computer:** the workspace computer, or else the owner's own machine, the same
  choice `deliver()` makes.
- **No overlap.** A firing is skipped while the previous run's thread is still
  `running`, or `starting` for less than 15 minutes. A thread stuck in `starting` (its
  queued prompt lost in a restart) does not block the schedule for ever.
- **No pile of asks.** A firing is skipped too while the previous run waits on a person: its
  ticket, question or approval still open (status `waiting`), or those of a sub-thread it waits
  for, one or two levels down (`awaited`; `apps/api/src/runs-waiting.ts`), as a run whose turn
  ended waiting for its sub-threads is idle. A sub-thread it started without waiting for it leaves
  the routine free. It holds only a firing less than 20 hours (`WAITING_HOLDS_MS`) after the
  routine's previous one, while that run started less than 20 hours ago: a routine that runs daily
  or less often always starts its run, even right after a Run now that waits. Run now still starts
  one, and a playbook's schedule is never held (each firing takes the events that came since, and
  its runs a day bound it). A routine that ran every half hour, asking a person for an access
  nobody could give, opened the same ticket on each run: 22 in two days.
- **Missed firings collapse.** After downtime, a schedule runs once, not once per
  missed firing.
- **Never silent.** When a run cannot start, the owner gets a `question` ticket. Only
  one is open per schedule at a time, as for triggers.
- **History is the threads.** No separate table of runs: `Session.scheduleId` lists them.
- **Silent, optionally.** A schedule may be silent (`Schedule.quiet`): each run of its own starts
  quiet (`Session.quiet`, as a mailbox rule's thread), so it stays out of the sidebar's Threads,
  Today's thread feed, the Board's cards and notifications until a person takes part in it (a
  message, a takeover, a pin) or it needs one (a ticket opens in it), which sets
  `surfacedAt`. The sidebar's Pinned lists leave its runs out too (`pinnedListThreads`): a run
  linking a line of a pinned list needs nobody. Its run dots on Routines (the latest eight)
  and search still find them, and Today's routines still shows its status.
  Failures are never silent: a run that fails or cannot start reaches its owner under Needs
  you as for any routine (`apps/api/src/failed.ts`). For upkeep such as sorting an inbox each
  morning, where a run with nothing to say should take nobody's attention. A schedule that
  reports to a thread ignores it: its runs are children, out of the sidebar already. The
  editor offers it as **Silent**, the row's menu as **Make silent** and **Show runs in
  sidebar**, the row says **Silent**; it applies to the next runs, not those already made.
- **Its own model and effort, optionally.** A schedule may name the harness and model
  (`Schedule.harness`, `model`) and the effort (`Schedule.effort`) its runs start on, as a
  thread's pick does (`Session.harness`, `model`, `effort`; threadRun). Unset, a run uses the
  teammate's own model and the harness's default effort. The editor offers them as Model and
  Effort; a teammate passes `model` (an id) and `effort` to its schedule tools only when the
  person asks.
  - Pi and Antigravity only while they are open to the owner, checked on save and on each
    firing. The model's account is looked for as each run starts (startThread); none
    usable is a failed firing, with its ticket.
  - A runner too old to run a thread's own model (THREAD_RUN_PROTOCOL) fails the firing
    rather than run the teammate's own model in silence.
  - A model its harness no longer lists falls back to the teammate's own (threadRun).
- **Teammates create schedules too**, when someone asks in a thread for recurring work.
  - Only in a member's thread, never one started by a trigger or a schedule. An event
    cannot set up recurring work, and a schedule cannot multiply itself.
  - The owner is the thread's starter: they asked, and the runs spend their accounts.
  - Only while the thread works for its starter alone (`shownAccounts()`, as for
    triggers). Once another member asks in it, the teammate sets up, lists and changes no
    schedule there: another member would otherwise set up or steer work that runs on the
    starter's accounts, with their instructions, for good.
  - A schedule a teammate creates is active immediately and is marked as made by that
    teammate. Its runs are still bounded by the teammate's grants, policy and caps.

## Data

```prisma
enum SessionOrigin { member trigger schedule }

model Schedule {
  id             String    @id @default(cuid())
  organizationId String
  workspaceId    String
  teammateId     String
  title          String
  instructions   String    // the first message of each run
  cron           String    // 5 fields
  timezone       String    // IANA, e.g. "Europe/Paris"
  ownerMemberId  String    // runs on this member's accounts
  createdByTeammateId String? // set when a teammate created it from a thread
  pausedAt       DateTime?
  nextRunAt      DateTime? // null while paused
  lastError      String?   // why the last firing could not start; cleared by the next start
  createdAt      DateTime  @default(now())
  updatedAt      DateTime  @updatedAt
  sessions       Session[]

  @@index([nextRunAt])
  @@index([workspaceId])
}

// Session gains: scheduleId String? (Schedule, onDelete: SetNull), @@index([scheduleId, createdAt])
```

## Scheduler

`apps/api/src/schedules.ts` holds the scheduler. `watchSchedules()` is started from
`index.ts`, next to `watchSubscriptions()`.

**Tick.** Every 60 s, with a `ticking` guard against overlapping ticks. The first tick
waits for the next minute boundary, so a 07:00 run starts within a second or two of
07:00. Cron's resolution is a minute anyway.

1. Find schedules that are not paused and whose `nextRunAt` is at or before now.
2. For each one, move `nextRunAt` to the next firing after now, with
   `updateMany({ where: { id, nextRunAt: old } })`.
3. Call `fire()` only if that update changed a row.

The conditional update means a firing runs once, even with two instances.

**`fire()`** is also what Run now calls:

1. **Skip.** Do nothing if the teammate is archived, or the latest thread is still
   running (see No overlap).
2. **Start.** Call `startThread()` with the schedule's teammate, the computer, the
   owner, the instructions, and origin `{ kind: 'schedule', scheduleId }`. The thread's
   title is `"<title> · <date>"`.
3. **Failure.** On `offline`, or an `HTTPException` such as `noAccount`, set
   `lastError` and send the owner a ticket.
4. **Computer off.** On `offline` (a member's own computer whose runner is not
   connected), the ticket is one per computer and owner, not one per routine
   (`src/offline-runs.ts`): it names each routine once, with its latest missed
   time ("2 routines didn't run: your Mac was off"), says it runs once the
   computer is back and, where Brigade Cloud is sold, offers it (Get Brigade
   Cloud), since Cloud keeps routines running while the computer is off. Firings
   at the same minute take a lock on the computer and owner, so they make one
   ticket, and a routine's older per-routine ticket for the same reason closes.
   What runs later is kept on the routine itself (`Schedule.missedAt`,
   `missedComputerId`), never only on the ticket, so dismissing the ticket
   changes nothing. When the computer's runner says hello again
   (`hub/runner-messages.ts`), each routine it missed is claimed on its own row
   (both fields cleared where they still hold, so two hellos at once run it once)
   and runs once, however many firings it missed; its run's message says it runs
   late. Not one paused, nor one whose next firing is due within 5 minutes (or
   overdue): that firing runs it. A regular firing's claim (moving `nextRunAt`)
   clears the pending catch-up in the same write, and the catch-up's claim needs
   `nextRunAt` as it read it, so the two never start together. A miss noted
   while the runner is already back (its hello raced the firing) is caught up at
   once. The ticket closes once none of its routines still waits. A late run that
   cannot start notes its miss again: it is caught up at once only on a newer
   connection than the one it ran for (a hello that came meanwhile found nothing
   to run), else at the next hello, so it never loops. Its lastError stays until
   a run starts, so the routine waits in Needs you with Run now.

**Code to change:**

- `startThread()`'s `origin` becomes a union of the trigger and schedule cases.
- The audit actor is `system / schedule:<id>`.

Cron parsing and next runs come from [`croner`](https://github.com/hexagon/croner).
It goes in `@brigade/contracts`, so the API and the editor validate the same way.

## Agent tools

Three tools, each a tool in `harness/tools.ts`, sent from
the runner to the API as `schedule.call { callId, sessionId, teammateId, operation }`,
handled by `handleScheduleCall` in `schedules.ts`, and answered with `connector.result`.

- **Whose schedules.** Scoped to the person the thread works for, never to the teammate
  (`shownAccounts()` in `thread-spec.ts`, the rule of `list_apps` and the trigger tools):
  the thread's starter while no other member asks in it. A thread several people ask in, or
  one another member alone asks in, has no such person: it makes, lists and changes no
  schedule, and says why.
- `create_schedule { title, instructions, cron, timezone?, attachToThread?, quiet?, model?, effort? }`
  - Creates a schedule for the calling teammate, owned by the thread's starter.
  - Refused in a thread started by a trigger or a schedule, and in a thread several people
    ask in: a person sets one up from a thread of their own.
  - If `timezone` is missing, it uses the owner's latest schedule, else UTC.
  - `model` is a model's id alone (`claude-sonnet-5-5`): its harness is the teammate's
    own when that lists it, else the model's vendor's (`scheduleRunOf`).
  - The result describes when it runs, in words, and gives the next 3 runs, so the
    teammate can confirm with the person in one line.
- `list_schedules {}`
  - Lists the schedules this teammate runs that the thread's starter owns: title, when,
    next run, paused. Never another member's, with their instructions. In a thread several
    people ask in, none, with a `note` saying why.
- `update_schedule { scheduleId, title?, instructions?, cron?, timezone?, paused?, quiet?, model?, effort? }`
  - `model` or `effort` `"default"` puts back the teammate's own model or the default effort.
  - Changes a schedule this teammate runs. Only from a thread whose starter owns it,
    working for them alone. Another member's schedule is refused with the message of an
    unknown id, so the thread learns nothing of it.
  - Deleting is left to people, on the Automations page.
- **Wake-ups and runs that report to a thread** need no such rule. A wake-up (`set_wakeup`)
  prompts the same thread again, with no member, so it works for whoever the thread already
  works for. A run that reports to a thread several people later ask in still runs its
  owner's instructions on their accounts, as they set it up; what it reports, the members
  could already read in the run's own thread, and the parent's `message_thread` into the run
  passes its askers on (`onBehalfOf`), so the run then uses no member's own Apps.
- A schedule made from a thread reports there, and belongs to it:
  - It is in that thread's project. The Edit dialog shows the project without a picker,
    `PATCH /schedules/:id` refuses another one, and moving the thread moves the schedule
    (and every child thread below it).
  - Deleting the thread deletes the schedule and its runs, with their files. The
    confirmation names the schedules that go with it.

In `instructions.ts`, a few lines on when to create a schedule:

- **Create one** when the person asks for something to happen repeatedly or at a later
  time ("every morning", "each Monday", "remind me on Friday").
- **Write the instructions so they stand alone.** Each run starts a fresh thread with no
  memory of this conversation, so they must name the inputs, the steps and where the
  output goes.

## API

| Route                        | What                                                                 |
| ---------------------------- | -------------------------------------------------------------------- |
| `GET /schedules`             | every schedule, with its teammate, owner, next run and latest thread |
| `POST /schedules`            | create; the creator is the owner                                     |
| `PATCH /schedules/:id`       | edit (owner only)                                                    |
| `POST /schedules/:id/pause`  | owner or admin                                                       |
| `POST /schedules/:id/resume` | computes `nextRunAt` from now                                        |
| `POST /schedules/:id/run`    | Run now; `nextRunAt` stays                                           |
| `DELETE /schedules/:id`      | owner or admin; its threads stay                                     |

Bodies are validated by `CreateSchedule` and `UpdateSchedule`: the cron expression,
the timezone and the 5-minute minimum.

## Dashboard

- **Sidebar.** **Automations** is added to `NAV`.
- **`/app/automations`.** A list of schedules. Each row has:
  - the title and teammate;
  - when it runs, in words, e.g. "Mondays at 07:00 (Paris)", from
    [`cronstrue`](https://github.com/bradymholt/cRonstrue);
  - the next run;
  - the last run, which links to its thread, or `lastError`;
  - an active switch;
  - Run now, Edit and Delete;
  - "by \<teammate\>" when a teammate created it.
- **New and Edit sheet.**
  - Fields: teammate, title, instructions.
  - **When:** hourly, daily at a time, weekdays at a time, weekly on a day at a time, or
    custom cron.
  - The timezone, and the next 3 runs, computed in the browser.
- **Thread page.** "started by schedule _\<title\>_ on \<owner\>'s accounts", linked to
  Automations.

## Triggers from a thread

Teammates also set up **triggers** when someone asks, in a thread, for work to start when
something happens elsewhere ("each failed payment", "every new Sentry error"). The tools
are `list_triggers` and `create_trigger`, sent as `schedule.call` operations
(`apps/api/src/trigger-calls.ts`).

- **What can trigger.** `list_triggers` lists each App account's events from the catalog,
  with their options, and the teammate's own triggers. Any other service that can send a
  webhook is a new custom app: `customApp` (its name) with the event `received`.
- **Whose accounts.** As `list_apps`, scoped to the person the thread works for, never to the
  teammate (`shownAccounts()` in `thread-spec.ts`, one rule for the three tools): shared
  accounts, and the starter's own (reach `mine`) while no other member asks in the thread.
  Another member's own account is never listed, even granted to the teammate, and
  `create_trigger` refuses its `connectionId` with the message of an unknown one, before any
  ticket, so the thread learns nothing of it. Checked again once a person approves.
- **Its own triggers** (`yourTriggers`) are those its starter set up, on accounts the thread
  shows, with a custom app's URL: only in a member's thread working for them alone. The URL is
  a key that starts threads on the starter's accounts, so a thread several people ask in, or
  one an event, a schedule or a playbook started, lists none.
- **Instructions.** Each trigger has standing instructions (`Trigger.instructions`). They
  open each thread it starts, before the event. Admins can also give them on the Apps page.
- **An owner or admin approves each one.** A trigger lets an outside event start work on
  someone's accounts, and on the Apps page triggers are admins-only. So `create_trigger`
  opens an `approval` ticket (`payload.triggerAction`) and waits for the decision, the same
  way a connector write does. The thread shows it as an approval, and Needs you shows it to
  admins only. The thread's starter cannot allow it unless they are an admin.
- **Once approved:**
  - The trigger is made with the same checks as the Apps page (`createTrigger()` in
    `routes/triggers.ts`).
  - Its threads run on the accounts of the thread's starter, as a schedule's do, and in
    the thread's project.
  - A new custom app is added by the approver.
  - The teammate gets the URL in the same turn, so it can set up the sender itself.
- **Signing secret.** A custom app's hmac secret is never put in a reply. It is saved as a
  credential (kind `other`) that only that teammate may use, without asking. The teammate
  loads it with `use_credential` to set up a sender it controls.
- **Refused** in a thread started by an event, a schedule or a playbook's run, as for
  schedules; and in a thread several people ask in, also when that changes while the ticket
  waits: the trigger's threads would run on the starter's accounts at another member's
  request.

## Build order

1. Schema and migration.
2. Contracts: inputs, cron helpers, and the `schedule.call` message.
3. API: `schedules.ts` (scheduler and `handleScheduleCall`) and `routes/schedules.ts`;
   the schedule case of `startThread()`'s `origin`.
4. Runner: the three tools and the lines in the instructions.
5. Dashboard: the page, the sheet and the thread label.

## Later

These are worth doing when someone asks for them:

- **Triggers on the Automations page**, and one run history for both kinds, with
  skipped and failed runs as rows (`AutomationRun`).
- **Behavior:**
  - "Notify me" for results: on Today, then email.
  - A `finish_run` tool, so the teammate can say "nothing to do".
  - Pause a schedule after repeated failures.
  - A time limit per run.
- **Options:**
  - A continue mode that reuses one thread, so each run sees the ones before it.
  - Overriding the model or the computer.
- **Templates** (a check-in or heartbeat, a daily digest), a week calendar, and
  duplicating a schedule.
