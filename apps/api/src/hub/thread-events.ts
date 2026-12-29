// What a runner's events do once stored (src/hub/runner-messages.ts): a thread's status follows
// from them, and they open and close what a person sees, tickets and accounts. Moved out of the
// hub with the hub per workspace (docs/workspace-hubs-plan.md): nothing here holds state of its
// own but noteEvents' failures, which are the running hub's.
import {
  RATE_LIMITED,
  type AgentEvent,
  type RunnerToApi,
  type SequencedEvent,
} from '@brigade/contracts'
import { noteAccountState } from '../account-health.js'
import { trackAccountConnected } from '../analytics.js'
import { prisma, scoped, type Prisma } from '../db.js'
import type { Session } from '../generated/prisma/client.js'
import type { AccountStatus, SessionStatus } from '../generated/prisma/enums.js'
import { autoMergeTurnEnded, resolveTurnEnded } from '../pull-requests.js'
import type { QueuedMessage } from '../recovery.js'
import { currentHub } from './context.js'
import { loginForAccount } from '../logins.js'
import { noteAiConnected } from '../trial.js'

/** What a run of events opens or closes, tried again this long after it failed. */
export const NOTE_RETRY_MS = 15_000
/** How long an answer holds the ticket it is answering (decide.ts claimTicket). */
export const TICKET_CLAIM_MS = 2 * 60_000
/** How long it keeps failing before the thread goes on without it. */
const NOTE_GIVE_UP_MS = 2 * 60_000
/** When it first failed, by thread and the run's first event: the running hub's. */
const noteFailures = () => currentHub().local('note-failures', () => new Map<string, number>())

/**
 * Open and close what a run of events asks for: tickets, account states. Each step
 * is safe to do again. False when it should be tried again; after NOTE_GIVE_UP_MS
 * of failures it is given up on, logged, rather than hold the thread back forever.
 */
export async function noteEvents(session: Session, events: SequencedEvent[]) {
  const failed: unknown[] = []
  for (const note of [noteAccountState, noteAccountSwitches, noteTickets])
    await note(session, events).catch((error: unknown) => failed.push(error))
  const key = `${session.id}:${events[0]!.seq}`
  const since = noteFailures().get(key)
  if (!failed.length) {
    noteFailures().delete(key)
    return true
  }
  const range = `${events[0]!.seq}-${events.at(-1)!.seq}`
  if (since !== undefined && Date.now() - since >= NOTE_GIVE_UP_MS) {
    noteFailures().delete(key)
    console.error(
      `thread ${session.id}: gave up on the tickets and accounts of events ${range}`,
      ...failed,
    )
    return true
  }
  if (since === undefined) noteFailures().set(key, Date.now())
  console.error(
    `thread ${session.id}: tickets and accounts of events ${range} failed, trying again`,
    ...failed,
  )
  return false
}

/** How far back a message may still be queued on a runner. */
const QUEUED_FOR_MS = 7 * 24 * 60 * 60_000

/**
 * The messages shown as queued on a computer's threads, in the order they
 * came, with their latest text: queued, and neither read (message.user) nor
 * cancelled since. The runner says which it lost.
 */
export async function queuedMessagesOn(computerId: string): Promise<QueuedMessage[]> {
  const queued = await prisma.sessionEvent.findMany({
    where: {
      type: 'message.queued',
      at: { gte: new Date(Date.now() - QUEUED_FOR_MS) },
      // A project chat replays its decisions and queued messages in
      // sequence after welcome. Listing them here would also let the
      // runner read (or cancel) a later message before that batch.
      session: { computerId, chatOfProjectId: null },
    },
    select: { sessionId: true, seq: true },
  })
  if (queued.length === 0) return []
  const rows = await prisma.sessionEvent.findMany({
    where: {
      sessionId: { in: [...new Set(queued.map((q) => q.sessionId))] },
      type: { in: ['message.queued', 'message.user', 'message.cancelled'] },
      seq: { gte: Math.min(...queued.map((q) => q.seq)) },
    },
    orderBy: { seq: 'asc' },
    select: { sessionId: true, data: true },
  })
  const open = new Map<string, QueuedMessage>()
  for (const { sessionId, data } of rows) {
    const event = data as unknown as AgentEvent
    const messageId = 'messageId' in event ? event.messageId : undefined
    if (!messageId) continue
    const key = `${sessionId}:${messageId}`
    // Queued again (edited, or held for a person): it keeps its place, with the latest text.
    if (event.type === 'message.queued') open.set(key, { sessionId, messageId, queued: event })
    else open.delete(key)
  }
  return [...open.values()]
}

/**
 * Each teammate whose turn ended: a pull request whose conflicts it resolved in the thread merges
 * next. Then those the thread may have readied for Auto-merge merge on their own.
 */
export async function noteTurnsEnded(
  session: { id: string; organizationId: string; workspaceId: string; teammateId: string },
  events: SequencedEvent[],
) {
  let current: string | undefined
  for (const { seq, event } of events) {
    if (event.type === 'turn.started') current = event.teammateId
    if (event.type !== 'turn.completed') continue
    const started =
      event.teammateId || current
        ? null
        : await prisma.sessionEvent.findFirst({
            where: { sessionId: session.id, type: 'turn.started', seq: { lt: seq } },
            orderBy: { seq: 'desc' },
            select: { data: true },
          })
    const teammateId =
      event.teammateId ??
      current ??
      (started?.data as { teammateId?: string } | undefined)?.teammateId ??
      session.teammateId
    await resolveTurnEnded(
      { organizationId: session.organizationId, workspaceId: session.workspaceId },
      session.id,
      teammateId,
    )
  }
  if (events.some((e) => e.event.type === 'turn.completed'))
    await autoMergeTurnEnded(
      { organizationId: session.organizationId, workspaceId: session.workspaceId },
      session.id,
    )
}

/**
 * The error a thread that just failed counts toward operators' alert on failing turns
 * (src/ops/checks.ts, kind `turn`): its last one, unless the runner said it tries the turn again
 * on its own (`retrying`, a passing error or a rate limit with tries left). Such a turn that comes
 * back on a later try never failed for anyone, and one that keeps failing counts once, on the
 * error of its last try, which no longer says `retrying` (a rate limit's last try pauses instead:
 * pauseCounted). Null when it counts nothing. A runner
 * too old to say `retrying` has every error counted, as before.
 */
export function failureCounted(events: AgentEvent[]): string | null {
  const error = events.findLast((e) => e.type === 'error')
  if (!error) return 'failed'
  if (error.type !== 'error' || error.retrying === true) return null
  return error.message || 'failed'
}

/**
 * A rate-limited turn whose tries ran out does not fail with a last error: its next try pauses
 * the thread (account.switched to no account, its limit with no end said: HarnessThread.run).
 * That pause counts toward the alert like a failure, once, with the rate limit's error. A pause
 * that follows no rate limit tried again (out of usage at once, or out of credits) is no failure
 * and counts nothing, as before. The error it follows may be in an earlier batch: looked up then.
 */
export async function pauseCounted(sessionId: string, fresh: SequencedEvent[]) {
  const at = fresh.findLastIndex(
    ({ event }) =>
      event.type === 'account.switched' && event.toAccountId === null && event.resetsAt === null,
  )
  if (at < 0) return null
  // What decides: the last error, completed turn or earlier pause before it. A pause after a
  // pause (resumed, then out of credits at once) counts nothing: the rate limit counted already.
  const ended = (event: { type: string; toAccountId?: unknown }) =>
    event.type === 'error' ||
    event.type === 'turn.completed' ||
    (event.type === 'account.switched' && event.toAccountId === null)
  let before: unknown = fresh.slice(0, at).findLast(({ event }) => ended(event))?.event
  if (!before) {
    // Moves to another account are no boundary: a few at most come between.
    const earlier = await prisma.sessionEvent.findMany({
      where: {
        sessionId,
        seq: { lt: fresh[0]!.seq },
        type: { in: ['error', 'turn.completed', 'account.switched'] },
      },
      orderBy: { seq: 'desc' },
      take: 20,
      select: { data: true },
    })
    before = earlier.map((e) => e.data as { type: string }).find(ended)
  }
  const error = before as { type?: unknown; message?: unknown; retrying?: unknown } | undefined
  if (error?.type !== 'error' || error.retrying !== true || typeof error.message !== 'string')
    return null
  return RATE_LIMITED.test(error.message) ? error.message : null
}

/** A thread's status follows from its events, so it survives disconnects and replays. */
export function statusAfter(current: SessionStatus, event: AgentEvent): SessionStatus {
  switch (event.type) {
    // Noted while the teammate waits on a person (a hand back's note): no turn starts.
    // Settled by its side reply: none either, and the turn it came during says how things are.
    case 'message.user':
      if (event.side?.route === 'answer') return current
      return event.waiting ? 'waiting' : 'running'
    case 'approval.resolved':
      return 'running'
    case 'approval.requested':
    case 'question.asked':
    case 'ticket.opened':
      return 'waiting'
    // Answered, unless the answer waits for a decision the teammate waits on (an approval).
    case 'question.answered':
    case 'ticket.answered':
      return event.waiting ? 'waiting' : 'running'
    case 'turn.started':
      return 'running'
    // Answered a message while its ticket or question stays open: it still waits on a person.
    case 'turn.completed':
      return event.waiting ? 'waiting' : 'idle'
    // Moved to another account, the turn goes on there: it runs, whatever the old account's
    // last word left (an error event for its limit would otherwise keep it failed).
    case 'account.switched':
      return event.toAccountId ? 'running' : 'paused'
    // A takeover pauses the teammate once its turn is over. Handed back before that, the turn
    // goes on: it still runs. Handed back after, it waits on what it asked, or on nothing.
    case 'control.changed':
      if (event.controller === 'human') return 'paused'
      return current === 'paused' ? (event.waiting ? 'waiting' : 'idle') : current
    case 'error':
      return 'failed'
    default:
      return current
  }
}

/**
 * A thread moved to another of its starter's accounts, or paused because none
 * has usage left: remember when the old one resets, and open a ticket on pause.
 * The ids come from the runner: only accounts of the thread's workspace are touched.
 */
async function noteAccountSwitches(
  session: { id: string; organizationId: string; workspaceId: string },
  events: SequencedEvent[],
) {
  const db = scoped(session)
  for (const { event } of events) {
    if (event.type !== 'account.switched') continue
    if (event.reason === 'usage_limit') {
      const until = event.resetsAt ? new Date(event.resetsAt) : new Date(Date.now() + 60 * 60_000)
      await prisma.account.updateMany({
        where: { id: event.fromAccountId, workspaceId: session.workspaceId },
        data: { exhaustedUntil: until },
      })
    }
    if (event.toAccountId) {
      const ours = await prisma.account.count({
        where: { id: event.toAccountId, workspaceId: session.workspaceId },
      })
      if (!ours) continue
      await prisma.session.update({
        where: { id: session.id },
        data: { accountId: event.toAccountId },
      })
    } else if (
      // Noted again (noteEvents): its pause has its ticket already.
      !(await db.ticket.count({
        where: { sessionId: session.id, type: 'usage_limit', status: 'open' },
      }))
    ) {
      const fromAccount = await prisma.account.findFirst({
        where: { id: event.fromAccountId, workspaceId: session.workspaceId },
        select: { provider: true },
      })
      await db.ticket.create({
        data: {
          organizationId: session.organizationId,
          workspaceId: session.workspaceId,
          sessionId: session.id,
          type: 'usage_limit',
          title: 'Paused: every account has run out of usage',
          payload: {
            resetsAt: event.resetsAt,
            accountId: event.fromAccountId,
            ...(fromAccount ? { provider: fromAccount.provider } : {}),
            // The provider's own words: a third party's limit may not be out of usage at all.
            ...(event.message ? { message: event.message } : {}),
          },
        },
      })
    }
  }
}

/**
 * Accounts already signed in on a member's own machine. `keptSignIns`, when called from hello,
 * names the sign-ins the runner says it is still running: one whose replayed result is on its way
 * keeps its row `signing_in` so finishLogin owns the transition and records `sign_in` once.
 */
export async function syncMachineLogins(
  computer: { id: string; organizationId: string; workspaceId: string; name: string },
  memberId: string,
  logins: NonNullable<Extract<RunnerToApi, { type: 'hello' }>['machineLogins']>,
  keptSignIns?: ReadonlySet<string>,
) {
  for (const login of logins) {
    // A machine's own logins are its CLIs' (Claude Code, Codex, Antigravity): an API key is
    // only ever added through Brigade.
    if (login.provider === 'openrouter' || login.provider === 'endpoint') continue
    // What the CLI said of it. Codex's `login status` names no one: what a turn read since
    // (account.identity) stays rather than being cleared at each connection.
    const identity = login.email
      ? { email: login.email, plan: login.plan ?? null, vendorOrg: login.org ?? null }
      : login.provider === 'claude_code'
        ? { email: null, plan: login.plan ?? null, vendorOrg: null }
        : {}
    // Serialized per computer, member and provider so overlapping hellos cannot each create the
    // same discovered machine row or emit ai_account_connected twice.
    const connected = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`machine-login:${computer.id}:${memberId}:${login.provider}`}, 0))`
      const existing = await tx.account.findFirst({
        where: { computerId: computer.id, memberId, provider: login.provider, source: 'machine' },
      })
      const active =
        existing && (!login.loggedIn || (existing.status === 'signing_in' && keptSignIns?.size))
          ? loginForAccount(existing.id)
          : undefined
      // Signed out on the machine while a sign-in from Brigade runs there (the machine's own
      // Claude login, signing in again): left signing in, its link and code box shown, until it
      // ends.
      if (existing && !login.loggedIn && active) return false
      if (existing) {
        if (login.loggedIn) {
          // A Brigade sign-in for this machine login is still running on the runner (e.g. a
          // dropped socket whose account.login.done is about to replay): update identity only so
          // finishLogin owns the transition to ready and counts it once as sign_in.
          if (existing.status === 'signing_in' && active && keptSignIns?.has(active.loginId)) {
            if (Object.keys(identity).length)
              await tx.account.update({ where: { id: existing.id }, data: identity })
            return false
          }
          if (existing.status === 'needs_sign_in' || existing.status === 'signing_in') {
            // Signed in on the machine itself: ready, also when a sign-in from Brigade was left
            // under way (a runner that connects has lost any it ran, src/hub/runner-messages.ts).
            const { count } = await tx.account.updateMany({
              where: { id: existing.id, status: { in: ['needs_sign_in', 'signing_in'] } },
              data: { ...identity, status: 'ready' },
            })
            if (count) return true
            if (Object.keys(identity).length)
              await tx.account.updateMany({ where: { id: existing.id }, data: identity })
            return false
          }
          if (Object.keys(identity).length)
            await tx.account.update({ where: { id: existing.id }, data: identity })
          return false
        }
        await tx.account.update({
          where: { id: existing.id },
          data: { status: 'needs_sign_in' },
        })
        return false
      }
      if (!login.loggedIn) return false
      const hasDefault = await tx.account.count({
        where: { memberId, provider: login.provider, isDefault: true },
      })
      await tx.account.create({
        data: {
          organizationId: computer.organizationId,
          workspaceId: computer.workspaceId,
          memberId,
          computerId: computer.id,
          provider: login.provider,
          source: 'machine',
          label: `${login.provider === 'codex' ? 'Codex' : login.provider === 'antigravity' ? 'Antigravity' : 'Claude'} on ${computer.name}`,
          status: 'ready',
          isDefault: hasDefault === 0,
          ...identity,
        },
      })
      return true
    })
    if (connected) {
      trackAccountConnected(
        { memberId, computerId: computer.id, account: { provider: login.provider } },
        'machine',
      )
      // The free trial's clock starts with the first AI account connected (src/trial.ts).
      void noteAiConnected(computer.workspaceId).catch((error: unknown) =>
        console.error(`trial: starting ${computer.workspaceId}'s clock failed`, error),
      )
    }
    if (login.loggedIn) await preferWorkingDefault(computer, memberId, login.provider)
  }
}

/**
 * A login found on the member's own computer becomes their default for its provider when their
 * default is not working (a sign-in that never got through, one signed out): threads then start
 * on what works. Nothing is removed: a row that looks unfinished may hold a login whose last word
 * was lost (its runner away as it ended), and only its member may sign it out.
 */
async function preferWorkingDefault(
  computer: { id: string },
  memberId: string,
  provider: 'claude_code' | 'codex' | 'antigravity',
) {
  const machine = await prisma.account.findFirst({
    where: { computerId: computer.id, memberId, provider, source: 'machine', status: 'ready' },
  })
  if (!machine || machine.isDefault) return
  const working = { in: ['ready', 'unverified', 'exhausted'] as AccountStatus[] }
  // Decided and applied together, under a lock on the member's provider, and only over a
  // default that does not work: a default they made meanwhile (Make default, a sign-in that
  // ended) stays.
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`default:${memberId}:${provider}`}, 0))`
    if (await tx.account.count({ where: { memberId, provider, isDefault: true, status: working } }))
      return
    await tx.account.updateMany({
      where: { memberId, provider, isDefault: true, status: { notIn: working.in } },
      data: { isDefault: false },
    })
    await tx.account.updateMany({
      where: { id: machine.id, status: 'ready' },
      data: { isDefault: true },
    })
  })
}

/**
 * An access ask for another teammate (`app.teammate`, `library.teammate`, or the teammates a
 * credential is for, `credential.teammates`: by id or name, as the teammate wrote it)
 * names it by id from the start, so the card and the grant always mean the same teammate, even
 * if one is renamed or two share a name: by its id, else the only one of that name. One no
 * teammate matches, or several do, stays as written, and granting it is refused.
 */
export async function withTeammateIds(
  session: { organizationId: string; workspaceId: string },
  events: SequencedEvent[],
): Promise<SequencedEvent[]> {
  if (!events.some((e) => e.event.type === 'ticket.opened')) return events
  const db = scoped(session)
  const resolve = async (ref: string) => {
    const byId = await db.teammate.findFirst({ where: { id: ref }, select: { id: true } })
    if (byId) return byId.id
    const named = await db.teammate.findMany({
      where: { name: { equals: ref.trim(), mode: 'insensitive' }, archivedAt: null },
      select: { id: true },
      take: 2,
    })
    return named.length === 1 ? named[0]!.id : ref
  }
  const out: SequencedEvent[] = []
  for (const e of events) {
    if (e.event.type !== 'ticket.opened') {
      out.push(e)
      continue
    }
    const asks = []
    for (const ask of e.event.asks)
      asks.push(
        ask.type === 'access' && ask.app?.teammate
          ? { ...ask, app: { ...ask.app, teammate: await resolve(ask.app.teammate) } }
          : ask.type === 'access' && ask.library?.teammate
            ? { ...ask, library: { ...ask.library, teammate: await resolve(ask.library.teammate) } }
            : ask.type === 'access' && ask.credential?.teammates?.length
              ? {
                  ...ask,
                  credential: {
                    ...ask.credential,
                    teammates: await Promise.all(ask.credential.teammates.map(resolve)),
                  },
                }
              : ask,
      )
    out.push({ ...e, event: { ...e.event, asks } })
  }
  return out
}

/**
 * Keep the ticket queue in step with the thread: the harness asking before a
 * built-in tool call is a ticket, closed when answered; a usage-limit pause is
 * closed when someone prompts the thread again.
 */
async function noteTickets(
  session: { id: string; organizationId: string; workspaceId: string; teammateId: string },
  events: SequencedEvent[],
) {
  const db = scoped(session)
  for (let i = 0; i < events.length; i++) {
    const { event } = events[i]!
    if (event.type === 'approval.requested') {
      // Connector writes already have their ticket; its id is the approval id.
      const exists = await db.ticket.count({ where: { id: event.approvalId } })
      if (exists || (await asked(session.id, 'approvalId', event.approvalId))) continue
      const teammate = await eventTeammate(session, event)
      const input = JSON.stringify(event.input ?? null)
      await db.ticket.create({
        data: {
          organizationId: session.organizationId,
          workspaceId: session.workspaceId,
          sessionId: session.id,
          type: 'approval',
          title: `${teammate?.name ?? 'Teammate'}: ${event.toolName}${describeInput(event.input)}`,
          payload: {
            source: 'harness',
            teammateId: teammate?.id ?? session.teammateId,
            approvalId: event.approvalId,
            toolName: event.toolName,
            input:
              input.length <= 4000 ? (event.input as Prisma.InputJsonValue) : input.slice(0, 4000),
          },
        },
      })
    } else if (event.type === 'approval.resolved') {
      await db.ticket.updateMany({
        where: {
          sessionId: session.id,
          status: 'open',
          payload: { path: ['approvalId'], equals: event.approvalId },
        },
        data: {
          status: event.approved ? 'approved' : 'denied',
          resolvedByMemberId: event.memberId,
          resolvedAt: new Date(event.at),
        },
      })
    } else if (event.type === 'question.asked') {
      if (await asked(session.id, 'questionId', event.questionId)) continue
      const teammate = await eventTeammate(session, event)
      const first = event.questions[0]?.question ?? 'a question'
      await db.ticket.create({
        data: {
          organizationId: session.organizationId,
          workspaceId: session.workspaceId,
          sessionId: session.id,
          type: 'question',
          title: `${teammate?.name ?? 'Teammate'} asks: ${first.length > 160 ? `${first.slice(0, 157)}...` : first}`,
          payload: {
            source: 'harness',
            teammateId: teammate?.id ?? session.teammateId,
            questionId: event.questionId,
            questions: event.questions as unknown as Prisma.InputJsonValue,
          },
        },
      })
    } else if (event.type === 'ticket.opened') {
      if (await asked(session.id, 'requestId', event.requestId)) continue
      const teammate = await eventTeammate(session, event)
      const title = event.title.length > 160 ? `${event.title.slice(0, 157)}...` : event.title
      await db.ticket.create({
        data: {
          organizationId: session.organizationId,
          workspaceId: session.workspaceId,
          sessionId: session.id,
          type: 'request',
          title: `${teammate?.name ?? 'Teammate'}: ${title}`,
          payload: {
            source: 'harness',
            teammateId: teammate?.id ?? session.teammateId,
            requestId: event.requestId,
            asks: event.asks as unknown as Prisma.InputJsonValue,
          },
        },
      })
    } else if (event.type === 'ticket.answered') {
      // One an answer is closing in the API (decide.ts claimTicket) is that answer's to close:
      // this may tell of another, older one, and closing it here would let the two mix. Only one
      // with no claim, or a claim left so long its answer is gone, closes here.
      const now = Date.now()
      await db.ticket.updateMany({
        where: {
          sessionId: session.id,
          status: 'open',
          payload: { path: ['requestId'], equals: event.requestId },
          OR: [{ resolvedAt: null }, { resolvedAt: { lt: new Date(now - TICKET_CLAIM_MS) } }],
        },
        data: {
          status: event.answer.action === 'declined' ? 'denied' : 'resolved',
          resolvedByMemberId: event.memberId,
          resolvedAt: new Date(event.at),
        },
      })
    } else if (event.type === 'question.answered') {
      await db.ticket.updateMany({
        where: {
          sessionId: session.id,
          status: 'open',
          payload: { path: ['questionId'], equals: event.questionId },
        },
        data: {
          status: 'resolved',
          resolvedByMemberId: event.memberId,
          resolvedAt: new Date(event.at),
        },
      })
    } else if (event.type === 'message.user') {
      await db.ticket.updateMany({
        where: { sessionId: session.id, status: 'open', type: 'usage_limit' },
        data: {
          status: 'resolved',
          resolvedByMemberId: event.memberId,
          resolvedAt: new Date(event.at),
        },
      })
    } else if (
      event.type === 'turn.started' &&
      !events.some(
        (later, j) => j > i && later.event.type === 'account.switched' && !later.event.toAccountId,
      )
    ) {
      // A resumed turn started running without immediately pausing again: close prior usage-limit tickets.
      await db.ticket.updateMany({
        where: { sessionId: session.id, status: 'open', type: 'usage_limit' },
        data: { status: 'resolved', resolvedAt: new Date(event.at) },
      })
    }
  }
}

/** The thread has a ticket for this ask already: its events are noted again (noteEvents). */
async function asked(
  sessionId: string,
  key: 'approvalId' | 'questionId' | 'requestId',
  id: string,
) {
  const tickets = await prisma.ticket.count({
    where: { sessionId, payload: { path: [key], equals: id } },
  })
  return tickets > 0
}

/** The teammate whose harness produced an event: one in the thread, else the starting one. */
async function eventTeammate(
  session: { id: string; workspaceId: string; teammateId: string },
  event: AgentEvent,
) {
  const seat = event.teammateId
    ? await prisma.threadTeammate.findFirst({
        where: { sessionId: session.id, teammateId: event.teammateId },
        include: { teammate: true },
      })
    : null
  return seat?.teammate ?? prisma.teammate.findUnique({ where: { id: session.teammateId } })
}

/** The part of a tool call a person needs to decide: the command, file or URL. */
function describeInput(input: unknown) {
  if (!input || typeof input !== 'object') return ''
  const i = input as Record<string, unknown>
  const value = [i.command, i.file_path, i.path, i.url, i.cmd].find((v) => typeof v === 'string')
  return typeof value === 'string'
    ? ` (${value.length > 120 ? `${value.slice(0, 117)}...` : value})`
    : ''
}
