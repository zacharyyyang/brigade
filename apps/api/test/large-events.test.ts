import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import type { SequencedEvent } from '@brigade/contracts'
import pg from 'pg'

// A runner's replay with large events (src/hub/runner-messages.ts): stored and acknowledged a run
// at a time, so that a hub reset halfway goes on from there. The runner's own path against a real
// database: the local one of apps/api/.env, in an organization of its own that it removes at the
// end. Without a database to reach, skipped.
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

async function reachable() {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  })
  try {
    await client.connect()
    await client.query('select 1 from "Session" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database answers (apps/api/.env DATABASE_URL)'

const { prisma } = await import('../src/db.js')
const { storeRuns } = await import('../src/hub/runner-messages.js')

const id = randomUUID().slice(0, 8)
const ids = {
  organization: `org-large-${id}`,
  user: `user-large-${id}`,
  member: `mem-large-${id}`,
}
let scope: { organizationId: string; workspaceId: string }
let computerId: string
let sessionId: string

before(async () => {
  if (skip) return
  await prisma.organization.create({
    data: { id: ids.organization, name: 'Large events test', slug: ids.organization },
  })
  await prisma.user.create({
    data: { id: ids.user, name: 'Member', email: `${ids.user}@example.com` },
  })
  await prisma.member.create({
    data: { id: ids.member, organizationId: ids.organization, userId: ids.user, role: 'owner' },
  })
  const workspace = await prisma.workspace.create({
    data: { organizationId: ids.organization, name: 'Large events test' },
  })
  scope = { organizationId: ids.organization, workspaceId: workspace.id }
  const teammate = await prisma.teammate.create({ data: { ...scope, name: 'Riley' } })
  computerId = (
    await prisma.computer.create({
      data: { ...scope, kind: 'member_machine', memberId: ids.member, name: 'Mac mini' },
    })
  ).id
  sessionId = (
    await prisma.session.create({
      data: {
        ...scope,
        teammateId: teammate.id,
        startedByMemberId: ids.member,
        computerId,
        title: 'Keyword research',
        status: 'running',
        origin: 'member',
      },
    })
  ).id
})

after(async () => {
  if (skip) return
  await prisma.organization.deleteMany({ where: { id: ids.organization } })
  await prisma.user.deleteMany({ where: { id: ids.user } })
  await prisma.$disconnect()
})

const small = (seq: number): SequencedEvent => ({
  sessionId: sessionId ?? 's1',
  seq,
  event: { at: new Date().toISOString(), type: 'raw', source: 'runner', value: 'x' },
})
const large = (seq: number): SequencedEvent => ({
  sessionId: sessionId ?? 's1',
  seq,
  event: {
    at: new Date().toISOString(),
    type: 'tool.finished',
    toolCallId: `call-${seq}`,
    toolName: 'dataforseo_api_request',
    output: { items: Array.from({ length: 2_000 }, () => 'a listing '.repeat(100)) },
    isError: false,
  },
})

test('events are stored in runs of about a megabyte, a larger one alone, in order', () => {
  const seqs = (events: SequencedEvent[]) => storeRuns(events).map((r) => r.map((e) => e.seq))
  assert.deepEqual(seqs([]), [])
  assert.deepEqual(seqs([small(1), small(2)]), [[1, 2]])
  assert.deepEqual(seqs([small(1), large(2), large(3), small(4), small(5)]), [
    [1],
    [2],
    [3],
    [4, 5],
  ])
})

test('a replay of large events is acknowledged run by run', { skip }, async () => {
  const { fakeRunner } = await import('./in-hub.js')
  const { localHub } = await import('../src/hub/memory-host.js')
  const { onRunnerMessage } = await import('../src/hub/runner-messages.js')
  const runner = await fakeRunner(scope, computerId)
  const hub = localHub(scope.workspaceId)
  const conn = hub.runners.get(computerId)!
  try {
    const events = [small(1), large(2), large(3), small(4)]
    await runner.run(() => onRunnerMessage(hub, conn, JSON.stringify({ type: 'events', events })))
    await conn.queue
    assert.deepEqual(
      runner.sent.filter((m) => m.type === 'ack').map((m) => m.seq),
      [1, 2, 3, 4],
    )
    const stored = await prisma.sessionEvent.findMany({
      where: { sessionId },
      orderBy: { seq: 'asc' },
      select: { seq: true, data: true },
    })
    assert.deepEqual(
      stored.map((e) => e.seq),
      [1, 2, 3, 4],
    )
    assert.deepEqual(stored[1]!.data, events[1]!.event)
  } finally {
    for (const timer of conn.retries.values()) clearTimeout(timer)
    runner.close()
  }
})

test('events behind a missing one wait, then all go once it comes', { skip }, async () => {
  const { fakeRunner } = await import('./in-hub.js')
  const { localHub } = await import('../src/hub/memory-host.js')
  const { onRunnerMessage } = await import('../src/hub/runner-messages.js')
  const runner = await fakeRunner(scope, computerId)
  const hub = localHub(scope.workspaceId)
  const conn = hub.runners.get(computerId)!
  const send = (events: SequencedEvent[]) =>
    runner.run(() => onRunnerMessage(hub, conn, JSON.stringify({ type: 'events', events })))
  try {
    // After the four of the test before.
    await send([large(6), large(7), small(8)])
    await send([small(5)])
    assert.deepEqual(
      runner.sent.filter((m) => m.type === 'ack').map((m) => m.seq),
      [4, 4, 4, 8],
    )
  } finally {
    for (const timer of conn.retries.values()) clearTimeout(timer)
    runner.close()
  }
})
