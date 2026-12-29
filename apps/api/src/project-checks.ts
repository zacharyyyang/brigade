// Open work nobody is on (docs/project-chat.md): a project's chat hears of its threads, merges and
// dates by itself, so its lead only stops with work left when it missed something. Then Brigade
// wakes it, once: a few hours after the last activity, then after twice as long each time nothing
// changed, a few times at most (CHAT_CHECK_MS, CHAT_CHECKS). Work that waits for the person, for a
// date or for a thread at work is not left over, and wakes nobody.
import { CHAT_CHECK_MS, CHAT_CHECKS, type ChatTask, waitLine } from '@brigade/contracts'
import { Prisma, prisma, scoped, type Scope, type ScopedDb } from './db.js'
import { CHAT_HELD } from './project-chat.js'
import { chatHeld } from './project-chat-hold.js'
import { OPEN_TASK, taskRows } from './project-tasks.js'
import { computerQueue } from './project-work.js'
import { waitingNow } from './pull-requests.js'
import { fireNow } from './wakeups.js'

/** Brigade's checks, by their sourceId: `task-check:<last activity>:<how many before it>`. */
export const CHECK_SOURCE = 'task-check:'
const AT_WORK = ['starting', 'running', 'waiting', 'paused']

/** Chats at rest with open tasks, quiet long enough for a first check. */
const candidates = (now: Date, workspaceId?: string) =>
  ({
    ...(workspaceId ? { workspaceId } : {}),
    chatOfProjectId: { not: null },
    NOT: CHAT_HELD,
    status: { in: ['idle', 'done'] },
    archivedAt: null,
    controlledByMemberId: null,
    updatedAt: { lt: new Date(now.getTime() - CHAT_CHECK_MS) },
    chatTasks: { some: OPEN_TASK },
  }) satisfies Prisma.SessionWhereInput

/** Workspaces with a chat to look at (src/jobs.ts). */
export async function dueChecks(now = new Date()) {
  const chats = await prisma.session.findMany({
    where: candidates(now),
    distinct: ['workspaceId'],
    select: { workspaceId: true },
  })
  return chats.map((c) => c.workspaceId)
}

/** The tasks nothing moves, each with why, as its lead reads it. */
export async function stuckTasks(db: ScopedDb, chatId: string, tasks: ChatTask[], now: Date) {
  const delegated = tasks.flatMap((t) =>
    t.state === 'delegated' && t.threadId ? [t.threadId] : [],
  )
  const workers = delegated.length
    ? await db.session.findMany({
        where: { id: { in: delegated } },
        select: {
          id: true,
          status: true,
          lastSeq: true,
          controlledByMemberId: true,
          computer: { select: { name: true } },
          _count: {
            select: {
              tickets: { where: { status: 'open' } },
              pullRequests: { where: waitingNow },
              wakeups: { where: { status: 'pending' } },
              // Its own sub-threads, at work or asking the person something.
              children: {
                where: {
                  OR: [
                    { status: { in: AT_WORK as never } },
                    { tickets: { some: { status: 'open' } } },
                    { pullRequests: { some: waitingNow } },
                  ],
                },
              },
            },
          },
        },
      })
    : []
  const queued = await computerQueue(workers)
  const byId = new Map(workers.map((w) => [w.id, w]))
  return tasks.flatMap((task) => {
    const why = (() => {
      if (task.state === 'queued')
        return task.blockedBy.length ? null : 'ready, and nobody is on it'
      if (task.state === 'active') return 'yours, left unfinished'
      if (task.state === 'paused') {
        const { wait } = task.work
        const due = wait?.kind === 'event' && Date.parse(wait.until) <= now.getTime()
        return !wait || due ? waitLine(wait, now.getTime()) : null
      }
      if (task.state !== 'delegated') return null
      const worker = task.threadId ? byId.get(task.threadId) : undefined
      if (!worker) return 'its thread is gone'
      const moves =
        AT_WORK.includes(worker.status) ||
        worker.controlledByMemberId ||
        queued.has(worker.id) ||
        Object.values(worker._count).some(Boolean)
      if (moves) return null
      return worker.status === 'failed'
        ? 'its thread failed'
        : 'its thread stopped, and the result is not verified'
    })()
    return why ? [{ task, why }] : []
  })
}

/** When something last happened in the project: to a task, in a thread, or in the chat itself. */
async function lastActivity(db: ScopedDb, chatId: string) {
  const [task, thread, wakeup, words] = await Promise.all([
    db.projectChatTask.aggregate({ where: { chatId }, _max: { updatedAt: true } }),
    db.session.aggregate({ where: { rootId: chatId }, _max: { updatedAt: true } }),
    // News that reached the lead; not these checks, which tell it nothing new.
    db.wakeup.aggregate({
      where: {
        sessionId: chatId,
        status: 'fired',
        OR: [{ sourceId: null }, { NOT: { sourceId: { startsWith: CHECK_SOURCE } } }],
      },
      _max: { firedAt: true },
    }),
    prisma.sessionEvent.findFirst({
      where: {
        sessionId: chatId,
        type: 'message.user',
        NOT: { data: { path: ['memberId'], equals: Prisma.AnyNull } },
      },
      orderBy: { seq: 'desc' },
      select: { at: true },
    }),
  ])
  return Math.max(
    task._max.updatedAt?.getTime() ?? 0,
    thread._max.updatedAt?.getTime() ?? 0,
    wakeup._max.firedAt?.getTime() ?? 0,
    words?.at.getTime() ?? 0,
  )
}

const hours = (ms: number) => Math.round(ms / (60 * 60_000))

/** The check due for a chat now, if any: its wake-up's id. */
async function checkChat(db: ScopedDb, chat: { id: string; teammateId: string }, now: Date) {
  // Something is on its way to it already.
  if (
    await db.wakeup.count({
      where: { sessionId: chat.id, status: 'pending', wakeAt: { lte: now } },
    })
  )
    return null
  const since = await lastActivity(db, chat.id)
  const source = `${CHECK_SOURCE}${since}:`
  const before = await db.wakeup.findMany({
    where: { sessionId: chat.id, sourceId: { startsWith: source } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  })
  if (before.length >= CHAT_CHECKS) return null
  const from = before[0]?.createdAt.getTime() ?? since
  if (now.getTime() - from < CHAT_CHECK_MS * 2 ** before.length) return null
  const stuck = await stuckTasks(db, chat.id, await taskRows(db, chat.id), now)
  if (!stuck.length) return null
  const lines = stuck
    .slice(0, 12)
    .map(({ task, why }) => `- “${task.work.goal}” (${task.id}): ${why}`)
  if (stuck.length > lines.length) lines.push(`- And ${stuck.length - lines.length} more.`)
  try {
    const wakeup = await db.wakeup.create({
      data: {
        sessionId: chat.id,
        teammateId: chat.teammateId,
        kind: 'report',
        wakeAt: now,
        sourceId: `${source}${before.length}`,
        note:
          `Nothing happened in this project for ${hours(now.getTime() - since)} hours, and this work is ` +
          `still open with nobody on it:\n${lines.join('\n')}\nMove each one on, or pause it with ` +
          'what it waits for. If nothing can move, change nothing and end quietly.',
      } as never,
    })
    return wakeup.id
  } catch (error) {
    // Another run of the job made this one.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return null
    throw error
  }
}

/** Every ten minutes: wake the leads of chats whose open work nobody moves (src/jobs.ts). */
export async function checkProjects(workspaceId?: string, now = new Date()) {
  const chats = await prisma.session.findMany({
    where: candidates(now, workspaceId),
    select: {
      id: true,
      organizationId: true,
      workspaceId: true,
      teammateId: true,
      startedByMemberId: true,
    },
  })
  for (const chat of chats) {
    try {
      if (await chatHeld(chat.workspaceId, chat.startedByMemberId)) continue
      const scope: Scope = { organizationId: chat.organizationId, workspaceId: chat.workspaceId }
      const id = await checkChat(scoped(scope), chat, now)
      if (id) await fireNow(id)
    } catch (error) {
      console.error(`chat ${chat.id}: could not check its open work`, error)
    }
  }
}
