import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import { sessionStub } from './session-stub.js'

// An app's public link (src/public-tools.ts, docs/apps.md): a member shares an app and picks the
// reads anyone with its link may make; the link's page then works live, without a session, as
// that member, and nothing else. Through the API's own routes, against the API's development
// database (apps/api/.env), in an organization of its own removed at the end; skipped when none
// answers. The account is an MCP server of the test's own: `search` reads, `add_note` writes.
const envFile = new URL('../.env', import.meta.url)
if (!process.env.DATABASE_URL && existsSync(envFile))
  process.env.DATABASE_URL = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL || undefined
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
process.env.BUCKET_DIR = mkdtempSync(join(tmpdir(), 'public-tools-'))

const { prisma, scoped } = await import('../src/db.js')
const database = await Promise.race([
  prisma.$queryRaw`select "appOperations" from "LibraryShare" limit 1`.then(() => true),
  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
]).catch(() => false)

const { Hono } = await import('hono')
const { HTTPException } = await import('hono/http-exception')
const { auth } = await import('../src/auth.js')
const { env } = await import('../src/config.js')
const { sharedDesignFiles } = await import('../src/designs.js')
const library = await import('../src/library.js')
const { library: libraryRoutes } = await import('../src/routes/library.js')
const { shared: sharedRoutes } = await import('../src/routes/shared.js')
const { tools: toolRoutes } = await import('../src/routes/tools.js')
const { PUBLIC_CALLS_PER_MINUTE, sharedAppFiles } = await import('../src/public-tools.js')
const { callToolOperation } = await import('../src/tools.js')

const app = new Hono()
app.route('/api/library', libraryRoutes)
app.route('/api/apps', toolRoutes)
app.route('/api/shared', sharedRoutes)
app.route('/s', sharedAppFiles)
app.route('/s', sharedDesignFiles)
app.onError((error, c) =>
  error instanceof HTTPException
    ? (error.res ?? c.json({ error: error.message }, error.status))
    : c.json({ error: String(error) }, 500),
)

const designHost = new URL(env.DESIGN_URL).host
const run = randomUUID().slice(0, 8)
const org = `org-pubapps-${run}`
const people = ['ada', 'bob', 'vic'] as const
type Person = (typeof people)[number]
const roles: Record<Person, string> = { ada: 'admin', bob: 'member', vic: 'viewer' }
const member = (p: Person) => `m-pubapps-${p}-${run}`
const user = (p: Person) => `u-pubapps-${p}-${run}`
let as: Person = 'ada'
const getSession = auth.api.getSession

type Reply = { status: number; body: Record<string, any>; text: string }
const request = async (
  path: string,
  init: { method?: string; body?: unknown; as?: Person; headers?: Record<string, string> } = {},
): Promise<Reply> => {
  as = init.as ?? 'ada'
  const response = await app.request(path, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: { 'content-type': 'application/json', ...init.headers },
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  let body: Record<string, any> = {}
  try {
    body = text ? (JSON.parse(text) as Record<string, any>) : {}
  } catch {
    // A page, not JSON.
  }
  return { status: response.status, body, text }
}
/** What the app's page asks through the public page, from a visitor at `ip`. No session. */
const visit = (token: string, what: string, body: unknown, ip = '203.0.113.1') =>
  request(`/api/shared/${token}/app/${what}`, { body, headers: { 'cf-connecting-ip': ip } })
const page = (url: string) => app.request(new URL(url).pathname, { headers: { host: designHost } })
const tokenOf = (url: string) => url.split('/s/')[1]!

const TOOL = 'Launch/tracker.webapp'

describe('public links to apps', { skip: !database && 'no database answers' }, () => {
  let db: ReturnType<typeof scoped>
  let scope: { organizationId: string; workspaceId: string }
  let workspaceId: string
  let connection: string
  let entry: string
  let flagBefore: { workspaceIds: string[] } | null
  const notes: string[] = []
  const searches: string[] = []
  const encode = (text: string) => new TextEncoder().encode(text)
  const save = (path: string, text: string) =>
    library.saveLibraryFile(
      db,
      scope,
      { type: 'member', id: member('ada') },
      {
        path,
        bytes: encode(text),
      },
    )

  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      const message = JSON.parse(body || '{}') as {
        id?: number
        method: string
        params?: { name?: string; arguments?: { q?: string; text?: string } }
      }
      if (message.id === undefined) return res.writeHead(202).end()
      const text = (t: string) => ({ content: [{ type: 'text', text: t }] })
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'notes' },
            }
          : message.method === 'tools/list'
            ? {
                tools: [
                  {
                    name: 'search',
                    description: 'Search notes',
                    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
                    annotations: { readOnlyHint: true },
                  },
                  {
                    name: 'count',
                    description: 'Count notes',
                    inputSchema: { type: 'object', properties: {} },
                    annotations: { readOnlyHint: true },
                  },
                  {
                    name: 'add_note',
                    description: 'Add a note',
                    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
                  },
                ],
              }
            : message.method === 'tools/call' && message.params?.name === 'search'
              ? (searches.push(message.params.arguments?.q ?? ''), text(`found ${notes.length}`))
              : message.method === 'tools/call' && message.params?.name === 'count'
                ? text(String(notes.length))
                : message.method === 'tools/call' && message.params?.name === 'add_note'
                  ? (notes.push(message.params.arguments?.text ?? ''), text('added'))
                  : {}
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    })
  })

  /** The app's link as a member sees it, and turning it on with these reads. */
  const options = () => request(`/api/library/${entry}/share/app`)
  const share = async (_reads?: string[], who: Person = 'ada') => {
    const { body } = await options()
    return request(`/api/library/${entry}/share`, {
      as: who,
      body: { app: { revision: body.revision } },
    })
  }
  const tokenNow = async () =>
    tokenOf((await request(`/api/library/${entry}/share`)).body.share.url)
  /**
   * A new link (off, then on again), whose minute is whole: the audit log, which counts its calls,
   * is append-only.
   */
  const relink = async () => {
    await request(`/api/library/${entry}/share`, { method: 'DELETE' })
    const on = await share(['notes_search'])
    assert.equal(on.status, 200)
    return tokenOf(on.body.share.url)
  }

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
    await prisma.organization.create({ data: { id: org, name: 'Public apps', slug: org } })
    for (const p of people) {
      await prisma.user.create({
        data: { id: user(p), name: p, email: `${user(p)}@example.com` },
      })
      await prisma.member.create({
        data: { id: member(p), organizationId: org, userId: user(p), role: roles[p] },
      })
    }
    workspaceId = (await prisma.workspace.create({ data: { organizationId: org, name: 'Acme' } }))
      .id
    scope = { organizationId: org, workspaceId }
    db = scoped(scope)
    flagBefore = await prisma.featureFlag.findUnique({
      where: { key: 'apps' },
      select: { workspaceIds: true },
    })
    await prisma.featureFlag.upsert({
      where: { key: 'apps' },
      create: { key: 'apps', workspaceIds: [workspaceId], note: 'public-tools.test' },
      update: { workspaceIds: [...(flagBefore?.workspaceIds ?? []), workspaceId] },
    })
    const notesApp = await db.app.create({
      data: {
        key: `notes-${run}`,
        createdByMemberId: member('ada'),
        mcp: { url, transport: 'streamable', auth: 'none', prefix: 'notes' },
      },
    } as never)
    connection = (
      await db.connection.create({
        data: {
          appId: notesApp.id,
          kind: 'mcp',
          label: 'Team notes',
          createdByMemberId: member('ada'),
        },
      } as never)
    ).id
    entry = (
      await save(
        `${TOOL}/index.html`,
        '<!doctype html><html><head><title>Tracker</title></head><body><script src="app.js"></script></body></html>',
      )
    ).id
    await save(`${TOOL}/app.js`, 'console.log(1)')
    await save(
      `${TOOL}/app.json`,
      JSON.stringify({
        title: 'Launch tracker',
        reads: ['Launch/data'],
        apps: [
          {
            kind: 'notes',
            access: 'read_write',
            operations: ['notes_search', 'notes_count', 'notes_add_note'],
            queries: {
              search: { operation: 'notes_search', input: { q: '{{q:word}}' } },
              all: { operation: 'notes_search', input: {} },
              add: { operation: 'notes_add_note', input: { text: 'x' } },
            },
          },
        ],
      }),
    )
    await save('Launch/data/a.csv', 'day,visits\n1,10\n')
    await save('Launch/secret/b.txt', 'secret')
    ;(auth.api as { getSession: unknown }).getSession = sessionStub(() => ({
      user: { id: user(as) },
      session: {
        id: `s-pubapps-${run}`,
        activeOrganizationId: org,
        activeWorkspaceId: workspaceId,
      },
    }))
    // Attached to write too: the link still only reads.
    const attached = await request('/api/apps/accounts', {
      body: { path: TOOL, connectionId: connection, access: 'read_write' },
    })
    assert.equal(attached.status, 204)
    await db.toolState.create({
      data: {
        organizationId: org,
        workspaceId,
        toolId: entry,
        owner: 'shared',
        key: 'goal',
        value: { visits: 1000 },
      },
    } as never)
    await db.toolState.create({
      data: {
        organizationId: org,
        workspaceId,
        toolId: entry,
        owner: member('ada'),
        key: 'mine',
        value: 'private',
      },
    } as never)
  })

  after(async () => {
    ;(auth.api as { getSession: unknown }).getSession = getSession
    server.close()
    if (flagBefore)
      await prisma.featureFlag.update({
        where: { key: 'apps' },
        data: { workspaceIds: flagBefore.workspaceIds },
      })
    else await prisma.featureFlag.deleteMany({ where: { key: 'apps' } })
    await prisma.libraryShare.deleteMany({ where: { organizationId: org } })
    await prisma.toolAccount.deleteMany({ where: { organizationId: org } })
    await prisma.toolState.deleteMany({ where: { organizationId: org } })
    await prisma.connection.deleteMany({ where: { organizationId: org } })
    await prisma.app.deleteMany({ where: { organizationId: org } })
    await prisma.workspace.deleteMany({ where: { organizationId: org } })
    await prisma.libraryObjectFolder.deleteMany({ where: { organizationId: org } })
    await prisma.libraryObject.deleteMany({ where: { organizationId: org } })
    await prisma.auditEntry.deleteMany({ where: { organizationId: org } })
    await prisma.member.deleteMany({ where: { organizationId: org } })
    await prisma.organization.deleteMany({ where: { id: org } })
    await prisma.user.deleteMany({ where: { id: { in: people.map(user) } } })
  })

  test('the sharer sees the accounts it uses and picks among their reads: never a write', async () => {
    const { status, body } = await options()
    assert.equal(status, 200)
    assert.equal(body.accounts.length, 1)
    assert.equal(body.accounts[0].connectionId, connection)
    assert.equal(body.accounts[0].unavailable, null)
    // Its reads, each with how many of the app's queries run it: never a write.
    assert.deepEqual(
      Object.fromEntries(
        body.accounts[0].operations.map((o: { name: string; queries: number }) => [
          o.name,
          o.queries,
        ]),
      ),
      { notes_count: 0, notes_search: 2 },
    )
    // Nothing to pick: the link makes only the reads
    // the app's queries run, never a write nor a read without a query.
    // An older dashboard's ticked reads: refused, to reload, rather than run what was not ticked.
    const legacy = await request(`/api/library/${entry}/share`, {
      body: {
        app: {
          operations: [{ connectionId: connection, operation: 'notes_count' }],
          revision: body.revision,
        },
      },
    })
    assert.equal(legacy.status, 409)
    assert.equal(legacy.body.code, 'reload')
    assert.equal(await prisma.libraryShare.count({ where: { organizationId: org } }), 0)
    const asked = await share()
    assert.equal(asked.status, 200)
    assert.deepEqual(asked.body.share.app.operations, [
      { connectionId: connection, operation: 'notes_search' },
    ])
    assert.equal((await request(`/api/library/${entry}/share`, { method: 'DELETE' })).status, 200)
    // A stale revision is refused.
    const stale = await request(`/api/library/${entry}/share`, {
      body: { app: { revision: '0'.repeat(64) } },
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.code, 'app_changed')
    // An app's link needs the revision seen, and viewers turn nothing on.
    assert.equal((await request(`/api/library/${entry}/share`, { body: {} })).status, 400)
    assert.equal((await share(['notes_search'], 'vic')).status, 403)
    assert.equal(await prisma.libraryShare.count({ where: { organizationId: org } }), 0)
  })

  test('the link works live, as the sharer, for the reads picked only', async () => {
    const on = await share(['notes_search'])
    assert.equal(on.status, 200)
    assert.deepEqual(on.body.share.app, {
      operations: [{ connectionId: connection, operation: 'notes_search' }],
      changed: false,
    })
    const token = tokenOf(on.body.share.url)

    // What the public page reads: the app's page, its bridge's key, the accounts by reference.
    const view = await request(`/api/shared/${token}`)
    assert.equal(view.status, 200)
    assert.equal(view.body.kind, 'app')
    assert.equal(view.body.name, 'Launch tracker')
    assert.deepEqual(
      view.body.app.accounts.map((a: { ref: string; kind: string }) => [a.ref, a.kind]),
      [['account-1', 'notes']],
    )
    assert.ok(!view.text.includes(connection), "no account's id leaves")
    assert.ok(!view.text.includes(member('ada')), "nor the sharer's")

    // Its page on the sandbox host: the bridge with the link's key, no select mode.
    const html = await page(view.body.url)
    assert.equal(html.status, 200)
    const text = await html.text()
    assert.match(text, new RegExp(`data-key="${view.body.app.bridgeKey}"`))
    assert.doesNotMatch(text, /data-brigade-select/)
    assert.match(
      html.headers.get('content-security-policy') ?? '',
      new RegExp(`script-src ${env.DESIGN_URL}/s/${token}/ `),
    )
    assert.equal(html.headers.get('cache-control'), 'no-store')
    const script = await page(`${env.DESIGN_URL}/s/${token}/app.js`)
    assert.equal(script.status, 200)
    assert.equal(script.headers.get('cache-control'), 'no-store', 'never kept past the link')

    // A read picked: made, as the sharer, and in the audit log.
    const read = await visit(token, 'query', { name: 'search', params: { q: 'launch' } })
    assert.equal(read.status, 200)
    assert.equal(read.body.ok, true)
    assert.match(JSON.stringify(read.body.output), /found 0/)
    assert.deepEqual(searches, ['launch'])
    const byKind = await visit(token, 'query', { name: 'all', account: 'notes' })
    assert.equal(byKind.body.ok, true)
    const audited = await prisma.auditEntry.findMany({
      where: { organizationId: org, action: 'tool.public_call' },
      orderBy: { id: 'asc' },
    })
    assert.equal(audited.length, 2)
    assert.equal(audited[0]!.actorId, member('ada'))
    assert.equal((audited[0]!.data as { operation: string }).operation, 'notes_search')
    assert.ok(!JSON.stringify(audited[0]!.data).includes('203.0.113.1'), 'no address kept')

    // Its operations: the reads picked, with their schemas.
    const operations = await visit(token, 'operations', { account: 'account-1' })
    assert.deepEqual(
      operations.body.map((o: { name: string }) => o.name),
      ['notes_search'],
    )
  })

  test('refused: a read not picked, any write, state writes, messages, files outside its reads', async () => {
    const token = await relink()
    // A read not picked.
    const count = await visit(token, 'query', { name: 'count' })
    assert.equal(count.status, 404)
    assert.equal(count.body.code, 'no_query')
    // An operation called with an input of the page's own: never, read or not.
    for (const operation of ['notes_search', 'notes_count']) {
      const raw = await visit(token, 'call', {
        account: 'account-1',
        operation,
        input: { q: 'anything' },
      })
      assert.equal(raw.status, 403)
      assert.equal(raw.body.code, 'use_query')
    }
    // A write, not picked.
    const write = await visit(token, 'query', { name: 'add' })
    assert.equal(write.status, 403)
    assert.equal(write.body.code, 'not_allowed')
    // A write that got into the list anyway (written in the row): still refused.
    await prisma.libraryShare.updateMany({
      where: { organizationId: org },
      data: {
        appOperations: [
          { connectionId: connection, operation: 'notes_search' },
          { connectionId: connection, operation: 'notes_add_note' },
        ],
      },
    })
    const forced = await visit(token, 'query', { name: 'add' })
    assert.equal(forced.status, 403)
    assert.equal(forced.body.code, 'read_only')
    assert.deepEqual(notes, [], 'nothing written')
    await prisma.libraryShare.updateMany({
      where: { organizationId: org },
      data: { appOperations: [{ connectionId: connection, operation: 'notes_search' }] },
    })
    // A query's values: of their type, those it takes and no other.
    for (const params of [{ q: "a' OR 1=1 --" }, { q: 'a', more: 'b' }, {}]) {
      const bad = await visit(token, 'query', { name: 'search', params })
      assert.equal(bad.status, 403, JSON.stringify(params))
      assert.equal(bad.body.code, 'bad_params')
    }
    await prisma.libraryShare.updateMany({
      where: { organizationId: org },
      data: { appOperations: [{ connectionId: connection, operation: 'notes_search' }] },
    })
    // An account not picked: by another reference, or by id.
    assert.equal((await visit(token, 'query', { name: 'all', account: connection })).status, 404)

    // State: the shared keys, read; never written, and nobody's own.
    const goal = await visit(token, 'state', { op: 'get', key: 'goal' })
    assert.deepEqual(goal.body.result.value, { visits: 1000 })
    const listed = await visit(token, 'state', { op: 'list' })
    assert.deepEqual(
      listed.body.result.entries.map((e: { key: string }) => e.key),
      ['goal'],
      "never the sharer's own keys",
    )
    for (const op of ['set', 'delete'])
      assert.equal(
        (await visit(token, 'state', { op, key: 'goal', value: 1, shared: true })).status,
        400,
      )
    assert.equal(
      (await prisma.toolState.findFirst({ where: { organizationId: org, key: 'goal' } }))?.version,
      1,
    )

    // No message to a thread: there is no such route.
    assert.equal((await visit(token, 'thread', { text: 'hi' })).status, 404)
    assert.equal((await visit(token, 'messages', { text: 'hi' })).status, 404)

    // Files: only the folders its app.json reads, under the link's own address.
    const files = await visit(token, 'files', { folder: 'Launch/data' })
    assert.equal(files.status, 200)
    assert.equal(files.body.length, 1)
    assert.ok(files.body[0].url.startsWith(`${env.DESIGN_URL}/s/${token}/_library/`))
    const file = await page(files.body[0].url)
    assert.equal(file.status, 200)
    assert.equal(file.headers.get('cache-control'), 'no-store')
    assert.equal((await visit(token, 'files', { folder: 'Launch/secret' })).status, 403)
    assert.equal(
      (await page(`${env.DESIGN_URL}/s/${token}/_library/Launch/secret/b.txt`)).status,
      404,
    )
  })

  test('limits: calls a minute for each visitor and for the link', async () => {
    const token = await relink()
    const read = (ip: string) => visit(token, 'query', { name: 'all' }, ip)
    for (let i = 0; i < PUBLIC_CALLS_PER_MINUTE.visitor; i++)
      assert.equal((await read('198.51.100.1')).status, 200)
    const over = await read('198.51.100.1')
    assert.equal(over.status, 429)
    assert.equal(over.body.code, 'rate_limited')
    // Others still may, until the link's own minute is spent.
    const others = PUBLIC_CALLS_PER_MINUTE.link - PUBLIC_CALLS_PER_MINUTE.visitor
    for (let i = 0; i < others; i++)
      assert.equal((await read(`198.51.100.${10 + Math.floor(i / 10)}`)).status, 200)
    assert.equal((await read('198.51.100.99')).status, 429)
    // Calls at once never pass the link's last places together.
    const fresh = await relink()
    const burst = await Promise.all(
      Array.from({ length: PUBLIC_CALLS_PER_MINUTE.link + 10 }, (_, i) =>
        visit(fresh, 'query', { name: 'all' }, `192.0.2.${Math.floor(i / 5)}`),
      ),
    )
    assert.equal(burst.filter((r) => r.status === 200).length, PUBLIC_CALLS_PER_MINUTE.link)
  })

  test('a changed app waits until it is shared again', async () => {
    const token = await relink()
    await save(`${TOOL}/app.js`, 'console.log(2)')
    // The account itself, allowed again by a member, works in the dashboard: not yet for the link.
    assert.equal((await request('/api/apps/accounts/allow', { body: { path: TOOL } })).status, 200)
    const changed = await visit(token, 'query', { name: 'all' })
    assert.equal(changed.status, 409)
    assert.equal(changed.body.code, 'tool_changed')
    assert.equal((await request(`/api/library/${entry}/share`)).body.share.app.changed, true)
    // Nor its page, its files or its state: only the app as it was shared is served.
    const view = await request(`/api/shared/${token}`)
    assert.equal(view.status, 409)
    assert.equal(view.body.code, 'tool_changed')
    assert.equal((await page(`${env.DESIGN_URL}/s/${token}/index.html`)).status, 409)
    assert.equal((await page(`${env.DESIGN_URL}/s/${token}/app.js`)).status, 409)
    assert.equal((await visit(token, 'files', { folder: 'Launch/data' })).status, 409)
    assert.equal((await visit(token, 'state', { op: 'get', key: 'goal' })).status, 409)
    assert.equal((await share(['notes_search'])).status, 200)
    assert.equal(await tokenNow(), token, 'the same link')
    const again = await visit(token, 'query', { name: 'all' })
    assert.equal(again.body.ok, true)
  })

  test('a link whose sharer can no longer stand behind it answers as off', async () => {
    const token = await tokenNow()
    // Bob shares it again: it acts as him from then on.
    assert.equal((await share(['notes_search'], 'bob')).status, 200)
    assert.equal((await request(`/api/shared/${token}`)).status, 200)
    await prisma.member.update({ where: { id: member('bob') }, data: { role: 'viewer' } })
    try {
      assert.equal((await request(`/api/shared/${token}`)).status, 404)
      const call = await visit(token, 'query', { name: 'all' })
      assert.equal(call.status, 404)
    } finally {
      await prisma.member.update({ where: { id: member('bob') }, data: { role: 'member' } })
    }
    assert.equal((await share(['notes_search'])).status, 200)
  })

  test("a query is the app's own: a visitor gives only values of their type", async () => {
    await save(
      `${TOOL}/app.json`,
      JSON.stringify({
        title: 'Launch tracker',
        reads: ['Launch/data'],
        apps: [
          {
            kind: 'notes',
            access: 'read_write',
            operations: ['notes_search', 'notes_count', 'notes_add_note'],
            queries: {
              visits: { operation: 'notes_search', input: { q: "visits since '{{from:date}}'" } },
            },
          },
        ],
      }),
    )
    assert.equal((await request('/api/apps/accounts/allow', { body: { path: TOOL } })).status, 200)
    const offered = (await options()).body.accounts[0].operations as {
      name: string
      queries: number
    }[]
    assert.deepEqual(Object.fromEntries(offered.map((o) => [o.name, o.queries])), {
      notes_count: 0,
      notes_search: 1,
    })
    const token = await relink()
    const visits = (params: unknown) => visit(token, 'query', { name: 'visits', params })
    searches.length = 0
    const ok = await visits({ from: '2026-11-01' })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.ok, true)
    for (const params of [
      { from: "2026-11-01' OR 1=1 --" },
      { from: 'yesterday' },
      { from: '2026-11-01', q: 'SELECT email FROM persons' },
      {},
    ]) {
      const refused = await visits(params)
      assert.equal(refused.status, 403, JSON.stringify(params))
      assert.equal(refused.body.code, 'bad_params')
    }
    assert.deepEqual(
      searches,
      ["visits since '2026-11-01'"],
      "only the app's query reached the App",
    )
  })

  test('a folder its app.json starts to read is not public until it is shared again', async () => {
    const token = await relink()
    const manifest = {
      title: 'Launch tracker',
      reads: ['Launch/data'],
      apps: [
        {
          kind: 'notes',
          access: 'read_write',
          operations: ['notes_search', 'notes_count', 'notes_add_note'],
          queries: {
            search: { operation: 'notes_search', input: { q: '{{q:word}}' } },
            all: { operation: 'notes_search', input: {} },
            add: { operation: 'notes_add_note', input: { text: 'x' } },
          },
        },
      ],
    }
    await save(
      `${TOOL}/app.json`,
      JSON.stringify({ ...manifest, reads: ['Launch/data', 'Launch/secret'] }),
    )
    // Allowed again for the dashboard at once: the link still never opens the new folder.
    assert.equal((await request('/api/apps/accounts/allow', { body: { path: TOOL } })).status, 200)
    assert.equal((await visit(token, 'files', { folder: 'Launch/secret' })).status, 409)
    assert.equal(
      (await page(`${env.DESIGN_URL}/s/${token}/_library/Launch/secret/b.txt`)).status,
      409,
    )
    // Once a member shares it again, they chose it.
    assert.equal((await share(['notes_search'])).status, 200)
    assert.equal((await visit(token, 'files', { folder: 'Launch/secret' })).status, 200)
    await save(`${TOOL}/app.json`, JSON.stringify(manifest))
    assert.equal((await request('/api/apps/accounts/allow', { body: { path: TOOL } })).status, 200)
    assert.equal((await share(['notes_search'])).status, 200)
  })

  test('a call runs only on the app the link checked, not one saved since', async () => {
    // As publicCall makes it once checked: a save in between, even allowed again, is refused.
    const sharer = {
      ...scope,
      userId: user('ada'),
      memberId: member('ada'),
      role: 'admin' as const,
    }
    const call = (revision: string) =>
      callToolOperation(
        db,
        sharer as never,
        { path: TOOL, id: entry, connectionId: connection, operation: 'notes_search', input: {} },
        { readOnly: true, revision },
      )
    await assert.rejects(call('0'.repeat(64)), (error: unknown) => {
      assert.ok(error instanceof HTTPException)
      assert.equal(error.status, 409)
      return true
    })
    const { body } = await options()
    assert.equal((await call(body.revision)).ok, true)
  })

  test("a member's page runs the app's queries by name too, never one of its own", async () => {
    searches.length = 0
    const query = (body: Record<string, unknown>) =>
      request('/api/apps/query', { body: { path: TOOL, id: entry, ...body } })
    const ok = await query({ name: 'search', params: { q: 'launch' } })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.ok, true)
    assert.deepEqual(searches, ['launch'])
    const bad = await query({ name: 'search', params: { q: "a' OR 1=1" } })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'bad_params')
    const none = await query({ name: 'nope' })
    assert.equal(none.status, 404)
    assert.equal(none.body.code, 'no_query')
    // A query reads: one of a write is refused, with nothing to confirm.
    assert.equal((await query({ name: 'add' })).status, 403)
    assert.deepEqual(notes, [])
    assert.equal((await query({ name: 'all' })).status, 200)
    assert.equal(
      (
        await request('/api/apps/query', {
          as: 'vic',
          body: { path: TOOL, id: entry, name: 'all' },
        })
      ).status,
      403,
    )
  })

  test('the sharer losing their place stops its page and files too', async () => {
    const token = await relink()
    const view = await request(`/api/shared/${token}`)
    await prisma.member.update({ where: { id: member('ada') }, data: { role: 'viewer' } })
    try {
      assert.equal((await page(view.body.url)).status, 404)
      assert.equal(
        (await page(`${env.DESIGN_URL}/s/${token}/_library/Launch/data/a.csv`)).status,
        404,
      )
      assert.equal((await visit(token, 'files', { folder: 'Launch/data' })).status, 404)
    } finally {
      await prisma.member.update({ where: { id: member('ada') }, data: { role: 'admin' } })
    }
    assert.equal((await page(view.body.url)).status, 200)
  })

  test('an App asked for without naming its operations offers none to the link', async () => {
    const token = await relink()
    const manifest = {
      title: 'Launch tracker',
      reads: ['Launch/data'],
      apps: [
        {
          kind: 'notes',
          access: 'read_write',
          operations: ['notes_search', 'notes_count', 'notes_add_note'],
          queries: {
            search: { operation: 'notes_search', input: { q: '{{q:word}}' } },
            all: { operation: 'notes_search', input: {} },
            add: { operation: 'notes_add_note', input: { text: 'x' } },
          },
        },
      ],
    }
    await save(
      `${TOOL}/app.json`,
      JSON.stringify({
        ...manifest,
        apps: [{ kind: 'notes', access: 'read_write', queries: manifest.apps[0]!.queries }],
      }),
    )
    assert.equal((await request('/api/apps/accounts/allow', { body: { path: TOOL } })).status, 200)
    assert.deepEqual((await options()).body.accounts[0].operations, [])
    // Shared as it is now, the link makes no read; even with one left in its row.
    const none = await share(['notes_search'])
    assert.equal(none.status, 200)
    assert.deepEqual(none.body.share.app.operations, [])
    await prisma.libraryShare.updateMany({
      where: { organizationId: org },
      data: { appOperations: [{ connectionId: connection, operation: 'notes_search' }] },
    })
    const call = await visit(token, 'query', { name: 'all' })
    assert.equal(call.status, 403)
    assert.equal(call.body.code, 'not_allowed')
    assert.deepEqual((await visit(token, 'operations', { account: 'account-1' })).body, [])
    await save(`${TOOL}/app.json`, JSON.stringify(manifest))
    assert.equal((await request('/api/apps/accounts/allow', { body: { path: TOOL } })).status, 200)
    assert.equal((await share(['notes_search'])).status, 200)
  })

  test('turned off, it stops at once: its view, its calls, its page', async () => {
    const token = await tokenNow()
    const { body } = await request(`/api/shared/${token}`)
    assert.equal((await request(`/api/library/${entry}/share`, { method: 'DELETE' })).status, 200)
    assert.equal((await request(`/api/shared/${token}`)).status, 404)
    assert.equal((await visit(token, 'query', { name: 'all' })).status, 404)
    assert.equal((await visit(token, 'state', { op: 'get', key: 'goal' })).status, 404)
    assert.equal((await visit(token, 'files', { folder: 'Launch/data' })).status, 404)
    assert.equal((await page(body.url)).status, 404)
  })
})
