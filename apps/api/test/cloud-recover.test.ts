import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { after, before, beforeEach, mock, test } from 'node:test'
import pg from 'pg'

// A cloud computer marked running whose runner stays away, on a machine boat no longer saves, is
// recovered (src/cloud.ts's recoverAway, src/runner-away.ts's recoveryStep). On Nov 6–7, the
// workspace computer's disk restore failed two minutes after a resume: boat saved nothing more,
// refused every stop without force, and kept it running, unreachable, for six hours. boat's API is
// faked, answering as a throwaway sandbox did on Nov 7; the database is the local one of
// apps/api/.env, in an organization of its own removed at the end. Without a database to reach,
// the tests that need one are skipped.
const fromEnvFile = () => {
  try {
    const line = readFileSync(new URL('../.env', import.meta.url), 'utf8')
      .split('\n')
      .find((l) => l.startsWith('DATABASE_URL='))
    return line?.slice('DATABASE_URL='.length).replace(/^"|"$/g, '') || undefined
  } catch {
    return undefined
  }
}
process.env.DATABASE_URL ??= fromEnvFile() ?? 'postgresql://test@localhost/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
process.env.BOAT_API_KEY = 'test'

async function reachable() {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  })
  try {
    await client.connect()
    await client.query('select "id" from "Computer" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database to reach (apps/api/.env DATABASE_URL)'

// boat, faked: a machine whose agent refuses every command, as on Nov 7, and that boat saved last
// at `saved` (by sandbox; long ago unless said).
const { BoatApi } = createRequire(
  new URL('../../../packages/providers/package.json', import.meta.url),
)('@boatdev/sdk') as typeof import('@boatdev/sdk')
const MIN = 60_000
const boat = {
  stops: [] as { sandbox: string; force: boolean }[],
  resumes: [] as string[],
  commands: [] as string[],
  recovers: [] as string[],
  /** New sandboxes made (a replacement's new VM). */
  creates: [] as string[],
  /** By sandbox: its state; ready unless said. */
  states: new Map<string, string>(),
  /** By sandbox: its last check (verified) and its last completed snapshot. */
  saved: new Map<string, { verified: Date | null; snapshot: Date | null }>(),
  /** What a recover answers: accepted, or a 409's code (as boat's baremetal machines do). */
  recoverAnswer: 'recover_unsupported' as string,
  /** Holds each recover's answer until it resolves. */
  answering: null as Promise<void> | null,
  /** Holds boat's answer about a sandbox until it resolves (once). */
  holding: null as { sandbox: string; until: Promise<void>; reached: () => void } | null,
  /** Sandboxes whose plain stop boat refuses (a machine it cannot save). */
  refuseStop: new Set<string>(),
  /** Sandboxes whose next stop fails on the way (a 503), once. */
  failStopOnce: new Set<string>(),
  /** By sandbox: what its machine answers a command; boat cannot reach it unless said. */
  answers: new Map<string, { exitCode: number; stdout: string; until?: Promise<void> }>(),
  /** The commands machines with an answer ran. */
  ran: [] as { sandbox: string; command: string }[],
  /** Sandboxes whose next resume fails (a 400), once: brought up all the same, or left down. */
  refuseResumeOnce: new Map<string, 'up' | 'down'>(),
  /** Called as a resume is refused, before boat answers. */
  onRefusedResume: null as ((sandbox: string) => void) | null,
}
const longAgo = () => new Date(Date.now() - 2 * 60 * MIN)
const conflict = (code: string) =>
  Object.assign(new Error('Response returned an error code'), {
    response: new Response(JSON.stringify({ ok: false, status: 409, code, error: { code } }), {
      status: 409,
      headers: { 'content-type': 'application/json' },
    }),
  })
Object.assign(BoatApi.prototype, {
  get: async ({ sandboxId }: { sandboxId: string }) => {
    if (boat.holding?.sandbox === sandboxId) {
      const held = boat.holding
      boat.holding = null
      held.reached()
      await held.until
    }
    const saved = boat.saved.get(sandboxId) ?? { verified: longAgo(), snapshot: longAgo() }
    return {
      sandbox: {
        id: sandboxId,
        state: boat.states.get(sandboxId) ?? 'ready',
        health: 'ok',
        snapshotCompletedAt: saved.snapshot,
        snapshotVerifiedAt: saved.verified,
      },
    }
  },
  update: async () => ({}),
  stop: async ({
    sandboxId,
    stopRequest,
  }: {
    sandboxId: string
    stopRequest?: { force?: boolean }
  }) => {
    boat.stops.push({ sandbox: sandboxId, force: stopRequest?.force === true })
    if (boat.failStopOnce.delete(sandboxId))
      throw Object.assign(new Error('Response returned an error code'), {
        response: new Response('unavailable', { status: 503 }),
      })
    if (boat.refuseStop.has(sandboxId) && stopRequest?.force !== true)
      throw conflict('snapshot_failing')
    boat.states.set(sandboxId, 'archived')
    return {}
  },
  resume: async ({ sandboxId }: { sandboxId: string }) => {
    boat.resumes.push(sandboxId)
    const refused = boat.refuseResumeOnce.get(sandboxId)
    boat.refuseResumeOnce.delete(sandboxId)
    if (refused !== 'down') boat.states.delete(sandboxId)
    if (refused) boat.onRefusedResume?.(sandboxId)
    if (refused)
      throw Object.assign(new Error('Response returned an error code'), {
        response: new Response('bad request', { status: 400 }),
      })
    return {}
  },
  recover: async ({ sandboxId }: { sandboxId: string }) => {
    boat.recovers.push(sandboxId)
    await boat.answering
    if (boat.recoverAnswer !== 'accept') throw conflict(boat.recoverAnswer)
    return { ok: true, status: 'recovering' }
  },
  create: async () => {
    const sandboxId = `sb-new-${randomUUID().slice(0, 8)}`
    boat.creates.push(sandboxId)
    return { sandbox: { id: sandboxId, state: 'ready' } }
  },
  command: async ({
    sandboxId,
    commandRequest,
  }: {
    sandboxId: string
    commandRequest: { command: string }
  }) => {
    boat.commands.push(sandboxId)
    const answer = boat.answers.get(sandboxId)
    if (!answer) throw new Error('the sandbox agent is not reachable')
    boat.ran.push({ sandbox: sandboxId, command: commandRequest.command })
    await answer.until
    return { exitCode: answer.exitCode, stdout: answer.stdout, stderr: '' }
  },
})

const { prisma } = await import('../src/db.js')
const cloud = await import('../src/cloud.js')
const {
  AUTO_REPLACE_BURST,
  AUTO_REPLACE_LIMIT,
  REACHABLE_REPLACE_MS,
  RECOVER_AFTER_MS,
  RECOVER_AGAIN_MS,
  RECOVER_LIMIT,
  RECOVER_WAIT_MS,
  UNSAVED_MS,
  awayFor,
  recoveryStep,
} = await import('../src/runner-away.js')
type RunnerAway = import('../src/runner-away.js').RunnerAway
const { computerProblem } = await import('../src/ops/checks.js')
const { onFailureError } = await import('../src/ops/failures.js')
const { AUTOMATIC_REPLACEMENT, drive, replaceAutomatically } =
  await import('../src/cloud-replace.js')
const { localHub } = await import('../src/hub/memory-host.js')
const { inWorkspaceHub, fakeRunner } = await import('./in-hub.js')

const id = randomUUID().slice(0, 8)
const organizationId = `org-cloud-recover-${id}`
let workspaceId = ''

before(async () => {
  if (skip) return
  await prisma.organization.create({
    data: { id: organizationId, name: organizationId, slug: organizationId },
  })
  workspaceId = (await prisma.workspace.create({ data: { organizationId, name: 'recover' } })).id
})

// What boat answers is set by each test that needs another: never carried from one to the next.
// Nor its automatic replacements, counted across Brigade (AUTO_REPLACE_BURST).
beforeEach(async () => {
  boat.recoverAnswer = 'recover_unsupported'
  boat.answering = null
  if (!skip)
    await prisma.computerReplacement.deleteMany({
      where: { organizationId, memberId: AUTOMATIC_REPLACEMENT },
    })
})

after(async () => {
  if (skip) return
  await prisma.organization.deleteMany({ where: { id: organizationId } })
  await prisma.$disconnect()
})

/** The workspace's cloud computer, marked running `minutesAgo`, with no runner connected. */
async function runningComputer(minutesAgo: number) {
  const computer = await prisma.computer.create({
    data: {
      organizationId,
      workspaceId,
      kind: 'cloud',
      name: 'Cloud computer',
      status: 'running',
      providerRef: { provider: 'boat', id: `sb-${randomUUID().slice(0, 8)}` },
    },
  })
  await prisma.runner.create({
    data: { organizationId, workspaceId, computerId: computer.id, tokenHash: randomUUID() },
  })
  return marked(computer.id, minutesAgo)
}

/** Its row as it is, its status last changed `minutesAgo`. */
async function marked(computerId: string, minutesAgo: number) {
  const at = new Date(Date.now() - minutesAgo * MIN)
  await prisma.$executeRaw`UPDATE "Computer" SET "updatedAt" = ${at} WHERE "id" = ${computerId}`
  return prisma.computer.findUniqueOrThrow({ where: { id: computerId } })
}

const sandboxOf = (computer: { providerRef: unknown }) =>
  (computer.providerRef as { id: string }).id

const statusOf = async (computerId: string) =>
  (await prisma.computer.findUniqueOrThrow({ where: { id: computerId } })).status

/** Wait for a computer to reach a status: its start runs in the background. */
async function until(computerId: string, status: string) {
  const statusOf = async () =>
    (await prisma.computer.findUniqueOrThrow({ where: { id: computerId } })).status
  for (let i = 0; i < 200 && (await statusOf()) !== status; i++)
    await new Promise((resolve) => setTimeout(resolve, 20))
  return statusOf()
}

const inHub = <T>(fn: () => T) => inWorkspaceHub(workspaceId, fn)

/** boat saved the computer's disk last `minutesAgo` (a check and a snapshot then), or never. */
function savedAgo(computer: { providerRef: unknown }, minutesAgo: number | null) {
  const at = minutesAgo === null ? null : new Date(Date.now() - minutesAgo * MIN)
  boat.saved.set(sandboxOf(computer), { verified: at, snapshot: at })
}

const stopsOf = (computer: { providerRef: unknown }) =>
  boat.stops.filter((s) => s.sandbox === sandboxOf(computer))

test('how long a runner is away counts from its status change too', () => {
  const now = Date.now()
  assert.equal(awayFor(null, { updatedAt: new Date(now - 60 * MIN) }, now), 0)
  // Away for an hour, but its computer was restarted 5 minutes ago: 5 minutes.
  assert.equal(
    awayFor({ since: now - 60 * MIN }, { updatedAt: new Date(now - 5 * MIN) }, now),
    5 * MIN,
  )
  assert.equal(
    awayFor({ since: now - 20 * MIN }, { updatedAt: new Date(now - 60 * MIN) }, now),
    20 * MIN,
  )
})

test('what Brigade does for a runner away, from what boat last saved', () => {
  const now = Date.now()
  const away = { since: now - 60 * MIN, restarts: 0 }
  const lost = {
    awayMs: RECOVER_AFTER_MS,
    savedAt: now - UNSAVED_MS,
    snapshotAt: now - UNSAVED_MS,
    diskFull: false,
    replaced: 0,
    now,
  }
  // Nov 6, 23:23: its runner away 20 minutes, nothing saved since 23:01: boat is asked first.
  assert.equal(recoveryStep(away, lost), 'recover')
  // Away for less, or boat still saving it (its machine answers: its runner is the trouble, and a
  // new VM would not help): nothing.
  assert.equal(recoveryStep(away, { ...lost, awayMs: RECOVER_AFTER_MS - 1 }), 'none')
  assert.equal(recoveryStep(away, { ...lost, savedAt: now - UNSAVED_MS + MIN }), 'none')
  // Saved lately, but none of its commands reached it for UNSAVED_MS (Nov 18: boat's snapshots
  // went on for 34 minutes after a resume whose machine never ran a command): as unsaved.
  const saving = { ...lost, savedAt: now - MIN }
  assert.equal(recoveryStep({ ...away, unreachedSince: now - UNSAVED_MS }, saving), 'recover')
  assert.equal(recoveryStep({ ...away, unreachedSince: now - UNSAVED_MS + MIN }, saving), 'none')
  // boat cannot power-cycle it (its baremetal machines), or could not: stopped with its last
  // snapshot and started again, which keeps its whole disk.
  const impossible = { ...away, recover: 'impossible' as const, recoverAskedAt: now }
  assert.equal(recoveryStep(impossible, lost), 'restart')
  // boat power-cycles it: its runner is waited for, then the same.
  const recovering = { ...away, recover: 'recovering' as const, recoverAskedAt: now }
  assert.equal(recoveryStep(recovering, lost), 'none')
  assert.equal(recoveryStep(recovering, { ...lost, now: now + RECOVER_WAIT_MS }), 'restart')
  // Still away after RECOVER_LIMIT restarts (Nov 18: three on the same host, its restore stuck at
  // 15%): moved to a new VM.
  assert.equal(recoveryStep({ ...impossible, restarts: RECOVER_LIMIT }, lost), 'replace')
  // Nothing to restart from, or a full disk boat would not start again: moved at once.
  assert.equal(recoveryStep(impossible, { ...lost, snapshotAt: null }), 'replace')
  assert.equal(recoveryStep(impossible, { ...lost, savedAt: null, snapshotAt: null }), 'replace')
  assert.equal(recoveryStep(impossible, { ...lost, diskFull: true }), 'replace')
  // boat reaches it though it does not save it (a full disk?): asked again later, and moved once
  // it has stayed so for REACHABLE_REPLACE_MS.
  const reachable = { ...away, recover: 'reachable' as const, recoverAskedAt: now }
  assert.equal(recoveryStep(reachable, lost), 'none')
  assert.equal(recoveryStep(reachable, { ...lost, now: now + RECOVER_AGAIN_MS }), 'recover')
  assert.equal(
    recoveryStep(reachable, { ...lost, awayMs: RECOVER_AFTER_MS + REACHABLE_REPLACE_MS }),
    'replace',
  )
  // Moved AUTO_REPLACE_LIMIT times lately: its new VMs do not stay up either, left to operators.
  const many = { ...lost, replaced: AUTO_REPLACE_LIMIT }
  assert.equal(recoveryStep({ ...impossible, restarts: RECOVER_LIMIT }, many), 'give-up')
  assert.equal(recoveryStep(impossible, { ...many, snapshotAt: null }), 'give-up')
  assert.equal(
    recoveryStep({ ...impossible, restarts: 1, gaveUp: true, gaveUpAt: now }, lost),
    'none',
  )
  // Given up by the three-restart ladder before (`gaveUp` alone): not given up any more.
  assert.equal(recoveryStep({ ...impossible, restarts: 3, gaveUp: true }, lost), 'replace')
})

test(
  'a machine boat no longer saves is stopped with its last snapshot and started again',
  { skip },
  async () => {
    const computer = await runningComputer(30)
    const sandbox = sandboxOf(computer)
    const hub = localHub(workspaceId)
    // Nov 6 at 23:24: its runner away for 21 minutes, boat's last save 23 minutes ago.
    hub.runnerAway(computer.id, Date.now() - RECOVER_AFTER_MS - MIN)
    savedAgo(computer, 23)

    await inHub(() => cloud.checkIdle(computer))
    // Its service was started for it, not waited for (boat held such commands 10 minutes on Nov
    // 18): boat refused, as on Nov 7. Its disk was not asked about before the stop: nothing
    // reaches it.
    for (let i = 0; i < 100 && !boat.commands.includes(sandbox); i++)
      await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(
      boat.commands.filter((c) => c === sandbox),
      [sandbox],
    )
    // boat was asked to recover it, could not, and it was stopped with its last snapshot.
    assert.deepEqual(
      boat.recovers.filter((r) => r === sandbox),
      [sandbox],
    )
    assert.deepEqual(stopsOf(computer), [{ sandbox, force: true }])
    // Then started again, and marked running once boat has it up.
    assert.equal(await until(computer.id, 'running'), 'running')
    assert.deepEqual(boat.resumes, [sandbox])
    assert.equal(hub.runnerAway(computer.id)?.restarts, 1)
    assert.equal(hub.runnerAway(computer.id)?.recover, undefined)
    // Its start's audit is written once it is marked running.
    const actions = async () =>
      (
        await prisma.auditEntry.findMany({
          where: { targetId: computer.id },
          orderBy: { at: 'asc' },
          select: { action: true },
        })
      ).map((a) => a.action)
    for (let i = 0; i < 100 && (await actions()).length < 2; i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(await actions(), ['computer.stopped', 'computer.started'])

    // Just started again: nothing before RECOVER_AFTER_MS from then, though away for longer.
    let row = await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } })
    assert.equal(
      await inHub(() => cloud.recoverAway(row, Date.now() + RECOVER_AFTER_MS - MIN)),
      false,
    )
    assert.equal(stopsOf(computer).length, 1)

    // Still away and unsaved after it (Nov 18: three restarts on the same host, its restore stuck
    // at 15%): moved to a new VM by itself, as a member's Replace cloud computer does. Its old VM
    // is stopped with force (boat refuses a plain stop to a machine it has not saved for 30
    // minutes), kept on the replacement, never destroyed.
    row = await marked(computer.id, 21)
    assert.equal(await inHub(() => cloud.recoverAway(row)), true)
    const replacement = async () =>
      prisma.computerReplacement.findFirst({ where: { computerId: computer.id } })
    for (let i = 0; i < 200 && (await replacement())?.phase !== 'creating'; i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    const made = await replacement()
    assert.equal(made?.phase, 'creating')
    assert.equal(made?.memberId, AUTOMATIC_REPLACEMENT)
    assert.equal(made?.backup, 'not backed up: it was offline, its latest backups are used')
    assert.deepEqual(made?.oldProviderRef, { provider: 'boat', id: sandbox })
    assert.equal(stopsOf(computer).length, 2)
    assert.deepEqual(stopsOf(computer).at(-1), { sandbox, force: true })
    // Never started again meanwhile: only the restart resumed it.
    assert.deepEqual(boat.resumes, [sandbox])
    const after = await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } })
    assert.notDeepEqual(after.providerRef, computer.providerRef)
    // Asked for by Brigade, said so in its audit.
    const asked = await prisma.auditEntry.findFirst({
      where: { targetId: computer.id, action: 'computer.replace_requested' },
    })
    assert.equal(asked?.actorType, 'system')
    // Being replaced: not replaced again.
    assert.equal(await inHub(() => replaceAutomatically(after)), 'no')
    assert.equal(await prisma.computerReplacement.count({ where: { computerId: computer.id } }), 1)
    // Its new VM's making ends (it fails here: this boat runs no command), then the replacement.
    for (let i = 0; i < 200 && (await statusOf(computer.id)) === 'creating'; i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    await prisma.computerReplacement.updateMany({
      where: { computerId: computer.id },
      data: { phase: 'done' },
    })
    await prisma.computer.update({
      where: { id: computer.id },
      data: { status: 'running', providerRef: computer.providerRef as never },
    })

    // Moved AUTO_REPLACE_LIMIT times lately and still away: left to operators, and its alert says
    // so.
    await prisma.computerReplacement.create({
      data: {
        organizationId,
        workspaceId,
        computerId: computer.id,
        memberId: AUTOMATIC_REPLACEMENT,
        phase: 'done',
      },
    })
    localHub(workspaceId).noteAwayRestart(computer.id)
    row = await marked(computer.id, 60)
    assert.equal(await inHub(() => cloud.recoverAway(row)), false)
    assert.equal(await prisma.computerReplacement.count({ where: { computerId: computer.id } }), 2)
    assert.equal(hub.runnerAway(computer.id)?.gaveUp, true)
    const alert = computerProblem(
      { ...row, workspace: { name: 'recover' } },
      false,
      awayFor(hub.runnerAway(computer.id), row),
      Date.now(),
      hub.runnerAway(computer.id),
    )
    assert.equal(alert?.severity, 'warning')
    assert.match(alert?.detail ?? '', /moved it to a new VM 2 times within 6 h, and no longer does/)

    // Its runner connects: nothing is away any more, and nothing is done.
    const runner = await fakeRunner({ organizationId, workspaceId }, computer.id)
    assert.equal(hub.runnerAway(computer.id), null)
    assert.equal(await inHub(() => cloud.recoverAway(row)), false)
    runner.close()
  },
)

test(
  'a machine boat still saves but gets no command to is recovered all the same',
  { skip },
  async () => {
    const computer = await runningComputer(30)
    const sandbox = sandboxOf(computer)
    const hub = localHub(workspaceId)
    hub.runnerAway(computer.id, Date.now() - RECOVER_AFTER_MS - MIN)
    savedAgo(computer, 2)
    // Its runner's service start never reaches it (boat refuses, or holds it until it times out).
    // In use: not stopped as idle meanwhile.
    hub.touch(computer.id)
    await inHub(() => cloud.checkIdle(computer))
    for (let i = 0; i < 100 && hub.runnerAway(computer.id)?.unreachedSince === undefined; i++)
      await new Promise((resolve) => setTimeout(resolve, 10))
    const since = hub.runnerAway(computer.id)?.unreachedSince
    assert.ok(since !== undefined)
    // boat still saves it: nothing yet, until its commands have not reached it for UNSAVED_MS.
    const before = boat.recovers.filter((r) => r === sandbox).length
    const savedAt = (at: number) =>
      boat.saved.set(sandbox, {
        verified: new Date(at - 2 * MIN),
        snapshot: new Date(at - 2 * MIN),
      })
    savedAt(since + UNSAVED_MS - MIN)
    assert.equal(await inHub(() => cloud.recoverAway(computer, since + UNSAVED_MS - MIN)), false)
    savedAt(since + UNSAVED_MS)
    assert.equal(await inHub(() => cloud.recoverAway(computer, since + UNSAVED_MS)), true)
    assert.equal(boat.recovers.filter((r) => r === sandbox).length, before + 1)
    assert.deepEqual(stopsOf(computer), [{ sandbox, force: true }])
    assert.equal(await until(computer.id, 'running'), 'running')
    // A command that reaches it, whatever it answers, ends that.
    hub.noteAwayUnreached(computer.id, Date.now())
    hub.noteAwayReached(computer.id)
    assert.equal(hub.runnerAway(computer.id)?.unreachedSince, undefined)
  },
)

test(
  'a runner whose install a restore broke is installed again, at most once an hour, and the team told',
  { skip },
  async () => {
    const computer = await runningComputer(30)
    const sandbox = sandboxOf(computer)
    const hub = localHub(workspaceId)
    // Dec 4: its wrapper gone after a resume, boat went on saving the disk and running commands.
    hub.runnerAway(computer.id, Date.now() - 10 * MIN)
    savedAgo(computer, 1)
    boat.answers.set(sandbox, { exitCode: 0, stdout: 'reinstalling\nreinstalled\n' })
    const told: string[] = []
    onFailureError((kind, error) => {
      if (error.message.includes(computer.id)) told.push(kind)
    })
    const started = (n: number) => boat.ran.filter((r) => r.sandbox === sandbox).length >= n
    const check = async (n: number) => {
      hub.touch(computer.id)
      await inHub(() => cloud.checkIdle(computer))
      for (let i = 0; i < 200 && !started(n); i++)
        await new Promise((resolve) => setTimeout(resolve, 10))
      // Its answer handled: the failure noted, the audit written.
      await new Promise((resolve) => setTimeout(resolve, 50))
      return boat.ran.filter((r) => r.sandbox === sandbox)[n - 1]?.command ?? ''
    }
    const now = Date.now()
    mock.timers.enable({ apis: ['Date'], now })
    try {
      assert.match(await check(1), /^if \[ 1 = 0 \]/m)
      assert.deepEqual(told, ['cloud:runner-reinstalled'])
      const audited = await prisma.auditEntry.count({
        where: { organizationId, action: 'runner.reinstalled', targetId: computer.id },
      })
      assert.equal(audited, 1)
      // Still away 10 minutes later: its service started again, its install not touched.
      boat.answers.set(sandbox, { exitCode: 0, stdout: '' })
      mock.timers.setTime(now + 10 * MIN)
      assert.match(await check(2), /^if \[ 0 = 0 \]/m)
      // An hour after: may be installed again; this time it fails, and the team hears of that.
      boat.answers.set(sandbox, { exitCode: 1, stdout: 'reinstalling\n' })
      mock.timers.setTime(now + 70 * MIN)
      assert.match(await check(3), /^if \[ 1 = 0 \]/m)
      assert.deepEqual(told, ['cloud:runner-reinstalled', 'cloud:runner-reinstall-failed'])
      // Tried, though failed: held back for the next hour too.
      boat.answers.set(sandbox, { exitCode: 0, stdout: '' })
      mock.timers.setTime(now + 80 * MIN)
      assert.match(await check(4), /^if \[ 0 = 0 \]/m)
    } finally {
      mock.timers.reset()
      boat.answers.delete(sandbox)
    }
  },
)

test('a reinstall boat has not finished is not joined by another start', { skip }, async () => {
  const computer = await runningComputer(30)
  const sandbox = sandboxOf(computer)
  const hub = localHub(workspaceId)
  hub.runnerAway(computer.id, Date.now() - 10 * MIN)
  savedAgo(computer, 1)
  let finish = () => {}
  const until = new Promise<void>((resolve) => (finish = resolve))
  boat.answers.set(sandbox, { exitCode: 0, stdout: 'reinstalling\nreinstalled\n', until })
  const ran = () => boat.ran.filter((r) => r.sandbox === sandbox).length
  const now = Date.now()
  mock.timers.enable({ apis: ['Date'], now })
  try {
    hub.touch(computer.id)
    await inHub(() => cloud.checkIdle(computer))
    for (let i = 0; i < 200 && ran() < 1; i++)
      await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(ran(), 1)
    // 6 minutes on, boat still running the install (a command may take 10): no second one.
    mock.timers.setTime(now + 6 * MIN)
    hub.touch(computer.id)
    await inHub(() => cloud.checkIdle(computer))
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(ran(), 1)
    finish()
    await new Promise((resolve) => setTimeout(resolve, 100))
    // Once it ended, the next minute's check may start it again (here, only start it).
    boat.answers.set(sandbox, { exitCode: 0, stdout: '' })
    mock.timers.setTime(now + 12 * MIN)
    hub.touch(computer.id)
    await inHub(() => cloud.checkIdle(computer))
    for (let i = 0; i < 200 && ran() < 2; i++)
      await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(ran(), 2)
    assert.match(boat.ran.filter((r) => r.sandbox === sandbox)[1]!.command, /^if \[ 0 = 0 \]/m)
  } finally {
    finish()
    mock.timers.reset()
    boat.answers.delete(sandbox)
  }
})

test('a machine boat still saves is left as it is, its runner away or not', { skip }, async () => {
  const computer = await runningComputer(60)
  const hub = localHub(workspaceId)
  hub.runnerAway(computer.id, Date.now() - 45 * MIN)
  // Nov 7 at 11:05: a resumed machine stalled, boat's checks went on, and it came back by itself.
  savedAgo(computer, 4)
  assert.equal(await inHub(() => cloud.recoverAway(computer)), false)
  assert.deepEqual(
    boat.recovers.filter((r) => r === sandboxOf(computer)),
    [],
  )
  assert.deepEqual(stopsOf(computer), [])
  // Away for less than RECOVER_AFTER_MS: boat is not even asked what it saved.
  const fresh = await runningComputer(60)
  savedAgo(fresh, 60)
  const now = Date.now()
  hub.runnerAway(fresh.id, now)
  assert.equal(await inHub(() => cloud.recoverAway(fresh, now + RECOVER_AFTER_MS - MIN)), false)
  assert.deepEqual(stopsOf(fresh), [])
})

test(
  'a power-cycle boat accepts is waited for; a machine it reaches is left as it is',
  { skip },
  async () => {
    const hub = localHub(workspaceId)
    const recovered = await runningComputer(30)
    hub.runnerAway(recovered.id, Date.now() - RECOVER_AFTER_MS - MIN)
    savedAgo(recovered, 25)
    boat.recoverAnswer = 'accept'
    const now = Date.now()
    assert.equal(await inHub(() => cloud.recoverAway(recovered, now)), true)
    assert.equal(hub.runnerAway(recovered.id)?.recover, 'recovering')
    assert.deepEqual(stopsOf(recovered), [])
    // Not back RECOVER_WAIT_MS later, and still unsaved: stopped with its last snapshot.
    assert.equal(
      await inHub(() => cloud.recoverAway(recovered, now + RECOVER_WAIT_MS - MIN)),
      false,
    )
    assert.equal(await inHub(() => cloud.recoverAway(recovered, now + RECOVER_WAIT_MS)), true)
    assert.deepEqual(stopsOf(recovered), [{ sandbox: sandboxOf(recovered), force: true }])
    assert.equal(boat.recovers.filter((r) => r === sandboxOf(recovered)).length, 1)
    assert.equal(await until(recovered.id, 'running'), 'running')

    // A power-cycle after which boat saves the machine again, its runner still away: nothing more
    // is done, and its alert no longer says boat is power-cycling it once the wait is over.
    const cycled = await runningComputer(30)
    hub.runnerAway(cycled.id, Date.now() - RECOVER_AFTER_MS - MIN)
    savedAgo(cycled, 25)
    assert.equal(await inHub(() => cloud.recoverAway(cycled, now)), true)
    const later = now + RECOVER_WAIT_MS + 30 * MIN
    const savedAgain = new Date(later - MIN)
    boat.saved.set(sandboxOf(cycled), { verified: savedAgain, snapshot: savedAgain })
    assert.equal(await inHub(() => cloud.recoverAway(cycled, later)), false)
    assert.deepEqual(stopsOf(cycled), [])
    const detail = (at: number) =>
      computerProblem(
        { ...cycled, workspace: { name: 'recover' } },
        false,
        awayFor(hub.runnerAway(cycled.id), cycled, at),
        at,
        hub.runnerAway(cycled.id),
      )?.detail ?? ''
    assert.match(detail(now + MIN), /boat is power-cycling its machine/)
    assert.doesNotMatch(detail(later), /power-cycling/)

    // boat reaches the machine though it does not save it: nothing stopped, asked again later.
    const reached = await runningComputer(30)
    hub.runnerAway(reached.id, Date.now() - RECOVER_AFTER_MS - MIN)
    savedAgo(reached, 25)
    boat.recoverAnswer = 'sandbox_is_reachable'
    assert.equal(await inHub(() => cloud.recoverAway(reached, now)), false)
    assert.equal(await inHub(() => cloud.recoverAway(reached, now + RECOVER_WAIT_MS)), false)
    assert.equal(boat.recovers.filter((r) => r === sandboxOf(reached)).length, 1)
    assert.equal(await inHub(() => cloud.recoverAway(reached, now + RECOVER_AGAIN_MS)), false)
    assert.equal(boat.recovers.filter((r) => r === sandboxOf(reached)).length, 2)
    assert.deepEqual(stopsOf(reached), [])
  },
)

test(
  'without a snapshot to restart from, or on a full disk, moved to a new VM at once',
  { skip },
  async () => {
    const hub = localHub(workspaceId)
    const replacementOf = (computerId: string) =>
      prisma.computerReplacement.findFirst({ where: { computerId } })
    const switched = async (computerId: string) => {
      for (let i = 0; i < 200 && (await replacementOf(computerId))?.phase !== 'creating'; i++)
        await new Promise((resolve) => setTimeout(resolve, 20))
      return replacementOf(computerId)
    }
    // Never saved: no restart, which would lose its whole disk; a new VM, its old one stopped
    // without force, for the same reason.
    const never = await runningComputer(30)
    hub.runnerAway(never.id, Date.now() - RECOVER_AFTER_MS - MIN)
    savedAgo(never, null)
    assert.equal(await inHub(() => cloud.recoverAway(never)), true)
    assert.equal((await switched(never.id))?.memberId, AUTOMATIC_REPLACEMENT)
    assert.deepEqual(stopsOf(never), [{ sandbox: sandboxOf(never), force: false }])
    assert.ok(!boat.resumes.includes(sandboxOf(never)))

    // A full disk, which boat would not start again: a new VM, its old one stopped with force.
    const full = await runningComputer(30)
    await prisma.computer.update({
      where: { id: full.id },
      data: { disk: { used: 0.91, since: new Date().toISOString(), at: new Date().toISOString() } },
    })
    const row = await marked(full.id, 30)
    hub.runnerAway(full.id, Date.now() - RECOVER_AFTER_MS - MIN)
    savedAgo(full, 25)
    assert.equal(await inHub(() => cloud.recoverAway(row)), true)
    assert.equal((await switched(full.id))?.memberId, AUTOMATIC_REPLACEMENT)
    assert.deepEqual(stopsOf(full), [{ sandbox: sandboxOf(full), force: true }])
    assert.ok(!boat.resumes.includes(sandboxOf(full)))
  },
)

test('stopped on purpose, a computer is not awaited any more', { skip }, async () => {
  const hub = localHub(workspaceId)
  const computer = await runningComputer(30)
  hub.runnerAway(computer.id, Date.now() - RECOVER_AFTER_MS - MIN)
  hub.noteAwayRecover(computer.id, 'impossible')
  // Its idle stop, a member's.
  await inHub(() =>
    cloud.stopComputer(computer, { type: 'system', id: 'brigade' }, { force: true }),
  )
  assert.equal(hub.runnerAway(computer.id)?.recover, undefined)
  assert.equal(hub.runnerAway(computer.id)?.restarts, 0)
})

test('one recovery at a time for a computer', { skip }, async () => {
  const computer = await runningComputer(30)
  const hub = localHub(workspaceId)
  hub.runnerAway(computer.id, Date.now() - RECOVER_AFTER_MS - MIN)
  savedAgo(computer, 25)
  // boat's answer waits; the next minute's check comes meanwhile (Nov 18: two restarts 55
  // seconds apart, from two checks that read the computer before either changed it).
  let answer!: () => void
  boat.answering = new Promise((resolve) => (answer = resolve))
  const first = inHub(() => cloud.recoverAway(computer))
  for (let i = 0; i < 100 && !boat.recovers.includes(sandboxOf(computer)); i++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  const second = inHub(() => cloud.recoverAway(computer))
  await new Promise((resolve) => setTimeout(resolve, 50))
  answer()
  boat.answering = null
  assert.equal(await second, false)
  assert.equal(await first, true)
  assert.equal(boat.recovers.filter((r) => r === sandboxOf(computer)).length, 1)
  assert.equal(stopsOf(computer).length, 1)
  assert.equal(await until(computer.id, 'running'), 'running')
})

test(
  'many computers replaced at once: boat is failing, not one machine, and it is waited out',
  { skip },
  async () => {
    const computer = await runningComputer(30)
    const hub = localHub(workspaceId)
    hub.runnerAway(computer.id, Date.now() - RECOVER_AFTER_MS - MIN)
    hub.noteAwayRestart(computer.id)
    savedAgo(computer, 25)
    // Five others replaced by Brigade in the last half hour.
    const others = await Promise.all(Array.from({ length: 5 }, () => runningComputer(30)))
    await prisma.computerReplacement.createMany({
      data: others.map((other) => ({
        organizationId,
        workspaceId,
        computerId: other.id,
        memberId: AUTOMATIC_REPLACEMENT,
        phase: 'done',
      })),
    })
    const row = await marked(computer.id, 30)
    assert.equal(await inHub(() => cloud.recoverAway(row)), false)
    assert.equal(await prisma.computerReplacement.count({ where: { computerId: computer.id } }), 0)
    assert.equal(hub.runnerAway(computer.id)?.gaveUp, undefined)
    // Asked again each minute: once they are older, it is replaced.
    await prisma.computerReplacement.updateMany({
      where: { computerId: { in: others.map((o) => o.id) } },
      data: { createdAt: new Date(Date.now() - 60 * MIN) },
    })
    assert.equal(await inHub(() => cloud.recoverAway(row)), true)
    assert.equal(await prisma.computerReplacement.count({ where: { computerId: computer.id } }), 1)
    await prisma.computerReplacement.deleteMany({
      where: { computerId: { in: others.map((o) => o.id) } },
    })
  },
)

test('an old VM being replaced is never started again', { skip }, async () => {
  const computer = await runningComputer(30)
  const sandbox = sandboxOf(computer)
  await prisma.computerReplacement.create({
    data: {
      organizationId,
      workspaceId,
      computerId: computer.id,
      memberId: AUTOMATIC_REPLACEMENT,
      phase: 'backing_up',
    },
  })
  // Its replacement stopped it, before switching it to a new VM: the minute's check would mark
  // it stopped, and start it again with a thread running (Nov 18, 23:06); so would a message.
  boat.states.set(sandbox, 'archived')
  await inHub(() => cloud.checkIdle(computer))
  await inHub(() => cloud.ensureRunning(computer.id))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(!boat.resumes.includes(sandbox))
  assert.equal(await statusOf(computer.id), 'running')
})

// On Dec 14 and 15, a start's wait for boat ran out while boat brought the workspace computer up:
// marked down (a critical alert) though it was up minutes later. Up at boat once its start
// failed, it is running, and its runner's hello or the idle check takes it from there.
test(
  'a start that fails while boat brings the computer up leaves it running',
  { skip },
  async () => {
    const computer = await runningComputer(30)
    await prisma.computer.update({ where: { id: computer.id }, data: { status: 'stopped' } })
    const sandbox = sandboxOf(computer)
    boat.states.set(sandbox, 'archived')
    boat.refuseResumeOnce.set(sandbox, 'up')
    await inHub(() => cloud.ensureRunning(computer.id))
    for (let i = 0; i < 100 && (await statusOf(computer.id)) === 'starting'; i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(boat.resumes.includes(sandbox))
    assert.equal(await statusOf(computer.id), 'running')
    // Still down at boat once its start failed: in error, as before.
    const other = await runningComputer(30)
    await prisma.computer.update({ where: { id: other.id }, data: { status: 'stopped' } })
    boat.states.set(sandboxOf(other), 'archived')
    boat.refuseResumeOnce.set(sandboxOf(other), 'down')
    await inHub(() => cloud.ensureRunning(other.id))
    assert.equal(await until(other.id, 'error'), 'error')
  },
)

// Review of the change above: a stop while its start's failure asks boat how the computer is (its
// plan ended, say) is kept, not overwritten with error.
test('a stop while a failed start asks boat is kept', { skip }, async () => {
  const computer = await runningComputer(30)
  await prisma.computer.update({ where: { id: computer.id }, data: { status: 'stopped' } })
  const sandbox = sandboxOf(computer)
  boat.states.set(sandbox, 'archived')
  boat.refuseResumeOnce.set(sandbox, 'down')
  let reached!: () => void
  const asked = new Promise<void>((resolve) => (reached = resolve))
  let release!: () => void
  boat.onRefusedResume = (id) => {
    boat.holding = { sandbox: id, until: new Promise((resolve) => (release = resolve)), reached }
  }
  try {
    await inHub(() => cloud.ensureRunning(computer.id))
    await asked
    await prisma.computer.update({ where: { id: computer.id }, data: { status: 'stopped' } })
    release()
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(await statusOf(computer.id), 'stopped')
  } finally {
    boat.onRefusedResume = null
  }
})

// Review: a stop while a start is under way (its plan ended, say) is never undone by its resume.
test('a computer stopped while its start waits is not resumed', { skip }, async () => {
  const computer = await runningComputer(30)
  await prisma.computer.update({ where: { id: computer.id }, data: { status: 'stopped' } })
  const sandbox = sandboxOf(computer)
  boat.states.set(sandbox, 'archived')
  await inHub(() => cloud.ensureRunning(computer.id))
  // The start's first read of boat waits while the computer is stopped.
  let reached!: () => void
  const asked = new Promise<void>((resolve) => (reached = resolve))
  let release!: () => void
  boat.holding = { sandbox, until: new Promise((resolve) => (release = resolve)), reached }
  await asked
  await prisma.computer.update({ where: { id: computer.id }, data: { status: 'stopped' } })
  release()
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.ok(!boat.resumes.includes(sandbox))
  assert.equal(await statusOf(computer.id), 'stopped')
})

test('a runner back while boat is asked is left running', { skip }, async () => {
  const computer = await runningComputer(30)
  const hub = localHub(workspaceId)
  hub.runnerAway(computer.id, Date.now() - RECOVER_AFTER_MS - MIN)
  savedAgo(computer, 25)
  // boat's answer waits; the runner says hello meanwhile.
  let answer!: () => void
  boat.answering = new Promise((resolve) => (answer = resolve))
  const recovering = inHub(() => cloud.recoverAway(computer))
  for (let i = 0; i < 100 && !boat.recovers.includes(sandboxOf(computer)); i++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  const runner = await fakeRunner({ organizationId, workspaceId }, computer.id)
  answer()
  boat.answering = null
  assert.equal(await recovering, false)
  assert.deepEqual(stopsOf(computer), [])
  assert.equal(
    (await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } })).status,
    'running',
  )
  assert.ok(hub.runners.has(computer.id))
  runner.close()
})

test('a hello gives a computer its restarts back', { skip }, async () => {
  const computer = await runningComputer(30)
  const hub = localHub(workspaceId)
  hub.runnerAway(computer.id, Date.now() - 60 * MIN)
  for (let i = 0; i < RECOVER_LIMIT; i++) hub.noteAwayRestart(computer.id)
  hub.noteAwayRecover(computer.id, 'reachable')
  assert.equal(hub.runnerAway(computer.id)?.restarts, RECOVER_LIMIT)
  // Its runner connects and goes again before anything reads it online.
  const runner = await fakeRunner({ organizationId, workspaceId }, computer.id)
  const conn = hub.runners.get(computer.id)!
  hub.runners.delete(computer.id)
  hub.takeOver(conn)
  runner.close()
  const away = hub.runnerAway(computer.id)
  assert.equal(away?.restarts, 0)
  assert.equal(away?.recover, undefined)
  assert.ok(Date.now() - away!.since < MIN)
})

/** Its automatic replacement, made as recoverAway makes it, and where it got to. */
const replacementOf = (computerId: string) =>
  prisma.computerReplacement.findFirst({ where: { computerId }, orderBy: { createdAt: 'desc' } })

test(
  'a start that passed the fence before a replacement does not resume the old VM',
  {
    skip,
  },
  async () => {
    const computer = await runningComputer(30)
    const sandbox = sandboxOf(computer)
    await prisma.computer.update({ where: { id: computer.id }, data: { status: 'stopped' } })
    boat.states.set(sandbox, 'archived')
    // A message wakes it; while boat is asked how it is, a replacement begins.
    let release!: () => void
    let reached!: () => void
    const asked = new Promise<void>((resolve) => (reached = resolve))
    boat.holding = { sandbox, until: new Promise((resolve) => (release = resolve)), reached }
    const waking = inHub(() => cloud.ensureRunning(computer.id))
    await asked
    await prisma.computerReplacement.create({
      data: {
        organizationId,
        workspaceId,
        computerId: computer.id,
        memberId: AUTOMATIC_REPLACEMENT,
        phase: 'backing_up',
      },
    })
    release()
    await waking
    // Its start asks again right before boat resumes it: cancelled.
    assert.equal(await inHub(() => cloud.startsSettled(computer.id, 5_000)), true)
    assert.ok(!boat.resumes.includes(sandbox))
  },
)

test(
  'automatic replacements in two workspaces at once stay within the fleet-wide cap',
  {
    skip,
  },
  async () => {
    const other = (await prisma.workspace.create({ data: { organizationId, name: 'other' } })).id
    const a = await runningComputer(30)
    const b = await prisma.computer.create({
      data: {
        organizationId,
        workspaceId: other,
        kind: 'cloud',
        name: 'Cloud computer',
        status: 'running',
        providerRef: { provider: 'boat', id: `sb-${randomUUID().slice(0, 8)}` },
      },
    })
    // AUTO_REPLACE_BURST - 1 replaced lately: room for one more only.
    const earlier = await Promise.all(
      Array.from({ length: AUTO_REPLACE_BURST - 1 }, () => runningComputer(30)),
    )
    await prisma.computerReplacement.createMany({
      data: earlier.map((c) => ({
        organizationId,
        workspaceId,
        computerId: c.id,
        memberId: AUTOMATIC_REPLACEMENT,
        phase: 'done',
      })),
    })
    const answers = await Promise.all([
      inHub(() => replaceAutomatically(a)),
      inWorkspaceHub(other, () => replaceAutomatically(b)),
    ])
    assert.deepEqual([...answers].sort(), ['burst', 'started'])
    await prisma.computerReplacement.deleteMany({
      where: { computerId: { in: [a.id, b.id, ...earlier.map((c) => c.id)] } },
    })
  },
)

test(
  'an automatic replacement whose runner came back is dropped, its VM left running',
  {
    skip,
  },
  async () => {
    const computer = await runningComputer(30)
    const row = await prisma.computerReplacement.create({
      data: {
        organizationId,
        workspaceId,
        computerId: computer.id,
        memberId: AUTOMATIC_REPLACEMENT,
        phase: 'backing_up',
        backup: 'not backed up: it was offline, its latest backups are used',
      },
    })
    // Its runner says hello while the replacement waits its turn: not stopped, no new VM.
    const runner = await fakeRunner({ organizationId, workspaceId }, computer.id)
    await inHub(() => drive(row.id))
    assert.equal(await replacementOf(computer.id), null)
    assert.deepEqual(stopsOf(computer), [])
    assert.deepEqual(
      (await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } })).providerRef,
      computer.providerRef,
    )
    // Nor admitted at all with its runner there.
    assert.equal(await inHub(() => replaceAutomatically(computer)), 'no')
    runner.close()
  },
)

test(
  'an old VM boat neither reaches nor ever saved, nor will stop, is left to operators',
  { skip },
  async () => {
    const computer = await runningComputer(30)
    const sandbox = sandboxOf(computer)
    const hub = localHub(workspaceId)
    hub.runnerAway(computer.id, Date.now() - RECOVER_AFTER_MS - MIN)
    savedAgo(computer, null)
    boat.refuseStop.add(sandbox)
    assert.equal(await inHub(() => cloud.recoverAway(computer)), true)
    for (let i = 0; i < 200 && (await replacementOf(computer.id))?.phase !== 'failed'; i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    // A new VM beside it would run the same logins, and a forced stop would lose its only disk:
    // asked once, without force, and the replacement fails, the computer on its old VM.
    const made = await replacementOf(computer.id)
    assert.equal(made?.phase, 'failed')
    assert.match(made?.error ?? '', /would not stop the old VM/)
    assert.deepEqual(stopsOf(computer), [{ sandbox, force: false }])
    const row = await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } })
    assert.deepEqual(row.providerRef, computer.providerRef)
    assert.ok(hub.runnerAway(computer.id)?.gaveUpAt !== undefined)
    // Its alert says why, not that new VMs failed.
    const alert = computerProblem(
      { ...row, workspace: { name: 'recover' } },
      false,
      awayFor(hub.runnerAway(computer.id), row),
      Date.now(),
      hub.runnerAway(computer.id),
    )
    assert.match(alert?.detail ?? '', /boat refuses to stop its old one/)
    boat.refuseStop.delete(sandbox)

    // A stop that fails on the way (a 503) is no refusal: tried again, then the new VM.
    const flaky = await runningComputer(30)
    hub.runnerAway(flaky.id, Date.now() - RECOVER_AFTER_MS - MIN)
    savedAgo(flaky, null)
    boat.failStopOnce.add(sandboxOf(flaky))
    assert.equal(await inHub(() => cloud.recoverAway(flaky)), true)
    for (let i = 0; i < 200 && !(await replacementOf(flaky.id))?.error; i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    const held = await replacementOf(flaky.id)
    assert.equal(held?.phase, 'backing_up')
    assert.equal(hub.runnerAway(flaky.id)?.gaveUpAt, undefined)
    await inHub(() => drive(held!.id))
    assert.equal((await replacementOf(flaky.id))?.phase, 'creating')
  },
)

test('a runner back while the old VM is about to be stopped keeps it', { skip }, async () => {
  const computer = await runningComputer(30)
  const sandbox = sandboxOf(computer)
  const row = await prisma.computerReplacement.create({
    data: {
      organizationId,
      workspaceId,
      computerId: computer.id,
      memberId: AUTOMATIC_REPLACEMENT,
      phase: 'backing_up',
      backup: 'not backed up: it was offline, its latest backups are used',
    },
  })
  // While boat is asked how the old VM is, its runner says hello.
  let release!: () => void
  let reached!: () => void
  const asked = new Promise<void>((resolve) => (reached = resolve))
  boat.holding = { sandbox, until: new Promise((resolve) => (release = resolve)), reached }
  const driving = inHub(() => drive(row.id))
  await asked
  const runner = await fakeRunner({ organizationId, workspaceId }, computer.id)
  release()
  await driving
  assert.deepEqual(stopsOf(computer), [])
  assert.equal(await replacementOf(computer.id), null)
  runner.close()
})

test('a new VM stopped while its backups are put back starts again', { skip }, async () => {
  const computer = await runningComputer(30)
  const sandbox = sandboxOf(computer)
  await prisma.computer.update({ where: { id: computer.id }, data: { status: 'stopped' } })
  await prisma.computerReplacement.create({
    data: {
      organizationId,
      workspaceId,
      computerId: computer.id,
      memberId: AUTOMATIC_REPLACEMENT,
      phase: 'restoring',
      oldProviderRef: { provider: 'boat', id: 'sb-old' },
    },
  })
  boat.states.set(sandbox, 'archived')
  await inHub(() => cloud.ensureRunning(computer.id))
  assert.equal(await until(computer.id, 'running'), 'running')
  assert.ok(boat.resumes.includes(sandbox))
})

test('a computer in error after its restart is moved to a new VM', { skip }, async () => {
  const computer = await runningComputer(30)
  const sandbox = sandboxOf(computer)
  const hub = localHub(workspaceId)
  hub.runnerAway(computer.id, Date.now() - 60 * MIN)
  hub.noteAwayRestart(computer.id)
  // boat refused to resume it, or it never booted: boat says so.
  boat.states.set(sandbox, 'error')
  await prisma.computer.update({ where: { id: computer.id }, data: { status: 'error' } })
  const row = await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } })
  await inHub(() => cloud.checkIdle(row))
  assert.equal((await replacementOf(computer.id))?.memberId, AUTOMATIC_REPLACEMENT)
  boat.states.delete(sandbox)

  // Its start's answer lost, or slower than the start waited: up at boat, so marked running,
  // its runner given its grace from now rather than a new VM at once.
  const slow = await runningComputer(30)
  hub.runnerAway(slow.id, Date.now() - 60 * MIN)
  hub.noteAwayRestart(slow.id)
  await prisma.computer.update({ where: { id: slow.id }, data: { status: 'error' } })
  await inHub(() => cloud.checkIdle({ ...slow, status: 'error' } as typeof slow))
  assert.equal(await replacementOf(slow.id), null)
  assert.equal(await statusOf(slow.id), 'running')

  // One in error Brigade never restarted (a member's start that failed) is left for the next
  // start.
  const other = await runningComputer(30)
  boat.states.set(sandboxOf(other), 'error')
  await prisma.computer.update({ where: { id: other.id }, data: { status: 'error' } })
  await inHub(() => cloud.checkIdle({ ...other, status: 'error' } as typeof other))
  assert.equal(await replacementOf(other.id), null)
  boat.states.delete(sandboxOf(other))
})

test('a computer the three-restart ladder gave up on gets a new VM', { skip }, async () => {
  const computer = await runningComputer(30)
  const hub = localHub(workspaceId)
  hub.runnerAway(computer.id, Date.now() - 60 * MIN)
  // As main left it: three restarts, given up, nothing since.
  for (let i = 0; i < 3; i++) hub.noteAwayRestart(computer.id)
  const away = hub.durable<RunnerAway>('runner-away')
  away.set(computer.id, { ...away.get(computer.id)!, gaveUp: true })
  savedAgo(computer, 25)
  assert.equal(await inHub(() => cloud.recoverAway(computer)), true)
  for (let i = 0; i < 200 && (await replacementOf(computer.id))?.phase !== 'creating'; i++)
    await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal((await replacementOf(computer.id))?.memberId, AUTOMATIC_REPLACEMENT)
})
