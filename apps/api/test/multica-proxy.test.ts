import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import pg from 'pg'

// A thread handed to a Multica proxy (a child thread that waits on a Multica issue) against a real
// database: what the bridge's wake-up asks of it, and that its parent shows it at work while the
// issue runs, between the proxy's turns too (src/routes/threads.ts, src/board.ts). The local one of
// apps/api/.env, in an organization of its own that it removes at the end. Without a database to
// reach, it is skipped.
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
    await client.query('select "external" from "Session" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database to reach (apps/api/.env DATABASE_URL)'

const { Prisma, prisma } = await import('../src/db.js')
const { wakePrompt } = await import('../src/routes/events.js')

type Row = Awaited<ReturnType<typeof prisma.session.create>>
const id = randomUUID().slice(0, 8)
const ids = {
  organization: `org-proxy-${id}`,
  user: `user-proxy-${id}`,
  member: `mem-proxy-${id}`,
}
let scope: { organizationId: string; workspaceId: string }
let chief: { id: string }
let proxy: { id: string }
let computerId: string

before(async () => {
  if (skip) return
  await prisma.organization.create({
    data: { id: ids.organization, name: 'Proxy test', slug: ids.organization },
  })
  await prisma.user.create({
    data: { id: ids.user, name: 'Ada', email: `${ids.user}@example.com` },
  })
  await prisma.member.create({
    data: { id: ids.member, organizationId: ids.organization, userId: ids.user, role: 'owner' },
  })
  const workspace = await prisma.workspace.create({
    data: { organizationId: ids.organization, name: 'Proxy test' },
  })
  scope = { organizationId: ids.organization, workspaceId: workspace.id }
  chief = await prisma.teammate.create({ data: { ...scope, name: 'Chief' } })
  proxy = await prisma.teammate.create({ data: { ...scope, name: 'Multica' } })
  const computer = await prisma.computer.create({
    data: { ...scope, kind: 'member_machine', memberId: ids.member, name: 'Laptop' },
  })
  computerId = computer.id
})

after(async () => {
  if (skip) return
  await prisma.organization.deleteMany({ where: { id: ids.organization } })
  await prisma.user.deleteMany({ where: { id: ids.user } })
  await prisma.$disconnect()
})

let titles = 0
const thread = (data: object): Promise<Row> =>
  prisma.session.create({
    data: {
      ...scope,
      startedByMemberId: ids.member,
      computerId,
      title: `Thread ${++titles}`,
      status: 'idle',
      ...data,
    } as never,
  })

const ISSUE = {
  system: 'multica',
  id: 'issue-1',
  identifier: 'GENO-99',
  status: 'in_progress',
  title: 'Build it',
  at: new Date().toISOString(),
}

/** Chief's thread, and the proxy child it waits for, idle between turns. */
async function handedOff(external: object | null) {
  const parent = await thread({ teammateId: chief.id, origin: 'member' })
  const child = await thread({
    teammateId: proxy.id,
    origin: 'child',
    parentId: parent.id,
    parentTeammateId: chief.id,
    awaited: true,
    awaitUntil: new Date(Date.now() + 60 * 60_000),
    ...(external ? { external } : {}),
  })
  return { parent, child }
}

/** The where of routes/threads.ts and board.ts for a child that keeps its parent at work. */
const atWork = (parentId: string) =>
  prisma.session.count({
    where: {
      parentId,
      awaited: true,
      OR: [{ status: { in: ['starting', 'running'] } }, { external: { not: Prisma.DbNull } }],
    },
  })

test('a child waiting on a Multica issue is asked to verify and report to its parent', () => {
  const prompt = wakePrompt('Multica 工程单 GENO-99《Build it》已完成。', true)
  assert.match(prompt, /^【外部回报】Multica 工程单 GENO-99/)
  assert.match(prompt, /report 回报上级线程/)
  assert.match(prompt, /needs_person/)
  assert.doesNotMatch(prompt, /向用户收尾/)
})

test('a top-level thread is asked to close out with the person, as before', () => {
  const prompt = wakePrompt('Multica 工程单 GENO-99《Build it》已完成。', false)
  assert.equal(
    prompt,
    '【外部回报】Multica 工程单 GENO-99《Build it》已完成。\n\n请用两三句话向用户收尾：结果、是否需要他做什么。',
  )
})

test('an idle proxy child waiting on a Multica issue keeps its parent at work', { skip }, async () => {
  const { parent } = await handedOff(ISSUE)
  assert.equal(await atWork(parent.id), 1)
})

test('an idle child with no outside work does not', { skip }, async () => {
  const { parent } = await handedOff(null)
  assert.equal(await atWork(parent.id), 0)
})

test('once the issue reported (external cleared), the parent is no longer held', { skip }, async () => {
  const { parent, child } = await handedOff(ISSUE)
  await prisma.session.update({ where: { id: child.id }, data: { external: Prisma.DbNull } })
  assert.equal(await atWork(parent.id), 0)
})
