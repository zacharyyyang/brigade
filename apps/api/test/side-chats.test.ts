import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import pg from 'pg'

// Side chats (src/side-chats.ts, docs/side-panel.md) against a real database: opened beside a
// thread on its teammate and computer, numbered, listed for its panel, never reporting to their
// parent, and told on their first turn what the parent did since its last finished turn. The local
// one of apps/api/.env, in an organization of its own that it removes at the end. Without a
// database to reach, it is skipped.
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
    await client.query('select "side" from "Session" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database to reach (apps/api/.env DATABASE_URL)'

const { Prisma, prisma, scoped } = await import('../src/db.js')
const { closeSideChat, openSideChat, sideChatRefusal, sideChatsOf, sideOf, sideChatTitle } =
  await import('../src/side-chats.js')
const { requestMove, sideChatsAtWork } = await import('../src/move.js')
const { retryThread } = await import('../src/work.js')
const { asOfNow, commandExpired } = await import('../src/runner-commands.js')
const { loadThread } = await import('../src/thread-spec.js')
const { sidesFor } = await import('../src/hub/workspace-hub.js')
const { handleChildCall, noteChildEvents, settleStrandedChildren } =
  await import('../src/children.js')

const id = randomUUID().slice(0, 8)
const ids = {
  organization: `org-side-${id}`,
  user: `user-side-${id}`,
  member: `mem-side-${id}`,
  other: `mem-side-other-${id}`,
  otherUser: `user-side-other-${id}`,
}
let scope: { organizationId: string; workspaceId: string }
let riley: { id: string; name: string }
let computerId: string
const as = (memberId: string) => ({
  ...scope,
  userId: memberId === ids.member ? ids.user : ids.otherUser,
  memberId,
  role: 'member' as const,
})

before(async () => {
  if (skip) return
  await prisma.organization.create({
    data: { id: ids.organization, name: 'Side test', slug: ids.organization },
  })
  for (const [user, member] of [
    [ids.user, ids.member],
    [ids.otherUser, ids.other],
  ] as const) {
    await prisma.user.create({ data: { id: user, name: user, email: `${user}@example.com` } })
    await prisma.member.create({
      data: { id: member, organizationId: ids.organization, userId: user, role: 'member' },
    })
  }
  const workspace = await prisma.workspace.create({
    data: { organizationId: ids.organization, name: 'Side test' },
  })
  scope = { organizationId: ids.organization, workspaceId: workspace.id }
  const row = await prisma.teammate.create({ data: { ...scope, name: 'Riley' } })
  riley = { id: row.id, name: 'Riley' }
  const computer = await prisma.computer.create({
    data: { ...scope, kind: 'member_machine', memberId: ids.member, name: 'Laptop' },
  })
  computerId = computer.id
})

after(async () => {
  if (skip) return
  await prisma.organization.deleteMany({ where: { id: ids.organization } })
  await prisma.user.deleteMany({ where: { id: { in: [ids.user, ids.otherUser] } } })
  await prisma.$disconnect()
})

let titles = 0
async function parentThread(data: object = {}) {
  const parent = await prisma.session.create({
    data: {
      ...scope,
      teammateId: riley.id,
      startedByMemberId: ids.member,
      computerId,
      title: `Thread ${++titles}`,
      status: 'running',
      origin: 'member',
      ...data,
    } as never,
  })
  await prisma.threadTeammate.create({
    data: { ...scope, sessionId: parent.id, teammateId: riley.id } as never,
  })
  return parent
}

const seqs = new Map<string, number>()
async function event(sessionId: string, type: string, data: object = {}) {
  const seq = (seqs.get(sessionId) ?? 0) + 1
  seqs.set(sessionId, seq)
  await prisma.sessionEvent.create({
    data: { ...scope, sessionId, seq, type, data: { type, ...data }, at: new Date() },
  })
}

test('titles go Side chat, Side chat 2, then the first free number', () => {
  assert.equal(sideChatTitle([]), 'Side chat')
  assert.equal(sideChatTitle(['Side chat']), 'Side chat 2')
  assert.equal(sideChatTitle(['Side chat', 'Side chat 3']), 'Side chat 2')
  assert.equal(sideChatTitle(['Side chat', 'Side chat 2']), 'Side chat 3')
})

test(
  "a side chat opens on its parent's teammate, computer and project, out of the tree",
  { skip },
  async () => {
    const parent = await parentThread({ private: true })
    const db = scoped(scope)
    const first = await openSideChat(db, as(ids.member), parent.id)
    assert.equal(first.title, 'Side chat')
    assert.equal(first.used, false)
    const row = await prisma.session.findFirstOrThrow({ where: { id: first.id } })
    assert.equal(row.side, true)
    assert.equal(row.parentId, parent.id)
    assert.equal(row.rootId, parent.id)
    assert.equal(row.teammateId, riley.id)
    assert.equal(row.computerId, computerId)
    assert.equal(row.origin, 'member')
    assert.equal(row.private, true)
    assert.equal(row.startedByMemberId, ids.member)
    assert.equal(row.status, 'idle')
    assert.ok(await prisma.threadTeammate.findFirst({ where: { sessionId: row.id } }))
    // One still unused in a tab is never taken up: "Side chat" beside it opens another.
    const beside = await openSideChat(db, as(ids.member), parent.id, [first.id])
    assert.notEqual(beside.id, first.id)
    assert.equal(beside.title, 'Side chat 2')
    // Its tab closed, the next "Side chat" takes up the oldest unused one again.
    assert.equal((await openSideChat(db, as(ids.member), parent.id, [beside.id])).id, first.id)
    assert.equal((await openSideChat(db, as(ids.member), parent.id)).id, first.id)
    await prisma.session.delete({ where: { id: beside.id } })
    // Several per thread, each a tab: once the first was used, the next is another.
    await event(row.id, 'message.user', { text: 'First' })
    const second = await openSideChat(db, as(ids.member), parent.id)
    assert.equal(second.title, 'Side chat 2')
    // Listed for its panel, oldest first; used once a message was sent in it.
    const listed = await sideChatsOf(db, parent.id)
    assert.deepEqual(
      listed.map((s) => [s.title, s.used]),
      [
        ['Side chat', true],
        ['Side chat 2', false],
      ],
    )
    // Not a side chat of a side chat.
    await assert.rejects(openSideChat(db, as(ids.member), first.id), /no side chat of its own/)
    // Its parent going takes it along.
    await prisma.session.delete({ where: { id: parent.id } })
    assert.equal(await prisma.session.count({ where: { id: { in: [first.id, second.id] } } }), 0)
  },
)

test('only who may write in the thread opens one', { skip }, async () => {
  const parent = await parentThread()
  await assert.rejects(
    openSideChat(scoped(scope), as(ids.other), parent.id),
    /Only who may write in this thread/,
  )
})

test('a side chat never reports to its parent', { skip }, async () => {
  const parent = await parentThread({ status: 'idle' })
  const db = scoped(scope)
  const opened = await openSideChat(db, as(ids.member), parent.id)
  const chat = await prisma.session.findFirstOrThrow({ where: { id: opened.id } })
  await event(chat.id, 'message.user', { text: 'What does this do?' })
  await event(chat.id, 'message.done', { text: 'It exports rows.' })
  await prisma.session.update({
    where: { id: chat.id },
    data: { updatedAt: new Date(Date.now() - 10 * 60_000) },
  })
  // The end of its turn, as the hub hands it over, and again as the stranded sweep would.
  await noteChildEvents(chat, [{ event: { type: 'turn.completed', at: new Date().toISOString() } }])
  await settleStrandedChildren(scope.workspaceId)
  const after = await prisma.session.findFirstOrThrow({ where: { id: chat.id } })
  assert.equal(after.report, null)
  assert.equal(after.reportDeliveredAt, null)
  assert.equal(after.reportDueAt, null)
  // Its parent was not woken: nothing was sent to it.
  assert.equal(await prisma.sessionEvent.count({ where: { sessionId: parent.id } }), 0)
  assert.equal(await prisma.runnerCommand.count({ where: { sessionId: parent.id } }), 0)
  // Nor may its teammate report.
  const refused = await handleChildCall(db, scope, chat, riley, {
    name: 'report',
    status: 'report',
    summary: 'Done',
  } as never)
  assert.match((refused as { error: string }).error, /no parent/)
})

test(
  'its first turn is told what the parent did since its last finished turn',
  { skip },
  async () => {
    const parent = await parentThread()
    await event(parent.id, 'message.user', { text: 'Old' })
    await event(parent.id, 'turn.completed', { finishReason: 'stop' })
    await event(parent.id, 'message.user', { text: 'Fix the login' })
    await event(parent.id, 'tool.started', { toolName: 'Bash', input: { command: 'pnpm test' } })
    const opened = await openSideChat(scoped(scope), as(ids.member), parent.id)
    const chat = await prisma.session.findFirstOrThrow({ where: { id: opened.id } })
    const thread = { ...chat, parent: { id: parent.id, title: parent.title } }
    const side = await sideOf(scope, thread, riley.id)
    assert.deepEqual(side, {
      parentId: parent.id,
      parentTitle: parent.title,
      starter: true,
      digest: '- The person wrote: Fix the login\n- Ran Bash: pnpm test',
    })
    // Once it ran, its conversation has the rest: no digest.
    await event(chat.id, 'turn.started')
    assert.equal((await sideOf(scope, thread, riley.id))?.digest, '')
    // Any other thread has no side.
    assert.equal(await sideOf(scope, { ...parent, parent: null }, riley.id), null)
  },
)

test(
  'closing a tab deletes nothing; a side chat never used is opened again rather than another',
  { skip },
  async () => {
    const parent = await parentThread({ status: 'idle' })
    const db = scoped(scope)
    const open = () => openSideChat(db, as(ids.member), parent.id)
    const there = async (chatId: string) =>
      (await prisma.session.count({ where: { id: chatId } })) > 0
    // Never used: its tab's × keeps it, and the next side chat is the same one.
    const unused = await open()
    assert.deepEqual(await closeSideChat(), { deleted: false })
    assert.ok(await there(unused.id))
    assert.equal((await open()).id, unused.id)
    // Its first message held by a cap: used (its ticket holds the message), so a new one opens.
    await prisma.session.update({ where: { id: unused.id }, data: { status: 'paused' } })
    await prisma.ticket.create({
      data: { ...scope, sessionId: unused.id, type: 'cap', title: 'Cap', payload: {} } as never,
    })
    assert.equal((await sideChatsOf(db, parent.id)).find((c) => c.id === unused.id)?.used, true)
    const queued = await open()
    assert.notEqual(queued.id, unused.id)
    // A message on its way to a computer that starts: used too.
    await prisma.runnerCommand.create({
      data: {
        id: `cmd-${queued.id}`,
        ...scope,
        computerId,
        sessionId: queued.id,
        type: 'thread.prompt',
        message: {},
      } as never,
    })
    const asked = await open()
    assert.ok(![unused.id, queued.id].includes(asked.id))
    // A message in it: used.
    await event(asked.id, 'message.user', { text: 'Why?' })
    const next = await open()
    assert.ok(![unused.id, queued.id, asked.id].includes(next.id))
    // Another member's unused one is not taken up.
    await prisma.session.update({ where: { id: next.id }, data: { startedByMemberId: ids.other } })
    assert.notEqual((await open()).id, next.id)
    assert.ok(await there(parent.id))
  },
)

test(
  'a side chat takes no message once its thread is on another computer, nor moves alone',
  { skip },
  async () => {
    const parent = await parentThread({ status: 'idle' })
    const db = scoped(scope)
    const opened = await openSideChat(db, as(ids.member), parent.id)
    const chat = await loadThread(db, opened.id)
    assert.equal(await sideChatRefusal(chat as never), undefined)
    const elsewhere = await prisma.computer.create({
      data: { ...scope, kind: 'member_machine', memberId: ids.member, name: 'Desktop' },
    })
    // Moving alone would leave it working in another copy of its thread's folder.
    await assert.rejects(
      requestMove(db, as(ids.member), chat, elsewhere.id),
      /runs where its thread does/,
    )
    // Its thread moving, then moved: its folder and conversation are there now.
    await prisma.session.update({
      where: { id: parent.id },
      data: { move: { to: elsewhere.id, phase: 'waiting' } },
    })
    assert.match((await sideChatRefusal(chat as never)) ?? '', /moved to another computer/)
    await prisma.session.update({
      where: { id: parent.id },
      data: { move: Prisma.DbNull, computerId: elsewhere.id },
    })
    assert.match((await sideChatRefusal(chat as never)) ?? '', /moved to another computer/)
    // Never used, it is not opened again there: a new one is, beside the thread where it is now.
    const there = await openSideChat(db, as(ids.member), parent.id)
    assert.notEqual(there.id, opened.id)
    assert.equal((await loadThread(db, there.id)).computer.id, elsewhere.id)
    assert.equal((await openSideChat(db, as(ids.member), parent.id)).id, there.id)
    // Any other thread: nothing to refuse.
    assert.equal(await sideChatRefusal((await loadThread(db, parent.id)) as never), undefined)
    // Nor is a failed turn of it tried again on the old computer.
    await assert.rejects(
      retryThread(db, scope, chat as never, ids.member),
      /moved to another computer/,
    )
  },
)

test(
  "a thread's move waits for its side chats at work, or with a message on its way",
  {
    skip,
  },
  async () => {
    const parent = await parentThread({ status: 'idle' })
    const db = scoped(scope)
    const chat = await openSideChat(db, as(ids.member), parent.id)
    assert.equal(await sideChatsAtWork(db, parent.id), false)
    await prisma.runnerCommand.create({
      data: {
        id: `cmd-move-${chat.id}`,
        ...scope,
        computerId,
        sessionId: chat.id,
        type: 'thread.prompt',
        message: {},
      } as never,
    })
    assert.equal(await sideChatsAtWork(db, parent.id), true)
    await prisma.runnerCommand.update({
      where: { id: `cmd-move-${chat.id}` },
      data: { status: 'acked' },
    })
    await prisma.session.update({ where: { id: chat.id }, data: { status: 'running' } })
    assert.equal(await sideChatsAtWork(db, parent.id), true)
    await prisma.session.update({ where: { id: chat.id }, data: { status: 'idle' } })
    assert.equal(await sideChatsAtWork(db, parent.id), false)
  },
)

test(
  'a side chat message kept as its thread began moving is not sent to the old computer',
  { skip },
  async () => {
    const parent = await parentThread({ status: 'idle' })
    const db = scoped(scope)
    const chat = await openSideChat(db, as(ids.member), parent.id)
    const kept = {
      type: 'thread.prompt',
      commandId: `cmd-race-${chat.id}`,
      thread: { sessionId: chat.id },
      then: [],
    }
    await prisma.runnerCommand.create({
      data: {
        id: kept.commandId,
        ...scope,
        computerId,
        sessionId: chat.id,
        type: 'thread.prompt',
        message: kept,
      } as never,
    })
    // Kept before the move: it goes, and the move waits for it.
    assert.ok(await asOfNow(computerId, kept as never))
    // The move began between its check and its keeping: not sent, and the move goes on.
    await prisma.session.update({
      where: { id: parent.id },
      data: { move: { to: 'elsewhere', phase: 'waiting' } },
    })
    assert.equal(await asOfNow(computerId, kept as never), null)
    assert.equal(await commandExpired(kept.commandId), true)
    assert.equal(await sideChatsAtWork(db, parent.id), false)
    // What a turn taken in before needs to end still goes: an answer to its question.
    const answer = {
      type: 'thread.answer',
      commandId: `cmd-answer-${chat.id}`,
      thread: { sessionId: chat.id },
      questionId: 'q1',
      answer: 'Yes',
    }
    await prisma.runnerCommand.create({
      data: {
        id: answer.commandId,
        ...scope,
        computerId,
        sessionId: chat.id,
        type: 'thread.answer',
        message: answer,
      } as never,
    })
    assert.ok(await asOfNow(computerId, answer as never))
    assert.equal(await commandExpired(answer.commandId), false)
    // A retry starts a turn, as a message does: it does not go.
    const retry = {
      type: 'thread.retry',
      commandId: `cmd-retry-${chat.id}`,
      thread: { sessionId: chat.id },
      error: 'Failed',
    }
    await prisma.runnerCommand.create({
      data: {
        id: retry.commandId,
        ...scope,
        computerId,
        sessionId: chat.id,
        type: 'thread.retry',
        message: retry,
      } as never,
    })
    assert.equal(await asOfNow(computerId, retry as never), null)
    assert.equal(await commandExpired(retry.commandId), true)
  },
)

test('commands for a side chat are known as such, to hold them from an older runner', () => {
  const spec = (side?: object) => ({ sessionId: 's', ...(side ? { side } : {}) })
  const prompt = (thread: object, then: object[] = []) =>
    ({ type: 'thread.prompt', commandId: 'c', thread, then }) as never
  assert.equal(sidesFor(prompt(spec({ parentId: 'p' }))), true)
  assert.equal(sidesFor(prompt(spec(), [spec({ parentId: 'p' })])), true)
  assert.equal(sidesFor(prompt(spec())), false)
  assert.equal(sidesFor({ type: 'thread.settle', commandId: 'c', sessionId: 's' } as never), false)
})
