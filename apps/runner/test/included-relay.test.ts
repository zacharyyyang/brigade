import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { AccountRef } from '@brigade/contracts'

// AI included under Claude Code and Codex (harness/included.ts): the relay that holds the runner's
// token, the tunnel from a thread's network to it, and the sandbox setup that gives the harness
// only the relay's token. A local stand-in for the API's proxy keeps what reached it.

const home = await mkdtemp(join(tmpdir(), 'brigade-included-relay-'))
process.env.BRIGADE_HOME = home
const { configureIncludedAi, forgetIncludedAi, relayedHarness, includedNativeModel } =
  await import('../src/included-ai.js')
const { startIncludedRelay } = await import('../src/included-relay.js')
const { serveTunnel, TUNNEL_SOURCE } = await import('../src/included-tunnel.js')
const { includedSetup } = await import('../src/harness/included.js')
const { createLocalSandboxSession, freePort } = await import('../src/harness/local-sandbox.js')

const RUNNER_TOKEN = 'runner-token-abcdefghijklmnop'

type Sent = { url: string; headers: IncomingMessage['headers']; body: any }
const sent: Sent[] = []
let api: Server

before(async () => {
  api = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    sent.push({ url: request.url ?? '', headers: request.headers, body })
    if (body.echoToken) {
      // An error quoting the runner's token back, cut across two writes.
      response.writeHead(500, { 'content-type': 'application/json', 'set-cookie': 'a=b' })
      response.write(`{"error":"bad ${RUNNER_TOKEN.slice(0, 10)}`)
      setTimeout(() => response.end(`${RUNNER_TOKEN.slice(10)} here"}`), 20)
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'x-secret-header': 'no' })
    response.write('event: one\ndata: {"a":1}\n\n')
    setTimeout(() => response.end('event: two\ndata: {"b":2}\n\n'), 20)
  })
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done))
  configureIncludedAi({
    apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    token: RUNNER_TOKEN,
  })
})

after(async () => {
  forgetIncludedAi()
  api.close()
  await rm(home, { recursive: true, force: true })
})

const included: AccountRef = {
  id: 'inc',
  provider: 'openrouter',
  source: 'brigade',
  included: true,
}

test('only AI included’s account under Claude Code or Codex goes through the relay', () => {
  assert.equal(relayedHarness(included, 'claude_code'), 'claude_code')
  assert.equal(relayedHarness(included, 'codex'), 'codex')
  // Pi calls the proxy itself, as before.
  assert.equal(relayedHarness(included, 'pi'), undefined)
  assert.equal(relayedHarness(included, 'antigravity'), undefined)
  // Every other account runs as before, an OpenRouter key of the member's included.
  assert.equal(
    relayedHarness({ id: 'k', provider: 'openrouter', source: 'brigade' }, 'claude_code'),
    undefined,
  )
  assert.equal(
    relayedHarness({ id: 'c', provider: 'claude_code', source: 'brigade' }, 'claude_code'),
    undefined,
  )
  assert.equal(
    relayedHarness({ id: 'x', provider: 'codex', source: 'machine' }, 'codex'),
    undefined,
  )
  // Default is the included model, never the vendor account's.
  assert.equal(includedNativeModel('claude_code', null), 'claude-haiku-5-5')
  assert.equal(includedNativeModel('codex', null), 'gpt-6-luna')
  assert.equal(includedNativeModel('codex', 'gpt-6-luna'), 'gpt-6-luna')
})

const post = (port: number, path: string, headers: Record<string, string>, body: unknown) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

test('the relay takes its own token, one route and the included model, and sends on the runner’s', async () => {
  const relay = await startIncludedRelay('claude_code')
  try {
    assert.notEqual(relay.token, RUNNER_TOKEN)
    const model = { model: 'claude-haiku-5-5', stream: true }
    // No token, the runner's own, or another: refused before anything goes out.
    assert.equal((await post(relay.port, '/v1/messages', {}, model)).status, 401)
    assert.equal(
      (await post(relay.port, '/v1/messages', { 'x-api-key': RUNNER_TOKEN }, model)).status,
      401,
    )
    const key = { 'x-api-key': relay.token }
    // Another route, or another model.
    assert.equal((await post(relay.port, '/v1/responses', key, model)).status, 404)
    assert.equal((await post(relay.port, '/v1/messages/count_tokens', key, model)).status, 404)
    const other = await post(relay.port, '/v1/messages', key, { model: 'claude-opus-5-5' })
    assert.equal(other.status, 400)
    assert.match(((await other.json()) as any).error.message, /claude-haiku-5-5/)
    assert.equal(sent.length, 0)

    // x-api-key (Claude Code's), with Anthropic's headers and the query.
    const answer = await post(
      relay.port,
      '/v1/messages?beta=true',
      { ...key, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'x', cookie: 'c=d' },
      model,
    )
    assert.equal(answer.status, 200)
    assert.equal(answer.headers.get('content-type'), 'text/event-stream')
    assert.equal(answer.headers.get('x-secret-header'), null)
    assert.equal(await answer.text(), 'event: one\ndata: {"a":1}\n\nevent: two\ndata: {"b":2}\n\n')
    const [first] = sent.splice(0)
    assert.equal(first!.url, '/runner/included-ai/v1/messages?beta=true')
    assert.equal(first!.headers.authorization, `Bearer ${RUNNER_TOKEN}`)
    assert.equal(first!.headers['x-api-key'], undefined)
    assert.equal(first!.headers.cookie, undefined)
    assert.equal(first!.headers['anthropic-version'], '2023-06-01')
    assert.deepEqual(first!.body, model)

    // A bearer token too.
    const bearer = await post(
      relay.port,
      '/v1/messages',
      { authorization: `Bearer ${relay.token}` },
      model,
    )
    assert.equal(bearer.status, 200)
    await bearer.text()
    assert.equal(sent.splice(0).length, 1)

    // The runner's token, quoted back across two writes, never reaches the harness.
    const echoed = await post(relay.port, '/v1/messages', key, { ...model, echoToken: true })
    assert.equal(echoed.status, 500)
    const text = await echoed.text()
    assert.ok(!text.includes(RUNNER_TOKEN), text)
    assert.match(text, /\[token\]/)
    assert.equal(echoed.headers.get('set-cookie'), null)
    sent.splice(0)
  } finally {
    await relay.close()
  }
})

test('Codex’s relay takes its Responses calls on GPT-6 Luna', async () => {
  const relay = await startIncludedRelay('codex')
  try {
    const auth = { authorization: `Bearer ${relay.token}` }
    assert.equal(
      (await post(relay.port, '/v1/messages', auth, { model: 'gpt-6-luna' })).status,
      404,
    )
    assert.equal(
      (await post(relay.port, '/v1/responses', auth, { model: 'gpt-6.2-sol' })).status,
      400,
    )
    const ok = await post(relay.port, '/v1/responses', auth, { model: 'gpt-6-luna', stream: true })
    assert.equal(ok.status, 200)
    await ok.text()
    const [call] = sent.splice(0)
    assert.equal(call!.url, '/runner/included-ai/v1/responses')
    assert.equal(call!.headers.authorization, `Bearer ${RUNNER_TOKEN}`)
  } finally {
    await relay.close()
  }
})

test('the tunnel passes connections from its own port to the relay, and ends with its input', async () => {
  const relay = await startIncludedRelay('claude_code')
  const tunnel = spawn(process.execPath, ['-e', TUNNEL_SOURCE], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  try {
    const port = await serveTunnel(tunnel.stdout, tunnel.stdin, relay.port)
    assert.notEqual(port, relay.port)
    // Several at once, each its own connection.
    const answers = await Promise.all(
      [1, 2, 3].map(() =>
        post(port, '/v1/messages', { 'x-api-key': relay.token }, { model: 'claude-haiku-5-5' }),
      ),
    )
    for (const answer of answers) {
      assert.equal(answer.status, 200)
      assert.match(await answer.text(), /event: two/)
    }
    assert.equal(sent.splice(0).length, 3)
    // A large request (a long conversation) goes through whole.
    const big = 'x'.repeat(3 * 1024 * 1024)
    const large = await post(
      port,
      '/v1/messages',
      { 'x-api-key': relay.token },
      { model: 'claude-haiku-5-5', big },
    )
    assert.equal(large.status, 200)
    await large.text()
    assert.equal(sent.splice(0)[0]!.body.big.length, big.length)
    const exited = new Promise((done) => tunnel.once('exit', done))
    tunnel.stdin.end()
    await exited
  } finally {
    tunnel.kill()
    await relay.close()
  }
})

test('a sandbox on AI included gives its processes the relay’s token through the tunnel, never the runner’s', async () => {
  const work = join(home, 'work')
  const teammateHome = join(home, 'teammate')
  const sandbox = createLocalSandboxSession({
    id: 'included-setup',
    workingDirectory: work,
    port: await freePort(),
    env: { PATH: process.env.PATH ?? '' },
    // A teammate's home: the tunnel path, as on a cloud computer (here as this user).
    setup: includedSetup('claude_code', teammateHome),
  })
  await import('node:fs/promises').then((fs) => fs.mkdir(work, { recursive: true }))
  try {
    const { stdout } = await sandbox.run({ command: 'env' })
    assert.ok(!stdout.includes(RUNNER_TOKEN))
    const env = Object.fromEntries(
      stdout
        .split('\n')
        .filter((l) => l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    )
    assert.match(env.ANTHROPIC_API_KEY!, /^brigade-included-/)
    assert.equal(env.CLAUDE_CONFIG_DIR, join(teammateHome, '.brigade-included-ai', 'claude'))
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-haiku-5-5')
    assert.equal(env.INCLUDED_AI_TUNNEL, undefined)
    const port = Number(new URL(env.ANTHROPIC_BASE_URL!).port)
    // The harness's call, through the tunnel.
    const answer = await post(
      port,
      '/v1/messages',
      { 'x-api-key': env.ANTHROPIC_API_KEY! },
      { model: 'claude-haiku-5-5' },
    )
    assert.equal(answer.status, 200)
    await answer.text()
    assert.equal(sent.splice(0)[0]!.headers.authorization, `Bearer ${RUNNER_TOKEN}`)
    // The next process gets the same setup, not another.
    const again = await sandbox.run({ command: 'printenv ANTHROPIC_BASE_URL' })
    assert.equal(again.stdout.trim(), env.ANTHROPIC_BASE_URL)
  } finally {
    await sandbox.destroy()
  }
})

test('without the runner linked, the call fails plainly', async () => {
  forgetIncludedAi()
  const relay = await startIncludedRelay('codex')
  try {
    const answer = await post(
      relay.port,
      '/v1/responses',
      { authorization: `Bearer ${relay.token}` },
      { model: 'gpt-6-luna' },
    )
    assert.equal(answer.status, 503)
    assert.match(((await answer.json()) as any).error.message, /linked to Brigade/)
  } finally {
    await relay.close()
    configureIncludedAi({
      apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      token: RUNNER_TOKEN,
    })
  }
})
