import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import pg from 'pg'

// follow_thread (src/children.ts) against a real database: the local one of apps/api/.env, in an
// organization of its own that it removes at the end. Without a database to reach, it is skipped.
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
    await client.query('select 1 from "ThreadFollow" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database to reach (apps/api/.env DATABASE_URL)'

const { childNote, FOLLOWERS_PER_THREAD, noteThreads } = await import('@brigade/contracts')
const { prisma, scoped } = await import('../src/db.js')
const {
  handleChildCall,
  noteChildEvents,
  noteFollowedEvents,
  settleOverdueChildren,
  unfollowThread,
} = await import('../src/children.js')

type Row = Awaited<ReturnType<typeof prisma.session.create>>
const id = randomUUID().slice(0, 8)
const ids = {
  organization: `org-follow-${id}`,
  user: `user-follow-${id}`,
  member: `mem-follow-${id}`,
}
let scope: { organizationId: string; workspaceId: string }
let teammate: { id: string; name: string }
let computerId: string
let support: string
let otherPlaybook: string

before(async () => {
  if (skip) return
  await prisma.organization.create({
    data: { id: ids.organization, name: 'Follow test', slug: ids.organization },
  })
  await prisma.user.create({
    data: { id: ids.user, name: 'Ada', email: `${ids.user}@example.com` },
  })
  await prisma.member.create({
    data: { id: ids.member, organizationId: ids.organization, userId: ids.user, role: 'owner' },
  })
  const workspace = await prisma.workspace.create({
    data: { organizationId: ids.organization, name: 'Follow test' },
  })
  scope = { organizationId: ids.organization, workspaceId: workspace.id }
  const riley = await prisma.teammate.create({ data: { ...scope, name: 'Riley' } })
  teammate = { id: riley.id, name: riley.name }
  // A member's machine with a Claude account, offline: a wake-up's prompt finds it so and
  // waits, as it would.
  const computer = await prisma.computer.create({
    data: { ...scope, kind: 'member_machine', memberId: ids.member, name: 'Laptop' },
  })
  computerId = computer.id
  await prisma.account.create({
    data: {
      ...scope,
      memberId: ids.member,
      computerId,
      provider: 'claude_code',
      label: 'Claude',
      status: 'ready',
    },
  })
  const installation = (key: string) =>
    prisma.playbookInstallation.create({
      data: {
        ...scope,
        playbookKey: key,
        version: '1.0.0',
        manifest: { name: 'Support', apps: [], actions: [] },
        teammateId: riley.id,
        ownerMemberId: ids.member,
        createdByMemberId: ids.member,
        status: 'active',
      },
    })
  support = (await installation('brigade/support-bugs')).id
  otherPlaybook = (await installation('brigade/ship-and-tell')).id
})

after(async () => {
  if (skip) return
  // The workspace's rows go with it, the append-only logs included.
  await prisma.organization.deleteMany({ where: { id: ids.organization } })
  await prisma.user.deleteMany({ where: { id: ids.user } })
  await prisma.$disconnect()
})

let titles = 0
const thread = (data: {
  title?: string
  parentId?: string
  playbookRunId?: string | null
  archivedAt?: Date
}): Promise<Row> =>
  prisma.session.create({
    data: {
      ...scope,
      teammateId: teammate.id,
      startedByMemberId: ids.member,
      computerId,
      title: `Thread ${++titles}`,
      origin: data.parentId ? 'child' : 'trigger',
      ...(data.parentId ? { parentTeammateId: teammate.id, awaited: true } : {}),
      ...data,
    },
  })

/** A run of a playbook and its root thread: a customer's mail. */
async function runThread(installationId = support, options: { dryRun?: boolean } = {}) {
  const run = await prisma.playbookRun.create({
    data: { ...scope, installationId, dryRun: options.dryRun ?? false },
  })
  const root = await thread({ title: `Mail ${titles + 1}`, playbookRunId: run.id })
  await prisma.playbookRun.update({ where: { id: run.id }, data: { rootSessionId: root.id } })
  return root
}

/** A run's child that fixes the bug, as start_child makes it: in the run. */
const fixOf = (root: Row) =>
  thread({ title: 'Fix the CSV export', parentId: root.id, playbookRunId: root.playbookRunId })

const call = (session: Row, op: Parameters<typeof handleChildCall>[4]) =>
  handleChildCall(scoped(scope), scope, session, teammate, op) as Promise<Record<string, any>>

const follow = (follower: Row, followed: { id: string }, keep?: boolean) =>
  call(follower, {
    name: 'follow_thread',
    threadId: followed.id,
    ...(keep !== undefined ? { keep } : {}),
  })

/** The child calls report, then its turn ends: what the hub does with its events. */
async function reports(child: Row, summary = 'Fixed in #12, merged.') {
  await call(child, { name: 'report', status: 'report', summary })
  await noteChildEvents(child, [
    { event: { type: 'turn.completed', at: new Date().toISOString() } },
  ])
}

/** Someone writes in the child again: a new turn starts. */
const worksAgain = (child: Row) =>
  noteChildEvents(child, [
    { event: { type: 'message.user', at: new Date(Date.now() + 1_000).toISOString() } },
  ])

const notes = async (session: { id: string }) =>
  (
    await prisma.wakeup.findMany({
      where: { sessionId: session.id, kind: 'report' },
      orderBy: { createdAt: 'asc' },
      select: { note: true },
    })
  ).map((w) => w.note)

test('a run follows another run’s child, once', { skip }, async () => {
  const fix = await fixOf(await runThread())
  const mail = await runThread()
  const first = await follow(mail, fix)
  assert.equal(first.error, undefined)
  assert.equal(first.following.threadId, fix.id)
  assert.equal(first.following.waitingForIt, true)
  assert.match(first.note, /each time it reports/)
  // Again: still one follow.
  assert.equal((await follow(mail, fix)).error, undefined)
  assert.equal(await prisma.threadFollow.count({ where: { sessionId: fix.id } }), 1)
})

test('follow_thread refuses what it may not follow', { skip }, async () => {
  const root = await runThread()
  const fix = await fixOf(root)
  const mail = await runThread()
  const refused = async (follower: Row, threadId: string, why: RegExp) => {
    const out = await call(follower, { name: 'follow_thread', threadId })
    assert.match(out.error ?? '', why)
  }
  await refused(mail, mail.id, /cannot follow itself/)
  await refused(mail, 'no-such-thread', /No thread of this workspace/)
  await refused(root, fix.id, /your own child/)
  // Another run's root thread: not of its tree, nor another run's child.
  await refused(mail, root.id, /of your own tree, or a child thread of another run/)
  // A thread outside a playbook, not in that tree nor at the top with it; or a dry run, which
  // follows no other run.
  await refused(await thread({}), fix.id, /only a thread you may write in/)
  await refused(
    await runThread(support, { dryRun: true }),
    fix.id,
    /only a thread you may write in/,
  )
  // Another playbook's run, or a child outside any playbook.
  await refused(await runThread(otherPlaybook), fix.id, /another run of this same playbook/)
  await refused(
    mail,
    (await thread({ parentId: (await thread({})).id })).id,
    /another run of this same playbook/,
  )
  // Another workspace's thread is not found at all.
  const elsewhere = await prisma.session.findFirst({
    where: { workspaceId: { not: scope.workspaceId } },
    select: { id: true },
  })
  if (elsewhere) await refused(mail, elsewhere.id, /No thread of this workspace/)
  assert.equal(await prisma.threadFollow.count({ where: { followerId: mail.id } }), 0)
})

test('three runs waiting on one fix are each woken once by its report', { skip }, async () => {
  const root = await runThread()
  const fix = await fixOf(root)
  const mails = [await runThread(), await runThread(), await runThread()]
  for (const mail of mails) assert.equal((await follow(mail, fix)).error, undefined)

  await reports(fix)
  for (const mail of mails) {
    const [note, ...more] = await notes(mail)
    assert.equal(more.length, 0)
    assert.match(note!, /^The thread you follow “Fix the CSV export”/)
    assert.match(note!, /Fixed in #12, merged\./)
    // The dashboard shows it as Brigade's note, not as a person's message.
    assert.equal(childNote(note!), 'follow')
  }
  assert.equal(
    await prisma.threadFollow.count({ where: { sessionId: fix.id, deliveredAt: null } }),
    0,
  )
  // Its own parent heard it too, as before.
  assert.equal((await notes(root)).length, 1)

  // The same report again (events seen twice, a second call): nobody hears it twice.
  await noteChildEvents(fix, [{ event: { type: 'turn.completed', at: new Date().toISOString() } }])
  for (const mail of mails) assert.equal((await notes(mail)).length, 1)
})

test(
  'a wake-up that fails to be stored leaves the follow to the sweep, which wakes it once',
  { skip },
  async () => {
    const fix = await fixOf(await runThread())
    const mail = await runThread()
    const kept = await runThread()
    await follow(mail, fix)
    await follow(kept, fix)
    // The database refuses this follower's wake-up: a failure between claim and wake.
    const name = `fail_wakeup_${id.replace(/-/g, '_')}`
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`,
    )
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${name} BEFORE INSERT ON "Wakeup" FOR EACH ROW WHEN (NEW."sessionId" = '${mail.id}') EXECUTE FUNCTION ${name}()`,
    )
    try {
      await reports(fix)
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON "Wakeup"`)
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`)
    }
    // Not claimed without its wake-up; the other follower heard it.
    const pending = await prisma.threadFollow.findFirstOrThrow({
      where: { sessionId: fix.id, followerId: mail.id },
    })
    assert.equal(pending.deliveredAt, null)
    assert.equal((await notes(mail)).length, 0)
    assert.equal((await notes(kept)).length, 1)

    // Mid-turn, the sweep leaves it to the turn's end.
    await prisma.session.update({ where: { id: fix.id }, data: { status: 'running' } })
    await settleOverdueChildren()
    assert.equal((await notes(mail)).length, 0)

    // Its turn over: the minute's sweep wakes it, once, however often it runs or the events repeat.
    await prisma.session.update({ where: { id: fix.id }, data: { status: 'idle' } })
    await Promise.all([
      settleOverdueChildren(),
      settleOverdueChildren(),
      noteChildEvents(fix, [{ event: { type: 'turn.completed', at: new Date().toISOString() } }]),
    ])
    await settleOverdueChildren()
    const [note, ...more] = await notes(mail)
    assert.equal(more.length, 0)
    assert.match(note!, /Fixed in #12, merged\./)
    assert.equal((await notes(kept)).length, 1)
    assert.notEqual(
      (
        await prisma.threadFollow.findFirstOrThrow({
          where: { sessionId: fix.id, followerId: mail.id },
        })
      ).deliveredAt,
      null,
    )
  },
)

test('a new report of the followed thread wakes its followers again', { skip }, async () => {
  const fix = await fixOf(await runThread())
  const mail = await runThread()
  await follow(mail, fix)
  await reports(fix, 'A pull request is open: #13.')
  assert.equal((await notes(mail)).length, 1)

  // Reopened (a person wrote in it): its next report is news again.
  await worksAgain(fix)
  assert.equal(
    (await prisma.threadFollow.findFirstOrThrow({ where: { sessionId: fix.id } })).deliveredAt,
    null,
  )
  await reports(fix, 'Merged: #13 is live.')
  const [, second] = await notes(mail)
  assert.match(second!, /Merged: #13 is live\./)
})

test(
  'a thread that already reported is told at once, and woken only by a later report',
  { skip },
  async () => {
    const fix = await fixOf(await runThread())
    await reports(fix, 'Merged: #14.')
    const mail = await runThread()
    const out = await follow(mail, fix)
    assert.equal(out.following.report.summary, 'Merged: #14.')
    assert.equal(out.following.waitingForIt, false)
    assert.match(out.note, /already reported/)
    assert.equal((await notes(mail)).length, 0)
    await worksAgain(fix)
    await reports(fix, 'Reverted, then fixed again: #15.')
    assert.equal((await notes(mail)).length, 1)
  },
)

test(
  'an archived follower comes back with the report; a deleted one is skipped',
  { skip },
  async () => {
    const fix = await fixOf(await runThread())
    const archived = await runThread()
    const deleted = await runThread()
    const kept = await runThread()
    for (const mail of [archived, deleted, kept]) await follow(mail, fix)
    await prisma.session.update({ where: { id: archived.id }, data: { archivedAt: new Date() } })
    await prisma.session.delete({ where: { id: deleted.id } })
    assert.equal(await prisma.threadFollow.count({ where: { sessionId: fix.id } }), 2)

    await reports(fix)
    assert.equal((await notes(archived)).length, 1)
    assert.equal((await notes(kept)).length, 1)
    const back = await prisma.session.findUniqueOrThrow({ where: { id: archived.id } })
    assert.equal(back.archivedAt, null)
    assert.equal(await prisma.wakeup.count({ where: { sessionId: deleted.id } }), 0)
  },
)

test('a cancelled fix tells those following it', { skip }, async () => {
  const root = await runThread()
  const fix = await fixOf(root)
  const mail = await runThread()
  await follow(mail, fix)
  const out = await call(root, { name: 'cancel_child', threadId: fix.id })
  assert.equal(out.error, undefined)
  const [note] = await notes(mail)
  assert.match(note!, /cancelled/)
})

test(`at most ${FOLLOWERS_PER_THREAD} threads follow one`, { skip }, async () => {
  const fix = await fixOf(await runThread())
  for (let i = 0; i < FOLLOWERS_PER_THREAD; i++) {
    const mail = await runThread()
    assert.equal((await follow(mail, fix)).error, undefined)
  }
  const late = await runThread()
  assert.match((await follow(late, fix)).error ?? '', /the most it may/)
  assert.equal(
    await prisma.threadFollow.count({ where: { sessionId: fix.id } }),
    FOLLOWERS_PER_THREAD,
  )
})

test(
  'a follower lists the other runs’ children and reads the one it follows',
  { skip },
  async () => {
    const fix = await fixOf(await runThread())
    const other = await fixOf(await runThread())
    const mail = await runThread()
    const before = await call(mail, { name: 'list_children' })
    const listed = before.fromOtherRuns.filter((c: { threadId: string }) =>
      [fix.id, other.id].includes(c.threadId),
    )
    assert.equal(listed.length, 2)
    assert.ok(listed.every((c: { following: boolean }) => !c.following))

    // Not followed yet: not its to read.
    assert.match(
      (await call(mail, { name: 'read_child', threadId: fix.id })).error ?? '',
      /follows/,
    )
    await follow(mail, fix)
    await reports(fix, 'Fixed in #16.')
    const read = await call(mail, { name: 'read_child', threadId: fix.id })
    assert.equal(read.error, undefined)
    assert.equal(read.report.summary, 'Fixed in #16.')
    assert.match(read.next, /not yours to message/)
    const after = await call(mail, { name: 'list_children' })
    assert.equal(
      after.fromOtherRuns.find((c: { threadId: string }) => c.threadId === fix.id).following,
      true,
    )
    // Outside a playbook, list_children is as it was.
    assert.equal((await call(await thread({}), { name: 'list_children' })).fromOtherRuns, undefined)
  },
)

// Sub-threads (docs/sub-threads.md): follow_thread on any thread the teammate may write in.

test('a sub-thread follows its sibling, and is woken by its report', { skip }, async () => {
  const top = await thread({})
  const build = await thread({ title: 'Build the desktop app', parentId: top.id })
  const notes_ = await thread({ title: 'Write the release notes', parentId: top.id })
  const out = await follow(notes_, build)
  assert.equal(out.error, undefined, JSON.stringify(out))
  assert.equal(out.following.waitingForIt, true)
  await reports(build, 'Built: Brigade-0.9.dmg.')
  const [note, ...more] = await notes(notes_)
  assert.equal(more.length, 0)
  assert.match(note!, /^The thread you follow “Build the desktop app”/)
  assert.match(note!, /Brigade-0\.9\.dmg/)
  // Its own parent still waits for both, as before: the sibling heard it only by following it.
  assert.equal((await notes(top)).length, 0)
})

test(
  'a thread at the top it is a teammate of tells its follower when its turn ends',
  { skip },
  async () => {
    const builder = await thread({ title: 'Builder: ship the importer' })
    const watcher = await thread({ title: 'Launch plan' })
    // Not a teammate of it yet: not a thread it may write in.
    assert.match((await follow(watcher, builder)).error ?? '', /only a thread you may write in/)
    await prisma.threadTeammate.create({
      data: { ...scope, sessionId: builder.id, teammateId: teammate.id },
    })
    assert.equal((await follow(watcher, builder, true)).error, undefined)
    await prisma.sessionEvent.create({
      data: {
        ...scope,
        sessionId: builder.id,
        seq: 1,
        type: 'message.done',
        at: new Date(),
        data: { type: 'message.done', text: 'Opened #31: the importer.' },
      },
    })
    const ended = { seq: 2, event: { type: 'turn.completed', at: new Date().toISOString() } }
    await noteFollowedEvents(builder, [ended])
    // The same end seen twice wakes it once.
    await noteFollowedEvents(builder, [ended])
    const [note, ...more] = await notes(watcher)
    assert.equal(more.length, 0)
    assert.match(note!, /^The thread you follow “Builder: ship the importer”/)
    assert.match(note!, /Opened #31/)
    // Its next turn's end is news again: a later end, whatever came between.
    await noteFollowedEvents(builder, [
      {
        seq: 4,
        event: { type: 'turn.completed', at: new Date(Date.now() + 60_000).toISOString() },
      },
    ])
    assert.equal((await notes(watcher)).length, 2)
  },
)

test('the sweep wakes a top thread’s follower its turn’s end did not reach', { skip }, async () => {
  const builder = await thread({ title: 'Builder: ship the exporter' })
  const watcher = await thread({ title: 'Release plan' })
  await prisma.threadTeammate.create({
    data: { ...scope, sessionId: builder.id, teammateId: teammate.id },
  })
  assert.equal((await follow(watcher, builder)).error, undefined)
  const ended = new Date(Date.now() + 1_000)
  await prisma.sessionEvent.createMany({
    data: [
      {
        ...scope,
        sessionId: builder.id,
        seq: 1,
        type: 'message.done',
        at: ended,
        data: { type: 'message.done', text: 'Opened #40: the exporter.' },
      },
      {
        ...scope,
        sessionId: builder.id,
        seq: 2,
        type: 'turn.completed',
        at: ended,
        data: { type: 'turn.completed', at: ended.toISOString() },
      },
    ],
  })
  // Its own delivery never ran (an API restart): a few minutes later, the sweep brings it, once.
  await prisma.session.update({
    where: { id: builder.id },
    data: { status: 'idle', lastSeq: 2, updatedAt: new Date(Date.now() - 5 * 60_000) },
  })
  await settleOverdueChildren(scope.workspaceId)
  await settleOverdueChildren(scope.workspaceId)
  const [note, ...more] = await notes(watcher)
  assert.equal(more.length, 0)
  assert.match(note!, /Opened #40/)
})

test(
  'a top thread’s second turn end reaches its follower, with no message seen between',
  { skip },
  async () => {
    const builder = await thread({ title: 'Builder: ship the importer v2' })
    const watcher = await thread({ title: 'Release plan v2' })
    await prisma.threadTeammate.create({
      data: { ...scope, sessionId: builder.id, teammateId: teammate.id },
    })
    assert.equal((await follow(watcher, builder, true)).error, undefined)
    const end = async (seq: number, at: Date, text: string) => {
      await prisma.sessionEvent.createMany({
        data: [
          {
            ...scope,
            sessionId: builder.id,
            seq,
            type: 'message.done',
            at,
            data: { type: 'message.done', text },
          },
          {
            ...scope,
            sessionId: builder.id,
            seq: seq + 1,
            type: 'turn.completed',
            at,
            data: { type: 'turn.completed', at: at.toISOString() },
          },
        ],
      })
      return { seq: seq + 1, event: { type: 'turn.completed', at: at.toISOString() } }
    }
    const first = new Date(Date.now() - 8 * 60_000)
    // Followed before either end.
    await prisma.threadFollow.updateMany({
      where: { sessionId: builder.id },
      data: { createdAt: new Date(first.getTime() - 60_000) },
    })
    await noteFollowedEvents(builder, [await end(1, first, 'Opened #50.')])
    assert.equal((await notes(watcher)).length, 1)
    // A second turn ends; its message's reset never ran (a restart): the sweep brings it, once.
    await end(3, new Date(first.getTime() + 60_000), 'Merged #50.')
    await prisma.session.update({
      where: { id: builder.id },
      data: { status: 'idle', lastSeq: 4, updatedAt: new Date(Date.now() - 5 * 60_000) },
    })
    await settleOverdueChildren(scope.workspaceId)
    await settleOverdueChildren(scope.workspaceId)
    const all = await notes(watcher)
    assert.equal(all.length, 2)
    assert.match(all[1]!, /Merged #50/)
  },
)

test('two turn ends that come in together each bring their own answer', { skip }, async () => {
  const builder = await thread({ title: 'Builder: two turns' })
  const watcher = await thread({ title: 'Watching two turns' })
  await prisma.threadTeammate.create({
    data: { ...scope, sessionId: builder.id, teammateId: teammate.id },
  })
  assert.equal((await follow(watcher, builder, true)).error, undefined)
  const first = new Date(Date.now() + 1_000)
  const second = new Date(first.getTime() + 60_000)
  const event = (seq: number, type: string, at: Date, text?: string) => ({
    ...scope,
    sessionId: builder.id,
    seq,
    type,
    at,
    data: text ? { type, text } : { type, at: at.toISOString() },
  })
  await prisma.sessionEvent.createMany({
    data: [
      event(1, 'message.done', first, 'First answer.'),
      event(2, 'turn.completed', first),
      event(3, 'message.done', second, 'Second answer.'),
      event(4, 'turn.completed', second),
    ],
  })
  await noteFollowedEvents(builder, [
    { seq: 2, event: { type: 'turn.completed', at: first.toISOString() } },
    { seq: 4, event: { type: 'turn.completed', at: second.toISOString() } },
  ])
  const [one, two, ...more] = await notes(watcher)
  assert.equal(more.length, 0)
  assert.match(one!, /First answer\./)
  assert.match(two!, /Second answer\./)
})

test('the sweep reaches a missed follower behind many that are up to date', { skip }, async () => {
  // A hundred and five followed threads at the top whose followers heard their last turn.
  const watcher = await thread({ title: 'Watching many' })
  const old = new Date(Date.now() - 10 * 60_000)
  const many = await Promise.all(
    Array.from({ length: 105 }, (_, i) => thread({ title: `Up to date ${i}` })),
  )
  await prisma.session.updateMany({
    where: { id: { in: many.map((t) => t.id) } },
    data: { status: 'idle', lastSeq: 5, updatedAt: old },
  })
  await prisma.threadFollow.createMany({
    data: many.map((t) => ({
      ...scope,
      sessionId: t.id,
      followerId: watcher.id,
      createdAt: new Date(old.getTime() - 60_000),
      deliveredAt: old,
      deliveredSeq: 5,
    })),
  })
  // And one whose last turn its follower never heard.
  const missed = await thread({ title: 'Builder: missed' })
  const late = await thread({ title: 'Late follower' })
  const ended = new Date(Date.now() - 6 * 60_000)
  await prisma.sessionEvent.createMany({
    data: [
      {
        ...scope,
        sessionId: missed.id,
        seq: 1,
        type: 'message.done',
        at: ended,
        data: { type: 'message.done', text: 'Shipped #77.' },
      },
      {
        ...scope,
        sessionId: missed.id,
        seq: 2,
        type: 'turn.completed',
        at: ended,
        data: { type: 'turn.completed', at: ended.toISOString() },
      },
    ],
  })
  await prisma.threadFollow.create({
    data: {
      ...scope,
      sessionId: missed.id,
      followerId: late.id,
      createdAt: new Date(ended.getTime() - 60_000),
    },
  })
  await prisma.session.update({
    where: { id: missed.id },
    data: { status: 'idle', lastSeq: 2, updatedAt: new Date(Date.now() - 5 * 60_000) },
  })
  await settleOverdueChildren(scope.workspaceId)
  const [note] = await notes(late)
  assert.match(note ?? '', /Shipped #77/)
  assert.equal((await notes(watcher)).length, 0)
})

test(
  'a turn end with a slow clock still reaches the follower: by sequence, not time',
  { skip },
  async () => {
    const builder = await thread({ title: 'Builder: slow clock' })
    const watcher = await thread({ title: 'Watching a slow clock' })
    await prisma.threadTeammate.create({
      data: { ...scope, sessionId: builder.id, teammateId: teammate.id },
    })
    assert.equal((await follow(watcher, builder, true)).error, undefined)
    const event = (seq: number, type: string, at: Date, text?: string) => ({
      ...scope,
      sessionId: builder.id,
      seq,
      type,
      at,
      data: text ? { type, text } : { type, at: at.toISOString() },
    })
    const now = new Date()
    await prisma.sessionEvent.createMany({
      data: [event(1, 'message.done', now, 'First.'), event(2, 'turn.completed', now)],
    })
    await noteFollowedEvents(builder, [
      { seq: 2, event: { type: 'turn.completed', at: now.toISOString() } },
    ])
    // The sweep finds it up to date and marks it so.
    await prisma.session.update({
      where: { id: builder.id },
      data: { status: 'idle', lastSeq: 2, updatedAt: new Date(Date.now() - 5 * 60_000) },
    })
    await settleOverdueChildren(scope.workspaceId)
    assert.equal((await notes(watcher)).length, 1)
    // The next turn ends on a machine whose clock is ten minutes slow: still news.
    const slow = new Date(Date.now() - 10 * 60_000)
    await prisma.sessionEvent.createMany({
      data: [event(3, 'message.done', slow, 'Second.'), event(4, 'turn.completed', slow)],
    })
    await noteFollowedEvents(builder, [
      { seq: 4, event: { type: 'turn.completed', at: slow.toISOString() } },
    ])
    const all = await notes(watcher)
    assert.equal(all.length, 2)
    assert.match(all[1]!, /Second\./)
  },
)

test('the sweep brings every missed turn end in order, and none past a gap', { skip }, async () => {
  const builder = await thread({ title: 'Builder: many ends' })
  const watcher = await thread({ title: 'Watching many ends' })
  await prisma.threadTeammate.create({
    data: { ...scope, sessionId: builder.id, teammateId: teammate.id },
  })
  assert.equal((await follow(watcher, builder, true)).error, undefined)
  const at = new Date(Date.now() - 10 * 60_000)
  const event = (seq: number, type: string, text?: string) => ({
    ...scope,
    sessionId: builder.id,
    seq,
    type,
    at,
    data: text ? { type, text } : { type, at: at.toISOString() },
  })
  // Two turns ended in one batch the hub checkpointed (lastSeq 4), then stopped before telling
  // anyone; a third end is stored past a gap (seq 5 missing), so lastSeq stays at 4.
  await prisma.sessionEvent.createMany({
    data: [
      event(1, 'message.done', 'One.'),
      event(2, 'turn.completed'),
      event(3, 'message.done', 'Two.'),
      event(4, 'turn.completed'),
      event(6, 'message.done', 'Three.'),
      event(7, 'turn.completed'),
    ],
  })
  const idle = (lastSeq: number) =>
    prisma.session.update({
      where: { id: builder.id },
      data: { status: 'idle', lastSeq, updatedAt: new Date(Date.now() - 5 * 60_000) },
    })
  await idle(4)
  await settleOverdueChildren(scope.workspaceId)
  let all = await notes(watcher)
  assert.equal(all.length, 2)
  assert.match(all[0]!, /One\./)
  assert.match(all[1]!, /Two\./)
  // The gap filled: lastSeq moves on, and the third end comes, once.
  await prisma.sessionEvent.create({ data: event(5, 'message.user') })
  await idle(7)
  await settleOverdueChildren(scope.workspaceId)
  await settleOverdueChildren(scope.workspaceId)
  all = await notes(watcher)
  assert.equal(all.length, 3)
  assert.match(all[2]!, /Three\./)
})

test(
  'a first turn end whose wake-up fails holds the later ones, which come in order',
  { skip },
  async () => {
    const builder = await thread({ title: 'Builder: failing first' })
    const watcher = await thread({ title: 'Watching a failure' })
    await prisma.threadTeammate.create({
      data: { ...scope, sessionId: builder.id, teammateId: teammate.id },
    })
    assert.equal((await follow(watcher, builder, true)).error, undefined)
    const at = new Date(Date.now() - 10 * 60_000)
    const event = (seq: number, type: string, text?: string) => ({
      ...scope,
      sessionId: builder.id,
      seq,
      type,
      at,
      data: text ? { type, text } : { type, at: at.toISOString() },
    })
    await prisma.sessionEvent.createMany({
      data: [
        event(1, 'message.done', 'First.'),
        event(2, 'turn.completed'),
        event(3, 'message.done', 'Second.'),
        event(4, 'turn.completed'),
      ],
    })
    // The database refuses the follower's first wake-up once.
    const name = `fail_first_${id.replace(/-/g, '_')}`
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`,
    )
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${name} BEFORE INSERT ON "Wakeup" FOR EACH ROW WHEN (NEW."sessionId" = '${watcher.id}' AND NEW.note LIKE '%First.%') EXECUTE FUNCTION ${name}()`,
    )
    try {
      // Both ends in one live batch: the second must not get ahead of the first.
      await noteFollowedEvents(builder, [
        { seq: 2, event: { type: 'turn.completed', at: at.toISOString() } },
        { seq: 4, event: { type: 'turn.completed', at: at.toISOString() } },
      ])
      // Nor in a later batch of its own.
      await noteFollowedEvents(builder, [
        { seq: 4, event: { type: 'turn.completed', at: at.toISOString() } },
      ])
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON "Wakeup"`)
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`)
    }
    assert.equal((await notes(watcher)).length, 0)
    // The sweep brings both, in order.
    await prisma.session.update({
      where: { id: builder.id },
      data: { status: 'idle', lastSeq: 4, updatedAt: new Date(Date.now() - 5 * 60_000) },
    })
    await settleOverdueChildren(scope.workspaceId)
    const all = await notes(watcher)
    assert.equal(all.length, 2)
    assert.match(all[0]!, /First\./)
    assert.match(all[1]!, /Second\./)
  },
)

// A follow of a thread at the top ends with the first turn end heard, unless asked to go on: one
// made to wait for a single answer once relayed all of that thread's later news, for two weeks.

/** A thread at the top, and one that may follow it. */
async function topPair(title: string) {
  const followed = await thread({ title })
  const watcher = await thread({ title: `Watching: ${title}` })
  await prisma.threadTeammate.create({
    data: { ...scope, sessionId: followed.id, teammateId: teammate.id },
  })
  return { followed, watcher }
}

/** A turn of a thread at the top ends with an answer, stored; `seq` is its end's. */
async function answers(followed: Row, seq: number, text: string) {
  const at = new Date()
  const row = { ...scope, sessionId: followed.id, at }
  await prisma.sessionEvent.createMany({
    data: [
      { ...row, seq: seq - 1, type: 'message.done', data: { type: 'message.done', text } },
      { ...row, seq, type: 'turn.completed', data: { type: 'turn.completed' } },
    ],
  })
  await prisma.session.update({ where: { id: followed.id }, data: { lastSeq: seq } })
  return { seq, event: { type: 'turn.completed', at: at.toISOString() } }
}

/** The minute's sweep finds the thread at rest, a few minutes after its last turn. */
async function sweep(followed: Row) {
  await prisma.session.update({
    where: { id: followed.id },
    data: { status: 'idle', updatedAt: new Date(Date.now() - 5 * 60_000) },
  })
  await settleOverdueChildren(scope.workspaceId)
}

test('a follow of a thread at the top ends with the first turn end heard', { skip }, async () => {
  const { followed, watcher } = await topPair('Campaigns')
  assert.match((await follow(watcher, followed)).note, /woken here once/)
  await noteFollowedEvents(followed, [await answers(followed, 2, 'Here are the IDs.')])
  await noteFollowedEvents(followed, [await answers(followed, 4, 'Something else entirely.')])
  await sweep(followed)
  const [note, ...more] = await notes(watcher)
  assert.equal(more.length, 0)
  assert.match(note!, /Here are the IDs\./)
  assert.match(note!, /You no longer follow it/)
  // People read it without the words meant for the teammate.
  assert.equal(noteThreads(note!)!.threads[0]!.summary, 'Here are the IDs.')
  // Still its to read, and said to be over.
  const read = await call(watcher, { name: 'read_child', threadId: followed.id })
  assert.equal(read.following, false)
  assert.match(read.lastMessage, /Something else/)
  assert.equal((await call(watcher, { name: 'list_children' })).following, undefined)

  // Followed again: the next end after now, not the one it missed.
  assert.equal((await follow(watcher, followed)).error, undefined)
  await sweep(followed)
  assert.equal((await notes(watcher)).length, 1)
  await noteFollowedEvents(followed, [await answers(followed, 6, 'Third answer.')])
  await noteFollowedEvents(followed, [await answers(followed, 8, 'Fourth answer.')])
  const all = await notes(watcher)
  assert.equal(all.length, 2)
  assert.match(all[1]!, /Third answer\./)
})

test('the sweep too brings one missed end, then the follow is over', { skip }, async () => {
  const { followed, watcher } = await topPair('Missed twice')
  await follow(watcher, followed)
  await answers(followed, 2, 'First.')
  await answers(followed, 4, 'Second.')
  await sweep(followed)
  await sweep(followed)
  const [note, ...more] = await notes(watcher)
  assert.equal(more.length, 0)
  assert.match(note!, /First\./)
})

test('keep hears every turn end, until unfollow_thread', { skip }, async () => {
  const { followed, watcher } = await topPair('News')
  await follow(watcher, followed)
  // Asked to go on after all: the same follow, kept.
  assert.match((await follow(watcher, followed, true)).note, /until you unfollow_thread/)
  await noteFollowedEvents(followed, [await answers(followed, 2, 'One.')])
  await noteFollowedEvents(followed, [await answers(followed, 4, 'Two.')])
  assert.equal((await notes(watcher)).length, 2)
  const listed = await call(watcher, { name: 'list_children' })
  assert.deepEqual(
    listed.following.map((f: { threadId: string }) => f.threadId),
    [followed.id],
  )
  assert.equal(
    (await call(watcher, { name: 'unfollow_thread', threadId: followed.id })).error,
    undefined,
  )
  await noteFollowedEvents(followed, [await answers(followed, 6, 'Three.')])
  await sweep(followed)
  assert.equal((await notes(watcher)).length, 2)
  assert.match(
    (await call(watcher, { name: 'unfollow_thread', threadId: followed.id })).error,
    /does not follow/,
  )
})

test('a member stops a follow of that thread alone, once', { skip }, async () => {
  const { followed, watcher } = await topPair('Stopped by a person')
  const other = await thread({ title: 'Another follower' })
  await follow(watcher, followed, true)
  await follow(other, followed, true)
  const stop = () =>
    unfollowThread(scoped(scope), scope, watcher, { type: 'member', id: ids.member }, followed.id)
  assert.equal(await stop(), true)
  assert.equal(await stop(), false)
  await noteFollowedEvents(followed, [await answers(followed, 2, 'News.')])
  assert.equal((await notes(watcher)).length, 0)
  assert.equal((await notes(other)).length, 1)
})

test('ended follows leave room for others', { skip }, async () => {
  const { followed, watcher } = await topPair('Popular')
  const past = await Promise.all(
    Array.from({ length: FOLLOWERS_PER_THREAD }, (_, i) => thread({ title: `Past ${i}` })),
  )
  await prisma.threadFollow.createMany({
    data: past.map((t) => ({
      ...scope,
      sessionId: followed.id,
      followerId: t.id,
      endedAt: new Date(),
    })),
  })
  assert.equal((await follow(watcher, followed)).error, undefined)
})

test('keep asked while a delivery ends the follow starts it again, kept', { skip }, async () => {
  const { followed, watcher } = await topPair('Raced')
  await follow(watcher, followed)
  await answers(followed, 2, 'One.')
  // A delivery has ended the follow, and has not committed yet.
  const delivery = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await delivery.connect()
  try {
    await delivery.query('begin')
    await delivery.query(
      'update "ThreadFollow" set "endedAt" = now(), "deliveredAt" = now(), "deliveredSeq" = 2 where "followerId" = $1',
      [watcher.id],
    )
    const kept = follow(watcher, followed, true)
    // Waits for it: seen blocked by its connection, not guessed from time.
    const pid = (await delivery.query('select pg_backend_pid() as pid')).rows[0].pid as number
    let blocked = false
    for (let i = 0; i < 100 && !blocked; i++) {
      const [row] = await prisma.$queryRaw<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`
      blocked = !!row?.n
      if (!blocked) await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(blocked)
    await delivery.query('commit')
    assert.match((await kept).note, /until you unfollow_thread/)
  } finally {
    await delivery.end()
  }
  await noteFollowedEvents(followed, [await answers(followed, 4, 'Two.')])
  await noteFollowedEvents(followed, [await answers(followed, 6, 'Three.')])
  const all = await notes(watcher)
  assert.equal(all.length, 2)
  assert.match(all[0]!, /Two\./)
  assert.match(all[1]!, /Three\./)
})

test('following again never replays the end heard, with lastSeq behind it', { skip }, async () => {
  const { followed, watcher } = await topPair('Behind')
  await follow(watcher, followed)
  const heard = await answers(followed, 2, 'One.')
  await noteFollowedEvents(followed, [heard])
  // The thread's committed place is behind the end already delivered.
  await prisma.session.update({ where: { id: followed.id }, data: { lastSeq: 0 } })
  await follow(watcher, followed)
  await noteFollowedEvents(followed, [heard])
  assert.equal((await notes(watcher)).length, 1)
  await noteFollowedEvents(followed, [await answers(followed, 4, 'Two.')])
  assert.equal((await notes(watcher)).length, 2)
})

test(
  'keep asked while another call makes the follow is kept through a delivery',
  { skip },
  async () => {
    const { followed, watcher } = await topPair('Made meanwhile')
    await answers(followed, 2, 'Before.')
    const other = new pg.Client({ connectionString: process.env.DATABASE_URL })
    await other.connect()
    await other.query("set lock_timeout = '300ms'")
    let made = false
    let ended: boolean | undefined
    const db = scoped(scope)
    // Between the statements of the follow's transaction: right after it found no row to lock,
    // another call makes a follow for one end; right before it writes keep, a delivery ends that one.
    const between = (tx: any) =>
      new Proxy(tx, {
        get(target, key) {
          if (key === '$queryRaw')
            return async (...args: unknown[]) => {
              const rows = await target.$queryRaw(...args)
              if (!made) {
                made = true
                await follow(watcher, followed)
              }
              return rows
            }
          if (key === 'threadFollow')
            return new Proxy(target.threadFollow, {
              get(model, name) {
                if (name !== 'updateMany') return model[name]
                return async (args: unknown) => {
                  ended = await other
                    .query(
                      'update "ThreadFollow" set "endedAt" = now(), "deliveredSeq" = 2 where "followerId" = $1',
                      [watcher.id],
                    )
                    .then(
                      () => true,
                      (error: { code?: string }) => {
                        // lock_not_available: the row is held, the delivery waits.
                        assert.equal(error.code, '55P03')
                        return false
                      },
                    )
                  return model.updateMany(args)
                }
              },
            })
          return target[key]
        },
      })
    const raced = new Proxy(db as any, {
      get: (target, key) =>
        key === '$transaction'
          ? (fn: (tx: unknown) => unknown) => target.$transaction((tx: unknown) => fn(between(tx)))
          : target[key],
    })
    try {
      const out = (await handleChildCall(raced, scope, watcher, teammate, {
        name: 'follow_thread',
        threadId: followed.id,
        keep: true,
      })) as Record<string, any>
      assert.equal(out.error, undefined)
    } finally {
      await other.end()
    }
    assert.equal(made, true)
    assert.equal(ended, false)
    await noteFollowedEvents(followed, [await answers(followed, 4, 'One.')])
    await noteFollowedEvents(followed, [await answers(followed, 6, 'Two.')])
    assert.equal((await notes(watcher)).length, 2)
  },
)
