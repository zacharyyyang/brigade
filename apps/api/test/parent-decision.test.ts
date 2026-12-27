import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fakeRunner } from './in-hub.js'

// Do not load the application .env. Only an explicitly supplied, isolated test DB may be used.
const url = process.env.DATABASE_URL && new URL(process.env.DATABASE_URL)
const skip =
  url && ['127.0.0.1', 'localhost'].includes(url.hostname) && /(?:test|isolated)/.test(url.pathname)
    ? false
    : 'requires an isolated local test DATABASE_URL'

test('parent decision after a child report', { skip }, async (t) => {
  process.env.BETTER_AUTH_SECRET = randomUUID()
  process.env.VAULT_KEY = randomBytes(32).toString('base64')
  process.env.BUCKET_DIR = mkdtempSync(join(tmpdir(), 'parent-decision-'))
  const { prisma, scoped } = await import('../src/db.js')
  const { handleChildCall, noteChildEvents } = await import('../src/children.js')
  const { messageThread } = await import('../src/started-threads.js')
  const { wakeupMessageId } = await import('../src/wakeups.js')
  const { ackCommands } = await import('../src/runner-commands.js')
  const { onRunnerMessage } = await import('../src/hub/runner-messages.js')
  const { localHub } = await import('../src/hub/memory-host.js')
  const organizationId = 'decision-' + randomUUID()
  const userId = randomUUID()
  const memberId = randomUUID()
  t.after(async () => {
    await prisma.organization.deleteMany({ where: { id: organizationId } })
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
  })
  await prisma.organization.create({
    data: { id: organizationId, name: 'Decision', slug: organizationId },
  })
  await prisma.user.create({ data: { id: userId, name: 'Test', email: userId + '@example.com' } })
  await prisma.member.create({ data: { id: memberId, organizationId, userId, role: 'owner' } })
  const workspace = await prisma.workspace.create({ data: { organizationId, name: 'Decision' } })
  const scope = { organizationId, workspaceId: workspace.id }
  const db = scoped(scope)
  const chief = await prisma.teammate.create({ data: { ...scope, kind: 'chief', name: 'Chief' } })
  const builder = await prisma.teammate.create({ data: { ...scope, name: 'Builder' } })
  const { id: computerId } = await prisma.computer.create({
    data: { ...scope, kind: 'member_machine', memberId, name: 'Test', status: 'running' },
  })
  const { id: accountId } = await prisma.account.create({
    data: {
      ...scope,
      memberId,
      computerId,
      provider: 'claude_code',
      label: 'Test',
      status: 'ready',
    },
  })
  const runner = await fakeRunner(scope, computerId)
  const hub = localHub(scope.workspaceId)
  const conn = hub.runners.get(computerId)!
  const row = (id: string) => db.session.findFirstOrThrow({ where: { id } })
  async function ack() {
    const rows = await db.runnerCommand.findMany({ where: { computerId, status: 'pending' } })
    await ackCommands(
      computerId,
      rows.map((r) => r.id),
    )
  }
  async function send(sessionId: string, first: number, entries: object[]) {
    const events = entries.map((e, i) => ({
      sessionId,
      seq: first + i,
      event: { at: new Date().toISOString(), teammateId: chief.id, ...e },
    }))
    await runner.run(() => onRunnerMessage(hub, conn, JSON.stringify({ type: 'events', events })))
    await conn.queue
    assert.ok((await row(sessionId)).lastSeq >= first + entries.length - 1)
  }
  const modes = [
    'missed',
    'answered',
    'queued',
    'failed read',
    'archived child',
    'queued then paused',
    'archived parent',
    'paused child',
    'new report',
    'member before report',
    'explicit dispatch',
    'open ticket',
    'pending wake',
    'other actor',
    'proposed goal',
    'paused goal',
    'active goal',
    'ordinary report',
    'interrupted',
    'waiting',
    'member input',
  ]
  try {
    for (const mode of modes) {
      await t.test(mode, async () => {
        await ack()
        const { id: sessionId } = await prisma.session.create({
          data: {
            ...scope,
            teammateId: chief.id,
            startedByMemberId: memberId,
            askedByMemberId: memberId,
            computerId,
            title: 'Design',
            status: 'idle',
          },
        })
        await prisma.threadTeammate.create({ data: { ...scope, sessionId, teammateId: chief.id } })
        const child = (await handleChildCall(db, scope, await row(sessionId), chief, {
          name: 'start_child',
          title: 'Design review',
          instructions: 'Write a design for review, no implementation.',
          teammate: builder.id,
          wait: true,
        })) as { threadId?: string; error?: string }
        const childId = child.threadId
        assert.ok(childId, child.error)
        await ack()
        const report = await handleChildCall(db, scope, await row(childId), builder, {
          name: 'report',
          status: mode === 'ordinary report' ? 'report' : 'needs_parent',
          summary: 'Design ready. Please decide on isolation.',
        })
        assert.ok(!('error' in report))
        await db.session.updateMany({ where: { id: childId }, data: { status: 'idle' } })
        await noteChildEvents(await row(childId), [
          { event: { type: 'turn.completed', at: new Date().toISOString() } },
        ])
        assert.ok((await row(childId)).reportDeliveredAt)
        const wake = await db.wakeup.findFirstOrThrow({
          where: { sessionId, kind: 'report', status: 'fired' },
        })
        await ack()
        function input(w: { id: string; note: string }) {
          return [
            {
              type: 'message.user',
              memberId: null,
              text: w.note,
              messageId: wakeupMessageId(w.id),
            },
            { type: 'turn.started', accountId, turnId: randomUUID() },
          ]
        }
        const incoming = input(wake)
        if (mode === 'other actor')
          incoming[1] = { ...incoming[1], teammateId: builder.id } as (typeof incoming)[1]
        const before =
          mode === 'member before report'
            ? [{ type: 'message.user', memberId, text: 'Hold this request.' }]
            : []
        await send(sessionId, 1, [...before, ...incoming])
        if (mode === 'answered') {
          const answer = (await messageThread(db, scope, await row(sessionId), chief, {
            threadId: childId,
            text: 'Revise section three, design only.',
          })) as { ok?: boolean; error?: string }
          assert.ok(answer.ok, answer.error)
          assert.equal((await row(childId)).reportDeliveredAt, null)
          await ack()
        }
        if (mode === 'archived child')
          await db.session.updateMany({ where: { id: childId }, data: { archivedAt: new Date() } })
        if (mode === 'archived parent')
          await db.session.updateMany({
            where: { id: sessionId },
            data: { archivedAt: new Date() },
          })
        if (mode === 'paused child')
          await db.session.updateMany({ where: { id: childId }, data: { status: 'paused' } })
        if (mode === 'new report')
          await db.session.updateMany({
            where: { id: childId },
            data: { reportDeliveredAt: new Date(wake.createdAt.getTime() + 1000) },
          })
        if (mode === 'open ticket')
          await prisma.ticket.create({
            data: { ...scope, sessionId, type: 'approval', title: 'Decision pending', payload: {} },
          })
        if (mode === 'pending wake')
          await prisma.wakeup.create({
            data: {
              ...scope,
              sessionId,
              teammateId: chief.id,
              note: 'Separate follow-up',
              wakeAt: new Date(Date.now() + 3600000),
            },
          })
        if (mode.endsWith(' goal'))
          await prisma.goal.create({
            data: {
              ...scope,
              sessionId,
              teammateId: chief.id,
              status:
                mode === 'paused goal'
                  ? 'paused'
                  : mode === 'proposed goal'
                    ? 'proposed'
                    : 'active',
              approvedByMemberId: memberId,
              approvedAt: new Date(),
              contract: {
                outcome: 'Design ready for review',
                recipe: { kind: 'person' },
                budget: { tokens: 5000000, hours: 24 },
                permissions: [],
              },
            },
          })
        const tool = {
          toolName: mode === 'explicit dispatch' ? 'message_thread' : 'read',
          toolCallId: randomUUID(),
        }
        const result = { type: 'message.done', id: randomUUID(), text: 'Two design issues remain.' }
        const stop = { type: 'turn.completed', finishReason: 'stop', toolErrors: 0, toolCalls: 0 }
        const member = { memberId, text: 'Hold.', messageId: randomUUID() }
        const end = [
          { type: 'tool.started', ...tool, input: { file_path: 'design.md' } },
          { type: 'tool.finished', ...tool, output: 'Section 3', isError: mode === 'failed read' },
          ...(mode === 'queued' ? [{ type: 'message.queued', ...member, waitingFor: 'turn' }] : []),
          ...(mode === 'member input' ? [{ type: 'message.user', ...member, steered: true }] : []),
          result,
          {
            ...stop,
            toolCalls: 1,
            toolErrors: mode === 'failed read' ? 1 : 0,
            finishReason: mode === 'interrupted' ? 'interrupted' : 'stop',
            waiting: mode === 'waiting',
          },
        ]
        if (mode === 'missed')
          end.push({ type: 'message.suggested', text: 'Review the changes', id: randomUUID() })
        await send(sessionId, 3 + before.length, end)
        const checks = () =>
          db.wakeup.findMany({
            where: { sessionId, kind: 'report', sourceId: { startsWith: 'parent-decision:' } },
          })
        if (mode === 'queued then paused') {
          const { asOfNow } = await import('../src/runner-commands.js')
          for (let n = 0; n < 80 && !(await checks()).some((w) => w.status === 'fired'); n++)
            await wait(25)
          const [queued] = await checks()
          assert.equal(queued?.status, 'fired')
          const commandId = 'wakeup:' + queued!.id
          const cmd = await db.runnerCommand.findFirstOrThrow({ where: { id: commandId } })
          assert.ok(cmd.sentAt)
          await db.runnerCommand.updateMany({
            where: { id: commandId },
            data: { sentAt: null, status: 'pending' },
          })
          await db.session.updateMany({ where: { id: childId }, data: { status: 'paused' } })
          assert.equal(await asOfNow(computerId, cmd.message as never), null)
          assert.equal(
            (await db.runnerCommand.findFirstOrThrow({ where: { id: commandId } })).status,
            'expired',
          )
        }
        if (mode === 'missed') {
          await send(sessionId, 3, end)
          for (let n = 0; n < 80 && !(await checks()).some((w) => w.status === 'fired'); n++)
            await wait(25)
          const replies = await checks()
          assert.equal(replies.length, 1)
          assert.equal(replies[0]!.teammateId, chief.id)
          assert.equal(replies[0]!.status, 'fired')
          assert.ok(replies[0]!.note.includes(childId))
          const sent = await db.runnerCommand.findMany({
            where: { id: 'wakeup:' + replies[0]!.id, sessionId },
          })
          assert.equal(sent.length, 1)
          assert.equal(sent[0]!.type, 'thread.prompt')
          assert.ok(sent[0]!.sentAt)
          assert.equal((sent[0]!.message as { memberId: null }).memberId, null)
          assert.ok((await row(childId)).reportDeliveredAt)
          await ack()
          const start = 3 + end.length
          const noAction = [...input(replies[0]!), result, stop]
          await send(sessionId, start, noAction)
          await send(sessionId, start, noAction)
          for (
            let n = 0;
            n < 80 && (await checks()).filter((w) => w.status === 'fired').length < 2;
            n++
          )
            await wait(25)
          const receipt = (await checks()).find((w) => w.id.startsWith('parent-decision:receipt:'))
          assert.equal(receipt?.status, 'fired')
          assert.ok(receipt!.note.includes(childId))
          await ack()
          await send(sessionId, start + noAction.length, [...input(receipt!), result, stop])
        }
        await wait(100)
        assert.equal(
          (await checks()).length,
          mode === 'missed' ? 2 : mode === 'queued then paused' ? 1 : 0,
        )
      })
    }
  } finally {
    for (const timer of conn.retries.values()) clearTimeout(timer)
    runner.close()
  }
})
