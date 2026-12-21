import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'

// A thread's own harness and model (threadRun, docs/harnesses.md): the spec its starting teammate
// runs with, on the pick's login, from its first turn on; a turn under way keeps the run it started
// on; and the pick is kept only between turns. Against the API's development database
// (apps/api/.env), in an organization of its own removed at the end; skipped when no database
// answers.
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

describe("a thread's own model", { skip: !database && 'no database answers' }, () => {
  const suffix = randomUUID().slice(0, 8)
  const org = `org-run-${suffix}`
  const userId = `user-run-${suffix}`
  const memberId = `member-run-${suffix}`
  let workspaceId = ''
  let db: ReturnType<typeof scoped>
  let cloud = ''
  let claude = ''
  let teammateId = ''

  before(async () => {
    await prisma.organization.create({ data: { id: org, name: 'Run', slug: org } })
    await prisma.user.create({ data: { id: userId, name: 'Ada', email: `${userId}@test.local` } })
    await prisma.member.create({
      data: { id: memberId, organizationId: org, userId, role: 'owner' },
    })
    workspaceId = (await prisma.workspace.create({ data: { organizationId: org, name: 'Run' } })).id
    db = scoped({ organizationId: org, workspaceId })
    cloud = (
      await db.computer.create({
        data: { kind: 'cloud', name: 'Cloud computer', status: 'running' },
      } as never)
    ).id
    // Only a Claude account: the teammate's own login (Codex) has none.
    claude = (
      await db.account.create({
        data: {
          memberId,
          computerId: cloud,
          provider: 'claude_code',
          label: 'Claude',
          status: 'ready',
          isDefault: true,
        },
      } as never)
    ).id
    teammateId = (
      await db.teammate.create({ data: { name: 'Riley', harness: 'codex', model: null } } as never)
    ).id
  })

  after(async () => {
    if (workspaceId) await prisma.workspace.deleteMany({ where: { id: workspaceId } })
    await prisma.member.deleteMany({ where: { organizationId: org } })
    await prisma.organization.deleteMany({ where: { id: org } })
    await prisma.user.deleteMany({ where: { id: userId } })
  })

  async function thread(
    status: string,
    pick: { harness: string; model: string } | null,
    more: Record<string, unknown> = {},
  ) {
    const session = await db.session.create({
      data: {
        teammateId,
        startedByMemberId: memberId,
        computerId: cloud,
        accountId: claude,
        title: 'Pick',
        status,
        ...(pick ?? {}),
        ...more,
      } as never,
    })
    await db.threadTeammate.create({ data: { sessionId: session.id, teammateId } as never })
    return session.id
  }

  const haiku = { harness: 'claude_code', model: 'claude-haiku-5-5' }

  test('a new thread, starting with no turn yet, runs its first turn on the pick and its login', async () => {
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    const id = await thread('starting', haiku)
    const spec = await specFor(db, await loadThread(db, id))
    assert.equal(spec.teammate.harness, 'claude_code')
    assert.equal(spec.teammate.model, 'claude-haiku-5-5')
    assert.equal(spec.model, 'claude-haiku-5-5')
    assert.equal(spec.picked, true)
    assert.equal(spec.account.id, claude)
  })

  test("a thread on its teammate's own harness and model runs on no pick", async () => {
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    // Its own login (Codex) has an account here only in this test: the others run on Claude alone.
    const codex = await db.account.create({
      data: {
        memberId,
        computerId: cloud,
        provider: 'codex',
        label: 'Codex',
        status: 'ready',
        isDefault: true,
      },
    } as never)
    try {
      // The teammate's own (Codex on Default), picked by name: still its own.
      for (const pick of [null, { harness: 'codex', model: 'gpt-6.2-sol' }]) {
        const id = await thread('starting', pick, { accountId: codex.id })
        const spec = await specFor(db, await loadThread(db, id))
        assert.equal(spec.teammate.harness, 'codex')
        assert.equal(spec.picked, false)
      }
    } finally {
      await prisma.session.deleteMany({ where: { accountId: codex.id } })
      await prisma.account.delete({ where: { id: codex.id } })
    }
  })

  test('a turn under way keeps the run it started on, whatever pick was saved since', async () => {
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    const id = await thread('waiting', haiku)
    await db.sessionEvent.create({
      data: {
        sessionId: id,
        seq: 1,
        type: 'turn.started',
        data: {
          type: 'turn.started',
          at: new Date().toISOString(),
          teammateId,
          accountId: claude,
          harness: 'claude_code',
          model: 'claude-sonnet-5-5',
        },
        at: new Date(),
      } as never,
    })
    const spec = await specFor(db, await loadThread(db, id))
    assert.equal(spec.teammate.model, 'claude-sonnet-5-5')
    assert.equal(spec.model, 'claude-sonnet-5-5')
  })

  test('a message waiting for its turn after a completed one takes the pick, not the turn before', async () => {
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    // Running: a message is shown and waits for a slot; the turn before ran on Codex and completed.
    const id = await thread('running', haiku)
    const at = new Date()
    await db.sessionEvent.createMany({
      data: [
        {
          sessionId: id,
          seq: 1,
          type: 'turn.started',
          data: {
            type: 'turn.started',
            at: at.toISOString(),
            teammateId,
            accountId: claude,
            harness: 'codex',
            model: 'gpt-6.2-sol',
          },
          at,
        },
        {
          sessionId: id,
          seq: 2,
          type: 'turn.completed',
          data: { type: 'turn.completed', at: at.toISOString(), teammateId, finishReason: 'stop' },
          at,
        },
      ],
    } as never)
    const spec = await specFor(db, await loadThread(db, id))
    assert.equal(spec.teammate.harness, 'claude_code')
    assert.equal(spec.teammate.model, 'claude-haiku-5-5')
  })

  test('a message waiting for its turn after a failed one takes the pick, saved after that turn', async () => {
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    // The Codex turn failed (an error, no turn.completed); the pick was saved after it (runSeq 2).
    const id = await thread('running', haiku, { runSeq: 2, lastSeq: 2 })
    const at = new Date()
    await db.sessionEvent.createMany({
      data: [
        {
          sessionId: id,
          seq: 1,
          type: 'turn.started',
          data: {
            type: 'turn.started',
            at: at.toISOString(),
            teammateId,
            accountId: claude,
            harness: 'codex',
            model: 'gpt-6.2-sol',
          },
          at,
        },
        {
          sessionId: id,
          seq: 2,
          type: 'error',
          data: { type: 'error', at: at.toISOString(), teammateId, message: 'boom' },
          at,
        },
      ],
    } as never)
    const spec = await specFor(db, await loadThread(db, id))
    assert.equal(spec.teammate.harness, 'claude_code')
    assert.equal(spec.teammate.model, 'claude-haiku-5-5')
  })

  test('saving a pick notes where the thread was', async () => {
    const { saveThreadRun, loadThread } = await import('../src/thread-spec.js')
    const id = await thread('idle', null, { lastSeq: 7 })
    await saveThreadRun(await loadThread(db, id), haiku as never)
    const saved = await db.session.findFirstOrThrow({ where: { id } })
    assert.equal(saved.runSeq, 7)
  })

  test('the pick is kept only between turns', async () => {
    const { saveThreadRun, loadThread } = await import('../src/thread-spec.js')
    const busy = await thread('running', null)
    await assert.rejects(
      saveThreadRun(await loadThread(db, busy), haiku as never),
      /changes between turns/,
    )
    const idle = await thread('idle', null)
    // A prompt kept for its computer counts as a turn under way.
    await prisma.runnerCommand.create({
      data: {
        id: randomUUID(),
        organizationId: org,
        workspaceId,
        computerId: cloud,
        sessionId: idle,
        type: 'thread.prompt',
        status: 'pending',
        message: {},
      } as never,
    })
    await assert.rejects(
      saveThreadRun(await loadThread(db, idle), haiku as never),
      /changes between turns/,
    )
    await prisma.runnerCommand.deleteMany({ where: { sessionId: idle } })
    await saveThreadRun(await loadThread(db, idle), haiku as never)
    const saved = await db.session.findFirstOrThrow({ where: { id: idle } })
    assert.deepEqual([saved.harness, saved.model], ['claude_code', 'claude-haiku-5-5'])
  })
})
