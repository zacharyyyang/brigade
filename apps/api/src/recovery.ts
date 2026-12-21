// What a runner that connects is asked to carry on: turns a restart cut off on
// its computer, and messages it held queued then. The runner says which it lost.
import { randomUUID } from 'node:crypto'
import {
  mentionedIds,
  RESTART_RETRY_NOTE,
  retriedOnItsOwn,
  TURN_PREPARING_SOURCE,
  type AgentEvent,
  type RetryToResume,
  type ThreadPrompt,
  type ThreadSpec,
} from '@brigade/contracts'
import { scoped, type ScopedDb } from './db.js'
import { beingDeleted } from './deletion-fence.js'
import {
  currentTeammate,
  loadThread,
  specFor,
  teammateIn,
  type LoadedThread,
} from './thread-spec.js'

type Runner = { organizationId: string; workspaceId: string }

/** A message the API has as queued on a computer, with its latest text. */
export type QueuedMessage = {
  sessionId: string
  messageId: string
  queued: Extract<AgentEvent, { type: 'message.queued' }>
}

/**
 * For each thread in progress (running, or waiting on a person), the spec of
 * the teammate whose turn it is. One that cannot run now (a person has
 * control, no account with usage) is left out: the runner closes it as
 * interrupted when it was running, as before.
 */
export async function turnsToResume(runner: Runner, sessionIds: string[]) {
  // None while its workspace is being deleted (src/deletion-fence.ts).
  if (await beingDeleted(runner.workspaceId)) return []
  const db = scoped(runner)
  const specs: ThreadSpec[] = []
  for (const id of sessionIds) {
    try {
      const thread = await loadThread(db, id)
      if (thread.controlledByMemberId) continue
      specs.push(await specFor(db, thread, { teammate: await turnTeammate(db, thread) }))
    } catch (error) {
      console.warn(`thread ${id}: its turn cannot be continued: ${String(error)}`)
    }
  }
  return specs
}

/**
 * Queued messages as prompts again, in the order they came, each to the
 * teammates it was for. Caps were checked when they were sent. One that cannot
 * go (a person has control, no account) is left out, and the runner cancels it.
 */
export async function messagesToRequeue(runner: Runner, queued: QueuedMessage[]) {
  // None while its workspace is being deleted: they stay queued (src/deletion-fence.ts).
  if (await beingDeleted(runner.workspaceId)) return []
  const db = scoped(runner)
  const threads = new Map<string, LoadedThread | null>()
  const prompts: ThreadPrompt[] = []
  for (const { sessionId, messageId, queued: event } of queued) {
    try {
      if (!threads.has(sessionId))
        threads.set(sessionId, await loadThread(db, sessionId).catch(() => null))
      const thread = threads.get(sessionId)
      if (!thread || thread.controlledByMemberId) continue
      const [first, ...then] = await Promise.all(
        responders(thread, event.text).map((teammate) => specFor(db, thread, { teammate })),
      )
      const ids = new Set(event.attachments?.map((a) => a.id))
      prompts.push({
        type: 'thread.prompt',
        commandId: randomUUID(),
        thread: first!,
        then,
        text: event.text,
        memberId: event.memberId,
        attachments: first!.attachments.filter((a) => ids.has(a.id)),
        messageId,
        ...(event.replyTo ? { replyTo: event.replyTo } : {}),
      })
    } catch (error) {
      console.warn(`thread ${sessionId}: a queued message cannot be queued again: ${String(error)}`)
    }
  }
  return prompts
}

/**
 * Whose turn a running thread is in: the teammate that started the latest
 * turn, or, when a message came after it, the first to answer that message.
 */
async function turnTeammate(db: ScopedDb, thread: LoadedThread) {
  const latest = await db.sessionEvent.findFirst({
    where: { sessionId: thread.id, type: { in: ['turn.started', 'message.user'] } },
    orderBy: { seq: 'desc' },
    select: { data: true },
  })
  const event = latest?.data as AgentEvent | undefined
  if (event?.type === 'turn.started') return teammateIn(thread, event.teammateId)
  return responders(thread, event?.type === 'message.user' ? event.text : '')[0]!
}

/** The teammates a message is for, as when it was sent: those it mentions, else whoever was asked last. */
function responders(thread: LoadedThread, text: string) {
  const mentioned = [...new Set(mentionedIds(text, 'teammate'))].filter((id) =>
    thread.teammates.some((t) => t.teammateId === id),
  )
  return mentioned.length > 0
    ? mentioned.slice(0, 5).map((id) => teammateIn(thread, id))
    : [currentTeammate(thread)]
}

const RETRY_EVENT_TYPES = [
  'error',
  'turn.started',
  'turn.completed',
  'message.user',
  'approval.requested',
  'approval.resolved',
  'question.asked',
  'question.answered',
  'ticket.opened',
  'ticket.answered',
  'control.changed',
  'account.switched',
  'raw',
]

const isStatusChange = (event: AgentEvent) => {
  switch (event.type) {
    case 'message.user':
      return event.side?.route !== 'answer'
    case 'approval.requested':
    case 'approval.resolved':
    case 'question.asked':
    case 'question.answered':
    case 'ticket.opened':
    case 'ticket.answered':
    case 'turn.started':
    case 'turn.completed':
    case 'account.switched':
    case 'control.changed':
    case 'error':
      return true
    default:
      return false
  }
}

const isStreakBoundary = (event: AgentEvent) => {
  switch (event.type) {
    case 'message.user':
      return event.side?.route !== 'answer'
    case 'turn.completed':
    case 'approval.resolved':
    case 'question.answered':
    case 'ticket.answered':
    case 'control.changed':
      return true
    case 'account.switched':
      return !event.toAccountId
    case 'error':
      return event.retrying !== true
    default:
      return false
  }
}

const isRestartRetryNote = (event: AgentEvent) =>
  event.type === 'raw' &&
  event.source === 'runner' &&
  typeof event.value === 'string' &&
  event.value.startsWith(RESTART_RETRY_NOTE)

function teammateOf(event: AgentEvent): string | undefined {
  if (
    event.type === 'error' ||
    event.type === 'turn.started' ||
    event.type === 'approval.resolved' ||
    event.type === 'question.answered' ||
    event.type === 'ticket.answered'
  )
    return event.teammateId
  if (
    event.type === 'raw' &&
    event.source === TURN_PREPARING_SOURCE &&
    event.value &&
    typeof event.value === 'object'
  ) {
    const id = (event.value as { teammateId?: unknown }).teammateId
    if (typeof id === 'string') return id
  }
  return undefined
}

export type PendingRetry = Omit<RetryToResume, 'thread'> & { teammateId?: string }

/**
 * What automatic retry a failed thread still owes, from its recent events in ascending order.
 * Null when the latest status-changing event is not a retriable error with `retrying: true`.
 */
export function pendingRetryFromEvents(
  rows: { type: string; at: Date; data: unknown }[],
): PendingRetry | null {
  const events = rows.map((row) => ({ at: row.at, event: row.data as AgentEvent }))
  let latestIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (isStatusChange(events[i]!.event)) {
      latestIdx = i
      break
    }
  }
  if (latestIdx < 0) return null
  const latest = events[latestIdx]!
  if (
    latest.event.type !== 'error' ||
    latest.event.retrying !== true ||
    typeof latest.event.message !== 'string' ||
    !retriedOnItsOwn(latest.event.message)
  )
    return null

  let boundaryIdx = -1
  for (let i = latestIdx - 1; i >= 0; i--) {
    if (isStreakBoundary(events[i]!.event)) {
      boundaryIdx = i
      break
    }
  }
  const boundary = boundaryIdx >= 0 ? events[boundaryIdx]!.event : undefined
  const streak = events.slice(boundaryIdx + 1)

  let errors = 0
  let interruptedRestarts = 0
  let pendingRestart = false
  let hadTurnStarted = false
  for (const { event } of streak) {
    if (event.type === 'turn.started') hadTurnStarted = true
    if (event.type === 'error' && event.retrying === true) {
      errors++
      pendingRestart = false
    } else if (isRestartRetryNote(event)) {
      if (pendingRestart) interruptedRestarts++
      pendingRestart = true
    }
  }
  if (pendingRestart) interruptedRestarts++
  const tries = Math.max(1, errors + interruptedRestarts)

  let teammateId: string | undefined
  for (let i = streak.length - 1; i >= 0 && !teammateId; i--)
    teammateId = teammateOf(streak[i]!.event)
  if (!teammateId && boundary) teammateId = teammateOf(boundary)

  let unstarted: RetryToResume['unstarted']
  if (!hadTurnStarted && boundary) {
    if (boundary.type === 'message.user' && !boundary.waiting && boundary.side?.route !== 'answer')
      unstarted = { kind: 'prompt', text: boundary.text }
    else if (boundary.type === 'approval.resolved')
      unstarted = {
        kind: 'approval',
        approvalId: boundary.approvalId,
        approved: boundary.approved,
        ...(boundary.reason ? { reason: boundary.reason } : {}),
      }
    else if (boundary.type === 'question.answered' && !boundary.waiting)
      unstarted = { kind: 'answer', questionId: boundary.questionId, answer: boundary.answer }
    else if (boundary.type === 'ticket.answered' && !boundary.waiting)
      unstarted = { kind: 'ticket', requestId: boundary.requestId, answer: boundary.answer }
  }

  return {
    error: latest.event.message.slice(0, 10_000),
    tries,
    failedAt: latest.at.toISOString(),
    ...(teammateId ? { teammateId } : {}),
    ...(unstarted ? { unstarted } : {}),
  }
}

/**
 * Failed threads on this computer whose runner said it would retry on its own (`retrying: true`),
 * so a restart during backoff, memory wait, or folder restore resumes them with fresh specs.
 * Threads with a queued message (`skipSessionIds`) are left to `requeue`, which supersedes a retry.
 */
export async function retriesToResume(
  runner: Runner,
  sessionIds: string[],
  skipSessionIds?: ReadonlySet<string>,
): Promise<RetryToResume[]> {
  if (!sessionIds.length || (await beingDeleted(runner.workspaceId))) return []
  const db = scoped(runner)
  const items: RetryToResume[] = []
  for (const id of sessionIds) {
    if (skipSessionIds?.has(id)) continue
    try {
      const rows = await db.sessionEvent.findMany({
        where: { sessionId: id, type: { in: RETRY_EVENT_TYPES } },
        orderBy: { seq: 'desc' },
        take: 80,
        select: { type: true, at: true, data: true },
      })
      rows.reverse()
      const pending = pendingRetryFromEvents(rows)
      if (!pending) continue
      const thread = await loadThread(db, id)
      if (
        thread.status !== 'failed' ||
        thread.archivedAt ||
        thread.controlledByMemberId ||
        thread.move
      )
        continue
      if (thread.side) {
        const parent = thread.parentId
          ? await db.session.findFirst({
              where: { id: thread.parentId },
              select: { computerId: true, move: true },
            })
          : null
        if (!parent || parent.computerId !== thread.computerId || parent.move) continue
      }
      const teammate = pending.teammateId
        ? teammateIn(thread, pending.teammateId)
        : await turnTeammate(db, thread)
      const { teammateId: _, ...rest } = pending
      items.push({
        thread: await specFor(db, thread, { teammate }),
        ...rest,
      })
    } catch (error) {
      console.warn(`thread ${id}: its retry cannot be continued: ${String(error)}`)
    }
  }
  return items
}
