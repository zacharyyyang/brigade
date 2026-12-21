import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import type { AccountRef, AgentEvent } from '@brigade/contracts'

// A teammate on Pi running an OpenRouter model, as a turn runs it (createAgent): Pi resolves the
// model in its own OpenRouter catalog, takes the account's key from the runner (openrouter.ts), and
// calls OpenRouter's API: here a local stand-in that streams as its chat completions do, and keeps
// what Pi sent it.

const home = await mkdtemp(join(tmpdir(), 'brigade-pi-openrouter-'))
process.env.BRIGADE_HOME = home
process.env.BRIGADE_ACCOUNTS_DIR = join(home, 'accounts')
const { EventMapper } = await import('../src/harness/events.js')
const { createLocalSandboxSession, freePort } = await import('../src/harness/local-sandbox.js')
const { createPiHarness, piModel } = await import('../src/harness/pi.js')
const { loadPi } = await import('../src/pi-package.js')
const { OPENROUTER_KEY_FILE } = await import('../src/openrouter.js')

const pi = await loadPi(
  process.env.PI_TEST_INSTALL_ROOT
    ? { fromPackage: false, root: process.env.PI_TEST_INSTALL_ROOT }
    : {},
)

const KEY = 'sk-or-v1-0123456789abcdef0123456789abcdef'
const account: AccountRef = { id: 'acc-openrouter', provider: 'openrouter', source: 'brigade' }

type Sent = { url: string; headers: IncomingMessage['headers']; body: any }
let server: Server
let baseUrl: string
const sent: Sent[] = []
/** What the stand-in answers next: text, or an error as OpenRouter says it. */
const replies: ({ text: string } | { status: number; message: string })[] = []

const read = async (request: IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

before(async () => {
  await mkdir(join(home, 'accounts', account.id), { recursive: true })
  await writeFile(join(home, 'accounts', account.id, OPENROUTER_KEY_FILE), `${KEY}\n`)
  server = createServer(async (request, response) => {
    const body = JSON.parse(await read(request))
    sent.push({ url: request.url ?? '', headers: request.headers, body })
    const reply = replies.shift() ?? { text: 'Done.' }
    if ('status' in reply) {
      response.writeHead(reply.status, { 'content-type': 'application/json' })
      return response.end(JSON.stringify({ error: { code: reply.status, message: reply.message } }))
    }
    const chunk = (choice: object, extra: object = {}) =>
      `data: ${JSON.stringify({ id: 'gen-1', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [choice], ...extra })}\n\n`
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(
      chunk({ index: 0, delta: { role: 'assistant', content: reply.text }, finish_reason: null }) +
        chunk(
          { index: 0, delta: {}, finish_reason: 'stop' },
          { usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } },
        ) +
        'data: [DONE]\n\n',
    )
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`
})

after(async () => {
  await new Promise<void>((done) => server.close(() => done()))
  await rm(home, { recursive: true, force: true })
})

async function turn(prompt: string, model: string) {
  const workDir = await mkdtemp(join(tmpdir(), 'pi-openrouter-turn-'))
  const agent = new HarnessAgent({
    harness: createPiHarness({
      pi,
      account,
      effort: undefined,
      mcpServers: {},
      skills: [],
      providers: { openrouter: { baseUrl } } as never,
    }),
    tools: {},
    model: piModel(account, model),
    instructions: 'You are Riley, a teammate in Brigade.',
    permissionMode: 'allow-all',
    sandboxConfig: { workDir: '.' },
  })
  const sandbox = createLocalSandboxSession({
    id: `pi-or-${Date.now()}`,
    workingDirectory: workDir,
    port: await freePort(),
    env: { PATH: process.env.PATH ?? '', HOME: workDir },
    shell: 'bash',
  })
  const events: AgentEvent[] = []
  const session = await agent.createSession({
    sessionId: `pi-or-${Date.now()}`,
    sandboxSession: sandbox,
  })
  try {
    const mapper = new EventMapper((event) => events.push({ ...event, at: '' } as AgentEvent))
    const result = await agent.stream({ session, prompt })
    for await (const part of result.fullStream) mapper.map(part)
    return { events, mapper }
  } finally {
    await session.destroy().catch(() => undefined)
    await sandbox.destroy()
    await rm(workDir, { recursive: true, force: true })
  }
}

test('a turn on an OpenRouter model goes to OpenRouter with the account’s key, under OpenRouter’s id', async () => {
  sent.length = 0
  replies.push({ text: 'Hello from Kimi.' })
  const { events, mapper } = await turn('Say hello.', 'openrouter/moonshotai/kimi-k3.1-pro')
  assert.equal(mapper.error, undefined)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.url, '/api/v1/chat/completions')
  assert.equal(sent[0]!.headers.authorization, `Bearer ${KEY}`)
  assert.equal(sent[0]!.body.model, 'moonshotai/kimi-k3.1-pro')
  const done = events.find((e) => e.type === 'message.done') as { text: string } | undefined
  assert.equal(done?.text, 'Hello from Kimi.')
})

test('OpenRouter out of credits ends the turn as out of usage, not as a failure', async () => {
  sent.length = 0
  replies.push({
    status: 402,
    message: 'Insufficient credits. Add more using https://openrouter.ai/settings/credits',
  })
  const { mapper } = await turn('Say hello.', 'openrouter/z-ai/glm-5.3')
  assert.ok(sent.length >= 1)
  assert.equal(mapper.exhausted?.resetsAt, null)
  assert.match(mapper.exhausted?.message ?? '', /Insufficient credits/)
  assert.equal(mapper.error, undefined)
})

test('old Pi specs cannot prepare subscription logins or mismatched accounts', async () => {
  const { requirePiAccount } = await import('../src/harness/index.js')
  const run = { harness: 'pi' as const, model: 'openrouter/z-ai/glm-5.3' }
  requirePiAccount(run, account)
  const endpoint = { ...account, provider: 'endpoint' as const, id: 'acc' }
  const custom = { ...run, model: 'endpoint/acc/vendor/model' }
  requirePiAccount(custom, endpoint)
  assert.throws(
    () => requirePiAccount(run, { ...endpoint, included: true }),
    /Pi runs only OpenRouter/,
  )
  assert.throws(
    () => requirePiAccount(custom, { ...endpoint, id: 'other' }),
    /Pi runs only OpenRouter/,
  )
  assert.throws(
    () => requirePiAccount(custom, { ...account, included: true }),
    /Pi runs only OpenRouter/,
  )
  for (const provider of ['claude_code', 'codex', 'endpoint'] as const) {
    assert.throws(() => requirePiAccount(run, { ...account, provider }), /Pi runs only OpenRouter/)
  }
  for (const model of [null, 'gpt-6.1-sol', 'claude-sonnet-5-5', 'endpoint/acc/foo']) {
    assert.throws(() => requirePiAccount({ ...run, model }, account), /Pi runs only OpenRouter/)
  }
})
