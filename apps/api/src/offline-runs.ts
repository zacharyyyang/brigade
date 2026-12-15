// Routines that could not start because their computer was off (schedules.ts, fire). Their owner
// gets one ticket a computer, not one a routine: what did not run and when, that it runs once the
// computer is back, and, where Brigade Cloud is sold, that Cloud keeps routines running while it
// is off. What runs later is kept on each routine (missedAt, missedComputerId), never only on the
// ticket, which just shows it: dismissing the ticket changes nothing. When the computer's runner
// says hello again (hub/runner-messages.ts), each routine it missed runs once, however many
// firings it missed, and the ticket closes once none of its routines waits any more.
import { billingEnabled } from './billing.js'
import { cloudAvailable } from './cloud.js'
import { prisma, scoped, type Scope } from './db.js'
import type { Schedule, Teammate } from './generated/prisma/client.js'
import { hubs } from './hub.js'
import { fire, localTime } from './schedules.js'

/** A firing's error when its computer was off: the schedule's lastError, as before. */
export const OFFLINE = 'the computer is offline'

/** A routine that did not run, as its ticket keeps it: its latest missed firing. */
export type MissedRun = { scheduleId: string; title: string; dueAt: string; due: string }

/** The ticket's payload: whose, which computer, what it missed (docs/automations.md). */
export type OfflineRunsPayload = {
  memberId: string
  /** Each routine it names, so Needs you shows the ticket rather than each routine (failed.ts). */
  scheduleIds: string[]
  offlineRuns: { computerId: string; missed: MissedRun[]; cloudOffer: boolean }
}

/** A catch-up's run: the connection (connectedSince) it was caught up for. */
export type LateRun = { connectedSince: number | null }

type Computer = { id: string; name: string; kind: string; memberId: string | null }

/** What its owner calls the computer: "your Mac" for their own, else its name. */
async function computerWord(computer: Computer, ownerMemberId: string) {
  if (computer.kind !== 'member_machine' || computer.memberId !== ownerMemberId)
    return computer.name
  const runner = await prisma.runner.findFirst({
    where: { computerId: computer.id },
    orderBy: { lastSeenAt: 'desc' },
    select: { platform: true },
  })
  const platform = runner?.platform ?? ''
  if (platform.startsWith('darwin')) return 'your Mac'
  if (platform.startsWith('win32')) return 'your PC'
  return 'your computer'
}

/** The ticket's title: one routine by name and time, several by number. */
export function offlineTitle(missed: MissedRun[], computer: string) {
  if (missed.length === 1)
    return `“${missed[0]!.title}” didn't run at ${missed[0]!.due}: ${computer} was off`
  return `${missed.length} routines didn't run: ${computer} was off`
}

/** Lock on a computer's missed runs for one owner: notes and the ticket's closing take turns. */
const lockKey = (computerId: string, memberId: string) => `offline-runs:${computerId}:${memberId}`

type Tx = { $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<number> }
const lock = (tx: Tx, computerId: string, memberId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(computerId, memberId)}, 0))`

/** The owner's open ticket for that computer, if any. */
const openTicketWhere = (workspaceId: string, computerId: string, memberId: string) => ({
  workspaceId,
  type: 'question' as const,
  status: 'open' as const,
  AND: [
    { payload: { path: ['offlineRuns', 'computerId'], equals: computerId } },
    { payload: { path: ['memberId'], equals: memberId } },
  ],
})

/**
 * A firing that found its computer off: the schedule keeps the error and what to run once the
 * computer is back, and its owner's ticket for that computer names the routine, with this firing's
 * time (a routine named already keeps one line, its latest). A routine's own ticket from before,
 * for the same reason, closes: this one says it. Under a lock on the computer and owner: firings
 * at the same minute make one ticket. Back already (its hello came while this firing was on its
 * way), the computer catches it up at once rather than at its next hello. A catch-up's own run
 * that missed is caught up again only on a newer connection than the one it ran for: a hello that
 * came while it was on its way found nothing to run; the same one would loop.
 */
export async function noteMissedRun(
  schedule: Pick<
    Schedule,
    'id' | 'title' | 'timezone' | 'ownerMemberId' | 'organizationId' | 'workspaceId'
  >,
  computer: Computer,
  dueAt: Date,
  options: { late?: LateRun } = {},
) {
  const scope: Scope = {
    organizationId: schedule.organizationId,
    workspaceId: schedule.workspaceId,
  }
  const word = await computerWord(computer, schedule.ownerMemberId)
  const line: MissedRun = {
    scheduleId: schedule.id,
    title: schedule.title,
    dueAt: dueAt.toISOString(),
    due: localTime(dueAt, schedule.timezone),
  }
  await prisma.$transaction(async (tx) => {
    await lock(tx, computer.id, schedule.ownerMemberId)
    await tx.schedule.updateMany({
      where: { id: schedule.id, workspaceId: scope.workspaceId },
      data: { lastError: OFFLINE, missedAt: dueAt, missedComputerId: computer.id },
    })
    await tx.ticket.updateMany({
      where: {
        workspaceId: scope.workspaceId,
        type: 'question',
        status: 'open',
        title: { endsWith: OFFLINE },
        payload: { path: ['scheduleId'], equals: schedule.id },
      },
      data: { status: 'resolved', resolvedAt: new Date() },
    })
    const open = await tx.ticket.findFirst({
      where: openTicketWhere(scope.workspaceId, computer.id, schedule.ownerMemberId),
    })
    const before = (open?.payload as OfflineRunsPayload | undefined)?.offlineRuns.missed ?? []
    const missed = [...before.filter((m) => m.scheduleId !== schedule.id), line]
    const payload: OfflineRunsPayload = {
      memberId: schedule.ownerMemberId,
      scheduleIds: missed.map((m) => m.scheduleId),
      offlineRuns: {
        computerId: computer.id,
        missed,
        // Sold here and not had (else the run would have gone to the cloud computer).
        cloudOffer: billingEnabled() && cloudAvailable(),
      },
    }
    const title = offlineTitle(missed, word)
    if (open) await tx.ticket.update({ where: { id: open.id }, data: { title, payload } })
    else await tx.ticket.create({ data: { ...scope, type: 'question', title, payload } })
  })
  const hub = hubs.get(scope.workspaceId)
  hub.notifyList('tickets.updated')
  if (await backSince(computer.id, scope.workspaceId, options.late))
    void catchUpMissed(scope, computer.id).catch((error: unknown) =>
      console.error(`catching up on ${computer.id} failed`, error),
    )
}

/** Whether the computer is back and a catch-up should run now: for a late run, on a newer connection. */
async function backSince(computerId: string, workspaceId: string, late: LateRun | undefined) {
  const hub = hubs.get(workspaceId)
  if (!late) return hub.isOnline(computerId)
  // One restarting counts as connected as of each moment asked: not a newer connection.
  const [since, restarting] = await Promise.all([
    hub.connectedSince(computerId),
    hub.isRestarting(computerId),
  ])
  return !restarting && since !== null && since !== late.connectedSince
}

/** Within this of its next firing, a routine is not caught up: that firing runs it anyway. */
export const NEXT_FIRING_COVERS_MS = 5 * 60_000

/**
 * The computer is back (its runner's hello): each routine whose firing it missed runs once, now.
 * Each is claimed on its own row (missedAt and missedComputerId cleared where they still are), so
 * two hellos at once never run it twice, whatever its ticket says or whether it was dismissed. Not
 * one paused, nor one whose next firing is due within NEXT_FIRING_COVERS_MS (or overdue, being
 * fired now): that firing runs it, and its claim (claimFiring) drops the catch-up in the same
 * write, so the two never start together. A run that cannot start makes its ticket again (fire),
 * and is caught up again at once only on a newer connection (backSince); its lastError stays until
 * a run starts, so a lost one waits in Needs you with Run now. Then each owner's ticket for the computer closes, once none of its routines waits.
 */
export async function catchUpMissed(scope: Scope, computerId: string) {
  const late: LateRun = {
    connectedSince: await hubs.get(scope.workspaceId).connectedSince(computerId),
  }
  const waiting = await prisma.schedule.findMany({
    where: { workspaceId: scope.workspaceId, missedComputerId: computerId },
    include: { teammate: true },
  })
  const started: string[] = []
  const owners = new Set<string>()
  for (const schedule of waiting) {
    owners.add(schedule.ownerMemberId)
    const covered = new Date(Date.now() + NEXT_FIRING_COVERS_MS)
    const claimed = await prisma.schedule.updateMany({
      where: {
        id: schedule.id,
        missedComputerId: computerId,
        missedAt: schedule.missedAt,
        // As read: a firing that moved it since (fireDueSchedules) dropped the catch-up already.
        nextRunAt: schedule.nextRunAt,
        pausedAt: schedule.pausedAt,
      },
      data: { missedAt: null, missedComputerId: null },
    })
    if (!claimed.count) continue
    const runsLater =
      !schedule.pausedAt && (schedule.nextRunAt === null || schedule.nextRunAt > covered)
    if (!runsLater || !schedule.missedAt) continue
    const result = await fire(schedule as Schedule & { teammate: Teammate }, schedule.missedAt, {
      late,
    }).catch((error: unknown) => {
      console.error(`schedule ${schedule.id}: could not catch up`, error)
      return null
    })
    if (result && 'threadId' in result) started.push(result.threadId)
  }
  // Also owners whose routines all ran meanwhile: their ticket has nothing left to say.
  const tickets = await prisma.ticket.findMany({
    where: {
      workspaceId: scope.workspaceId,
      type: 'question',
      status: 'open',
      payload: { path: ['offlineRuns', 'computerId'], equals: computerId },
    },
    select: { payload: true },
  })
  for (const t of tickets) owners.add((t.payload as OfflineRunsPayload).memberId)
  for (const memberId of owners) await closeIfCaughtUp(scope, computerId, memberId)
  return started
}

/**
 * The owner's ticket for the computer closes once none of the routines it names waits for that
 * computer any more: under the notes' lock, so a firing noted meanwhile keeps it open.
 */
async function closeIfCaughtUp(scope: Scope, computerId: string, memberId: string) {
  const closed = await prisma.$transaction(async (tx) => {
    await lock(tx, computerId, memberId)
    const open = await tx.ticket.findFirst({
      where: openTicketWhere(scope.workspaceId, computerId, memberId),
    })
    if (!open) return false
    const waiting = await tx.schedule.count({
      where: {
        workspaceId: scope.workspaceId,
        missedComputerId: computerId,
        id: { in: (open.payload as OfflineRunsPayload).scheduleIds },
      },
    })
    if (waiting) return false
    await tx.ticket.update({
      where: { id: open.id },
      data: { status: 'resolved', resolvedAt: new Date() },
    })
    return true
  })
  if (closed) hubs.get(scope.workspaceId).notifyList('tickets.updated')
}
