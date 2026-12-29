// Calls that wait for a person's decision: an App's write that asks (src/connector-calls.ts), a
// credential (src/credentials.ts), a trigger (src/trigger-calls.ts). Each is a row (HeldCall) with
// its ticket, not a promise in this process: the API restarts with each deploy and a runner's
// connection drops, so a decision may come when nothing waits for it any more. Whenever it comes,
// the call is made once, and its result goes to the teammate's tool while that still waits on
// this connection, else to its thread as a message (a wake-up, as an email's reply does). An
// identical call meanwhile (same thread, teammate, tool and arguments) joins the open ticket
// rather than open a second one, so approving never makes it twice.
//
// The tools waiting on a call are the hub's of the call's workspace (src/hub/): its runners'
// sockets are there. They are kept with the hub, so a hub that hibernates while a person decides
// still answers the tool on its connection; a decided call is made in that hub (runHeld).
import { createHash } from 'node:crypto'
import type { ApiToRunner } from '@brigade/contracts'
import { prisma, scoped, type Scope, type ScopedDb } from './db.js'
import { currentHub, runningHub } from './hub/context.js'
import { startOfAnswer } from './large-answers.js'
import { noteFailure } from './ops/failures.js'
import { isKept, keepCommand } from './runner-commands.js'
import { movedOf } from './thread-spec.js'
import { fireNow } from './wakeups.js'

/**
 * A person's decision. always: a credential's ticket, also allowed for good (see credentials.ts).
 * input: what the person changed before approving (an email's draft), for an operation that lets them.
 */
export type Decision = {
  approved: boolean
  memberId: string
  reason?: string
  always?: boolean
  input?: Record<string, unknown>
}

export type HeldKind = 'connector' | 'credential' | 'trigger'

/** Making a held call once its decision came: the decision, and whether a tool still waits for it. */
export type Resume = {
  decision: Decision & { ticketId: string }
  /** Nothing waits on a connection: the result goes to the thread as a message. */
  detached: boolean
}

type Result = Extract<ApiToRunner, { type: 'connector.result' }>
type Reply = (message: ApiToRunner) => void

/**
 * A workspace's hub (src/hub.ts), loaded when first needed: the modules that make held calls
 * register here as they load (onDecided), and the hub loads them.
 */
const hub = async (workspaceId: string) => (await import('./hub.js')).hubs.get(workspaceId)

/** Where a runner's call waits: its connection, while it is the computer's current one. */
export type Live = { computerId: string; connectionId: string }

/** A tool waiting for a held call's result, by its ticket: on a connection of the running hub. */
type Waiter = { callId: string; live: Live }
const waiters = () => currentHub().durable<Waiter[]>('held-waiters')

/** Whether the tool can still hear: its connection is still its computer's. */
const alive = (w: Waiter) => currentHub().isCurrent(w.live.computerId, w.live.connectionId)

/** A decided call left this long is made by the minute's tick (the API restarted meanwhile). */
const DECIDED_GRACE_MS = 60_000
/** A call being made this long was cut off by a restart: it is not made again. */
const RUNNING_STALE_MS = 10 * 60_000
/** Finished calls are kept this long, then deleted. */
const KEEP_MS = 7 * 24 * 60 * 60_000
/** The most of a result a thread's message quotes. */
const OUTPUT_MAX = 6000

/** Same thread, teammate, tool and arguments: the same call. Object keys in any order. */
export function fingerprintOf(kind: HeldKind, teammateId: string, request: unknown) {
  const stable = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(stable)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
              .filter(([, v]) => v !== undefined)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, v]) => [k, stable(v)]),
          )
        : value
  return createHash('sha256')
    .update(JSON.stringify([kind, teammateId, stable(request)]))
    .digest('hex')
}

const isUnique = (error: unknown) => (error as { code?: string })?.code === 'P2002'

/**
 * Hold a call for a person's decision: join the open ticket of an identical call in the thread,
 * or open one with the call kept beside it. Tells the runner the call waits (connector.pending);
 * its result goes to the tool on `live` once decided, while that connection is still there.
 */
export async function holdCall(
  db: ScopedDb,
  hold: {
    kind: HeldKind
    sessionId: string
    teammateId: string
    callId: string
    /** What makes two calls the same (the arguments as the teammate gave them). */
    same: unknown
    /** The call as kept to be made later; only built for a new ticket (it may seal a secret). */
    request: () => Promise<object> | object
    /** A kept request that was not used after all (another call took the ticket first). */
    discard?: (request: object) => Promise<unknown>
    ticket: { type: 'approval' | 'cap'; title: string; payload: object }
    pending: { target: string; reason?: string; always?: boolean }
    /** Says the call waits, on the connection it came from. */
    reply: Reply
    /** That connection: the result goes there once decided. */
    live?: Live
    /** Once the ticket is open, before the runner hears (a cap's audit). */
    opened?: (ticketId: string) => Promise<unknown>
  },
): Promise<{ ticketId: string; joined: boolean }> {
  const fingerprint = fingerprintOf(hold.kind, hold.teammateId, hold.same)
  const open = async () => {
    const found = await db.heldCall.findFirst({
      where: { sessionId: hold.sessionId, fingerprint, status: 'waiting' },
    })
    if (!found) return null
    const ticket = await db.ticket.count({ where: { id: found.ticketId, status: 'open' } })
    if (ticket) return found.ticketId
    // Its ticket closed some other way: it waits for nothing now.
    await db.heldCall.updateMany({
      where: { id: found.id, status: 'waiting' },
      data: { status: 'expired' },
    })
    return null
  }
  let ticketId = await open()
  const joined = Boolean(ticketId)
  if (!ticketId) {
    const request = await hold.request()
    try {
      ticketId = await db.$transaction(async (tx) => {
        const ticket = await tx.ticket.create({
          data: {
            sessionId: hold.sessionId,
            type: hold.ticket.type,
            title: hold.ticket.title,
            payload: hold.ticket.payload,
          } as never,
        })
        await tx.heldCall.create({
          data: {
            sessionId: hold.sessionId,
            teammateId: hold.teammateId,
            ticketId: ticket.id,
            kind: hold.kind,
            fingerprint,
            request,
          } as never,
        })
        return ticket.id
      })
    } catch (error) {
      // The same call at the same time: the other one opened the ticket.
      if (!isUnique(error)) throw error
      await hold.discard?.(request)
      ticketId = await open()
      if (!ticketId) throw error
    }
    await hold.opened?.(ticketId)
  }
  if (hold.live) {
    const list = waiters().get(ticketId!) ?? []
    waiters().set(ticketId!, [...list, { callId: hold.callId, live: hold.live }])
  }
  hold.reply({
    type: 'connector.pending',
    callId: hold.callId,
    ticketId: ticketId!,
    target: hold.pending.target,
    ...(hold.pending.reason ? { reason: hold.pending.reason } : {}),
    ...(hold.pending.always ? { always: true } : {}),
  })
  return { ticketId: ticketId!, joined: Boolean(joined) }
}

/**
 * Take a person's decision on a held call's ticket, once. False when no call waits on it (a
 * ticket from before held calls, or decided already). The call is made right after, in its
 * workspace's hub, and the returned promise ends once its result went where it goes.
 */
export async function decideHeld(db: ScopedDb, ticketId: string, decision: Decision) {
  const held = await db.heldCall.findFirst({ where: { ticketId, status: 'waiting' } })
  if (!held) return null
  const { count } = await db.heldCall.updateMany({
    where: { id: held.id, status: 'waiting' },
    data: { status: 'decided', decision: decision as never },
  })
  if (!count) return null
  return { run: async () => (await hub(held.workspaceId)).runHeld(held.id) }
}

type Executor = (
  runner: { computerId: string; organizationId: string; workspaceId: string },
  request: Record<string, unknown> & { callId: string },
  reply: Reply,
  resume: Resume,
) => Promise<unknown>
const executors = new Map<HeldKind, Executor>()

/** How each kind of call is made once decided: registered by its module, as it loads. */
export function onDecided(kind: HeldKind, executor: Executor) {
  executors.set(kind, executor)
}

/** The waiters of a ticket that can still hear; the others are forgotten. */
function liveWaiters(ticketId: string) {
  const list = waiters().get(ticketId) ?? []
  const live = list.filter(alive)
  if (live.length === list.length) return live
  if (live.length) waiters().set(ticketId, live)
  else waiters().delete(ticketId)
  return live
}

/** Tools whose connection closed stop waiting (src/hub/, when a runner leaves). */
export function dropDeadWaiters() {
  for (const [ticketId] of waiters().entries()) liveWaiters(ticketId)
}

/** As a restart of its hub leaves them without their sockets: no tool waits. For tests. */
export function forgetWaiters() {
  const hub = runningHub()
  if (!hub) return
  for (const [ticketId] of waiters().entries()) waiters().delete(ticketId)
}

/** In the hub: make a decided call, once: claimed, made, and its result delivered. */
export async function runHeld(id: string) {
  const { count } = await prisma.heldCall.updateMany({
    where: { id, status: 'decided' },
    data: { status: 'running' },
  })
  if (!count) return
  const held = await prisma.heldCall.findUniqueOrThrow({ where: { id } })
  const scope: Scope = { organizationId: held.organizationId, workspaceId: held.workspaceId }
  const db = scoped(scope)
  const decision = { ...(held.decision as Decision), ticketId: held.ticketId }
  let result: Result | undefined
  const live = liveWaiters(held.ticketId)
  try {
    const session = await db.session.findFirst({
      where: { id: held.sessionId },
      select: { computerId: true },
    })
    const execute = executors.get(held.kind as HeldKind)
    if (!session) result = failed('The thread is gone')
    else if (!execute) result = failed(`Brigade cannot make a ${held.kind} call`)
    else
      await execute(
        { computerId: session.computerId, ...scope },
        { ...(held.request as Record<string, unknown>), callId: live[0]?.callId ?? held.id },
        (message) => {
          if (message.type === 'connector.result') result = message
        },
        { decision, detached: live.length === 0 },
      )
  } catch (error) {
    result = failed(error instanceof Error ? error.message : String(error))
  }
  const final = result ?? failed('The call gave no result')
  // The tools still waiting on their connection hear it; else the thread does, as a message.
  const hub = currentHub(held.workspaceId)
  const heard = liveWaiters(held.ticketId).filter((w) =>
    hub.replyOn(w.live.computerId, w.live.connectionId, { ...final, callId: w.callId }),
  )
  waiters().delete(held.ticketId)
  if (!heard.length) await tellThread(db, held, decision, final)
  await db.heldCall.updateMany({
    where: { id: held.id },
    data: {
      status: 'done',
      result: {
        ok: final.ok,
        ...(final.error ? { error: final.error.slice(0, 1000) } : {}),
        heard: heard.length ? 'live' : 'thread',
      },
    },
  })
}

const failed = (error: string): Result => ({
  type: 'connector.result',
  callId: '',
  ok: false,
  error,
})

const quote = (value: unknown) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1)
  return text.length > OUTPUT_MAX ? `${text.slice(0, OUTPUT_MAX)}\n[… cut]` : text
}

/** What the thread is told of a held call it no longer waited for. */
function messageFor(title: string, decision: Decision, result: Result, note?: string): string {
  const who = decision.approved ? 'approved' : 'denied'
  const head = `A person ${who} what you asked for earlier, "${title}", after your call stopped waiting for it.`
  if (!decision.approved)
    return `${head}${decision.reason ? ` Their reason: ${decision.reason}` : ''}\nIt was not done. Do not ask again unless the person says so.`
  if (note) return `${head}\n${note}`
  if (!result.ok)
    return `${head}\nBrigade made the call, and it failed: ${result.error ?? 'no reason given'}`
  return `${head}\nBrigade made the call once; do not make it again. Its result:\n${quote(result.output ?? null)}`
}

/**
 * The thread's approval for the call (its id is the ticket's, connector.pending) shows decided:
 * no tool heard the decision, so the runner did not record it. Its own command, kept until the
 * runner takes it, apart from the wake-up: a cap that holds the wake-up does not hold this. Not
 * kept, it throws, as the wake-up does: the call is then settled again (settleHeldCalls).
 */
async function settleInThread(
  db: ScopedDb,
  held: { sessionId: string; teammateId: string; ticketId: string; workspaceId: string },
  decision: Decision,
) {
  const session = await db.session.findFirst({
    where: { id: held.sessionId },
    select: {
      movedAt: true,
      movedFrom: true,
      movedSeq: true,
      computer: { select: { id: true, kind: true, name: true } },
    },
  })
  if (!session) return
  const message = {
    type: 'thread.settle' as const,
    commandId: `settle:${held.ticketId}`,
    sessionId: held.sessionId,
    teammateId: held.teammateId,
    approvalId: held.ticketId,
    approved: decision.approved,
    memberId: decision.memberId ?? null,
    moved: movedOf(session) ?? null,
  }
  const computer = { id: session.computer.id, kind: session.computer.kind }
  try {
    const sent = await (await hub(held.workspaceId)).dispatch(computer, message)
    // A member's computer asleep: it goes when its runner says hello.
    if (sent === 'offline') await keepCommand(computer, message)
  } catch (error) {
    // Kept before sending it failed: it goes when the runner is next sent what waits for it.
    if (!(await isKept(message.commandId))) throw error
    console.warn(`held call on ${held.ticketId}: its decision kept, sending it failed`, error)
  }
}

/** The thread hears the result: a wake-up for the teammate that asked, fired now. */
async function tellThread(
  db: ScopedDb,
  held: {
    id: string
    sessionId: string
    teammateId: string
    ticketId: string
    organizationId: string
    workspaceId: string
  },
  decision: Decision,
  result: Result,
) {
  await settleInThread(db, held, decision)
  const ticket = await db.ticket.findFirst({
    where: { id: held.ticketId },
    select: { title: true },
  })
  const output = result.output as
    { note?: unknown; detached?: boolean; secret?: unknown } | undefined
  // The tool left while its large answer went to storage: the message quotes its start.
  const { stored } = result
  const quoted: Result = stored
    ? {
        ...result,
        output: `${await startOfAnswer(held, held.sessionId, stored, OUTPUT_MAX)}\n[… cut: ${stored.size} characters]`,
      }
    : result
  const text = messageFor(
    ticket?.title ?? 'a call',
    decision,
    quoted,
    // A detached call says itself what the teammate does next (a credential: use it again). A
    // released secret is never written in a message.
    output?.detached && typeof output.note === 'string'
      ? output.note
      : output && 'secret' in output
        ? 'It is allowed in this thread now: call the same tool again to use it.'
        : undefined,
  )
  const wakeup = await db.wakeup
    .create({
      data: {
        sessionId: held.sessionId,
        teammateId: held.teammateId,
        kind: 'reply',
        note: text,
        wakeAt: new Date(),
        sourceId: `held:${held.ticketId}`,
      } as never,
    })
    .catch((error) => {
      if (isUnique(error)) return null
      throw error
    })
  if (wakeup) await fireNow(wakeup.id)
}

/** Workspaces with held calls to settle now (src/jobs.ts). */
export async function dueHeldCalls(now = Date.now()) {
  const rows = await prisma.heldCall.findMany({
    where: {
      OR: [
        { status: 'decided', updatedAt: { lt: new Date(now - DECIDED_GRACE_MS) } },
        { status: 'running', updatedAt: { lt: new Date(now - RUNNING_STALE_MS) } },
      ],
    },
    distinct: ['workspaceId'],
    select: { workspaceId: true },
  })
  return rows.map((r) => r.workspaceId)
}

/**
 * Each minute, for one workspace or all: calls decided while the API restarted are made, in
 * their workspace's hub; calls a restart cut off while they were being made are not made again,
 * and their thread is told so; finished ones go after a week. Each step claims its row, so two
 * runs at once do each once.
 */
export async function settleHeldCalls(now = Date.now(), workspaceId?: string) {
  const scope = workspaceId ? { workspaceId } : {}
  const decided = await prisma.heldCall.findMany({
    where: { ...scope, status: 'decided', updatedAt: { lt: new Date(now - DECIDED_GRACE_MS) } },
    select: { id: true, workspaceId: true },
    take: 50,
  })
  for (const { id, workspaceId: owner } of decided)
    await (await hub(owner)).runHeld(id).catch((error) => {
      console.error(`held call ${id} failed`, error)
      noteFailure('held-calls', error)
    })
  const cut = await prisma.heldCall.findMany({
    where: { ...scope, status: 'running', updatedAt: { lt: new Date(now - RUNNING_STALE_MS) } },
    take: 50,
  })
  for (const held of cut) {
    // Claimed by touching it, still running: a restart before the thread is told leaves it to
    // the next tick. The thread hears once (its wake-up's source is the ticket), then it is done.
    const { count } = await prisma.heldCall.updateMany({
      where: { id: held.id, status: 'running', updatedAt: held.updatedAt },
      data: { updatedAt: new Date() },
    })
    if (!count) continue
    const db = scoped({ organizationId: held.organizationId, workspaceId: held.workspaceId })
    try {
      await tellThread(
        db,
        held,
        { ...(held.decision as Decision) },
        failed(
          'Brigade restarted while making it, so it may or may not have gone through. Check before you make it again.',
        ),
      )
    } catch (error) {
      console.error(`held call ${held.id}: thread not told`, error)
      continue
    }
    await prisma.heldCall.updateMany({
      where: { id: held.id, status: 'running' },
      data: { status: 'done', result: { ok: false, error: 'cut off by a restart' } },
    })
  }
  await prisma.heldCall.deleteMany({
    where: {
      ...scope,
      status: { in: ['done', 'expired'] },
      updatedAt: { lt: new Date(now - KEEP_MS) },
    },
  })
}
