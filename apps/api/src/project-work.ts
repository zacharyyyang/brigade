import { mayWrite } from './account-sharing.js'
import { waitingNow } from './pull-requests.js'
import { stateOf } from './thread-tree.js'
import { reportOf } from './children.js'
import type { WorkspaceScope } from './scope.js'
import {
  type ProjectWorkRow,
  type ChatWork,
  type ChatTask,
  PERSON_WORDS_MAX,
  TURN_MEMORY_SOURCE,
  TURN_PREPARING_SOURCE,
  TURN_WAITING_SOURCE,
} from '@brigade/contracts'
import { Prisma, prisma, type ScopedDb } from './db.js'

import { suggestedGoals, taskRows } from './project-tasks.js'

type Chat = { id: string; startedByMemberId: string }

type Request = { seq: number; text: string }
const excerpt = (s: string, size: number) => (s.length > size ? s.slice(0, size) + ' [excerpt]' : s)

/** Only events written by this chat's owner. A wake-up, report or another chat's
 * message cannot supply the text, even when the caller provides an exact sequence. */
async function requests(chat: Chat, ids?: number[], before?: number) {
  return prisma.$queryRaw<Request[]>`
   SELECT seq, data->>'text' AS text FROM "SessionEvent"
   WHERE "sessionId" = ${chat.id} AND type='message.user'
     AND data->>'memberId'=${chat.startedByMemberId}
     AND data->>'text' IS NOT NULL
     ${ids ? Prisma.sql`AND seq IN (${Prisma.join(ids)})` : Prisma.empty}
     ${before ? Prisma.sql`AND seq < ${before}` : Prisma.empty}
   ORDER BY seq DESC LIMIT ${ids?.length ?? 12}`
}

export async function projectRequests(chat: Chat, before?: number) {
  const rows = await requests(chat, undefined, before)
  return {
    requests: rows.map((r) => ({ id: r.seq, text: excerpt(r.text, 600) })),
    ...(rows.length === 12 ? { before: rows.at(-1)!.seq } : {}),
  }
}

export async function requestContext(chat: Chat, ids?: number[]) {
  const rows = await requests(chat, ids)
  if (!rows.length || (ids ? rows.length !== new Set(ids).size : rows.length !== 1))
    return {
      error:
        'Use project_requests to choose the exact requestIds for this job and its clarifications. Only this chat owner’s messages count.',
    } as const
  rows.reverse()
  return {
    ids: rows.map((r) => r.seq),
    words: rows
      .map(
        (r) =>
          'Request ' + r.seq + '\n' + excerpt(r.text, Math.floor(PERSON_WORDS_MAX / rows.length)),
      )
      .join('\n\n'),
  }
}

export function workOf(value: unknown, chatId: string) {
  const work = value as ChatWork | null
  return work?.chatId === chatId ? work : undefined
}

/** A computer can queue a turn before it reads the message, even on an idle
 * thread. Read just the latest transition at each scoped thread's checkpoint.
 * The starter and the worker may be on different computers. */
export async function computerQueue(
  threads: { id: string; status: string; lastSeq: number; computer: { name: string } }[],
  db: Pick<ScopedDb, '$queryRaw'> = prisma,
) {
  const live = threads.filter(
    (t) => t.lastSeq && ['starting', 'running', 'idle'].includes(t.status),
  )
  const queue = new Map<string, NonNullable<ProjectWorkRow['queue']>>()
  if (!live.length) return queue
  const names = new Map(live.map((t) => [t.id, t.computer.name]))
  const waits = await db.$queryRaw<{ id: string; source: string; at: Date }[]>`
    SELECT t.id, e.source, e.at
    FROM (VALUES ${Prisma.join(live.map((t) => Prisma.sql`(${t.id}, ${t.lastSeq}::int)`))}) AS t(id, head)
    CROSS JOIN LATERAL (
      SELECT at, CASE WHEN type='raw' THEN data->>'source' END AS source FROM "SessionEvent"
      WHERE "sessionId" = t.id AND seq <= t.head AND (
        type IN ('turn.started', 'turn.completed', 'error', 'control.changed', 'message.cancelled')
        OR (type = 'raw' AND data->>'source' IN (${TURN_WAITING_SOURCE}, ${TURN_MEMORY_SOURCE}, ${TURN_PREPARING_SOURCE}))
      )
      ORDER BY seq DESC LIMIT 1
    ) AS e WHERE e.source IN (${TURN_WAITING_SOURCE}, ${TURN_MEMORY_SOURCE})`
  for (const w of waits)
    queue.set(w.id, {
      reason: w.source === TURN_MEMORY_SOURCE ? 'memory' : 'slot',
      since: w.at.toISOString(),
      computer: names.get(w.id)!,
    })
  return queue
}

/** Both levels, including reviews. Pulls use the same waiting rules as Today.
 * Skip the tree's file and usage queries on the hot path above the composer. */
export async function projectWork(
  db: ScopedDb,
  scope: WorkspaceScope,
  chatId: string,
): Promise<ProjectWorkRow[]> {
  const rows = await db.session.findMany({
    where: {
      rootId: chatId,
      origin: 'child',
      chiefDecisionId: null,
      // Putting away the worker does not remove a task from its lead's queue.
      OR: [{ archivedAt: null }, { delegatedTask: { is: { chatId } } }],
    },
    orderBy: { updatedAt: 'desc' },
    select: {
      id: true,
      title: true,
      status: true,
      lastSeq: true,
      report: true,
      doneAt: true,
      chatWork: true,
      parentId: true,
      teammate: { select: { id: true, name: true } },
      startedByMemberId: true,
      chatOfProjectId: true,
      othersMayPrompt: true,
      controlledByMemberId: true,
      computer: { select: { kind: true, name: true } },
      _count: { select: { tickets: { where: { status: 'open' } } } },
      pullRequests: { where: waitingNow, select: { repository: true, number: true, title: true } },
    },
  })
  const running = new Set(
    rows.filter((r) => r.status === 'running' || r.status === 'starting').map((r) => r.parentId),
  )
  const [tasks, goals] = await Promise.all([taskRows(db, chatId), suggestedGoals(db, chatId)])
  const lead = await db.session.findFirstOrThrow({
    where: { id: chatId },
    select: {
      id: true,
      status: true,
      chatPause: true,
      lastSeq: true,
      computer: { select: { name: true } },
      startedByMemberId: true,
      controlledByMemberId: true,
      teammate: { select: { id: true, name: true } },
    },
  })
  const queue = await computerQueue(
    !lead.chatPause && tasks.some((t) => t.state === 'active') ? [...rows, lead] : rows,
  )
  const leadState = (): ProjectWorkRow['state'] => {
    if (lead.chatPause || lead.status === 'paused') return 'paused'
    if (lead.status === 'failed') return 'failed'
    if (lead.status === 'waiting') return 'needs_you'
    return lead.status === 'running' || lead.status === 'starting' ? 'working' : 'waiting'
  }
  const linked = new Map(tasks.map((t) => [t.threadId, t]))
  const manage = lead.startedByMemberId === scope.memberId && !lead.controlledByMemberId
  const result: ProjectWorkRow[] = []
  const describe = (task: ChatTask, row?: ProjectWorkRow): ProjectWorkRow => {
    const { work, ...info } = task
    const direct =
      task.state !== 'delegated' && (task.state !== 'done' || work.finishedBy === 'lead' || !row)
    const state =
      task.state === 'queued'
        ? task.blockedBy.length
          ? 'blocked'
          : 'ready'
        : task.state === 'active'
          ? leadState()
          : task.state === 'delegated'
            ? row?.state === 'done'
              ? 'review'
              : (row?.state ?? 'paused')
            : task.state === 'paused' && work.wait?.kind === 'person'
              ? 'needs_you'
              : task.state === 'paused' && work.wait?.kind === 'event'
                ? 'scheduled'
                : task.state
    const attention =
      !direct && row && ['needs_you', 'working', 'waiting', 'failed'].includes(row.state)
    return {
      id: row?.id ?? task.id,
      parentId: chatId,
      title: row && task.id === row.id ? row.title : work.goal,
      teammate: direct ? lead.teammate : (row?.teammate ?? lead.teammate),
      lead: direct,
      state: attention ? row.state : state,
      status: row?.status ?? 'idle',
      mayWrite: !direct && !!row?.mayWrite,
      mayManage: manage,
      task: info,
      work,
      pulls: row?.pulls ?? [],
      report: row?.report,
    }
  }
  for (const t of rows) {
    const row: ProjectWorkRow = {
      id: t.id,
      title: t.title,
      teammate: t.teammate,
      parentId: t.parentId ?? chatId,
      status: t.status,
      mayWrite: !t.controlledByMemberId && mayWrite(t, scope),
      state: stateOf({
        ...t,
        tickets: t._count.tickets + t.pullRequests.length,
        childrenAtWork: running.has(t.id) ? 1 : 0,
      }),
      pulls: t.pullRequests,
      work: workOf(t.chatWork, chatId),
      report: reportOf(t.report)?.summary.slice(0, 320),
    }
    const task = linked.get(t.id)
    result.push(task ? describe(task, row) : row)
  }
  const shown = new Set(result.map((row) => row.task?.id))
  for (const task of tasks) if (!shown.has(task.id)) result.push(describe(task))
  for (const row of result) {
    if (row.state === 'needs_you' || (row.lead && row.task?.state !== 'active')) continue
    const wait = queue.get(row.lead ? chatId : row.id)
    if (wait) {
      row.state = 'queued'
      row.queue = wait
    }
  }
  const order = new Map(tasks.map((t, i) => [t.id, i]))
  const rank = (r: ProjectWorkRow) => order.get(r.task?.id ?? '') ?? tasks.length
  const suggested = goals.open.map(({ id, version, goal, expected, why }): ProjectWorkRow => ({
    id,
    parentId: chatId,
    title: goal,
    teammate: lead.teammate,
    lead: true,
    state: 'suggested',
    status: 'idle',
    mayWrite: false,
    mayManage: manage,
    goal: { id, version, goal, expected, why },
    pulls: [],
  }))
  return [...result.sort((a, b) => rank(a) - rank(b)), ...suggested]
}
