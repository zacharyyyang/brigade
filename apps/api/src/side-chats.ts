// Side chats (docs/side-panel.md, Side chat): a member's conversation beside a thread, in a tab
// of its panel. A thread of its own (Session.side), under its parent (parentId) so it goes when the
// parent does and its tickets flag the parent, but out of the sidebar, of the sub-thread tree and
// of reports: it never reports to its parent. It runs on the parent's teammate, computer and
// account, in the parent's folder, and its first turn starts from a copy of the parent's
// conversation (the runner's ThreadSpec.side).
import {
  SIDE_CHAT_PROTOCOL,
  SIDE_CHAT_TITLE,
  sideDigest,
  type DigestEvent,
} from '@brigade/contracts'
import { HTTPException } from 'hono/http-exception'
import { mayWrite } from './account-sharing.js'
import { audit } from './audit.js'
import { prisma, type Scope, type ScopedDb } from './db.js'
import { hubs, threadUpdated } from './hub.js'
import { currentTeammate, loadThread } from './thread-spec.js'
import type { WorkspaceScope } from './scope.js'

/** A thread's side chats at most: past it, one has to go before another opens. */
export const SIDE_CHATS_MAX = 20

/** The parent's events read for the digest at most: its latest, after its last finished turn. */
const DIGEST_EVENTS = 400

const isAdmin = (scope: WorkspaceScope) => scope.role === 'owner' || scope.role === 'admin'

/** "Side chat", then "Side chat 2"…: the next free number among the thread's. */
export function sideChatTitle(taken: string[]) {
  const used = new Set(taken)
  if (!used.has(SIDE_CHAT_TITLE)) return SIDE_CHAT_TITLE
  for (let n = 2; ; n++) if (!used.has(`${SIDE_CHAT_TITLE} ${n}`)) return `${SIDE_CHAT_TITLE} ${n}`
}

/**
 * Opens a side chat beside `parentId` for the member: a thread with no message yet, on the
 * parent's teammate (the one asked last), computer, account and run, private and shared as it is.
 * Its first message runs as any thread's. Refused on a side chat itself, by someone who may not
 * write in the parent, or on a computer whose runner is too old to run it in the parent's folder.
 * `open`: the side chats the member has in a tab already, never the one taken up, so "Side chat"
 * beside an empty one opens another.
 */
export async function openSideChat(
  db: ScopedDb,
  scope: WorkspaceScope,
  parentId: string,
  open: string[] = [],
) {
  const parent = await loadThread(db, parentId)
  if (!mayWrite(parent, scope))
    throw new HTTPException(403, { message: 'Only who may write in this thread can do that' })
  if ((parent as { side?: boolean }).side)
    throw new HTTPException(409, { message: 'A side chat has no side chat of its own.' })
  const protocol = await hubs.get(scope.workspaceId).runnerProtocol(parent.computer.id)
  if (protocol !== undefined && protocol < SIDE_CHAT_PROTOCOL)
    throw new HTTPException(409, {
      message: `Brigade on ${parent.computer.name} is too old for side chats. It updates by itself after a quiet while.`,
    })
  // One this member opened and never used, and whose tab was closed, is opened again rather than
  // another made: closing a tab deletes nothing (closeSideChat), so none piles up, and none is
  // lost to a race between a close and its first message. One still in a tab stays as it is.
  const fresh = await db.session.findFirst({
    where: {
      parentId: parent.id,
      ...(open.length ? { id: { notIn: open } } : {}),
      startedByMemberId: scope.memberId,
      computerId: parent.computer.id,
      ...UNUSED,
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true, title: true, status: true, createdAt: true },
  })
  if (fresh) return { ...fresh, createdAt: fresh.createdAt.toISOString(), used: false }
  const siblings = await db.session.findMany({
    where: { parentId: parent.id, side: true },
    select: { title: true },
  })
  if (siblings.length >= SIDE_CHATS_MAX)
    throw new HTTPException(409, {
      message: `This thread has ${SIDE_CHATS_MAX} side chats. Delete one to open another.`,
    })
  const teammate = currentTeammate(parent)
  const created = await db.session.create({
    data: {
      teammateId: teammate.id,
      startedByMemberId: scope.memberId,
      askedByMemberId: scope.memberId,
      computerId: parent.computer.id,
      // The parent's account, when it is this member's to use: its saved conversation is there.
      accountId: parent.startedByMemberId === scope.memberId ? parent.accountId : null,
      title: sideChatTitle(siblings.map((s) => s.title)),
      status: 'idle',
      origin: 'member',
      side: true,
      parentId: parent.id,
      // Its tickets flag the thread at the top, as a sub-thread's do (the sidebar's needsYou).
      rootId: parent.rootId ?? parent.parent?.parentId ?? parent.parent?.id ?? parent.id,
      private: parent.private,
      othersMayPrompt: parent.othersMayPrompt,
      ...(parent.projectId ? { projectId: parent.projectId } : {}),
      // Its parent's run: the same harness and model, for the same conversation.
      ...(teammate.id === parent.teammateId && parent.harness
        ? { harness: parent.harness, model: parent.model }
        : {}),
      ...(parent.effort ? { effort: parent.effort } : {}),
    } as never,
    select: { id: true, title: true, status: true, createdAt: true },
  })
  await db.threadTeammate.create({
    data: { sessionId: created.id, teammateId: teammate.id } as never,
  })
  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: 'thread.started',
    target: { type: 'thread', id: created.id },
    track: { origin: 'side', harness: parent.harness ?? teammate.harness },
    data: { teammateId: teammate.id, computerId: parent.computer.id, parentId: parent.id },
  })
  const hub = hubs.get(scope.workspaceId)
  void hub.broadcast(threadUpdated(created.id, created.status))
  void hub.broadcast(threadUpdated(parent.id, parent.status))
  return { ...created, createdAt: created.createdAt.toISOString(), used: false }
}

/**
 * A side chat nothing was ever asked in: idle, with no event, no ticket (a cap holding its first
 * message) and no command for its computer (a message on its way, queued for a computer that
 * starts). Anything else is used, and closing its tab keeps it.
 */
const UNUSED = {
  side: true,
  status: 'idle',
  events: { none: {} },
  tickets: { none: {} },
  runnerCommands: { none: {} },
} as const

/** A thread's side chats, oldest first, each with whether it was ever used (UNUSED). */
export async function sideChatsOf(db: ScopedDb, parentId: string) {
  const rows = await db.session.findMany({
    where: { parentId, side: true },
    select: { id: true, title: true, status: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  })
  if (!rows.length) return []
  const unused = await db.session.findMany({
    where: { id: { in: rows.map((r) => r.id) }, ...UNUSED },
    select: { id: true },
  })
  const fresh = new Set(unused.map((r) => r.id))
  return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString(), used: !fresh.has(r.id) }))
}

/**
 * A side chat's tab closed (its ×): nothing is deleted. Deleting one that looked unused raced its
 * first message (accepted, or held by a cap, between the check and the delete, and lost with it);
 * one never used is opened again by the next side chat instead (openSideChat), and the trash
 * deletes one for good. Kept for dashboards from before, which still ask.
 */
export async function closeSideChat() {
  return { deleted: false }
}

/**
 * Why a message cannot go to this side chat now, if it is one: its thread moved (or is moving) to
 * another computer, where the folder and conversation it works from now are; or its computer's
 * runner is too old to run it in its thread's folder. Undefined for any other thread.
 */
export async function sideChatRefusal(thread: {
  id: string
  workspaceId: string
  side?: boolean
  parentId: string | null
  computer: { id: string; name: string }
}) {
  if (!thread.side) return undefined
  const parent = thread.parentId
    ? await prisma.session.findFirst({
        where: { id: thread.parentId, workspaceId: thread.workspaceId },
        select: { computerId: true, move: true },
      })
    : null
  if (!parent) return 'The thread of this side chat is gone.'
  if (parent.computerId !== thread.computer.id || parent.move)
    return 'This side chat’s thread moved to another computer. Open a new side chat beside it there.'
  const protocol = await hubs.get(thread.workspaceId).runnerProtocol(thread.computer.id)
  if (protocol !== undefined && protocol < SIDE_CHAT_PROTOCOL)
    return `Brigade on ${thread.computer.name} is too old for side chats. It updates by itself after a quiet while.`
  return undefined
}

/**
 * What a side chat's spec says of it (ThreadSpec.side): its parent, and before its first turn,
 * what the parent did since its last finished turn. Null for any other thread.
 */
export async function sideOf(
  scope: Scope,
  thread: {
    id: string
    side?: boolean
    teammateId: string
    parent: { id: string; title: string } | null
  },
  teammateId: string,
) {
  if (!thread.side || !thread.parent) return null
  const parent = await prisma.session.findFirst({
    where: { id: thread.parent.id, workspaceId: scope.workspaceId },
    select: { id: true, title: true, teammateId: true },
  })
  if (!parent) return null
  // Its first turn only: later ones have their conversation.
  const ran = await prisma.sessionEvent.findFirst({
    where: { sessionId: thread.id, type: 'turn.started' },
    select: { seq: true },
  })
  return {
    parentId: parent.id,
    parentTitle: parent.title,
    starter: teammateId === parent.teammateId,
    digest: ran ? '' : await parentDigest(parent.id),
  }
}

/** What the parent did since its last finished turn (sideDigest), from its stored events. */
async function parentDigest(parentId: string) {
  const last = await prisma.sessionEvent.findFirst({
    where: { sessionId: parentId, type: 'turn.completed' },
    orderBy: { seq: 'desc' },
    select: { seq: true },
  })
  const rows = await prisma.sessionEvent.findMany({
    where: {
      sessionId: parentId,
      ...(last ? { seq: { gt: last.seq } } : {}),
      type: { in: ['message.user', 'message.done', 'tool.started', 'tool.finished'] },
    },
    orderBy: { seq: 'desc' },
    take: DIGEST_EVENTS,
    select: { type: true, data: true },
  })
  return sideDigest(
    rows.reverse().map((r) => ({ ...(r.data as object), type: r.type }) as DigestEvent),
  )
}
