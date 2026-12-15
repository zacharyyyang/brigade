import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import pg from 'pg'
import { sessionStub } from './session-stub.js'

// Two paths a new person meets (against the local database of apps/api/.env, in an organization
// of its own removed at the end; skipped without a database to reach):
// - on a phone, onboarding mails them a link to finish on their computer, and one reminder goes a
//   day later unless their teammates can run by then (src/finish-on-computer.ts);
// - a credential holds more labelled values than its main one, each kept in the vault, and an
//   edit from a page that does not know them keeps them (src/routes/credentials.ts).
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
// Mail "goes" to Resend: the test's fetch below answers in its place.
process.env.RESEND_API_KEY = 're_test'

async function reachable() {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  })
  try {
    await client.connect()
    await client.query('select "computerReminderAt" from "Member" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database to reach (apps/api/.env DATABASE_URL)'

const { Hono } = await import('hono')
const { HTTPException } = await import('hono/http-exception')
const { auth } = await import('../src/auth.js')
const { prisma, scoped } = await import('../src/db.js')
const { workspaces } = await import('../src/routes/workspaces.js')
const { credentials } = await import('../src/routes/credentials.js')
const { openSecret } = await import('../src/vault.js')
const { withCredentialLock } = await import('../src/credentials.js')
const { sendComputerReminders, REMINDER_HOURS } = await import('../src/finish-on-computer.js')

const run = randomUUID().slice(0, 8)
const people = ['ada', 'bob', 'cid'] as const
type Person = (typeof people)[number]
const org = (p: Person) => `org-newuser-${p}-${run}`
const member = (p: Person) => `m-newuser-${p}-${run}`
const user = (p: Person) => `u-newuser-${p}-${run}`
const email = (p: Person) => `${user(p)}@example.com`
const workspace: Record<string, string> = {}

let as: Person = 'ada'
const getSession = auth.api.getSession
const realFetch = globalThis.fetch
/** What was sent to Resend: each mail's recipients and subject. */
let mailed: { to: string[]; subject: string; text: string }[] = []
/** While set, Resend cannot be reached. */
let offline = false
const app = new Hono()
app.route('/api', workspaces)
app.route('/api/credentials', credentials)
app.onError((error, c) =>
  error instanceof HTTPException
    ? c.json({ error: error.message }, error.status)
    : c.json({ error: String(error) }, 500),
)
const call = (person: Person, path: string, init: { method?: string; body?: unknown } = {}) => {
  as = person
  return app.request(path, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: { 'content-type': 'application/json' },
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
  })
}

before(async () => {
  if (skip) return
  // Each its own organization, as a new sign-up has.
  for (const p of people) {
    await prisma.organization.create({ data: { id: org(p), name: p, slug: org(p) } })
    await prisma.user.create({ data: { id: user(p), name: p, email: email(p) } })
    await prisma.member.create({
      data: { id: member(p), organizationId: org(p), userId: user(p), role: 'owner' },
    })
    workspace[p] = (await prisma.workspace.create({ data: { organizationId: org(p), name: p } })).id
  }
  ;(auth.api as { getSession: unknown }).getSession = sessionStub(() => ({
    user: { id: user(as) },
    session: {
      id: `s-newuser-${as}-${run}`,
      activeOrganizationId: org(as),
      activeWorkspaceId: workspace[as],
    },
  }))
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.startsWith('https://api.resend.com/')) return realFetch(input, init)
    if (offline) throw new TypeError('fetch failed')
    mailed.push(JSON.parse(String(init?.body)))
    return Response.json({ id: randomUUID() })
  }) as typeof fetch
})

after(async () => {
  ;(auth.api as { getSession: unknown }).getSession = getSession
  globalThis.fetch = realFetch
  if (skip) return
  for (const p of people) {
    await prisma.workspace.deleteMany({ where: { organizationId: org(p) } })
    await prisma.organization.deleteMany({ where: { id: org(p) } })
  }
  await prisma.user.deleteMany({ where: { id: { in: people.map(user) } } })
})

const reminderOf = (p: Person) =>
  prisma.member.findUniqueOrThrow({
    where: { id: member(p) },
    select: { computerReminderAt: true, computerRemindedAt: true },
  })

test(
  'on a phone: the link by mail on request, and one reminder a day later unless set up by then',
  { skip },
  async () => {
    mailed = []
    const start = Date.now()
    // Reaching the step on a phone sends nothing, and sets the one reminder.
    assert.equal((await call('ada', '/api/me/finish-on-computer', { body: {} })).status, 200)
    assert.equal(mailed.length, 0)
    const due = (await reminderOf('ada')).computerReminderAt
    assert.ok(due && due.getTime() >= start + REMINDER_HOURS * 3_600_000 - 1_000)
    // Asking for the link mails it to them, and keeps the same reminder.
    const res = await call('ada', '/api/me/finish-on-computer', { body: { send: true } })
    assert.deepEqual(await res.json(), { email: email('ada') })
    assert.equal(mailed.length, 1)
    assert.deepEqual(mailed[0]!.to, [email('ada')])
    assert.match(mailed[0]!.text, /\/onboarding/)
    assert.equal((await reminderOf('ada')).computerReminderAt?.getTime(), due.getTime())

    // Bob reaches it too, then signs in with Claude on a computer before the day is out.
    await call('bob', '/api/me/finish-on-computer', { body: {} })
    const db = scoped({ organizationId: org('bob'), workspaceId: workspace.bob! })
    const computer = await db.computer.create({
      data: { kind: 'member_machine', memberId: member('bob'), name: 'Mac', status: 'running' },
    } as never)
    await db.account.create({
      data: {
        memberId: member('bob'),
        computerId: computer.id,
        provider: 'claude_code',
        label: 'Claude',
        status: 'ready',
      },
    } as never)

    // Not due yet: nothing.
    mailed = []
    await sendComputerReminders(new Date())
    assert.equal(mailed.length, 0)
    // A day on: Ada's reminder goes, Bob gets none; each is spent, never sent twice.
    const later = new Date(Date.now() + (REMINDER_HOURS + 1) * 3_600_000)
    await sendComputerReminders(later)
    assert.deepEqual(
      mailed.map((m) => m.to[0]),
      [email('ada')],
    )
    for (const p of ['ada', 'bob'] as const) {
      const r = await reminderOf(p)
      assert.equal(r.computerReminderAt, null)
      assert.ok(r.computerRemindedAt)
    }
    await sendComputerReminders(new Date(later.getTime() + 3_600_000))
    await call('ada', '/api/me/finish-on-computer', { body: {} })
    assert.equal((await reminderOf('ada')).computerReminderAt, null)
    assert.equal(mailed.length, 1)
  },
)

test('a reminder Resend could not take goes on a later run, once', { skip }, async () => {
  mailed = []
  await call('cid', '/api/me/finish-on-computer', { body: {} })
  const due = new Date(Date.now() + (REMINDER_HOURS + 1) * 3_600_000)
  offline = true
  try {
    await sendComputerReminders(due)
  } finally {
    offline = false
  }
  assert.equal(mailed.length, 0)
  // Still due, held a while by the run that took it: the next run leaves it.
  const held = await reminderOf('cid')
  assert.ok(held.computerReminderAt && held.computerReminderAt > due)
  assert.equal(held.computerRemindedAt, null)
  await sendComputerReminders(new Date(due.getTime() + 60_000))
  assert.equal(mailed.length, 0)
  // Once the hold is over, it goes, then never again.
  const retry = new Date(held.computerReminderAt.getTime() + 1_000)
  await sendComputerReminders(retry)
  assert.deepEqual(mailed.filter((m) => m.to[0] === email('cid')).length, 1)
  const r = await reminderOf('cid')
  assert.equal(r.computerReminderAt, null)
  assert.ok(r.computerRemindedAt)
  await sendComputerReminders(new Date(retry.getTime() + 3_600_000))
  assert.equal(mailed.filter((m) => m.to[0] === email('cid')).length, 1)
})

test(
  "a credential's more values go to the vault, and an edit that does not send them keeps them",
  { skip },
  async () => {
    const fields = [{ name: 'AUTH_VALUE', label: 'Authorization value', hint: 'From the docs' }]
    // Each value its field asks for is required.
    const missing = await call('ada', '/api/credentials', {
      body: { kind: 'api_key', name: 'Service', details: { fields }, secret: { apiKey: 'k1' } },
    })
    assert.equal(missing.status, 400)
    const created = await call('ada', '/api/credentials', {
      body: {
        kind: 'api_key',
        name: 'Service',
        details: { url: 'https://api.example.com', fields },
        secret: { apiKey: 'k1', fields: { AUTH_VALUE: 'v1', STRAY: 'x' } },
      },
    })
    assert.equal(created.status, 201)
    const { id } = (await created.json()) as { id: string }
    const scope = { organizationId: org('ada'), workspaceId: workspace.ada! }
    const db = scoped(scope)
    const secretOf = async () => {
      const row = await db.credential.findFirstOrThrow({ where: { id } })
      return {
        details: row.details as { fields?: unknown },
        secret: await openSecret<Record<string, unknown>>(db, scope, row.vaultSecretId),
      }
    }
    // Only the values its fields name are kept.
    assert.deepEqual((await secretOf()).secret, { apiKey: 'k1', fields: { AUTH_VALUE: 'v1' } })
    // An edit from a page that does not know the fields: they stay, values too.
    const renamed = await call('ada', `/api/credentials/${id}`, {
      method: 'PATCH',
      body: { name: 'Service API', details: { url: 'https://api.example.com' } },
    })
    assert.equal(renamed.status, 200)
    assert.deepEqual((await secretOf()).details.fields, fields)
    // One field's value sent again: the main secret stays, the one before can be restored.
    const replaced = await call('ada', `/api/credentials/${id}`, {
      method: 'PATCH',
      body: { secret: { fields: { AUTH_VALUE: 'v2' } } },
    })
    assert.equal(replaced.status, 200)
    assert.deepEqual((await secretOf()).secret, { apiKey: 'k1', fields: { AUTH_VALUE: 'v2' } })
    // A field added since, with a new value for the other: restoring the secret before brings v2
    // back and keeps the field added since.
    const more = [...fields, { name: 'TENANT', label: 'Tenant' }]
    const withTenant = await call('ada', `/api/credentials/${id}`, {
      method: 'PATCH',
      body: { details: { fields: more }, secret: { fields: { AUTH_VALUE: 'v3', TENANT: 't1' } } },
    })
    assert.equal(withTenant.status, 200)
    const restored = await call('ada', `/api/credentials/${id}/restore`, { method: 'POST' })
    assert.equal(restored.status, 200)
    assert.deepEqual((await secretOf()).secret, {
      apiKey: 'k1',
      fields: { AUTH_VALUE: 'v2', TENANT: 't1' },
    })
    // A field added later needs its value then.
    const added = await call('ada', `/api/credentials/${id}`, {
      method: 'PATCH',
      body: { details: { fields: [...fields, { name: 'ACCOUNT', label: 'Account' }] } },
    })
    assert.equal(added.status, 400)
    // A name a credential has already is refused.
    const builtIn = await call('ada', '/api/credentials', {
      body: {
        kind: 'api_key',
        name: 'Clash',
        details: { fields: [{ name: 'API_URL', label: 'URL' }] },
        secret: { apiKey: 'k', fields: { API_URL: 'x' } },
      },
    })
    assert.equal(builtIn.status, 400)
  },
)

test(
  'an edit from an older page, at the same time as a field is added, keeps that field',
  { skip },
  async () => {
    const auth = [{ name: 'AUTH_VALUE', label: 'Authorization value' }]
    const created = await call('ada', '/api/credentials', {
      body: {
        kind: 'api_key',
        name: 'Racy',
        details: { url: 'https://a.example.com', fields: auth },
        secret: { apiKey: 'k', fields: { AUTH_VALUE: 'v' } },
      },
    })
    const { id } = (await created.json()) as { id: string }
    const db = scoped({ organizationId: org('ada'), workspaceId: workspace.ada! })
    // Another change holds the credential while both edits come in, the field added first.
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let taken!: () => void
    const holding = new Promise<void>((resolve) => (taken = resolve))
    const lock = withCredentialLock(db, id, async () => {
      taken()
      await held
    })
    await holding
    // Until this many edits wait on the credential's lock: each comes to it in the order sent.
    const waiting = async (n: number) => {
      for (const deadline = Date.now() + 4_000; Date.now() < deadline;) {
        const [row] = await prisma.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
        if (row!.n >= n) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error(`${n} edits never waited on the lock`)
    }
    const tenant = call('ada', `/api/credentials/${id}`, {
      method: 'PATCH',
      body: {
        details: {
          url: 'https://a.example.com',
          fields: [...auth, { name: 'TENANT', label: 'Tenant' }],
        },
        secret: { fields: { TENANT: 't' } },
      },
    })
    await waiting(1)
    const url = call('ada', `/api/credentials/${id}`, {
      method: 'PATCH',
      body: { details: { url: 'https://b.example.com' } },
    })
    await waiting(2)
    release()
    await lock
    assert.equal((await tenant).status, 200)
    assert.equal((await url).status, 200)
    const row = await db.credential.findFirstOrThrow({ where: { id } })
    const details = row.details as { url?: string; fields?: { name: string }[] }
    assert.equal(details.url, 'https://b.example.com')
    assert.deepEqual(
      details.fields?.map((f) => f.name),
      ['AUTH_VALUE', 'TENANT'],
    )
  },
)
