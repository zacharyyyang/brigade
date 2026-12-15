// A teammate's read_board (docs/board.md, Read by teammates): the Board as the person its thread
// works for sees it on the Board page (board.ts, the one place it is computed), so what a teammate
// reads of the workspace never disagrees with what people see. Or, with a thread's id, that
// thread's sub-threads, as its Tree section shows them (thread-tree.ts). Every member reads both
// for any thread of the workspace; a teammate reads them for the member its thread works for,
// with two things kept from it, as search_workspace keeps them:
// - a list it may not read: nothing of a line in it, nor the title or words of a thread on such a
//   line, which a hand-off starts with the line's own words, nor of the sub-threads below it;
// - a private thread of another member (sub-threads are private with their parent): no word it
//   wrote, its report, error, choice or what it delivered. Its title stays, as in the sidebar. In
//   a thread several members ask in, every member's private thread is another member's.
// Read only: it writes in a thread with message_thread, which checks that.
//
// Before it, a teammate knew other threads only through search_workspace's summaries, written
// once a thread is idle: a routine set up to watch the workspace's hand-offs found nothing to read,
// and asked a person for that access again on each of its runs.
import {
  type BoardCard,
  type BoardThread,
  READ_BOARD_DONE_MAX,
  READ_BOARD_TOOL,
  type ScheduleOperation,
} from '@brigade/contracts'
import { board } from './board.js'
import { prisma, type ScopedDb } from './db.js'
import { teammateLibraryAccess } from './library-folders.js'
import { runsWaitingOnPerson } from './runs-waiting.js'
import type { Role, WorkspaceScope } from './scope.js'
import { shownAccounts } from './thread-spec.js'
import { threadTree } from './thread-tree.js'

type Operation = Extract<ScheduleOperation, { name: typeof READ_BOARD_TOOL }>
type Access = Awaited<ReturnType<typeof teammateLibraryAccess>>

export const isBoardOperation = (op: ScheduleOperation): op is Operation =>
  op.name === READ_BOARD_TOOL

/** The stopped threads read_board lists at most, the latest first: the others are counted. */
const STOPPED_MAX = 20

/** What stands for a title it may not read. */
const UNREAD_LINE = 'A line of a list you may not read'
const UNREAD_THREAD = 'A thread on a list you may not read'

/** A thread's address on the Board (board.ts). */
const THREAD_HREF = '/app/threads/'
/** A routine's card's failed run: board.ts gives it no threads, and its href opens the run. */
const runOf = (c: BoardCard) =>
  c.kind === 'routine' && c.href?.startsWith(THREAD_HREF) ? c.href.slice(THREAD_HREF.length) : null

type Session = {
  id: string
  organizationId: string
  workspaceId: string
  startedByMemberId: string
  playbookRunId: string | null
}

/**
 * The scope of the member the thread works for: its starter, whom a routine's run and a
 * sub-thread work for too. Their role only says what they may close on the Board, which
 * read_board does not return.
 */
async function memberScope(session: Session): Promise<WorkspaceScope> {
  const member = await prisma.member.findUnique({
    where: { id: session.startedByMemberId },
    select: { userId: true, role: true },
  })
  return {
    organizationId: session.organizationId,
    workspaceId: session.workspaceId,
    memberId: session.startedByMemberId,
    userId: member?.userId ?? '',
    role: (member?.role as Role | undefined) ?? 'member',
  }
}

/**
 * Of these threads, those whose title it may not read (on a line of a list it may not read, or
 * below such a thread: a sub-thread is on no line of its own, and its title and report are its
 * parent's work) and those whose words it may not read (a private thread of another member than
 * `memberId`; null, the thread works for several members: of any member).
 */
async function keptFrom(db: ScopedDb, access: Access, memberId: string | null, ids: string[]) {
  const unique = [...new Set(ids)]
  const rows = unique.length
    ? await db.session.findMany({
        where: { id: { in: unique } },
        select: {
          id: true,
          parentId: true,
          rootId: true,
          parent: { select: { parentId: true } },
          private: true,
          startedByMemberId: true,
        },
      })
    : []
  // A thread and the threads above it: sub-threads go two levels down, so its parent and its
  // parent's, which is its root (rootId) but for a sub-thread from before rootId (a pull request's
  // review below a sub-thread), as threadTree finds it.
  const lineage = (r: (typeof rows)[number]) =>
    [r.id, r.parentId, r.rootId, r.parent?.parentId].filter((id): id is string => !!id)
  const all = [...new Set(rows.flatMap(lineage))]
  const lines = all.length
    ? await db.listItemThread.findMany({
        where: { sessionId: { in: all } },
        select: { sessionId: true, item: { select: { document: { select: { path: true } } } } },
      })
    : []
  const onUnread = new Set(
    lines.filter((l) => access.of(l.item.document.path) === 'none').map((l) => l.sessionId),
  )
  return {
    title: new Set(rows.filter((r) => lineage(r).some((id) => onUnread.has(id))).map((r) => r.id)),
    words: new Set(
      rows
        .filter((r) => r.private && (memberId === null || r.startedByMemberId !== memberId))
        .map((r) => r.id),
    ),
  }
}

export async function handleBoardCall(
  db: ScopedDb,
  session: Session,
  teammate: Parameters<typeof teammateLibraryAccess>[1],
  op: Operation,
): Promise<object | { error: string }> {
  if (session.playbookRunId)
    return { error: "A playbook's run reads only its own threads: list_children shows them." }
  const [access, { person }] = await Promise.all([
    teammateLibraryAccess(db, teammate),
    // Whose private threads it reads: its starter's while nobody else asks in it; nobody's once
    // another member does, as with that member's own App accounts (shownAccounts).
    shownAccounts(db, session),
  ])
  if (op.threadId) return subThreads(db, session.workspaceId, person, access, op.threadId)

  const projects = await db.project.findMany({ select: { id: true, name: true } })
  const asked = op.project?.toLowerCase()
  const project = asked
    ? projects.find((p) => p.id === op.project || p.name.toLowerCase() === asked)
    : undefined
  if (asked && !project)
    return {
      error: `No project is called "${op.project}". The projects: ${
        projects.map((p) => p.name).join(', ') || 'none'
      }.`,
    }
  const projectName = new Map(projects.map((p) => [p.id, p.name]))
  const inProject = (projectId: string | null) => !project || projectId === project.id

  const read = await board(db, await memberScope(session))
  const cards = read.cards.filter((c) => inProject(c.projectId))
  const done = cards.filter((c) => c.column === 'done')
  const stopped = read.stopped.filter((s) => inProject(s.projectId))
  const routines = read.routines.filter((r) => inProject(r.projectId))
  const lastIds = routines.flatMap((r) => (r.last ? [r.last.id] : []))
  const [kept, waiting] = await Promise.all([
    // A routine's card's failed run is its last run too, today; read on its own all the same.
    keptFrom(db, access, person, [
      ...cards.flatMap((c) => [...c.threads.map((t) => t.id), ...(runOf(c) ? [runOf(c)!] : [])]),
      ...stopped.map((s) => s.threadId),
      ...lastIds,
    ]),
    // A routine's last run that waits on a person, itself or through a sub-thread it waits
    // for: the Board counts it ended, and no card shows a run.
    runsWaitingOnPerson(db, lastIds),
  ])
  // The lists it may read, by document: a line's text and its list's name come from its file.
  const readable = new Set(
    read.lists.filter((l) => access.of(l.path) !== 'none').map((l) => l.documentId),
  )
  const unreadList = (list: { documentId: string } | null) =>
    !!list && !readable.has(list.documentId)

  const threadOut = (t: BoardThread) => ({
    id: t.id,
    title: kept.title.has(t.id) ? UNREAD_THREAD : t.title,
    teammate: t.teammate.name,
    status: t.status,
    ...(t.routine ? { routine: t.routine.title } : {}),
  })

  const cardOut = (c: BoardCard) => {
    // Its title is a line's or its thread's words, which may be a line's (a thread done this
    // week whose line it no longer holds is a card of its own).
    const unread = unreadList(c.list) || c.threads.some((t) => kept.title.has(t.id))
    // Its note is a thread's words: its error, the choice it asks, what it delivered; a routine's,
    // its failed run's error (else why it could not start, Brigade's own words).
    const run = runOf(c)
    const silent =
      unread ||
      c.threads.some((t) => kept.words.has(t.id)) ||
      (!!run && (kept.words.has(run) || kept.title.has(run)))
    return {
      title: unread ? (c.kind === 'item' ? UNREAD_LINE : UNREAD_THREAD) : c.title,
      ...(c.reason ? { why: c.reason } : {}),
      ...(c.note && !silent ? { note: c.note } : {}),
      ...(c.list && !unread
        ? { list: c.list.section ? `${c.list.title} › ${c.list.section}` : c.list.title }
        : {}),
      ...(c.projectId && !project ? { project: projectName.get(c.projectId) } : {}),
      ...(c.kind === 'routine' ? { routineId: c.key.slice('routine:'.length) } : {}),
      threads: c.threads.map(threadOut),
      ...(c.pulls.length
        ? { pulls: c.pulls.map((p) => `${p.repository}#${p.number} (${p.state})`) }
        : {}),
      since: c.at,
      ...(c.wakeAt ? { wakesAt: c.wakeAt } : {}),
    }
  }

  return {
    ...(project ? { project: project.name } : {}),
    needsYou: cards.filter((c) => c.column === 'needs_you').map(cardOut),
    inProgress: cards.filter((c) => c.column === 'in_progress').map(cardOut),
    doneThisWeek: done.slice(0, READ_BOARD_DONE_MAX).map((c) => {
      const { why: _why, since: _since, ...card } = cardOut(c)
      return { ...card, at: c.done?.at ?? c.at, ...(c.done?.by ? { by: c.done.by } : {}) }
    }),
    ...(done.length > READ_BOARD_DONE_MAX ? { moreDone: done.length - READ_BOARD_DONE_MAX } : {}),
    routines: routines.map((r) => ({
      id: r.id,
      title: r.title,
      teammate: r.teammate.name,
      ...(r.projectId && !project ? { project: projectName.get(r.projectId) } : {}),
      cron: `${r.cron} (${r.timezone})`,
      health: r.health,
      week: r.week,
      ...(r.running ? { runningSince: r.running.since } : {}),
      lastRun: r.last
        ? {
            threadId: r.last.id,
            at: r.last.at,
            outcome: waiting.has(r.last.id) ? 'waiting_on_person' : r.last.outcome,
            ...(r.last.summary && !kept.words.has(r.last.id) && !kept.title.has(r.last.id)
              ? { summary: r.last.summary }
              : {}),
          }
        : null,
      ...(r.error ? { error: r.error } : {}),
      nextRunAt: r.nextRunAt,
    })),
    stopped: stopped.slice(0, STOPPED_MAX).map((s) => ({
      title: unreadList(s.list)
        ? UNREAD_LINE
        : kept.title.has(s.threadId)
          ? UNREAD_THREAD
          : s.title,
      threadId: s.threadId,
      teammate: s.teammate.name,
      idleSince: s.idleSince,
    })),
    ...(stopped.length > STOPPED_MAX ? { moreStopped: stopped.length - STOPPED_MAX } : {}),
    hint:
      "needsYou waits on a person: each one's why says what. Give threadId for a thread's sub-threads. " +
      'Read only: message_thread writes in a thread you may write in.',
  }
}

/** A thread's sub-threads, each with when it last moved: its Tree section, for a teammate. */
async function subThreads(
  db: ScopedDb,
  workspaceId: string,
  memberId: string | null,
  access: Access,
  threadId: string,
) {
  const thread = await db.session.findFirst({
    where: { id: threadId },
    select: {
      id: true,
      title: true,
      status: true,
      parentId: true,
      rootId: true,
      updatedAt: true,
      teammate: { select: { name: true } },
      schedule: { select: { title: true } },
      _count: { select: { tickets: { where: { status: 'open' } } } },
    },
  })
  if (!thread) return { error: 'No thread of this workspace has that id.' }
  const tree = await threadTree(db, workspaceId, thread)
  const ids = tree.nodes.map((n) => n.id)
  const [moved, kept] = await Promise.all([
    ids.length
      ? db.session.findMany({
          where: { id: { in: ids } },
          select: { id: true, updatedAt: true },
        })
      : [],
    keptFrom(db, access, memberId, [thread.id, ...ids]),
  ])
  const lastMoved = new Map(moved.map((s) => [s.id, s.updatedAt.toISOString()]))
  const title = (id: string, text: string) => (kept.title.has(id) ? UNREAD_THREAD : text)
  return {
    thread: {
      id: thread.id,
      title: title(thread.id, thread.title),
      teammate: thread.teammate.name,
      status: thread.status,
      ...(thread._count.tickets ? { openTickets: thread._count.tickets } : {}),
      ...(thread.parentId ? { parentId: thread.parentId } : {}),
      ...(thread.schedule ? { routine: thread.schedule.title } : {}),
      lastActivity: thread.updatedAt.toISOString(),
    },
    subThreads: tree.nodes.map((n) => ({
      id: n.id,
      title: title(n.id, n.title),
      parentId: n.parentId,
      teammate: n.teammate.name,
      computer: n.computer.name,
      state: n.state,
      // Its report is its own words: not another member's private thread's, nor one on a line
      // it may not read.
      ...(n.report && !kept.words.has(n.id) && !kept.title.has(n.id)
        ? { report: `${n.report.status}: ${n.report.summary}` }
        : {}),
      ...(n.pullRequests.length
        ? { pulls: n.pullRequests.map((p) => `${p.repository}#${p.number} (${p.state})`) }
        : {}),
      startedAt: n.createdAt,
      lastActivity: lastMoved.get(n.id) ?? n.createdAt,
    })),
    ...(tree.nodes.length ? {} : { note: 'It has no sub-threads.' }),
  }
}
