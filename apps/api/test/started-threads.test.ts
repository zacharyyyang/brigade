import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import type { ScheduleOperation, TaskOperation } from '@brigade/contracts'

// Threads a teammate starts at the top (src/started-threads.ts, docs/hand-offs.md), against the
// API's development database (apps/api/.env), in an organization of its own removed at the end;
// skipped when no database answers:
// - start_thread starts a thread for a teammate, itself by default, on the calling thread's
//   starter's accounts, for whoever asked there, in a project, on the lines of a list it names;
// - message_thread writes in a thread it started (from any of its teammate's threads for the same
//   person) or another thread its teammate is in, never in another one, and stops two threads writing to each other with nobody in between;
// - an older runner's task tools are answered with what replaced them (src/legacy-tasks.ts);
// - the migration that took the Tasks board away declares done the threads of tasks done.
const envFile = new URL('../.env', import.meta.url)
if (!process.env.DATABASE_URL && existsSync(envFile))
  process.env.DATABASE_URL = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL || undefined
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')

const { Prisma, prisma, scoped } = await import('../src/db.js')
const database = await Promise.race([
  prisma.$queryRaw`select "startedFromId" from "Session" limit 1`.then(() => true),
  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
]).catch(() => false)

type Sent = { type: string; [key: string]: unknown }
type Heard = { ok?: boolean; error?: string; output?: Record<string, unknown> }

const until = async (check: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}

const BACKLOG = [
  '# Backlog',
  '',
  '## To Do',
  '',
  '* [ ] Write the FAQ',
  '* [ ] Fix the export',
  '',
].join('\n')

describe('threads a teammate starts', { skip: !database && 'no database answers' }, () => {
  const suffix = randomUUID().slice(0, 8)
  const ids = {} as Record<
    | 'org'
    | 'user'
    | 'member'
    | 'workspace'
    | 'computer'
    | 'runner'
    | 'riley'
    | 'cody'
    | 'project'
    | 'from'
    | 'other',
    string
  >
  let db: ReturnType<typeof scoped>
  let scope: { organizationId: string; workspaceId: string }
  let sent: Sent[]
  let close: () => void

  before(async () => {
    const library = await import('../src/library.js')
    ids.org = `org-started-${suffix}`
    ids.user = `user-started-${suffix}`
    ids.member = `m-started-${suffix}`
    await prisma.organization.create({
      data: { id: ids.org, name: 'Started', slug: `started-${suffix}` },
    })
    await prisma.user.create({
      data: { id: ids.user, name: 'Ada', email: `${ids.user}@test.local` },
    })
    await prisma.member.create({
      data: { id: ids.member, organizationId: ids.org, userId: ids.user, role: 'owner' },
    })
    ids.workspace = (
      await prisma.workspace.create({ data: { organizationId: ids.org, name: 'Started' } })
    ).id
    scope = { organizationId: ids.org, workspaceId: ids.workspace }
    db = scoped(scope)
    ids.computer = (
      await db.computer.create({
        data: { kind: 'member_machine', memberId: ids.member, name: 'Laptop', status: 'running' },
      } as never)
    ).id
    ids.runner = (
      await db.runner.create({
        data: { computerId: ids.computer, tokenHash: `hash-${suffix}` },
      } as never)
    ).id
    await db.account.create({
      data: {
        memberId: ids.member,
        computerId: ids.computer,
        provider: 'claude_code',
        label: 'Claude',
        status: 'ready',
      },
    } as never)
    ids.riley = (
      await db.teammate.create({ data: { name: 'Riley', libraryAccess: 'read_write' } } as never)
    ).id
    ids.cody = (await db.teammate.create({ data: { name: 'Cody' } } as never)).id
    ids.project = (await db.project.create({ data: { name: 'Acme' } } as never)).id
    await library.saveLibraryFile(
      db,
      scope,
      { type: 'member', id: ids.member },
      { path: 'Projects/Acme/backlog.md', bytes: new TextEncoder().encode(BACKLOG) },
    )
    const thread = async (title: string) => {
      const session = await db.session.create({
        data: {
          teammateId: ids.riley,
          startedByMemberId: ids.member,
          askedByMemberId: ids.member,
          computerId: ids.computer,
          title,
          status: 'idle',
          origin: 'member',
        } as never,
      })
      await db.threadTeammate.create({
        data: { sessionId: session.id, teammateId: ids.riley } as never,
      })
      return session.id
    }
    ids.from = await thread('Plan the launch')
    ids.other = await thread('Something else')
    sent = []
    close = await connect()
  })

  /** Ada's computer, its runner connected: what it is sent goes in `sent`. */
  async function connect() {
    const { runnerSocket } = await import('../src/hub.js')
    const { PROTOCOL_VERSION } = await import('@brigade/contracts')
    const handle = runnerSocket({ id: ids.runner, computerId: ids.computer, ...scope })
    const ws = { send: (raw: string) => sent.push(JSON.parse(raw)), close: () => {} }
    handle.onMessage(
      JSON.stringify({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        version: '0.0.0',
        platform: 'linux-x64',
      }),
      ws as never,
    )
    await until(() => sent.some((m) => m.type === 'welcome'), 'the welcome')
    return () => handle.onClose()
  }

  after(async () => {
    close?.()
    if (ids.workspace) await prisma.workspace.deleteMany({ where: { id: ids.workspace } })
    await prisma.libraryObject.deleteMany({ where: { organizationId: ids.org } })
    await prisma.libraryObjectFolder.deleteMany({ where: { organizationId: ids.org } })
    await prisma.member.deleteMany({ where: { organizationId: ids.org } })
    await prisma.organization.deleteMany({ where: { id: ids.org } })
    await prisma.user.deleteMany({ where: { id: ids.user } })
  })

  /** A schedule call from a thread, as its runner sends it; what the runner heard. */
  async function op(sessionId: string, operation: ScheduleOperation, teammateId = ids.riley) {
    const { handleScheduleCall } = await import('../src/schedules.js')
    let heard: Heard = {}
    await handleScheduleCall(
      { computerId: ids.computer, ...scope },
      { type: 'schedule.call', callId: randomUUID(), sessionId, teammateId, operation } as never,
      (message) => (heard = message as never),
    )
    return heard
  }
  /** A task tool call of a runner before protocol 52; what it heard. */
  async function task(sessionId: string, operation: TaskOperation) {
    const { handleTaskCall } = await import('../src/legacy-tasks.js')
    let heard: Heard = {}
    await handleTaskCall(
      { computerId: ids.computer, ...scope },
      { type: 'task.call', callId: randomUUID(), sessionId, teammateId: ids.riley, operation },
      (message) => (heard = message as never),
    )
    return heard
  }
  /** The prompts its computer was sent for a thread, oldest first. */
  const prompts = (sessionId: string) =>
    sent.filter(
      (m) =>
        m.type === 'thread.prompt' && (m.thread as { sessionId?: string }).sessionId === sessionId,
    ) as (Sent & { text: string; memberId: string | null })[]

  test('start_thread starts a thread at the top for another teammate, on the lines it names', async () => {
    const heard = await op(ids.from, {
      name: 'start_thread',
      title: 'Write the FAQ',
      brief: 'The ten questions customers ask most. Done when it is live.',
      teammate: 'cody',
      list: 'Projects/Acme/backlog.md',
      items: ['Write the FAQ'],
    })
    assert.equal(heard.ok, true, heard.error)
    const threadId = heard.output!.threadId as string
    assert.equal(heard.output!.teammate, 'Cody')
    assert.deepEqual(heard.output!.items, ['Write the FAQ'])
    const thread = await db.session.findFirstOrThrow({ where: { id: threadId } })
    // At the top, not a child: in the sidebar, on Ada's accounts, for her, in the list's project.
    assert.equal(thread.parentId, null)
    assert.equal(thread.origin, 'member')
    assert.equal(thread.startedFromId, ids.from)
    assert.equal(thread.teammateId, ids.cody)
    assert.equal(thread.startedByMemberId, ids.member)
    assert.equal(thread.askedByMemberId, ids.member)
    assert.equal(thread.projectId, ids.project)
    // Its line is its item, before its first turn: marked in the file, linked, in its spec.
    const links = await db.listItemThread.findMany({ where: { sessionId: threadId } })
    assert.equal(links.length, 1)
    const item = await db.listItem.findFirstOrThrow({ where: { id: links[0]!.itemId } })
    assert.equal(item.text, 'Write the FAQ')
    await until(() => prompts(threadId).length > 0, 'its first prompt')
    const prompt = prompts(threadId)[0]!
    // Its first message says who started it and from where; no person typed it.
    assert.equal(prompt.memberId, null)
    assert.equal(
      prompt.text,
      '**Riley** started this thread from the thread “Plan the launch”:\n\n' +
        '**Write the FAQ**\n\nThe ten questions customers ask most. Done when it is live.',
    )
    const items = (prompt.thread as { items?: { id: string }[] }).items
    assert.deepEqual(
      items?.map((i) => i.id),
      [item.id],
    )
  })

  test('start_thread is for itself by default, in the project asked or none', async () => {
    const own = await op(ids.from, {
      name: 'start_thread',
      title: 'Rewrite the pricing page',
      brief: 'It came up while planning the launch.',
      project: null,
    })
    assert.equal(own.ok, true, own.error)
    const thread = await db.session.findFirstOrThrow({
      where: { id: own.output!.threadId as string },
    })
    assert.equal(thread.teammateId, ids.riley)
    assert.equal(thread.projectId, null)
    const named = await op(ids.from, {
      name: 'start_thread',
      title: 'Plan the webinar',
      brief: 'One hour, in December.',
      project: 'acme',
    })
    assert.equal(named.ok, true, named.error)
    assert.equal(
      (await db.session.findFirstOrThrow({ where: { id: named.output!.threadId as string } }))
        .projectId,
      ids.project,
    )
  })

  test('a teammate no one is called is refused, with the team named', async () => {
    const heard = await op(ids.from, {
      name: 'start_thread',
      title: 'x',
      brief: 'y',
      teammate: 'Max',
    })
    assert.equal(heard.ok, false)
    assert.equal(heard.error, 'No teammate is called "Max". The team: Cody, Riley.')
    // A list without its lines, or lines without their list.
    const half = await op(ids.from, {
      name: 'start_thread',
      title: 'x',
      brief: 'y',
      list: 'Projects/Acme/backlog.md',
    })
    assert.match(half.error ?? '', /Give the list/)
  })

  test('message_thread writes in a thread it started, and reopens it; never in another one', async () => {
    const started = await op(ids.from, {
      name: 'start_thread',
      title: 'Fix the export',
      brief: 'Exports fail with a 500.',
      teammate: 'Cody',
    })
    const threadId = started.output!.threadId as string
    await db.session.updateMany({
      where: { id: threadId },
      data: { status: 'idle', doneAt: new Date(), doneByType: 'teammate', doneById: ids.cody },
    })
    const heard = await op(ids.from, {
      name: 'message_thread',
      threadId,
      text: 'Also the PDF export.',
    })
    assert.equal(heard.ok, true, heard.error)
    await until(() => prompts(threadId).length > 1, 'the message')
    const message = prompts(threadId).at(-1)!
    assert.equal(message.memberId, null)
    assert.equal(
      message.text,
      '**Riley** commented from the thread “Plan the launch”:\n\nAlso the PDF export.',
    )
    // New work in it: no longer done.
    assert.equal((await db.session.findFirstOrThrow({ where: { id: threadId } })).doneAt, null)
    // From another of Riley's threads for Ada (a setup that went on in a second thread): it
    // started that thread, so it writes there too.
    const second = await op(ids.other, {
      name: 'message_thread',
      threadId,
      text: 'The key is in the vault now.',
    })
    assert.equal(second.ok, true, second.error)
    await until(
      () => prompts(threadId).at(-1)?.text.includes('The key is in the vault now.') ?? false,
      'the message from the second thread',
    )
    // From a thread of another teammate, which did not start it: refused, nothing sent.
    const elsewhere = await db.session.create({
      data: {
        teammateId: ids.cody,
        startedByMemberId: ids.member,
        askedByMemberId: ids.member,
        computerId: ids.computer,
        title: "Cody's own",
        status: 'idle',
        origin: 'member',
      } as never,
    })
    await db.threadTeammate.create({
      data: { sessionId: elsewhere.id, teammateId: ids.cody } as never,
    })
    const other = await op(ids.from, {
      name: 'start_thread',
      title: 'Clean the CRM',
      brief: 'Duplicates first.',
      project: null,
    })
    const riley = other.output!.threadId as string
    const before = prompts(riley).length
    const refused = await op(
      elsewhere.id,
      { name: 'message_thread', threadId: riley, text: 'Merge it.' },
      ids.cody,
    )
    assert.equal(refused.ok, false)
    assert.match(refused.error ?? '', /are not a teammate of that thread/)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(prompts(riley).length, before)

    // Cody, called in a thread of Riley's, starts one from there: Cody started it, so Cody writes
    // there from its own other thread, and Riley, whose thread it was started from, does not.
    await db.threadTeammate.create({ data: { sessionId: ids.from, teammateId: ids.cody } as never })
    const codys = await op(
      ids.from,
      { name: 'start_thread', title: 'Check the invoices', brief: 'March first.', project: null },
      ids.cody,
    )
    const invoices = codys.output!.threadId as string
    assert.ok(invoices, codys.error)
    const fromCody = await op(
      elsewhere.id,
      { name: 'message_thread', threadId: invoices, text: 'April too.' },
      ids.cody,
    )
    assert.equal(fromCody.ok, true, fromCody.error)
    const fromRiley = await op(ids.other, {
      name: 'message_thread',
      threadId: invoices,
      text: 'Skip March.',
    })
    assert.equal(fromRiley.ok, false)
    await db.threadTeammate.deleteMany({ where: { sessionId: ids.from, teammateId: ids.cody } })
  })

  test('message_thread writes in another thread its teammate is in, until nobody answers', async () => {
    const mine = await db.session.create({
      data: {
        teammateId: ids.riley,
        startedByMemberId: ids.member,
        askedByMemberId: ids.member,
        computerId: ids.computer,
        title: 'Google verification',
        status: 'idle',
        origin: 'member',
      } as never,
    })
    await db.threadTeammate.create({ data: { sessionId: mine.id, teammateId: ids.riley } as never })
    const heard = await op(ids.from, {
      name: 'message_thread',
      threadId: mine.id,
      text: 'The /cdn-cgi/rum address is closed.',
    })
    assert.equal(heard.ok, true, heard.error)
    await until(() => prompts(mine.id).length > 0, 'the message')
    const message = prompts(mine.id).at(-1)!
    assert.equal(message.memberId, null)
    assert.equal(
      message.text,
      '**Riley** commented from the thread “Plan the launch”:\n\nThe /cdn-cgi/rum address is closed.',
    )
    // Cody is not in it: refused, nothing sent.
    const before = prompts(mine.id).length
    const refused = await op(
      ids.from,
      { name: 'message_thread', threadId: mine.id, text: 'Hi.' },
      ids.cody,
    )
    assert.equal(refused.ok, false)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(prompts(mine.id).length, before)
    // Five messages from other threads with no person in between: no more. Counted as they are
    // sent, before the thread's runner records them (it is busy: none of them is an event yet).
    const { COMMENTS_IN_A_ROW } = await import('../src/started-threads.js')
    const send = (text: string) => op(ids.from, { name: 'message_thread', threadId: mine.id, text })
    // Refused while it moves to another computer: none of them takes a place.
    await prisma.session.update({ where: { id: mine.id }, data: { move: { to: 'elsewhere' } } })
    for (let i = 0; i <= COMMENTS_IN_A_ROW; i++)
      await assert.rejects(send('Moving?'), /moving to another computer/)
    await prisma.session.update({ where: { id: mine.id }, data: { move: Prisma.DbNull } })
    for (let i = 2; i < COMMENTS_IN_A_ROW; i++) assert.equal((await send(`${i}`)).ok, true)
    // One place left, two at once: one takes it.
    const both = await Promise.all([send('a'), send('b')])
    assert.deepEqual(both.map((h) => h.ok).sort(), [false, true])
    const looping = await send('Again.')
    assert.equal(looping.ok, false)
    assert.match(looping.error ?? '', /in a row with no word from a person/)
    // A person writes there: it may be written in again, five more times.
    const said = (seq: number, type: string) =>
      db.sessionEvent.create({
        data: {
          sessionId: mine.id,
          seq,
          type,
          data: { text: 'Go on.', memberId: ids.member, messageId: 'go-on' },
          at: new Date(),
        } as never,
      })
    await said(1, 'message.queued')
    for (let i = 0; i < COMMENTS_IN_A_ROW; i++) {
      const again = await send('Again.')
      assert.equal(again.ok, true, again.error)
    }
    // The same message, read later, is no new word from a person.
    await said(2, 'message.user')
    assert.equal((await send('Once more.')).ok, false)
  })

  test('message_thread writes in an archived thread it is in, which comes back; a sub-thread is refused by name', async () => {
    const thread = async (title: string, data: Record<string, unknown> = {}) => {
      const session = await db.session.create({
        data: {
          teammateId: ids.riley,
          startedByMemberId: ids.member,
          askedByMemberId: ids.member,
          computerId: ids.computer,
          title,
          status: 'idle',
          origin: 'member',
          ...data,
        } as never,
      })
      await db.threadTeammate.create({
        data: { sessionId: session.id, teammateId: ids.riley } as never,
      })
      return session.id
    }
    // Put away by its person: written in, it is back. Once it fails to come back (the database
    // refuses the write): nothing goes, it stays put away, and trying again sends it once.
    const archived = await thread('Put away', { archivedAt: new Date() })
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_keep_archived() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'archive write refused'; END $$ LANGUAGE plpgsql`)
    await prisma.$executeRawUnsafe(`CREATE TRIGGER test_keep_archived BEFORE UPDATE ON "Session"
      FOR EACH ROW WHEN (OLD.id = '${archived}' AND NEW."archivedAt" IS NULL)
      EXECUTE FUNCTION test_keep_archived()`)
    try {
      await assert.rejects(
        op(ids.from, { name: 'message_thread', threadId: archived, text: 'Done.' }),
        /archive write refused/,
      )
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER test_keep_archived ON "Session"')
      await prisma.$executeRawUnsafe('DROP FUNCTION test_keep_archived()')
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(prompts(archived).length, 0)
    assert.notEqual(
      (await db.session.findFirstOrThrow({ where: { id: archived } })).archivedAt,
      null,
    )
    const heard = await op(ids.from, { name: 'message_thread', threadId: archived, text: 'Done.' })
    assert.equal(heard.ok, true, heard.error)
    await until(() => prompts(archived).length > 0, 'the message')
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(prompts(archived).length, 1)
    const back = await db.session.findFirstOrThrow({ where: { id: archived } })
    assert.equal(back.archivedAt, null)
    // A sub-thread of another thread: refused, saying whose.
    const parent = await thread('Google verification')
    const sub = await thread('Check the scan', { parentId: parent })
    const refused = await op(ids.from, { name: 'message_thread', threadId: sub, text: 'Go.' })
    assert.equal(refused.ok, false)
    assert.match(refused.error ?? '', /sub-thread of “Google verification”/)
    assert.ok(refused.error?.includes(parent))
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(prompts(sub).length, 0)
    // No such thread.
    const none = await op(ids.from, { name: 'message_thread', threadId: 'nope', text: 'Go.' })
    assert.match(none.error ?? '', /not a thread you may write in/)
  })

  test('message_thread from a thread shared with another person: only where they may write too', async () => {
    // Bob asks in a thread of Ada's; Ada's other thread, on her own computer, is closed to him.
    const bobUser = `user-bob-${suffix}`
    await prisma.user.create({ data: { id: bobUser, name: 'Bob', email: `${bobUser}@test.local` } })
    const bob = (
      await prisma.member.create({
        data: {
          id: `member-bob-${suffix}`,
          organizationId: ids.org,
          userId: bobUser,
          role: 'member',
        },
      })
    ).id
    try {
      const thread = async (title: string, askedByMemberId: string) => {
        const session = await db.session.create({
          data: {
            teammateId: ids.riley,
            startedByMemberId: ids.member,
            askedByMemberId,
            computerId: ids.computer,
            title,
            status: 'idle',
            origin: 'member',
          } as never,
        })
        await db.threadTeammate.create({
          data: { sessionId: session.id, teammateId: ids.riley } as never,
        })
        return session.id
      }
      const shared = await thread('Shared with Bob', bob)
      const closed = await thread('Ada alone', ids.member)
      const heard = await op(shared, { name: 'message_thread', threadId: closed, text: 'Go.' })
      assert.equal(heard.ok, false)
      assert.match(heard.error ?? '', /may not write in that one/)
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(prompts(closed).length, 0)
      // Bob's own thread is closed to Ada: refused without a word of what it is.
      const bobs = async (title: string, parentId?: string, startedBy = bob) => {
        const session = await db.session.create({
          data: {
            teammateId: ids.riley,
            startedByMemberId: startedBy,
            askedByMemberId: startedBy,
            computerId: ids.computer,
            title,
            status: 'idle',
            origin: 'member',
            ...(parentId ? { parentId } : {}),
          } as never,
        })
        await db.threadTeammate.create({
          data: { sessionId: session.id, teammateId: ids.cody } as never,
        })
        return session.id
      }
      const secret = await bobs('Bob’s secret plan')
      const hidden = await op(ids.from, { name: 'message_thread', threadId: secret, text: 'Hi.' })
      assert.equal(hidden.ok, false)
      assert.match(hidden.error ?? '', /not a thread you may write in/)
      assert.ok(!hidden.error?.includes('secret plan') && !hidden.error?.includes('Cody'))
      // A sub-thread Ada may write in, under Bob's: its parent is not named.
      const sub = await bobs('Ada’s part', secret, ids.member)
      const under = await op(ids.from, { name: 'message_thread', threadId: sub, text: 'Hi.' })
      assert.equal(under.ok, false)
      assert.match(under.error ?? '', /another thread's sub-thread/)
      assert.ok(!under.error?.includes(secret) && !under.error?.includes('secret plan'))
    } finally {
      await prisma.session.deleteMany({ where: { startedByMemberId: bob } })
      await prisma.member.deleteMany({ where: { id: bob } })
      await prisma.user.deleteMany({ where: { id: bobUser } })
    }
  })

  test("an older runner's task tools are answered with what replaced them", async () => {
    // create_task for a teammate: the thread start_thread starts.
    const created = await task(ids.other, {
      name: 'create',
      title: 'Translate the docs',
      description: 'Into French.',
      priority: 'medium',
      assignee: 'Cody',
    })
    assert.equal(created.ok, true, created.error)
    const thread = await db.session.findFirstOrThrow({
      where: { id: created.output!.threadId as string },
    })
    assert.equal(thread.startedFromId, ids.other)
    assert.equal(thread.teammateId, ids.cody)
    // Its comments go there, as message_thread.
    const comment = await task(ids.other, {
      name: 'comment',
      threadId: thread.id,
      text: 'And Spanish.',
    })
    assert.equal(comment.ok, true, comment.error)
    // For itself: nothing to make, the work is here. In Backlog: no board, a list instead.
    assert.match(
      String((await task(ids.other, SELF as TaskOperation)).output?.note),
      /do the work here/,
    )
    const backlog = await task(ids.other, { ...SELF, assignee: 'none' } as TaskOperation)
    assert.equal(backlog.ok, false)
    assert.match(backlog.error ?? '', /no Tasks board any more.*add_item/)
    // The board read: the team, no task.
    const listed = await task(ids.other, { name: 'list' })
    assert.deepEqual(listed.output!.tasks, [])
    assert.deepEqual(
      (listed.output!.teammates as { name: string }[]).map((t) => t.name),
      ['Cody', 'Riley'],
    )
    // complete_task declares the thread done, as complete_thread would.
    const done = await task(ids.other, {
      name: 'complete',
      summary: 'Docs handed to Cody.',
      deliverables: [],
    })
    assert.equal(done.ok, true, done.error)
    const other = await db.session.findFirstOrThrow({ where: { id: ids.other } })
    assert.ok(other.doneAt)
    assert.equal(other.doneSummary, 'Docs handed to Cody.')
    assert.equal(other.doneById, ids.riley)
  })

  test('a thread its teammate declared done is pushed as finished work, once', async () => {
    const { workspaceItems } = await import('../src/notifications.js')
    const now = new Date()
    const thread = (title: string, doneByType: 'teammate' | 'member') =>
      db.session.create({
        data: {
          teammateId: ids.riley,
          startedByMemberId: ids.member,
          computerId: ids.computer,
          title,
          status: 'idle',
          doneAt: now,
          doneSummary: `${title}: delivered`,
          doneByType,
          doneById: doneByType === 'teammate' ? ids.riley : ids.member,
        } as never,
      })
    const done = await thread('Ship the FAQ', 'teammate')
    // A person who marked it done knows it.
    const marked = await thread('Tidy the docs', 'member')
    // The reply its teammate declared it done in.
    await db.sessionEvent.create({
      data: { sessionId: done.id, seq: 1, type: 'turn.completed', data: {}, at: now } as never,
    })
    const items = async (notify: 'needed' | 'finished' | 'everything') =>
      (
        await workspaceItems(
          scope,
          [{ id: ids.member, role: 'owner', notify }],
          new Date(now.getTime() + 1000),
        )
      ).items.get(ids.member)!
    const finished = await items('finished')
    assert.deepEqual(
      finished.filter((i) => i.tag === done.id).map((i) => [i.title, i.body, i.needs]),
      [['Riley finished', 'Ship the FAQ: delivered', false]],
    )
    assert.equal(
      finished.some((i) => i.tag === marked.id),
      false,
    )
    // With everything: the done says it, not its reply as well.
    assert.deepEqual(
      (await items('everything')).filter((i) => i.tag === done.id).map((i) => i.title),
      ['Riley finished'],
    )
    assert.equal(
      (await items('needed')).some((i) => i.tag === done.id),
      false,
    )
  })

  test('the migration declares done the threads of tasks done, by whoever completed them', async () => {
    const thread = async (title: string, done?: Date) =>
      (
        await db.session.create({
          data: {
            teammateId: ids.riley,
            startedByMemberId: ids.member,
            computerId: ids.computer,
            title,
            status: 'idle',
            ...(done ? { doneAt: done, doneSummary: 'Its own', doneByType: 'member' } : {}),
            doneById: done ? ids.member : null,
          } as never,
        })
      ).id
    const taskOf = async (sessionId: string, completedAt: Date | null, summary: string | null) => {
      const row = await db.task.create({
        data: { title: 'T', createdByMemberId: ids.member, completedAt, summary } as never,
      })
      await db.session.updateMany({ where: { id: sessionId }, data: { taskId: row.id } })
      return row.id
    }
    const at = new Date('2026-11-01T10:00:00Z')
    const byTeammate = await thread('Completed by Riley')
    const t1 = await taskOf(byTeammate, at, 'Shipped   the\nfix. '.repeat(40))
    await db.auditEntry.create({
      data: {
        actorType: 'teammate',
        actorId: ids.riley,
        action: 'task.completed',
        targetType: 'task',
        targetId: t1,
      } as never,
    })
    const byNobody = await thread('Settled on merge, long ago')
    await taskOf(byNobody, at, null)
    const open = await thread('Still going')
    await taskOf(open, null, null)
    const own = await thread('Done on its own', new Date('2026-11-02T10:00:00Z'))
    await taskOf(own, at, 'From the task')

    const sql = readFileSync(
      new URL('../prisma/migrations/20261105230000_tasks_gone/migration.sql', import.meta.url),
      'utf8',
    )
    const backfill = sql.slice(sql.indexOf('WITH completed AS'))
    await prisma.$executeRawUnsafe(backfill)
    // Twice: the second changes nothing.
    await prisma.$executeRawUnsafe(backfill)

    const row = (id: string) => db.session.findFirstOrThrow({ where: { id } })
    const a = await row(byTeammate)
    assert.deepEqual([a.doneAt, a.doneByType, a.doneById], [at, 'teammate', ids.riley])
    assert.equal(a.doneSummary?.length, 300)
    assert.match(a.doneSummary ?? '', /^Shipped the fix\. Shipped the fix\./)
    const b = await row(byNobody)
    assert.deepEqual(
      [b.doneAt, b.doneByType, b.doneById, b.doneSummary],
      [at, 'system', 'brigade', null],
    )
    assert.equal((await row(open)).doneAt, null)
    const c = await row(own)
    assert.deepEqual(
      [c.doneAt, c.doneSummary, c.doneByType],
      [new Date('2026-11-02T10:00:00Z'), 'Its own', 'member'],
    )
  })
})

const SELF = {
  name: 'create',
  title: 'Write the summary',
  description: '',
  priority: 'medium',
  assignee: 'self',
} as const
