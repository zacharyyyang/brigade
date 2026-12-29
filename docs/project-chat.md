# Project chat

One conversation per person and project. Its lead answers questions, works on a task or hands it to
a sub-thread. Reports arrive in one inbox. The lead writes to the person when it matters. Behind the `project_chat` feature
([feature-flags.md](feature-flags.md)): an experiment, tried by the team first.

Everything here applies to a project chat only. Each place it changes asks `isChat(thread)` first
(`Session.chatOfProjectId` is set), so any other thread, with sub-threads or not, works as in
[sub-threads.md](sub-threads.md).

Code: `packages/contracts/src/project-chat.ts` (limits, the inbox's prompt, the roster),
`apps/api/src/project-chat.ts` (the inbox, merges, pausing, handing over, questions),
`apps/api/src/project-tasks.ts` (tasks, what they wait for, suggested goals),
`apps/api/src/project-checks.ts` (open work nobody is on), the runner's
`chatTools` (`apps/runner/src/harness/tools.ts`), `lead` (`apps/runner/src/instructions.ts`) and
`quietTurn` (`apps/runner/src/threads.ts`), and in the dashboard `components/project-chat.tsx` and
`lib/project-chat.ts`.

## The chat

- A thread like any other (`Session`), with `chatOfProjectId`: one per member and project, named
  “<project> chat”. A second one is refused (409). It stays in its project and is never done.
- The project's page opens on the chat. New thread starts independent work, and Back to project
  chat returns to the lead. The person chooses the teammate and computer. A runner older than
  `PROJECT_CHAT_PROTOCOL` cannot start a chat.
- Its threads are sub-threads (`origin` child) on two levels, as elsewhere.

## The inbox

What comes for the lead (a report, a wake-up it set, a merge, a reply) is kept as wake-ups. In an
ordinary thread each goes in a prompt of its own; here, `flushInbox` sends **all that is due in one
prompt**, once the lead is at rest: at its turn's end, or at the minute's tick.

- One group at a time (`Wakeup.batchId`, claimed under a lock), sent again under the same id when
  its computer was offline, for a week at most.
- Of a thread that reported twice, only the latest report. A report the lead already read
  (`read_child`) is not sent.
- No report waits for the others: a chat's threads are never `awaited` (reviews it asked for are).
- Chief's and goals' wake-ups go alone, as before.
- **Every merge** of a pull request of the chat or of one of its threads, at any level, wakes the
  lead (`noteMerge`), whatever else is open; its thread is not woken. Merges within a minute of the
  first (`CHAT_MERGE_WINDOW_MS`) come together, and go with any news due before. One the lead merges
  itself in its turn is no news. An ordinary thread keeps its own rule (`wakeOnMerge`).

## Going on by itself

The lead's instructions (`lead`) and the end of each inbox prompt ask it to go through every open task
before it ends a turn: start what is ready, verify what was reported, and pause the rest with what it
waits for. Within the goals the person gave, it investigates, drafts, fixes, tests and opens pull
requests without asking. It asks before it merges, sends, publishes, pays, deletes or goes beyond
those goals, for all it needs in one message. This is guidance: permissions and approvals are enforced
as everywhere else.

### What a paused task waits for

`pause` takes a reason, kept as the task's `wait` (`TaskWait`). The runner's tool refuses one without
it; a runner from before sends none, and the lead's list of tasks says the reason is missing.

| Wait     | Set with                                       | What it does                                                                                               |
| -------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `person` | `ask`                                          | Opens a ticket of the chat, for its owner alone: Today, the sidebar, the Board and notifications count it. |
| `event`  | `waitFor`, `until`                             | Wakes the lead at that date (90 days ahead at most) to check it. Shows as Scheduled.                       |
| `hold`   | the person, or a ticket set aside with Not now | Stays until the person resumes it, or the lead passes a message they wrote after it.                       |

The owner answers in a line, on Today, on the project's page or above the chat's message box. The answer
is a message of theirs in the chat (`SendMessage.projectTask`), which names the ticket they read: once
another question took its place, the answer is refused, and so is Not now. The task becomes ready, with
the answer among its decisions, in the transaction that keeps the message for its computer
(`settleTask`, `apps/api/src/project-dispatch.ts`): neither is ever saved without the other.
A daily cap holds the message in its ticket, which closes only once the message is kept. What releases a
hold goes by when the API got the person's message (`sentAt`, kept through a cap or a move), not by when
the lead read it.
A pause for something else, or any step that ends it, closes the ticket and cancels the date.

A chat at rest is never Stopped on the Board: it is In progress while a thread of it works or a task
has a date to come, and shows no card otherwise.

### Open work nobody is on

Every ten minutes, the `project-checks` job looks for chats at rest with open work nothing moves: a
ready task, one the lead left active, an assignment whose thread stopped and was not verified, a pause
with no reason or past its date. What waits for the person, for a date, for a prerequisite or for a
thread at work does not count. After four hours with no activity (`CHAT_CHECK_MS`), the lead is woken
with the list. While nothing changes, the next check comes after twice as long, five in all
(`CHAT_CHECKS`: about five days). Any activity starts over.

### Suggested goals

`suggest_project_goal` offers a goal nobody asked for, with its expected result and why. It is no task:
the lead can neither activate nor delegate it. The owner sees it above the message box and on the
project's page. Start sends their message and makes it a ready task; declining it tells the lead not to
suggest it again. Three wait at once at most (`CHAT_SUGGESTIONS`).

## Speaking

In a turn the person started, the lead replies as usual. In one its news started, the person reads
only what it sends with `message_user`; the rest folds into “Worked…”. With nothing to tell, it calls
`end_turn`: the turn is **quiet** (`turn.completed.quiet`). Consecutive quiet turns fold into one
“2 background updates” line. Expand it for the reason and the work. They send no notification
and leave a read chat read. A news turn that ends with
neither is asked for a reply, as any turn (`ReplyWatch`); one with either is not.

## Tasks and execution

A `ProjectChatTask` belongs to the project chat. Its ID stays stable when its executor changes.
A short answer needs no task. For a deliverable the lead calls `create_project_task` with a goal,
an expected result and the relevant requests. A repeated goal for the same requests returns the
existing task. The chat can have one active lead task and multiple delegated tasks at once.
This queue is separate from Board lists and ordinary threads.

| Action             | Effect                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `activate`         | Claim a ready task for direct work, including file changes and checks.                                                                     |
| `yield`            | Save the checkpoint and next step. Put the task back in the queue.                                                                         |
| `pause` / `resume` | Hold queued or active work, with what it waits for. Pause again to change that. Pausing active work requires a checkpoint and next step.   |
| `start_child`      | Use taskId and taskVersion to transfer queued or active work. A new task is created automatically for a one-step delegation without an ID. |
| `take_back`        | Reclaim an assignment after the worker settles. Keep the same task and a link to the worker.                                               |
| `return_to_thread` | Assign it back to that worker. Send instructions with `message_thread`.                                                                    |
| `finish`           | Record a verified result, which satisfies dependencies. A report alone leaves the task in review.                                          |
| `reopen`           | Queue finished work again, retaining its earlier result in the checkpoint. Resolve active or completed dependents first.                   |

`apps/api/src/project-tasks.ts` serializes edits and assignment on the same tree lock as worker
creation. A follow-up checks the assignment version in the transaction that queues the message.
A cap ticket reserves the assignment until denial or until approval and the command commit
together. The ticket holds just the follow-up. Neither creating nor denying it changes the
worker's current turn or status. The lead cannot take the task back until the worker has applied the read or cancellation
to its status. An event stored beyond a gap in the sequence does not count.
`update_project_task` requires the current version. Dependencies can only reference
distinct tasks in this chat. The server rejects cycles and unfinished prerequisites at activation,
delegation and completion. A missing dependency stays blocked until the lead revises it.
Priority orders ready tasks high, normal, low and then oldest first. A higher priority request
can prompt a switch at a safe point. A priority change never terminates an in-flight command.
The lead checks real effects against saved notes before repeating a step. An interrupt during
direct work saves a notice in the held inbox. Resume delivers the notice even when no worker
has news. An accepted member prompt or retry already includes the current task and checkpoint.

Changes that make work runnable enqueue one pending notification in the existing inbox. The
lead can drain the queue immediately, cancelling an unclaimed notification. Reading the queue
does not schedule another turn. Normal inbox holds and limits still apply. The model chooses
which ready outcome to work on and verifies the result. The API enforces the state transitions.

## Requests and memory

The lead looks up the chat owner's messages with `project_requests` (12 at a time). It selects
the IDs for this particular job, including clarifications, in `start_child.requestIds`. A single
owner message is unambiguous. With several, the API refuses to pick one. It verifies those event
sequences in this chat and quotes them in order, marking excerpts for long requests. A report
cannot supply a request ID of its own. The lead can choose the thread's model and effort.

Tasks retain the goal, expectation, prerequisites, owner message IDs, decisions, checkpoint,
next step and verified result. `message_thread` can link more requests. The lead receives a
summary including its current task and up to ten ready tasks, plus recent worker reports,
questions and pull requests. `project_tasks` pages through work in groups of 20, or returns
the full record by ID. `read_child` includes the linked task notes. `update_project_work`
can still annotate a delegation by thread ID. The migration imports earlier `Session.chatWork`
briefs. When the member explicitly removes a thread from the project chat, the linked task
and its notes leave the queue. The worker's own conversation stays intact.

## Project work and decisions

The project page and chat both show a compact summary. Project work shows lead and delegated
tasks, each once, plus helpers, grouped by state. The chat owner can adjust priority in Task
details and pause or resume queued work. People can inspect results, message a worker, stop a
running thread or retry a failure. The panel shows pull requests waiting on a person
using the same rules as Today and the same review and merge controls as the thread.

The summary keeps **Queued** and **Ready** visible even when it folds other counts. Open
Project work to see what each task is waiting for.

- **Queued** means the computer reported a wait for a free slot or memory. Each row shows the
  computer and time spent waiting for that resource, longest first. A slot on one computer
  can free up before one on another, so this order does not predict which turn starts next.
- **Ready** means the lead can pick up or delegate the task. Priority orders this list.
  **Blocked** names the prerequisites the lead still needs to verify.
- **Waiting** groups work waiting for the lead or a sub-thread. It is counted separately
  from **Working**.

The panel, inline sub-thread links and the lead's roster use the runner's recorded queue events.
Starting a turn clears its wait, even when the thread status stays the same. No change to scheduling
or concurrency limits is required.

The project page, chat and work panel show one request at a time. The answer goes straight to
the thread that asked. Approvals use the existing Tickets permissions, preview and resolution
endpoint. When an action requires the original thread, Open takes you there. Quoted requests,
reports and saved decisions never substitute for an approval.

## Limits

| Limit                         | Value | Constant               |
| ----------------------------- | ----- | ---------------------- |
| At work right under the chat  | 12    | `CHAT_THREADS_AT_WORK` |
| At work under each of those   | 8     | `CHAT_HELPERS_AT_WORK` |
| At work in all                | 24    | `CHAT_TREE_AT_WORK`    |
| Threads started in 24 hours   | 40    | `CHAT_THREADS_A_DAY`   |
| News turns without the person | 100   | `CHAT_NEWS_TURNS`      |
| Goals suggested at once       | 3     | `CHAT_SUGGESTIONS`     |
| Checks while nothing changes  | 5     | `CHAT_CHECKS`          |

They replace `WAKEUPS_IN_A_ROW` and `SUBTHREADS_AT_WORK` there.

## Pausing

The inbox is held, and nothing is lost, while (`chatPaused`):

- `stopped`: the person stopped the lead's turn. Their next message, or Resume above the message box,
  goes on. Its threads work on; the lead may start none.
- `failed`: its last turn failed, until it is tried again or the person writes.
- `limit`: `CHAT_NEWS_TURNS` was reached, until the person writes.

Only the chat's owner can retry it, including when resuming multiple threads after a usage limit.
Each Stop has a version, so a delayed message or Resume cannot undo a later Stop.

An owner or admin can pause all project chats from Project work. This persists on the workspace,
blocks new chats, handovers, lead prompts and delegation, and requests an interrupt for active
leads. A disconnected computer may not receive the interrupt immediately. Runners check
`project_turn` before invoking a lead, including locally queued turns and retries. A turn blocked
or interrupted during this check shows a retryable error. Each accepted decision keeps its ID
through any wait for approval. Retry sends pending answers and blocked messages in order to the
teammates originally addressed. Starting a turn records delivery so another Retry skips it,
even on a replacement computer. A redundant approval starts no turn. A new message, answer or
approval from the owner also restores pending inputs first. Messages originally read together
stay together on Retry. The first queue event fixes a message's position among answers,
and the read event provides its final text. If a runner stops between turns in a batch,
the chat may be idle or waiting on a new question. On reconnect or release of a pause, Brigade
checks both states for missing delivery receipts and sends just the outstanding inputs. If the
runner reports completion after reconnecting, Brigade checks again when that event arrives,
even if it also reported the start late. The runner reports the last event it has buffered per
thread when connecting. Recovery waits for events through that sequence, including when a
whole turn happened offline or the events come in several batches. If the outbox contains
a start with no end, the original teammate can pick up that interrupted turn. Edits and
cancellations on a replacement computer continue from the thread's last sequence number.
Unread messages share the same recovery batch as
decisions. An edit keeps the original queue position, and a cancellation removes the message.
A waiting chat stays waiting when its computer reconnects during a workspace hold.
Questions and approvals on the lead stay open during a pause.
Existing workers continue independently.
Reports stay pending. A pending command gets a fresh 24 hours for delivery after Resume,
without changing its place in line. An interrupted lead gets one reminder to verify unfinished work,
including a turn that was only handling reports.
Resume lets the next tick drain pending reports. Individual stops, errors and limits still apply.

## Handing over and taking back

- “Hand to the project chat” in a thread's menu puts it under the member's chat of its project: the
  lead hears of it at once, and its reports from then on. Only a thread of the member's own, at the
  top, whose sub-threads have none.
- “Take back from the project chat” makes it a thread of its own again.
- Deleting a chat releases its workers as independent threads. To delete a project, first
  remove its chats. Archiving the project keeps its chats and their assignments together.

## API

| Route                                  | What it does                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------- |
| `POST /threads` (`projectChat`)        | Starts the member's chat of `projectId`                                          |
| `GET /projects/:id/chat`               | Its state for the project's page, or null                                        |
| `GET /threads/:id/chat/work`           | Tasks, workers, results and waiting pull requests                                |
| `POST /threads/:id/chat/tasks/:taskId` | Change priority, pause or resume a task, or decline a suggested goal, by version |
| `GET /projects/chat/hold`              | Read the workspace pause                                                         |
| `PUT /projects/chat/hold`              | Pause or resume orchestration for this workspace (owner/admin)                   |
| `GET /threads/:id/asks`                | What its threads and tasks wait on a person for                                  |
| `POST /threads/:id/chat/resume`        | Goes on after Stop                                                               |
| `PUT /threads/:id/chat`                | Hands a thread to the chat (`on: true`), or takes it back (false)                |

## Closing the experiment

Pause the workspace first to interrupt active leads. Removing the feature flag hides the entry
point and blocks further turns for existing chats as well. The flag alone does not interrupt an
already running model. Neither action deletes work. To end one chat, delete it. Its threads stay.
