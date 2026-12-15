import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import { Hono } from 'hono'
import { sessionStub } from './session-stub.js'

// A silent routine (Schedule.quiet): its runs start quiet (Session.quiet), out of the sidebar's
// list (GET /api/threads) until one needs a person (a ticket opens in it), then there for good.
// Set on the Routines page (POST and PATCH /api/schedules); its next runs follow the change. A
// routine reporting to a thread makes children, out of the list already: they are not quiet.
// Against the API's development database (apps/api/.env), in an organization of its own
// removed at the end; skipped when no database answers.
const envFile = new URL('../.env', import.meta.url)
if (!process.env.DATABASE_URL && existsSync(envFile))
  process.env.DATABASE_URL = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL || undefined
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')

const { prisma, scoped } = await import('../src/db.js')
const database = await Promise.race([
  prisma.$queryRaw`select 1`.then(() => true),
  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
]).catch(() => false)

type Row = { id: string; quiet: boolean }

describe('silent routines', { skip: !database && 'no database answers' }, () => {
  const suffix = randomUUID().slice(0, 8)
  const ids = {} as Record<'org' | 'user' | 'member' | 'workspace' | 'computer' | 'riley', string>
  let db: ReturnType<typeof scoped>
  let app: Hono
  let restore: () => void

  before(async () => {
    const { auth } = await import('../src/auth.js')
    const { threads } = await import('../src/routes/threads.js')
    const { schedules } = await import('../src/routes/schedules.js')
    ids.org = `org-quiet-${suffix}`
    ids.user = `user-quiet-${suffix}`
    ids.member = `m-quiet-${suffix}`
    await prisma.organization.create({
      data: { id: ids.org, name: 'Quiet', slug: `quiet-${suffix}` },
    })
    await prisma.user.create({
      data: { id: ids.user, name: 'Ada', email: `${ids.user}@test.local` },
    })
    await prisma.member.create({
      data: { id: ids.member, organizationId: ids.org, userId: ids.user, role: 'owner' },
    })
    ids.workspace = (
      await prisma.workspace.create({ data: { organizationId: ids.org, name: 'Quiet' } })
    ).id
    db = scoped({ organizationId: ids.org, workspaceId: ids.workspace })
    ids.computer = (
      await db.computer.create({
        data: { kind: 'cloud', name: 'Cloud', status: 'running' },
      } as never)
    ).id
    ids.riley = (await db.teammate.create({ data: { name: `Riley ${suffix}` } } as never)).id
    // Runs start on Ada's Claude account.
    await db.account.create({
      data: {
        memberId: ids.member,
        computerId: ids.computer,
        provider: 'claude_code',
        label: 'Claude',
        status: 'ready',
      } as never,
    })
    // Signed in as Ada, without a cookie: the session is the test's.
    const getSession = auth.api.getSession
    ;(auth.api as { getSession: unknown }).getSession = sessionStub(() => ({
      user: { id: ids.user },
      session: {
        id: `session-${suffix}`,
        activeOrganizationId: ids.org,
        activeWorkspaceId: ids.workspace,
      },
    }))
    restore = () => ((auth.api as { getSession: unknown }).getSession = getSession)
    app = new Hono().route('/api/threads', threads).route('/api/schedules', schedules)
  })

  after(async () => {
    restore?.()
    if (ids.workspace) await prisma.workspace.deleteMany({ where: { id: ids.workspace } })
    await prisma.member.deleteMany({ where: { organizationId: ids.org } })
    await prisma.organization.deleteMany({ where: { id: ids.org } })
    await prisma.user.deleteMany({ where: { id: ids.user } })
  })

  const send = async (method: string, path: string, body: object) => {
    const res = await app.request(`/api/schedules${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.ok(res.ok, await res.clone().text())
    return (await res.json()) as Row
  }

  /** The sidebar's list, by id. */
  const listed = async () => {
    const res = await app.request('/api/threads')
    assert.equal(res.status, 200, await res.clone().text())
    return ((await res.json()) as { id: string }[]).map((t) => t.id)
  }

  /** One firing of the routine: its run's thread. */
  const fireOnce = async (id: string) => {
    const { fire } = await import('../src/schedules.js')
    const schedule = await db.schedule.findFirstOrThrow({
      where: { id },
      include: { teammate: true },
    })
    // A firing runs while the previous run is not going: the one before is put to rest.
    await db.session.updateMany({ where: { scheduleId: id }, data: { status: 'idle' } })
    const fired = await fire(schedule, new Date())
    const run = await db.session.findFirstOrThrow({
      where: { scheduleId: id },
      orderBy: { createdAt: 'desc' },
    })
    assert.ok('threadId' in fired || 'error' in fired, JSON.stringify(fired))
    return run
  }

  const routine = {
    title: 'Sort the inbox',
    instructions:
      'Archive newsletters and receipts in my inbox; open a ticket for anything urgent.',
    cron: '0 5 * * *',
    timezone: 'Europe/Paris',
  }

  test('its runs stay out of the sidebar until one needs a person, and follow a change', async () => {
    const loud = await send('POST', '', { ...routine, title: 'Digest', teammateId: ids.riley })
    assert.equal(loud.quiet, false, 'not silent unless asked')
    const silent = await send('POST', '', { ...routine, teammateId: ids.riley, quiet: true })
    assert.equal(silent.quiet, true)

    const shown = await fireOnce(loud.id)
    const hidden = await fireOnce(silent.id)
    assert.equal(shown.quiet, false)
    assert.equal(hidden.quiet, true)
    let list = await listed()
    assert.ok(list.includes(shown.id), "a routine's run is in the sidebar")
    assert.ok(!list.includes(hidden.id), "a silent routine's run is not")

    // On a list Ada pinned, linked to one of its lines: still out of the sidebar, as linking an
    // item needs no person.
    const file = await db.document.create({
      data: {
        kind: 'library',
        path: `Projects/Upkeep/inbox-${suffix}.md`,
        contentType: 'text/markdown',
        text: '* [ ] Sort the inbox\n',
        size: 21,
      },
    } as never)
    await db.listPin.create({ data: { memberId: ids.member, documentId: file.id } } as never)
    const item = await db.listItem.create({
      data: { id: `item-${suffix}`, documentId: file.id, text: 'Sort the inbox' },
    } as never)
    for (const run of [shown, hidden])
      await db.listItemThread.create({ data: { itemId: item.id, sessionId: run.id } } as never)
    list = await listed()
    assert.ok(list.includes(shown.id), "a routine's run on a pinned list is in the sidebar")
    assert.ok(!list.includes(hidden.id), 'a silent run on a pinned list is not')

    // It opens a ticket: it needs a person, so it is in the sidebar from now on.
    await db.ticket.create({
      data: { sessionId: hidden.id, type: 'question', title: 'Is this invoice urgent?' },
    } as never)
    for (let i = 0; i < 50; i++) {
      const row = await db.session.findFirstOrThrow({ where: { id: hidden.id } })
      if (row.surfacedAt) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    list = await listed()
    assert.ok(list.includes(hidden.id), 'a silent run waiting on a person is in the sidebar')

    // Turned off on Routines: its next run is in the sidebar; turned on again, the next is not.
    assert.equal((await send('PATCH', `/${silent.id}`, { quiet: false })).quiet, false)
    const back = await fireOnce(silent.id)
    assert.equal(back.quiet, false)
    assert.ok((await listed()).includes(back.id))
    assert.equal((await send('PATCH', `/${silent.id}`, { quiet: true })).quiet, true)
    const again = await fireOnce(silent.id)
    assert.equal(again.quiet, true)
    assert.ok(!(await listed()).includes(again.id))
    // Pinned by Ada herself, it is in the sidebar.
    await db.threadPin.create({
      data: { memberId: ids.member, sessionId: again.id, position: 0 },
    } as never)
    assert.ok((await listed()).includes(again.id), 'a silent run Ada pinned is in the sidebar')
    // An edit that leaves it out keeps it.
    assert.equal((await send('PATCH', `/${silent.id}`, { title: 'Inbox' })).quiet, true)
  })

  test('a silent routine reporting to a thread makes children, not quiet threads', async () => {
    const parent = await db.session.create({
      data: {
        teammateId: ids.riley,
        startedByMemberId: ids.member,
        computerId: ids.computer,
        title: 'Inbox upkeep',
        status: 'idle',
      },
    } as never)
    const made = await send('POST', '', { ...routine, teammateId: ids.riley, quiet: true })
    await db.schedule.updateMany({ where: { id: made.id }, data: { parentSessionId: parent.id } })
    const run = await fireOnce(made.id)
    assert.equal(run.parentId, parent.id)
    assert.equal(run.quiet, false)
    const list = await listed()
    assert.ok(list.includes(parent.id))
    assert.ok(!list.includes(run.id))
  })
})
