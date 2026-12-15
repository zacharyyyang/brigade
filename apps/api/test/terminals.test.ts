import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import pg from 'pg'
import { sessionStub } from './session-stub.js'

// Terminals on a thread's computer (src/terminal-access.ts, src/hub/browser-messages.ts): who may
// open one (on the cloud computer, whoever may take control, with control or without; on a
// member's own computer, its owner only, not on Windows nor with a runner too old), how many,
// their resizes relayed only to a runner that takes them, and the thread's `mayTerminal`. The
// rules alone run anywhere; the rest against the local database of apps/api/.env, in an
// organization of its own removed at the end, skipped without a database to reach.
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
    await client.query('select 1 from "Account" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database to reach (apps/api/.env DATABASE_URL)'

const { TERMINAL_PROTOCOL, TERMINALS_PER_THREAD } = await import('@brigade/contracts')
const { controlRefusal, mayOpenTerminal, terminalRefusal } =
  await import('../src/terminal-access.js')

const cloud = (controlledByMemberId: string | null = null) => ({
  controlledByMemberId,
  computer: { kind: 'cloud' as const, memberId: null },
})
const mine = (memberId: string) => ({
  controlledByMemberId: null,
  computer: { kind: 'member_machine' as const, memberId, name: 'Ada’s Mac' },
})
const as = (memberId: string, role: 'owner' | 'admin' | 'member' | 'viewer' = 'member') => ({
  memberId,
  role,
})
const linux = { platform: 'linux-x64', protocolVersion: TERMINAL_PROTOCOL }

test('on the cloud computer, whoever may take control opens one, with control or without', () => {
  assert.equal(terminalRefusal(as('bob'), cloud(), linux), null)
  assert.equal(terminalRefusal(as('bob'), cloud('bob'), linux), null)
  assert.equal(
    terminalRefusal(as('bob'), cloud('ada'), linux),
    controlRefusal(as('bob'), cloud('ada')),
  )
  assert.match(terminalRefusal(as('bob'), cloud('ada'), linux)!, /Another member has control/)
  assert.match(terminalRefusal(as('vic', 'viewer'), cloud(), linux)!, /view this workspace/)
  // An older runner would not tell the teammate: only in control, as before.
  const old = { platform: 'linux-x64', protocolVersion: TERMINAL_PROTOCOL - 1 }
  assert.match(terminalRefusal(as('bob'), cloud(), old)!, /Take over the thread/)
  assert.equal(terminalRefusal(as('bob'), cloud('bob'), old), null)
  // Taking control itself is unchanged.
  assert.equal(controlRefusal(as('bob'), cloud()), null)
  assert.match(controlRefusal(as('ada'), mine('ada'))!, /Takeover is for the cloud computer/)
})

test("on a member's own computer, only its owner, on a Mac or Linux, with a runner that can", () => {
  const mac = { platform: 'darwin-arm64', protocolVersion: TERMINAL_PROTOCOL }
  assert.equal(terminalRefusal(as('ada'), mine('ada'), mac), null)
  assert.equal(terminalRefusal(as('ada', 'owner'), mine('ada'), linux), null)
  assert.match(terminalRefusal(as('bob', 'owner'), mine('ada'), mac)!, /Only the owner/)
  assert.match(
    terminalRefusal(as('ada'), mine('ada'), { platform: 'win32-x64', protocolVersion: 99 })!,
    /not available on Windows/,
  )
  assert.match(
    terminalRefusal(as('ada'), mine('ada'), {
      platform: 'darwin-arm64',
      protocolVersion: TERMINAL_PROTOCOL - 1,
    })!,
    /Ada’s Mac's Brigade is too old/,
  )
  // Offered once its runner said what it is; opening one waits for it as other commands do.
  assert.equal(mayOpenTerminal(as('ada'), mine('ada'), null), false)
  assert.equal(mayOpenTerminal(as('ada'), mine('ada'), mac), true)
  assert.equal(mayOpenTerminal(as('bob'), mine('ada'), mac), false)
  assert.equal(mayOpenTerminal(as('bob'), cloud(), null), true)
  assert.equal(mayOpenTerminal(as('bob'), cloud('ada'), null), false)
})

describe('terminals through the hub', { skip }, () => {
  const run = randomUUID().slice(0, 8)
  const org = `org-term-${run}`
  const people = ['ada', 'bob', 'vic'] as const
  type Person = (typeof people)[number]
  const roles: Record<Person, string> = { ada: 'owner', bob: 'member', vic: 'viewer' }
  const member = (p: Person) => `m-term-${p}-${run}`
  const user = (p: Person) => `u-term-${p}-${run}`
  const ids: Record<string, string> = {}
  let workspaceId: string
  let signedIn: Person = 'ada'
  let restoreSession = () => {}

  type Sent = { type: string; [key: string]: unknown }
  type Helpers = Awaited<ReturnType<typeof helpers>>
  let h: Helpers

  async function helpers() {
    const { prisma, scoped } = await import('../src/db.js')
    const { onBrowserMessage } = await import('../src/hub/browser-messages.js')
    const { localHub } = await import('../src/hub/memory-host.js')
    const { inHub } = await import('../src/hub/context.js')
    const { fakeRunner } = await import('./in-hub.js')
    return { prisma, scoped, onBrowserMessage, localHub, inHub, fakeRunner }
  }

  before(async () => {
    h = await helpers()
    const { prisma, scoped } = h
    await prisma.organization.create({ data: { id: org, name: 'Terminals', slug: org } })
    for (const p of people) {
      await prisma.user.create({ data: { id: user(p), name: p, email: `${user(p)}@example.com` } })
      await prisma.member.create({
        data: { id: member(p), organizationId: org, userId: user(p), role: roles[p] },
      })
    }
    workspaceId = (
      await prisma.workspace.create({ data: { organizationId: org, name: 'Terminals' } })
    ).id
    const db = scoped({ organizationId: org, workspaceId })
    const computer = async (key: string, data: object, platform?: string) => {
      ids[key] = (await db.computer.create({ data: { status: 'running', ...data } as never })).id
      if (platform)
        await prisma.runner.create({
          data: {
            organizationId: org,
            workspaceId,
            computerId: ids[key]!,
            tokenHash: `hash-${key}-${run}`,
            platform,
            protocolVersion: TERMINAL_PROTOCOL,
          },
        })
      await db.account.create({
        data: {
          memberId: member('ada'),
          computerId: ids[key],
          provider: 'claude_code',
          label: 'Claude',
          status: 'ready',
          isDefault: true,
        },
      } as never)
    }
    await computer('cloud', { kind: 'cloud', name: 'Cloud computer' }, 'linux-x64')
    await computer(
      'mac',
      { kind: 'member_machine', memberId: member('ada'), name: 'Ada’s Mac' },
      'darwin-arm64',
    )
    await computer(
      'pc',
      { kind: 'member_machine', memberId: member('ada'), name: 'Ada’s PC' },
      'win32-x64',
    )
    ids.riley = (await db.teammate.create({ data: { name: `Riley ${run}` } as never })).id
    for (const key of ['cloud', 'mac', 'pc'])
      ids[`${key}Thread`] = (
        await db.session.create({
          data: {
            teammateId: ids.riley,
            startedByMemberId: member('ada'),
            computerId: ids[key],
            title: `On ${key}`,
            status: 'idle',
            lastSeq: 0,
          } as never,
        })
      ).id
    for (const key of ['cloudThread', 'macThread', 'pcThread'])
      await db.threadTeammate.create({
        data: { sessionId: ids[key], teammateId: ids.riley },
      } as never)
    const { auth } = await import('../src/auth.js')
    const getSession = auth.api.getSession
    ;(auth.api as { getSession: unknown }).getSession = sessionStub(() => ({
      user: { id: user(signedIn) },
      session: { id: `s-term-${run}`, activeOrganizationId: org, activeWorkspaceId: workspaceId },
    }))
    restoreSession = () => ((auth.api as { getSession: unknown }).getSession = getSession)
  })

  after(async () => {
    restoreSession()
    const { prisma } = h
    await prisma.auditEntry.deleteMany({ where: { organizationId: org } }).catch(() => {})
    await prisma.workspace.deleteMany({ where: { organizationId: org } })
    await prisma.organization.deleteMany({ where: { id: org } })
    await prisma.user.deleteMany({ where: { id: { in: people.map(user) } } })
  })

  /** A dashboard of that person's, and what it is sent. */
  function dashboard(p: Person) {
    const hub = h.localHub(workspaceId)
    const sent: Sent[] = []
    const conn = {
      kind: 'browser' as const,
      id: randomUUID(),
      scope: {
        organizationId: org,
        workspaceId,
        memberId: member(p),
        userId: user(p),
        role: roles[p] as 'owner' | 'member' | 'viewer',
      },
      sessions: new Set<string>(),
      visibleUntil: 0,
      terminals: [] as { terminalId: string; computerId: string; sessionId: string }[],
      deviceStreams: [],
      socket: { send: (text: string) => void sent.push(JSON.parse(text)), close: () => {} },
    }
    hub.browserOpened(conn)
    const say = (message: object) =>
      h.inHub(hub, () => h.onBrowserMessage(hub, conn, JSON.stringify(message)))
    const open = async (thread: string, terminalId = randomUUID()) => {
      await say({ type: 'terminal.open', terminalId, sessionId: ids[thread], cols: 80, rows: 24 })
      return terminalId
    }
    /** What it was told of one terminal: its output, and whether it closed. */
    const of = (terminalId: string) => ({
      output: sent
        .filter((m) => m.type === 'terminal.output' && m.terminalId === terminalId)
        .map((m) => m.data)
        .join(''),
      exited: sent.some((m) => m.type === 'terminal.exit' && m.terminalId === terminalId),
    })
    return { hub, conn, sent, say, open, of, close: () => hub.browserClosed(conn) }
  }

  const opened = (runner: { sent: Sent[] }, terminalId: string) =>
    runner.sent.find((m) => m.type === 'terminal.open' && m.terminalId === terminalId)

  test('the cloud computer: a member without control opens one; a viewer, or with another in control, not', async () => {
    const runner = await h.fakeRunner({ organizationId: org, workspaceId }, ids.cloud!)
    const bob = dashboard('bob')
    try {
      const id = await bob.open('cloudThread')
      const open = opened(runner, id)
      assert.ok(open, JSON.stringify(bob.of(id)))
      assert.equal(open.memberId, member('bob'))
      assert.equal(open.memberName, 'bob')
      assert.equal(bob.of(id).exited, false)
      const audit = await h.prisma.auditEntry.findFirst({
        where: { organizationId: org, targetId: ids.cloudThread, actorId: member('bob') },
        orderBy: { at: 'desc' },
      })
      assert.equal(audit?.action, 'thread.terminal_opened')

      // Resized: relayed to a runner that takes it, not to an older one.
      await bob.say({ type: 'terminal.resize', terminalId: id, cols: 120, rows: 40 })
      assert.deepEqual(runner.sent.at(-1), {
        type: 'terminal.resize',
        terminalId: id,
        cols: 120,
        rows: 40,
      })
      h.localHub(workspaceId).runners.get(ids.cloud!)!.protocolVersion = TERMINAL_PROTOCOL - 1
      const before = runner.sent.length
      await bob.say({ type: 'terminal.resize', terminalId: id, cols: 100, rows: 30 })
      assert.equal(runner.sent.length, before)
      h.localHub(workspaceId).runners.get(ids.cloud!)!.protocolVersion = TERMINAL_PROTOCOL
      // Nor a resize of a terminal this dashboard does not have.
      await bob.say({ type: 'terminal.resize', terminalId: randomUUID(), cols: 100, rows: 30 })
      assert.equal(runner.sent.length, before)
      // Out of bounds: not a message at all.
      await bob.say({ type: 'terminal.resize', terminalId: id, cols: 5000, rows: 30 })
      assert.equal(runner.sent.length, before)
      assert.deepEqual(bob.sent.at(-1), { type: 'error', message: 'bad message' })

      const vic = dashboard('vic')
      const refused = await vic.open('cloudThread')
      assert.equal(opened(runner, refused), undefined)
      assert.match(vic.of(refused).output, /view this workspace/)
      assert.equal(vic.of(refused).exited, true)
      vic.close()

      // Ada has control: Bob opens none; Ada does, as part of her takeover.
      await h.prisma.session.update({
        where: { id: ids.cloudThread },
        data: { controlledByMemberId: member('ada') },
      })
      const blocked = await bob.open('cloudThread')
      assert.equal(opened(runner, blocked), undefined)
      assert.match(bob.of(blocked).output, /Another member has control/)
      const ada = dashboard('ada')
      const hers = await ada.open('cloudThread')
      assert.ok(opened(runner, hers))
      const takeover = await h.prisma.auditEntry.findFirst({
        where: { organizationId: org, targetId: ids.cloudThread, actorId: member('ada') },
        orderBy: { at: 'desc' },
      })
      assert.equal(takeover?.action, 'takeover.terminal_opened')
      ada.close()
    } finally {
      await h.prisma.session.update({
        where: { id: ids.cloudThread },
        data: { controlledByMemberId: null },
      })
      bob.close()
      runner.close()
    }
  })

  test(`at most ${TERMINALS_PER_THREAD} open in a thread for a member, across dashboards`, async () => {
    const runner = await h.fakeRunner({ organizationId: org, workspaceId }, ids.cloud!)
    const one = dashboard('bob')
    const two = dashboard('bob')
    try {
      const ids1: string[] = []
      for (let i = 0; i < TERMINALS_PER_THREAD; i++)
        ids1.push(await (i % 2 ? two : one).open('cloudThread'))
      assert.ok(ids1.every((id) => opened(runner, id)))
      const ninth = await one.open('cloudThread')
      assert.equal(opened(runner, ninth), undefined)
      assert.match(one.of(ninth).output, /8 terminals open in this thread already/)
      // One closed, another opens.
      await one.say({ type: 'terminal.close', terminalId: ids1[0] })
      assert.ok(runner.sent.some((m) => m.type === 'terminal.close' && m.terminalId === ids1[0]))
      assert.ok(opened(runner, await two.open('cloudThread')))
      // Ada's count is her own.
      const ada = dashboard('ada')
      assert.ok(opened(runner, await ada.open('cloudThread')))
      ada.close()
    } finally {
      one.close()
      two.close()
      runner.close()
    }
  })

  test("a member's own computer: its owner only, never on Windows, nor with an older runner", async () => {
    const mac = await h.fakeRunner({ organizationId: org, workspaceId }, ids.mac!)
    const pc = await h.fakeRunner({ organizationId: org, workspaceId }, ids.pc!)
    const ada = dashboard('ada')
    const bob = dashboard('bob')
    try {
      const hers = await ada.open('macThread')
      assert.ok(opened(mac, hers), JSON.stringify(ada.of(hers)))
      const audit = await h.prisma.auditEntry.findFirst({
        where: { organizationId: org, targetId: ids.macThread },
        orderBy: { at: 'desc' },
      })
      assert.equal(audit?.action, 'thread.terminal_opened')
      const his = await bob.open('macThread')
      assert.equal(opened(mac, his), undefined)
      assert.match(bob.of(his).output, /Only the owner of this computer/)
      const windows = await ada.open('pcThread')
      assert.equal(opened(pc, windows), undefined)
      assert.match(ada.of(windows).output, /not available on Windows/)
      h.localHub(workspaceId).runners.get(ids.mac!)!.protocolVersion = TERMINAL_PROTOCOL - 1
      const old = await ada.open('macThread')
      assert.equal(opened(mac, old), undefined)
      assert.match(ada.of(old).output, /Brigade is too old to open a terminal/)
    } finally {
      ada.close()
      bob.close()
      mac.close()
      pc.close()
    }
  })

  test('the thread says whether this member may open one now (mayTerminal)', async () => {
    const { Hono } = await import('hono')
    const { HTTPException } = await import('hono/http-exception')
    const { threads } = await import('../src/routes/threads.js')
    const app = new Hono().route('/api/threads', threads)
    app.onError((error, c) =>
      error instanceof HTTPException
        ? c.json({ error: error.message }, error.status)
        : c.json({ error: String(error) }, 500),
    )
    const may = async (p: Person, thread: string) => {
      signedIn = p
      const response = await app.request(`/api/threads/${ids[thread]}`)
      assert.equal(response.status, 200)
      const body = (await response.json()) as {
        mayTerminal: boolean
        computer: Record<string, unknown>
      }
      // Nothing more of its computer than before.
      assert.equal('runner' in body.computer, false)
      assert.equal('memberId' in body.computer, false)
      return body.mayTerminal
    }
    assert.equal(await may('bob', 'cloudThread'), true)
    assert.equal(await may('vic', 'cloudThread'), false)
    assert.equal(await may('ada', 'macThread'), true)
    assert.equal(await may('bob', 'macThread'), false)
    assert.equal(await may('ada', 'pcThread'), false)
  })
})
