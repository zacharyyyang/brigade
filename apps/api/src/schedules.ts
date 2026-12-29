// Schedules: a teammate prompted with the same instructions on a cron schedule.
// Every minute the API starts a fresh thread for each schedule that is due, on
// its owner's accounts. Members manage schedules from the dashboard; teammates
// set them up from a member's thread with their schedule tools.
import {
  cronProblem,
  Effort,
  type HarnessRun,
  modelLabel,
  nextRun,
  nextRuns,
  previousRun,
  scheduledRunMessage,
  type ApiToRunner,
  type RunnerToApi,
  type ScheduleOperation,
  isChiefOperation,
  isTriggerOperation,
  scheduleModelIds,
  scheduleRunOf,
  threadRun,
  harnessClosed,
  harnessOpen,
} from '@brigade/contracts'
import { HTTPException } from 'hono/http-exception'
import { handleAppCall } from './app-calls.js'
import { audit, type Actor } from './audit.js'
import { outcomeOf } from './board.js'
import { prisma, scoped, type Scope, type ScopedDb } from './db.js'
import { handleBoardCall, isBoardOperation } from './board-calls.js'
import { chatHeld, HOLD_MESSAGE } from './project-chat-hold.js'
import { handleChildCall, isChildOperation } from './children.js'
import { runsWaitingOnPerson } from './runs-waiting.js'
import { fileIdea } from './playbook-ideas.js'
import { handleStartedThreadCall, isStartedThreadOperation } from './started-threads.js'
import { onChiefsWord } from './chief-answers.js'
import { handleGoalCall, isGoalOperation } from './goals.js'
import { handleChiefCall } from './chief-pass.js'
import { handlePlaybookCall, isPlaybookInstallOperation } from './playbook-chat.js'
import { triageRun } from './playbook-autonomy.js'
import { beginRun, reportRun, settleRun } from './playbooks.js'
import { handleReviewCall, isReviewOperation } from './reviews.js'
import { handleTriggerCall } from './trigger-calls.js'
import { onDecided, type Live, type Resume } from './held-calls.js'
import { hubs, scheduleUpdated } from './hub.js'
import type { WorkspaceScope } from './scope.js'
import { featuresOfMember } from './features.js'
import {
  actingTeammate,
  loadThread,
  shownAccounts,
  takesThreadRun,
  tooOldForThreadRun,
} from './thread-spec.js'
import { projectWhere, usableProject } from './projects.js'
import { handleListCall, isListOperation } from './lists.js'
import { handleWakeup, isWakeupOperation } from './wakeups.js'
import { handleThemeCall, isThemeOperation } from './themes.js'
import { handleInitiativeCall, isInitiativeOperation, missionIdOfThread } from './initiatives.js'
import { completeThread, isDoneOperation } from './thread-done.js'
import { startThread } from './work.js'
import { noteMissedRun, OFFLINE, type LateRun } from './offline-runs.js'

/** A thread still `starting` after this is taken as lost (e.g. its queued prompt went with a restart). */
const STARTING_STALE_MS = 15 * 60_000

/**
 * A run waiting on a person (its ticket, question or approval still open, or a sub-thread's it
 * waits for: runsWaitingOnPerson) holds its routine's next firings back this long after it
 * started, at most; and only a firing that comes less than this long after the routine's
 * previous one, so a routine that runs daily or less often always starts its run, even right
 * after a Run now that waits. One that runs every half hour, asking a person for something only
 * they can give, opened the same ticket on each of its runs (22 in two days) and spent its
 * subscription on runs that could only ask again.
 */
export const WAITING_HOLDS_MS = 20 * 60 * 60_000

/** Whether this firing comes less than WAITING_HOLDS_MS after the routine's previous one. */
function firesOften(schedule: { cron: string; timezone: string }, dueAt: Date) {
  try {
    const before = previousRun(schedule.cron, schedule.timezone, dueAt)
    return !!before && dueAt.getTime() - before.getTime() < WAITING_HOLDS_MS
  } catch {
    return false
  }
}

type Runner = { organizationId: string; workspaceId: string; computerId: string }
type Schedule = NonNullable<Awaited<ReturnType<typeof findSchedule>>>
type Changes = {
  teammateId?: string
  title?: string
  instructions?: string
  cron?: string
  timezone?: string
  paused?: boolean
  projectId?: string | null
  /** null: back to the teammate's own model. */
  run?: HarnessRun | null
  /** null: back to the harness's default. */
  effort?: Effort | null
  /** Silent: its next runs start quiet (Schedule.quiet). */
  quiet?: boolean
}

const findSchedule = (db: ScopedDb, id: string) =>
  db.schedule.findFirst({ where: { id }, include: { teammate: true } })

/** How many of its latest runs a schedule shows, as dots on Routines. */
const RECENT_RUNS = 8

const LIST = {
  teammate: { select: { id: true, name: true, harness: true, archivedAt: true } },
  owner: { select: { id: true, user: { select: { name: true } } } },
  createdByTeammate: { select: { id: true, name: true } },
  project: { select: { id: true, name: true, icon: true, logo: true } },
  parentSession: { select: { id: true, title: true } },
  sessions: {
    orderBy: { createdAt: 'desc' as const },
    take: RECENT_RUNS,
    select: { id: true, status: true, report: true, createdAt: true },
  },
}

const view = ({ sessions, ...schedule }: Awaited<ReturnType<typeof listRows>>[number]) => {
  const last = sessions[0]
  return {
    ...schedule,
    lastRun: last ? { id: last.id, status: last.status, createdAt: last.createdAt } : null,
    /** Its latest runs, oldest first, with how each ended. */
    recentRuns: sessions
      .map((s) => ({ id: s.id, outcome: outcomeOf(s), createdAt: s.createdAt }))
      .reverse(),
  }
}

const listRows = (
  db: ScopedDb,
  where: { id?: string; projectId?: string | null; playbookInstallationId?: null } = {},
) => db.schedule.findMany({ where, include: LIST, orderBy: { createdAt: 'desc' }, take: 500 })

/** A playbook's schedules show in the playbook, not with the others. */
const ownRows = (db: ScopedDb, where: { projectId?: string | null }) =>
  listRows(db, { ...where, playbookInstallationId: null })

/** The next firing after now, or null when the expression never fires again. */
const upcoming = (cron: string, timezone: string) => nextRun(cron, timezone) ?? null

/** When it says so in its own timezone, e.g. "12 Oct 2026, 07:00". */
export const localTime = (date: Date, timezone: string) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)

/** `project`: a project's id, or "none". */
export async function listSchedules(db: ScopedDb, project?: string) {
  return (await ownRows(db, projectWhere(project))).map(view)
}

async function getSchedule(db: ScopedDb, id: string) {
  const [row] = await listRows(db, { id })
  if (!row) throw new HTTPException(404, { message: 'Schedule not found' })
  return view(row)
}

async function requireSchedule(db: ScopedDb, id: string) {
  const schedule = await findSchedule(db, id)
  if (!schedule) throw new HTTPException(404, { message: 'Schedule not found' })
  return schedule
}

/** A playbook's schedules change only through it, so an update can replace them cleanly. */
function notThePlaybooks(schedule: { playbookInstallationId: string | null }) {
  if (schedule.playbookInstallationId)
    throw new HTTPException(409, {
      message: 'This schedule belongs to a playbook: change it from the playbook, on Playbooks',
    })
}

async function requireTeammate(db: ScopedDb, id: string) {
  const teammate = await db.teammate.findFirst({ where: { id, archivedAt: null } })
  if (!teammate) throw new HTTPException(404, { message: 'Teammate not found or archived' })
  return teammate
}

// A missing override inherits the profile, including old Pi choices saved with subscription logins.
function piDefault(teammate: { harness: string; model: string | null }): HarnessRun | null {
  return teammate.harness === 'pi' ? { harness: 'pi', model: teammate.model } : null
}

/** Its owner, or an owner or admin of the workspace: pause, resume, run now, delete. */
function requireManager(scope: WorkspaceScope, schedule: { ownerMemberId: string }) {
  if (schedule.ownerMemberId !== scope.memberId && scope.role !== 'owner' && scope.role !== 'admin')
    throw new HTTPException(403, {
      message: "This schedule runs on another member's accounts; only they or an admin manage it",
    })
}

function checked(cron: string, timezone: string) {
  const problem = cronProblem(cron, timezone)
  if (problem) throw new HTTPException(400, { message: problem })
}

/**
 * Pi and Antigravity only where they are open to the member whose accounts the runs use, as for a
 * thread they start (POST /threads). Their account is looked for as each run starts.
 */
async function runOpen(memberId: string, workspaceId: string, run: HarnessRun | null | undefined) {
  if (run?.harness !== 'pi' && run?.harness !== 'antigravity') return
  const features = await featuresOfMember(memberId, workspaceId)
  if (!harnessOpen(features, run))
    throw new HTTPException(409, { message: harnessClosed(run, features) })
}

/** The model a schedule's runs start on, while its harness still lists it; null: the teammate's own. */
const scheduleRun = (schedule: { harness: string | null; model: string | null }) => {
  const own = { harness: 'claude_code', model: null } as const
  const run = threadRun(own, schedule)
  return run === own ? null : run
}

/** Its effort, while it is one Brigade knows; null: the harness's default. */
const scheduleEffort = (schedule: { effort: string | null }) =>
  Effort.nullable().catch(null).parse(schedule.effort)

async function changed(scope: Scope, actor: Actor, action: string, id: string, data?: object) {
  await audit({
    ...scope,
    actor,
    action,
    target: { type: 'schedule', id },
    ...(data ? { data: data as never } : {}),
  })
  void hubs.get(scope.workspaceId).broadcast(scheduleUpdated(id))
}

/** A new schedule, active at once, owned by the member whose accounts it runs on. */
export async function createSchedule(
  db: ScopedDb,
  scope: Scope,
  input: {
    teammateId: string
    title: string
    instructions: string
    cron: string
    timezone: string
    projectId?: string | null | undefined
    /** Its runs are children of this thread and report to it. */
    parentSessionId?: string | null
    /** The mission it is a routine of (docs/missions.md). */
    initiativeId?: string | null
    /** The model its runs start on; none: the teammate's own. */
    run?: HarnessRun | null | undefined
    /** How hard its runs think; none: the harness's default. */
    effort?: Effort | null | undefined
    /** Silent: its runs stay out of the sidebar until a person takes part or one needs a person. */
    quiet?: boolean | undefined
  },
  by: { memberId: string; teammateId?: string },
) {
  const teammate = await requireTeammate(db, input.teammateId)
  checked(input.cron, input.timezone)
  await runOpen(by.memberId, scope.workspaceId, input.run ?? piDefault(teammate))
  const projectId = await usableProject(db, input.projectId)
  const schedule = await db.schedule.create({
    data: {
      teammateId: input.teammateId,
      title: input.title,
      instructions: input.instructions,
      cron: input.cron,
      timezone: input.timezone,
      ownerMemberId: by.memberId,
      createdByTeammateId: by.teammateId ?? null,
      projectId: projectId ?? null,
      parentSessionId: input.parentSessionId ?? null,
      initiativeId: input.initiativeId ?? null,
      harness: input.run?.harness ?? null,
      model: input.run?.model ?? null,
      effort: input.effort ?? null,
      quiet: input.quiet ?? false,
      nextRunAt: upcoming(input.cron, input.timezone),
    } as never,
  })
  await changed(
    scope,
    by.teammateId ? { type: 'teammate', id: by.teammateId } : { type: 'member', id: by.memberId },
    'schedule.created',
    schedule.id,
  )
  return getSchedule(db, schedule.id)
}

/** Edits and pausing, from the dashboard or a teammate's tool; the caller checked who may. */
async function applyChanges(
  db: ScopedDb,
  scope: Scope,
  schedule: Schedule,
  changes: Changes,
  actor: Actor,
) {
  const teammate =
    changes.teammateId && changes.teammateId !== schedule.teammateId
      ? await requireTeammate(db, changes.teammateId)
      : schedule.teammate
  const cron = changes.cron ?? schedule.cron
  const timezone = changes.timezone ?? schedule.timezone
  const timing = cron !== schedule.cron || timezone !== schedule.timezone
  if (timing) checked(cron, timezone)
  // Always allow pausing, even if a saved selection is no longer available.
  if (changes.paused !== true || changes.run !== undefined || changes.teammateId) {
    const run = changes.run === undefined ? scheduleRun(schedule) : changes.run
    await runOpen(schedule.ownerMemberId, scope.workspaceId, run ?? piDefault(teammate))
  }
  // Reporting to a thread, it is in that thread's project: moving the thread moves it.
  if (
    schedule.parentSessionId &&
    changes.projectId !== undefined &&
    changes.projectId !== schedule.projectId
  )
    throw new HTTPException(409, {
      message:
        'This schedule reports to a thread and stays in its project. Move the thread instead.',
    })
  const projectId = schedule.parentSessionId
    ? undefined
    : await usableProject(db, changes.projectId)
  const paused = changes.paused ?? schedule.pausedAt !== null
  const resuming = schedule.pausedAt !== null && !paused
  await db.schedule.updateMany({
    where: { id: schedule.id },
    data: {
      ...(changes.teammateId ? { teammateId: changes.teammateId } : {}),
      ...(changes.title ? { title: changes.title } : {}),
      ...(changes.instructions ? { instructions: changes.instructions } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(changes.run !== undefined
        ? { harness: changes.run?.harness ?? null, model: changes.run?.model ?? null }
        : {}),
      ...(changes.effort !== undefined ? { effort: changes.effort } : {}),
      ...(changes.quiet !== undefined ? { quiet: changes.quiet } : {}),
      cron,
      timezone,
      ...(paused
        ? { pausedAt: schedule.pausedAt ?? new Date(), nextRunAt: null }
        : timing || resuming
          ? { pausedAt: null, nextRunAt: upcoming(cron, timezone) }
          : {}),
    },
  })
  const action =
    changes.paused === true && !schedule.pausedAt
      ? 'schedule.paused'
      : resuming
        ? 'schedule.resumed'
        : 'schedule.updated'
  await changed(scope, actor, action, schedule.id)
  return getSchedule(db, schedule.id)
}

/** Only the owner edits: the instructions run on their accounts. */
export async function updateSchedule(
  db: ScopedDb,
  scope: WorkspaceScope,
  id: string,
  changes: Omit<Changes, 'paused'>,
) {
  const schedule = await requireSchedule(db, id)
  notThePlaybooks(schedule)
  if (schedule.ownerMemberId !== scope.memberId)
    throw new HTTPException(403, {
      message: "This schedule runs on another member's accounts; only they can edit it",
    })
  return applyChanges(db, scope, schedule, changes, { type: 'member', id: scope.memberId })
}

export async function setPaused(db: ScopedDb, scope: WorkspaceScope, id: string, paused: boolean) {
  const schedule = await requireSchedule(db, id)
  notThePlaybooks(schedule)
  requireManager(scope, schedule)
  return applyChanges(db, scope, schedule, { paused }, { type: 'member', id: scope.memberId })
}

/** Run now: a run outside the schedule; the next firing stays where it was. */
export async function runNow(db: ScopedDb, scope: WorkspaceScope, id: string) {
  const schedule = await requireSchedule(db, id)
  requireManager(scope, schedule)
  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: 'schedule.run_now',
    target: { type: 'schedule', id },
  })
  // A person asks for it: it runs even while the previous run waits on them.
  const result = await fire(schedule, new Date(), { byPerson: true })
  if ('skipped' in result) throw new HTTPException(409, { message: result.skipped })
  if ('error' in result) throw new HTTPException(409, { message: result.error })
  return result
}

/** The schedule goes; its threads stay as plain threads. */
export async function deleteSchedule(db: ScopedDb, scope: WorkspaceScope, id: string) {
  const schedule = await requireSchedule(db, id)
  notThePlaybooks(schedule)
  requireManager(scope, schedule)
  await db.schedule.deleteMany({ where: { id } })
  await changed(scope, { type: 'member', id: scope.memberId }, 'schedule.deleted', id, {
    title: schedule.title,
  })
}

export type Firing = { threadId: string } | { skipped: string } | { error: string }

/**
 * Start one run: a fresh thread with the instructions, on the owner's accounts,
 * unless the previous run is still going, or waits on a person since less than
 * WAITING_HOLDS_MS (unless a person asks for this one: Run now). When it cannot
 * start, the owner gets a ticket (one open per schedule; for a computer that was off, one per
 * computer, offline-runs.ts) and the error stays on the schedule.
 */
export async function fire(
  schedule: Schedule,
  dueAt: Date,
  options: {
    byPerson?: boolean
    /**
     * A firing its computer missed, run once it is back (offline-runs.ts): its message says so.
     * With the connection it was caught up for (connectedSince), to catch up again on a newer one.
     */
    late?: LateRun
  } = {},
): Promise<Firing> {
  const scope: Scope = {
    organizationId: schedule.organizationId,
    workspaceId: schedule.workspaceId,
  }
  const db = scoped(scope)
  if (schedule.teammate.archivedAt) return { skipped: `${schedule.teammate.name} is archived` }

  const previous = await db.session.findFirst({
    where: { scheduleId: schedule.id },
    orderBy: { createdAt: 'desc' },
  })
  if (
    previous &&
    (previous.status === 'running' ||
      (previous.status === 'starting' &&
        Date.now() - previous.updatedAt.getTime() < STARTING_STALE_MS))
  )
    return { skipped: 'The previous run is still going' }
  // Not a playbook's: each of its firings takes the events that came since (a support inbox's
  // mail), which a run waiting on an approval leaves to the next; its runs a day bound it.
  if (
    previous &&
    !options.byPerson &&
    !schedule.playbookInstallationId &&
    Date.now() - previous.createdAt.getTime() < WAITING_HOLDS_MS &&
    firesOften(schedule, dueAt) &&
    (await runsWaitingOnPerson(db, [previous.id])).has(previous.id)
  )
    return { skipped: 'The previous run is waiting on a person' }

  const failed = async (message: string): Promise<Firing> => {
    await db.schedule.updateMany({ where: { id: schedule.id }, data: { lastError: message } })
    // Never silent: a ticket for the member whose accounts it runs on.
    const open = await db.ticket.count({
      where: {
        type: 'question',
        status: 'open',
        payload: { path: ['scheduleId'], equals: schedule.id },
      },
    })
    if (!open)
      await db.ticket.create({
        data: {
          type: 'question',
          title: `Schedule "${schedule.title}" could not start a run: ${message}`,
          payload: { scheduleId: schedule.id, memberId: schedule.ownerMemberId },
        } as never,
      })
    void hubs.get(scope.workspaceId).broadcast(scheduleUpdated(schedule.id))
    return { error: message }
  }

  // Its runs report to a thread: they run beside it, on its computer while it is online.
  const parent = schedule.parentSessionId
    ? await loadThread(db, schedule.parentSessionId).catch(() => null)
    : null
  // The parent's computer, or the workspace computer, or else the owner's own machine.
  const computer =
    (parent &&
    (parent.computer.kind === 'cloud' ||
      (await hubs.get(parent.computer.workspaceId).isOnline(parent.computer.id)))
      ? parent.computer
      : null) ??
    (await db.computer.findFirst({ where: { kind: 'cloud', status: { not: 'destroyed' } } })) ??
    (await db.computer.findFirst({
      where: { kind: 'member_machine', memberId: schedule.ownerMemberId },
      orderBy: { updatedAt: 'desc' },
    }))
  if (!computer) return failed('the workspace has no computer')

  // Its own model, where the harness is still open to its owner and the computer's runner runs a
  // thread's own model (THREAD_RUN_PROTOCOL): an older one would run the teammate's own.
  const ownRun = scheduleRun(schedule)
  try {
    await runOpen(schedule.ownerMemberId, scope.workspaceId, ownRun)
    if (ownRun && !(await takesThreadRun(scope.workspaceId, computer.id)))
      throw tooOldForThreadRun()
  } catch (error) {
    if (error instanceof HTTPException) return failed(error.message)
    throw error
  }

  // A playbook's schedule: each firing a run, within its runs a day.
  const run = schedule.playbookInstallationId
    ? await beginRun(db, schedule.playbookInstallationId)
    : null
  if (run && 'skipped' in run) return { skipped: run.skipped }
  if (run && 'limit' in run) {
    await db.schedule.updateMany({ where: { id: schedule.id }, data: { lastError: run.limit } })
    void hubs.get(scope.workspaceId).broadcast(scheduleUpdated(schedule.id))
    return { error: run.limit }
  }
  const runId = run?.runId

  const text = scheduledRunMessage({
    title: schedule.title,
    due: options.late
      ? `${localTime(dueAt, schedule.timezone)}, run late: its computer was off then`
      : localTime(dueAt, schedule.timezone),
    timezone: schedule.timezone,
    ...(parent ? { parentTitle: parent.title } : {}),
    instructions: schedule.instructions,
  })
  try {
    const { thread, outcome } = await startThread(db, scope, {
      teammate: schedule.teammate,
      computer,
      memberId: schedule.ownerMemberId,
      title: `${schedule.title} · ${localTime(dueAt, schedule.timezone)}`,
      text,
      origin: {
        kind: 'schedule',
        scheduleId: schedule.id,
        ...(parent ? { parent, parentTeammateId: schedule.teammateId } : {}),
      },
      // A run reporting to a thread is in that thread's project, wherever it has moved.
      projectId: parent ? parent.projectId : schedule.projectId,
      run: ownRun,
      effort: scheduleEffort(schedule),
      // Silent: out of the sidebar, Today and notifications until a person takes part or it
      // needs one (Session.quiet). A run reporting to a thread is out of them already, as a child.
      ...(schedule.quiet && !parent ? { quiet: true } : {}),
      ...(runId ? { playbookRunId: runId } : {}),
    })
    if (runId) await settleRun(db, runId, outcome === 'offline' ? null : thread.id)
    // Its owner's ticket for that computer names it, and it runs once the computer is back.
    if (outcome === 'offline') {
      await noteMissedRun(schedule, computer, dueAt, { late: options.late })
      void hubs.get(scope.workspaceId).broadcast(scheduleUpdated(schedule.id))
      return { error: OFFLINE }
    }
    // It ran: its error goes, and a missed firing waiting for its computer has nothing to catch up.
    await db.schedule.updateMany({
      where: { id: schedule.id, OR: [{ lastError: { not: null } }, { missedAt: { not: null } }] },
      data: { lastError: null, missedAt: null, missedComputerId: null },
    })
    void hubs.get(scope.workspaceId).broadcast(scheduleUpdated(schedule.id))
    return { threadId: thread.id }
  } catch (error) {
    if (runId) await settleRun(db, runId, null)
    if (error instanceof HTTPException) return failed(error.message)
    throw error
  }
}

/**
 * A due firing's claim (fireDueSchedules): moves nextRunAt off the due value it was read with, 0
 * when another run moved it first. This firing runs the routine anyway: a catch-up of an earlier
 * one its computer missed is dropped in the same write, so the two never start together
 * (offline-runs.ts).
 */
export async function claimFiring(schedule: Pick<Schedule, 'id' | 'nextRunAt'>, next: Date | null) {
  const { count } = await prisma.schedule.updateMany({
    where: { id: schedule.id, nextRunAt: schedule.nextRunAt },
    data: { nextRunAt: next, missedAt: null, missedComputerId: null },
  })
  return count
}

/** Workspaces with a schedule due now (src/jobs.ts). */
export async function dueSchedules(now = new Date()) {
  const rows = await prisma.schedule.findMany({
    where: { pausedAt: null, nextRunAt: { lte: now } },
    distinct: ['workspaceId'],
    select: { workspaceId: true },
  })
  return rows.map((r) => r.workspaceId)
}

/**
 * Fire every schedule that is due, of one workspace or all. Moving nextRunAt is the claim: only
 * the run that moves it off the due value fires, so a firing never starts twice, even with two
 * runs at once. The next firing is counted from now, so missed ones (downtime) collapse into one.
 * Each minute, at its start, so a 07:00 run starts at 07:00 (src/jobs.ts).
 */
export async function fireDueSchedules(workspaceId?: string) {
  const now = new Date()
  const due = await prisma.schedule.findMany({
    where: { pausedAt: null, nextRunAt: { lte: now }, ...(workspaceId ? { workspaceId } : {}) },
    orderBy: { nextRunAt: 'asc' },
    take: 100,
    include: { teammate: true },
  })
  for (const schedule of due) {
    let next: Date | null = null
    try {
      next = upcoming(schedule.cron, schedule.timezone)
    } catch (error) {
      console.error(`schedule ${schedule.id}: bad cron, it stops`, error)
    }
    const count = await claimFiring(schedule, next)
    if (!count) continue
    const result = await fire(schedule, schedule.nextRunAt!).catch((error: unknown) => {
      console.error(`schedule ${schedule.id}: could not fire`, error)
      return null
    })
    if (result && 'skipped' in result)
      console.log(`schedule ${schedule.id}: skipped, ${result.skipped}`)
  }
}

/** A member's timezone, as far as Brigade knows: their latest schedule's, else UTC. */
export async function memberTimezone(db: ScopedDb, memberId: string) {
  const latest = await db.schedule.findFirst({
    where: { ownerMemberId: memberId },
    orderBy: { createdAt: 'desc' },
    select: { timezone: true },
  })
  return latest?.timezone ?? 'UTC'
}

/** What a teammate is told about a schedule. */
const brief = (s: {
  id: string
  title: string
  cron: string
  timezone: string
  pausedAt: Date | null
  harness: string | null
  model: string | null
  effort: string | null
  quiet: boolean
}) => ({
  scheduleId: s.id,
  title: s.title,
  cron: s.cron,
  timezone: s.timezone,
  paused: s.pausedAt !== null,
  // Its runs stay out of the sidebar until a person takes part or one needs a person.
  quiet: s.quiet,
  // Its runs' own model and effort; unset: the teammate's own model, the harness's default effort.
  ...(scheduleRun(s)
    ? { model: s.model, modelName: modelLabel(scheduleRun(s)!.harness, s.model) }
    : {}),
  ...(scheduleEffort(s) ? { effort: s.effort } : {}),
  nextRuns: s.pausedAt ? [] : nextRuns(s.cron, s.timezone, 3).map((d) => localTime(d, s.timezone)),
})

/** The model a teammate's tool names by its id alone (scheduleRunOf), or why none runs it. */
export function toolRun(harness: string, model: string): HarnessRun | { error: string } {
  const run = scheduleRunOf(harness as HarnessRun['harness'], model)
  return (
    run ?? {
      error: `No harness runs a model called "${model}". The models: ${scheduleModelIds().join(', ')}.`,
    }
  )
}

/** Why a thread several people ask in sets up no schedule. */
const SEVERAL_CREATE =
  "Several people ask in this thread, and a schedule's runs follow its instructions on the accounts of the " +
  'member who started this thread: a person sets one up with you in a thread of their own.'

/** Why it lists and changes none. */
const SEVERAL_LIST =
  "Several people ask in this thread, and each schedule runs on its owner's accounts: a person sees and " +
  'changes theirs with you in a thread of their own, or on the Routines page.'

/**
 * A teammate's schedule tools, from a thread a member started on this runner's
 * computer. Its schedules run on that member's accounts, so only theirs are made, listed
 * and changed there; and none in a thread several people ask in (shownAccounts, as the
 * trigger tools), where another member would set up or steer work on the starter's accounts.
 */
export async function handleScheduleCall(
  runner: Runner,
  call: Extract<RunnerToApi, { type: 'schedule.call' }>,
  reply: (message: ApiToRunner) => void,
  options: { live?: Live; resume?: Resume } = {},
) {
  const scope: Scope = { organizationId: runner.organizationId, workspaceId: runner.workspaceId }
  const db = scoped(scope)
  const done = (output: unknown) =>
    reply({ type: 'connector.result', callId: call.callId, ok: true, output })
  const fail = (error: string) =>
    reply({ type: 'connector.result', callId: call.callId, ok: false, error })

  const session = await db.session.findFirst({
    where: { id: call.sessionId, computerId: runner.computerId },
  })
  if (!session) return fail('Unknown thread')
  const teammate = await actingTeammate(db, session, call.teammateId)
  if (!teammate) return fail('That teammate is not in this thread')
  const op: ScheduleOperation = call.operation
  // A turn may have waited on a runner for a slot, recovery or a retry.
  if (op.name === 'project_turn') {
    if (!session.chatOfProjectId) return fail('This is not a project chat.')
    if (session.chatPause || (await chatHeld(scope.workspaceId, session.startedByMemberId)))
      return done({ allowed: false })
    if (op.projectInputId) {
      // A retry command can outlive its runner's acknowledgement. A replacement
      // runner must not present an approval or answer a second time.
      const received = await db.sessionEvent.findFirst({
        where: {
          sessionId: session.id,
          OR: [
            { type: 'turn.started', data: { path: ['projectInputId'], equals: op.projectInputId } },
            {
              type: 'raw',
              AND: [
                { data: { path: ['source'], equals: 'project.approval.redundant' } },
                { data: { path: ['value'], equals: op.projectInputId } },
              ],
            },
          ],
        },
        select: { seq: true },
      })
      if (received) return done({ consumed: true })
    }
    if (!op.recovering) return done({ allowed: true })
    // A restart forgets the local turn. Only a confirmed automatic prompt can be quiet.
    const last = await db.sessionEvent.findFirst({
      where: {
        sessionId: session.id,
        type: { in: ['message.user', 'question.answered', 'ticket.answered', 'approval.resolved'] },
      },
      orderBy: { seq: 'desc' },
      select: { type: true, data: true },
    })
    return done({
      allowed: true,
      news:
        last?.type === 'message.user' &&
        (last.data as { memberId?: string | null } | null)?.memberId === null,
    })
  }
  if (
    session.chatOfProjectId &&
    (session.chatPause || (await chatHeld(scope.workspaceId, session.startedByMemberId)))
  )
    return fail(session.chatPause ? 'The project chat is paused.' : HOLD_MESSAGE)
  if (session.chatOfProjectId && op.name === 'start_thread')
    return fail('Use start_child so the work belongs to this project chat.')
  // Lists' items too (docs/lists.md), within the library access of the teammate.
  if (isListOperation(op)) {
    const output = await handleListCall(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // Wake-ups come with the schedule tools; they check the thread themselves.
  if (isWakeupOperation(op)) {
    const output = await handleWakeup(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // So do child threads; a child reports with them.
  if (isChildOperation(op)) {
    const output = await handleChildCall(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And threads it starts at the top, for itself or another teammate, and writes in later.
  if (isStartedThreadOperation(op)) {
    const output = await handleStartedThreadCall(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And a review of a pull request this thread opened.
  if (isReviewOperation(op)) {
    const output = await handleReviewCall(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And Chief's calls (src/chief-pass.ts): its daily pass for a person, and their rules.
  if (isChiefOperation(op)) {
    const output = await handleChiefCall(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And missions (docs/missions.md): actions planned, outputs and numbers recorded.
  if (isInitiativeOperation(op)) {
    const output = await handleInitiativeCall(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And themes (docs/themes.md): the starter's own look for the dashboard.
  if (isThemeOperation(op)) {
    const output = await handleThemeCall(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And goals (docs/goals.md): a contract proposed, where one stands, and its summary.
  if (isGoalOperation(op)) {
    const output = await handleGoalCall(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And declaring the work asked here delivered (docs/board.md), refused while anything is open.
  if (isDoneOperation(op)) {
    const output = await completeThread(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And a playbook run's case, once its event is sorted, and its report.
  if (op.name === 'playbook_triage') {
    const output = await triageRun(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  if (op.name === 'playbook_report') {
    const output = await reportRun(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And an idea a live run keeps for the team, in the playbook's ideas list.
  if (op.name === 'file_idea') {
    const output = await fileIdea(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And installing a playbook from the chat.
  if (isPlaybookInstallOperation(op)) {
    const output = await handlePlaybookCall(db, scope, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And triggers, which wait for an admin's approval: the call says so while it waits.
  if (isTriggerOperation(op)) {
    const answer = await handleTriggerCall(db, scope, session, teammate, op, {
      callId: call.callId,
      request: { sessionId: call.sessionId, teammateId: call.teammateId, operation: op },
      reply,
      ...(options.live ? { live: options.live } : {}),
      ...(options.resume ? { resume: options.resume } : {}),
    })
    // Held for an admin's decision: the result comes once they decide (src/held-calls.ts).
    if ('held' in answer) return
    const { decision: made, ...result } = answer
    // With the decision, for the thread to show it on the approval: also when a check made again
    // once a person decided refuses the call (another member asked in the thread meanwhile).
    const decided = options.resume?.decision
    const decision =
      made ??
      (decided && {
        ticketId: decided.ticketId,
        approved: decided.approved,
        memberId: decided.memberId,
      })
    return reply({
      type: 'connector.result',
      callId: call.callId,
      ...('error' in result
        ? { ok: false, error: result.error }
        : { ok: true, output: result.output }),
      ...(decision ? { decision } : {}),
    })
  }
  // And the Board (docs/board.md, Read by teammates): what moves across the workspace, read only.
  if (isBoardOperation(op)) {
    const output = await handleBoardCall(db, session, teammate, op)
    return 'error' in output ? fail(output.error) : done(output)
  }
  // And the Apps it can use, ask for or have connected; a playbook's run has only its own.
  if (op.name === 'list_apps') {
    const answer = await handleAppCall(db, session, teammate, op)
    return 'error' in answer ? fail(answer.error) : done(answer.output)
  }
  // A playbook's run, its children included: a schedule's runs would be threads outside it.
  if (session.playbookRunId)
    return fail("A playbook's run sets up no schedule. Just do the work here.")
  if (session.origin !== 'member')
    return fail('Schedules are set up only from a thread a person started. Just do the work here.')
  // A routine set up on Chief's word would act later with nobody asked (src/chief-answers.ts).
  if ((op.name === 'create' || op.name === 'update') && onChiefsWord(session))
    return fail(
      "You act on Chief's answer, not the person's: a routine waits for them. Ask them first, in your reply or with a ticket.",
    )
  const actor: Actor = { type: 'teammate', id: teammate.id }
  // Whose schedules the thread works on: its starter's while nobody else asks in it; nobody's once
  // another member does, as a schedule's runs follow its instructions on its owner's accounts.
  const { person } = await shownAccounts(db, session)

  try {
    if (op.name === 'create') {
      if (!person) return fail(SEVERAL_CREATE)
      const timezone = op.timezone ?? (await memberTimezone(db, person))
      const problem = cronProblem(op.cron, timezone)
      if (problem) return fail(problem)
      const run = op.model ? toolRun(teammate.harness, op.model) : null
      if (run && 'error' in run) return fail(run.error)
      const schedule = await createSchedule(
        db,
        scope,
        {
          teammateId: teammate.id,
          title: op.title,
          instructions: op.instructions,
          cron: op.cron,
          timezone,
          // A schedule made in a project's thread runs there.
          projectId: session.projectId,
          // Its runs report to this thread, unless asked to stand alone.
          parentSessionId: op.attachToThread === false ? null : session.id,
          // Made in a mission's thread, it is the mission's routine (docs/missions.md).
          initiativeId: await missionIdOfThread(db, session.id),
          run,
          effort: op.effort ?? null,
          quiet: op.quiet ?? false,
        },
        // Owned by the thread's starter: they asked, and its runs spend their accounts.
        { memberId: person, teammateId: teammate.id },
      )
      return done({
        ...brief(schedule),
        note:
          (op.attachToThread === false
            ? 'The schedule is active. Each run starts a fresh thread with the instructions as its first message. '
            : 'The schedule is active. Each run is a child thread of this one, with a fresh context and the ' +
              'instructions as its first message: it wakes you here only when it reports something or fails. ') +
          'Tell the person in one line when it runs (in words, with the timezone) and the next run.' +
          (op.timezone ? '' : ` No timezone was given, so it uses ${timezone}; say so.`),
      })
    }

    // Only those on the accounts of the person in this thread: not another member's, with their
    // instructions. A playbook's schedules are the playbook's to change.
    const theirs = person
      ? { teammateId: teammate.id, ownerMemberId: person, playbookInstallationId: null }
      : null
    if (op.name === 'list') {
      const schedules = theirs
        ? await db.schedule.findMany({ where: theirs, orderBy: { createdAt: 'desc' }, take: 100 })
        : []
      return done({ ...(person ? {} : { note: SEVERAL_LIST }), schedules: schedules.map(brief) })
    }

    if (!theirs) return fail(SEVERAL_LIST)
    // Another member's reads as no schedule at all: the thread learns nothing of it.
    const schedule = await db.schedule.findFirst({ where: { ...theirs, id: op.scheduleId } })
    if (!schedule) return fail('No schedule of yours has that id; list_schedules shows them')
    const { scheduleId: _, name: __, model, ...changes } = op
    const run = typeof model === 'string' ? toolRun(teammate.harness, model) : model
    if (run && 'error' in run) return fail(run.error)
    const updated = await applyChanges(
      db,
      scope,
      { ...schedule, teammate },
      { ...changes, ...(run !== undefined ? { run } : {}) },
      actor,
    )
    return done(brief(updated))
  } catch (error) {
    if (error instanceof HTTPException) return fail(error.message)
    throw error
  }
}

/** A trigger an admin decided on, made after any restart: the call as the runner sent it. */
onDecided('trigger', (runner, request, reply, resume) =>
  handleScheduleCall(
    runner,
    { ...request, type: 'schedule.call' } as Extract<RunnerToApi, { type: 'schedule.call' }>,
    reply,
    { resume },
  ),
)
