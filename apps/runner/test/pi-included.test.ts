import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import {
  INCLUDED_DEFAULT_MODEL,
  INCLUDED_NO_PLAN,
  includedUsedUp,
  type AccountRef,
  type AgentEvent,
} from '@brigade/contracts'

// AI included (docs/included-ai.md): a teammate on Pi running an included model on the workspace's
// included account, which has no key on the computer. Pi calls the API's proxy
// (/runner/included-ai/v1) with the runner's own token: here a local stand-in for the API that
// streams as OpenRouter's chat completions do, and keeps what Pi sent it.

const home = await mkdtemp(join(tmpdir(), 'brigade-pi-included-'))
process.env.BRIGADE_HOME = home
process.env.BRIGADE_ACCOUNTS_DIR = join(home, 'accounts')
const { EventMapper } = await import('../src/harness/events.js')
const { createLocalSandboxSession, freePort } = await import('../src/harness/local-sandbox.js')
const { createPiHarness, piModel } = await import('../src/harness/pi.js')
const { loadPi } = await import('../src/pi-package.js')
const { configureIncludedAi, includedEndpoint } = await import('../src/included-ai.js')
const { loginCredentials } = await import('../src/harness/pi.js')

const pi = await loadPi(
  process.env.PI_TEST_INSTALL_ROOT
    ? { fromPackage: false, root: process.env.PI_TEST_INSTALL_ROOT }
    : {},
)

const TOKEN = 'runner-token-0123456789'
const account: AccountRef = {
  id: 'acc-included',
  provider: 'openrouter',
  source: 'brigade',
  included: true,
}

type Sent = { url: string; headers: IncomingMessage['headers']; body: any }
let server: Server
const sent: Sent[] = []
/** What the stand-in answers next: text, or an error as OpenRouter says it. */
const replies: ({ text: string } | { status: number; message: string })[] = []

const read = async (request: IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

before(async () => {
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
  // The API's address, as the runner's config has it: no provider given, Pi goes to its proxy.
  configureIncludedAi({
    apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token: TOKEN,
  })
})

after(async () => {
  await new Promise<void>((done) => server.close(() => done()))
  await rm(home, { recursive: true, force: true })
})

async function turn(prompt: string, model: string) {
  const workDir = await mkdtemp(join(tmpdir(), 'pi-included-turn-'))
  const agent = new HarnessAgent({
    harness: createPiHarness({
      pi,
      account,
      effort: undefined,
      mcpServers: {},
      skills: [],
    }),
    tools: {},
    model: piModel(account, model),
    instructions: 'You are Riley, a teammate in Brigade.',
    permissionMode: 'allow-all',
    sandboxConfig: { workDir: '.' },
  })
  const sandbox = createLocalSandboxSession({
    id: `pi-inc-${Date.now()}`,
    workingDirectory: workDir,
    port: await freePort(),
    env: { PATH: process.env.PATH ?? '', HOME: workDir },
    shell: 'bash',
  })
  const events: AgentEvent[] = []
  const session = await agent.createSession({
    sessionId: `pi-inc-${Date.now()}`,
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

test('a turn on an included model goes to the API’s proxy with the runner’s token, never a key', async () => {
  sent.length = 0
  replies.push({ text: 'Hello from GLM.' })
  const { events, mapper } = await turn('Say hello.', INCLUDED_DEFAULT_MODEL)
  assert.equal(mapper.error, undefined)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.url, '/runner/included-ai/v1/chat/completions')
  assert.equal(sent[0]!.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(sent[0]!.body.model, 'z-ai/glm-5.3')
  const done = events.find((e) => e.type === 'message.done') as { text: string } | undefined
  assert.equal(done?.text, 'Hello from GLM.')
})

test('the included account’s credential is the runner’s token, read in the runner alone', async () => {
  const store = loginCredentials(account)
  assert.deepEqual(await store.read('openrouter'), { type: 'api_key', key: TOKEN })
  assert.match(includedEndpoint().baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/runner\/included-ai\/v1$/)
})

test('credits used up end the turn as out of usage until they reset', async () => {
  sent.length = 0
  const resetsAt = new Date(Date.now() + 3 * 86_400_000)
  replies.push({ status: 402, message: includedUsedUp(resetsAt) })
  const before = Date.now()
  const { mapper } = await turn('Say hello.', INCLUDED_DEFAULT_MODEL)
  assert.ok(sent.length >= 1)
  assert.equal(mapper.error, undefined)
  const at = Date.parse(mapper.exhausted!.resetsAt!)
  // Read from "reset in 3d", to the minute.
  assert.ok(Math.abs(at - resetsAt.getTime()) < 2 * 60_000 + (Date.now() - before))
})

test('without a paid plan, the proxy’s refusal pauses the thread too', () => {
  assert.ok(EventMapper.outOfCredits(`402 ${INCLUDED_NO_PLAN}`))
  assert.ok(EventMapper.outOfCredits(`402 ${includedUsedUp(new Date(Date.now() + 60_000))}`))
})
