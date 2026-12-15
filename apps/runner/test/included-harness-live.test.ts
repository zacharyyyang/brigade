import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import { createClaudeCode } from '@ai-sdk/harness-claude-code'
import { createCodex } from '@ai-sdk/harness-codex'

// The real Claude Code and Codex, through their bridges as Brigade runs them, on AI included: each
// calls the relay through its tunnel, and only the relay calls the stand-in for the API's proxy,
// with the runner's token. Installs each bridge with its CLI (network), so it runs only with
// INCLUDED_LIVE=1.
const LIVE = process.env.INCLUDED_LIVE === '1'

const home = await mkdtemp(
  join(process.env.INCLUDED_LIVE_DIR ?? tmpdir(), 'brigade-included-live-'),
)
process.env.BRIGADE_HOME = join(home, 'brigade')
const { configureIncludedAi } = await import('../src/included-ai.js')
const { includedSetup } = await import('../src/harness/included.js')
const { createLocalSandboxSession, freePort } = await import('../src/harness/local-sandbox.js')
const { harnessEnv } = await import('../src/harness/env.js')
const { CODEX_SETTINGS } = await import('../src/harness/codex-settings.js')

const RUNNER_TOKEN = 'runner-token-live-0123456789'
type Sent = { url: string; headers: IncomingMessage['headers']; body: any }
const sent: Sent[] = []
let api: Server

const sse = (events: [string, object][]) =>
  events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('')

function anthropic(model: string, text: string) {
  const usage = { input_tokens: 10, output_tokens: 3 }
  return sse([
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage,
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 3 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

function responses(model: string, text: string) {
  const item = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
  const base = {
    id: 'resp_1',
    object: 'response',
    created_at: 0,
    model,
    output: [] as object[],
    status: 'in_progress',
  }
  return sse([
    ['response.created', { type: 'response.created', response: base }],
    [
      'response.output_item.added',
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { ...item, status: 'in_progress', content: [] },
      },
    ],
    [
      'response.content_part.added',
      {
        type: 'response.content_part.added',
        item_id: 'msg_1',
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      },
    ],
    [
      'response.output_text.delta',
      {
        type: 'response.output_text.delta',
        item_id: 'msg_1',
        output_index: 0,
        content_index: 0,
        delta: text,
      },
    ],
    [
      'response.output_text.done',
      {
        type: 'response.output_text.done',
        item_id: 'msg_1',
        output_index: 0,
        content_index: 0,
        text,
      },
    ],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }],
    [
      'response.completed',
      {
        type: 'response.completed',
        response: {
          ...base,
          status: 'completed',
          output: [item],
          usage: {
            input_tokens: 10,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 3,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 13,
          },
        },
      },
    ],
  ])
}

before(async () => {
  api = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body: any = {}
    try {
      body = JSON.parse(raw)
    } catch {}
    sent.push({ url: request.url ?? '', headers: request.headers, body })
    if (request.headers.authorization !== `Bearer ${RUNNER_TOKEN}`) {
      response.writeHead(401).end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    if (request.url?.startsWith('/runner/included-ai/v1/messages'))
      return response.end(anthropic(body.model, 'INCLUDED-CLAUDE-OK'))
    if (request.url?.startsWith('/runner/included-ai/v1/responses'))
      return response.end(responses(body.model, 'INCLUDED-CODEX-OK'))
    response.writeHead(404).end()
  })
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done))
  configureIncludedAi({
    apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    token: RUNNER_TOKEN,
  })
})

after(async () => {
  api.close()
  if (!process.env.INCLUDED_LIVE_KEEP) await rm(home, { recursive: true, force: true })
})

async function turn(harness: 'claude_code' | 'codex', model: string) {
  const work = join(home, `work-${harness}`)
  await mkdir(work, { recursive: true })
  const agent = new HarnessAgent({
    harness:
      harness === 'codex'
        ? createCodex({ auth: {}, codexConfig: CODEX_SETTINGS })
        : createClaudeCode({ auth: {} }),
    tools: {},
    model,
    permissionMode: harness === 'codex' ? 'allow-all' : 'allow-reads',
    sandboxConfig: { workDir: '.' },
  })
  const sandbox = createLocalSandboxSession({
    id: `live-${harness}`,
    workingDirectory: work,
    port: await freePort(),
    // The bridges' own installs go in this test's home, not the computer user's.
    env: harnessEnv({ HOME: join(home, 'home') }),
    // A teammate home: through the tunnel, as on a cloud computer.
    setup: includedSetup(harness, join(home, 'teammate')),
  })
  const session = await agent.createSession({ sandboxSession: sandbox })
  let text = ''
  const errors: string[] = []
  try {
    const result = await agent.stream({ session, prompt: 'Say OK.' })
    for await (const part of result.fullStream as AsyncIterable<any>) {
      if (part.type === 'text-delta') text += part.text ?? part.delta ?? ''
      if (part.type === 'error') errors.push(String(part.error?.message ?? part.error))
    }
  } finally {
    await session.destroy().catch(() => undefined)
    await sandbox.destroy()
  }
  return { text, errors }
}

test(
  'the real Claude Code runs on AI included through the relay',
  { skip: !LIVE, timeout: 600_000 },
  async () => {
    sent.splice(0)
    const { text, errors } = await turn('claude_code', 'claude-haiku-5-5')
    console.log(
      'claude calls:',
      sent.map((s) => `${s.url} ${s.body.model}`),
    )
    assert.match(text, /INCLUDED-CLAUDE-OK/, JSON.stringify({ text, errors }))
    assert.ok(sent.length > 0)
    for (const call of sent) {
      assert.match(call.url, /^\/runner\/included-ai\/v1\/messages/)
      assert.equal(call.headers.authorization, `Bearer ${RUNNER_TOKEN}`)
      assert.equal(call.body.model, 'claude-haiku-5-5')
    }
  },
)

test(
  'the real Codex app-server runs on AI included through the relay',
  { skip: !LIVE, timeout: 600_000 },
  async () => {
    sent.splice(0)
    const { text, errors } = await turn('codex', 'gpt-6-luna')
    console.log(
      'codex calls:',
      sent.map((s) => `${s.url} ${s.body.model}`),
    )
    assert.match(text, /INCLUDED-CODEX-OK/, JSON.stringify({ text, errors }))
    for (const call of sent) {
      assert.equal(call.url, '/runner/included-ai/v1/responses')
      assert.equal(call.headers.authorization, `Bearer ${RUNNER_TOKEN}`)
      assert.equal(call.body.model, 'gpt-6-luna')
    }
  },
)
