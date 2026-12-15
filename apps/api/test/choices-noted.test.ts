import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import pg from 'pg'

// The choices card a thread ends on is noted as its events are stored (Session.choicesSeq,
// src/choices-waiting.ts), so that what waits on a person reads it rather than searching every
// idle thread's events. Through the runner's own path (src/hub/runner-messages.ts), against a
// real database: the local one of apps/api/.env, in an organization of its own that it removes at
// the end. Without a database to reach, those that need one are skipped.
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
    await client.query('select "choicesThrough" from "Session" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database answers (apps/api/.env DATABASE_URL)'

const { prisma, scoped } = await import('../src/db.js')
const { choicesAfter, choicesWaitingAmong } = await import('../src/choices-waiting.js')

const id = randomUUID().slice(0, 8)
const ids = { organization: `org-noted-${id}`, user: `user-noted-${id}`, member: `mem-noted-${id}` }
let scope: { organizationId: string; workspaceId: string }
let teammateId: string
let computerId: string
const db = () => scoped(scope)

before(async () => {
  if (skip) return
  await prisma.organization.create({
    data: { id: ids.organization, name: 'Noted test', slug: ids.organization },
  })
  await prisma.user.create({
    data: { id: ids.user, name: 'Member', email: `${ids.user}@example.com` },
  })
  await prisma.member.create({
    data: { id: ids.member, organizationId: ids.organization, userId: ids.user, role: 'owner' },
  })
  const workspace = await prisma.workspace.create({
    data: { organizationId: ids.organization, name: 'Noted test' },
  })
  scope = { organizationId: ids.organization, workspaceId: workspace.id }
  teammateId = (await prisma.teammate.create({ data: { ...scope, name: 'Riley' } })).id
  computerId = (
    await prisma.computer.create({
      data: { ...scope, kind: 'member_machine', memberId: ids.member, name: 'Laptop' },
    })
  ).id
})

after(async () => {
  if (skip) return
  await prisma.organization.deleteMany({ where: { id: ids.organization } })
  await prisma.user.deleteMany({ where: { id: ids.user } })
  await prisma.$disconnect()
})

type Event = Record<string, unknown> & { type: string }

const choices = (question: string) => ({
  question,
  options: [
    { id: 'a', label: '1 · Today' },
    { id: 'b', label: '2 · Desk' },
  ],
})
const person = (text: string): Event => ({ type: 'message.user', text, memberId: ids.member })
const card = (question: string, input: unknown = choices(question)): Event => ({
  type: 'tool.started',
  toolCallId: `${question}:offer_choices`,
  toolName: 'offer_choices',
  input,
})
const reply = (text: string): Event[] => [
  { type: 'message.done', id: text, text },
  { type: 'turn.completed', teammateId, finishReason: 'stop' },
]
const replies: Event = {
  type: 'tool.started',
  toolCallId: 'r:suggest_replies',
  toolName: 'suggest_replies',
  input: { replies: ['Go on'] },
}

let titles = 0
async function newThread(data: { choicesThrough?: number | null } = {}) {
  return (
    await prisma.session.create({
      data: {
        ...scope,
        teammateId,
        startedByMemberId: ids.member,
        computerId,
        title: `Thread ${++titles}`,
        status: 'idle',
        origin: 'member',
        ...data,
      },
    })
  ).id
}

const thread = (sessionId: string) =>
  prisma.session.findUniqueOrThrow({
    where: { id: sessionId },
    select: { lastSeq: true, choicesSeq: true, choicesThrough: true, updatedAt: true },
  })

/** Send these events as the thread's runner does, from `first` on, and wait until stored. */
async function send(sessionId: string, events: Event[], first: number) {
  const { fakeRunner } = await import('./in-hub.js')
  const { localHub } = await import('../src/hub/memory-host.js')
  const { onRunnerMessage } = await import('../src/hub/runner-messages.js')
  const runner = await fakeRunner(scope, computerId)
  const conn = localHub(scope.workspaceId).runners.get(computerId)!
  try {
    const sequenced = events.map((event, i) => ({
      sessionId,
      seq: first + i,
      event: { at: new Date().toISOString(), ...event },
    }))
    await runner.run(() =>
      onRunnerMessage(
        localHub(scope.workspaceId),
        conn,
        JSON.stringify({ type: 'events', events: sequenced }),
      ),
    )
    await conn.queue
  } finally {
    for (const timer of conn.retries.values()) clearTimeout(timer)
    runner.close()
  }
  // A turn's end may set the thread's status: idle again, as the threads read here are.
  await prisma.session.update({ where: { id: sessionId }, data: { status: 'idle' } })
}

/** Store these events as an older API did: lastSeq moves, the card is not noted. */
async function storeUnnoted(sessionId: string, events: Event[], first: number, moves = true) {
  await prisma.sessionEvent.createMany({
    data: events.map((event, i) => ({
      ...scope,
      sessionId,
      seq: first + i,
      type: event.type,
      data: { at: new Date().toISOString(), ...event },
      at: new Date(),
    })),
  })
  if (moves)
    await prisma.$executeRaw`
      UPDATE "Session" SET "lastSeq" = ${first + events.length - 1} WHERE id = ${sessionId}`
}

const waiting = async (sessionId: string) =>
  (await choicesWaitingAmong(db(), [sessionId])).get(sessionId)?.question

test('the card a thread ends on, from its events in order', () => {
  const at = (seq: number, event: Event) => ({ seq, event })
  assert.equal(choicesAfter(null, [at(1, person('Go')), at(2, card('Which?'))]), 2)
  assert.equal(choicesAfter(2, [at(3, person('Go with 1'))]), null, 'a message closes it')
  // This fork: suggested replies wait in Needs you at once, as a choices card does.
  assert.equal(choicesAfter(2, [at(3, replies)]), 3, 'reply buttons are a card too')
  assert.equal(
    choicesAfter(2, [at(3, card('Broken', { question: 'Broken' }))]),
    2,
    'one it cannot show leaves the one before it',
  )
  assert.equal(
    choicesAfter(null, [
      at(1, { ...card('Remote'), toolName: 'mcp__harness-tools__offer_choices' }),
    ]),
    1,
    'by its tool name, whatever server it came from',
  )
  assert.equal(choicesAfter(4, []), 4)
})

test('a new thread notes its card as its events are stored', { skip }, async () => {
  const sessionId = await newThread()
  await send(sessionId, [person('Rename Home'), card('Which name?'), ...reply('Two ideas.')], 1)
  assert.deepEqual(
    { ...(await thread(sessionId)), updatedAt: undefined },
    { lastSeq: 4, choicesSeq: 2, choicesThrough: 4, updatedAt: undefined },
  )
  assert.equal(await waiting(sessionId), 'Which name?')
  // Read from the note, not the events: a note that says none waits is believed.
  await prisma.$executeRaw`UPDATE "Session" SET "choicesSeq" = NULL WHERE id = ${sessionId}`
  assert.equal(await waiting(sessionId), undefined, 'read from the note')
  await prisma.$executeRaw`UPDATE "Session" SET "choicesSeq" = 2 WHERE id = ${sessionId}`

  // A person's message closes it; a card offered after it waits again.
  await send(sessionId, [person('Shorter')], 5)
  assert.equal((await thread(sessionId)).choicesSeq, null)
  assert.equal(await waiting(sessionId), undefined)
  await send(sessionId, [card('Shorter name?'), ...reply('Two more.')], 6)
  assert.equal((await thread(sessionId)).choicesSeq, 6)
  assert.equal(await waiting(sessionId), 'Shorter name?')

  // Dismissed, it waits on nobody; a later card does.
  await prisma.session.update({ where: { id: sessionId }, data: { choicesDismissedSeq: 6 } })
  assert.equal(await waiting(sessionId), undefined)
})

test('a thread from before the note is looked up once, then noted', { skip }, async () => {
  const sessionId = await newThread({ choicesThrough: null })
  await storeUnnoted(sessionId, [person('Rename Home'), card('Which name?'), ...reply('Ok.')], 1)
  const { updatedAt } = await thread(sessionId)
  assert.equal(await waiting(sessionId), 'Which name?', 'looked up in its events')
  const noted = await thread(sessionId)
  assert.deepEqual({ seq: noted.choicesSeq, through: noted.choicesThrough }, { seq: 2, through: 4 })
  assert.equal(+noted.updatedAt, +updatedAt, 'noting it is no activity')

  // From then on, the runner's events keep it.
  await send(sessionId, [person('Go with 1')], 5)
  assert.deepEqual(
    { ...(await thread(sessionId)), updatedAt: undefined },
    { lastSeq: 5, choicesSeq: null, choicesThrough: 5, updatedAt: undefined },
  )
  assert.equal(await waiting(sessionId), undefined)
})

test('a thread an older API wrote to is looked up again', { skip }, async () => {
  const sessionId = await newThread()
  await send(sessionId, [person('Rename Home'), card('Which name?'), ...reply('Ok.')], 1)
  // An older API, during the rollout, stores a message without noting it closes the card.
  await storeUnnoted(sessionId, [person('Go with 1')], 5)
  assert.equal(await waiting(sessionId), undefined, 'not the stale note')
  // Nor does the runner's next batch build on the stale note: the lookup noted the thread anew.
  const noted = await thread(sessionId)
  assert.deepEqual(
    { seq: noted.choicesSeq, through: noted.choicesThrough },
    { seq: null, through: 5 },
  )
  await send(sessionId, [card('Another?'), ...reply('Ok.')], 6)
  assert.equal(await waiting(sessionId), 'Another?')

  // One whose lastSeq moved past its note without a lookup in between: not built on either.
  await storeUnnoted(sessionId, [person('No')], 9)
  await send(sessionId, [{ type: 'raw', source: 'note', value: 'A note' }], 10)
  const after = await thread(sessionId)
  assert.equal(after.choicesThrough, 8, 'left as it was: looked up when next asked')
  assert.equal(await waiting(sessionId), undefined)
  assert.deepEqual(
    {
      seq: (await thread(sessionId)).choicesSeq,
      through: (await thread(sessionId)).choicesThrough,
    },
    { seq: null, through: 10 },
  )
})

test('a card stored past a gap is not noted before the gap fills', { skip }, async () => {
  const sessionId = await newThread({ choicesThrough: null })
  await storeUnnoted(sessionId, [person('Rename Home'), card('First?'), ...reply('Ok.')], 1)
  // A later turn's card arrived before the events 5 and 6: stored, lastSeq still 4.
  await storeUnnoted(sessionId, [card('Later?')], 7, false)
  assert.equal(await waiting(sessionId), 'First?', 'up to lastSeq, as the thread shows it')
  const noted = await thread(sessionId)
  assert.deepEqual({ seq: noted.choicesSeq, through: noted.choicesThrough }, { seq: 2, through: 4 })

  // Part of the gap fills: a person's message closes the first card.
  await send(sessionId, [person('Go with 1')], 5)
  assert.equal((await thread(sessionId)).choicesSeq, null)
  assert.equal(await waiting(sessionId), undefined)

  // The rest of it: the later card is reached, and waits.
  await send(sessionId, [{ type: 'turn.started', teammateId, accountId: 'a' }], 6)
  assert.deepEqual(
    { ...(await thread(sessionId)), updatedAt: undefined },
    { lastSeq: 7, choicesSeq: 7, choicesThrough: 7, updatedAt: undefined },
  )
  assert.equal(await waiting(sessionId), 'Later?')
})
