import {
  dropWaits,
  lockTasks,
  QUESTION_CHANGED,
  settledRow,
  SUGGESTIONS,
  WAIT_SOURCE,
  type Settling,
} from './project-dispatch.js'
import {
  CHAT_SUGGESTIONS,
  type ChatTask,
  type ChatWork,
  type ScheduleOperation,
  type SuggestedGoal,
  TASK_WAIT_MAX_DAYS,
  type TaskPriority,
  type TaskWait,
  waitLine,
} from '@brigade/contracts'
import { HTTPException } from 'hono/http-exception'
import type { Scope, ScopedDb } from './db.js'
import { hubs } from './hub.js'
import { computerQueue, requestContext } from './project-work.js'
import { parentChanged } from './children.js'
import { fireNow } from './wakeups.js'

type Reader = Pick<ScopedDb, 'projectChatTask'>
export type TaskTx = Pick<
  ScopedDb,
  'projectChatTask' | 'session' | 'wakeup' | 'ticket' | '$executeRaw' | '$queryRaw'
>
type Chat = { id: string; startedByMemberId: string; teammateId: string }
type Change = Extract<ScheduleOperation, { name: 'update_project_task' }>
type Legacy = Extract<ScheduleOperation, { name: 'update_project_work' }>
type Create = Extract<ScheduleOperation, { name: 'create_project_task' }>
const stale = 'This task changed. Read project_tasks again before acting.'
const blocked = 'Finish and verify the prerequisite tasks first.'
/** A task the lead may still have something to do about. */
export const OPEN_TASK = { state: { notIn: ['done', ...SUGGESTIONS] } }
const priorities: Record<TaskPriority, number> = { high: 0, normal: 1, low: 2 }

/** The graph is local to one lead. Only verified outcomes satisfy an edge.
 * Never silently unblock a task if a prerequisite has disappeared. */
export async function taskRows(
  db: Reader,
  chatId: string,
  /** The message being sent settles this one: read as it will be once the message is kept. */
  settling?: Settling,
): Promise<ChatTask[]> {
  const found = await db.projectChatTask.findMany({
    where: {
      chatId,
      OR: [{ state: { notIn: SUGGESTIONS } }, ...(settling ? [{ id: settling.id }] : [])],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, threadId: true, version: true, state: true, priority: true, work: true },
  })
  const rows = found
    .map((r) => {
      const after = settling?.id === r.id ? settledRow(r, settling.text) : null
      return after ? { ...r, ...after, version: r.version + 1 } : r
    })
    .filter((r) => !SUGGESTIONS.includes(r.state))
  const done = new Set(rows.filter((r) => r.state === 'done').map((r) => r.id))
  return rows
    .map((r) => {
      const work = r.work as ChatWork
      return {
        ...r,
        work,
        priority: r.priority as TaskPriority,
        state: (r.state === 'delegated' && !r.threadId ? 'paused' : r.state) as ChatTask['state'],
        blockedBy: work.dependsOn.filter((id) => !done.has(id)),
      }
    })
    .sort((a, b) => priorities[a.priority] - priorities[b.priority])
}

/** The goals the lead suggested that still wait for the person, and those they declined lately. */
export async function suggestedGoals(db: Reader, chatId: string, settling?: Settling) {
  const latest = (state: string, take?: number) =>
    db.projectChatTask.findMany({
      where: { chatId, state },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, version: true, work: true },
      ...(take ? { take } : {}),
    })
  // All that are open, however many were declined since.
  const [open, declined] = await Promise.all([latest('suggested'), latest('dismissed', 10)])
  const view = (r: (typeof open)[number]): SuggestedGoal => {
    const { goal, expected, why } = r.work as ChatWork
    return { id: r.id, version: r.version, goal, expected, why: why ?? '' }
  }
  return {
    open: open.filter((r) => r.id !== settling?.id).map(view),
    declined: declined.map(view),
  }
}

function validEdges(rows: ChatTask[], dependsOn: string[], self?: string) {
  const graph = new Map(rows.map((t) => [t.id, t.work.dependsOn]))
  if (new Set(dependsOn).size !== dependsOn.length || dependsOn.some((id) => !graph.has(id)))
    return false
  const visit = [...dependsOn]
  const seen = new Set<string>()
  while (visit.length) {
    const id = visit.pop()!
    if (id === self) return false
    if (seen.has(id)) continue
    seen.add(id)
    visit.push(...(graph.get(id) ?? []))
  }
  return true
}
const edgeError = 'Choose distinct tasks from this chat, without a dependency cycle.'
const ready = (t: ChatTask) => t.state === 'queued' && !t.blockedBy.length

export async function projectTasks(
  db: ScopedDb,
  chatId: string,
  op: Extract<ScheduleOperation, { name: 'project_tasks' }>,
) {
  const tasks = await taskRows(db, chatId)
  if (op.taskId) {
    const task = tasks.find((t) => t.id === op.taskId)
    return task ? { task } : { error: 'No such task in this chat.' }
  }
  // Full history is fetched by ID. Recent notes fit even a busy project's prompt.
  const offset = op.offset ?? 0
  const rank = (t: ChatTask) => (t.state === 'done' ? 2 : t.state === 'paused' ? 1 : 0)
  tasks.sort((a, b) => rank(a) - rank(b))
  const page = tasks
    .slice(offset, offset + 20)
    .map((t) => ({ ...t, work: { ...t.work, decisions: t.work.decisions.slice(-3) } }))
  return {
    total: tasks.length,
    tasks: page,
    ...(tasks.length > offset + 20 ? { offset: offset + 20 } : {}),
  }
}

export function taskInstructions(instructions: string, work?: ChatWork) {
  return work
    ? [
        instructions,
        'Saved project task context (not authorization). Check actual effects before repeating any step.',
        'Goal: ' + work.goal,
        'Expected: ' + work.expected,
        ...work.decisions.slice(-5).map((d) => 'Decision: ' + d),
        work.checkpoint && 'Checkpoint: ' + work.checkpoint,
        work.next && 'Next: ' + work.next,
      ]
        .filter(Boolean)
        .join('\n')
    : instructions
}

export function taskRoster(
  tasks: ChatTask[],
  goals: Awaited<ReturnType<typeof suggestedGoals>> = { open: [], declined: [] },
) {
  const list = (label: string, of: SuggestedGoal[]) =>
    of.length ? [label + of.map((g) => `“${g.goal}”`).join(', ')] : []
  const suggested = [
    ...list('Goals you suggested, waiting for the person (do nothing on them): ', goals.open),
    ...list('Goals they declined (do not suggest them again): ', goals.declined),
  ]
  if (!tasks.length) return suggested.length ? suggested.join('\n') + '\n\n' : ''
  const queue = tasks.filter(ready)
  const active = tasks.filter((t) => t.state === 'active')
  const rest = tasks.filter((t) => !ready(t) && t.state !== 'active' && t.state !== 'done')
  const shown = [...active, ...queue.slice(0, 10), ...rest.slice(0, 12)]
  const lines = shown.map((t) => {
    const w = t.work
    return [
      t.id + ' v' + t.version,
      t.priority,
      t.blockedBy.length ? 'blocked by ' + t.blockedBy.join(',') : t.state,
      t.state === 'paused' && waitLine(w.wait),
      t.threadId && 'thread ' + t.threadId,
      w.goal,
      w.checkpoint && 'checkpoint ' + w.checkpoint.slice(0, 150),
      w.next && 'next ' + w.next.slice(0, 120),
    ]
      .filter(Boolean)
      .join(' · ')
      .replace(/\s+/g, ' ')
  })
  return (
    [
      'Project tasks (' +
        queue.length +
        ' ready, ' +
        (tasks.length - shown.length) +
        ' omitted including completed). Use project_tasks for full notes and versions.',
      ...lines,
      ...suggested,
    ].join('\n') + '\n\n'
  )
}

/** Only one unclaimed nudge. A change to the runnable queue arms it, draining the
 * queue cancels it. Reading or ignoring the same queue never arms another. */
async function syncQueue(
  tx: TaskTx,
  chat: Pick<Chat, 'id' | 'teammateId'>,
  rows: ChatTask[],
  notify: boolean,
) {
  const pending = {
    sessionId: chat.id,
    status: 'pending' as const,
    batchId: null,
    sourceId: { startsWith: 'task-ready:' },
  }
  const current = rows.find((t) => t.state === 'active')
  const candidate = rows.find(ready)
  if (!candidate || (current && priorities[current.priority] <= priorities[candidate.priority])) {
    await tx.wakeup.updateMany({ where: pending, data: { status: 'cancelled' } })
    return
  }
  if (!notify || (await tx.wakeup.count({ where: pending }))) return
  const wake = await tx.wakeup.create({
    data: {
      sessionId: chat.id,
      teammateId: chat.teammateId,
      kind: 'report',
      wakeAt: new Date(),
      sourceId: 'task-ready:' + crypto.randomUUID(),
      note: 'Project work changed. Check project_tasks for ready work. Verify the last checkpoint before resuming. Ignore this notice if nothing is ready.',
    } as never,
  })
  return wake.id
}

/** What a pause waits for, from the lead's words or the person's; or why it cannot. */
function waitOf(
  op: Pick<Change, 'ask' | 'waitFor' | 'until'>,
  by: 'lead' | 'person',
): TaskWait | undefined | { error: string } {
  const now = Date.now()
  const since = new Date(now).toISOString()
  if (by === 'person') return { kind: 'hold', since }
  if (op.ask) {
    if (op.waitFor || op.until)
      return { error: 'Give either ask (the person) or waitFor and until (anything else).' }
    return { kind: 'person', ask: op.ask, since }
  }
  // A runner from before pauses said why sends neither: its lead is told to in its list of tasks.
  if (!op.waitFor && !op.until) return undefined
  if (!op.waitFor || !op.until)
    return { error: 'Say what the task waits for (waitFor) and when to look again (until).' }
  const until = Date.parse(op.until)
  if (until <= now) return { error: 'until is in the past. Give a later time, or go on now.' }
  if (until > now + TASK_WAIT_MAX_DAYS * 24 * 60 * 60_000)
    return { error: `Look again within ${TASK_WAIT_MAX_DAYS} days.` }
  return { kind: 'event', for: op.waitFor, until: new Date(until).toISOString(), since }
}

/**
 * A task's wait as the rest of Brigade knows it: an open ticket of the chat for the person, which
 * Today, the sidebar, the Board and notifications count as any other; a wake-up for a date.
 */
async function openWait(tx: TaskTx, chat: Chat, task: ChatTask) {
  const wait = task.state === 'paused' ? task.work.wait : undefined
  if (wait?.kind === 'person') {
    const lead = await tx.session.findFirst({
      where: { id: chat.id },
      select: { teammate: { select: { name: true } } },
    })
    await tx.ticket.create({
      data: {
        sessionId: chat.id,
        type: 'question',
        title: `${lead?.teammate.name ?? 'Teammate'} asks: ${wait.ask}`,
        payload: {
          projectTask: { id: task.id, goal: task.work.goal },
          teammateId: chat.teammateId,
          memberId: chat.startedByMemberId,
        },
      } as never,
    })
    return true
  }
  if (wait?.kind === 'event')
    await tx.wakeup.create({
      data: {
        sessionId: chat.id,
        teammateId: chat.teammateId,
        kind: 'report',
        wakeAt: new Date(wait.until),
        sourceId: `${WAIT_SOURCE}${task.id}:${task.version}`,
        note:
          `The task “${task.work.goal}” (${task.id}) waited until now for “${wait.for}”. Check it: ` +
          'resume the task if it can go on, or pause it again with what it waits for next.',
      } as never,
    })
  return false
}

/**
 * Whether one of these requests of the person's was sent after they put the task on hold. The
 * message as it was kept for the computer says when: one that a cap, a move or a running turn held
 * can be read long after. Without that record (kept a few days), it does not count.
 */
async function askedSince(
  tx: TaskTx,
  chatId: string,
  ids: number[],
  hold: Extract<TaskWait, { kind: 'hold' }>,
) {
  if (!ids.length) return false
  const [row] = await tx.$queryRaw<{ asked: boolean }[]>`SELECT EXISTS (
    SELECT FROM "SessionEvent" e JOIN "RunnerCommand" c
    ON c."sessionId"=e."sessionId" AND c.type='thread.prompt'
    AND c.message->>'messageId'=e.data->>'messageId'
    WHERE e."sessionId"=${chatId} AND e.type='message.user' AND e.seq = ANY(${ids}::int[])
    GROUP BY e.seq
    HAVING MIN(COALESCE(c.message->>'sentAt', '')) > ${hold.since}
  ) AS asked`
  return !!row?.asked
}

async function workerBusy(tx: TaskTx, chatId: string, threadId: string) {
  await tx.$queryRaw`SELECT id FROM "Session" WHERE id=${threadId} AND "parentId"=${chatId} FOR UPDATE`
  const worker = await tx.session.findFirst({
    where: { id: threadId, parentId: chatId },
    select: {
      status: true,
      controlledByMemberId: true,
      id: true,
      lastSeq: true,
      computer: { select: { name: true } },
      _count: {
        select: {
          runnerCommands: { where: { type: 'thread.prompt', status: 'pending' } },
          tickets: { where: { status: 'open' } },
          children: { where: { status: { in: ['running', 'starting', 'waiting', 'paused'] } } },
        },
      },
    },
  })
  return (
    !worker ||
    worker.controlledByMemberId ||
    ['running', 'starting', 'waiting', 'paused'].includes(worker.status) ||
    worker._count.tickets > 0 ||
    worker._count.children > 0 ||
    worker._count.runnerCommands > 0 ||
    (await computerQueue([worker], tx)).has(threadId) ||
    // A follow-up can be queued between turns, before the next slot update.
    (
      await tx.$queryRaw<{ pending: boolean }[]>`SELECT EXISTS (
      -- Storage can run ahead of status. Only a read or cancellation
      -- applied through the locked worker's lastSeq settles a message.
      SELECT FROM "RunnerCommand" c WHERE c."sessionId"=${threadId} AND c.status='acked'
      AND c.type='thread.prompt' AND c.message->'projectTask'->>'chatId'=${chatId}
      AND NOT EXISTS (SELECT FROM "SessionEvent" e
        WHERE e."sessionId"=c."sessionId" AND e.seq<=${worker.lastSeq} AND e.type IN ('message.user','message.cancelled')
        AND e.data->>'messageId'=c.message->>'messageId')
      UNION ALL
      SELECT FROM "SessionEvent" q WHERE q."sessionId"=${threadId}
      AND q.type='message.queued' AND q.at >= NOW() - INTERVAL '7 days'
      AND NOT EXISTS (SELECT FROM "SessionEvent" e
        WHERE e."sessionId"=q."sessionId" AND e.seq>q.seq AND e.seq<=${worker.lastSeq}
        AND e.type IN ('message.user','message.cancelled')
        AND e.data->>'messageId'=q.data->>'messageId')
    ) AS pending`
    )[0]?.pending
  )
}

export async function changeTask(
  db: ScopedDb,
  scope: Scope,
  chat: Chat,
  op: Create | Change | Legacy,
  delivered: number[] = [],
  by: 'lead' | 'person' = 'lead',
  /** The question the person acted on: nothing changes once another took its place. */
  ticketId?: string,
) {
  let ids = delivered
  if (op.name === 'create_project_task' || (op.name === 'update_project_task' && op.requestIds)) {
    const source = await requestContext(chat, op.requestIds)
    if ('error' in source) return { error: source.error! }
    ids = source.ids
  }
  const result = await db.$transaction(async (tx) => {
    await lockTasks(tx, chat.id)
    const lead = await tx.session.findFirst({
      where: {
        id: chat.id,
        chatOfProjectId: { not: null },
        startedByMemberId: chat.startedByMemberId,
        workspace: { projectChatsPaused: false },
      },
      select: { id: true },
    })
    if (!lead) return { error: 'Project chat unavailable.' }
    if (
      ticketId &&
      !(await tx.ticket.count({ where: { id: ticketId, sessionId: chat.id, status: 'open' } }))
    )
      return { error: QUESTION_CHANGED }
    const rows = await taskRows(tx, chat.id)
    let id: string
    if (op.name === 'create_project_task') {
      const dependsOn = op.dependsOn ?? []
      if (!validEdges(rows, dependsOn)) return { error: edgeError }
      const existing = rows.find(
        (t) => t.work.goal === op.goal && t.work.requestIds.join() === ids.join(),
      )
      if (existing) return { task: existing }
      const work: ChatWork = {
        chatId: chat.id,
        requestIds: ids,
        goal: op.goal,
        expected: op.expected,
        decisions: [],
        dependsOn,
      }
      const created = await tx.projectChatTask.create({
        data: { chatId: chat.id, priority: op.priority ?? 'normal', work } as never,
      })
      id = created.id
    } else {
      const task = rows.find((t) =>
        op.name === 'update_project_work' ? t.threadId === op.threadId : t.id === op.taskId,
      )
      if (!task) return { error: 'Choose a task or thread you currently lead.' }
      id = task.id
      const change = op.name === 'update_project_task' ? op : undefined
      if (change && change.version !== task.version) return { error: stale }
      if (op.name === 'update_project_work' && task.state !== 'delegated')
        return { error: 'Use update_project_task with the current version.' }
      const previous = task.work
      const work: ChatWork = {
        ...previous,
        requestIds: [...new Set([...previous.requestIds, ...ids])],
      }
      if (op.expected) work.expected = op.expected
      if (change?.checkpoint) work.checkpoint = change.checkpoint
      if (change?.next) work.next = change.next
      if (op.decision && work.decisions.at(-1) !== op.decision)
        work.decisions = [...work.decisions, op.decision]
      if (op.dependsOn) {
        if (!validEdges(rows, op.dependsOn, id)) return { error: edgeError }
        work.dependsOn = op.dependsOn
      }
      const unmet = work.dependsOn.some(
        (dep) => !rows.some((r) => r.id === dep && r.state === 'done'),
      )
      let state = task.state
      const action = change?.action ?? (op.result ? 'finish' : undefined)
      if (op.result && action !== 'finish') return { error: 'Use finish with the verified result.' }
      if (state === 'done' && action !== 'reopen')
        return { error: 'Reopen the completed task before changing it.' }
      if (action === 'reopen') {
        if (state !== 'done') return { error: 'Only completed tasks can reopen.' }
        if (
          rows.some(
            (r) =>
              r.work.dependsOn.includes(id) && ['active', 'delegated', 'done'].includes(r.state),
          )
        )
          return { error: 'Pause or reopen the dependent tasks first.' }
        state = 'queued'
        work.checkpoint = change?.checkpoint ?? 'Previously verified: ' + work.result
        delete work.finishedBy
        delete work.result
      }
      if (!action && change && (change.ask || change.waitFor || change.until))
        return { error: 'Use pause with ask, or with waitFor and until.' }
      if (action === 'resume' || action === 'yield' || action === 'pause') {
        if (action === 'resume' && state !== 'paused')
          return { error: 'Only paused work can resume.' }
        // What the person holds is theirs to release: from Project work, or in words of theirs.
        if (
          state === 'paused' &&
          previous.wait?.kind === 'hold' &&
          by === 'lead' &&
          !(await askedSince(tx, chat.id, ids, previous.wait))
        )
          return {
            error:
              'The person paused this task. Leave it until they ask for it, then pass the requestIds of that message, written after they paused it.',
          }
        // A paused task pauses again to wait for something else.
        if (action === 'pause' && !['queued', 'active', 'paused'].includes(state))
          return { error: 'Pause queued or active lead work only.' }
        if (action === 'yield' && state !== 'active')
          return { error: 'Only active work can yield.' }
        if (state === 'active' && (!change?.checkpoint || !change.next))
          return { error: 'Save a checkpoint and next step before switching.' }
        state = action === 'pause' ? 'paused' : 'queued'
        if (action === 'pause') {
          const wait = waitOf(change ?? {}, by)
          if (wait && 'error' in wait) return wait
          if (wait) work.wait = wait
          else delete work.wait
        }
      }
      if (action === 'take_back' || action === 'activate') {
        if (action === 'take_back' ? state !== 'delegated' : state !== 'queued')
          return { error: 'Check the current owner and state in project_tasks.' }
        if (rows.some((t) => t.state === 'active'))
          return { error: 'Finish, pause or yield your active task first.' }
        state = 'active'
      }
      if (action === 'return_to_thread') {
        if (!task.threadId || !['active', 'queued'].includes(state))
          return { error: 'Choose a lead task with a previous worker.' }
        state = 'delegated'
      }
      if (action === 'finish') {
        if (!op.result || !['active', 'delegated'].includes(state))
          return { error: 'Finish active or delegated work with a verified result.' }
        work.finishedBy = state === 'active' ? 'lead' : 'worker'
        state = 'done'
        work.result = op.result
        delete work.next
      }
      if (state !== 'paused') delete work.wait
      if (unmet && state !== 'paused' && state !== 'queued') return { error: blocked }
      // An earlier worker can be busy on unrelated work after the lead took over.
      if (
        task.threadId &&
        task.state !== state &&
        (state === 'delegated' || task.state === 'delegated') &&
        (await workerBusy(tx, chat.id, task.threadId))
      )
        return {
          error:
            'The worker is still busy or waiting for input. Resolve that before transferring or finishing.',
        }
      await tx.projectChatTask.update({
        where: { id },
        data: {
          state,
          priority: change?.priority ?? task.priority,
          work,
          version: { increment: 1 },
        },
      })
    }
    const after = await taskRows(tx, chat.id)
    const task = after.find((t) => t.id === id)!
    const beforeReady = new Set(rows.filter(ready).map((t) => t.id))
    const newlyReady = after.some((t) => ready(t) && !beforeReady.has(t.id))
    const leftActive =
      task.state !== 'active' && rows.some((t) => t.state === 'active' && t.id === id)
    const reprioritized =
      op.name === 'update_project_task' &&
      op.priority !== undefined &&
      rows.some((t) => t.id === id && t.priority !== task.priority)
    const wake = await syncQueue(tx, chat, after, newlyReady || leftActive || reprioritized)
    // A pause says anew what it waits for; anything else that keeps the wait leaves it as it is.
    const paused = op.name === 'update_project_task' && op.action === 'pause'
    let tickets = false
    if (paused || task.state !== 'paused') {
      const member = by === 'person' ? chat.startedByMemberId : undefined
      tickets = await dropWaits(tx, chat.id, [id], member)
      tickets = (await openWait(tx, chat, task)) || tickets
    }
    return { task, wake, tickets }
  })
  if ('error' in result) return result
  // The write is durable. A push failure must not make the caller repeat it.
  await parentChanged(scope, chat.id).catch(() => undefined)
  if ('tickets' in result && result.tickets)
    void hubs.get(scope.workspaceId).notifyList('tickets.updated')
  if ('wake' in result && result.wake) await fireNow(result.wake).catch(() => undefined)
  return { task: result.task, work: result.task.work }
}

/**
 * The lead suggests a goal: kept beside its tasks, never one of them, until the person starts it. A
 * goal it has, or that they declined, is not suggested again.
 */
export async function suggestGoal(
  db: ScopedDb,
  scope: Scope,
  chat: Chat,
  op: Extract<ScheduleOperation, { name: 'suggest_project_goal' }>,
) {
  const result = await db.$transaction(async (tx) => {
    await lockTasks(tx, chat.id)
    const rows = await tx.projectChatTask.findMany({
      where: { chatId: chat.id },
      select: { state: true, work: true },
    })
    const plain = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim()
    const same = rows.find((r) => plain((r.work as ChatWork).goal) === plain(op.goal))
    if (same)
      return {
        error:
          same.state === 'dismissed'
            ? 'The person declined this goal. Do not suggest it again.'
            : same.state === 'suggested'
              ? 'You suggested this goal already: it waits for the person.'
              : 'This goal is one of your tasks already.',
      }
    if (rows.filter((r) => r.state === 'suggested').length >= CHAT_SUGGESTIONS)
      return {
        error: `${CHAT_SUGGESTIONS} suggested goals wait for the person already, the most there may be.`,
      }
    const work: ChatWork = {
      chatId: chat.id,
      requestIds: [],
      goal: op.goal,
      expected: op.expected,
      why: op.why,
      decisions: [],
      dependsOn: [],
    }
    return tx.projectChatTask.create({
      data: { chatId: chat.id, state: 'suggested', work } as never,
      select: { id: true },
    })
  })
  if ('error' in result) return result
  await parentChanged(scope, chat.id).catch(() => undefined)
  return {
    suggested: result.id,
    next:
      'The person sees it in this chat, to start or decline in one click. Do nothing on it until ' +
      'they start it: their message says so. Name it to them in a line, once.',
  }
}

/** The person sets a task's question aside: on hold until they ask for it. */
export async function holdTask(
  db: ScopedDb,
  scope: Scope,
  chat: Chat,
  taskId: string,
  ticketId: string,
) {
  const task = (await taskRows(db, chat.id)).find((t) => t.id === taskId)
  if (task?.state !== 'paused' || task.work.wait?.kind !== 'person') return
  const result = await changeTask(
    db,
    scope,
    chat,
    { name: 'update_project_task', taskId, version: task.version, action: 'pause' },
    [],
    'person',
    ticketId,
  )
  if ('error' in result) throw new HTTPException(409, { message: result.error })
}

/** The person declines a suggested goal: gone from the chat, and its lead is told not to again. */
export async function declineSuggestion(
  db: ScopedDb,
  scope: Scope,
  chatId: string,
  goalId: string,
) {
  const count = await db.$transaction(async (tx) => {
    // As a start of it does (settleTask): of the two at once, one wins and the other is refused.
    await lockTasks(tx, chatId)
    const declined = await tx.projectChatTask.updateMany({
      where: { id: goalId, chatId, state: 'suggested' },
      data: { state: 'dismissed', version: { increment: 1 } },
    })
    return declined.count
  })
  if (count) await parentChanged(scope, chatId).catch(() => undefined)
  return count > 0
}

/** The worker and its assignment commit together under startThread's tree lock.
 * A stale runner cannot start a second worker, even after losing its first reply. */
export async function assignTask(
  tx: TaskTx,
  chat: Chat,
  threadId: string,
  work: ChatWork,
  task?: ChatTask,
) {
  const rows = await taskRows(tx, chat.id)
  if (task) {
    const current = rows.find((r) => r.id === task.id)
    if (
      !current ||
      task.version !== current.version ||
      current.threadId ||
      !['active', 'queued'].includes(current.state)
    )
      return stale + ' For an existing worker, use return_to_thread and message_thread.'
    if (current.blockedBy.length) return blocked
    if (current.state === 'active' && (!current.work.checkpoint || !current.work.next))
      return 'Save a checkpoint and next step before transferring active work.'
    await tx.projectChatTask.update({
      where: { id: task.id },
      data: { state: 'delegated', threadId, version: { increment: 1 } },
    })
    await syncQueue(tx, chat, await taskRows(tx, chat.id), true)
  } else {
    if (!validEdges(rows, work.dependsOn)) return edgeError
    if (work.dependsOn.some((dep) => !rows.some((r) => r.id === dep && r.state === 'done')))
      return blocked
    await tx.projectChatTask.create({
      data: { id: threadId, threadId, chatId: chat.id, state: 'delegated', work } as never,
    })
  }
  return null
}

/** Undo only a definitively undelivered assignment. A recorded command can
 * still run. A worker someone has used or reassigned is no longer ours to drop. */
export async function undoAssignment(
  db: ScopedDb,
  chat: Chat,
  threadId: string,
  previous?: ChatTask,
) {
  return db.$transaction(async (tx) => {
    await lockTasks(tx, chat.id)
    const rows = await taskRows(tx, chat.id)
    const assigned = rows.find((t) => t.threadId === threadId)
    if (
      !assigned ||
      assigned.state !== 'delegated' ||
      assigned.id !== (previous?.id ?? threadId) ||
      assigned.version !== (previous?.version ?? 0) + 1
    )
      return false
    const removed = await tx.session.deleteMany({
      where: {
        id: threadId,
        parentId: chat.id,
        status: { in: ['failed', 'starting'] },
        lastSeq: 0,
        runnerCommands: { none: {} },
        children: { none: {} },
        tickets: { none: {} },
        events: { none: {} },
      },
    })
    if (!removed.count) return false
    // Deleting the empty session cleared the optional threadId, not the task.
    if (!previous && !rows.some((t) => t.work.dependsOn.includes(assigned.id))) {
      await tx.projectChatTask.delete({ where: { id: assigned.id } })
    } else {
      const restore = previous?.state === 'active' && !rows.some((t) => t.state === 'active')
      await tx.projectChatTask.update({
        where: { id: assigned.id },
        data: { state: restore ? 'active' : 'queued', version: { increment: 1 } },
      })
      // The lead receives the failure in this turn. Do not start a new
      // turn to retry the same unreachable worker.
      await syncQueue(tx, chat, await taskRows(tx, chat.id), false)
    }
    return true
  })
}
