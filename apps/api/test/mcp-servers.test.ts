import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, test } from 'node:test'

// The MCP client reads the API's config: enough of it for a local Brigade.
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'x'.repeat(32)
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
const { idTokenEmail, inspectMcp, listMcpTools, callMcpTool, nameFromHost, privateAddress } =
  await import('../src/connectors/mcp.js')
const { inRegion, mcpAppKey, serverOf, toolPrefix } = await import('../src/mcp-servers.js')
const { mcpToolName } = await import('../src/connectors/index.js')
const { notionAccountName } = await import('../src/connectors/notion.js')
const { linearAccountName } = await import('../src/connectors/linear.js')
const { mixpanel, mixpanelAccountName } = await import('../src/connectors/mixpanel.js')
const { resendAccountName } = await import('../src/connectors/resend.js')
const { replicateAccountName } = await import('../src/connectors/replicate.js')
const { openrouterAccountName } = await import('../src/connectors/openrouter.js')
const { posthog, posthogAccountName } = await import('../src/connectors/posthog.js')
const { dataforseoAccountName, dataforseoTarget } = await import('../src/connectors/dataforseo.js')
const { ahrefs } = await import('../src/connectors/ahrefs.js')
const { revenuecat, revenuecatAccountId, revenuecatAccountName } =
  await import('../src/connectors/revenuecat.js')
const { keyReconnectRefusal } = await import('../src/routes/connections.js')
const { mcpOutput } = await import('../src/connectors/mcp-output.js')

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void
const servers: ReturnType<typeof createServer>[] = []
after(() => servers.forEach((s) => s.close()))

/** A local HTTP server for one test; returns its origin. */
async function serve(handler: Handler) {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => handler(req, res, body))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const json = (res: ServerResponse, status: number, value: unknown, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(value))
}

const TOOLS = [
  { name: 'search', description: 'Search the notes', annotations: { readOnlyHint: true } },
  { name: 'save', description: 'Save a note' },
]

/** Answers a JSON-RPC request as a small MCP server would. */
function answer(message: { id?: number; method: string; params?: { name?: string } }) {
  if (message.method === 'initialize')
    return {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'notes', title: 'Team Notes' },
      instructions: 'Notes the team keeps.\nMore.',
    }
  if (message.method === 'tools/list') return { tools: TOOLS }
  if (message.method === 'tools/call')
    return { content: [{ type: 'text', text: `called ${message.params?.name}` }] }
  return {}
}

test('local, private and link-local addresses are not public', () => {
  for (const host of [
    'localhost',
    'api.localhost',
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '[::1]',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    'metadata.google.internal',
  ])
    assert.equal(privateAddress(host), true, host)
  for (const host of ['mcp.nevo.md', '8.8.8.8', '172.32.0.1', '2606:4700::1111'])
    assert.equal(privateAddress(host), false, host)
})

test('a server gets a readable name from its host', () => {
  assert.equal(nameFromHost('mcp.nevo.md'), 'Nevo')
  assert.equal(nameFromHost('mcp.cloudflare.com'), 'Cloudflare')
  assert.equal(nameFromHost('api.acme-tools.com'), 'Acme Tools')
  assert.equal(nameFromHost('localhost'), 'Localhost')
  assert.equal(nameFromHost('bigquery.googleapis.com'), 'Google Bigquery')
  assert.equal(nameFromHost('127.0.0.1'), '127.0.0.1')
})

test("tool prefixes stay apart from other Apps' and the built-in kinds", () => {
  assert.equal(toolPrefix("Nevo's Brain", []), 'nevo_s_brain')
  assert.equal(toolPrefix('Notes', ['notes']), 'notes_2')
  assert.equal(toolPrefix('Notes', ['notes', 'notes_2']), 'notes_3')
  assert.equal(toolPrefix('Cloudflare', []), 'cloudflare_2')
  assert.equal(toolPrefix('!!!', []), 'mcp')
})

test('a tool already named for its server keeps one prefix', () => {
  assert.equal(mcpToolName('notion', 'notion-search'), 'notion_search')
  assert.equal(mcpToolName('notion', 'search'), 'notion_search')
  assert.equal(mcpToolName('cloudflare', 'execute'), 'cloudflare_execute')
})

test('a Notion account shows as its workspace, else its email', () => {
  const user = { type: 'person', name: 'Ada', email: 'ada@acme.com' }
  assert.equal(notionAccountName({ workspace: { name: 'Acme' }, user }), 'Acme')
  assert.equal(notionAccountName({ workspace: {}, user }), 'ada@acme.com')
  assert.equal(notionAccountName({}), null)
})

test("a Linear account shows as its workspace's name", () => {
  const workspace = { id: 'w1', name: 'Unicorn Factory', url: 'https://linear.app/unicorn' }
  assert.equal(linearAccountName(workspace), 'Unicorn Factory')
  assert.equal(linearAccountName({}), null)
})

test('a Mixpanel account shows as its organizations', () => {
  // List-Organizations' reply, as a real account gave it.
  const one = { result: [{ id: 2509503, name: 'Chaindesk', role: 'owner' }] }
  assert.equal(mixpanelAccountName(one), 'Chaindesk')
  const two = {
    result: [
      { id: 1, name: 'Acme' },
      { id: 2, name: 'Beta' },
    ],
  }
  assert.equal(mixpanelAccountName(two), 'Acme +1')
  assert.equal(mixpanelAccountName({ result: [] }), null)
  assert.equal(mixpanelAccountName({}), null)
})

test('a Resend account shows as its domains', () => {
  // list-domains' reply: a text block per domain after a count, as Resend's server sends it.
  const domain = (name: string) => ({
    type: 'text',
    text: `Name: ${name}\nID: 4dd369bc-aa82-4ff3-97de-514ae3000ee0\nStatus: verified\nRegion: us-east-1\nSending: enabled\nReceiving: disabled\nOpen Tracking: false\nClick Tracking: false\nCreated at: 2026-01-12 10:00:00.000000+00`,
  })
  const one = mcpOutput({
    content: [{ type: 'text', text: 'Found 1 domain:' }, domain('lovarank.com')],
  })
  assert.equal(resendAccountName(one.output), 'lovarank.com')
  const two = mcpOutput({
    content: [
      { type: 'text', text: 'Found 2 domains:' },
      domain('acme.com'),
      domain('mail.acme.com'),
    ],
  })
  assert.equal(resendAccountName(two.output), 'acme.com +1')
  const none = mcpOutput({ content: [{ type: 'text', text: 'No domains found.' }] })
  assert.equal(resendAccountName(none.output), null)
  assert.equal(resendAccountName({}), null)
})

test('a Replicate account shows as its username', () => {
  // get_account's reply: Replicate's GET /v1/account as JSON text, which mcpOutput parses.
  const user = mcpOutput({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          type: 'user',
          username: 'zeke',
          name: 'Zeke Sikelianos',
          avatar_url: 'https://github.com/zeke.png',
          github_url: 'https://github.com/zeke',
        }),
      },
    ],
  })
  assert.equal(replicateAccountName(user.output), 'zeke')
  const org = mcpOutput({
    content: [
      { type: 'text', text: '{"type":"organization","username":"acme","name":"Acme Corp, Inc."}' },
    ],
  })
  assert.equal(replicateAccountName(org.output), 'acme')
  assert.equal(replicateAccountName({}), null)
  assert.equal(replicateAccountName(null), null)
})

test('an OpenRouter account shows as personal or an organization’s', () => {
  // GET /api/v1/key with the key OpenRouter's MCP sign-in gave (ids changed).
  const personal = {
    data: {
      label: 'sk-or-v1-123...abc',
      is_management_key: false,
      is_provisioning_key: false,
      limit: 10,
      limit_remaining: 10,
      usage: 0,
      is_free_tier: true,
      expires_at: '2026-10-26T16:07:25.290Z',
      creator_user_id: 'user_2abcdefghijklmnopqrstuvwxyz',
      organization_id: null,
      workspace_id: 'effe5c63-0000-0000-0000-85747179a8a1',
      allowed_data_regions: ['global'],
    },
  }
  assert.equal(openrouterAccountName(personal), 'Personal account')
  const organization = { data: { ...personal.data, organization_id: 'org_2abcdefghijklmnop' } }
  assert.equal(openrouterAccountName(organization), 'Organization account')
  assert.equal(openrouterAccountName({ error: { message: 'Invalid API key', code: 401 } }), null)
  assert.equal(openrouterAccountName(null), null)
})

test('PostHog: each tool on its own, in the chosen areas', () => {
  const server = posthog.mcp!
  // Without mode=tools PostHog gives an unknown client one exec tool, all reads and writes.
  const url = new URL(server.url)
  assert.equal(url.searchParams.get('mode'), 'tools')
  assert.ok(url.searchParams.get('features')!.split(',').includes('flags'))
  assert.equal(server.tools['execute-sql']?.write, false)
  assert.equal(server.tools['create-feature-flag']?.write, true)
  assert.equal(server.tools['switch-project']?.write, false)
  assert.equal(server.account!.name, posthogAccountName)
})

test('a PostHog account shows as its organizations', () => {
  // organizations-get's reply, as a real account gave it (id changed): TOON, not JSON.
  const one =
    '[1]{id,name,slug,membership_level}:\n  019f0000-0000-0000-0000-4f3fc111640d,NoCo AI,noco-ai,15'
  assert.equal(posthogAccountName(one), 'NoCo AI')
  const two =
    '[2]{id,name,slug,membership_level}:\n  1,"Acme, Inc.",acme,15\n  2,"Beta \\"B\\"",beta,1'
  assert.equal(posthogAccountName(two), 'Acme, Inc. +1')
  assert.equal(posthogAccountName('[1]{id,name}:\n  1,"Beta \\"B\\""'), 'Beta "B"')
  assert.equal(posthogAccountName([{ id: '1', name: 'Acme' }]), 'Acme')
  assert.equal(posthogAccountName('[0]{id,name,slug,membership_level}:'), null)
  assert.equal(posthogAccountName('Failed to get organizations'), null)
})

test('a DataForSEO account shows as its login', () => {
  // GET /v3/appendix/user_data's reply, trimmed (its money, rates and price are long).
  const reply = {
    version: '0.1.20250526',
    status_code: 20000,
    status_message: 'Ok.',
    cost: 0,
    tasks_count: 1,
    tasks_error: 0,
    tasks: [
      {
        id: '10241900-0000-0000-0000-000000000000',
        status_code: 20000,
        status_message: 'Ok.',
        cost: 0,
        result_count: 1,
        path: ['v3', 'appendix', 'user_data'],
        data: { api: 'appendix', function: 'user_data' },
        result: [{ login: 'seo@acme.com', timezone: 'UTC', money: { total: 50, balance: 49.2 } }],
      },
    ],
  }
  assert.equal(dataforseoAccountName(reply), 'seo@acme.com')
  assert.equal(
    dataforseoAccountName({ status_code: 40100, status_message: 'Not authorized.', tasks: null }),
    null,
  )
  assert.equal(dataforseoAccountName(null), null)
})

test('a DataForSEO request shows its method and route', () => {
  assert.equal(
    dataforseoTarget('api_request', {
      method: 'POST',
      path: '/v3/serp/google/organic/live/regular',
      data: [{ keyword: 'crm', location_code: 2840 }],
    }),
    'POST /v3/serp/google/organic/live/regular [{"keyword":"crm","location_code":2840}]',
  )
  assert.equal(
    dataforseoTarget('api_request', {
      method: 'GET',
      url: 'https://api.dataforseo.com/v3/appendix/user_data',
    }),
    'GET https://api.dataforseo.com/v3/appendix/user_data',
  )
  assert.equal(dataforseoTarget('docs_search', { url: '/v3/serp/' }), null)
})

test('Ahrefs tools that change something are writes, as its server marks them', () => {
  // Its server marks every other tool readOnlyHint, even those that spend API units.
  const tools = Object.entries(ahrefs.mcp!.tools)
  assert.equal(tools.length, 157)
  for (const [name, tool] of tools)
    assert.equal(
      tool.write,
      /-(create|update|delete|add)$|^management-update-project$/.test(name),
      name,
    )
})

test("a RevenueCat account shows as its key's project", () => {
  // list-projects' answer to a project's key, as RevenueCat's server gave it.
  const one = {
    object: 'list',
    items: [
      {
        object: 'project',
        id: 'proj2220e338',
        name: 'NoCo AI',
        created_at: '2026-06-14T07:33:34.157Z',
        icon_url: 'https://www.appatar.io/com.nocontactai/small?store=app_store',
        icon_url_large: 'https://www.appatar.io/com.nocontactai/large?store=app_store',
      },
    ],
    next_page: null,
    url: 'https://api.revenuecat.com/v2/projects',
  }
  assert.equal(revenuecatAccountName(one), 'NoCo AI')
  assert.equal(revenuecatAccountId(one), 'proj2220e338')
  const two = { ...one, items: [...one.items, { object: 'project', id: 'proj9', name: 'Talkie' }] }
  assert.equal(revenuecatAccountName(two), 'NoCo AI +1')
  assert.equal(revenuecatAccountName({ items: [] }), null)
  assert.equal(revenuecatAccountName('Unauthorized'), null)
  assert.equal(revenuecatAccountName(null), null)
})

test("a key reconnects only its own project's account, by the project's id", () => {
  // Two projects may both be called Production: their ids tell them apart.
  const projects = (...items: { id: string; name: string }[]) => ({
    object: 'list',
    items: items.map((p) => ({ object: 'project', ...p })),
  })
  const a = projects({ id: 'projA1', name: 'Production' })
  const b = projects({ id: 'projB2', name: 'Production' })
  assert.equal(revenuecatAccountName(a), revenuecatAccountName(b))
  assert.equal(revenuecatAccountId(a), 'projA1')
  assert.equal(revenuecatAccountId(b), 'projB2')
  assert.equal(
    revenuecatAccountId(projects({ id: 'projZ', name: 'Z' }, { id: 'projA', name: 'A' })),
    'projA,projZ',
  )
  assert.equal(revenuecatAccountId({ items: [] }), null)
  // A list with more pages names only some of the projects: no identity to renew an account by.
  assert.equal(
    revenuecatAccountId({
      ...projects({ id: 'projA1', name: 'A' }),
      next_page: '/v2/projects?starting_after=projA1',
    }),
    null,
  )
  assert.equal(revenuecatAccountId('Unauthorized'), null)
  // connection-a is Project A's row: a key reaching it (same) may reconnect it, no other may.
  assert.equal(
    keyReconnectRefusal('RevenueCat', 'connection-a', 'connection-a', 'Production'),
    null,
  )
  assert.match(
    keyReconnectRefusal('RevenueCat', 'connection-a', undefined, 'Production')!,
    /another RevenueCat account \(Production\)/,
  )
  assert.ok(keyReconnectRefusal('RevenueCat', 'connection-a', 'connection-b', 'Production'))
})

test('RevenueCat signs in with its OAuth or a key, and its tools that change something are writes', () => {
  // Its OAuth, and the keys accounts were connected with before it.
  assert.equal(revenuecat.auth, 'mcp')
  assert.equal(revenuecat.mcp!.auth, undefined)
  assert.equal(revenuecat.mcp!.keys, true)
  const tools = Object.entries(revenuecat.mcp!.tools)
  assert.equal(tools.length, 129)
  const reads = /^(get|list|validate|preview|render)-/
  for (const [name, tool] of tools) assert.equal(tool.write, !reads.test(name), name)
})

test("a Mixpanel account keeps its region's server", async () => {
  const server = mixpanel.mcp!
  assert.equal(inRegion(server, { id: 'eu' }).url, 'https://mcp-eu.mixpanel.com/mcp')
  assert.equal(inRegion(server, {}).url, 'https://mcp.mixpanel.com/mcp')
  assert.throws(() => inRegion(server, { id: 'mars' }))
  // An account's server, as its tools are called: the URL it kept, never one it did not.
  const db = {} as never
  const eu = await serverOf(db, {
    kind: 'mixpanel',
    appId: 'a',
    mcpUrl: 'https://mcp-eu.mixpanel.com/mcp',
  })
  assert.equal(eu?.server.url, 'https://mcp-eu.mixpanel.com/mcp')
  const odd = await serverOf(db, {
    kind: 'mixpanel',
    appId: 'a',
    mcpUrl: 'https://evil.example/mcp',
  })
  assert.equal(odd?.server.url, 'https://mcp.mixpanel.com/mcp')
  // An App with one server ignores regions altogether.
  assert.equal(
    inRegion({ url: 'https://mcp.linear.app/mcp', tools: {} }, { id: 'eu' }).url,
    'https://mcp.linear.app/mcp',
  )
})

test('one App per server, however its URL was typed', () => {
  assert.equal(mcpAppKey('https://mcp.nevo.md/mcp'), mcpAppKey(' https://mcp.nevo.md/mcp/ '))
  assert.equal(mcpAppKey('https://mcp.nevo.md/mcp'), mcpAppKey('https://MCP.nevo.md/mcp#x'))
  assert.notEqual(mcpAppKey('https://mcp.nevo.md/mcp'), mcpAppKey('https://mcp.nevo.md/sse'))
})

test("an ID token's email names the account", () => {
  const token = (claims: object) =>
    `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`
  assert.equal(idTokenEmail(token({ email: 'ada@example.com' })), 'ada@example.com')
  assert.equal(idTokenEmail(token({ sub: '1' })), null)
  assert.equal(idTokenEmail('not a token'), null)
  assert.equal(idTokenEmail(undefined), null)
})

test('a server that needs no sign-in: its name, description and tools', async () => {
  const origin = await serve((req, res, body) => {
    if (req.method !== 'POST') return json(res, 405, {})
    const message = JSON.parse(body)
    if (message.id === undefined) return json(res, 202, {})
    json(res, 200, { jsonrpc: '2.0', id: message.id, result: answer(message) })
  })
  const found = await inspectMcp(`${origin}/mcp`)
  assert.equal(found.signIn, 'none')
  assert.equal(found.transport, 'streamable')
  assert.equal(found.name, 'Team Notes')
  assert.equal(found.description, 'Notes the team keeps.')
  assert.deepEqual(
    found.tools?.map((t) => [t.name, t.write]),
    [
      ['search', false],
      ['save', true],
    ],
  )
})

test("a server with OAuth that registers clients: the provider's sign-in", async () => {
  const origin = await serve((req, res) => {
    const base = `http://${req.headers.host}`
    if (req.url === '/.well-known/oauth-protected-resource/mcp')
      return json(res, 200, {
        resource: `${base}/mcp`,
        resource_name: "Nevo's Brain",
        authorization_servers: [`${base}/auth`],
      })
    if (req.url === '/.well-known/oauth-authorization-server/auth')
      return json(res, 200, {
        issuer: `${base}/auth`,
        authorization_endpoint: `${base}/auth/authorize`,
        token_endpoint: `${base}/auth/token`,
        registration_endpoint: `${base}/auth/register`,
      })
    json(
      res,
      401,
      { error: 'unauthorized' },
      {
        'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
      },
    )
  })
  const found = await inspectMcp(`${origin}/mcp`)
  assert.equal(found.signIn, 'oauth')
  assert.equal(found.name, "Nevo's Brain")
  assert.equal(found.tools, null)
})

test('a server with OAuth that registers no clients: the member gives one', async () => {
  const origin = await serve((req, res) => {
    const base = `http://${req.headers.host}`
    if (req.url === '/.well-known/oauth-protected-resource')
      return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] })
    if (req.url === '/.well-known/oauth-authorization-server')
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
      })
    if (req.url?.startsWith('/.well-known')) return json(res, 404, {})
    json(res, 401, {}, { 'www-authenticate': 'Bearer' })
  })
  assert.equal((await inspectMcp(`${origin}/mcp`)).signIn, 'oauth_client')
})

test('a server that lists its tools to anyone but signs in to call them: OAuth', async () => {
  // As Google's: initialize and tools/list answer, tools/call wants a token.
  const origin = await serve((req, res, body) => {
    const base = `http://${req.headers.host}`
    if (req.url === '/.well-known/oauth-protected-resource/mcp')
      return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] })
    if (req.url === '/.well-known/oauth-authorization-server')
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
      })
    if (req.method !== 'POST') return json(res, 404, {})
    const message = JSON.parse(body)
    if (message.id === undefined) return json(res, 202, {})
    json(res, 200, { jsonrpc: '2.0', id: message.id, result: answer(message) })
  })
  const found = await inspectMcp(`${origin}/mcp`)
  assert.equal(found.signIn, 'oauth_client')
  assert.deepEqual(
    found.tools?.map((t) => t.name),
    ['search', 'save'],
  )
})

test('a server that refuses without OAuth metadata: a key', async () => {
  const origin = await serve((req, res) => {
    if (req.url?.startsWith('/.well-known')) return json(res, 404, {})
    json(res, 401, { error: 'missing api key' })
  })
  assert.equal((await inspectMcp(`${origin}/mcp`)).signIn, 'api_key')
})

test('the older HTTP+SSE transport: found, listed and called', async () => {
  let stream: ServerResponse | undefined
  const origin = await serve((req, res, body) => {
    if (req.method === 'GET' && req.url === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: endpoint\ndata: /messages?session=1\n\n')
      stream = res
      return
    }
    if (req.method === 'POST' && req.url === '/messages?session=1') {
      const message = JSON.parse(body)
      res.writeHead(202).end()
      if (message.id !== undefined)
        stream?.write(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: answer(message) })}\n\n`,
        )
      return
    }
    json(res, 405, {})
  })
  const found = await inspectMcp(`${origin}/sse`)
  assert.equal(found.transport, 'sse')
  assert.equal(found.signIn, 'none')
  assert.equal(found.tools?.length, 2)
  const server = { url: `${origin}/sse`, transport: 'sse' as const }
  const plain = (url: string, init?: RequestInit) => fetch(url, init)
  assert.deepEqual(
    (await listMcpTools(plain, server)).map((t) => t.name),
    ['search', 'save'],
  )
  assert.equal(await callMcpTool(plain, server, 'save', { text: 'hi' }), 'called save')
})

test('an answer sent with an error status still counts', async () => {
  // As Google's: tools/list comes back as a 403 whose body is the JSON-RPC answer.
  const origin = await serve((_req, res, body) => {
    const message = JSON.parse(body)
    if (message.id === undefined) return json(res, 202, {})
    json(
      res,
      message.method === 'initialize' ? 200 : 403,
      { jsonrpc: '2.0', id: message.id, result: answer(message) },
      { 'www-authenticate': 'Bearer error="insufficient_scope"' },
    )
  })
  const server = { url: `${origin}/mcp`, transport: 'streamable' as const }
  const plain = (url: string, init?: RequestInit) => fetch(url, init)
  assert.deepEqual(
    (await listMcpTools(plain, server)).map((t) => t.name),
    ['search', 'save'],
  )
})

test('a refusal with no answer says why', async () => {
  const origin = await serve((_req, res) =>
    json(
      res,
      403,
      { error: 'denied' },
      { 'www-authenticate': 'Bearer error="insufficient_scope"' },
    ),
  )
  const plain = (url: string, init?: RequestInit) => fetch(url, init)
  await assert.rejects(
    listMcpTools(plain, { url: `${origin}/mcp`, transport: 'streamable' }),
    /403 \(error="insufficient_scope"\)/,
  )
})

test('a page that is not an MCP server is not taken for one', async () => {
  const origin = await serve((_req, res) => {
    res.writeHead(404, { 'content-type': 'text/html' })
    res.end('<h1>Not found</h1>')
  })
  await assert.rejects(inspectMcp(`${origin}/`), /does not answer as an MCP server/)
})

/** A fetch playing a Streamable HTTP server whose tool answers with `result`, in chunks of `size` bytes. */
const streaming =
  (result: unknown, size: number, eol = '\n') =>
  async (_url: string, init: RequestInit = {}) => {
    const message = JSON.parse(init.body as string)
    if (message.id === undefined) return new Response(null, { status: 202 })
    const reply = message.method === 'tools/call' ? result : answer(message)
    // The answer's JSON over two data lines, as the format allows, after a comment.
    const text = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: reply })
    const at = text.indexOf(',') + 1
    const bytes = new TextEncoder().encode(
      [': hello', '', 'event: message', `data: ${text.slice(0, at)}`, `data: ${text.slice(at)}`]
        .concat('', '')
        .join(eol),
    )
    let from = 0
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (from >= bytes.length) return controller.close()
          controller.enqueue(bytes.slice(from, (from += size)))
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  }

test('an event stream reads the same however it is cut into chunks', async () => {
  const value = { text: 'é — 日本語\n\r\n\n"quoted"' }
  for (const eol of ['\n', '\r\n'])
    for (const size of [1, 2, 3, 7, 10_000])
      assert.deepEqual(
        await callMcpTool(
          streaming({ structuredContent: value }, size, eol),
          { url: 'https://mcp.example.com/mcp' },
          'search',
          {},
        ),
        value,
        `${JSON.stringify(eol)} in chunks of ${size}`,
      )
})

test('an answer of megabytes in small chunks takes time in line with its size', async () => {
  // Two listings of 2.3 MB from DataForSEO took a hub 30 seconds of CPU each, which reset it.
  const value = { items: Array.from({ length: 3_000 }, (_, i) => ({ i, text: 'é'.repeat(900) })) }
  const before = process.cpuUsage()
  const output = await callMcpTool(
    streaming({ structuredContent: value }, 1024),
    { url: 'https://mcp.example.com/mcp' },
    'search',
    {},
  )
  const { user, system } = process.cpuUsage(before)
  assert.deepEqual(output, value)
  // Well under a second read once; searched again whole at each chunk, over ten.
  assert.ok((user + system) / 1e6 < 4, `${(user + system) / 1e6} s of CPU`)
})
