import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import { type AccountRef, type AgentEvent, endpointModel } from '@brigade/contracts'

// OpenAI-compatible endpoints (endpoint.ts): an address and an API key, checked by listing the
// endpoint's models, kept in the account's folder for the runner alone, and run by Pi under a
// provider of the account's own. Here the endpoint is a local stand-in for one (its /models and its
// streamed /chat/completions), which keeps what it was sent.

const home = await mkdtemp(join(tmpdir(), 'brigade-endpoint-'))
process.env.BRIGADE_HOME = home
process.env.BRIGADE_ACCOUNTS_DIR = join(home, 'accounts')
const { Accounts } = await import('../src/accounts.js')
const {
  ENDPOINT_FILE,
  ENDPOINT_FILE_MAX,
  fitted,
  listModels,
  privateAddress,
  readEndpoint,
  reachable,
  reachableNow,
  saveEndpoint,
} = await import('../src/endpoint.js')
const { keyId } = await import('../src/openrouter.js')
const { createPiHarness, endpointOf, loginCredentials, piModel } =
  await import('../src/harness/pi.js')
const { REDIRECTED } = await import('../src/endpoint-net.js')
const { closeRelay } = await import('../src/endpoint-relay.js')
const { readLogin, writeLogin } = await import('../src/account-backups.js')
const { EventMapper } = await import('../src/harness/events.js')
const { createLocalSandboxSession, freePort } = await import('../src/harness/local-sandbox.js')
const { loadPi } = await import('../src/pi-package.js')

const pi = await loadPi(
  process.env.PI_TEST_INSTALL_ROOT
    ? { fromPackage: false, root: process.env.PI_TEST_INSTALL_ROOT }
    : {},
)

const KEY = 'tgp_v1_0123456789abcdef'
/** File modes are POSIX: Windows has none to check (Windows CI runs this file too). */
const assertMode = async (path: string, mode: number) => {
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, mode)
}
const account = (id: string): AccountRef => ({ id, provider: 'endpoint', source: 'brigade' })
const dirOf = (id: string) => join(home, 'accounts', id)

type Sent = { url: string; method: string; auth: string | undefined; body: any }
let server: Server
let baseUrl: string
const sent: Sent[] = []
/** The key the stand-in takes: none to take any request. */
let wanted: string | undefined = KEY
/** Whether the endpoint lists its models to anyone, key or not. */
let publicModels = false
/** Whether the endpoint reads a request's body before its key. */
let bodyFirst = false
/** Whether the endpoint saw its answer cut short. */
let cut = false

const read = async (request: IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

before(async () => {
  server = createServer(async (request, response) => {
    const text = await read(request)
    const auth = request.headers.authorization
    sent.push({
      url: request.url ?? '',
      method: request.method ?? '',
      auth,
      body: text ? JSON.parse(text) : undefined,
    })
    // An endpoint that sends its callers on elsewhere: never followed.
    if (request.url?.startsWith('/v1/redir/')) {
      response.writeHead(302, { location: '/v1/models' })
      return response.end()
    }
    // An endpoint whose error quotes the key back, in two pieces.
    if (request.url === '/v1/echo-key') {
      response.writeHead(401, { 'content-type': 'application/json' })
      const said = JSON.stringify({ error: { message: `Invalid key: ${auth?.slice(7)}` } })
      const cut = said.indexOf(KEY) + 5
      response.write(said.slice(0, cut))
      return setTimeout(() => response.end(said.slice(cut)), 20)
    }
    // The same, the key written with JSON escapes (as Python's ASCII JSON writes some), and in a
    // header Pi is given.
    if (request.url === '/v1/echo-key-escaped') {
      const given = auth?.slice(7) ?? ''
      const escaped = [...given]
        .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
        .join('')
      response.writeHead(401, {
        'content-type': 'application/json',
        'x-request-id': `req-${given}`,
      })
      return response.end(`{"error": {"message": "Invalid key: ${escaped}"}}`)
    }
    // The same, deep in metadata too nested to walk: never passed on as it came.
    if (request.url === '/v1/echo-key-deep') {
      const given = auth?.slice(7) ?? ''
      const escaped = [...given]
        .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
        .join('')
      response.writeHead(401, { 'content-type': 'application/json' })
      const deep = '['.repeat(20_000) + ']'.repeat(20_000)
      return response.end(`{"error": {"message": "Invalid key: ${escaped}", "meta": ${deep}}}`)
    }
    // An error that goes on and on, a stream whose event never ends, and a streamed answer that
    // says no type at all.
    if (
      request.url === '/v1/huge-error' ||
      request.url === '/v1/endless-event' ||
      request.url === '/v1/chat/endless-untyped'
    ) {
      const sse = request.url !== '/v1/huge-error'
      response.writeHead(sse ? 200 : 500, {
        'content-type':
          request.url === '/v1/chat/endless-untyped'
            ? 'application/octet-stream'
            : sse
              ? 'text/event-stream'
              : 'application/json',
      })
      const chunk = (sse ? 'data: ' : '') + 'x'.repeat(256 * 1024)
      let sentBytes = 0
      const more = () => {
        if (response.destroyed || sentBytes > 80 * 1024 * 1024) return response.end()
        sentBytes += chunk.length
        if (response.write(sse ? chunk.replace('data: ', '') : chunk)) setImmediate(more)
        else response.once('drain', more)
      }
      response.on('close', () => (cut = true))
      return more()
    }
    // An endpoint whose list of models answers anyone (OpenUncensored's does).
    if (publicModels && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      return response.end(JSON.stringify({ data: [{ id: 'open-model' }] }))
    }
    // An endpoint that reads the request before the key: a completion with no model is refused for
    // its body (422), whoever sends it.
    if (bodyFirst && request.url === '/v1/chat/completions' && !JSON.parse(text || '{}').model) {
      response.writeHead(422, { 'content-type': 'application/json' })
      return response.end(JSON.stringify({ error: { message: 'model: Field required' } }))
    }
    if (wanted && auth !== `Bearer ${wanted}`) {
      response.writeHead(401, { 'content-type': 'application/json' })
      return response.end(JSON.stringify({ error: { message: 'Invalid API key' } }))
    }
    if (request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      return response.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'meta-llama/Llama-4-Maverick', object: 'model' },
            { id: 'Qwen/Qwen3.8-Coder', object: 'model' },
            { id: 'Qwen/Qwen3.8-Coder', object: 'model' },
          ],
        }),
      )
    }
    const body = JSON.parse(text)
    // A completion with no model, past the key, is refused for its body (400), as OpenUncensored
    // answers the sign-in's key check.
    if (!body.model) {
      response.writeHead(400, { 'content-type': 'application/json' })
      return response.end(
        JSON.stringify({
          error: { message: 'model: Field required', type: 'invalid_request_error' },
        }),
      )
    }
    const chunk = (choice: object, extra: object = {}) =>
      `data: ${JSON.stringify({ id: 'c-1', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [choice], ...extra })}\n\n`
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(
      chunk({
        index: 0,
        delta: { role: 'assistant', content: 'Hi from Llama.' },
        finish_reason: null,
      }) +
        chunk(
          { index: 0, delta: {}, finish_reason: 'stop' },
          { usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } },
        ) +
        'data: [DONE]\n\n',
    )
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  baseUrl = `http://localhost:${(server.address() as AddressInfo).port}/v1`
})

after(async () => {
  await new Promise<void>((done) => server.close(() => done()))
  await rm(home, { recursive: true, force: true })
})

/** A sign-in through Accounts, as the runner runs one. */
function signIn() {
  const prompts: { url: string; flow: string }[] = []
  type Done = { ok: boolean; error?: string; email?: string; org?: string; models?: string[] }
  let resolve!: (done: Done) => void
  const done = new Promise<Done>((r) => (resolve = r))
  const accounts = new Accounts(
    { prompt: (_id, prompt) => prompts.push(prompt), done: (_id, d) => resolve(d) },
    async () => {
      throw new Error('An endpoint’s sign-in runs no CLI')
    },
  )
  return { accounts, prompts, done }
}

test('the sign-in lists the endpoint’s models with the key, and keeps address, key and models for the runner alone', async () => {
  sent.length = 0
  const { accounts, prompts, done } = signIn()
  await accounts.start('l-1', account('ep-1'), baseUrl)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(prompts, [{ url: baseUrl, flow: 'paste' }])
  accounts.submit('l-1', ` ${KEY} `)
  const result = await done
  assert.deepEqual(result, {
    ok: true,
    email: new URL(baseUrl).host,
    org: keyId(`${baseUrl}\n${KEY}`),
    models: ['Qwen/Qwen3.8-Coder', 'meta-llama/Llama-4-Maverick'],
  })
  assert.deepEqual(
    sent.map((s) => [s.method, s.url, s.auth]),
    // Its models, then the key's own check (an empty chat completion, which runs nothing).
    [
      ['GET', '/v1/models', `Bearer ${KEY}`],
      ['POST', '/v1/chat/completions', `Bearer ${KEY}`],
    ],
  )
  assert.deepEqual(await readEndpoint(dirOf('ep-1')), {
    baseUrl,
    key: KEY,
    models: ['Qwen/Qwen3.8-Coder', 'meta-llama/Llama-4-Maverick'],
  })
  await assertMode(join(dirOf('ep-1'), ENDPOINT_FILE), 0o600)
  await assertMode(dirOf('ep-1'), 0o700)
})

test('a key the endpoint refuses fails the sign-in without saying the key, and keeps what it had', async () => {
  const { accounts, done } = signIn()
  await accounts.start('l-2', account('ep-1'), baseUrl)
  accounts.submit('l-2', 'wrong-key-123')
  const result = await done
  assert.equal(result.ok, false)
  assert.match(result.error!, /refused this key/)
  assert.equal((await readEndpoint(dirOf('ep-1')))?.key, KEY)
})

test('a wrong key fails the sign-in even where the list of models needs none, and nothing is run', async () => {
  publicModels = true
  sent.length = 0
  try {
    const { accounts, done } = signIn()
    await accounts.start('l', account('ep-open'), baseUrl)
    accounts.submit('l', 'not-the-key')
    assert.deepEqual(await done, { ok: false, error: 'The endpoint refused this key.' })
    // The check is a chat completion with nothing in it: no model, no message.
    const check = sent.find((s) => s.url === '/v1/chat/completions')
    assert.deepEqual(check?.body, {})
    assert.equal(check?.method, 'POST')
    assert.equal(await readEndpoint(dirOf('ep-open')), undefined)
    // The right key passes.
    const again = signIn()
    await again.accounts.start('l2', account('ep-open'), baseUrl)
    again.accounts.submit('l2', KEY)
    assert.equal((await again.done).ok, true)
  } finally {
    publicModels = false
  }
})

test('the key check is at best: an endpoint that reads the body first lets a wrong key through, as before', async () => {
  publicModels = true
  bodyFirst = true
  try {
    const { accounts, done } = signIn()
    await accounts.start('l', account('ep-body'), baseUrl)
    accounts.submit('l', 'not-the-key')
    // Its 422 says nothing of the key: the sign-in goes on, and the first turn will say it.
    assert.equal((await done).ok, true)
  } finally {
    publicModels = false
    bodyFirst = false
  }
})

test('an endpoint without an address is refused at once', async () => {
  const { accounts } = signIn()
  await assert.rejects(accounts.start('l-3', account('ep-3')), /no address/)
})

test('an endpoint that takes no key is called without one', async () => {
  wanted = undefined
  sent.length = 0
  try {
    assert.deepEqual(await listModels(baseUrl, 'none'), [
      'Qwen/Qwen3.8-Coder',
      'meta-llama/Llama-4-Maverick',
    ])
    assert.equal(sent[0]!.auth, undefined)
  } finally {
    wanted = KEY
  }
})

test('on a cloud computer, the computer itself and private networks are not called', () => {
  for (const url of [
    'http://localhost:11434/v1',
    'https://127.0.0.1/v1',
    'https://10.0.0.5/v1',
    'https://169.254.169.254/latest',
    'https://192.168.1.10/v1',
    'https://[::1]/v1',
    'https://metadata.google.internal/v1',
  ])
    assert.equal(reachable(url, true), false, url)
  assert.equal(reachable('https://api.together.xyz/v1', true), true)
  // A member's own machine: its localhost is theirs (a local Ollama).
  assert.equal(reachable('http://localhost:11434/v1', false), true)
  // Never plain http elsewhere.
  assert.equal(reachable('http://api.together.xyz/v1', false), false)
})

test('the endpoint is backed up with the other logins, and comes back to a folder no teammate reaches', async () => {
  const login = await readLogin(dirOf('ep-1'))
  assert.deepEqual(
    login?.files.map((f) => f.name),
    [ENDPOINT_FILE],
  )
  const restored = join(home, 'restored', 'ep-1')
  await writeLogin(restored, 'ep-1', login!)
  assert.deepEqual(await readEndpoint(restored), await readEndpoint(dirOf('ep-1')))
  await assertMode(join(restored, ENDPOINT_FILE), 0o600)
})

test('Pi reads the relay’s token under the account’s own provider, never the key, and names its models there', async () => {
  const store = loginCredentials(account('ep-1'))
  const credential = (await store.read('endpoint-ep-1')) as { type: string; key: string }
  assert.equal(credential.type, 'api_key')
  assert.notEqual(credential.key, KEY)
  assert.ok(credential.key.length >= 40)
  // Pi's provider is at the runner's relay, on its loopback, not at the endpoint, under the
  // endpoint's own host and path, which Pi reads to know what the endpoint takes.
  const endpoint = (await endpointOf(account('ep-1')))!
  assert.match(endpoint.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\//)
  assert.ok(endpoint.baseUrl.endsWith(`/${new URL(baseUrl).host}/v1`), endpoint.baseUrl)
  assert.equal(endpoint.key, credential.key)
  assert.equal(endpoint.name, new URL(baseUrl).host)
  assert.equal(await store.read('openrouter'), undefined)
  assert.equal(await store.read('endpoint-other'), undefined)
  assert.equal(
    piModel(account('ep-1'), endpointModel('ep-1', 'meta-llama/Llama-4-Maverick')),
    'endpoint-ep-1/meta-llama/Llama-4-Maverick',
  )
  await mkdir(dirOf('ep-empty'), { recursive: true })
  await assert.rejects(endpointOf(account('ep-empty')), /sign in to this endpoint again/)
})

test('a turn on an endpoint’s model goes to the endpoint, with its key, under its own id', async () => {
  sent.length = 0
  const workDir = await mkdtemp(join(tmpdir(), 'endpoint-turn-'))
  const agent = new HarnessAgent({
    harness: createPiHarness({
      pi,
      account: account('ep-1'),
      effort: undefined,
      mcpServers: {},
      skills: [],
      endpoint: (await endpointOf(account('ep-1')))!,
    }),
    tools: {},
    model: piModel(account('ep-1'), endpointModel('ep-1', 'meta-llama/Llama-4-Maverick')),
    instructions: 'You are Riley, a teammate in Brigade.',
    permissionMode: 'allow-all',
    sandboxConfig: { workDir: '.' },
  })
  const sandbox = createLocalSandboxSession({
    id: `ep-${Date.now()}`,
    workingDirectory: workDir,
    port: await freePort(),
    env: { PATH: process.env.PATH ?? '', HOME: workDir },
    shell: 'bash',
  })
  const session = await agent.createSession({
    sessionId: `ep-${Date.now()}`,
    sandboxSession: sandbox,
  })
  const events: AgentEvent[] = []
  try {
    const mapper = new EventMapper((event) => events.push({ ...event, at: '' } as AgentEvent))
    const result = await agent.stream({ session, prompt: 'Say hi.' })
    for await (const part of result.fullStream) mapper.map(part)
    assert.equal(mapper.error, undefined)
  } finally {
    await session.destroy().catch(() => undefined)
    await sandbox.destroy()
    await rm(workDir, { recursive: true, force: true })
  }
  const call = sent.find((s) => s.url === '/v1/chat/completions')
  assert.ok(call, `no chat completion: ${sent.map((s) => s.url).join(', ')}`)
  // The relay sent the key, which Pi never had; the relay's token stayed with the runner.
  assert.equal(call.auth, `Bearer ${KEY}`)
  assert.equal(call.body.model, 'meta-llama/Llama-4-Maverick')
  const done = events.find((e) => e.type === 'message.done') as { text: string } | undefined
  assert.equal(done?.text, 'Hi from Llama.')
})

test('on a cloud computer, a public name that resolves inside is refused, by every address it has', async () => {
  const resolver = (addresses: string[]) => async () => addresses
  const url = 'https://llm.example.com/v1'
  assert.equal(await reachableNow(url, true, resolver(['203.0.113.7'])), true)
  assert.equal(await reachableNow(url, true, resolver(['203.0.113.7', '10.1.2.3'])), false)
  assert.equal(await reachableNow(url, true, resolver(['169.254.169.254'])), false)
  assert.equal(await reachableNow(url, true, resolver(['::ffff:127.0.0.1'])), false)
  assert.equal(await reachableNow(url, true, resolver(['fd00::1'])), false)
  // A name that resolves to nothing is not called.
  assert.equal(await reachableNow(url, true, resolver([])), false)
  // A member's own machine: whatever it resolves to is theirs.
  assert.equal(await reachableNow(url, false, resolver(['10.1.2.3'])), true)
  for (const address of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.5.4',
    '192.168.1.1',
    '100.64.0.1',
    '::1',
    'fe80::1',
    // Every IPv6 spelling of an IPv4 address inside (Node's URL writes mapped ones in hex).
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '::ffff:a00:1',
    '::7f00:1',
    '0:0:0:0:0:0:0:1',
    '64:ff9b::a00:1',
    '224.0.0.1',
    '255.255.255.255',
    'ff02::1',
  ])
    assert.equal(privateAddress(address), true, address)
  for (const address of ['8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:808:808'])
    assert.equal(privateAddress(address), false, address)
})

test('an endpoint answering a list longer than the runner reads is refused, unread past the limit', async () => {
  const big = (withLength: boolean) =>
    (async () => {
      let sent = 0
      const chunk = new TextEncoder().encode(' '.repeat(64 * 1024))
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += chunk.byteLength
          if (sent > 64 * 1024 * 1024) controller.close()
          else controller.enqueue(chunk)
        },
      })
      return new Response(stream, {
        status: 200,
        headers: withLength ? { 'content-length': String(64 * 1024 * 1024) } : {},
      })
    }) as typeof fetch
  await assert.rejects(listModels(baseUrl, KEY, big(true)), /too long/)
  await assert.rejects(listModels(baseUrl, KEY, big(false)), /too long/)
})

test('an endpoint with a long catalog keeps its first models, and its file stays one a backup takes', async () => {
  const models = Array.from(
    { length: 300 },
    (_, i) => `vendor/${'é'.repeat(150)}-${String(i).padStart(3, '0')}`,
  )
  const endpoint = fitted({ baseUrl, key: KEY, models })
  assert.ok(endpoint.models.length < 300 && endpoint.models.length > 0)
  assert.deepEqual(endpoint.models, models.slice(0, endpoint.models.length))
  assert.ok(Buffer.byteLength(JSON.stringify(endpoint)) <= ENDPOINT_FILE_MAX)
  await mkdir(dirOf('ep-big'), { recursive: true })
  assert.equal(await saveEndpoint(dirOf('ep-big'), { baseUrl, key: KEY, models }), true)
  const login = await readLogin(dirOf('ep-big'))
  assert.deepEqual(
    login?.files.map((f) => f.name),
    [ENDPOINT_FILE],
  )
  const restored = join(home, 'restored', 'ep-big')
  await writeLogin(restored, 'ep-big', login!)
  assert.equal((await readEndpoint(restored))?.key, KEY)
})

test('the relay takes only its own token, never passes it on, and follows no redirect', async () => {
  const relay = (await endpointOf(account('ep-1')))!
  sent.length = 0
  const call = (path: string, token: string) =>
    fetch(`${relay.baseUrl}${path}`, { headers: { authorization: `Bearer ${token}` } })
  // Another process on the computer, without the token: refused, the endpoint never called.
  for (const token of [KEY, 'guess', `${relay.key}x`]) {
    const refused = await call('/models', token)
    assert.equal(refused.status, 401)
  }
  assert.equal(sent.length, 0)
  const listed = await call('/models', relay.key)
  assert.equal(listed.status, 200)
  assert.equal(((await listed.json()) as { data: unknown[] }).data.length, 3)
  assert.deepEqual(
    sent.map((s) => [s.url, s.auth]),
    [['/v1/models', `Bearer ${KEY}`]],
  )
  // An endpoint that answers with a redirect: refused, and where it points is never called.
  sent.length = 0
  const moved = await call('/redir/models', relay.key)
  assert.equal(moved.status, 502)
  assert.equal(((await moved.json()) as { error: { message: string } }).error.message, REDIRECTED)
  assert.deepEqual(
    sent.map((s) => s.url),
    ['/v1/redir/models'],
  )
  // Nor at its sign-in, listing its models.
  sent.length = 0
  await assert.rejects(listModels(`${baseUrl}/redir`, KEY), (error: Error) =>
    error.message.includes(REDIRECTED),
  )
  assert.deepEqual(
    sent.map((s) => s.url),
    ['/v1/redir/models'],
  )
  // Its account removed, the relay stops: its port closes, and a new one comes with a new token.
  closeRelay('ep-1')
  await new Promise((r) => setTimeout(r, 50))
  await assert.rejects(call('/models', relay.key))
  const next = (await endpointOf(account('ep-1')))!
  assert.notEqual(next.key, relay.key)
})

test('the relay never passes the key back, and cuts an answer past what the runner holds', async () => {
  const relay = (await endpointOf(account('ep-1')))!
  const call = (path: string) =>
    fetch(`${relay.baseUrl}${path}`, { headers: { authorization: `Bearer ${relay.key}` } })
  // An error quoting the key, split across two writes: masked whole.
  const echoed = await call('/echo-key')
  assert.equal(echoed.status, 401)
  const said = await echoed.text()
  assert.ok(!said.includes(KEY), said)
  assert.match(said, /Invalid key: \[key\]/)
  // Written with escapes, in a header: neither reaches Pi.
  const escaped = await call('/echo-key-escaped')
  assert.equal(escaped.headers.get('x-request-id'), null)
  const decoded = JSON.parse(await escaped.text()) as { error: { message: string } }
  assert.equal(decoded.error.message, 'Invalid key: [key]')
  // Too deep to mask: Pi's request fails rather than get it as it came.
  const deep = await call('/echo-key-deep')
    .then((answer) => answer.text())
    .catch(() => undefined)
  assert.equal(deep, undefined, 'passed on as it came')
  // A path outside the endpoint's own: refused.
  const outside = await fetch(
    `${relay.baseUrl.replace(/\/[^/]+\/v1$/, '')}/evil.example/v1/models`,
    {
      headers: { authorization: `Bearer ${relay.key}` },
    },
  )
  assert.equal(outside.status, 404)
  // An error past 1 MiB, and a streamed event past 8 MiB: cut, and the endpoint stops being read.
  for (const path of ['/huge-error', '/endless-event', '/chat/endless-untyped']) {
    cut = false
    // Pi's request fails, whether before the answer's start or during it.
    await assert.rejects(async () => {
      const answer = path.startsWith('/chat/')
        ? await fetch(`${relay.baseUrl}${path}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${relay.key}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'm', stream: true, messages: [] }),
          })
        : await call(path)
      await answer.arrayBuffer()
    }, path)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(cut, true, path)
  }
})
