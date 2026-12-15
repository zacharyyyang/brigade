import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import { sessionStub } from './session-stub.js'

// Widget pages (src/widgets.ts, docs/widgets.md): addresses for a thread's widget files, for
// members who may see the thread, and the files on the sandbox host under the widget's rules.
// The database part runs against the API's development database (apps/api/.env), in an
// organization of its own removed at the end; skipped when none answers.
const envFile = new URL('../.env', import.meta.url)
if (!process.env.DATABASE_URL && existsSync(envFile))
  process.env.DATABASE_URL = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL || undefined
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
process.env.BUCKET_DIR = mkdtempSync(join(tmpdir(), 'widgets-'))

const { prisma, scoped } = await import('../src/db.js')
const { Hono } = await import('hono')
const { HTTPException } = await import('hono/http-exception')
const { auth } = await import('../src/auth.js')
const { env } = await import('../src/config.js')
const { attachmentKey, putObject } = await import('../src/bucket.js')
const { viewToken } = await import('../src/designs.js')
const { threads } = await import('../src/routes/threads.js')
const { readWidgetToken, widgetFiles, widgetToken } = await import('../src/widgets.js')

const app = new Hono()
app.route('/api/threads', threads)
app.route('/w', widgetFiles)
app.onError((error, c) =>
  error instanceof HTTPException
    ? (error.res ?? c.json({ error: error.message }, error.status))
    : c.json({ error: String(error) }, 500),
)
const designHost = new URL(env.DESIGN_URL).host
const fetchPage = (url: string, host = designHost) =>
  app.request(new URL(url).pathname, { headers: { host } })

test('a widget address is signed for its file, and only a widget one opens it', () => {
  const scope = { organizationId: 'org', workspaceId: 'ws' }
  const { token } = widgetToken(scope, 'file1')
  assert.deepEqual((({ o, w, a }) => ({ o, w, a }))(readWidgetToken(token)!), {
    o: 'org',
    w: 'ws',
    a: 'file1',
  })
  // Another file's claim under the same signature, and a design's address.
  const [payload, signature] = token.split('.')
  const claim = JSON.parse(Buffer.from(payload!, 'base64url').toString())
  const forged = Buffer.from(JSON.stringify({ ...claim, a: 'file2' })).toString('base64url')
  assert.equal(readWidgetToken(`${forged}.${signature}`), null)
  assert.equal(readWidgetToken(viewToken(scope, 'acme/x.design').token), null)
  // Expired.
  const old = Buffer.from(JSON.stringify({ ...claim, e: 1 })).toString('base64url')
  assert.equal(readWidgetToken(`${old}.${signature}`), null)
})

test('an address that does not open answers 410', async () => {
  const response = await app.request('/w/nope.nope', { headers: { host: designHost } })
  assert.equal(response.status, 410)
})

const database = await Promise.race([
  prisma.$queryRaw`select 1 from "Attachment" limit 1`.then(() => true),
  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
]).catch(() => false)

describe('widget pages', { skip: !database && 'no database answers' }, () => {
  const run = randomUUID().slice(0, 8)
  const org = `org-widgets-${run}`
  const people = ['ada', 'bob'] as const
  type Person = (typeof people)[number]
  const member = (p: Person) => `m-widgets-${p}-${run}`
  const user = (p: Person) => `u-widgets-${p}-${run}`
  let as: Person = 'ada'
  const getSession = auth.api.getSession
  let workspaceId: string
  let db: ReturnType<typeof scoped>
  const ids: Record<string, string> = {}
  const PAGE = '<!doctype html><html><head><script>/*bridge*/</script></head><body>Hi</body></html>'

  const view = async (thread: string, files: string[], who: Person = 'ada') => {
    as = who
    const response = await app.request(`/api/threads/${thread}/widgets/view`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: files }),
    })
    return { status: response.status, body: (await response.json()) as Record<string, any> }
  }

  before(async () => {
    await prisma.organization.create({ data: { id: org, name: 'Widgets', slug: org } })
    for (const p of people) {
      await prisma.user.create({ data: { id: user(p), name: p, email: `${user(p)}@example.com` } })
      await prisma.member.create({
        data: { id: member(p), organizationId: org, userId: user(p), role: 'member' },
      })
    }
    workspaceId = (await prisma.workspace.create({ data: { organizationId: org, name: 'Acme' } }))
      .id
    const scope = { organizationId: org, workspaceId }
    db = scoped(scope)
    const computer = (
      await db.computer.create({
        data: { kind: 'cloud', name: 'Test', status: 'running' } as never,
      })
    ).id
    const teammate = (await db.teammate.create({ data: { name: 'Riley' } as never })).id
    const thread = (title: string, priv: boolean) =>
      db.session.create({
        data: {
          teammateId: teammate,
          startedByMemberId: member('ada'),
          computerId: computer,
          title,
          status: 'idle',
          lastSeq: 0,
          private: priv,
        } as never,
      })
    ids.thread = (await thread('Widgets', true)).id
    ids.other = (await thread('Other', false)).id
    const file = async (
      sessionId: string,
      name: string,
      contentType: string,
      bytes: string,
      status = 'ready',
    ) => {
      const row = await db.attachment.create({
        data: {
          name,
          contentType,
          size: bytes.length,
          source: 'teammate',
          status,
          sessionId,
        } as never,
      })
      await putObject(attachmentKey(scope, row.id), new TextEncoder().encode(bytes), contentType)
      return row.id
    }
    ids.page = await file(ids.thread, 'card.html', 'text/html', PAGE)
    ids.shot = await file(ids.thread, 'card.jpg', 'image/jpeg', 'jpeg')
    ids.pdf = await file(ids.thread, 'report.pdf', 'application/pdf', '%PDF')
    ids.pending = await file(ids.thread, 'late.html', 'text/html', PAGE, 'pending')
    ids.elsewhere = await file(ids.other, 'other.html', 'text/html', PAGE)
    ;(auth.api as { getSession: unknown }).getSession = sessionStub(() => ({
      user: { id: user(as) },
      session: {
        id: `s-widgets-${run}`,
        activeOrganizationId: org,
        activeWorkspaceId: workspaceId,
      },
    }))
  })

  after(async () => {
    ;(auth.api as { getSession: unknown }).getSession = getSession
    await prisma.workspace.deleteMany({ where: { organizationId: org } })
    await prisma.member.deleteMany({ where: { organizationId: org } })
    await prisma.organization.deleteMany({ where: { id: org } })
    await prisma.user.deleteMany({ where: { id: { in: people.map(user) } } })
  })

  test('its page and screenshot, from the sandbox host, under the widget rules', async () => {
    const opened = await view(ids.thread!, [ids.page!, ids.shot!])
    assert.equal(opened.status, 200)
    const page = await fetchPage(opened.body.urls[ids.page!])
    assert.equal(page.status, 200)
    assert.equal(await page.text(), PAGE)
    assert.match(page.headers.get('content-type')!, /^text\/html/)
    const csp = page.headers.get('content-security-policy')!
    assert.match(csp, /^sandbox allow-scripts allow-forms;/)
    assert.match(csp, /connect-src data: blob:/)
    assert.match(csp, /frame-ancestors /)
    assert.doesNotMatch(csp, /allow-same-origin/)
    const shot = await fetchPage(opened.body.urls[ids.shot!])
    assert.equal(shot.status, 200)
    assert.equal(shot.headers.get('content-type'), 'image/jpeg')
    assert.equal(shot.headers.get('content-security-policy'), null)
  })

  test('a private thread’s widgets only for who started it', async () => {
    assert.equal((await view(ids.thread!, [ids.page!], 'bob')).status, 404)
    await db.session.update({ where: { id: ids.thread! }, data: { private: false } })
    try {
      assert.equal((await view(ids.thread!, [ids.page!], 'bob')).status, 200)
    } finally {
      await db.session.update({ where: { id: ids.thread! }, data: { private: true } })
    }
  })

  test('only the thread’s own widget files, once sent', async () => {
    // Another thread's page, a file of another kind, one still uploading.
    assert.equal((await view(ids.thread!, [ids.elsewhere!])).status, 404)
    assert.equal((await view(ids.thread!, [ids.pdf!])).status, 404)
    assert.equal((await view(ids.thread!, [ids.pending!])).status, 404)
    // A signed address for a file of another kind still serves nothing.
    const { token } = widgetToken({ organizationId: org, workspaceId }, ids.pdf!)
    assert.equal((await fetchPage(`https://x/w/${token}`)).status, 404)
  })

  test('nowhere but the sandbox host', async (t) => {
    if (designHost === new URL(env.API_URL).host) return t.skip('one host in this setup')
    const opened = await view(ids.thread!, [ids.page!])
    const page = await fetchPage(opened.body.urls[ids.page!], new URL(env.API_URL).host)
    assert.equal(page.status, 404)
  })
})
