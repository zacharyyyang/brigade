import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'

// Routines whose computer was off (src/offline-runs.ts), against the API's development database
// (apps/api/.env), in an organization of its own removed at the end; skipped when no database
// answers:
// - firings that find the owner's Mac off make one ticket for that computer, not one a routine,
//   naming each routine once (its latest missed time), and Needs you shows that ticket rather
//   than each routine; firings at the same moment still make one;
// - once the Mac is back, each routine it names runs once, however many firings it missed, the
//   ticket closes and the routines' errors clear; a second hello runs nothing more.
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

describe('routines whose computer was off', { skip: !database && 'no database answers' }, () => {
  const suffix = randomUUID().slice(0, 8)
  const ids = {} as Record<'org' | 'workspace' | 'bob' | 'riley', string>
  let db: ReturnType<typeof scoped>
  let scope: { organizationId: string; workspaceId: string }

  /** Bob's Mac, with his Claude account on it, as its runner left it: offline. */
  const mac = async (name: string) => {
    const computer = await db.computer.create({
      data: { kind: 'member_machine', name, status: 'running', memberId: ids.bob } as never,
    })
    await db.runner.create({
      data: {
        computerId: computer.id,
        tokenHash: randomUUID(),
        version: '1',
        protocolVersion: 1,
        platform: 'darwin-arm64',
      } as never,
    })
    await db.account.create({
      data: {
        memberId: ids.bob,
        computerId: computer.id,
        provider: 'claude_code',
        label: 'Claude',
        status: 'ready',
      } as never,
    })
    return computer
  }

  const routine = async (title: string) => {
    const schedule = await db.schedule.create({
      data: {
        teammateId: ids.riley,
        title,
        instructions: `${title}: read my inbox and email me a digest.`,
        cron: '30 7 * * 1-5',
        timezone: 'Europe/Paris',
        ownerMemberId: ids.bob,
        nextRunAt: new Date(Date.now() + 86_400_000),
      } as never,
    })
    return db.schedule.findFirstOrThrow({ where: { id: schedule.id }, include: { teammate: true } })
  }

  const openTickets = (computerId: string) =>
    db.ticket.findMany({
      where: {
        status: 'open',
        payload: { path: ['offlineRuns', 'computerId'], equals: computerId },
      },
    })

  before(async () => {
    ids.org = `org-offline-${suffix}`
    await prisma.organization.create({
      data: { id: ids.org, name: 'Offline', slug: `offline-${suffix}` },
    })
    await prisma.user.create({
      data: { id: `bob-${suffix}`, name: 'bob', email: `bob-${suffix}@test.local` },
    })
    ids.bob = `m-bob-${suffix}`
    await prisma.member.create({
      data: { id: ids.bob, organizationId: ids.org, userId: `bob-${suffix}`, role: 'owner' },
    })
    ids.workspace = (
      await prisma.workspace.create({ data: { organizationId: ids.org, name: 'Offline' } })
    ).id
    scope = { organizationId: ids.org, workspaceId: ids.workspace }
    db = scoped(scope)
    ids.riley = (await db.teammate.create({ data: { name: 'Riley' } as never })).id
  })

  after(async () => {
    if (ids.workspace) await prisma.workspace.deleteMany({ where: { id: ids.workspace } })
    await prisma.member.deleteMany({ where: { organizationId: ids.org } })
    await prisma.organization.deleteMany({ where: { id: ids.org } })
    await prisma.user.deleteMany({ where: { id: `bob-${suffix}` } })
  })

  test('missed firings make one ticket for the Mac; back, each routine runs once', async () => {
    const { fire } = await import('../src/schedules.js')
    const { catchUpMissed, OFFLINE } = await import('../src/offline-runs.js')
    const { failingRoutines } = await import('../src/failed.js')
    const computer = await mac("Bob's MacBook")
    const briefing = await routine('Morning briefing')
    const digest = await routine('Evening digest')

    // The briefing misses Monday and Tuesday, the digest Monday: one ticket names both, once each.
    // A ticket of the briefing's own, from before, for the same reason: the new one replaces it.
    const legacy = await db.ticket.create({
      data: {
        type: 'question',
        title: `Schedule "Morning briefing" could not start a run: ${OFFLINE}`,
        payload: { scheduleId: briefing.id, memberId: ids.bob },
      } as never,
    })
    const monday = new Date('2026-11-30T06:30:00Z')
    const tuesday = new Date('2026-12-01T06:30:00Z')
    assert.deepEqual(await fire(briefing, monday), { error: OFFLINE })
    assert.deepEqual(await fire(digest, new Date('2026-11-30T20:00:00Z')), { error: OFFLINE })
    assert.deepEqual(await fire(briefing, tuesday), { error: OFFLINE })
    const [ticket, ...more] = await openTickets(computer.id)
    assert.ok(ticket)
    assert.equal(more.length, 0, 'one ticket for the computer')
    assert.equal(ticket.title, "2 routines didn't run: your Mac was off")
    const payload = ticket.payload as {
      memberId: string
      scheduleIds: string[]
      offlineRuns: { missed: { scheduleId: string; dueAt: string }[] }
    }
    assert.equal(payload.memberId, ids.bob)
    assert.deepEqual(payload.scheduleIds.toSorted(), [briefing.id, digest.id].toSorted())
    assert.equal(
      payload.offlineRuns.missed.find((m) => m.scheduleId === briefing.id)?.dueAt,
      tuesday.toISOString(),
      'its latest missed time',
    )
    // The ticket waits on Bob, instead of each routine.
    assert.deepEqual(await failingRoutines(db, { ownerMemberId: bob() }), [])
    // No routine's own ticket either: that one is the workspace's only one.
    assert.equal(await db.ticket.count({ where: { status: 'open' } }), 1)

    assert.equal(
      (await db.ticket.findFirstOrThrow({ where: { id: legacy.id } })).status,
      'resolved',
    )
    // Bob dismisses the ticket: the routines still run once the Mac is back.
    await db.ticket.update({ where: { id: ticket.id }, data: { status: 'resolved' } })

    // Back: one run each, however many it missed; the errors clear.
    const { fakeRunner } = await import('./in-hub.js')
    const runner = await fakeRunner(scope, computer.id)
    try {
      // Two hellos at once (a reconnect during the first): still one run each.
      const started = (
        await Promise.all([
          runner.run(() => catchUpMissed(scope, computer.id)),
          runner.run(() => catchUpMissed(scope, computer.id)),
        ])
      ).flat()
      assert.equal(started.length, 2)
      assert.equal(
        await db.session.count({
          where: { scheduleId: { in: [briefing.id, digest.id] }, status: { not: 'failed' } },
        }),
        2,
      )
      const runs = await db.session.findMany({
        where: { id: { in: started } },
        select: { scheduleId: true, status: true },
      })
      assert.deepEqual(
        runs.map((r) => r.scheduleId).toSorted(),
        [briefing.id, digest.id].toSorted(),
      )
      assert.equal((await openTickets(computer.id)).length, 0)
      const errors = await db.schedule.findMany({
        where: { id: { in: [briefing.id, digest.id] } },
        select: { lastError: true },
      })
      assert.deepEqual(errors, [{ lastError: null }, { lastError: null }])
      // Another hello: nothing more to catch up.
      assert.deepEqual(await runner.run(() => catchUpMissed(scope, computer.id)), [])
    } finally {
      runner.close()
    }
  })

  test('a miss noted once the Mac is back runs at once; one about to fire anyway waits', async () => {
    const { noteMissedRun, catchUpMissed } = await import('../src/offline-runs.js')
    const computer = await mac("Bob's third Mac")
    const late = await routine(`Late ${suffix}`)
    const soon = await routine(`Soon ${suffix}`)
    // Its next firing is in two minutes: that one runs it.
    await db.schedule.updateMany({
      where: { id: soon.id },
      data: { nextRunAt: new Date(Date.now() + 2 * 60_000) },
    })
    await noteMissedRun(soon, computer, new Date())
    const { fakeRunner } = await import('./in-hub.js')
    const runner = await fakeRunner(scope, computer.id)
    try {
      assert.deepEqual(await runner.run(() => catchUpMissed(scope, computer.id)), [])
      assert.equal(await db.session.count({ where: { scheduleId: soon.id } }), 0)
      assert.equal(
        (await db.schedule.findFirstOrThrow({ where: { id: soon.id } })).missedAt,
        null,
        'nothing left to catch up',
      )
      assert.equal((await openTickets(computer.id)).length, 0)

      // A firing that found the Mac off, noted just after its hello: it runs now, not next time.
      await runner.run(() => noteMissedRun(late, computer, new Date()))
      for (let i = 0; i < 50 && !(await db.session.count({ where: { scheduleId: late.id } })); i++)
        await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(await db.session.count({ where: { scheduleId: late.id } }), 1)
      for (let i = 0; i < 50 && (await openTickets(computer.id)).length; i++)
        await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal((await openTickets(computer.id)).length, 0)
    } finally {
      runner.close()
    }
  })

  test('firings at the same moment make one ticket', async () => {
    const { fire } = await import('../src/schedules.js')
    const computer = await mac("Bob's other Mac")
    // Bob's latest Mac is the one each firing falls back to.
    const routines = await Promise.all(
      ['One', 'Two', 'Three'].map((t) => routine(`${t} ${suffix}`)),
    )
    const due = new Date()
    await Promise.all(routines.map((r) => fire(r, due)))
    const tickets = await openTickets(computer.id)
    assert.equal(tickets.length, 1)
    assert.equal(
      (tickets[0]!.payload as { scheduleIds: string[] }).scheduleIds.length,
      3,
      'each routine named once',
    )
  })

  test('a catch-up after the regular firing claimed the routine runs nothing', async () => {
    const { claimFiring, fire } = await import('../src/schedules.js')
    const { catchUpMissed } = await import('../src/offline-runs.js')
    const computer = await mac("Bob's racing Mac")
    // It missed yesterday and is due again now.
    const race = await routine(`Race ${suffix}`)
    const due = new Date(Date.now() - 60_000)
    await db.schedule.updateMany({
      where: { id: race.id },
      data: {
        nextRunAt: due,
        missedAt: new Date(Date.now() - 86_400_000),
        missedComputerId: computer.id,
      },
    })
    const { fakeRunner } = await import('./in-hub.js')
    const runner = await fakeRunner(scope, computer.id)
    try {
      // The minute's job moved it to tomorrow and has yet to start its run: a hello now finds
      // nothing to catch up, so the two never start together.
      assert.equal(
        await claimFiring({ id: race.id, nextRunAt: due }, new Date(Date.now() + 86_400_000)),
        1,
      )
      assert.deepEqual(await runner.run(() => catchUpMissed(scope, computer.id)), [])
      await runner.run(() => fire(race, due))
      assert.equal(await db.session.count({ where: { scheduleId: race.id } }), 1)
    } finally {
      runner.close()
    }
  })

  test("a catch-up's run that missed runs again on a newer connection only", async () => {
    const { noteMissedRun } = await import('../src/offline-runs.js')
    const { hubs } = await import('../src/hub.js')
    const computer = await mac("Bob's flaky Mac")
    const same = await routine(`Same ${suffix}`)
    const newer = await routine(`Newer ${suffix}`)
    const { fakeRunner } = await import('./in-hub.js')
    const runner = await fakeRunner(scope, computer.id)
    try {
      const connectedSince = await runner.run(() =>
        hubs.get(scope.workspaceId).connectedSince(computer.id),
      )
      assert.ok(connectedSince)
      // Missed on the connection it ran for: it waits for the next hello (no loop).
      await runner.run(() =>
        noteMissedRun(same, computer, new Date(), { late: { connectedSince } }),
      )
      await new Promise((resolve) => setTimeout(resolve, 500))
      assert.equal(await db.session.count({ where: { scheduleId: same.id } }), 0)
      assert.equal(
        (await db.schedule.findFirstOrThrow({ where: { id: same.id } })).missedComputerId,
        computer.id,
        'still waiting',
      )
      // Missed on an older one, while a hello came that found nothing to run: both run now.
      await runner.run(() =>
        noteMissedRun(newer, computer, new Date(), {
          late: { connectedSince: connectedSince - 1 },
        }),
      )
      const ran = () => db.session.count({ where: { scheduleId: { in: [same.id, newer.id] } } })
      for (let i = 0; i < 50 && (await ran()) < 2; i++)
        await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(await db.session.count({ where: { scheduleId: newer.id } }), 1)
      assert.equal(await db.session.count({ where: { scheduleId: same.id } }), 1)
      for (let i = 0; i < 50 && (await openTickets(computer.id)).length; i++)
        await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal((await openTickets(computer.id)).length, 0)
    } finally {
      runner.close()
    }
  })

  const bob = () => ids.bob
})
