// A project's chat (docs/project-chat.md, the project_chat feature): one thread per member and
// project (Session.chatOfProjectId) whose teammate, its lead, hands the work to threads of its own.
// All that is specific to it is here; what it changes elsewhere asks isChat first, so any other
// thread behaves as before.
//
// Its inbox: what comes for it (its threads' reports, a wake-up it set, a merge, a reply) is kept as
// wake-ups, as for any thread, but never queues behind its turn. Once the lead is at rest, all of it
// goes in one prompt (flushInbox). Held while the chat is paused, until the person writes.
import { randomUUID } from 'node:crypto'
import {
  CHAT_HELPERS_AT_WORK,
  CHAT_MERGE_WINDOW_MS,
  CHAT_NEWS_TURNS,
  CHAT_THREADS_A_DAY,
  CHAT_THREADS_AT_WORK,
  CHAT_TREE_AT_WORK,
  type ChatAsk,
  type ChatPause,
  chatMergedMessage,
  chatRoster,
  type ChildReport,
  clipReport,
  forPeople,
  inboxNote,
  isInboxLine,
  PROJECT_CHAT_PROTOCOL,
  type ProjectChatSummary,
  REPORT_MAX,
  type RosterThread,
} from '@brigade/contracts'
import { chatHeld, workspaceHold, HOLD_MESSAGE } from './project-chat-hold.js'

import { HTTPException } from 'hono/http-exception'
import { audit, type Actor } from './audit.js'
import { CHIEF_SOURCE, wakeupCommandId } from './chief-order.js'
import { dropWaits, lockTasks, type Settling } from './project-dispatch.js'
import { suggestedGoals, taskRows, taskRoster, type TaskTx } from './project-tasks.js'
import { computerQueue, workOf } from './project-work.js'
import { lastMessage, parentChanged, treeAtWork, reportOf } from './children.js'
import { prisma, scoped, Prisma, type Scope, type ScopedDb } from './db.js'
import { featuresOfMember } from './features.js'
import { GOAL_SOURCE } from './goals.js'
import { hubs, threadUpdated, projectsUpdated } from './hub.js'
import type { WorkspaceScope } from './scope.js'
import { loadThread } from './thread-spec.js'
import { stateOf } from './thread-tree.js'
import { fireNow, MERGE_SOURCE, wakeupMessageId } from './wakeups.js'
import { promptThread, recoverProjectInputs } from './work.js'

type ChatRow = { chatOfProjectId?: string | null }

/** Whether a thread is a project's chat. */
export const isChat = (thread: ChatRow | null | undefined) => !!thread?.chatOfProjectId

/** Why its inbox is held now; null: it is not. A failed turn holds it as long as it stays failed. */
export const chatPaused = (thread: {
  chatPause?: string | null
  status: string
}): ChatPause | null =>
  thread.chatPause === 'stopped' || thread.chatPause === 'limit'
    ? thread.chatPause
    : thread.status === 'failed'
      ? 'failed'
      : null

/** Sent alone, as before, each settled with its own command (src/chief-order.ts). */
export const goesAlone = (sourceId: string | null) =>
  !!sourceId && (sourceId.startsWith(CHIEF_SOURCE) || sourceId.startsWith(GOAL_SOURCE))

/**
 * Chats that take nothing now, for the minute's tick to leave alone: held, or at work, whose turn's
 * end brings the inbox (noteChatEvents).
 */
export const CHAT_HELD = {
  chatOfProjectId: { not: null },
  OR: [
    { workspace: { projectChatsPaused: true } },
    { chatPause: { not: null } },
    { status: { in: ['failed', 'starting', 'running', 'paused'] } },
  ],
} satisfies Prisma.SessionWhereInput

/** Something for a chat whose computer stays offline this long is given up. */
const MISSED_AFTER_MS = 7 * 24 * 60 * 60_000
/** A prompt sent this lately and not shown yet: the lead is about to read it. */
const ON_ITS_WAY_MS = 10 * 60_000
const DAY_MS = 24 * 60 * 60_000

/**
 * Whether the lead's turn is over: idle, or waiting on a person with its turn ended (an ask that
 * opens at once holds none). One waiting in its turn (an approval) goes on with it once answered.
 */
async function atRest(db: ScopedDb, thread: { id: string; status: string }) {
  if (thread.status === 'idle' || thread.status === 'done') return true
  if (thread.status !== 'waiting') return false
  const last = await db.sessionEvent.findFirst({
    where: { sessionId: thread.id, type: { in: ['turn.started', 'turn.completed', 'error'] } },
    orderBy: { seq: 'desc' },
    select: { type: true },
  })
  return last?.type === 'turn.completed'
}

/** When a person last wrote in the thread. */
async function lastWords(sessionId: string) {
  const [row] = await prisma.$queryRaw<{ at: Date }[]>`
    SELECT at FROM "SessionEvent"
    WHERE "sessionId" = ${sessionId} AND type = 'message.user' AND data->>'memberId' IS NOT NULL
    ORDER BY seq DESC LIMIT 1`
  return row ?? null
}

/** The turns its inbox started since the person last wrote, in the last 24 hours at most. */
async function newsTurns(db: ScopedDb, chatId: string) {
  const day = Date.now() - DAY_MS
  const since = new Date(Math.max(day, (await lastWords(chatId))?.at.getTime() ?? 0))
  const groups = await db.wakeup.findMany({
    where: { sessionId: chatId, status: 'fired', batchId: { not: null }, firedAt: { gt: since } },
    distinct: ['batchId'],
    select: { id: true },
  })
  return groups.length
}

/** What came last for the chat went and does not show in it yet: the turn it brings comes first. */
async function onItsWay(db: ScopedDb, chatId: string) {
  const last = await db.wakeup.findFirst({
    where: {
      sessionId: chatId,
      status: 'fired',
      batchId: { not: null },
      firedAt: { gt: new Date(Date.now() - ON_ITS_WAY_MS) },
    },
    orderBy: { firedAt: 'desc' },
    select: { batchId: true },
  })
  if (!last?.batchId) return false
  return !(await db.sessionEvent.findFirst({
    where: {
      sessionId: chatId,
      type: 'message.user',
      data: { path: ['messageId'], equals: wakeupMessageId(last.batchId) },
    },
    select: { seq: true },
  }))
}

/**
 * The wake-ups that go next, together, under one id (batchId): all that are due, or, tried again,
 * those already grouped, so the prompt sent twice is the same one. With merges still waiting for
 * others (noteMerge), which need no turn of their own then. One claim at a time.
 */
const claim = (db: ScopedDb, chatId: string, now: Date) =>
  db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`inbox:${chatId}`}, 0))`
    const due = (
      await tx.wakeup.findMany({
        where: {
          sessionId: chatId,
          status: 'pending',
          OR: [{ wakeAt: { lte: now } }, { sourceId: { startsWith: MERGE_SOURCE } }],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, note: true, sourceId: true, batchId: true, kind: true, wakeAt: true },
        take: 200,
      })
    ).filter((w) => !goesAlone(w.sourceId))
    const grouped = due.find((w) => w.batchId)?.batchId
    if (grouped) return due.filter((w) => w.batchId === grouped)
    if (!due.length) return []
    const batchId = due[0]!.id
    await tx.wakeup.updateMany({
      where: { id: { in: due.map((w) => w.id) }, status: 'pending' },
      data: { batchId },
    })
    return due.map((w) => ({ ...w, batchId }))
  })

/**
 * A pull request of a chat or of one of its threads, at any level, was merged: its lead hears of
 * it, whatever else is open, as what comes next is its to start. Kept like any news while it is at
 * work or paused. Merged by the lead itself in its turn, it is no news. Merges close together wait
 * for one another (CHAT_MERGE_WINDOW_MS after the first). Once per pull request. The wake-up's id,
 * or null.
 */
export async function noteMerge(
  db: ScopedDb,
  chat: { id: string; status: string; teammateId: string },
  pull: { repository: string; number: number; sessionId: string | null },
  by?: Actor,
) {
  if (
    by?.type === 'teammate' &&
    by.id === chat.teammateId &&
    (chat.status === 'running' || chat.status === 'starting')
  )
    return null
  const thread =
    pull.sessionId && pull.sessionId !== chat.id
      ? await db.session.findFirst({
          where: { id: pull.sessionId },
          select: { id: true, title: true },
        })
      : null
  const first = await db.wakeup.findFirst({
    where: {
      sessionId: chat.id,
      status: 'pending',
      batchId: null,
      sourceId: { startsWith: MERGE_SOURCE },
    },
    orderBy: { wakeAt: 'asc' },
    select: { wakeAt: true },
  })
  try {
    const wakeup = await db.wakeup.create({
      data: {
        sessionId: chat.id,
        teammateId: chat.teammateId,
        kind: 'report',
        note: chatMergedMessage(pull, thread ?? undefined),
        wakeAt: first?.wakeAt ?? new Date(Date.now() + CHAT_MERGE_WINDOW_MS),
        sourceId: `${MERGE_SOURCE}${pull.repository}#${pull.number}`,
      } as never,
    })
    return wakeup.id
  } catch (error) {
    // Heard already (the webhook and Brigade's own merge, or a retry).
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return null
    throw error
  }
}

/** The child a report's wake-up is about (reportSource); null for anything else. */
const reportChild = (sourceId: string | null) =>
  sourceId?.startsWith('report:') ? (sourceId.split(':')[1] ?? null) : null

/** What the group says: of a thread that reported twice, its latest report only. */
function groupNote(group: { note: string; sourceId: string | null; kind: string }[]) {
  const latest = new Map<string, number>()
  group.forEach((w, i) => {
    const child = reportChild(w.sourceId)
    if (child && isInboxLine(w.note)) latest.set(child, i)
  })
  return inboxNote(
    group
      .filter((w, i) => {
        const child = reportChild(w.sourceId)
        return !child || !latest.has(child) || latest.get(child) === i
      })
      .map((w) =>
        // A wake-up the lead set itself: its own words, said to be so.
        w.kind === 'wakeup' && !w.sourceId
          ? `A wake-up you set is due: ${w.note}`
          : // What each note tells its reader to do next is said once, at the end.
            forPeople(w.note),
      ),
  )
}

/**
 * Bring a chat all that waits for it, in one prompt, if its lead can take it now: nobody has the
 * computer, it is not paused, and its turn is over. Else it waits: for that turn's end
 * (noteChatEvents), the person's word (resumeChat), or the minute's tick.
 */
export async function flushInbox(sessionId: string): Promise<void> {
  const row = await prisma.session.findFirst({
    where: { id: sessionId, chatOfProjectId: { not: null } },
    select: { organizationId: true, workspaceId: true },
  })
  if (!row) return
  const scope: Scope = { organizationId: row.organizationId, workspaceId: row.workspaceId }
  const db = scoped(scope)
  const thread = await loadThread(db, sessionId)
  if (thread.controlledByMemberId || thread.move || chatPaused(thread)) return
  if (!(await atRest(db, thread)) || (await onItsWay(db, sessionId))) return
  const now = new Date()
  const waiting = await db.wakeup.count({
    where: { sessionId, status: 'pending', wakeAt: { lte: now } },
  })
  if (!waiting || (await chatHeld(scope.workspaceId, thread.startedByMemberId))) return
  if ((await newsTurns(db, sessionId)) >= CHAT_NEWS_TURNS) return pauseChat(scope, thread, 'limit')
  const group = await claim(db, sessionId, now)
  if (!group.length) return
  const batchId = group[0]!.batchId!
  if (thread.archivedAt)
    await db.session.updateMany({ where: { id: thread.id }, data: { archivedAt: null } })
  const outcome = await promptThread(
    db,
    scope,
    thread,
    {
      text: groupNote(group),
      memberId: null,
      teammateIds: [thread.teammateId],
      messageId: wakeupMessageId(batchId),
    },
    { commandId: wakeupCommandId(batchId) },
  ).catch((error: unknown) => {
    console.error(`chat ${sessionId}: could not bring its inbox`, error)
    return 'offline' as const
  })
  // Its computer is off: the same group is tried again each minute, a week at most.
  const gone = now.getTime() - Math.min(...group.map((w) => w.wakeAt.getTime())) > MISSED_AFTER_MS
  if (outcome === 'offline' && !gone) return
  await db.wakeup.updateMany({
    where: { sessionId, batchId, status: 'pending' },
    data: { status: outcome === 'offline' ? 'missed' : 'fired', firedAt: now },
  })
  changed(scope, thread)
}

const changed = (scope: Scope, thread: { id: string; status: string }) =>
  void hubs.get(scope.workspaceId).broadcast(threadUpdated(thread.id, thread.status))

/** A delivered batch is already fired. A stopped lead still needs to check
 * its unfinished turn, even when it was only reading worker reports. */
async function keepInterruptedTask(tx: TaskTx, chatId: string) {
  const lead = await tx.session.findFirst({
    where: { id: chatId },
    select: { teammateId: true, status: true, lastSeq: true },
  })
  if (!lead) return
  const task = await tx.projectChatTask.findFirst({
    where: { chatId, state: 'active' },
    select: { id: true },
  })
  // An unstarted prompt is still in the command queue. An idle question
  // waits on the person. Neither should start an additional news turn.
  // Both the question and its answer can arrive before the asking
  // turn finishes. Check only events applied to this chat so far.
  let interrupted = lead.status === 'running'
  if (!task && (lead.status === 'waiting' || lead.status === 'starting')) {
    const [last] = await tx.$queryRaw<{ type: string }[]>`SELECT type FROM "SessionEvent"
      WHERE "sessionId"=${chatId} AND seq<=${lead.lastSeq}
        AND type IN ('turn.started','turn.completed','error') ORDER BY seq DESC LIMIT 1`
    interrupted = last?.type === 'turn.started'
  }
  if (
    (!task && !interrupted) ||
    (await tx.wakeup.count({
      where: { sessionId: chatId, status: 'pending', sourceId: { startsWith: 'task-resume:' } },
    }))
  )
    return
  await tx.wakeup.create({
    data: {
      sessionId: chatId,
      teammateId: lead.teammateId,
      kind: 'report',
      sourceId: 'task-resume:' + randomUUID(),
      wakeAt: new Date(),
      note: !task
        ? 'Your previous turn was interrupted. Check the last request or inbox update, project_tasks and recent reports. Verify what already happened before continuing unfinished work. Never repeat an uncertain action. If nothing remains, end quietly.'
        : 'Direct work was interrupted. Read project_tasks and check actual effects against the saved checkpoint before continuing the active task. Never repeat an uncertain action. If no task is active, ignore this notice.',
    } as never,
  })
}

/** Hold a chat's inbox until the person writes. */
export async function pauseChat(
  scope: Scope,
  thread: { id: string; status: string },
  why: 'stopped' | 'limit',
) {
  const { count } = await scoped(scope).$transaction(async (tx) => {
    await lockTasks(tx, thread.id)
    const updated = await tx.session.updateMany({
      where: {
        id: thread.id,
        chatOfProjectId: { not: null },
        ...(why === 'stopped'
          ? { OR: [{ chatPause: null }, { chatPause: 'stopped' }] }
          : { chatPause: null }),
      },
      data: { chatPause: why, chatPauseVersion: { increment: 1 } },
    })
    if (why === 'stopped' && !updated.count) {
      // A limit still requires a new message. Keep that stronger hold,
      // but invalidate any message that was already on its way.
      return tx.session.updateMany({
        where: { id: thread.id, chatOfProjectId: { not: null }, chatPause: 'limit' },
        data: { chatPauseVersion: { increment: 1 } },
      })
    }
    if (updated.count && why === 'stopped') await keepInterruptedTask(tx, thread.id)
    return updated
  })
  if (count) changed(scope, thread)
}

/** The person wrote, or had a failed turn tried again: its inbox goes on after that turn. */
export async function resumeChat(
  scope: Scope,
  thread: ChatRow & {
    id: string
    status: string
    chatPause: string | null
    chatPauseVersion: number
    computerId: string
  },
  reason: 'resume' | { requestedAt: Date },
) {
  // Only release the pause this request observed. A later Stop wins.
  if (!isChat(thread)) return
  const { count } = await scoped(scope).$transaction(async (tx) => {
    await lockTasks(tx, thread.id)
    const updated = thread.chatPause
      ? await tx.session.updateMany({
          where: {
            id: thread.id,
            chatPauseVersion: thread.chatPauseVersion,
            chatPause: reason === 'resume' ? 'stopped' : thread.chatPause,
          },
          data: { chatPause: null },
        })
      : { count: 0 }
    if (updated.count)
      await tx.runnerCommand.updateMany({
        where: { sessionId: thread.id, status: 'pending' },
        data: { releasedAt: new Date() },
      })
    // An accepted member prompt or retry already brings the latest roster,
    // including after a workspace hold. Never clear a newer Stop's reminder.
    if (reason !== 'resume')
      await tx.wakeup.updateMany({
        where: {
          sessionId: thread.id,
          session: {
            chatPause: null,
            chatPauseVersion: thread.chatPauseVersion,
            workspace: { projectChatsPaused: false },
          },
          // Stop may already have been resumed again during dispatch. A
          // task-resume notice is due at the instant we record it.
          wakeAt: { lt: reason.requestedAt },
          status: 'pending',
          batchId: null,
          sourceId: { startsWith: 'task-resume:' },
        },
        data: { status: 'cancelled' },
      })
    return updated
  })
  if (count) {
    changed(scope, thread)
    if (reason === 'resume') await recoverProjectInputs(scoped(scope), { id: thread.id })
    // The prompt or retry that releases this pause may itself be waiting
    // for the pause to clear. Deliver it immediately after commit.
    await hubs
      .get(scope.workspaceId)
      .resendCommands([{ computerId: thread.computerId, since: Date.now() }])
  }
}

type ChatEvent = { seq: number; event: { type: string; quiet?: boolean; waiting?: boolean } }

/**
 * A quiet turn (turn.completed's `quiet`) is no news: whoever had read all there was before it still
 * has. Done before the thread's lists hear of the turn.
 */
export async function noteQuietTurns(session: ChatRow & { id: string }, events: ChatEvent[]) {
  if (!isChat(session)) return
  for (const { event, seq } of events) {
    if (event.type !== 'turn.completed' || !event.quiet) continue
    const before = await prisma.sessionEvent.findFirst({
      where: { sessionId: session.id, type: 'turn.completed', seq: { lt: seq } },
      orderBy: { seq: 'desc' },
      select: { at: true },
    })
    const own = await prisma.sessionEvent.findFirst({
      where: { sessionId: session.id, seq },
      select: { at: true },
    })
    await prisma.threadRead.updateMany({
      where: { sessionId: session.id, seenAt: { gte: before?.at ?? new Date(0) } },
      data: { seenAt: new Date(Math.max(Date.now(), own?.at.getTime() ?? 0)) },
    })
  }
}

/** A chat's turn ended: what came for it meanwhile goes now. */
export async function noteChatEvents(session: ChatRow & { id: string }, events: ChatEvent[]) {
  if (isChat(session) && events.some(({ event }) => event.type === 'turn.completed'))
    await flushInbox(session.id)
}

/** The lead read a thread's report in full: the news of it still waiting says nothing more. */
export async function reportRead(db: ScopedDb, chatId: string, sourceId: string) {
  await db.wakeup.updateMany({
    where: {
      sessionId: chatId,
      kind: 'report',
      status: 'pending',
      batchId: null,
      sourceId,
    },
    data: { status: 'cancelled' },
  })
}

/** The chat at the top of a thread's tree, or itself; null: the tree is an ordinary thread's. */
export async function chatAtTop(db: ScopedDb, rootId: string) {
  return db.session.findFirst({
    where: { id: rootId, chatOfProjectId: { not: null } },
    select: { id: true, chatPause: true, status: true },
  })
}

/** Why a chat's lead may start no thread now, before its tree is counted; null when it may. */
export async function startRefusal(
  db: Pick<ScopedDb, 'session'>,
  chat: { id: string; chatPause?: string | null; status: string },
) {
  // Failed says nothing here: a call comes from a turn at work.
  if (chat.chatPause === 'stopped')
    return 'The person stopped you: start nothing, and end your turn. They will write when they want you to go on.'
  if (chat.chatPause === 'limit')
    return 'This chat worked a long while with no word from the person: start nothing until they write.'
  const today = await db.session.count({
    where: {
      parentId: chat.id,
      origin: 'child',
      reviewsOf: { none: {} },
      createdAt: { gt: new Date(Date.now() - DAY_MS) },
    },
  })
  return today >= CHAT_THREADS_A_DAY
    ? `You started ${today} threads in the last 24 hours, the most a project chat may (${CHAT_THREADS_A_DAY}). ` +
        'Send more to those you have (`message_thread`), or tell the person.'
    : null
}

/** Why a tree under a chat takes no more now, read under its lock; null when it does. */
export async function chatTreeFull(
  tx: Pick<ScopedDb, 'session'>,
  rootId: string,
  parentId: string,
) {
  const all = await treeAtWork(tx, rootId)
  if (all >= CHAT_TREE_AT_WORK)
    return `This project chat already has ${all} threads at work, sub-threads included, the most it may (${CHAT_TREE_AT_WORK}). Wait for their reports, or cancel one.`
  const under = await treeAtWork(tx, rootId, parentId)
  const most = parentId === rootId ? CHAT_THREADS_AT_WORK : CHAT_HELPERS_AT_WORK
  return under >= most
    ? `You already have ${under} threads at work under this one, the most it may have (${most}). Wait for their reports, send more to one you have, or cancel one.`
    : null
}

const ACTIVE = ['queued', 'needs_you', 'needs_parent', 'working', 'waiting', 'failed']

const ROSTER_SELECT = {
  chatWork: true,
  lastSeq: true,
  computer: { select: { name: true } },
  id: true,
  title: true,
  status: true,
  parentId: true,
  report: true,
  doneAt: true,
  updatedAt: true,
  teammate: { select: { name: true } },
  tickets: { where: { status: 'open' as const }, select: { title: true } },
  pullRequests: {
    select: { repository: true, number: true, state: true },
    orderBy: { createdAt: 'desc' as const },
    take: 3,
  },
} as const

/** The threads a chat leads, for its lead's turn (chatRoster): those active first, then the latest. */
export async function rosterOf(db: ScopedDb, chatId: string, settling?: Settling) {
  const mine = {
    origin: 'child' as const,
    chiefDecisionId: null,
    archivedAt: null,
    reviewsOf: { none: {} },
  }
  const [tasks, goals] = await Promise.all([
    taskRows(db, chatId, settling),
    suggestedGoals(db, chatId, settling),
  ])
  const assignments = new Map(tasks.map((t) => [t.threadId, t.work]))
  const first = await db.session.findMany({
    where: { ...mine, parentId: chatId },
    select: ROSTER_SELECT,
    orderBy: { updatedAt: 'desc' },
    take: 100,
  })
  const second = first.length
    ? await db.session.findMany({
        where: { ...mine, parentId: { in: first.map((t) => t.id) } },
        select: ROSTER_SELECT,
        orderBy: { updatedAt: 'desc' },
        take: 200,
      })
    : []
  const waits = await computerQueue([...first, ...second])
  const line = (t: (typeof first)[number], level: number): RosterThread => ({
    id: t.id,
    title: t.title,
    teammate: t.teammate.name,
    level,
    work: assignments.get(t.id) ?? workOf(t.chatWork, chatId),
    reported: reportOf(t.report)?.summary,
    state:
      waits.has(t.id) && !t.tickets.length
        ? 'queued'
        : stateOf({
            status: t.status,
            report: t.report,
            doneAt: t.doneAt,
            tickets: t.tickets.length,
            childrenAtWork: second.filter(
              (s) => s.parentId === t.id && (s.status === 'starting' || s.status === 'running'),
            ).length,
          }),
    asks: t.tickets.map((a) => a.title),
    pullRequests: t.pullRequests,
    at: t.updatedAt.toISOString(),
  })
  const tops = first.map((t) => line(t, 1))
  const rank = (t: RosterThread) => (ACTIVE.includes(t.state) ? 0 : 1)
  tops.sort((a, b) => rank(a) - rank(b) || b.at.localeCompare(a.at))
  const queue = taskRoster(tasks, goals)
  return (
    queue +
    chatRoster(
      tops.flatMap((t) => [
        t,
        // A settled thread's own sub-threads are its past: only those of one still active.
        ...(rank(t) ? [] : second.filter((s) => s.parentId === t.id).map((s) => line(s, 2))),
      ]),
      Date.now(),
      39000 - queue.length,
    )
  )
}

/** The member's chat of a project, if they have one. */
export const chatOf = (db: ScopedDb, projectId: string, memberId: string) =>
  db.session.findFirst({
    where: { chatOfProjectId: projectId, startedByMemberId: memberId },
    select: { id: true, title: true, status: true, archivedAt: true, teammateId: true },
  })

/** Refuse a chat the member may not start: without the feature, a second one, or on an old runner. */
export async function requireChatStart(
  db: ScopedDb,
  scope: WorkspaceScope,
  projectId: string,
  computerId: string,
) {
  if (!(await featuresOfMember(scope.memberId, scope.workspaceId)).has('project_chat'))
    throw new HTTPException(404, { message: 'Project chat is not open to you' })
  if (await workspaceHold(scope.workspaceId))
    throw new HTTPException(409, { message: HOLD_MESSAGE })
  if (await chatOf(db, projectId, scope.memberId))
    throw new HTTPException(409, { message: 'You already have a chat for this project.' })
  const protocol = await hubs
    .get(scope.workspaceId)
    .runnerProtocol(computerId)
    .catch(() => undefined)
  if (protocol !== undefined && protocol < PROJECT_CHAT_PROTOCOL)
    throw new HTTPException(409, {
      message:
        "This computer's Brigade is too old for a project chat. It updates by itself after a quiet while; try again then.",
    })
}

/**
 * The person hands one of their threads to their chat of its project: the thread goes under it, its
 * lead hears of it, and hears its reports from then on. What works in the thread goes on.
 */
export async function handToChat(db: ScopedDb, scope: WorkspaceScope, threadId: string) {
  const thread = await loadThread(db, threadId)
  if (!(await featuresOfMember(scope.memberId, scope.workspaceId)).has('project_chat'))
    throw new HTTPException(404, { message: 'Project chat is not open to you' })
  if (await workspaceHold(scope.workspaceId))
    throw new HTTPException(409, { message: HOLD_MESSAGE })
  if (thread.startedByMemberId !== scope.memberId)
    throw new HTTPException(403, {
      message: 'Only the member who started this thread can hand it over',
    })
  if (
    thread.origin !== 'member' ||
    thread.parentId ||
    thread.side ||
    isChat(thread) ||
    thread.playbookRunId ||
    thread.chiefPassId
  )
    throw new HTTPException(409, {
      message: 'Only a thread of your own can go to the project chat.',
    })
  const chat = thread.projectId ? await chatOf(db, thread.projectId, scope.memberId) : null
  if (!chat)
    throw new HTTPException(409, {
      message: 'Start the project chat first, from the project’s page.',
    })
  const said = clipReport((await lastMessage(thread.id)) || 'It has not answered yet.', REPORT_MAX)
  const now = new Date()
  const atWork = ['starting', 'running', 'waiting'].includes(thread.status)
  // At rest, what it last said stands for its report: it is not at work, and has nothing to tell.
  const report: ChildReport = {
    status: 'report',
    summary: said,
    at: now.toISOString(),
    fromLastMessage: true,
  }
  const wakeupId = await db.$transaction(async (tx) => {
    await lockTasks(tx, chat.id)
    // Lock the former root before checking the maximum depth.
    await lockTasks(tx, thread.id)
    if (await tx.session.count({ where: { parent: { parentId: thread.id }, side: false } }))
      throw new HTTPException(409, {
        message:
          'This thread’s sub-threads have sub-threads of their own: it is too deep to hand over.',
      })
    const { count } = await tx.session.updateMany({
      where: { id: thread.id, parentId: null, origin: 'member' },
      data: {
        parentId: chat.id,
        chatWork: {
          chatId: chat.id,
          requestIds: [],
          goal: thread.title,
          expected: thread.title,
          dependsOn: [],
          decisions: [],
        },
        rootId: chat.id,
        origin: 'child',
        parentTeammateId: chat.teammateId,
        awaited: false,
        wakeEach: true,
        ...(atWork ? {} : { report, reportDeliveredAt: now }),
        updatedAt: thread.updatedAt,
      } as never,
    })
    if (!count) return null
    await tx.projectChatTask.create({
      data: {
        chatId: chat.id,
        threadId: thread.id,
        state: 'delegated',
        work: {
          chatId: chat.id,
          requestIds: [],
          goal: thread.title,
          expected: thread.title,
          dependsOn: [],
          decisions: [],
        },
      } as never,
    })
    await tx.session.updateMany({ where: { parentId: thread.id }, data: { rootId: chat.id } })
    const wakeup = await tx.wakeup.create({
      data: {
        sessionId: chat.id,
        teammateId: chat.teammateId,
        kind: 'report',
        wakeAt: now,
        note:
          `The person handed you their thread “${thread.title}” (${thread.id}, ${thread.teammate.name}), ` +
          `${atWork ? 'at work now' : 'at rest'}: you lead it from here, and hear its reports. ` +
          `What it last said:\n\n${clipReport(said, 1_200)}`,
        sourceId: `handed:${thread.id}:${now.getTime()}`,
      } as never,
    })
    return wakeup.id
  })
  if (!wakeupId)
    throw new HTTPException(409, { message: 'This thread changed meanwhile. Try again.' })
  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: 'thread.handed_to_chat',
    target: { type: 'thread', id: thread.id },
    data: { chatId: chat.id },
  })
  changed(scope, thread)
  await parentChanged(scope, chat.id)
  await fireNow(wakeupId)
  return { chatId: chat.id }
}

/**
 * A chat's thread stands on its own again, at the top, with its own sub-threads: its reports go to
 * nobody. What works in it goes on.
 */
async function release(db: ScopedDb, scope: Scope, actor: Actor, chatId: string, threadId: string) {
  const count = await db.$transaction(async (tx) => {
    await lockTasks(tx, chatId)
    return detachWorker(tx, chatId, threadId)
  })
  if (!count) return false
  await noteRelease(db, scope, actor, chatId, threadId)
  return true
}

/** The person takes a thread back from their chat. */
export async function releaseFromChat(db: ScopedDb, scope: WorkspaceScope, threadId: string) {
  const thread = await loadThread(db, threadId)
  if (thread.startedByMemberId !== scope.memberId)
    throw new HTTPException(403, {
      message: 'Only the member who started this thread can take it back',
    })
  const chat = thread.parentId
    ? await db.session.findFirst({
        where: { id: thread.parentId, chatOfProjectId: { not: null } },
        select: { id: true },
      })
    : null
  if (
    !chat ||
    !(await release(db, scope, { type: 'member', id: scope.memberId }, chat.id, thread.id))
  )
    throw new HTTPException(409, { message: 'This thread is not under a project chat.' })
  await parentChanged(scope, chat.id)
}

const releasedWorker = {
  parentId: null,
  rootId: null,
  chatWork: Prisma.DbNull,
  origin: 'member',
  parentTeammateId: null,
  awaited: false,
  awaitUntil: null,
  wakeEach: false,
  report: Prisma.DbNull,
  reportDeliveredAt: null,
  reportDueAt: null,
} as const

async function detachWorker(tx: TaskTx, chatId: string, threadId: string) {
  const released = await tx.session.updateMany({
    where: { id: threadId, parentId: chatId, origin: 'child' },
    data: releasedWorker,
  })
  if (released.count) {
    // The member explicitly removed this work. Do not retain access to a released brief.
    const tasks = await tx.projectChatTask.findMany({
      where: { chatId, threadId },
      select: { id: true },
    })
    await dropWaits(
      tx,
      chatId,
      tasks.map((t) => t.id),
    )
    await tx.projectChatTask.deleteMany({ where: { chatId, threadId } })
    await tx.session.updateMany({ where: { parentId: threadId }, data: { rootId: threadId } })
    await tx.wakeup.updateMany({
      where: {
        sessionId: chatId,
        status: 'pending',
        batchId: null,
        OR: [
          { sourceId: { startsWith: `report:${threadId}:` } },
          { sourceId: { startsWith: `handed:${threadId}:` } },
        ],
      },
      data: { status: 'cancelled' },
    })
  }
  return released.count
}

async function noteRelease(
  db: ScopedDb,
  scope: Scope,
  actor: Actor,
  chatId: string,
  threadId: string,
) {
  await audit({
    ...scope,
    actor,
    action: 'thread.released_from_chat',
    target: { type: 'thread', id: threadId },
    data: { chatId },
  })
  const row = await db.session.findFirst({ where: { id: threadId }, select: { status: true } })
  if (row) changed(scope, { id: threadId, status: row.status })
}

/** Detach and delete together, only after the refusal checks and storage cleanup.
 * The tree lock serializes the last worker assignment with the detachments. */
export async function deleteChat(db: ScopedDb, scope: Scope, actor: Actor, chatId: string) {
  const led = await db.$transaction(async (tx) => {
    await lockTasks(tx, chatId)
    const workers = await tx.session.updateManyAndReturn({
      where: { parentId: chatId, origin: 'child', chiefDecisionId: null },
      data: releasedWorker,
      select: { id: true },
    })
    // Task and inbox rows cascade with the chat. Restore every helper's
    // root in one statement even when the project has many past workers.
    if (workers.length)
      await tx.$executeRaw`UPDATE "Session" SET "rootId"="parentId"
      WHERE "parentId" IN (${Prisma.join(workers.map((w) => w.id))})`
    await tx.session.delete({ where: { id: chatId } })
    return workers
  })
  for (const t of led) await noteRelease(db, scope, actor, chatId, t.id)
}

/**
 * What a chat's threads and tasks wait on a person for, at either level, oldest first: a question or a ticket
 * whole, to answer from the chat; anything else (an approval, a cap) by its title, to open.
 */
export async function chatAsks(
  db: ScopedDb,
  chatId: string,
  memberId: string,
  mayAnswer: (thread: {
    startedByMemberId: string
    chatOfProjectId: string | null
    othersMayPrompt: boolean
    computer: { kind: string }
    controlledByMemberId: string | null
  }) => boolean,
): Promise<ChatAsk[]> {
  const rows = await db.ticket.findMany({
    where: {
      status: 'open',
      OR: [
        {
          session: {
            origin: 'child',
            OR: [{ parentId: chatId }, { parent: { parentId: chatId, origin: 'child' } }],
          },
        },
        // What its own paused tasks wait on them for (src/project-tasks.ts).
        { sessionId: chatId, payload: { path: ['projectTask', 'id'], string_starts_with: '' } },
      ],
    },
    orderBy: { createdAt: 'asc' },
    take: 50,
    select: {
      id: true,
      type: true,
      title: true,
      payload: true,
      createdAt: true,
      session: {
        select: {
          id: true,
          title: true,
          startedByMemberId: true,
          chatOfProjectId: true,
          othersMayPrompt: true,
          controlledByMemberId: true,
          computer: { select: { kind: true } },
          teammate: { select: { id: true, name: true } },
        },
      },
    },
  })
  return rows.flatMap((t) => {
    if (!t.session) return []
    const payload = (t.payload ?? {}) as Record<string, unknown>
    const inPlace = t.type === 'question' || t.type === 'request'
    const task = 'projectTask' in payload
    return [
      {
        id: t.id,
        type: t.type,
        title: t.title,
        createdAt: t.createdAt.toISOString(),
        thread: { id: t.session.id, title: t.session.title, teammate: t.session.teammate },
        mayAnswer: task ? t.session.startedByMemberId === memberId : mayAnswer(t.session),
        payload: inPlace ? payload : null,
      },
    ]
  })
}

/** A member's chat of a project, as the project's page shows it; null: none yet. */
export async function chatSummary(
  db: ScopedDb,
  projectId: string,
  memberId: string,
): Promise<ProjectChatSummary | null> {
  const chat = await db.session.findFirst({
    where: { chatOfProjectId: projectId, startedByMemberId: memberId },
    select: {
      id: true,
      status: true,
      chatPause: true,
      updatedAt: true,
      teammate: { select: { id: true, name: true } },
    },
  })
  if (!chat) return null
  const said = await lastSaid(chat.id)
  return {
    id: chat.id,
    status: chat.status,
    pause: chatPaused(chat),
    teammate: chat.teammate,
    updatedAt: chat.updatedAt.toISOString(),
    said: said ? clipReport(said, 600) : null,
  }
}

/** The lead's last words to the person: not what it wrote in a quiet turn. */
async function lastSaid(chatId: string) {
  const [row] = await prisma.$queryRaw<{ text: string | null }[]>`
    SELECT m.data->>'text' AS text FROM "SessionEvent" m
    WHERE m."sessionId" = ${chatId} AND m.type = 'message.done'
      AND (m.data->>'said' = 'true' OR NOT EXISTS (
        SELECT FROM "SessionEvent" e
        WHERE e."sessionId" = m."sessionId" AND e.type = 'turn.completed' AND e.seq > m.seq
          AND e.data->>'quiet' = 'true'
          AND NOT EXISTS (
            SELECT FROM "SessionEvent" t WHERE t."sessionId" = m."sessionId"
              AND t.type = 'turn.completed' AND t.seq > m.seq AND t.seq < e.seq)))
    ORDER BY m.seq DESC LIMIT 1`
  return row?.text?.trim() || null
}

/** One switch across every member's chats. Stop current leads, leave their
 * children alone. On release the normal tick drains each unpaused inbox. */
export async function setWorkspaceHold(db: ScopedDb, scope: WorkspaceScope, paused: boolean) {
  const { count } = await db.$transaction(async (tx) => {
    const changed = await tx.workspace.updateMany({
      where: { projectChatsPaused: !paused },
      data: { projectChatsPaused: paused },
    })
    if (changed.count && !paused)
      await tx.runnerCommand.updateMany({
        where: { status: 'pending', session: { chatOfProjectId: { not: null } } },
        data: { releasedAt: new Date() },
      })
    return changed
  })
  if (!count) return { paused, unreachable: 0 }
  const hub = hubs.get(scope.workspaceId)
  await hub.broadcast(projectsUpdated)
  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: 'workspace.project_chats',
    target: { type: 'workspace', id: scope.workspaceId },
    data: { paused },
  })
  let unreachable = 0
  if (!paused) await recoverProjectInputs(db, {})
  if (paused) {
    const active = await db.session.findMany({
      where: {
        chatOfProjectId: { not: null },
        status: { in: ['running', 'starting', 'waiting', 'failed'] },
      },
      select: { id: true, computer: { select: { id: true, kind: true, workspaceId: true } } },
    })
    for (const chat of active) {
      if (!(await workspaceHold(scope.workspaceId))) break
      await db.$transaction(async (tx) => {
        await lockTasks(tx, chat.id)
        await keepInterruptedTask(tx, chat.id)
      })
      const sent = await hub
        .dispatch(chat.computer, {
          type: 'thread.interrupt',
          commandId: randomUUID(),
          sessionId: chat.id,
        })
        .catch(() => 'offline')
      if (sent !== 'sent') unreachable++
    }
  }
  return { paused, unreachable }
}
