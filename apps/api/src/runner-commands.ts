import { requireDispatchOpen } from './local-maintenance.js'
// The API's outbox to runners: each command with a commandId (a message, a person's answer, a
// retry…) is a row before it is sent (RunnerCommand), mirroring the runner's own outbox of events
// (apps/runner/src/outbox.ts). It is still sent at once; the row is the safety net. The runner
// acknowledges it by id (OUTBOX_PROTOCOL), and what it has not acknowledged is sent again when it
// says hello, and every few minutes while it is connected; it ignores an id it has already seen.
// So an API restart, a cloud computer slow to start, or a connection that died before anyone
// noticed loses nothing. Nothing is dropped silently either: a command not through in 24 hours
// opens a ticket. A runner too old to acknowledge takes each command once, as before.
import {
  OUTBOX_PROTOCOL,
  piAccountRuns,
  PI_KEYS_ONLY,
  type ApiToRunner,
  type AgentEvent,
  type ThreadPrompt,
} from '@brigade/contracts'
import { HTTPException } from 'hono/http-exception'
import { chiefGateOf, chiefOpenIn, keepForPass, keepInOrder, passOfCommand } from './chief-order.js'
import { claimFollowUp, settleTask } from './project-dispatch.js'
import { chatHeld } from './project-chat-hold.js'
import { type Prisma, prisma, scoped } from './db.js'
import { goalOpenIn } from './goals.js'
import { DECISION_PREFIX, decisionMayGo } from './parent-decision.js'
import { noteFailure } from './ops/failures.js'
import { movedOf } from './thread-spec.js'

/** A command that names itself, so the runner can acknowledge it and ignore it the second time. */
export type DurableCommand = Extract<ApiToRunner, { commandId: string }>

export const isDurable = (message: ApiToRunner): message is DurableCommand =>
  'commandId' in message && typeof message.commandId === 'string'

/**
 * Commands moot after a while: a stop sent long after its turn may stop another, a browser window
 * opened for a person who left. Dropped, not reported, past this.
 */
const MOOT_AFTER_MS: Partial<Record<DurableCommand['type'], number>> = {
  'thread.interrupt': 10 * 60_000,
  'browser.open': 10 * 60_000,
  // Only shows an approval decided: not worth a ticket when an old runner never takes it.
  'thread.settle': 12 * 60 * 60_000,
}
/** Past this, a command that did not get through opens a ticket. */
export const GIVE_UP_MS = 24 * 60 * 60_000
/** Sent this long ago and not acknowledged: sent again to a runner that is connected. */
export const RESEND_MS = 2 * 60_000
/** Acknowledged commands are kept this long, then deleted. */
const KEEP_MS = 3 * 24 * 60 * 60_000

const sessionOf = (message: DurableCommand) =>
  'thread' in message ? message.thread.sessionId : 'sessionId' in message ? message.sessionId : null

/**
 * At most this many commands wait for one computer, and for one of its threads: a computer that
 * stays down no longer gathers commands without end, each sent when it comes back (the
 * 2026-10-27 incident, docs/workspace-hubs-plan.md). Past either, a command is refused: a person
 * is told to try again once it runs, a trigger's event is offered again later by its source.
 */
export const PENDING_PER_COMPUTER = 200
export const PENDING_PER_THREAD = 20
/** Messages nobody typed (an event, a wake-up, a report): fewer of them wait for one computer. */
export const AUTOMATIC_PER_COMPUTER = 25

/** A message nobody typed: a trigger's event, a wake-up, a child's report. */
const automatic = (message: DurableCommand) =>
  message.type === 'thread.prompt' && message.memberId === null

/** moot: an answer of Chief's the person's word overtook, never kept (src/chief-order.ts). */
export type Kept = 'kept' | 'exists' | 'moot'

/**
 * The thread whose commands this one must reach its computer in order with, kept and sent one at
 * a time (WorkspaceHub.dispatch): the person's word and Chief's answers (src/chief-order.ts).
 */
export const orderedThread = (message: DurableCommand) => {
  const sessionId = sessionOf(message)
  return sessionId && chiefGateOf(message) ? sessionId : null
}

/**
 * Keep a command before it is sent: 'exists' when one with its id is kept already. Each is a turn
 * of its own, an event's too: folded into the one waiting, an event could be lost across a
 * restart, or come after a person's message that answered it. Throws a 503 past the caps. The
 * person's word and Chief's answers are kept in the order their thread reads them (keepInOrder).
 */
export async function keepCommand(
  computer: { id: string; organizationId?: string; workspaceId?: string },
  message: DurableCommand,
): Promise<Kept> {
  const owner =
    computer.organizationId && computer.workspaceId
      ? { organizationId: computer.organizationId, workspaceId: computer.workspaceId }
      : await prisma.computer.findUniqueOrThrow({
          where: { id: computer.id },
          select: { organizationId: true, workspaceId: true },
        })
  const sessionId = sessionOf(message)
  if (await prisma.runnerCommand.count({ where: { id: message.commandId } })) return 'exists'
  // A decision already taken, one per ticket and no turn: never refused, or it would be lost.
  requireDispatchOpen(message.type)
  if (message.type !== 'thread.settle') await checkCaps(computer.id, sessionId, message)
  const row = {
    id: message.commandId,
    ...owner,
    computerId: computer.id,
    sessionId,
    type: message.type,
    message: message as never,
  }
  const gate = sessionId ? chiefGateOf(message) : null
  // A retry of Chief's pass in the person's name: kept only while their pass is on.
  const pass = passOfCommand(message.commandId)
  try {
    const task = message.type === 'thread.prompt' && message.projectTask
    if (task && sessionId) {
      await prisma.$transaction(async (tx) => {
        await claimFollowUp(tx, sessionId, task)
        if (task.capApproval) await closeCap(tx, sessionId, task.capApproval)
        await tx.runnerCommand.create({ data: row })
      })
      return 'kept'
    }
    if (pass) return await keepForPass(row, pass)
    // What a person's message settles in their project's chat commits with the message.
    const answer = message.type === 'thread.prompt' ? message.taskAnswer : undefined
    // So does the cap that held it: allowed with its computer away, it stays to be allowed again.
    const cap = message.type === 'thread.prompt' ? message.capApproval : undefined
    const keep = async (tx: Prisma.TransactionClient, createdAt?: Date) => {
      if (cap && sessionId) await closeCap(tx, sessionId, cap)
      if (answer && sessionId && message.type === 'thread.prompt' && message.memberId)
        await settleTask(tx as never, sessionId, message.memberId, {
          ...answer,
          text: message.text,
        })
      await tx.runnerCommand.create({ data: { ...row, ...(createdAt ? { createdAt } : {}) } })
    }
    if (
      gate &&
      sessionId &&
      ('answer' in gate ||
        'goal' in gate ||
        'parentDecision' in gate ||
        (await prisma.wakeup.count({
          where: { sessionId, id: { startsWith: DECISION_PREFIX }, status: 'pending' },
        })) ||
        (await prisma.runnerCommand.count({
          where: {
            sessionId,
            status: 'pending',
            sentAt: null,
            id: { startsWith: 'wakeup:' + DECISION_PREFIX },
          },
        })) ||
        (await chiefOpenIn(sessionId)) ||
        (await goalOpenIn(sessionId)))
    )
      return await keepInOrder({ ...row, sessionId }, gate, (tx, createdAt) => keep(tx, createdAt))
    if (answer || cap) await prisma.$transaction((tx) => keep(tx))
    else await prisma.runnerCommand.create({ data: row })
    return 'kept'
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') return 'exists'
    // The same answer sent (or allowed) twice at once: the first settled its task, and went.
    if (
      message.type === 'thread.prompt' &&
      (message.taskAnswer || message.capApproval) &&
      (await isKept(message.commandId))
    )
      return 'exists'
    throw error
  }
}

/** A cap is allowed in the transaction that keeps what it held, once. */
async function closeCap(
  tx: Prisma.TransactionClient,
  sessionId: string,
  { ticketId, memberId }: NonNullable<ThreadPrompt['capApproval']>,
) {
  const closed = await tx.ticket.updateMany({
    where: { id: ticketId, sessionId, type: 'cap', status: 'open' },
    data: { status: 'approved', resolvedAt: new Date(), resolvedByMemberId: memberId },
  })
  if (!closed.count) throw new HTTPException(409, { message: 'This cap was already decided.' })
}

/** Refuse a command past the caps on what waits for its computer and its thread. */
async function checkCaps(computerId: string, sessionId: string | null, message: DurableCommand) {
  const [forComputer, forThread, automaticOnes] = await Promise.all([
    prisma.runnerCommand.count({ where: { computerId, status: 'pending' } }),
    sessionId
      ? prisma.runnerCommand.count({ where: { computerId, sessionId, status: 'pending' } })
      : 0,
    automatic(message)
      ? prisma.$queryRaw<[{ count: bigint }]>`
          SELECT count(*) FROM "RunnerCommand"
          WHERE "computerId" = ${computerId} AND status = 'pending' AND type = 'thread.prompt'
            AND message->>'memberId' IS NULL`.then(([row]) => Number(row.count))
      : 0,
  ])
  const full =
    forComputer >= PENDING_PER_COMPUTER
      ? `${forComputer} commands already wait for its computer`
      : forThread >= PENDING_PER_THREAD
        ? `${forThread} commands already wait for this thread`
        : automaticOnes >= AUTOMATIC_PER_COMPUTER
          ? `${automaticOnes} messages from events, wake-ups and reports already wait for its computer`
          : null
  if (!full) return
  noteFailure('runner-outbox', `${message.type} for ${computerId} refused: ${full}`)
  throw new HTTPException(503, {
    message: `Not sent: ${full}. Try again once the computer runs.`,
  })
}

/**
 * The thread's commands kept before this one that go in order with it (orderedThread) and still
 * wait for the runner's acknowledgement, oldest first: a connection that has not had them gets
 * them before it (WorkspaceHub.sendOrdered).
 */
export async function keptBefore(computerId: string, sessionId: string, commandId: string) {
  const rows = await prisma.$queryRaw<{ id: string; type: string }[]>`
    SELECT c.id, c.type FROM "RunnerCommand" c
    JOIN "RunnerCommand" me ON me.id = ${commandId}
    WHERE c."computerId" = ${computerId} AND c.status = 'pending' AND c."sessionId" = ${sessionId}
      AND c.id <> me.id AND c."createdAt" < me."createdAt"
      AND c.type IN ('thread.prompt', 'thread.takeover', 'thread.handback')
    ORDER BY c."createdAt" ASC`
  return rows.map((r) => r.id)
}

/** A command with this id is kept. */
export async function isKept(id: string) {
  return (await prisma.runnerCommand.count({ where: { id } })) > 0
}

/** Whether a kept command was dropped as its thread left its computer (asOfNow). */
export async function commandExpired(id: string) {
  return (await prisma.runnerCommand.count({ where: { id, status: 'expired' } })) > 0
}

// Stored commands keep their original specs across deployments. A runner that predates
// the subscription restriction must never see a subscription spec, even as a follow-up.
export function blockedPiCommand(message: DurableCommand) {
  if (!('thread' in message)) return false
  const specs =
    'then' in message && message.then ? [message.thread, ...message.then] : [message.thread]
  return specs.some(
    (spec) =>
      spec.teammate?.harness === 'pi' &&
      [spec.account, ...spec.fallbacks].some(
        (account) => !piAccountRuns(account, spec.teammate.model),
      ),
  )
}

// Settle once, like giveUp, but immediately. Leave running turns and their replies alone.
export async function rejectPiCommand(computerId: string, id: string, claimedLegacy = false) {
  await prisma.$transaction(async (tx) => {
    const [row] = await tx.runnerCommand.updateManyAndReturn({
      where: { id, computerId, status: claimedLegacy ? 'acked' : 'pending' },
      data: { status: 'failed' },
      select: { sessionId: true, organizationId: true, workspaceId: true },
    })
    if (!row?.sessionId) return
    const session = await tx.session.findFirst({
      where: { id: row.sessionId, computerId, workspaceId: row.workspaceId },
      select: { startedByMemberId: true, lastSeq: true },
    })
    if (!session) return
    await tx.session.updateMany({
      where: { id: row.sessionId, computerId, status: 'starting', lastSeq: session.lastSeq },
      data: { status: session.lastSeq > 0 ? 'idle' : 'failed' },
    })
    const open = await tx.ticket.findFirst({
      where: {
        sessionId: row.sessionId,
        status: 'open',
        payload: { path: ['blockedPi'], equals: true },
      },
      select: { id: true },
    })
    if (!open)
      await tx.ticket.create({
        data: {
          ...row,
          type: 'question',
          title: 'Queued work could not be delivered. ' + PI_KEYS_ONLY + ' Then send it again.',
          payload: {
            undelivered: true,
            blockedPi: true,
            memberId: session.startedByMemberId,
            commandIds: [id],
          },
        },
      })
  })
}

/**
 * The command is on its way to a runner of this protocol: from OUTBOX_PROTOCOL on it stays
 * pending until acknowledged; an older runner never acknowledges, so it is done once sent.
 * Its message as claimed; null when it was already taken (sent to an older runner), so it is not sent twice.
 */
export async function noteSent(id: string, protocol: number) {
  const [claimed] = await prisma.runnerCommand.updateManyAndReturn({
    where: { id, status: 'pending' },
    data: {
      ...(protocol >= OUTBOX_PROTOCOL ? {} : { status: 'acked' }),
      sentAt: new Date(),
      attempts: { increment: 1 },
    },
    select: { message: true },
  })
  return claimed ? (claimed.message as unknown as DurableCommand) : null
}

/** A claimed command that did not go after all (its spec could not be made whole): pending again. */
export async function unclaim(id: string) {
  await prisma.runnerCommand.updateMany({
    where: { id },
    data: { status: 'pending', sentAt: null },
  })
}

/**
 * A kept command as it goes now, its specs as of when it was kept.
 * A paused project chat defers delivery without expiring the command. Also null when
 * its thread left this computer meanwhile (the command is expired). A thread that arrived again
 * on it since (its computer replaced, say) has its specs' arrival brought up to date: without
 * it the runner numbers the thread's events from its own count, and the API drops them.
 */
export async function asOfNow(computerId: string, message: DurableCommand) {
  if (message.type === 'thread.queued' && message.projectQueued) {
    // A replacement runner may need to record the change while a
    // project is on hold. Never recreate an already read message.
    const last = await prisma.sessionEvent.findFirst({
      where: {
        sessionId: message.sessionId,
        session: { computerId, chatOfProjectId: { not: null } },
        type: { in: ['message.queued', 'message.user', 'message.cancelled'] },
        data: { path: ['messageId'], equals: message.messageId },
      },
      orderBy: { seq: 'desc' },
      select: {
        data: true,
        session: {
          select: {
            movedAt: true,
            movedSeq: true,
            movedFrom: true,
            computer: { select: { kind: true, name: true } },
          },
        },
      },
    })
    const event = last?.data as AgentEvent | undefined
    if (last && event?.type === 'message.queued' && event.memberId === message.memberId)
      return { ...message, moved: movedOf(last.session) }
    await prisma.runnerCommand.updateMany({
      where: { id: message.commandId, status: 'pending' },
      data: { status: 'expired' },
    })
    return null
  }
  if (!('thread' in message) && message.type !== 'thread.settle') return message
  const session = await prisma.session.findUnique({
    where: { id: 'thread' in message ? message.thread.sessionId : message.sessionId },
    select: {
      computerId: true,
      movedAt: true,
      movedFrom: true,
      movedSeq: true,
      workspaceId: true,
      startedByMemberId: true,
      chatOfProjectId: true,
      chatPause: true,
      computer: { select: { kind: true, name: true } },
      side: true,
      parentId: true,
      parent: { select: { computerId: true, move: true } },
    },
  })
  // A retry can outlive the account recovery request that queued it.
  if (
    message.type === 'thread.retry' &&
    session?.chatOfProjectId &&
    message.memberId !== session.startedByMemberId
  ) {
    await prisma.runnerCommand.updateMany({
      where: { id: message.commandId, status: 'pending' },
      data: { status: 'expired' },
    })
    return null
  }
  if (
    'thread' in message &&
    session?.chatOfProjectId &&
    (session.chatPause || (await chatHeld(session.workspaceId, session.startedByMemberId)))
  )
    return null
  // A side chat works in its thread's folder (docs/side-panel.md): no new turn goes once that
  // thread is moving or gone elsewhere. Kept before this check, so a move that began meanwhile
  // saw it pending and waits for it (sideChatsAtWork): once expired, it goes on (movesOn). A
  // retry starts a turn as a message does. What
  // a turn taken in before needs to end (an answer, a decision, a stop) still goes: the move
  // waits for that turn, and the runner hands the folder over once it ended (Threads.handOver).
  const sideAway =
    (message.type === 'thread.prompt' || message.type === 'thread.retry') &&
    session?.side &&
    (!session.parent || session.parent.computerId !== computerId || session.parent.move)
  if (session?.computerId !== computerId || sideAway) {
    await prisma.runnerCommand.updateMany({
      where: { id: message.commandId, status: 'pending' },
      data: { status: 'expired' },
    })
    console.warn(`command ${message.commandId}: its thread left ${computerId}, not sent there`)
    if (sideAway && session?.parentId) {
      const { movesOn } = await import('./move.js')
      await movesOn(computerId, session.parentId).catch(console.error)
    }
    return null
  }
  // A previously offline runner can reconnect after a member has put the
  // child on hold. Re-evaluate the delivery before it leaves the outbox.
  if (
    message.type === 'thread.prompt' &&
    message.commandId.startsWith('wakeup:' + DECISION_PREFIX)
  ) {
    const id = message.commandId.slice('wakeup:'.length)
    if (!(await decisionMayGo(prisma, message.thread.sessionId, id, true))) {
      await prisma.runnerCommand.updateMany({
        where: { id: message.commandId, status: 'pending' },
        data: { status: 'expired' },
      })
      return null
    }
  }
  // A retry can survive both the runner and its acknowledgement. Check
  // messages again at dispatch, just as project_turn checks decisions.
  if (
    message.type === 'thread.retry' &&
    message.projectInputs?.some((p) => p.input.kind === 'queued')
  ) {
    const ids = message.projectInputs.flatMap((p) =>
      p.input.kind === 'queued' ? [p.input.messageId] : [],
    )
    const latest = await prisma.$queryRaw<{ id: string; type: string; text: string }[]>`
      SELECT DISTINCT ON (data->>'messageId') data->>'messageId' AS id, type, data->>'text' AS text
      FROM "SessionEvent"
      WHERE "sessionId"=${message.thread.sessionId}
        AND type IN ('message.queued','message.user','message.cancelled')
        AND data->>'messageId'=ANY(${ids}::text[])
      ORDER BY data->>'messageId',seq DESC`
    const open = new Map(
      latest.filter((m) => m.type === 'message.queued').map((m) => [m.id, m.text]),
    )
    const projectInputs = message.projectInputs.flatMap((p) => {
      if (p.input.kind !== 'queued') return [p]
      const text = open.get(p.input.messageId)
      return text === undefined ? [] : [{ ...p, input: { ...p.input, text } }]
    })
    if (!projectInputs.length) {
      await prisma.runnerCommand.updateMany({
        where: { id: message.commandId, status: 'pending' },
        data: { status: 'expired' },
      })
      return null
    }
    message = { ...message, projectInputs }
  }
  const moved = movedOf(session)
  if (!('thread' in message)) {
    if (!moved || message.moved?.at === moved.at) return message
    return { ...message, moved }
  }
  if (!moved || message.thread.moved?.at === moved.at) return message
  if ('then' in message && message.then)
    return {
      ...message,
      thread: { ...message.thread, moved },
      then: message.then.map((spec) => ({ ...spec, moved })),
    }
  return { ...message, thread: { ...message.thread, moved } }
}

/** The runner acknowledged these commands: its own computer's only. */
export async function ackCommands(computerId: string, ids: string[]) {
  if (!ids.length) return
  await prisma.runnerCommand.updateMany({
    where: { id: { in: ids }, computerId, status: 'pending' },
    data: { status: 'acked' },
  })
}

/**
 * What a computer's runner has not acknowledged, oldest first; the moot ones are dropped. Without
 * their messages (commandMessage loads each as it goes): a thread.prompt carries its thread's
 * whole spec, near a megabyte with many connectors, and the dozens a stopped computer gathers,
 * read at once, took the API past its memory as the runner connected, which dropped every socket.
 */
export async function pendingCommands(computerId: string, now = Date.now()) {
  const rows = await prisma.runnerCommand.findMany({
    where: { computerId, status: 'pending' },
    orderBy: { createdAt: 'asc' },
    take: 500,
    select: { id: true, type: true, sentAt: true, createdAt: true },
  })
  const moot = rows.filter((r) => {
    const after = MOOT_AFTER_MS[r.type as DurableCommand['type']]
    return after !== undefined && now - r.createdAt.getTime() > after
  })
  if (moot.length)
    await prisma.runnerCommand.updateMany({
      where: { id: { in: moot.map((r) => r.id) }, status: 'pending' },
      data: { status: 'expired' },
    })
  return rows.filter((r) => !moot.includes(r)).map((r) => ({ id: r.id, sentAt: r.sentAt }))
}

/** A pending command's message, to send it; none once it is no longer pending. */
export async function commandMessage(id: string) {
  const row = await prisma.runnerCommand.findFirst({
    where: { id, status: 'pending' },
    select: { message: true },
  })
  return row ? (row.message as unknown as DurableCommand) : null
}

/** Computers with commands waiting, since when and how many: the minute's tick looks at each. */
export async function computersWaiting(workspaceId?: string) {
  return prisma.runnerCommand.groupBy({
    by: ['workspaceId', 'computerId'],
    where: { status: 'pending', ...(workspaceId ? { workspaceId } : {}) },
    _min: { createdAt: true, sentAt: true },
    _count: { _all: true },
  })
}

/**
 * Each minute: each workspace's hub sends again what its connected runners have not acknowledged
 * and starts cloud computers that wait for commands (WorkspaceHub.resendCommands); then commands
 * not through in a day are given up, with a ticket. Started by the entry (src/jobs.ts).
 */
export async function resendCommands(now = Date.now(), workspaceId?: string) {
  const { hubs } = await import('./hub.js')
  const byWorkspace = Map.groupBy(await computersWaiting(workspaceId), (w) => w.workspaceId)
  for (const [workspaceId, waiting] of byWorkspace)
    await hubs
      .get(workspaceId)
      .resendCommands(
        waiting.map((w) => ({
          computerId: w.computerId,
          since: w._min.createdAt?.getTime() ?? now,
        })),
      )
      .catch((error) => {
        console.warn(`resending commands in ${workspaceId} failed: ${String(error)}`)
        noteFailure('job:runner-commands', error)
      })
  // Of every workspace: its own job when each workspace's run apart (src/jobs.ts).
  if (!workspaceId) await giveUp(now)
}

/** Workspaces with commands waiting for a computer (src/jobs.ts). */
export async function dueCommands() {
  return [...new Set((await computersWaiting()).map((w) => w.workspaceId))]
}

/** What a thread's people read of a command that did not get through. */
const described = (message: DurableCommand) => {
  switch (message.type) {
    case 'thread.prompt':
      return message.memberId === null
        ? 'a message for the teammate (a wake-up, a report, an event)'
        : `a message: “${message.text.length > 120 ? `${message.text.slice(0, 117)}...` : message.text}”`
    case 'thread.approval':
      return `a decision on an approval (${message.approved ? 'approved' : 'denied'})`
    case 'thread.answer':
      return 'an answer to a question'
    case 'thread.ticket':
      return 'an answer to a ticket'
    case 'thread.settle':
      return `a decision shown on an approval (${message.approved ? 'approved' : 'denied'})`
    case 'thread.retry':
      return 'a request to try the failed turn again'
    case 'thread.takeover':
      return 'a takeover'
    case 'thread.handback':
      return 'a hand-back'
    case 'thread.queued':
      return `a change to a queued message (${message.action})`
    default:
      return message.type
  }
}

/**
 * Cloud computers with commands waiting past GIVE_UP_MS whose workspace's Starter (or AI
 * included) hours are used up, or whose free trial is over (src/billing.ts cloudAccess): marked
 * held now. They sleep until the hours come back, or the
 * plan moves to Max, and their commands wait for them, in order, rather than fail: the minute's
 * resend starts the computer once it may run (resendCommands).
 */
async function holdForHours(cutoff: Date, now: number) {
  const waiting = await prisma.runnerCommand.findMany({
    where: { status: 'pending', createdAt: { lt: cutoff }, computer: { kind: 'cloud' } },
    distinct: ['computerId'],
    select: { computerId: true, workspaceId: true },
  })
  if (!waiting.length) return
  const { cloudAccess } = await import('./billing.js')
  for (const [workspaceId, rows] of Map.groupBy(waiting, (r) => r.workspaceId)) {
    const access = await cloudAccess(workspaceId, new Date(now))
    // Starter's or AI included's hours, or the free trial, over: paused until a plan or a period.
    if (access.ok || access.reason === 'plan') continue
    await prisma.computer.updateMany({
      where: { id: { in: rows.map((r) => r.computerId) } },
      data: { hoursHeldAt: new Date(now) },
    })
  }
}

/**
 * Commands not through in 24 hours: failed, and a ticket in each of their threads says what did
 * not go (once per thread while it is open). A thread left starting for one goes back to idle.
 * Not those of a cloud computer held for Starter's hours (holdForHours) until a day after its
 * hold ends: time enough to start it and deliver them once it may run again.
 */
export async function giveUp(now = Date.now()) {
  const cutoff = new Date(now - GIVE_UP_MS)
  await holdForHours(cutoff, now)
  const due = {
    status: 'pending' as const,
    OR: [{ releasedAt: null }, { releasedAt: { lt: cutoff } }],
    createdAt: { lt: cutoff },
    // A member or workspace pause can last longer than the delivery timeout.
    NOT: {
      session: {
        chatOfProjectId: { not: null },
        OR: [{ chatPause: { not: null } }, { workspace: { projectChatsPaused: true } }],
      },
    },
    computer: { OR: [{ hoursHeldAt: null }, { hoursHeldAt: { lt: cutoff } }] },
  }
  const candidates = await prisma.runnerCommand.findMany({
    where: due,
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    // Each with its message, up to a megabyte: a few at a time (pendingCommands).
    take: 20,
  })
  if (!candidates.length) return 0
  // A pause, release or acknowledgement can race the scan. Only open
  // tickets for commands that still qualify and were marked failed here.
  const old = await prisma.runnerCommand.updateManyAndReturn({
    where: { ...due, id: { in: candidates.map((r) => r.id) } },
    data: { status: 'failed' },
  })
  if (!old.length) return 0
  old.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
  noteFailure('runner-commands', `${old.length} command(s) not through in 24 hours`)
  for (const [key, rows] of Map.groupBy(old, (r) => r.sessionId ?? `computer:${r.computerId}`)) {
    const first = rows[0]!
    const db = scoped({ organizationId: first.organizationId, workspaceId: first.workspaceId })
    const what = rows.map((r) => described(r.message as unknown as DurableCommand))
    const computer = await db.computer.findFirst({
      where: { id: first.computerId },
      select: { name: true, kind: true, memberId: true },
    })
    const where = computer?.name ?? 'its computer'
    if (!first.sessionId) {
      console.warn(`${key}: ${what.join('; ')} not through in 24 hours`)
      continue
    }
    const session = await db.session.findFirst({
      where: { id: first.sessionId },
      select: { id: true, status: true, startedByMemberId: true, lastSeq: true },
    })
    if (!session) continue
    if (session.status === 'starting')
      await db.session.updateMany({
        where: { id: session.id, status: 'starting' },
        data: { status: session.lastSeq > 0 ? 'idle' : 'failed' },
      })
    const open = await db.ticket.count({
      where: {
        sessionId: session.id,
        status: 'open',
        payload: { path: ['undelivered'], equals: true },
      },
    })
    if (open) continue
    await db.ticket.create({
      data: {
        sessionId: session.id,
        type: 'question',
        title:
          `Not delivered: ${what.slice(0, 3).join('; ')}${what.length > 3 ? ` and ${what.length - 3} more` : ''}. ` +
          `${where} did not take it in 24 hours; send it again once ${computer?.kind === 'cloud' ? 'it runs' : 'its runner is back'}.`,
        payload: {
          undelivered: true,
          memberId: session.startedByMemberId,
          commandIds: rows.map((r) => r.id),
        },
      } as never,
    })
  }
  return old.length
}

/** Commands acknowledged, failed or moot for a few days: deleted. */
export const sweepCommands = (now = Date.now()) =>
  prisma.runnerCommand.deleteMany({
    where: { status: { not: 'pending' }, updatedAt: { lt: new Date(now - KEEP_MS) } },
  })
