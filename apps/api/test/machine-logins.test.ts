import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import pg from 'pg'

// A login found on a member's own computer (hello's machineLogins, or machine.logins once the
// runner could read it: src/hub/thread-events.ts syncMachineLogins) becomes their default when
// their default does not work; no account is ever removed for it (one that looks unfinished may
// hold a login whose last word was lost). Against apps/api/.env's database; skipped without one.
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

const { prisma } = await import('../src/db.js')
const { inHub } = await import('../src/hub/context.js')
const { syncMachineLogins } = await import('../src/hub/thread-events.js')

const run = randomUUID().slice(0, 8)
const org = `org-ml-${run}`
const memberId = `m-ml-${run}`
let workspaceId: string
let computer: { id: string; organizationId: string; workspaceId: string; name: string }

before(async () => {
  if (skip) return
  await prisma.organization.create({ data: { id: org, name: 'ML', slug: org } })
  await prisma.user.create({
    data: { id: `u-ml-${run}`, name: 'Camille', email: `u-ml-${run}@example.com` },
  })
  await prisma.member.create({
    data: { id: memberId, organizationId: org, userId: `u-ml-${run}`, role: 'owner' },
  })
  workspaceId = (await prisma.workspace.create({ data: { organizationId: org, name: 'ML' } })).id
  const made = await prisma.computer.create({
    data: {
      organizationId: org,
      workspaceId,
      kind: 'member_machine',
      memberId,
      name: 'MacBook Pro',
    },
  })
  computer = { id: made.id, organizationId: org, workspaceId, name: made.name }
})

after(async () => {
  if (skip) return
  await prisma.workspace.deleteMany({ where: { organizationId: org } })
  await prisma.organization.deleteMany({ where: { id: org } })
  await prisma.user.deleteMany({ where: { id: `u-ml-${run}` } })
})

function fakeHub() {
  const maps = new Map<string, Map<string, unknown>>()
  const sent: { type: string; account?: { id: string } }[] = []
  const hub = {
    workspaceId,
    durable: (key: string) => {
      if (!maps.has(key)) maps.set(key, new Map())
      return maps.get(key)
    },
    sendToRunner: (_computerId: string, message: { type: string }) => {
      sent.push(message)
      return true
    },
  }
  return { hub: hub as never, sent }
}

const account = (label: string, data: Record<string, unknown>) =>
  prisma.account.create({
    data: {
      organizationId: org,
      workspaceId,
      memberId,
      computerId: computer.id,
      provider: 'codex',
      source: 'brigade',
      label,
      status: 'needs_sign_in',
      ...data,
    } as never,
  })

test(
  'a login found becomes the default over one that does not work; nothing is removed',
  { skip },
  async () => {
    const failed = await account('failed', { isDefault: true })
    const { hub, sent } = fakeHub()
    await inHub(hub, () =>
      syncMachineLogins(computer, memberId, [{ provider: 'codex', loggedIn: true }]),
    )
    const left = await prisma.account.findMany({
      where: { computerId: computer.id, provider: 'codex' },
      orderBy: { createdAt: 'asc' },
    })
    assert.deepEqual(
      left.map((a) => [a.label, a.source, a.status, a.isDefault]),
      [
        ['failed', 'brigade', 'needs_sign_in', false],
        ['Codex on MacBook Pro', 'machine', 'ready', true],
      ],
    )
    assert.equal(sent.length, 0, 'nothing signed out on the computer')
    assert.ok(await prisma.account.findUnique({ where: { id: failed.id } }))
  },
)

test('a working default stays the default', { skip }, async () => {
  await account('claude working', { provider: 'claude_code', status: 'ready', isDefault: true })
  const { hub } = fakeHub()
  await inHub(hub, () =>
    syncMachineLogins(computer, memberId, [{ provider: 'claude_code', loggedIn: true }]),
  )
  const defaults = await prisma.account.findMany({
    where: { memberId, provider: 'claude_code', isDefault: true },
  })
  assert.deepEqual(
    defaults.map((a) => a.label),
    ['claude working'],
  )
})

test(
  'who a machine login is stays when its CLI names no one, and changes when it does',
  { skip },
  async () => {
    const { hub } = fakeHub()
    const sync = (login: { provider: 'codex' | 'claude_code'; email?: string; org?: string }) =>
      inHub(hub, () => syncMachineLogins(computer, memberId, [{ loggedIn: true, ...login }]))
    const machine = (provider: 'codex' | 'claude_code') =>
      prisma.account.findFirstOrThrow({
        where: { computerId: computer.id, provider, source: 'machine' },
      })
    // Codex's `login status` names no one: what a turn read since (account.identity) stays.
    await sync({ provider: 'codex' })
    await prisma.account.update({
      where: { id: (await machine('codex')).id },
      data: { email: 'ada@example.com', vendorOrg: 'chatgpt:acct-1' },
    })
    await sync({ provider: 'codex' })
    assert.equal((await machine('codex')).email, 'ada@example.com')
    assert.equal((await machine('codex')).vendorOrg, 'chatgpt:acct-1')
    // Claude's status names its organization; signed in as someone else, both change.
    await sync({ provider: 'claude_code', email: 'ada@example.com', org: 'org-1' })
    assert.equal((await machine('claude_code')).vendorOrg, 'org-1')
    await sync({ provider: 'claude_code', email: 'bob@example.com', org: 'org-2' })
    const claude = await machine('claude_code')
    assert.deepEqual([claude.email, claude.vendorOrg], ['bob@example.com', 'org-2'])
  },
)

test(
  'a machine login left signing in from Brigade, then signed in on the machine itself, is ready',
  { skip },
  async () => {
    const { hub } = fakeHub()
    // Its sign-in from Brigade never ran (the computer went offline), or was lost with a restart;
    // meanwhile the member ran `claude auth login` in a terminal on it.
    await prisma.account.updateMany({
      where: { computerId: computer.id, provider: 'claude_code', source: 'machine' },
      data: { status: 'signing_in' },
    })
    await inHub(hub, () =>
      syncMachineLogins(computer, memberId, [{ provider: 'claude_code', loggedIn: true }]),
    )
    const claude = await prisma.account.findFirstOrThrow({
      where: { computerId: computer.id, provider: 'claude_code', source: 'machine' },
    })
    assert.equal(claude.status, 'ready')
  },
)

test(
  'a machine login signing in again from Brigade stays signing in while its runner reconnects',
  { skip },
  async () => {
    const { hub } = fakeHub()
    const { beginLogin } = await import('../src/logins.js')
    const claude = () =>
      prisma.account.findFirstOrThrow({
        where: { computerId: computer.id, provider: 'claude_code', source: 'machine' },
      })
    // Its sign-in from Brigade runs (the machine signed out); the runner's connection dropped and
    // came back, its hello saying the machine is still signed out: its link and code box stay.
    await prisma.account.update({
      where: { id: (await claude()).id },
      data: { status: 'signing_in' },
    })
    await inHub(hub, async () => {
      beginLogin({
        accountId: (await claude()).id,
        memberId,
        computerId: computer.id,
        account: { id: (await claude()).id, provider: 'claude_code', source: 'machine' } as never,
      })
      await syncMachineLogins(computer, memberId, [{ provider: 'claude_code', loggedIn: false }])
    })
    assert.equal((await claude()).status, 'signing_in')
    // With no sign-in under way, a machine signed out needs one.
    await inHub(fakeHub().hub, () =>
      syncMachineLogins(computer, memberId, [{ provider: 'claude_code', loggedIn: false }]),
    )
    assert.equal((await claude()).status, 'needs_sign_in')
  },
)
