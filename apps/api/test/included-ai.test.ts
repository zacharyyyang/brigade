import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, before, beforeEach, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import {
  INCLUDED_AI_WINDOW,
  INCLUDED_DEFAULT_MODEL,
  INCLUDED_MODELS,
  INCLUDED_NO_PLAN,
  includedHarness,
  includedModel,
  includedModelByOpenRouterId,
  includedUsedUp,
  isHarnessModel,
  loginOf,
  resetsIn,
} from '@brigade/contracts'

// AI included (docs/included-ai.md): the plan's monthly credits, spent by Pi through the API's
// proxy to OpenRouter with Brigade's own key. Against the API's development database
// (apps/api/.env), in an organization of its own removed at the end; skipped when no database
// answers. OpenRouter itself is never called: its answers are made here.
const envFile = new URL('../.env', import.meta.url)
if (!process.env.DATABASE_URL && existsSync(envFile))
  process.env.DATABASE_URL = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')

process.env.OPENROUTER_API_KEY = 'sk-or-test'
process.env.INCLUDED_OPENROUTER_API_KEY = ''

const { prisma, scoped } = await import('../src/db.js')
const ai = await import('../src/included-ai.js')
const proxy = await import('../src/routes/runner-included-ai.js')
const database = await Promise.race([
  prisma.$queryRaw`select 1`.then(() => true),
  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
]).catch(() => false)

test('AI included uses the shared key unless an override is set and stays off without either', async () => {
  const { env } = await import('../src/config.js')
  const original = env.INCLUDED_OPENROUTER_API_KEY
  const shared = env.OPENROUTER_API_KEY
  try {
    env.OPENROUTER_API_KEY = 'test-dictation'
    env.INCLUDED_OPENROUTER_API_KEY = 'test-included'
    assert.equal(ai.includedSource.key(), 'test-included')
    assert.equal(env.OPENROUTER_API_KEY, 'test-dictation')
    for (const override of [undefined, '  ', ' test-dictation ']) {
      env.INCLUDED_OPENROUTER_API_KEY = override
      assert.equal(ai.includedSource.key(), 'test-dictation')
      assert.equal(ai.includedAvailable(), true)
    }
    env.INCLUDED_OPENROUTER_API_KEY = undefined
    env.OPENROUTER_API_KEY = '  '
    assert.equal(ai.includedAvailable(), false)
    env.OPENROUTER_API_KEY = undefined
    assert.equal(ai.includedAvailable(), false)
  } finally {
    env.INCLUDED_OPENROUTER_API_KEY = original
    env.OPENROUTER_API_KEY = shared
  }
})

const GLM = includedModel(INCLUDED_DEFAULT_MODEL)!

test('the included models run on their own harness, GLM on Pi the default among them', () => {
  assert.ok(INCLUDED_MODELS.length > 0)
  for (const m of INCLUDED_MODELS) assert.ok(m.maxPrice.input > 0 && m.maxPrice.output > 0, m.id)
  assert.equal(INCLUDED_MODELS[0]!.id, INCLUDED_DEFAULT_MODEL)
  assert.equal(includedHarness(INCLUDED_DEFAULT_MODEL), 'pi')
  assert.equal(loginOf('pi', INCLUDED_DEFAULT_MODEL), 'openrouter')
  // As teammates name them: Claude's and GPT's natively, on Claude Code and Codex.
  assert.equal(includedHarness('claude-haiku-5-5'), 'claude_code')
  assert.equal(includedHarness('gpt-6-luna'), 'codex')
  assert.equal(includedHarness('openrouter/google/gemini-3.8-flash'), 'pi')
  for (const id of ['claude-haiku-5-5', 'gpt-6-luna', 'openrouter/google/gemini-3.8-flash'])
    assert.ok(isHarnessModel(includedHarness(id)!, id), id)
  // Claude's frontier models would spend $10 in a few turns.
  assert.equal(includedModel('openrouter/anthropic/claude-opus-5.5'), undefined)
  assert.equal(includedHarness('claude-opus-5-5'), undefined)
})

test('the included models are their harness’s models, each on its own protocol', () => {
  assert.ok(INCLUDED_MODELS.length > 0)
  const protocols = { pi: 'chat', claude_code: 'messages', codex: 'responses' } as const
  for (const m of INCLUDED_MODELS) {
    assert.ok(isHarnessModel(m.harness, m.id), m.id)
    assert.equal(m.protocol, protocols[m.harness], m.id)
    assert.ok(m.maxPrice.input > 0 && m.maxPrice.output > 0)
    assert.ok(m.contextTokens > 0 && m.contextTokens <= ai.INCLUDED_CONTEXT_TOKENS)
    assert.equal(includedModelByOpenRouterId(m.openRouterId), m)
    if (m.harness === 'pi') {
      assert.equal(loginOf('pi', m.id), 'openrouter')
      assert.equal(m.id, `openrouter/${m.openRouterId}`)
    }
  }
  assert.equal(INCLUDED_MODELS[0]!.id, INCLUDED_DEFAULT_MODEL)
  // Natively, by their harness's own ids.
  assert.equal(includedModel('claude-haiku-5-5')?.openRouterId, 'anthropic/claude-haiku-5.5')
  assert.equal(includedModel('gpt-6-luna')?.openRouterId, 'openai/gpt-6-luna')
  assert.equal(includedModel('openrouter/google/gemini-3.8-flash')?.protocol, 'chat')
  // Claude Opus through OpenRouter would spend $10 in a few turns.
  assert.equal(includedModel('openrouter/anthropic/claude-opus-5.5'), undefined)
  assert.equal(includedModel('claude-opus-5-5'), undefined)
  assert.equal(includedModelByOpenRouterId('anthropic/claude-opus-5.5'), undefined)
})

test('each protocol runs only its own models', () => {
  assert.equal(proxy.requestedModel('chat', 'z-ai/glm-5.3')?.id, INCLUDED_DEFAULT_MODEL)
  assert.equal(
    proxy.requestedModel('chat', 'google/gemini-3.8-flash')?.id,
    'openrouter/google/gemini-3.8-flash',
  )
  assert.equal(proxy.requestedModel('messages', 'claude-haiku-5-5')?.id, 'claude-haiku-5-5')
  assert.equal(
    proxy.requestedModel('messages', 'anthropic/claude-haiku-5.5')?.id,
    'claude-haiku-5-5',
  )
  assert.equal(proxy.requestedModel('responses', 'gpt-6-luna')?.id, 'gpt-6-luna')
  assert.equal(proxy.requestedModel('responses', 'openai/gpt-6-luna')?.id, 'gpt-6-luna')
  // Not across protocols, nor a teammate's id on chat completions.
  assert.equal(proxy.requestedModel('chat', 'anthropic/claude-haiku-5.5'), undefined)
  assert.equal(proxy.requestedModel('chat', 'openrouter/z-ai/glm-5.3'), undefined)
  assert.equal(proxy.requestedModel('messages', 'gpt-6-luna'), undefined)
  assert.equal(proxy.requestedModel('responses', 'claude-haiku-5-5'), undefined)
  assert.equal(proxy.requestedModel('messages', 'claude-sonnet-5-5'), undefined)
  assert.equal(proxy.requestedModel('responses', 'gpt-6.2-sol'), undefined)
})

test('the used-up message says when the credits reset, as the runner reads it', () => {
  const now = Date.parse('2026-12-01T00:00:00Z')
  const at = new Date(now + (3 * 1440 + 4 * 60 + 5) * 60_000)
  assert.equal(resetsIn(at, now), '3d 4h 5m')
  assert.match(includedUsedUp(at, now), /^Insufficient credits: .* reset in 3d 4h 5m\.$/)
  assert.match(INCLUDED_NO_PLAN, /^Payment required/)
})

test('the request to OpenRouter runs only the model asked, within what was reserved', () => {
  const body = proxy.upstreamBody(
    {
      model: 'z-ai/glm-5.3',
      messages: [],
      stream: true,
      max_tokens: 64_000,
      models: ['anthropic/claude-opus-5.5'],
      plugins: [{ id: 'web' }],
      n: 4,
      web_search_options: {},
      modalities: ['image'],
      provider: { sort: 'price' },
    },
    GLM,
    'z-ai/glm-5.3',
    5000,
  ) as Record<string, unknown>
  assert.equal(body.model, 'z-ai/glm-5.3')
  assert.equal(body.max_tokens, 5000)
  assert.equal(body.models, undefined)
  assert.equal(body.plugins, undefined)
  assert.equal(body.n, undefined)
  assert.equal(body.web_search_options, undefined)
  assert.equal(body.modalities, undefined)
  assert.deepEqual(body.usage, { include: true })
  assert.deepEqual(body.stream_options, { include_usage: true })
  assert.deepEqual(body.provider, {
    sort: 'price',
    max_price: { request: 0, prompt: GLM.maxPrice.input, completion: GLM.maxPrice.output },
  })
  // A request that names max_completion_tokens keeps that name.
  const other = proxy.upstreamBody(
    { model: 'z-ai/glm-5.3', max_completion_tokens: 99 },
    GLM,
    'z-ai/glm-5.3',
    50,
  ) as Record<string, unknown>
  assert.equal(other.max_completion_tokens, 50)
  assert.equal(other.max_tokens, undefined)
})

const sse = (events: unknown[], split = 7) => {
  const text = `${events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('')}`
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // Cut anywhere, as the network does.
      for (let i = 0; i < bytes.length; i += split) controller.enqueue(bytes.slice(i, i + split))
      controller.close()
    },
  })
}

test('a streamed answer passes on unchanged, its id and cost read on the way', async () => {
  const events = [
    { id: 'gen-1', choices: [{ delta: { content: 'Hel' } }] },
    { id: 'gen-1', choices: [{ delta: { content: 'lo' } }] },
    {
      id: 'gen-1',
      choices: [],
      usage: { prompt_tokens: 1200, completion_tokens: 30, cost: 0.000126 },
    },
    '[DONE]',
  ]
  let seen: unknown
  let complete: boolean | undefined
  const out = proxy.metered(sse(events), (s, c) => {
    seen = s
    complete = c
  })
  const text = await new Response(out).text()
  assert.ok(text.includes('"content":"Hel"') && text.endsWith('data: [DONE]\n\n'))
  assert.deepEqual(seen, {
    generationId: 'gen-1',
    costUsd: 0.000126,
    inputTokens: 1200,
    outputTokens: 30,
  })
  assert.equal(complete, true)
})

test('a streamed answer the runner stops reading still ends once, cut', async () => {
  let ends = 0
  let complete: boolean | undefined
  const never = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"id":"gen-2","choices":[]}\n\n'))
    },
  })
  const out = proxy.metered(never, (_s, c) => {
    ends++
    complete = c
  })
  const reader = out.getReader()
  await reader.read()
  await reader.cancel()
  assert.equal(ends, 1)
  assert.equal(complete, false)
})

test('a call’s cost: OpenRouter’s, else its tokens at the highest price, else what it reserved', () => {
  assert.equal(ai.costOf({ reservedMicros: 900 }, GLM, { costUsd: 0.000126 }), 126)
  assert.equal(
    ai.costOf({ reservedMicros: 900 }, GLM, { inputTokens: 1000, outputTokens: 100 }),
    ai.callMicros(GLM, 1000, 100),
  )
  assert.equal(ai.costOf({ reservedMicros: 900 }, GLM, {}), 900)
})

const HAIKU = includedModel('claude-haiku-5-5')!
const LUNA = includedModel('gpt-6-luna')!

test('server tools and other paid extras are refused, the harness’s own tools pass', () => {
  assert.equal(proxy.refusedTool(undefined, ['function']), undefined)
  assert.equal(
    proxy.refusedTool([{ type: 'function', function: { name: 'x' } }], ['function']),
    undefined,
  )
  assert.equal(
    proxy.refusedTool([{ type: 'openrouter:web_search' }], ['function']),
    'openrouter:web_search',
  )
  assert.equal(
    proxy.refusedTool([{ name: 'Bash', input_schema: {} }], [undefined, 'custom']),
    undefined,
  )
  assert.equal(
    proxy.refusedTool(
      [{ name: 'Bash' }, { type: 'web_search_20250305', name: 'web_search' }],
      [undefined, 'custom'],
    ),
    'web_search_20250305',
  )
  assert.equal(
    proxy.refusedTool([{ type: 'web_search' }], ['function', 'custom', 'local_shell']),
    'web_search',
  )
  assert.equal(proxy.refusedTool('nope', ['function']), 'tools')
  assert.equal(proxy.refusedTool([null], ['function']), 'tools')
})

test('a Messages request runs Haiku on OpenRouter within what was reserved, without extras', () => {
  const body = proxy.messagesBody(
    {
      model: 'claude-haiku-5-5',
      messages: [{ role: 'user', content: 'hi' }],
      system: [{ type: 'text', text: 'You are Claude Code', cache_control: { type: 'ephemeral' } }],
      stream: true,
      max_tokens: 64_000,
      tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
      thinking: { type: 'enabled', budget_tokens: 40_000 },
      output_config: { effort: 'low', task_budget: 9 },
      metadata: { user_id: 'u' },
      speed: 'fast',
      service_tier: 'priority',
      models: ['anthropic/claude-opus-5.5'],
      fallbacks: ['anthropic/claude-opus-5.5'],
      plugins: [{ id: 'web' }],
      mcp_servers: [{ url: 'https://x' }],
      provider: { sort: 'latency' },
    },
    HAIKU,
    5_000,
  ) as Record<string, unknown>
  assert.equal(body.model, 'anthropic/claude-haiku-5.5')
  assert.equal(body.max_tokens, 5_000)
  assert.equal(body.stream, true)
  assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 4_999 })
  assert.deepEqual(body.output_config, { effort: 'low' })
  for (const key of ['speed', 'service_tier', 'models', 'fallbacks', 'plugins', 'mcp_servers'])
    assert.equal(body[key], undefined, key)
  assert.deepEqual(body.provider, {
    sort: 'price',
    max_price: { request: 0, prompt: HAIKU.maxPrice.input, completion: HAIKU.maxPrice.output },
  })
  // Too little left for thinking's least budget: without thinking.
  const small = proxy.messagesBody(
    { model: 'claude-haiku-5-5', thinking: { type: 'enabled', budget_tokens: 2_000 } },
    HAIKU,
    1_024,
  ) as Record<string, unknown>
  assert.deepEqual(small.thinking, { type: 'disabled' })
  // Only harmless beta flags go on.
  assert.equal(
    proxy.anthropicBetas(
      'claude-code-20250219, interleaved-thinking-2025-05-14,web-fetch-2025-09-10, mcp-client-2025-04-04,context-1m-2025-08-07',
    ),
    'claude-code-20250219,interleaved-thinking-2025-05-14,context-1m-2025-08-07',
  )
  assert.equal(proxy.anthropicBetas(undefined), '')
})

test('a Responses request runs GPT-6 Luna on OpenRouter, stores nothing, without extras', () => {
  const body = proxy.responsesBody(
    {
      model: 'gpt-6-luna',
      instructions: 'You are Codex',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      tools: [{ type: 'function', name: 'shell', parameters: {} }],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      reasoning: { effort: 'medium', summary: 'auto' },
      store: true,
      stream: true,
      include: ['reasoning.encrypted_content', 'web_search_call.results'],
      prompt_cache_key: 'thread-1',
      service_tier: 'priority',
      background: true,
      previous_response_id: 'resp_1',
      max_tool_calls: 9,
      plugins: [{ id: 'web' }],
      models: ['openai/gpt-6.3-astra'],
      max_output_tokens: 99_999,
    },
    LUNA,
    3_000,
  ) as Record<string, unknown>
  assert.equal(body.model, 'openai/gpt-6-luna')
  assert.equal(body.max_output_tokens, 3_000)
  assert.equal(body.store, false)
  assert.deepEqual(body.include, ['reasoning.encrypted_content'])
  assert.equal(body.prompt_cache_key, 'thread-1')
  for (const key of [
    'service_tier',
    'background',
    'previous_response_id',
    'max_tool_calls',
    'plugins',
    'models',
  ])
    assert.equal(body[key], undefined, key)
  assert.deepEqual(body.provider, {
    sort: 'price',
    max_price: { request: 0, prompt: LUNA.maxPrice.input, completion: LUNA.maxPrice.output },
  })
})

test('a streamed Messages answer: its id, cost and tokens, cache included, read on the way', async () => {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'gen-m1',
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 3000,
          output_tokens: 1,
        },
      },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'say "usage" ok' },
    },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 42, cost: 0.00031 },
    },
    { type: 'message_stop' },
  ]
  let seen: unknown
  const out = proxy.metered(sse(events), (s) => (seen = s))
  const text = await new Response(out).text()
  assert.ok(text.includes('message_stop'))
  assert.deepEqual(seen, {
    generationId: 'gen-m1',
    costUsd: 0.00031,
    inputTokens: 3210,
    outputTokens: 42,
  })
})

test('a streamed Responses answer: its cost from response.completed, the id from OpenRouter’s header', async () => {
  const events = [
    { type: 'response.created', response: { id: 'resp_abc', usage: null } },
    { type: 'response.output_text.delta', delta: 'hi' },
    {
      type: 'response.completed',
      response: {
        id: 'resp_abc',
        usage: {
          input_tokens: 900,
          input_tokens_details: { cached_tokens: 800 },
          output_tokens: 12,
          cost: 0.000096,
        },
      },
    },
  ]
  let seen: unknown
  const out = proxy.metered(sse(events), (s) => (seen = s), { generationId: 'gen-r1' })
  await new Response(out).text()
  assert.deepEqual(seen, {
    generationId: 'gen-r1',
    costUsd: 0.000096,
    inputTokens: 900,
    outputTokens: 12,
  })
})

test('errors in each protocol’s own shape', () => {
  assert.deepEqual(proxy.failureBody('messages', 402, 'Insufficient credits: x'), {
    type: 'error',
    error: { type: 'billing_error', message: 'Insufficient credits: x' },
  })
  assert.deepEqual(proxy.failureBody('responses', 402, 'm'), { error: { message: 'm', code: 402 } })
  assert.equal(proxy.failureBody('messages', 500, 'm').error.type, 'api_error')
})

test('the runner’s token: Bearer everywhere, x-api-key on Messages only', () => {
  const h = (init: Record<string, string>) => new Headers(init)
  assert.equal(
    proxy.runnerAuthorization('/runner/included-ai/v1/messages', h({ 'x-api-key': 'tok' })),
    'Bearer tok',
  )
  assert.equal(
    proxy.runnerAuthorization('/runner/included-ai/v1/responses', h({ 'x-api-key': 'tok' })),
    undefined,
  )
  assert.equal(
    proxy.runnerAuthorization('/runner/included-ai/v1/chat/completions', h({ 'x-api-key': 'tok' })),
    undefined,
  )
  assert.equal(
    proxy.runnerAuthorization(
      '/runner/included-ai/v1/responses',
      h({ authorization: 'Bearer tok' }),
    ),
    'Bearer tok',
  )
})

describe('AI included credits', { skip: !database && 'no database answers' }, () => {
  const suffix = randomUUID().slice(0, 8)
  const org = `org-inc-${suffix}`
  const userId = `user-inc-${suffix}`
  const memberId = `member-inc-${suffix}`
  const runnerToken = `token-inc-${suffix}`
  let workspaceId = ''
  let cloud = ''
  let db: ReturnType<typeof scoped>
  const start = new Date(Date.now() - 86_400_000)
  const end = new Date(Date.now() + 20 * 86_400_000)
  let paid = true
  const sources = { ...ai.includedSource }
  let flagBefore: Awaited<ReturnType<typeof prisma.featureFlag.findUnique>> = null

  before(async () => {
    ai.includedSource.period = async (id) => (paid && id === workspaceId ? { start, end } : null)
    await prisma.organization.create({ data: { id: org, name: 'Included', slug: org } })
    await prisma.user.create({ data: { id: userId, name: 'Ada', email: `${userId}@test.local` } })
    await prisma.member.create({
      data: { id: memberId, organizationId: org, userId, role: 'owner' },
    })
    workspaceId = (
      await prisma.workspace.create({ data: { organizationId: org, name: 'Included' } })
    ).id
    db = scoped({ organizationId: org, workspaceId })
    cloud = (
      await db.computer.create({
        data: { kind: 'cloud', name: 'Cloud computer', status: 'running' },
      } as never)
    ).id
    const { hashToken } = await import('../src/hub.js')
    await prisma.runner.create({
      data: {
        organizationId: org,
        workspaceId,
        computerId: cloud,
        tokenHash: hashToken(runnerToken),
      },
    })
    flagBefore = await prisma.featureFlag.findUnique({ where: { key: 'pi_api_keys' } })
  })

  after(async () => {
    Object.assign(ai.includedSource, sources)
    if (flagBefore) {
      const { key: _key, updatedAt: _at, ...rest } = flagBefore
      await prisma.featureFlag.update({ where: { key: 'pi_api_keys' }, data: rest })
    } else await prisma.featureFlag.deleteMany({ where: { key: 'pi_api_keys' } })
    if (workspaceId) await prisma.workspace.deleteMany({ where: { id: workspaceId } })
    await prisma.member.deleteMany({ where: { organizationId: org } })
    await prisma.organization.deleteMany({ where: { id: org } })
    await prisma.user.deleteMany({ where: { id: userId } })
  })

  /** The period with `leftMicros` left and nothing under way. */
  async function leave(leftMicros: number) {
    paid = true
    await prisma.includedAiCall.deleteMany({ where: { workspaceId } })
    await prisma.includedAiPeriod.deleteMany({ where: { workspaceId } })
    await prisma.includedAiPeriod.create({
      data: {
        organizationId: org,
        workspaceId,
        start,
        end,
        creditMicros: ai.CREDIT_MICROS,
        spentMicros: ai.CREDIT_MICROS - leftMicros,
      },
    })
  }

  const reserve = (inputTokens = 30_000, requestedOutput?: number) =>
    ai.reserveCall({
      workspaceId,
      organizationId: org,
      computerId: cloud,
      model: GLM,
      inputTokens,
      ...(requestedOutput ? { requestedOutput } : {}),
    })

  beforeEach(() => leave(ai.CREDIT_MICROS))

  test('exhausting one workspace leaves another on the same key its full budget', async () => {
    const other = await prisma.workspace.create({ data: { organizationId: org, name: 'Other' } })
    const period = ai.includedSource.period
    try {
      ai.includedSource.period = async (id) => (id === other.id ? { start, end } : period(id))
      await leave(0)
      assert.equal((await reserve()).ok, false)
      assert.equal((await ai.includedStatus(workspaceId)).remainingUsd, 0)
      const computer = await scoped({ organizationId: org, workspaceId: other.id }).computer.create(
        {
          data: { kind: 'cloud', name: 'Other cloud', status: 'running' },
        } as never,
      )
      const call = await ai.reserveCall({
        workspaceId: other.id,
        organizationId: org,
        computerId: computer.id,
        model: GLM,
        inputTokens: 1000,
        requestedOutput: 2000,
      })
      assert.ok(call.ok)
      await ai.settleCall(call.callId, { costUsd: 0.0005 })
      assert.equal((await ai.includedStatus(other.id)).remainingUsd, 9.9995)
      assert.equal((await ai.includedStatus(workspaceId)).remainingUsd, 0)
    } finally {
      ai.includedSource.period = period
      await prisma.workspace.delete({ where: { id: other.id } })
    }
  })

  test('calls at once never hold more than is left', async () => {
    const left = 1_000_000
    await leave(left)
    const results = await Promise.all(Array.from({ length: 24 }, () => reserve()))
    const granted = results.filter((r) => r.ok)
    const refused = results.filter((r) => !r.ok)
    const held = granted.reduce((s, r) => s + (r.ok ? r.reservedMicros : 0), 0)
    assert.ok(held <= left, `${held} held of ${left}`)
    assert.ok(refused.length > 0)
    for (const r of refused) assert.equal(r.ok ? '' : r.reason, 'busy')
    // What is left would not pay for another call's input and MIN_OUTPUT tokens.
    assert.ok(left - held < ai.callMicros(GLM, 30_000, ai.MIN_OUTPUT))
    // A full call is capped at the model's maximum; the last one granted at what was left.
    assert.ok(granted.every((r) => r.ok && r.maxOutput <= GLM.maxOutput))
  })

  test('a call settled at its cost lets go of the rest; settling again changes nothing', async () => {
    const call = await reserve(1000, 2000)
    assert.ok(call.ok)
    assert.equal(call.maxOutput, 2000)
    let status = await ai.includedStatus(workspaceId)
    assert.ok(status.reservedUsd > 0)
    await ai.settleCall(call.callId, { costUsd: 0.0005, inputTokens: 1000, outputTokens: 120 })
    await ai.settleCall(call.callId, { costUsd: 1 })
    status = await ai.includedStatus(workspaceId)
    assert.equal(status.spentUsd, 0.0005)
    assert.equal(status.reservedUsd, 0)
    assert.equal(status.remainingUsd, 9.9995)
    const row = await prisma.includedAiCall.findUniqueOrThrow({ where: { id: call.callId } })
    assert.equal(row.costMicros, 500)
    assert.equal(row.outputTokens, 120)
  })

  test('a call never settled is charged what it reserved once stale', async () => {
    const call = await reserve(1000, 2000)
    assert.ok(call.ok)
    await prisma.includedAiCall.update({
      where: { id: call.callId },
      data: { createdAt: new Date(Date.now() - ai.STALE_MS - 1000) },
    })
    const next = await reserve(1000, 2000)
    assert.ok(next.ok)
    const period = await prisma.includedAiPeriod.findFirstOrThrow({ where: { workspaceId } })
    assert.equal(period.spentMicros, call.reservedMicros)
    // Settled late, it changes nothing more.
    await ai.settleCall(call.callId, { costUsd: 0 })
    const after = await prisma.includedAiPeriod.findFirstOrThrow({ where: { workspaceId } })
    assert.equal(after.spentMicros, call.reservedMicros)
  })

  test('without a paid plan, nothing is reserved', async () => {
    paid = false
    const call = await reserve()
    assert.deepEqual(call, { ok: false, reason: 'no_plan' })
    paid = true
  })

  const post = async (
    body: unknown,
    token = runnerToken,
    path = '/v1/chat/completions',
    headers: Record<string, string> = { authorization: `Bearer ${token}` },
  ) => {
    const { app } = await import('../src/app.js')
    return app.fetch(
      new Request(`http://api.test/runner/included-ai${path}`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
  }

  /** OpenRouter's answers, made here; what was sent to it. */
  const fakeOpenRouter = (answer: () => Response) => {
    const sent: { url: string; headers: Headers; body: Record<string, unknown> }[] = []
    const before = proxy.upstream.fetch
    proxy.upstream.fetch = async (url, init) => {
      sent.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      })
      return answer()
    }
    return { sent, restore: () => (proxy.upstream.fetch = before) }
  }

  const settled = async () => {
    for (let i = 0; i < 250; i++) {
      const call = await prisma.includedAiCall.findFirst({
        where: { workspaceId, settledAt: { not: null } },
      })
      if (call) return call
      await new Promise((r) => setTimeout(r, 20))
    }
    return prisma.includedAiCall.findFirstOrThrow({ where: { workspaceId } })
  }

  test('a lost reply and an upstream timeout keep their reservations spent across retries', async () => {
    const fake = fakeOpenRouter(() => {
      if (fake.sent.length === 1) throw new Error('lost reply')
      return new Response('timeout', { status: 504 })
    })
    try {
      const request = () => post({ model: LUNA.id, input: 'hi' }, runnerToken, '/v1/responses')
      await leave(2 * ai.callMicros(LUNA, LUNA.contextTokens, LUNA.maxOutput))
      assert.equal((await request()).status, 502)
      assert.equal((await request()).status, 504)
      assert.equal((await request()).status, 402)
      assert.equal(fake.sent.length, 2)
      const calls = await prisma.includedAiCall.findMany({ where: { workspaceId } })
      assert.equal(calls.length, 2)
      for (const call of calls) assert.equal(call.costMicros, call.reservedMicros)
      assert.deepEqual(calls.map((c) => c.settlement).sort(), ['transport', 'upstream'])
    } finally {
      fake.restore()
    }
  })

  test('a clean EOF with only an initial Messages usage report cannot free the reservation', async () => {
    const fake = fakeOpenRouter(
      () =>
        new Response(
          sse([
            {
              type: 'message_start',
              message: { usage: { input_tokens: 1, output_tokens: 1, cost: 0 } },
            },
          ]),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    try {
      const response = await post(
        { model: HAIKU.id, stream: true, messages: [] },
        runnerToken,
        '/v1/messages',
      )
      await response.text()
      const call = await settled()
      assert.equal(call.costMicros, call.reservedMicros)
      assert.equal(call.settlement, 'interrupted')
      assert.equal(call.providerCostMicros, null)
    } finally {
      fake.restore()
    }
  })

  test('a provider overrun stays visible, caps the customer debit and stops further calls', async () => {
    const call = await reserve()
    assert.ok(call.ok)
    await ai.settleCall(call.callId, { costUsd: 0.5, generationId: 'gen-over' })
    const saved = await prisma.includedAiCall.findUniqueOrThrow({ where: { id: call.callId } })
    assert.equal(saved.costMicros, call.reservedMicros)
    assert.equal(saved.providerCostMicros, 500000n)
    assert.equal(saved.generationId, 'gen-over')
    assert.equal((await reserve()).ok, false)
    assert.equal((await ai.includedStatus(workspaceId)).remainingUsd, 0)
  })

  test('the last available GPT reservation is granted once, even with simultaneous retries', async () => {
    const left = ai.callMicros(LUNA, LUNA.contextTokens, 1024)
    await leave(left)
    const fake = fakeOpenRouter(() => new Response(JSON.stringify({ usage: { cost: left / 1e6 } })))
    try {
      const responses = await Promise.all(
        Array.from({ length: 8 }, () =>
          post({ model: LUNA.id, input: 'hi' }, runnerToken, '/v1/responses'),
        ),
      )
      assert.equal(fake.sent.length, 1)
      assert.equal(responses.filter((r) => r.ok).length, 1)
      assert.equal(fake.sent[0]!.body.max_output_tokens, 1024)
      assert.equal((await ai.includedStatus(workspaceId)).remainingUsd, 0)
    } finally {
      fake.restore()
    }
  })
  test('a customer report separates confirmed cost, holds and uncertain debits by workspace', async () => {
    const { execFileSync } = await import('node:child_process')
    const { fileURLToPath } = await import('node:url')
    const customer = 'cus_' + suffix
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: { stripeCustomerId: customer },
    })
    const confirmed = await reserve(),
      held = await reserve(),
      lost = await reserve()
    assert.ok(confirmed.ok && held.ok && lost.ok)
    await ai.settleCall(confirmed.callId, {
      generationId: 'gen-support',
      costUsd: 0.003,
      inputTokens: 12,
      outputTokens: 20,
      upstreamStatus: 200,
    })
    await ai.settleCall(lost.callId, { source: 'transport' })
    const report = (...args: string[]) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [fileURLToPath(new URL('../scripts/included-usage.mjs', import.meta.url)), ...args],
          { encoding: 'utf8', timeout: 15000, env: { DATABASE_URL: process.env.DATABASE_URL } },
        ),
      )
    const [period] = report('--customer', customer, '--calls').periods
    assert.equal(period.knownProviderMicros, 3000)
    assert.equal(period.heldMicros, held.reservedMicros)
    assert.equal(period.spentMicros, lost.reservedMicros + 3000)
    assert.equal(period.ledgerDifferenceMicros, 0)
    assert.equal(period.unconfirmedCalls, 2)
    assert.equal(
      period.latestCalls.find((c: { id: string }) => c.id === confirmed.callId).generationId,
      'gen-support',
    )
    assert.equal(
      report('--workspace', workspaceId, '--period', period.id).periods[0].remainingMicros,
      ai.CREDIT_MICROS - period.spentMicros - period.heldMicros,
    )
    assert.throws(() => report('--workspace', workspaceId, '--period', 'absent'))
  })

  test('paid file processing is refused before a reservation and per-image fees are excluded', async () => {
    const fake = fakeOpenRouter(() => new Response(JSON.stringify({ usage: { cost: 0.001 } })))
    try {
      const request = (type: string) =>
        post(
          { model: LUNA.id, input: [{ role: 'user', content: [{ type }] }] },
          runnerToken,
          '/v1/responses',
        )
      assert.equal((await request('input_file')).status, 400)
      assert.equal(await prisma.includedAiCall.count({ where: { workspaceId } }), 0)
      assert.equal((await request('input_image')).status, 200)
      assert.equal(fake.sent.length, 1)
      assert.deepEqual((fake.sent[0]!.body.provider as { max_price: object }).max_price, {
        request: 0,
        image: 0,
        prompt: LUNA.maxPrice.input,
        completion: LUNA.maxPrice.output,
      })
    } finally {
      fake.restore()
    }
  })

  test('an interrupted stream with a recovered price never reports initial token counts as totals', async () => {
    const before = proxy.upstream.fetch
    proxy.upstream.fetch = async (url) =>
      String(url).includes('/generation?')
        ? Response.json({ data: { total_cost: 0.0012 } })
        : new Response(
            sse([
              {
                type: 'message_start',
                message: { id: 'gen-cut', usage: { input_tokens: 5, output_tokens: 1 } },
              },
            ]),
            { headers: { 'content-type': 'text/event-stream' } },
          )
    try {
      const response = await post(
        { model: HAIKU.id, stream: true, messages: [] },
        runnerToken,
        '/v1/messages',
      )
      await response.text()
      const row = await settled()
      assert.equal(row.providerCostMicros, 1200n)
      assert.equal(row.inputTokens, null)
      assert.equal(row.outputTokens, null)
    } finally {
      proxy.upstream.fetch = before
    }
  })

  test('a missing final price can be reconciled to the generation without trusting partial usage', async () => {
    const before = proxy.upstream.fetch
    proxy.upstream.fetch = async (url) =>
      String(url).includes('/generation?')
        ? Response.json({ data: { total_cost: 0.0012 } })
        : Response.json({ id: 'gen-reconcile', usage: { input_tokens: 1, output_tokens: 1 } })
    try {
      assert.equal(
        (await post({ model: LUNA.id, input: 'hi' }, runnerToken, '/v1/responses')).status,
        200,
      )
      const row = await settled()
      assert.equal(row.costMicros, 1200)
      assert.equal(row.settlement, 'generation')
      assert.equal(row.providerCostMicros, 1200n)
    } finally {
      proxy.upstream.fetch = before
    }
  })

  test('Claude Code’s Messages: on x-api-key, streamed from OpenRouter’s Messages, settled at its cost', async () => {
    const fake = fakeOpenRouter(
      () =>
        new Response(
          sse([
            {
              type: 'message_start',
              message: { id: 'gen-h', usage: { input_tokens: 50, output_tokens: 1 } },
            },
            { type: 'message_delta', delta: {}, usage: { output_tokens: 7, cost: 0.00004 } },
            { type: 'message_stop' },
          ]),
          { headers: { 'content-type': 'text/event-stream', 'x-generation-id': 'gen-h' } },
        ),
    )
    try {
      const response = await post(
        {
          model: 'claude-haiku-5-5',
          max_tokens: 8_000,
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
        },
        runnerToken,
        '/v1/messages?beta=true',
        {
          'x-api-key': runnerToken,
          'anthropic-beta': 'claude-code-20250219,mcp-client-2025-04-04',
        },
      )
      assert.equal(response.status, 200)
      assert.ok((await response.text()).includes('message_stop'))
      assert.equal(fake.sent[0]!.url, 'https://openrouter.ai/api/v1/messages')
      assert.equal(fake.sent[0]!.headers.get('authorization'), 'Bearer sk-or-test')
      assert.equal(fake.sent[0]!.headers.get('x-api-key'), null)
      assert.equal(fake.sent[0]!.headers.get('anthropic-beta'), 'claude-code-20250219')
      assert.equal(fake.sent[0]!.body.model, 'anthropic/claude-haiku-5.5')
      assert.equal(fake.sent[0]!.body.max_tokens, 8_000)
      const call = await settled()
      assert.equal(call.model, 'claude-haiku-5-5')
      assert.equal(call.costMicros, 40)
      assert.equal(call.generationId, 'gen-h')
      // Its whole context window was reserved at Haiku's highest price.
      assert.ok(call.reservedMicros >= ai.callMicros(HAIKU, HAIKU.contextTokens, 8_000))
    } finally {
      fake.restore()
    }
  })

  test('Codex’s Responses: streamed from OpenRouter’s Responses, settled at its cost', async () => {
    const fake = fakeOpenRouter(
      () =>
        new Response(
          sse([
            { type: 'response.created', response: { id: 'gen-l', usage: null } },
            {
              type: 'response.completed',
              response: {
                id: 'gen-l',
                usage: { input_tokens: 100, output_tokens: 9, cost: 0.00002 },
              },
            },
          ]),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    try {
      const response = await post(
        { model: 'gpt-6-luna', stream: true, input: 'hi', store: true },
        runnerToken,
        '/v1/responses',
      )
      assert.equal(response.status, 200)
      await response.text()
      assert.equal(fake.sent[0]!.url, 'https://openrouter.ai/api/v1/responses')
      assert.equal(fake.sent[0]!.body.model, 'openai/gpt-6-luna')
      assert.equal(fake.sent[0]!.body.store, false)
      assert.equal(fake.sent[0]!.body.max_output_tokens, LUNA.maxOutput)
      const call = await settled()
      assert.equal(call.model, 'gpt-6-luna')
      assert.equal(call.costMicros, 20)
    } finally {
      fake.restore()
    }
  })

  test('the native protocols refuse other models, server tools, x-api-key elsewhere, and spent credits', async () => {
    const fake = fakeOpenRouter(() => new Response('{}', { status: 500 }))
    try {
      const sonnet = await post(
        { model: 'claude-sonnet-5-5', max_tokens: 10, messages: [] },
        runnerToken,
        '/v1/messages',
      )
      assert.equal(sonnet.status, 400)
      assert.equal(((await sonnet.json()) as { type: string }).type, 'error')
      assert.equal(
        (await post({ model: 'gpt-6.2-sol', input: 'x' }, runnerToken, '/v1/responses')).status,
        400,
      )
      assert.equal(
        (await post({ model: 'gpt-6-luna', input: 'x' }, runnerToken, '/v1/messages')).status,
        400,
      )
      const search = await post(
        {
          model: 'claude-haiku-5-5',
          max_tokens: 10,
          messages: [],
          tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        },
        runnerToken,
        '/v1/messages',
      )
      assert.equal(search.status, 400)
      assert.equal(
        (
          await post(
            { model: 'gpt-6-luna', input: 'x', tools: [{ type: 'image_generation' }] },
            runnerToken,
            '/v1/responses',
          )
        ).status,
        400,
      )
      assert.equal(
        (
          await post({ model: 'gpt-6-luna', input: 'x' }, runnerToken, '/v1/responses', {
            'x-api-key': runnerToken,
          })
        ).status,
        401,
      )
      const nobody = await post({ model: 'claude-haiku-5-5' }, 'nobody', '/v1/messages', {
        'x-api-key': 'nobody',
      })
      assert.equal(nobody.status, 401)
      assert.equal(
        ((await nobody.json()) as { error: { type: string } }).error.type,
        'authentication_error',
      )
      assert.equal(fake.sent.length, 0)
      await leave(100)
      const spent = await post(
        { model: 'claude-haiku-5-5', max_tokens: 10, messages: [] },
        runnerToken,
        '/v1/messages',
      )
      assert.equal(spent.status, 402)
      const body = (await spent.json()) as { error: { type: string; message: string } }
      assert.equal(body.error.type, 'billing_error')
      assert.match(body.error.message, /^Insufficient credits: .* reset in /)
    } finally {
      fake.restore()
    }
  })

  test('the proxy streams OpenRouter’s answer on Brigade’s key and settles it at its cost', async () => {
    const sent: { url: string; auth: string | null; body: Record<string, unknown> }[] = []
    const fetchBefore = proxy.upstream.fetch
    proxy.upstream.fetch = async (url, init) => {
      sent.push({
        url: String(url),
        auth: new Headers(init?.headers).get('authorization'),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      })
      return new Response(
        sse([
          { id: 'gen-9', choices: [{ delta: { content: 'ok' } }] },
          {
            id: 'gen-9',
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.00002 },
          },
          '[DONE]',
        ]),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }
    try {
      const response = await post({
        model: 'z-ai/glm-5.3',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      })
      assert.equal(response.status, 200)
      const text = await response.text()
      assert.ok(text.includes('"content":"ok"'))
      assert.equal(sent.length, 1)
      assert.equal(sent[0]!.url, 'https://openrouter.ai/api/v1/chat/completions')
      // Brigade's key goes to OpenRouter; the runner's token never does.
      assert.equal(sent[0]!.auth, 'Bearer sk-or-test')
      assert.equal(sent[0]!.body.max_tokens, GLM.maxOutput)
      // Settled once the stream ended (in the same tick here, after the last read).
      for (let i = 0; i < 250; i++) {
        const call = await prisma.includedAiCall.findFirst({
          where: { workspaceId, settledAt: { not: null } },
        })
        if (call) break
        await new Promise((r) => setTimeout(r, 20))
      }
      const call = await prisma.includedAiCall.findFirstOrThrow({ where: { workspaceId } })
      assert.equal(call.costMicros, 20)
      assert.equal(call.generationId, 'gen-9')
    } finally {
      proxy.upstream.fetch = fetchBefore
    }
  })

  test('temporary holds and model-specific limits never pause the whole account', async () => {
    const haiku = includedModel('claude-haiku-5-5')!
    const request = () =>
      post({ model: haiku.id, max_tokens: 1024, messages: [] }, runnerToken, '/v1/messages')
    const calls = await Promise.all(
      Array.from({ length: 9 }, () =>
        ai.reserveCall({
          workspaceId,
          organizationId: org,
          computerId: cloud,
          model: haiku,
          inputTokens: haiku.contextTokens,
        }),
      ),
    )
    const busy = await request()
    assert.equal(busy.status, 503)
    assert.equal(busy.headers.get('Retry-After'), '5')
    for (const call of calls) {
      assert.ok(call.ok)
      await ai.settleCall(call.callId, { costUsd: 0.001 })
    }
    const next = await ai.reserveCall({
      workspaceId,
      organizationId: org,
      computerId: cloud,
      model: haiku,
      inputTokens: haiku.contextTokens,
    })
    assert.ok(next.ok)
    await ai.settleCall(next.callId, { costUsd: 0.001 })
    await leave(500_000)
    assert.equal((await request()).status, 400)
    assert.ok((await reserve(GLM.contextTokens)).ok)
  })

  test('the proxy refuses other models, other computers’ tokens, and spent credits', async () => {
    const claude = await post({ model: 'anthropic/claude-opus-5.5', messages: [] })
    assert.equal(claude.status, 400)
    assert.equal((await post({ model: 'z-ai/glm-5.3' }, 'nobody')).status, 401)
    await leave(100)
    const spent = await post({ model: 'z-ai/glm-5.3', messages: [] })
    assert.equal(spent.status, 402)
    const body = (await spent.json()) as { error: { message: string } }
    assert.match(body.error.message, /^Insufficient credits: .* reset in /)
  })

  test('OpenRouter refusing Brigade’s own key is never the workspace’s out of credits', async () => {
    const fetchBefore = proxy.upstream.fetch
    proxy.upstream.fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Insufficient credits' } }), { status: 402 })
    try {
      const response = await post({ model: 'z-ai/glm-5.3', messages: [] })
      assert.equal(response.status, 503)
      const call = await prisma.includedAiCall.findFirstOrThrow({ where: { workspaceId } })
      assert.equal(call.costMicros, 0)
    } finally {
      proxy.upstream.fetch = fetchBefore
    }
  })

  test('provisioning: the included account, Pi, and the Chief on an included model, once', async () => {
    const chief = await db.teammate.create({
      data: { name: 'Chief', kind: 'chief', harness: 'claude_code' },
    } as never)
    const codexMate = await db.teammate.create({
      data: { name: 'Coder', harness: 'codex' },
    } as never)
    // On Claude Code's included model: AI included runs it, nobody needs a Claude account.
    const haikuMate = await db.teammate.create({
      data: { name: 'Quick', harness: 'claude_code', model: 'claude-haiku-5-5' },
    } as never)
    // On a Pi model AI included does not run, with no OpenRouter key of anyone's: moved.
    const grokMate = await db.teammate.create({
      data: { name: 'Grok', harness: 'pi', model: 'openrouter/x-ai/grok-4.7' },
    } as never)
    // Someone has a Codex login: that teammate keeps it.
    await db.account.create({
      data: {
        memberId,
        computerId: cloud,
        provider: 'codex',
        label: 'Codex',
        status: 'ready',
        source: 'brigade',
      },
    } as never)
    await ai.ensureIncludedAI(workspaceId)
    await ai.ensureIncludedAI(workspaceId)
    const accounts = await prisma.account.findMany({ where: { workspaceId, included: true } })
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0]!.provider, 'openrouter')
    assert.equal(accounts[0]!.status, 'ready')
    assert.equal(accounts[0]!.computerId, cloud)
    const after = await prisma.teammate.findUniqueOrThrow({ where: { id: chief.id } })
    assert.equal(after.harness, 'pi')
    assert.equal(after.model, INCLUDED_DEFAULT_MODEL)
    const kept = await prisma.teammate.findUniqueOrThrow({ where: { id: codexMate.id } })
    assert.equal(kept.harness, 'codex')
    const haiku = await prisma.teammate.findUniqueOrThrow({ where: { id: haikuMate.id } })
    assert.equal(haiku.harness, 'claude_code')
    assert.equal(haiku.model, 'claude-haiku-5-5')
    const grok = await prisma.teammate.findUniqueOrThrow({ where: { id: grokMate.id } })
    assert.equal(grok.harness, 'pi')
    assert.equal(grok.model, INCLUDED_DEFAULT_MODEL)
    const flag = await prisma.featureFlag.findUniqueOrThrow({ where: { key: 'pi_api_keys' } })
    assert.ok(flag.everyone || flag.workspaceIds.filter((w) => w === workspaceId).length === 1)
    // Its turns run on it, as the workspace's OpenRouter account, named included to the runner.
    const { usableAccounts, accountRef } = await import('../src/routes/accounts.js')
    const [usable] = await usableAccounts(db, {
      memberId,
      computerId: cloud,
      harness: 'pi',
      model: INCLUDED_DEFAULT_MODEL,
    })
    assert.deepEqual(accountRef(usable!), {
      id: accounts[0]!.id,
      provider: 'openrouter',
      source: 'brigade',
      included: true,
    })
    // Claude Code on Haiku and Codex on GPT-6 Luna run on it too, with no Claude account; Codex's
    // own login comes first where one is (here, the Codex account above).
    const ids = async (harness: 'claude_code' | 'codex' | 'pi', model: string | null) =>
      (await usableAccounts(db, { memberId, computerId: cloud, harness, model })).map((a) => a.id)
    assert.deepEqual(await ids('claude_code', 'claude-haiku-5-5'), [accounts[0]!.id])
    assert.deepEqual(await ids('claude_code', null), [])
    assert.deepEqual(await ids('claude_code', 'claude-sonnet-5-5'), [])
    assert.deepEqual(await ids('pi', 'claude-haiku-5-5'), [])
    assert.deepEqual(await ids('pi', 'openrouter/x-ai/grok-4.7'), [])
    assert.deepEqual(await ids('pi', 'openrouter/google/gemini-3.8-flash'), [accounts[0]!.id])
    const luna = await ids('codex', 'gpt-6-luna')
    assert.equal(luna.length, 1)
    assert.ok(!luna.includes(accounts[0]!.id))
    // A settled call shows on its usage meter.
    const call = await ai.reserveCall({
      workspaceId,
      organizationId: org,
      computerId: cloud,
      model: HAIKU,
      inputTokens: HAIKU.contextTokens,
    })
    assert.ok(call.ok)
    await ai.settleCall(call.callId, { costUsd: 1 })
    const account = await prisma.account.findUniqueOrThrow({ where: { id: accounts[0]!.id } })
    const usage = account.lastUsage as { window: string; utilization: number; resetsAt: string }[]
    assert.equal(usage[0]!.window, INCLUDED_AI_WINDOW)
    assert.equal(usage[0]!.utilization, 0.1)
    assert.equal(usage[0]!.resetsAt, end.toISOString())
  })

  test('without a paid plan or Brigade’s key, nothing is provisioned', async () => {
    await prisma.account.deleteMany({ where: { workspaceId, included: true } })
    paid = false
    await ai.ensureIncludedAI(workspaceId)
    paid = true
    ai.includedSource.key = () => undefined
    await ai.ensureIncludedAI(workspaceId)
    ai.includedSource.key = sources.key
    assert.equal(await prisma.account.count({ where: { workspaceId, included: true } }), 0)
  })
})
