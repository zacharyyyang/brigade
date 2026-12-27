import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ReworkPlan } from '@brigade/contracts'
import { fakeRunner } from './in-hub.js'

const plan: ReworkPlan = {
  issue: 'invoice-rounding',
  method: 'trace-input-precision',
  basis: 'invoice-fixture-v1',
  previous: 'The invoice total is one cent short.',
  check: 'Compare the unrounded line totals.',
}
const paraphrase = {
  ...plan,
  previous: 'It is still off by one cent.',
  check: 'Inspect input precision once more.',
}

// Use only the database supplied by the test runner. No application .env or real runner.
const skip = process.env.DATABASE_URL ? false : 'requires an explicit test DATABASE_URL'
test('content-based child dispatch', { skip }, async (t) => {
  process.env.BETTER_AUTH_SECRET = randomUUID()
  process.env.VAULT_KEY = randomBytes(32).toString('base64')
  process.env.BUCKET_DIR = mkdtempSync(join(tmpdir(), 'dispatch-rework-'))
  const { prisma, scoped } = await import('../src/db.js')
  const { handleChildCall, noteChildEvents } = await import('../src/children.js')
  const { messageThread } = await import('../src/started-threads.js')
  const { firedInARow } = await import('../src/wakeups.js')
  const organizationId = 'rework-' + randomUUID()
  const userId = randomUUID()
  let runner: Awaited<ReturnType<typeof fakeRunner>> | undefined
  t.after(async () => {
    runner?.close()
    await prisma.organization.deleteMany({ where: { id: organizationId } })
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
  })
  await prisma.organization.create({
    data: { id: organizationId, name: 'Rework', slug: organizationId },
  })
  await prisma.user.create({ data: { id: userId, name: 'Ada', email: userId + '@example.com' } })
  const memberId = randomUUID()
  await prisma.member.create({ data: { id: memberId, organizationId, userId, role: 'owner' } })
  const workspace = await prisma.workspace.create({ data: { organizationId, name: 'Rework' } })
  const scope = { organizationId, workspaceId: workspace.id }
  const db = scoped(scope)
  const chief = await prisma.teammate.create({ data: { ...scope, kind: 'chief', name: 'Chief' } })
  const builder = await prisma.teammate.create({ data: { ...scope, name: 'Builder' } })
  const { id: computerId } = await prisma.computer.create({
    data: { ...scope, kind: 'member_machine', memberId, name: 'Laptop' },
  })
  await prisma.account.create({
    data: {
      ...scope,
      memberId,
      computerId,
      provider: 'claude_code',
      label: 'Test',
      status: 'ready',
    },
  })
  runner = await fakeRunner(scope, computerId)

  async function top() {
    // This test's fake socket never ACKs on its own. Settle only this test
    // computer's previous commands between scenarios, as a real runner does.
    const { ackCommands } = await import('../src/runner-commands.js')
    const pending = await db.runnerCommand.findMany({
      where: { computerId, status: { not: 'acked' } },
      select: { id: true },
    })
    if (pending.length)
      await ackCommands(
        computerId,
        pending.map((c) => c.id),
      )
    const { id } = await prisma.session.create({
      data: {
        ...scope,
        teammateId: chief.id,
        startedByMemberId: memberId,
        askedByMemberId: memberId,
        computerId,
        title: 'Invoice regression',
        status: 'idle',
      },
    })
    await prisma.threadTeammate.create({ data: { ...scope, sessionId: id, teammateId: chief.id } })
    return id
  }

  const row = (id: string) => db.session.findFirstOrThrow({ where: { id } })
  const start = async (id: string, rework = plan, teammate = builder.id) =>
    handleChildCall(db, scope, await row(id), chief, {
      name: 'start_child',
      title: 'Find the missing cent',
      instructions: rework.check,
      teammate,
      wait: true,
      rework,
    }) as Promise<{ error?: string; threadId?: string }>

  async function started(id: string, rework = plan) {
    const result = await start(id, rework)
    assert.ok(result.threadId, result.error)
    return result.threadId
  }

  const resume = async (id: string, threadId: string, rework: ReworkPlan) =>
    messageThread(db, scope, await row(id), chief, {
      threadId,
      text: rework.check,
      rework,
    }) as Promise<{ error?: string; ok?: boolean }>

  async function report(id: string) {
    const out = await handleChildCall(db, scope, await row(id), builder, {
      name: 'report',
      status: 'report',
      summary: 'Checked the input precision. The mismatch persists.',
    })
    assert.ok(!('error' in out))
    await db.session.updateMany({ where: { id }, data: { status: 'idle' } })
    await noteChildEvents(await row(id), [
      { event: { type: 'turn.completed', at: new Date().toISOString() } },
    ])
    assert.ok((await row(id)).reportDeliveredAt)
  }

  await t.test(
    'six report wakes do not prevent dispatch or erase the original wake history',
    async () => {
      const sessionId = await top()
      const now = new Date()
      await prisma.wakeup.createMany({
        data: Array.from({ length: 6 }, () => ({
          ...scope,
          sessionId,
          teammateId: chief.id,
          note: 'Batch results',
          kind: 'report' as const,
          status: 'fired' as const,
          wakeAt: now,
          firedAt: now,
        })),
      })
      await started(sessionId)
      assert.equal(await firedInARow(db, sessionId), 6)
    },
  )

  await t.test(
    'a rejected launch is not an attempt and an active child is not relaunched',
    async () => {
      const parent = await top()
      assert.ok((await start(parent, plan, 'no-such-builder')).error)
      await started(parent)
      assert.match((await start(parent, paraphrase)).error!, /\[REWORK_ACTIVE\]/)
      assert.equal(await db.session.count({ where: { parentId: parent } }), 1)
    },
  )

  await t.test(
    'a reworded dispatch across both tools is returned, then paused before any write',
    async () => {
      const parent = await top()
      const child = await started(parent)
      await report(child)
      const before = await row(child)
      const commands = () => db.runnerCommand.count({ where: { sessionId: child } })
      const count = await commands()
      assert.match((await resume(parent, child, paraphrase)).error!, /\[REWORK_REPLAN\]/)
      assert.match((await start(parent, paraphrase)).error!, /\[REWORK_PAUSE\]/)
      assert.equal(await db.session.count({ where: { parentId: parent } }), 1)
      assert.equal(await commands(), count)
      assert.deepEqual((await row(child)).report, before.report)
      assert.deepEqual((await row(child)).reportDeliveredAt, before.reportDeliveredAt)
      await started(parent, { ...plan, issue: 'tax-rounding' })
    },
  )

  await t.test(
    'a new method or a new fixture can continue even without a better result',
    async () => {
      const parent = await top()
      const child = await started(parent)
      await report(child)
      const change = { ...plan, method: 'trace-final-tax', check: 'Trace tax at settlement.' }
      assert.equal((await resume(parent, child, change)).ok, true)
      await report(child)
      assert.match((await start(parent, plan)).error!, /\[REWORK_REPLAN\]/)
      assert.equal((await resume(parent, child, { ...plan, basis: 'invoice-fixture-v2' })).ok, true)
    },
  )

  await t.test('a fresh approach can be tried for more than five consecutive rounds', async () => {
    const parent = await top()
    const child = await started(parent)
    for (const method of ['parse', 'normalise', 'sum', 'tax', 'format', 'export', 'reload']) {
      await report(child)
      assert.equal((await resume(parent, child, { ...plan, method })).ok, true)
    }
    await report(child)
    assert.match((await resume(parent, child, plan)).error!, /REWORK_REPLAN/)
  })

  await t.test('overlapping equivalent launches have a single receiver', async () => {
    const parent = await top()
    const both = await Promise.all([start(parent), start(parent, paraphrase)])
    assert.equal(both.filter((r) => r.threadId).length, 1)
    assert.equal(both.filter((r) => r.error?.includes('REWORK_ACTIVE')).length, 1)
    assert.equal(await db.session.count({ where: { parentId: parent } }), 1)
  })

  await t.test('a cap hold does not claim the method failed or queue another child', async () => {
    const parent = await top()
    await db.teammate.update({ where: { id: builder.id }, data: { caps: { threadsPerDay: 1 } } })
    const child = await started(parent)
    assert.equal((await row(child)).status, 'paused')
    assert.match((await start(parent)).error!, /REWORK_HELD/)
    assert.equal(await db.session.count({ where: { parentId: parent } }), 1)
    assert.equal(await db.ticket.count({ where: { sessionId: child, type: 'cap' } }), 1)
    await db.teammate.update({ where: { id: builder.id }, data: { caps: {} } })
  })

  await t.test('ordinary communication is not counted as an attempt', async () => {
    const parent = await top()
    const child = await started(parent)
    await report(child)
    for (const text of ['Please confirm receipt.', 'Please confirm receipt.']) {
      const sent = await messageThread(db, scope, await row(parent), chief, {
        threadId: child,
        text,
      })
      assert.ok('ok' in sent && sent.ok)
      await report(child)
    }
    assert.equal(
      await db.auditEntry.count({ where: { targetId: parent, action: 'child.dispatch' } }),
      1,
    )
  })

  await t.test('a matched positive member decision permits another attempt', async () => {
    const parent = await top()
    const child = await started(parent)
    await report(child)
    const requestId = randomUUID()
    const at = new Date()
    await prisma.ticket.create({
      data: {
        ...scope,
        sessionId: parent,
        type: 'request',
        status: 'resolved',
        title: 'Repeat the exact calculation for invoice-rounding?',
        payload: { requestId },
        resolvedAt: at,
        resolvedByMemberId: memberId,
      },
    })
    const { lastSeq } = await prisma.session.update({
      where: { id: parent },
      data: { lastSeq: { increment: 1 } },
    })
    const type = 'ticket.answered'
    await prisma.sessionEvent.create({
      data: {
        ...scope,
        sessionId: parent,
        seq: lastSeq,
        at,
        type,
        data: {
          type,
          requestId,
          memberId,
          teammateId: chief.id,
          at: at.toISOString(),
          answer: { action: 'answered', replies: { repeat: { type: 'approval', approved: true } } },
        },
      },
    })
    assert.equal((await resume(parent, child, plan)).ok, true)
  })

  await t.test(
    'system wakes, unrelated updates and a declined approval do not justify a repeat',
    async () => {
      const parent = await top()
      const child = await started(parent)
      await report(child)
      const at = new Date()
      for (const event of [
        { type: 'message.user', memberId: null, text: plan.issue },
        { type: 'message.user', memberId, text: 'How is the dashboard?' },
        {
          type: 'ticket.answered',
          memberId,
          requestId: randomUUID(),
          answer: {
            action: 'answered',
            replies: { repeat: { type: 'approval', approved: false } },
          },
        },
        {
          type: 'ticket.answered',
          memberId,
          requestId: randomUUID(),
          answer: { action: 'answered', replies: { repeat: { type: 'approval', approved: true } } },
        },
      ]) {
        const { lastSeq } = await prisma.session.update({
          where: { id: parent },
          data: { lastSeq: { increment: 1 } },
        })
        await prisma.sessionEvent.create({
          data: { ...scope, sessionId: parent, seq: lastSeq, at, type: event.type, data: event },
        })
      }
      assert.match((await resume(parent, child, paraphrase)).error!, /REWORK_REPLAN/)
      const { lastSeq } = await prisma.session.update({
        where: { id: parent },
        data: { lastSeq: { increment: 1 } },
      })
      await prisma.sessionEvent.create({
        data: {
          ...scope,
          sessionId: parent,
          seq: lastSeq,
          at,
          type: 'message.user',
          data: {
            type: 'message.user',
            memberId,
            text: 'Repeat invoice-rounding on the same fixture.',
          },
        },
      })
      assert.equal((await resume(parent, child, plan)).ok, true)
    },
  )
})
