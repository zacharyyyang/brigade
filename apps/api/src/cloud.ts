// The workspace cloud computer: created with the workspace, stopped when idle,
// resumed on demand. Provider details stay inside @brigade/providers. What coordinates one
// computer (its making, its start, its idle stop) runs in its workspace's hub (src/hub/), which
// keeps that state: functions marked "In the hub" are reached through hubs.get(workspaceId).
import { randomUUID } from 'node:crypto'
import { DesktopNotReady, providerFromEnv, type ComputerRef } from '@brigade/providers'
import { HTTPException } from 'hono/http-exception'
import { audit } from './audit.js'
import { billingEnabled, cloudAccess, cloudEntitled, requireCloudPlan } from './billing.js'
import { defaults, env } from './config.js'
import { Prisma, prisma } from './db.js'
import { BEING_DELETED, beingDeleted, refuseWhileDeleting } from './deletion-fence.js'
import { captureError, markTracked } from './error-tracking.js'
import type { Computer } from './generated/prisma/client.js'
import { hubs } from './hub.js'
import { currentHub } from './hub/context.js'
import {
  bootstrapScript,
  diskBeforeStopScript,
  GIVE_HOMES_BACK,
  reinstallScript,
  SETUP_SHA,
  setupScript,
  startRunnerScript,
  SWAP_BACK,
} from './cloud-bootstrap.js'
import { restored } from './cloud-restore.js'
import {
  AUTOMATIC_REPLACEMENT,
  backupComputer,
  openReplacement,
  replaceAutomatically,
} from './cloud-replace.js'
import { forgetThread, throughGateway } from './preview-gateway.js'
import { issueLinkCode } from './link-codes.js'
import { runnerBundle } from './routes/runner-install.js'
import { noteFailure } from './ops/failures.js'
import {
  AUTO_REPLACE_BURST,
  AUTO_REPLACE_BURST_MS,
  AUTO_REPLACE_LIMIT,
  AUTO_REPLACE_WINDOW_MS,
  awayFor,
  RECOVER_AFTER_MS,
  RECOVER_LIMIT,
  recoveryStep,
} from './runner-away.js'
import { beginRun, computerSize, runMade, runStarted, runStopped } from './vm-costs.js'

const provider = providerFromEnv(process.env)

/** The previews' own site, in front of the provider's addresses (src/preview-gateway.ts). */
const gateway =
  env.PREVIEW_GATEWAY_URL && env.PREVIEW_GATEWAY_SECRET
    ? { url: env.PREVIEW_GATEWAY_URL, secret: env.PREVIEW_GATEWAY_SECRET }
    : null

export const cloudAvailable = () => provider !== null

/** What the running hub keeps of its cloud computers: each map by computer id. */
const state = () =>
  currentHub().local('cloud', () => ({
    /** Computers this hub is making: one making at a time for each. */
    provisioning: new Set<string>(),
    /** Checks under way to bring them up: see ensureRunning. */
    bringing: new Map<string, Promise<void>>(),
    /** The setup last tried, so a failing one is not retried on every connect. */
    setupTried: new Map<string, string>(),
    /** The restore whose homes were given back. */
    homesGivenBack: new Map<string, string>(),
    /** Restores awaited: whether a hello came meanwhile (a new resume, say). */
    awaitingRestore: new Map<string, { again: boolean }>(),
    /** Runners from before self-update, by the bundle they were last reinstalled from. */
    reinstalled: new Map<string, string>(),
    /** When each was last kept alive with its provider. */
    keptAlive: new Map<string, number>(),
    /** Idle ones backing up before their stop. */
    stoppingIdle: new Set<string>(),
    /** Starts under way with the provider: a "starting" row without one here was cut off. */
    starting: new Set<string>(),
    /** When each last had its runner's service started for it (startRunnerService). */
    runnerStarted: new Map<string, number>(),
    /** When each last had its runner installed again for it (startRunnerService). */
    runnerReinstalled: new Map<string, number>(),
    /** Starts of runners' services under way with the provider: one at a time each. */
    runnerStarting: new Set<string>(),
    /** Recoveries under way (recoverAway): one at a time each. */
    recovering: new Set<string>(),
  }))

/**
 * How long a "starting" row is trusted without a start under way in this hub: a hub that restarts
 * (an eviction, a deploy) drops its start, and its computer stayed "starting", never started again.
 */
const START_LOST_MS = 2 * 60_000

/** In the hub: mark a cloud computer as in use, which postpones its idle stop. */
export function touch(computerId: string) {
  currentHub().touch(computerId)
}

/** In the hub. */
async function setStatus(
  computer: { id: string; workspaceId: string },
  status: 'creating' | 'starting' | 'running' | 'stopped' | 'error',
) {
  await prisma.computer.update({ where: { id: computer.id }, data: { status } })
  currentHub(computer.workspaceId).broadcastComputer(computer.id, status)
}

/**
 * Create the workspace's cloud computer and install its runner, in the background. Not
 * without the Cloud plan, when billing is on (src/billing.ts): null then. Under a lock on the
 * workspace: two at once (a webhook and a click) make one computer.
 */
export async function createWorkspaceComputer(workspace: { id: string; organizationId: string }) {
  if (!provider) return null
  const found = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cloud:${workspace.id}`}))`
    if (!(await cloudEntitled(workspace.id))) return null
    // Its deletion destroys its VMs: none is made meanwhile.
    if (await beingDeleted(workspace.id, tx)) return null
    const existing = await tx.computer.findFirst({
      where: { workspaceId: workspace.id, kind: 'cloud', status: { not: 'destroyed' } },
    })
    if (existing) return { existing, created: null }
    const created = await tx.computer.create({
      data: {
        organizationId: workspace.organizationId,
        workspaceId: workspace.id,
        kind: 'cloud',
        name: 'Cloud computer',
        size: defaults.cloudComputerSize,
        status: 'creating',
      },
    })
    return { existing: null, created }
  })
  if (!found) return null
  const computer = found.created ?? found.existing!
  await hubs.get(workspace.id).provisionComputer(computer, Boolean(found.created))
  return computer
}

/** In the hub: a new computer is made; an unfinished one is made again. */
export async function provisionComputer(
  computer: { id: string; organizationId: string; workspaceId: string; kind: string },
  created: boolean,
) {
  if (created) return startProvision(computer)
  if (await unfinished(computer)) await reprovision(computer)
}

/**
 * In the hub: a cloud computer whose runner was never installed (its making failed or was cut
 * short, the API restarted meanwhile) and that nothing is making now: its VM holds nothing.
 */
async function unfinished(computer: { id: string; kind?: string }) {
  if (computer.kind && computer.kind !== 'cloud') return false
  if (state().provisioning.has(computer.id)) return false
  const runner = await prisma.runner.findUnique({
    where: { computerId: computer.id },
    select: { id: true },
  })
  return !runner
}

/** In the hub: whether it is making the computer now. */
export const isProvisioning = (computerId: string) => state().provisioning.has(computerId)

/**
 * In the hub: once the starts of the computer under way here are over (ensureRunning's check,
 * then its provider's start), for a replacement about to stop its old VM: one that had passed the
 * replacement's fence would resume that VM after it was stopped. Waits `forMs` at most: false
 * if one still runs then (the replacement tries again).
 */
export async function startsSettled(computerId: string, forMs = 2 * 60_000) {
  const { bringing, starting } = state()
  await bringing.get(computerId)?.catch(() => undefined)
  const deadline = Date.now() + forMs
  while (starting.has(computerId)) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return true
}

/** Whether the provider answered a request with a refusal (409), rather than failing on the way. */
function refusedByProvider(error: unknown) {
  const response = (error as { response?: unknown } | null)?.response
  return response instanceof Response && response.status === 409
}

/**
 * Whether the computer's VM is still `ref`, and no replacement is stopping it for a new one
 * (`backing_up`). Once switched, its new VM is the computer's own: it starts as any does, its
 * backups still being put back (`restoring`) or not.
 */
/** Whether a computer is still `starting` (a start under way was not overtaken by a stop). */
async function stillStarting(computerId: string) {
  const computer = await prisma.computer.findUnique({
    where: { id: computerId },
    select: { status: true },
  })
  return computer?.status === 'starting'
}

async function stillItsVm(computerId: string, ref: ComputerRef) {
  const computer = await prisma.computer.findUnique({ where: { id: computerId } })
  const current = computer && refOf(computer)
  if (!current || current.id !== ref.id) return false
  return (await openReplacement(computerId))?.phase !== 'backing_up'
}

/** A replaced VM in one of these runs nothing: it no longer starts (error), or it is off. */
const INACTIVE = new Set(['stopped', 'destroyed', 'error'])

/**
 * Stop a VM a replacement left behind (cloud-replace.ts): kept with the provider, never destroyed.
 * Resolves `stopped` only once the provider confirms it runs nothing; throws otherwise (the
 * provider did not answer, it still runs), and the replacement tries again: two machines on one
 * login sign each other out, and nothing short of its stop ends what runs there (its teammates'
 * services, its logins). `unreachable` (its runner away): stopped with force when it has a snapshot
 * to keep, as boat refuses a plain stop to a machine it has not saved for 30 minutes (on Nov 18, a
 * member's replacement of one waited on it); forced, boat still saves the disk first when it can.
 * Never forced without a snapshot: that would lose its whole disk; boat refusing the plain stop
 * then, `refused`: only an operator can choose between that disk and a new VM. `proceed`, asked
 * right before the provider is asked to stop it: false, it is left as it is (`kept`), its runner
 * back meanwhile, say.
 */
export async function stopOldVm(
  ref: ComputerRef,
  options: { unreachable?: boolean; proceed?: () => boolean } = {},
): Promise<'stopped' | 'refused' | 'kept'> {
  if (!provider) return 'stopped'
  if (INACTIVE.has(await provider.status(ref))) return 'stopped'
  const force =
    options.unreachable === true &&
    !!provider.saved &&
    (await provider.saved(ref)).snapshotAt !== null
  if (options.proceed && !options.proceed()) return 'kept'
  const stop = await provider.stop(ref, force ? { force: true } : undefined).then(
    () => null,
    (error: unknown) => error,
  )
  const status = await provider.status(ref)
  if (INACTIVE.has(status)) {
    if (!stop) await runStopped(ref.id, new Date(), 'brigade')
    return 'stopped'
  }
  // Only boat's refusal (a 409): a failure on the way (a 503, a 429, a lost connection) is tried
  // again as any.
  if (options.unreachable && !force && refusedByProvider(stop)) {
    console.error(
      `old VM ${ref.id} not stopped: unreachable, never saved, and boat refused a plain stop (${await providerReason(stop)})`,
    )
    return 'refused'
  }
  throw stop instanceof Error
    ? new Error(`the old VM did not stop (${status}): ${await providerReason(stop)}`)
    : new Error(`the old VM did not stop yet (${status})`)
}

/** In the hub: make the computer, in the background. */
export function startProvision(computer: {
  id: string
  organizationId: string
  workspaceId: string
}) {
  const { provisioning } = state()
  if (provisioning.has(computer.id)) return
  provisioning.add(computer.id)
  void provision(computer)
    .catch(async (error) => {
      console.error(`provisioning ${computer.id} failed: ${await providerReason(error)}`, error)
      await setStatus(computer, 'error')
    })
    .finally(() => provisioning.delete(computer.id))
}

/** In the hub: make an unfinished computer again, from a new VM: the one it had, if any, goes first. */
async function reprovision(computer: { id: string; organizationId: string; workspaceId: string }) {
  if (state().provisioning.has(computer.id)) return
  await setStatus(computer, 'creating')
  startProvision(computer)
}

/**
 * The VM of an unfinished computer goes, and the computer with it: nothing was installed on
 * it. Its workspace gets a new one with its next plan. Throws when the provider fails; the
 * minute check tries again (enforcePlans).
 */
async function retire(computer: { id: string; workspaceId: string; providerRef: unknown }) {
  const ref = refOf(computer)
  if (provider && ref) await destroyVm(ref)
  await setStatus(computer, 'destroyed' as never)
}

/** Destroy a VM, unless the provider no longer has it. */
async function destroyVm(ref: ComputerRef) {
  const gone = await provider!.status(ref).then(
    (status) => status === 'destroyed',
    (error: unknown) => {
      if ((error as { response?: { status?: number } }).response?.status === 404) return true
      throw error
    },
  )
  if (gone) return
  await provider!.destroy(ref)
  await runStopped(ref.id, new Date(), 'destroyed')
}

/**
 * Destroy a computer's VM for good, its disk with it: its workspace is being deleted. Throws when
 * the provider fails. Without a provider configured here there is none to ask: false.
 */
export async function destroyComputerVm(computer: { providerRef: unknown }) {
  const ref = refOf(computer)
  if (!ref) return true
  if (!provider) return false
  await destroyVm(ref)
  return true
}

async function provision(computer: { id: string; organizationId: string; workspaceId: string }) {
  // Made before and cut short: that VM holds nothing, a new one is made.
  const before = await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } })
  const old = refOf(before)
  if (old) {
    await destroyVm(old)
    await prisma.computer.update({
      where: { id: computer.id },
      data: { providerRef: Prisma.DbNull },
    })
  }
  // Its run (src/vm-costs.ts) is written before the provider is asked, and given its VM as soon
  // as the provider has it.
  const run = await beginRun(
    { ...ofComputer(computer), size: computerSize(defaults.cloudComputerSize) },
    'create',
    null,
  )
  const ref = await provider!.create({
    workspaceId: computer.workspaceId,
    size: defaults.cloudComputerSize,
    onCreated: (made) => runMade(run, made.id),
  })
  await prisma.computer.update({ where: { id: computer.id }, data: { providerRef: ref } })
  await runStarted(run, ref.id, { resumedAt: null })
  // The plan ended while it was being made, before its stop could reach it (src/billing.ts):
  // nothing is installed yet, so the VM goes rather than wait, stopped, for a runner.
  if (!(await cloudEntitled(computer.workspaceId))) {
    await retire({ ...computer, providerRef: ref })
    return
  }
  const { code } = await issueLinkCode({
    kind: 'cloud',
    organizationId: computer.organizationId,
    workspaceId: computer.workspaceId,
    computerId: computer.id,
  })
  const result = await provider!.exec(
    ref,
    bootstrapScript({
      apiUrl: env.API_URL,
      code,
      snapshotIgnoreFile: provider!.snapshotIgnoreFile,
    }),
  )
  if (result.exitCode !== 0)
    throw new Error(`runner install failed (${result.exitCode}): ${result.stderr.slice(-2000)}`)
  await audit({
    organizationId: computer.organizationId,
    workspaceId: computer.workspaceId,
    actor: { type: 'system', id: 'brigade' },
    action: 'computer.created',
    target: { type: 'computer', id: computer.id },
  })
  // The runner connects on its own; its hello marks the computer running.
}

const refOf = (computer: { providerRef: unknown }) => computer.providerRef as ComputerRef | null

/** What a computer's VM runs are of (src/vm-costs.ts). */
const ofComputer = (computer: { id: string; organizationId: string; workspaceId: string }) => ({
  kind: 'computer' as const,
  computerId: computer.id,
  organizationId: computer.organizationId,
  workspaceId: computer.workspaceId,
})

/**
 * In the hub: make sure a cloud computer is on its way up: once its start is asked for,
 * commands for it wait in the hub until its runner connects. That asks the provider how the
 * computer is first, a request to boat.dev that can take seconds. Asked again meanwhile, the
 * same check is waited for: two would start it twice.
 */
export function ensureRunning(computerId: string): Promise<void> {
  touch(computerId)
  const { bringing } = state()
  const pending = bringing.get(computerId)
  if (pending) return pending
  const check = bringUp(computerId)
    .then(() => undefined)
    .finally(() => bringing.delete(computerId))
  bringing.set(computerId, check)
  return check
}

/**
 * In the hub: ensureRunning, not waited for: for a command queued for the computer, whose
 * sender is told so either way. A failed check marks the computer errored, so the dashboard
 * says it and the next command starts it again.
 */
export function wake(computerId: string) {
  const hub = currentHub()
  void ensureRunning(computerId).catch(async (error: unknown) => {
    // Its workspace has no Cloud plan, or is being deleted: it stays stopped, nothing is broken.
    if (error instanceof HTTPException && error.status === 402) return
    if (error instanceof HTTPException && error.message === BEING_DELETED) return
    console.error(`waking ${computerId} failed: ${await providerReason(error)}`, error)
    const computer = await prisma.computer
      .update({ where: { id: computerId }, data: { status: 'error' } })
      .catch(() => null)
    if (computer) hub.broadcastComputer(computer.id, 'error')
  })
}

async function bringUp(computerId: string) {
  if (!provider) return
  const computer = await prisma.computer.findUnique({ where: { id: computerId } })
  // A workspace whose plan ended keeps its computer, stopped, until the plan comes back;
  // whatever its row says (a stop whose answer was lost leaves it "running").
  if (computer?.kind === 'cloud') await requireCloudPlan(computer.workspaceId)
  // Neither started nor made again while its workspace is deleted: its VM is being destroyed.
  if (computer?.kind === 'cloud') await refuseWhileDeleting(computer.workspaceId)
  const ref = computer && refOf(computer)
  // Its old VM is being stopped for a new one (src/cloud-replace.ts): started again, it would run
  // the threads' logins beside the new one. Commands wait for the new VM's runner.
  if (computer?.kind === 'cloud' && (await openReplacement(computer.id))?.phase === 'backing_up')
    return
  if (computer?.kind === 'cloud' && (await unfinished(computer))) return reprovision(computer)
  if (!computer || computer.kind !== 'cloud' || !ref || computer.status === 'creating') return
  if (
    computer.status === 'starting' &&
    (state().starting.has(computer.id) || Date.now() - computer.updatedAt.getTime() < START_LOST_MS)
  )
    return
  if (computer.status === 'starting') console.warn(`start of ${computer.id} lost: started again`)
  // A stopping computer can still be connected for a few seconds; trust our own status.
  if (computer.status !== 'stopped' && currentHub().isOnline(computerId)) return
  const status = await provider.status(ref)
  if (status === 'running' && computer.status !== 'stopped') {
    // A start cut off once the VM was up: running, so its runner's hello or the idle check
    // (checkIdle) takes it from there.
    if (computer.status === 'starting') await setStatus(computer, 'running')
    return // booting or reconnecting
  }
  if (status === 'destroyed') return setStatus(computer, 'error')
  // An 'error' computer (a failed resume, say) gets another start: it resumes from its last snapshot.
  await setStatus(computer, 'starting')
  const { starting } = state()
  starting.add(computer.id)
  const cloud = provider
  void (async () => {
    // Its run is written before the provider is asked (src/vm-costs.ts): a start cut short is
    // settled from the provider's figures, never lost nor counted twice.
    const run = await beginRun(
      { ...ofComputer(computer), size: computerSize(computer.size) },
      'resume',
      ref.id,
    )
    // Asked again right before boat resumes it, once a stop it waited on is over: a replacement
    // may have taken the computer to a new VM meanwhile, and its old one must stay off.
    // And only while it is still starting: a stop meanwhile (its plan ended, say) is not undone
    // by a resume boat is asked again for.
    const started = await cloud.start(ref, {
      proceed: async () => (await stillStarting(computer.id)) && stillItsVm(computer.id, ref),
    })
    if (started?.cancelled) {
      console.warn(`start of ${computer.id} cancelled: stopped, or moved to a new VM, meanwhile`)
      return 'cancelled' as const
    }
    await runStarted(run, ref.id, started)
    // Up at its provider: running, so the idle check takes it from there (startRunnerService,
    // recoverAway) should its runner never say hello, rather than "starting" for good.
    const up = await prisma.computer.updateMany({
      where: { id: computer.id, status: 'starting' },
      data: { status: 'running' },
    })
    if (up.count) currentHub(computer.workspaceId).broadcastComputer(computer.id, 'running')
    return 'started' as const
  })()
    .then((outcome) =>
      outcome === 'started'
        ? audit({
            organizationId: computer.organizationId,
            workspaceId: computer.workspaceId,
            actor: { type: 'system', id: 'brigade' },
            action: 'computer.started',
            target: { type: 'computer', id: computer.id },
          })
        : undefined,
    )
    .catch(async (error) => {
      console.error(`starting ${computer.id} failed: ${await providerReason(error)}`, error)
      // Up at its provider all the same (its wait ran out as it came up): running, so its runner's
      // hello or the idle check takes it from there, rather than down until the next message.
      // Either way, only while still starting: a stop meanwhile (its plan ended, say) stays.
      const status = await cloud.status(ref).catch(() => null)
      if (status === 'running')
        console.warn(`computer ${computer.id}: its start failed, but it is up at boat: running`)
      const now = status === 'running' ? 'running' : 'error'
      const marked = await prisma.computer.updateMany({
        where: { id: computer.id, status: 'starting' },
        data: { status: now },
      })
      if (marked.count) currentHub(computer.workspaceId).broadcastComputer(computer.id, now)
    })
    .finally(() => starting.delete(computer.id))
}

/**
 * In the hub: a cloud computer that runs without its workspace's plan (src/billing.ts) is
 * stopped: on its runner's hello, and each minute by the idle check, until a stop goes
 * through. True if so.
 */
export async function stopWithoutPlan(computer: {
  id: string
  organizationId: string
  workspaceId: string
  kind: string
  providerRef: unknown
}) {
  if (computer.kind !== 'cloud') return false
  const access = await cloudAccess(computer.workspaceId)
  if (access.ok) return false
  console.log(
    `stopping ${computer.id}: ${access.reason === 'hours' ? "its plan's hours are used up" : access.reason === 'trial' ? 'its free trial is over' : 'its workspace has no Cloud plan'}`,
  )
  state().keptAlive.delete(computer.id)
  await stopComputer(computer, { type: 'system', id: 'billing' }, { force: true })
  return true
}

/**
 * In the hub: a cloud computer whose workspace has no plan any more, stopped: an unfinished one
 * goes (retire); one being made stops itself once made (provision). Throws when the provider
 * fails.
 */
export async function shutDown(computer: {
  id: string
  organizationId: string
  workspaceId: string
  kind: string
  providerRef: unknown
}) {
  if (computer.kind !== 'cloud' || state().provisioning.has(computer.id) || !refOf(computer)) return
  if (await unfinished(computer)) return retire(computer)
  state().keptAlive.delete(computer.id)
  await stopComputer(computer, { type: 'system', id: 'billing' }, { force: true })
}

/**
 * Each minute, with billing on: every cloud computer that is up, being made or broken while
 * its workspace has no plan is shut down, until the provider does it. Whatever failed before
 * (a stop, a VM left by a cut-short making) is tried again here.
 */
export async function enforcePlans(workspaceId?: string) {
  if (!provider || !billingEnabled()) return
  const computers = await prisma.computer.findMany({
    where: {
      kind: 'cloud',
      status: { notIn: ['stopped', 'destroyed'] },
      ...(workspaceId ? { workspaceId } : {}),
    },
  })
  for (const computer of computers) {
    if (!refOf(computer) || (await cloudEntitled(computer.workspaceId))) continue
    await hubs.get(computer.workspaceId).enforcePlan(computer)
  }
}

/** In the hub: the minute's check of a computer whose workspace has no plan (enforcePlans). */
export async function enforcePlan(computer: Parameters<typeof shutDown>[0]) {
  if (state().provisioning.has(computer.id)) return
  console.log(`shutting ${computer.id} down: no Cloud plan, its hours used up, or its trial over`)
  await shutDown(computer).catch(async (error) =>
    console.error(`shutting ${computer.id} down failed: ${await providerReason(error)}`, error),
  )
}

/**
 * How full a computer's disk may be when it stops (1 - available / size, as df and boat count
 * it). boat resumes a computer on a machine of its size only below about 90% (76.0 of 84.2 GB,
 * measured on Nov 4; RESUME_LIMIT in the runner's disk.ts): stopped past it, a computer stays
 * down. Kept below it, as an install may write a little more before the snapshot.
 */
export const STOP_LIMIT = 0.88

/** A stop that waits: the computer's disk is too full for boat to resume it (roomToStop). */
export type StopResult = { stopped: true } | { stopped: false; reason: string }

/** The disk before a stop (diskBeforeStopScript): how full it is, and without Brigade's own files. */
async function diskBeforeStop(ref: ComputerRef, free: boolean) {
  const result = await provider!.exec(ref, diskBeforeStopScript(free))
  const [size, avail, swap, reserve] = result.stdout.trim().split(/\s+/).map(Number)
  if (result.exitCode !== 0 || !(size! > 0) || ![avail, swap, reserve].every(Number.isFinite))
    return null
  return { used: 1 - avail! / size!, without: 1 - (avail! + swap! + reserve!) / size! }
}

const percent = (share: number) => `${Math.round(share * 100)}%`

/**
 * Before a stop: whether boat will resume the computer (STOP_LIMIT). Past it, Brigade's swap
 * file and the runner's reserve go first, so the snapshot leaves them out (both come back after
 * the resume); still past it, the stop waits, the swap file back, while the runner frees space
 * (its own thresholds are lower, disk.ts) and Brigade's operators are told (disk:). A computer that
 * does not answer stops as before.
 */
async function roomToStop(
  computerId: string,
  ref: ComputerRef,
  force: boolean,
): Promise<StopResult> {
  const before = await diskBeforeStop(ref, false).catch(() => null)
  if (!before || before.used < STOP_LIMIT) return { stopped: true }
  const full = (used: number) =>
    `its disk is ${percent(used)} full: boat would not resume it past ${percent(STOP_LIMIT)}`
  // Not enough to make room, unless it stops anyway (force): then whatever helps.
  if (before.without >= STOP_LIMIT && !force)
    return { stopped: false, reason: full(before.without) }
  const after = await diskBeforeStop(ref, true).catch(() => null)
  console.log(
    `made room on ${computerId} before its stop: ${percent(before.used)} → ${after ? percent(after.used) : '?'}`,
  )
  if (after && after.used < STOP_LIMIT) return { stopped: true }
  if (force) return { stopped: false, reason: full(after?.used ?? before.used) }
  await provider!
    .exec(ref, SWAP_BACK)
    .catch((error) => console.warn(`swap back on ${computerId} failed: ${String(error)}`))
  return { stopped: false, reason: full(after?.used ?? before.used) }
}

/**
 * In the hub: stop the computer with its provider; its runner went with it. Not while its disk
 * is too full for boat to resume it (roomToStop), unless `force` (its workspace has no plan:
 * it cannot keep running, and says so in the log). `withLastSnapshot`: a machine boat no longer
 * reaches (recoverAway), stopped even though boat cannot save it, with its last snapshot; its disk
 * is not asked about, as nothing reaches it.
 */
export async function stopComputer(
  computer: { id: string; organizationId: string; workspaceId: string; providerRef: unknown },
  actor: { type: 'member' | 'system'; id: string },
  options: { force?: boolean; recovering?: boolean; withLastSnapshot?: boolean } = {},
): Promise<StopResult> {
  const ref = refOf(computer)
  if (!provider || !ref) return { stopped: true }
  // Stopped on purpose: its runner is not awaited any more (recoverAway).
  if (!options.recovering) currentHub(computer.workspaceId).forgetAway(computer.id)
  const room: StopResult = options.withLastSnapshot
    ? { stopped: true }
    : await roomToStop(computer.id, ref, options.force ?? false)
  if (!room.stopped) {
    const error = new Error(`${computer.id} not stopped: ${room.reason}`)
    console.error(error.message)
    // The idle stop asks each minute: said once an hour.
    if (Date.now() - (tooFullNoted.get(computer.id) ?? 0) >= TOO_FULL_NOTE_EVERY_MS) {
      tooFullNoted.set(computer.id, Date.now())
      noteFailure('cloud:disk-too-full-to-stop', error, { workspaceId: computer.workspaceId })
    }
    if (!options.force) return room
  }
  // Its runner came back while the disk was asked about (awaited above): it is working again.
  if (options.recovering && currentHub(computer.workspaceId).isOnline(computer.id))
    return { stopped: false, reason: 'its runner came back' }
  if (options.withLastSnapshot) await provider.stop(ref, { force: true })
  else await provider.stop(ref)
  await runStopped(ref.id, new Date(), 'brigade')
  // Its runner went with it, without closing its connection.
  currentHub(computer.workspaceId).dropRunner(computer.id)
  await setStatus(computer, 'stopped')
  await audit({
    organizationId: computer.organizationId,
    workspaceId: computer.workspaceId,
    actor,
    action: 'computer.stopped',
    target: { type: 'computer', id: computer.id },
  })
  return { stopped: true }
}

/** When each computer's refused stop was last sent to ops (stopComputer). */
const tooFullNoted = new Map<string, number>()
const TOO_FULL_NOTE_EVERY_MS = 60 * 60_000

/**
 * Set a cloud computer's desktop clipboard to `text`, or read it: resolves with the clipboard
 * text; rejects when the runner is offline or cannot.
 */
export async function desktopClipboard(
  computer: { id: string; workspaceId: string },
  text?: string,
) {
  const answer = await hubs.get(computer.workspaceId).askRunner(
    computer.id,
    {
      type: 'desktop.clipboard',
      requestId: randomUUID(),
      ...(text === undefined ? {} : { text }),
    },
    5000,
  )
  if (!('type' in answer)) throw new Error(answer.error)
  if (answer.type !== 'desktop.clipboard.result') throw new Error('The computer did not answer')
  if (answer.error !== undefined) throw new Error(answer.error)
  return answer.text ?? ''
}

/** A live desktop for takeover. The URL carries a token: only for members of the workspace. */
/** What a provider's failed request said: the text of its answer, when it has one. */
export async function providerReason(error: unknown) {
  const response = (error as { response?: unknown } | null)?.response
  const text = response instanceof Response ? await response.text().catch(() => '') : ''
  return (text.trim() || (error instanceof Error ? error.message : String(error))).slice(0, 300)
}

/**
 * Desktop requests in flight, per computer. A provider sets the desktop up on
 * the first request after a boot, and two at once can each write a VNC
 * password, leaving the server with one and the URL with the other. Every
 * request for the desktop meanwhile (each thread's panel, each retry) waits on
 * that one, and gets its answer or its error: the same error, sent once.
 */
const desktopRequests = new Map<string, Promise<string | null>>()

/**
 * Desktops still being set up, by computer: since when, when last found so, and whether that
 * was reported.
 */
const desktopsPreparing = new Map<string, { since: number; last: number; reported: boolean }>()

/** A desktop still being set up after this long is reported, once (desktopUrl). */
export const DESKTOP_PREPARING_REPORT_MS = 10 * 60_000

/**
 * Asked for again within this, a desktop still being set up is the same wait (the dashboard asks
 * every few seconds); after a longer gap (the panel was closed), its wait starts over.
 */
export const DESKTOP_PREPARING_GAP_MS = 2 * 60_000

export const DESKTOP_PREPARING = 'Preparing the desktop…'

export const COMPUTER_STARTING = 'Starting the cloud computer…'

/**
 * The desktop routes' answer while their stopped computer starts (after ensureRunning): a 503
 * the dashboard asks again for every few seconds until it is up. A normal start, not an error:
 * marked so the API's error handler does not send each of those polls to PostHog. A start that
 * fails is ensureRunning's own error, still sent.
 */
export const computerStarting = () =>
  markTracked(new HTTPException(503, { message: COMPUTER_STARTING }))

/**
 * The desktop's URL. One the provider is still setting up, or a provider that does not
 * answer, is a 503, which the dashboard asks again for until it opens.
 */
export async function desktopUrl(computer: { providerRef: unknown }) {
  const ref = refOf(computer)
  if (!provider || !ref) return null
  const key = `${ref.provider}:${ref.id}`
  let request = desktopRequests.get(key)
  if (!request) {
    request = askDesktop(ref, key).finally(() => desktopRequests.delete(key))
    desktopRequests.set(key, request)
  }
  return request
}

/** One request to the provider for the desktop, and what it means for every request waiting. */
async function askDesktop(ref: ComputerRef, key: string) {
  try {
    const url = await provider!.desktopUrl(ref)
    desktopsPreparing.delete(key)
    return url
  } catch (error) {
    if (error instanceof DesktopNotReady) {
      // Still being set up (a computer just started or resumed, a slow provider): not a failure.
      const now = Date.now()
      let preparing = desktopsPreparing.get(key)
      if (!preparing || now - preparing.last > DESKTOP_PREPARING_GAP_MS)
        desktopsPreparing.set(key, (preparing = { since: now, last: now, reported: false }))
      preparing.last = now
      if (!preparing.reported && now - preparing.since >= DESKTOP_PREPARING_REPORT_MS) {
        preparing.reported = true
        captureError(
          new Error(
            `The cloud computer's desktop is still being prepared after ${DESKTOP_PREPARING_REPORT_MS / 60_000} minutes`,
          ),
          { kind: 'cloud:desktop', handled: true },
        )
      }
      throw markTracked(new HTTPException(503, { message: DESKTOP_PREPARING }))
    }
    desktopsPreparing.delete(key)
    const failure = new HTTPException(503, {
      message: `The cloud computer's provider did not answer: ${await providerReason(error)}`,
    })
    captureError(failure, { kind: 'cloud:desktop', handled: true })
    throw markTracked(failure)
  }
}

/**
 * A port of a cloud computer on a public address, for a thread's preview: the app's own
 * address (origin), and what lets a person in (url). Behind the preview gateway, url is null
 * when it does not answer: the provider's address with its token would open every later
 * preview at that port, any thread's, for as long as the provider keeps it.
 */
export async function hostedPort(
  computer: { providerRef: unknown },
  port: number,
  thread: string,
): Promise<{ origin: string; url: string | null }> {
  const ref = refOf(computer)
  if (!provider || !ref)
    throw new HTTPException(409, { message: 'No cloud provider for this computer' })
  let hosted: { origin: string; url: string }
  try {
    hosted = await provider.hostPort(ref, port)
  } catch (error) {
    throw new HTTPException(503, {
      message: `The cloud computer's provider did not host the preview: ${await providerReason(error)}`,
    })
  }
  if (!gateway) return hosted
  return (await throughGateway(hosted, gateway, thread)) ?? { origin: hosted.origin, url: null }
}

/** A thread's preview stopped, or the thread is deleted: its address on the gateway stops working. */
export function forgetPreviewAddress(thread: string) {
  if (gateway) void forgetThread(gateway, thread)
}

/**
 * In the hub: bring a cloud computer's root setup (teammate helper, library folder) up to
 * date when its runner reports an older one. Nothing restarts.
 */
export async function ensureSetup(
  computer: { id: string; organizationId: string; workspaceId: string; providerRef: unknown },
  reported: string | undefined,
) {
  const ref = refOf(computer)
  if (!provider || !ref || reported === SETUP_SHA) return
  const { setupTried } = state()
  if (setupTried.get(computer.id) === SETUP_SHA) return
  setupTried.set(computer.id, SETUP_SHA)
  console.log(`updating the root setup on ${computer.id}`)
  const result = await provider.exec(ref, setupScript())
  if (result.exitCode !== 0)
    throw new Error(`exit ${result.exitCode}: ${result.stderr.slice(-2000)}`)
  await audit({
    organizationId: computer.organizationId,
    workspaceId: computer.workspaceId,
    actor: { type: 'system', id: 'brigade' },
    action: 'computer.setup_updated',
    target: { type: 'computer', id: computer.id },
  })
  // The library folder may be new: have the runner fill it.
  currentHub(computer.workspaceId).notifyLibraryChanged()
}

/** A resumed computer's restore: checked this often, for at most this long (cloud-restore.ts). */
const RESTORE_WAIT = { everyMs: 15_000, forMs: 3 * 60 * 60_000, checkMs: 60_000, failures: 5 }

/**
 * A resumed computer runs before its disk is all there: boat copies the home in from its
 * snapshot in the background, and can bring a folder of a teammate's home back owned by root
 * (its ~/.cache) after the runner's ensure-user gave the home back (TEAMMATE_HELPER). Once the
 * restore is done, the homes are given back again. From each runner's hello: once per restore,
 * and once more after the API restarted.
 */
export async function giveHomesBackOnceRestored(computer: { id: string; providerRef: unknown }) {
  const ref = refOf(computer)
  const cloud = provider
  if (!cloud?.restore || !ref) return
  const { awaitingRestore, homesGivenBack } = state()
  const awaiting = awaitingRestore.get(computer.id)
  if (awaiting) {
    awaiting.again = true
    return
  }
  const watch = { again: false }
  awaitingRestore.set(computer.id, watch)
  try {
    const restore = await restored(() => cloud.restore!(ref), RESTORE_WAIT)
    if (!restore.done) {
      if (restore.why === 'too long')
        console.warn(`${computer.id}: still restoring, homes not checked`)
      return
    }
    if (homesGivenBack.get(computer.id) === restore.at) return
    const result = await cloud.exec(ref, GIVE_HOMES_BACK)
    if (result.exitCode !== 0)
      throw new Error(`exit ${result.exitCode}: ${result.stderr.slice(-2000)}`)
    homesGivenBack.set(computer.id, restore.at)
    console.log(`${computer.id} restored${restore.at ? ` at ${restore.at}` : ''}: homes given back`)
  } finally {
    awaitingRestore.delete(computer.id)
    // What this one checked may predate that hello's boot: its restore is waited for too.
    if (watch.again)
      void giveHomesBackOnceRestored(computer).catch((error) =>
        console.error(`giving homes back on ${computer.id} failed`, error),
      )
  }
}

/**
 * In the hub: a runner too old to update itself (before protocol 3) is reinstalled through the
 * provider, when no thread is running there, once per bundle, since an older bundle cannot help.
 * Its restart parks threads like any stop.
 */
async function reinstallOldRunner(computer: {
  id: string
  organizationId: string
  workspaceId: string
  providerRef: unknown
}) {
  const ref = refOf(computer)
  const protocol = currentHub(computer.workspaceId).runnerProtocol(computer.id)
  const bundle = await runnerBundle()
  const { reinstalled } = state()
  if (!provider || !ref || !bundle || protocol === undefined || protocol >= 3) return
  if (reinstalled.get(computer.id) === bundle) return
  reinstalled.set(computer.id, bundle)
  console.log(`reinstalling the runner on ${computer.id} (protocol ${protocol})`)
  const result = await provider.exec(ref, reinstallScript(env.API_URL))
  if (result.exitCode !== 0)
    return console.error(
      `runner reinstall on ${computer.id} failed (${result.exitCode}): ${result.stderr.slice(-2000)}`,
    )
  await audit({
    organizationId: computer.organizationId,
    workspaceId: computer.workspaceId,
    actor: { type: 'system', id: 'brigade' },
    action: 'runner.updated',
    target: { type: 'computer', id: computer.id },
    data: { fromProtocol: protocol },
  })
}

/** How often a computer in use pushes back its provider's own auto-stop. */
const KEEP_ALIVE_EVERY_MS = 10 * 60_000

/** The provider's auto-stop counts from start, not from last use: push it back while in use. */
async function keepAlive(computer: { id: string; providerRef: unknown }) {
  const ref = refOf(computer)
  if (!provider || !ref) return
  const { keptAlive } = state()
  if (Date.now() - (keptAlive.get(computer.id) ?? 0) < KEEP_ALIVE_EVERY_MS) return
  keptAlive.set(computer.id, Date.now())
  await provider
    .keepAlive(ref)
    .catch((error) => console.error(`keeping ${computer.id} alive failed`, error))
}

/**
 * Each minute: stop cloud computers that have had no running thread for the idle period, keep
 * the others alive, and reinstall old runners on them while they are idle. Each is checked in
 * its workspace's hub (checkIdle), which knows when it was last in use.
 */
async function stopIdle(workspaceId?: string) {
  const running = await prisma.computer.findMany({
    // In error too, for those a restart of Brigade's left so (recoverFailedRestart).
    where: {
      kind: 'cloud',
      status: { in: ['running', 'error'] },
      ...(workspaceId ? { workspaceId } : {}),
    },
  })
  for (const computer of running) {
    // Without a plan: enforcePlans, just before, shut it down or will try again.
    if (!(await cloudEntitled(computer.workspaceId))) continue
    await hubs
      .get(computer.workspaceId)
      .checkIdle(computer)
      .catch((error) => console.error(`idle check of ${computer.id} failed`, error))
  }
}

/**
 * In the hub: one running cloud computer's minute. A computer whose runner is gone and that its
 * provider stopped is marked stopped, so the next message resumes it; with a thread running, it
 * starts again now, and its runner continues the turn.
 */
export async function checkIdle(computer: Computer) {
  if (computer.status === 'error') {
    await recoverFailedRestart(computer)
    return
  }
  const idleMs = env.IDLE_STOP_MINUTES * 60_000
  const hub = currentHub(computer.workspaceId)
  const { keptAlive, stoppingIdle } = state()
  const ref = refOf(computer)
  if (provider && ref && !hub.isOnline(computer.id)) {
    // Its old VM being stopped for a new one (src/cloud-replace.ts): never started again. Once
    // switched (restoring), the new VM is checked as any.
    if ((await openReplacement(computer.id))?.phase === 'backing_up') return
    const status = await provider.status(ref).catch(() => null)
    if (status === 'stopped') {
      console.log(`computer ${computer.id} was stopped outside Brigade`)
      keptAlive.delete(computer.id)
      await setStatus(computer, 'stopped')
      const cutOff = await prisma.session.count({
        where: { computerId: computer.id, status: 'running' },
      })
      // Not once its plan ended (a 402).
      if (cutOff > 0)
        await ensureRunning(computer.id).catch((error) =>
          console.error(`restarting ${computer.id} failed`, error),
        )
      return
    }
    if (status === 'running') {
      // Not waited for: a machine boat no longer reaches holds the command for 10 minutes (Nov
      // 18), which held its recovery back as long, and let the next minute's check run beside it.
      void startRunnerService(computer, ref).catch(async (error) =>
        console.error(
          `starting the runner on ${computer.id} failed: ${await providerReason(error)}`,
        ),
      )
      if (await recoverAway(computer)) return
    }
  }
  const busy = await prisma.session.count({
    where: { computerId: computer.id, status: 'running' },
  })
  if (busy > 0) {
    touch(computer.id)
  } else {
    await reinstallOldRunner(computer).catch((error) =>
      console.error('runner reinstall failed', error),
    )
    const since = hub.lastActiveAt(computer.id) ?? computer.updatedAt.getTime()
    if (Date.now() - since >= idleMs && !stoppingIdle.has(computer.id)) {
      stoppingIdle.add(computer.id)
      void backUpThenStop(computer, idleMs).finally(() => stoppingIdle.delete(computer.id))
    }
  }
  await keepAlive(computer)
}

/** How long a running computer goes without its runner before its service is started for it. */
const RUNNER_LOST_MS = 3 * 60_000
/** How often, at most, while it stays away. */
const RUNNER_START_EVERY_MS = 5 * 60_000
/** How often, at most, its runner is installed again for it: a reinstall that did not help is
 * not the install's fault, and is not tried again each time it is started. */
const RUNNER_REINSTALL_EVERY_MS = 60 * 60_000

/**
 * In the hub: a cloud computer up without its runner gets the runner's service started. A resume
 * whose own start of the VM's services failed (boat's "reboot semantics", whose daemon-reload
 * timed out on Nov 1) left the enabled service down, and its threads waiting until the idle stop,
 * or for good with one of them running. Already running, the start changes nothing. An install
 * a disk restore left broken (a file of it missing, or a Node.js that does not run) is installed
 * again (startRunnerScript), at most once every RUNNER_REINSTALL_EVERY_MS, and the team told.
 */
async function startRunnerService(computer: Computer, ref: ComputerRef) {
  // Its status just changed: its runner may still be on its way.
  if (Date.now() - computer.updatedAt.getTime() < RUNNER_LOST_MS) return
  const { runnerStarted, runnerReinstalled, runnerStarting } = state()
  if (Date.now() - (runnerStarted.get(computer.id) ?? 0) < RUNNER_START_EVERY_MS) return
  // A reinstall can take boat's whole 10 minutes for a command: the next one waits for it (the
  // script also takes a lock on the computer, for a hub that restarted meanwhile).
  if (runnerStarting.has(computer.id)) return
  runnerStarted.set(computer.id, Date.now())
  runnerStarting.add(computer.id)
  try {
    await startRunnerServiceNow(computer, ref)
  } finally {
    runnerStarting.delete(computer.id)
  }
}

async function startRunnerServiceNow(computer: Computer, ref: ComputerRef) {
  const { runnerReinstalled } = state()
  console.warn(`computer ${computer.id} up without its runner: starting its service`)
  const hub = currentHub(computer.workspaceId)
  const sentAt = Date.now()
  const mayReinstall =
    Date.now() - (runnerReinstalled.get(computer.id) ?? 0) >= RUNNER_REINSTALL_EVERY_MS
  // Whether boat still gets a command to the machine, which its snapshots do not tell: on Nov 18
  // they went on for 34 minutes after a resume whose machine never ran a command (recoveryStep).
  // A reply lost on the way leaves a reinstall uncounted, on purpose: the next start installs
  // again only if the install is still broken, and the script's lock keeps two from overlapping.
  // Counted, a resumed machine that froze, its commands never ending for its first 15 minutes
  // or so (Nov 19), would have its broken install left for the hour.
  const result = await provider!
    .exec(ref, startRunnerScript(env.API_URL, mayReinstall))
    .catch((error: unknown) => {
      hub.noteAwayUnreached(computer.id, sentAt)
      throw error
    })
  hub.noteAwayReached(computer.id)
  const lines = result.stdout.split('\n').map((line) => line.trim())
  if (lines.includes('reinstalling')) runnerReinstalled.set(computer.id, Date.now())
  if (lines.includes('reinstalled')) {
    console.warn(`computer ${computer.id}: its runner's install was broken, installed again`)
    noteFailure(
      'cloud:runner-reinstalled',
      new Error(`computer ${computer.id}: runner install broken, installed again`),
      { workspaceId: computer.workspaceId },
    )
    await audit({
      organizationId: computer.organizationId,
      workspaceId: computer.workspaceId,
      actor: { type: 'system', id: 'brigade' },
      action: 'runner.reinstalled',
      target: { type: 'computer', id: computer.id },
    })
    return
  }
  if (result.exitCode !== 0) {
    console.error(
      `starting the runner on ${computer.id} failed (${result.exitCode}): ${result.stderr.slice(-2000)}`,
    )
    if (lines.includes('reinstalling'))
      noteFailure(
        'cloud:runner-reinstall-failed',
        new Error(
          `computer ${computer.id}: runner install broken, reinstall failed (exit ${result.exitCode})`,
        ),
        { workspaceId: computer.workspaceId },
      )
  }
}

/**
 * In the hub: a computer its provider says runs, whose runner has stayed away RECOVER_AFTER_MS
 * though its service was started for it (startRunnerService), and whose disk boat has not saved
 * for UNSAVED_MS: boat no longer reaches its machine. boat is asked to recover it (power-cycle the
 * machine, its disk untouched); when it cannot (its baremetal machines), or the runner is still
 * away RECOVER_WAIT_MS after, the computer is stopped with its last snapshot and started again,
 * RECOVER_LIMIT times; still away after that, it moves to a new VM by itself (replaceAutomatically,
 * src/cloud-replace.ts), at most AUTO_REPLACE_LIMIT times within AUTO_REPLACE_WINDOW_MS
 * (recoveryStep, src/runner-away.ts). Forced, boat still saves the disk first when it can.
 *
 * On Nov 6–7, two minutes after a resume, the workspace computer's disk restore failed: its
 * processes got "Transport endpoint is not connected", the runner a SIGBUS, and boat saved nothing
 * more. boat refuses to stop a machine it cannot save, so it kept that one running, unreachable,
 * for six hours; a stop without force (Brigade's before) changed nothing. On Nov 18, a resumed VM
 * never ran a command again, its restore stuck at 15%: restarted three times on the same host,
 * then left "restarting" for an hour until a member replaced it by hand. True when it acted.
 */
export async function recoverAway(computer: Computer, now = Date.now()) {
  const cloud = provider
  const ref = refOf(computer)
  if (!cloud?.saved || !ref) return false
  const { recovering } = state()
  // One at a time: a minute's check still waiting on boat (a stop, a recover) must not be joined
  // by the next minute's, which read the computer before it changed (on Nov 18, two restarts 55
  // seconds apart, the second one of its three spent on a VM still being stopped).
  if (recovering.has(computer.id)) return false
  recovering.add(computer.id)
  try {
    return await recoverAwayNow(computer, cloud, ref, now)
  } finally {
    recovering.delete(computer.id)
  }
}

async function recoverAwayNow(
  computer: Computer,
  cloud: NonNullable<typeof provider>,
  ref: ComputerRef,
  now: number,
) {
  const hub = currentHub(computer.workspaceId)
  const away = hub.runnerAway(computer.id, now)
  if (!away || away.gaveUpAt !== undefined || awayFor(away, computer, now) < RECOVER_AFTER_MS)
    return false
  const saved = await cloud.saved!(ref)
  const replaced = await automaticReplacements(computer.id, now)
  // Asked again after each wait on boat: its runner may be back meanwhile (runnerAway is null).
  const next = () => {
    const current = hub.runnerAway(computer.id, now)
    return current
      ? recoveryStep(current, {
          awayMs: awayFor(current, computer, now),
          savedAt: saved.savedAt?.getTime() ?? null,
          snapshotAt: saved.snapshotAt?.getTime() ?? null,
          diskFull: computer.disk !== null,
          replaced,
          now,
        })
      : 'none'
  }
  const minutes = Math.round(awayFor(away, computer, now) / 60_000)
  const seen = `boat last saved its disk ${saved.savedAt?.toISOString() ?? 'never'}, health ${saved.health ?? 'unknown'}${saved.healthReason ? ` (${saved.healthReason})` : ''}`
  let step = next()
  if (step === 'recover') {
    const answer = cloud.recover ? await cloud.recover(ref) : 'impossible'
    hub.noteAwayRecover(computer.id, answer, now)
    console.warn(
      `computer ${computer.id}: no runner for ${minutes} min, ${seen}: asked boat to recover it: ${answer}`,
    )
    if (answer === 'recovering') return true
    step = next()
  }
  if (step === 'give-up') {
    console.error(
      `computer ${computer.id}: runner still away after ${replaced} automatic replacements within ${AUTO_REPLACE_WINDOW_MS / 3_600_000} h, not replaced again (${seen})`,
    )
    hub.noteAwayGaveUp(computer.id)
    noteFailure(
      'cloud:recovery-gave-up',
      new Error(`computer ${computer.id}: runner still away after ${replaced} new VMs`),
      { workspaceId: computer.workspaceId },
    )
    return false
  }
  if (step === 'replace') {
    console.warn(
      `computer ${computer.id}: no runner for ${minutes} min, ${seen}, after ${away.restarts} restart(s) with its last snapshot: moving it to a new VM`,
    )
    return moveToNewVm(computer)
  }
  if (step !== 'restart') return false
  console.warn(
    `computer ${computer.id}: no runner for ${minutes} min, ${seen}: stopping it with its last snapshot and starting it again (${away.restarts + 1} of ${RECOVER_LIMIT})`,
  )
  state().keptAlive.delete(computer.id)
  const stop = await stopComputer(
    computer,
    { type: 'system', id: 'brigade' },
    { recovering: true, withLastSnapshot: true },
  )
  // Its runner came back meanwhile: not restarted.
  if (!stop.stopped) return false
  hub.noteAwayRestart(computer.id, now)
  await ensureRunning(computer.id)
  return true
}

/**
 * In the hub: the computer moved to a new VM by Brigade itself (replaceAutomatically). Held back
 * while boat fails broadly (AUTO_REPLACE_BURST computers moved lately: new VMs would fail as
 * well), asked again each minute rather than every workspace's computer replaced at once. True
 * when its replacement started.
 */
async function moveToNewVm(computer: Computer) {
  state().keptAlive.delete(computer.id)
  const answer = await replaceAutomatically(computer)
  if (answer === 'burst') {
    console.error(
      `computer ${computer.id}: not moved to a new VM yet, ${AUTO_REPLACE_BURST} computers were in the last ${AUTO_REPLACE_BURST_MS / 60_000} min`,
    )
    noteFailure(
      'cloud:replacements-burst',
      new Error(
        `${AUTO_REPLACE_BURST} automatic replacements in ${AUTO_REPLACE_BURST_MS / 60_000} min`,
      ),
    )
  }
  return answer === 'started'
}

/**
 * In the hub: a cloud computer in `error` after Brigade restarted it for its runner (recoverAway):
 * boat refused to resume it, or it never booted. The minute's checks of running computers no
 * longer reach it, and a start would only fail again: moved to a new VM, within the same limits.
 * True when its replacement started.
 */
export async function recoverFailedRestart(computer: Computer, now = Date.now()) {
  if (!provider || !refOf(computer)) return false
  const hub = currentHub(computer.workspaceId)
  if (hub.isOnline(computer.id)) return false
  const away = hub.runnerAway(computer.id, now)
  if (!away || away.gaveUpAt !== undefined || away.restarts < RECOVER_LIMIT) return false
  if (await openReplacement(computer.id)) return false
  const { recovering } = state()
  if (recovering.has(computer.id)) return false
  recovering.add(computer.id)
  try {
    // Only a resume boat confirms failed: one whose answer was lost, or that took longer than the
    // start waited, may be up, its runner on its way. Running, it is marked so, and recoverAway
    // gives it its grace from now.
    const status = await provider.status(refOf(computer)!).catch(() => null)
    if (status === 'running') {
      console.warn(`computer ${computer.id}: in error after its restart, but up at boat: running`)
      await prisma.computer.updateMany({
        where: { id: computer.id, status: 'error' },
        data: { status: 'running' },
      })
      hub.broadcastComputer(computer.id, 'running')
      return false
    }
    if (status !== 'error' && status !== 'stopped') return false
    const replaced = await automaticReplacements(computer.id, now)
    if (replaced >= AUTO_REPLACE_LIMIT) {
      console.error(
        `computer ${computer.id}: in error after its restart, and moved ${replaced} times within ${AUTO_REPLACE_WINDOW_MS / 3_600_000} h: not replaced again`,
      )
      hub.noteAwayGaveUp(computer.id)
      return false
    }
    console.warn(`computer ${computer.id}: in error after its restart: moving it to a new VM`)
    return await moveToNewVm(computer)
  } finally {
    recovering.delete(computer.id)
  }
}

/** How many times Brigade moved the computer to a new VM by itself within AUTO_REPLACE_WINDOW_MS. */
const automaticReplacements = (computerId: string, now: number) =>
  prisma.computerReplacement.count({
    where: {
      computerId,
      memberId: AUTOMATIC_REPLACEMENT,
      createdAt: { gte: new Date(now - AUTO_REPLACE_WINDOW_MS) },
    },
  })

/**
 * In the hub: an idle computer backs up what lives only on its disk (cloud-replace.ts), then
 * stops, unless it was used meanwhile. A backup that fails does not keep it running: what it
 * backed up before stays, and it says why in the log.
 */
async function backUpThenStop(
  computer: { id: string; organizationId: string; workspaceId: string; providerRef: unknown },
  idleMs: number,
) {
  const result = await backupComputer(computer.id)
  if (!result.ok && result.error !== 'its runner cannot back up')
    console.warn(`idle computer ${computer.id} not backed up before its stop: ${result.error}`)
  const busy = await prisma.session.count({
    where: { computerId: computer.id, status: 'running' },
  })
  const since = currentHub(computer.workspaceId).lastActiveAt(computer.id) ?? 0
  const current = await prisma.computer.findUnique({ where: { id: computer.id } })
  if (busy > 0 || Date.now() - since < idleMs || current?.status !== 'running') return
  console.log(`stopping idle computer ${computer.id}`)
  // A stop that waits (roomToStop) is kept alive again at once by the next minute's check.
  state().keptAlive.delete(computer.id)
  await stopComputer(current, { type: 'system', id: 'brigade' }).catch((error) =>
    console.error('idle stop failed', error),
  )
}

/** Workspaces with a cloud computer that is not stopped: its minute (cloudMinute) is due. */
export async function dueCloud() {
  if (!provider) return []
  const rows = await prisma.computer.findMany({
    where: { kind: 'cloud', status: { notIn: ['stopped', 'destroyed'] } },
    distinct: ['workspaceId'],
    select: { workspaceId: true },
  })
  return rows.map((r) => r.workspaceId)
}

/**
 * Each minute, for one workspace or all: computers without a plan shut down, idle ones stopped,
 * the others kept alive (src/jobs.ts).
 */
export async function cloudMinute(workspaceId?: string) {
  if (!provider) return
  await enforcePlans(workspaceId).catch((error) => {
    console.error(error)
    noteFailure('job:cloud-plans', error)
  })
  await stopIdle(workspaceId)
}
