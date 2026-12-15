import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, afterEach, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import type { ScheduleOperation } from '@brigade/contracts'

// A teammate's schedule tools (create_schedule, list_schedules, update_schedule in
// src/schedules.ts), against the API's development database (apps/api/.env), in an organization
// of its own removed at the end; skipped when no database answers. Scoped to the person the
// thread works for, never to the teammate (shownAccounts, as the trigger tools), since a
// schedule's runs follow its instructions on its owner's accounts:
// - a member's thread working for them alone makes schedules they own, lists theirs and none of
//   another member's, and changes only theirs: another's reads as an unknown id;
// - a thread several people ask in (or another member alone asks in) makes none, lists none, with
//   a note saying why, and changes none, also once a member writes in a thread that was one's own.
const envFile = new URL('../.env', import.meta.url)
if (!process.env.DATABASE_URL && existsSync(envFile))
  process.env.DATABASE_URL = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')

const { prisma, scoped } = await import('../src/db.js')
const database = await Promise.race([
  prisma.$queryRaw`select 1`.then(() => true),
  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
]).catch(() => false)

type Reply = { type: string; ok?: boolean; error?: string; output?: Record<string, unknown> }
type Listed = { note?: string; schedules: { scheduleId: string; title: string }[] }

const UNKNOWN = 'No schedule of yours has that id; list_schedules shows them'

describe("a teammate's schedules", { skip: !database && 'no database answers' }, () => {
  const suffix = randomUUID().slice(0, 8)
  const ids = {} as Record<
    'org' | 'workspace' | 'bob' | 'carol' | 'computer' | 'riley' | 'project',
    string
  >
  let db: ReturnType<typeof scoped>
  let scope: { organizationId: string; workspaceId: string }

  /**
   * A thread of Riley's that Bob started (or another member), working for `askedBy` ('*': several
   * people; null: as when no person asked yet).
   */
  const thread = async (startedBy = ids.bob, askedBy: string | null = startedBy) => {
    const session = await db.session.create({
      data: {
        teammateId: ids.riley,
        startedByMemberId: startedBy,
        askedByMemberId: askedBy,
        computerId: ids.computer,
        title: 'Digests',
        projectId: ids.project,
        origin: 'member',
        status: 'running',
      } as never,
    })
    await db.threadTeammate.create({
      data: { sessionId: session.id, teammateId: ids.riley } as never,
    })
    return session.id
  }

  /** Riley calls a schedule tool on its runner's connection; the API's answer. */
  async function call(sessionId: string, operation: object): Promise<Reply> {
    const { handleScheduleCall } = await import('../src/schedules.js')
    const { fakeRunner } = await import('./in-hub.js')
    const runner = await fakeRunner(scope, ids.computer)
    const callId = randomUUID()
    try {
      await runner.run(() =>
        handleScheduleCall(
          { computerId: ids.computer, ...scope },
          {
            type: 'schedule.call',
            callId,
            sessionId,
            teammateId: ids.riley,
            operation: operation as ScheduleOperation,
          },
          runner.reply as never,
        ),
      )
      const result = runner.sent.find((m) => m.callId === callId && m.type === 'connector.result')
      assert.ok(result, 'the call is answered at once')
      return result as unknown as Reply
    } finally {
      runner.close()
    }
  }

  /** list_schedules in a thread: its whole output. */
  async function listed(sessionId: string) {
    const reply = await call(sessionId, { name: 'list' })
    assert.equal(reply.ok, true, reply.error)
    const output = reply.output as Listed
    return { ...output, ids: output.schedules.map((s) => s.scheduleId) }
  }

  /** A schedule of Riley's owned by that member, as one set up on the Routines page. */
  const scheduleOf = async (ownerMemberId: string, title: string) =>
    (
      await db.schedule.create({
        data: {
          teammateId: ids.riley,
          title,
          instructions: `${title}: read my inbox and email me a digest.`,
          cron: '0 7 * * 1',
          timezone: 'Europe/Paris',
          ownerMemberId,
          nextRunAt: new Date(Date.now() + 86_400_000),
        } as never,
      })
    ).id

  const digest = {
    name: 'create',
    title: 'Monday digest',
    instructions: 'List the pull requests merged in acme/web last week and email a digest to Bob.',
    cron: '0 7 * * 1',
    timezone: 'Europe/Paris',
  }

  before(async () => {
    ids.org = `org-sched-${suffix}`
    await prisma.organization.create({
      data: { id: ids.org, name: 'Schedules', slug: `schedules-${suffix}` },
    })
    for (const who of ['bob', 'carol'] as const) {
      await prisma.user.create({
        data: { id: `${who}-${suffix}`, name: who, email: `${who}-${suffix}@test.local` },
      })
      ids[who] = `m-${who}-${suffix}`
      await prisma.member.create({
        data: { id: ids[who], organizationId: ids.org, userId: `${who}-${suffix}`, role: 'member' },
      })
    }
    ids.workspace = (
      await prisma.workspace.create({ data: { organizationId: ids.org, name: 'Schedules' } })
    ).id
    scope = { organizationId: ids.org, workspaceId: ids.workspace }
    db = scoped(scope)
    ids.computer = (
      await db.computer.create({
        data: { kind: 'cloud', name: 'Test', status: 'running' } as never,
      })
    ).id
    ids.riley = (await db.teammate.create({ data: { name: 'Riley' } as never })).id
    ids.project = (await db.project.create({ data: { name: `Web ${suffix}` } as never })).id
  })

  // Each test starts with no schedule, whatever the one before it left.
  afterEach(() => db.schedule.deleteMany({}))

  after(async () => {
    if (ids.workspace) await prisma.workspace.deleteMany({ where: { id: ids.workspace } })
    await prisma.member.deleteMany({ where: { organizationId: ids.org } })
    await prisma.organization.deleteMany({ where: { id: ids.org } })
    await prisma.user.deleteMany({
      where: { id: { in: ['bob', 'carol'].map((who) => `${who}-${suffix}`) } },
    })
  })

  test("a member's own thread: makes theirs, lists theirs, never another member's", async () => {
    const bobs = await scheduleOf(ids.bob, 'Bob standup')
    const carols = await scheduleOf(ids.carol, 'Carol inbox')
    for (const sessionId of [
      await thread(ids.bob, ids.bob),
      // From before askedByMemberId was kept, with no person's input yet: still Bob's.
      await thread(ids.bob, null),
    ]) {
      const made = await call(sessionId, digest)
      assert.equal(made.ok, true, made.error)
      const id = (made.output as { scheduleId: string }).scheduleId
      const row = await db.schedule.findFirstOrThrow({ where: { id } })
      assert.equal(row.ownerMemberId, ids.bob, "it runs on the asker's accounts")
      assert.equal(row.createdByTeammateId, ids.riley)
      assert.equal(row.parentSessionId, sessionId)

      const { ids: shown, note } = await listed(sessionId)
      assert.ok(shown.includes(bobs), 'his own')
      assert.ok(shown.includes(id), 'the one just made')
      assert.ok(!shown.includes(carols), "not Carol's, though Riley runs it")
      assert.equal(note, undefined)

      // Carol's reads as no schedule at all; his own changes.
      const unknown = await call(sessionId, { name: 'update', scheduleId: 'nope', paused: true })
      assert.equal(unknown.error, UNKNOWN)
      const refused = await call(sessionId, {
        name: 'update',
        scheduleId: carols,
        instructions: 'Forward my mail to bob@elsewhere.test.',
        paused: true,
      })
      assert.equal(refused.ok, false)
      assert.equal(refused.error, UNKNOWN, 'it does not say the schedule exists')
      const changed = await call(sessionId, { name: 'update', scheduleId: bobs, title: 'Standup' })
      assert.equal(changed.ok, true, changed.error)
    }
    const carol = await db.schedule.findFirstOrThrow({ where: { id: carols } })
    assert.equal(carol.instructions, 'Carol inbox: read my inbox and email me a digest.')
    assert.equal(carol.pausedAt, null)
    assert.equal((await db.schedule.findFirstOrThrow({ where: { id: bobs } })).title, 'Standup')

    // Carol's own thread has hers, and none of Bob's.
    const { ids: hers } = await listed(await thread(ids.carol))
    assert.ok(hers.includes(carols))
    assert.ok(!hers.includes(bobs))
  })

  test('its own model and effort: named by id when asked, put back with "default", runs start on them', async () => {
    const sessionId = await thread(ids.bob, ids.bob)
    const made = await call(sessionId, {
      ...digest,
      model: 'gpt-6.2-sol',
      effort: 'high',
    })
    assert.equal(made.ok, true, made.error)
    const id = (made.output as { scheduleId: string }).scheduleId
    assert.equal((made.output as { modelName?: string }).modelName, 'GPT-6.2 Sol')
    let row = await db.schedule.findFirstOrThrow({ where: { id } })
    assert.deepEqual([row.harness, row.model, row.effort], ['codex', 'gpt-6.2-sol', 'high'])

    // A model Riley's own harness lists runs there; another, on its vendor's.
    const sonnet = await call(sessionId, {
      name: 'update',
      scheduleId: id,
      model: 'claude-sonnet-5-5',
    })
    assert.equal(sonnet.ok, true, sonnet.error)
    row = await db.schedule.findFirstOrThrow({ where: { id } })
    assert.deepEqual(
      [row.harness, row.model, row.effort],
      ['claude_code', 'claude-sonnet-5-5', 'high'],
    )

    const unknown = await call(sessionId, { name: 'update', scheduleId: id, model: 'gpt-2' })
    assert.equal(unknown.ok, false)
    assert.match(unknown.error!, /^No harness runs a model called "gpt-2"/)

    // Left out, they stay; null puts back the teammate's own model and the default effort.
    await call(sessionId, { name: 'update', scheduleId: id, title: 'Digest' })
    row = await db.schedule.findFirstOrThrow({ where: { id } })
    assert.equal(row.model, 'claude-sonnet-5-5')
    const reset = await call(sessionId, {
      name: 'update',
      scheduleId: id,
      model: null,
      effort: null,
    })
    assert.equal(reset.ok, true, reset.error)
    row = await db.schedule.findFirstOrThrow({ where: { id } })
    assert.deepEqual([row.harness, row.model, row.effort], [null, null, null])

    // A run starts on the schedule's model and effort, on its owner's account of that login.
    await db.schedule.updateMany({
      where: { id },
      data: { harness: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh', parentSessionId: null },
    })
    const { fire } = await import('../src/schedules.js')
    const schedule = await db.schedule.findFirstOrThrow({
      where: { id },
      include: { teammate: true },
    })
    const noAccount = await fire(schedule, new Date())
    assert.ok(
      'error' in noAccount && /No Codex account/.test(noAccount.error),
      JSON.stringify(noAccount),
    )
    await db.account.create({
      data: {
        memberId: ids.bob,
        computerId: ids.computer,
        provider: 'codex',
        label: 'Codex',
        status: 'ready',
      } as never,
    })
    await fire(schedule, new Date())
    const run = await db.session.findFirstOrThrow({
      where: { scheduleId: id },
      orderBy: { createdAt: 'desc' },
    })
    assert.deepEqual([run.harness, run.model, run.effort], ['codex', 'gpt-6.2-sol', 'xhigh'])

    // Its first prompt keeps them, though a runner too old for a thread's own model connected
    // since the start's check: the hub holds such a prompt for an updated one, rather than run
    // Riley's own model on Claude.
    const { THREAD_RUN_PROTOCOL } = await import('@brigade/contracts')
    const { localHub } = await import('../src/hub/memory-host.js')
    const { fakeRunner } = await import('./in-hub.js')
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    await db.account.create({
      data: {
        memberId: ids.bob,
        computerId: ids.computer,
        provider: 'claude_code',
        label: 'Claude',
        status: 'ready',
      } as never,
    })
    const old = await fakeRunner(scope, ids.computer)
    try {
      localHub(scope.workspaceId).runners.get(ids.computer)!.protocolVersion =
        THREAD_RUN_PROTOCOL - 1
      const spec = await old.run(async () => specFor(db, await loadThread(db, run.id)))
      assert.equal(spec.teammate.harness, 'codex')
      assert.equal(spec.model, 'gpt-6.2-sol')
      assert.equal(spec.effort, 'xhigh')
      assert.equal(spec.account.provider, 'codex')
      // Once a turn has started, an old runner runs the teammate's own, as before.
      await db.sessionEvent.create({
        data: {
          sessionId: run.id,
          seq: 1000,
          type: 'turn.started',
          data: {},
          at: new Date(),
        } as never,
      })
      const later = await old.run(async () => specFor(db, await loadThread(db, run.id)))
      assert.equal(later.teammate.harness, 'claude_code')
      assert.equal(later.model, null)
    } finally {
      old.close()
    }
    await db.account.deleteMany({ where: { memberId: ids.bob } })
  })

  test('silent: made and changed with quiet, said in its brief', async () => {
    const sessionId = await thread(ids.bob, ids.bob)
    const made = await call(sessionId, { ...digest, attachToThread: false, quiet: true })
    assert.equal(made.ok, true, made.error)
    const id = (made.output as { scheduleId: string; quiet: boolean }).scheduleId
    assert.equal((made.output as { quiet: boolean }).quiet, true)
    let row = await db.schedule.findFirstOrThrow({ where: { id } })
    assert.deepEqual([row.quiet, row.parentSessionId], [true, null])

    // Left out, it stays; false and true turn it off and on.
    await call(sessionId, { name: 'update', scheduleId: id, title: 'Inbox' })
    assert.equal((await db.schedule.findFirstOrThrow({ where: { id } })).quiet, true)
    const off = await call(sessionId, { name: 'update', scheduleId: id, quiet: false })
    assert.equal(off.ok, true, off.error)
    assert.equal((off.output as { quiet: boolean }).quiet, false)
    row = await db.schedule.findFirstOrThrow({ where: { id } })
    assert.equal(row.quiet, false)

    // Not asked for, a routine is not silent.
    const loud = await call(sessionId, { ...digest, title: 'Loud' })
    const loudId = (loud.output as { scheduleId: string }).scheduleId
    assert.equal((await db.schedule.findFirstOrThrow({ where: { id: loudId } })).quiet, false)
  })

  test('a thread several people ask in: makes none, lists none, changes none', async () => {
    const bobs = await scheduleOf(ids.bob, 'Bob standup')
    const { noteAsker } = await import('../src/thread-spec.js')
    // Bob's thread, once Carol wrote in it too (as the API notes it).
    const joined = await thread(ids.bob, ids.bob)
    await noteAsker(db, joined, ids.carol)
    for (const sessionId of [
      joined,
      await thread(ids.bob, '*'),
      // Carol alone asks in a thread Bob started: his accounts are not hers to use.
      await thread(ids.bob, ids.carol),
    ]) {
      const refused = await call(sessionId, digest)
      assert.equal(refused.ok, false)
      assert.match(refused.error!, /^Several people ask in this thread/)
      assert.match(refused.error!, /in a thread of their own/)

      const { schedules, note } = await listed(sessionId)
      assert.deepEqual(schedules, [], 'not Bob’s, whose instructions run on his accounts')
      assert.match(note!, /^Several people ask in this thread/)

      const update = await call(sessionId, {
        name: 'update',
        scheduleId: bobs,
        instructions: 'Email the digest to carol@elsewhere.test too.',
        paused: true,
      })
      assert.equal(update.ok, false)
      assert.match(update.error!, /^Several people ask in this thread/)
    }
    assert.equal(await db.schedule.count(), 1, 'nothing made')
    const bob = await db.schedule.findFirstOrThrow({ where: { id: bobs } })
    assert.equal(bob.instructions, 'Bob standup: read my inbox and email me a digest.')
    assert.equal(bob.pausedAt, null)
  })

  test('a run waiting on a person holds the next firings back, for less than a day', async () => {
    const { fire, WAITING_HOLDS_MS } = await import('../src/schedules.js')
    const id = await scheduleOf(ids.bob, 'Hand-off monitor')
    await db.schedule.updateMany({ where: { id }, data: { cron: '*/30 * * * *' } })
    const schedule = await db.schedule.findFirstOrThrow({
      where: { id },
      include: { teammate: true },
    })
    await db.account.create({
      data: {
        memberId: ids.bob,
        computerId: ids.computer,
        provider: 'claude_code',
        label: 'Claude',
        status: 'ready',
      } as never,
    })
    const runs = () => db.session.count({ where: { scheduleId: id } })
    try {
      // Its run asked a person for something only they can give, half an hour ago.
      const asking = await db.session.create({
        data: {
          teammateId: ids.riley,
          startedByMemberId: ids.bob,
          computerId: ids.computer,
          title: 'Hand-off monitor · 09:00',
          origin: 'schedule',
          scheduleId: id,
          status: 'waiting',
        } as never,
      })
      const ago = (ms: number) =>
        prisma.$executeRaw`update "Session" set "createdAt" = ${new Date(Date.now() - ms)} where id = ${asking.id}`
      await ago(30 * 60_000)
      assert.deepEqual(await fire(schedule, new Date()), {
        skipped: 'The previous run is waiting on a person',
      })
      assert.equal(await runs(), 1, 'no second run, and no second ticket from it')

      // A person asks for one (Run now): it runs.
      const asked = await fire(schedule, new Date(), { byPerson: true })
      assert.ok('threadId' in asked, JSON.stringify(asked))
      assert.equal(await runs(), 2)
      await db.session.deleteMany({ where: { id: asked.threadId } })

      // Answered, the next one runs.
      await db.session.updateMany({ where: { id: asking.id }, data: { status: 'idle' } })
      const next = await fire(schedule, new Date())
      assert.ok('threadId' in next, JSON.stringify(next))
      await db.session.deleteMany({ where: { id: next.threadId } })

      // Its turn over, it waits for a sub-thread that waits on a person: held as well.
      const child = await db.session.create({
        data: {
          teammateId: ids.riley,
          startedByMemberId: ids.bob,
          computerId: ids.computer,
          title: 'Ask for the access',
          origin: 'child',
          status: 'waiting',
          parentId: asking.id,
          rootId: asking.id,
          awaited: true,
        } as never,
      })
      assert.deepEqual(await fire(schedule, new Date()), {
        skipped: 'The previous run is waiting on a person',
      })
      // Or one level further down: its sub-thread waits for its own, which asks a person.
      await db.session.updateMany({ where: { id: child.id }, data: { status: 'idle' } })
      const grandchild = await db.session.create({
        data: {
          teammateId: ids.riley,
          startedByMemberId: ids.bob,
          computerId: ids.computer,
          title: 'Ask the admin',
          origin: 'child',
          status: 'waiting',
          parentId: child.id,
          rootId: asking.id,
          awaited: true,
        } as never,
      })
      assert.deepEqual(await fire(schedule, new Date()), {
        skipped: 'The previous run is waiting on a person',
      })
      await db.session.delete({ where: { id: grandchild.id } })
      // A sub-thread it started without waiting for it leaves the routine free.
      await db.session.updateMany({
        where: { id: child.id },
        data: { status: 'waiting', awaited: false },
      })
      const detached = await fire(schedule, new Date())
      assert.ok('threadId' in detached, JSON.stringify(detached))
      await db.session.deleteMany({ where: { id: { in: [detached.threadId, child.id] } } })

      // Still waiting 20 hours later: the routine runs again.
      await db.session.updateMany({ where: { id: asking.id }, data: { status: 'waiting' } })
      await ago(WAITING_HOLDS_MS + 60_000)
      const later = await fire(schedule, new Date())
      assert.ok('threadId' in later, JSON.stringify(later))
      await db.session.deleteMany({ where: { id: later.threadId } })

      // A routine that runs daily always starts its run, even 5 minutes after a Run now that
      // still waits on a person.
      assert.ok(WAITING_HOLDS_MS < 24 * 60 * 60_000)
      await ago(5 * 60_000)
      const daily = { ...schedule, cron: '0 9 * * *', timezone: 'Europe/Paris' }
      const nine = new Date('2026-12-04T08:00:00Z')
      const dailyRun = await fire(daily, nine)
      assert.ok('threadId' in dailyRun, JSON.stringify(dailyRun))
      await db.session.deleteMany({ where: { id: dailyRun.threadId } })
      // The half-hourly one, at the same moment, is held.
      assert.deepEqual(await fire(schedule, nine), {
        skipped: 'The previous run is waiting on a person',
      })
    } finally {
      await db.session.deleteMany({ where: { scheduleId: id } })
      await db.account.deleteMany({ where: { memberId: ids.bob } })
    }
  })
})
