// AI included's proxy to OpenRouter (docs/included-ai.md, src/included-ai.ts), for the harnesses on
// a cloud computer's included account, each in its own protocol, at
//   POST /runner/included-ai/v1/chat/completions   Pi (OpenAI's chat completions)
//   POST /runner/included-ai/v1/messages           Claude Code (Anthropic's Messages)
//   POST /runner/included-ai/v1/responses          Codex (OpenAI's Responses)
// authenticated by the runner's own token (`authorization: Bearer`, or `x-api-key` on Messages,
// as Anthropic's clients send it). The runner never hands that token to a harness's process: it
// relays them locally on a token of their own. Brigade's OpenRouter key is
// added here and never leaves the API. Each call:
// - runs only an included model, on its own protocol (INCLUDED_MODELS), never a fallback list, a
//   plugin, a server tool (web search, code execution…), a faster tier or several answers, routed
//   only to providers at its highest price (provider.max_price);
// - reserves the most it may cost before it goes out, and writes no more than that pays for
//   (max_tokens, max_output_tokens), refused with 402 once the period's credits are used up: the
//   runner reads it as out of credits and pauses the thread until "resets in";
// - is settled at what OpenRouter says it cost (usage.cost), read from its answer as it passes.
// On Cloudflare the front sends it to the API Worker's own isolates, not the Api object
// (src/front.ts): answers stream for minutes and requests weigh megabytes.
import {
  INCLUDED_NO_PLAN,
  INCLUDED_PROTOCOL_PATHS,
  includedModel,
  includedModelByOpenRouterId,
  includedUsedUp,
  type IncludedModel,
  type IncludedProtocol,
} from '@brigade/contracts'
import { Hono, type Context } from 'hono'
import { prisma } from '../db.js'
import { authenticateRunner } from '../hub.js'
import {
  callsUnderWay,
  includedAvailable,
  includedSource,
  onThisClient,
  reserveCall,
  settleCall,
  type CallResult,
} from '../included-ai.js'

const OPENROUTER = 'https://openrouter.ai/api/v1'
/** A request's most: a long conversation with pictures stays well under it. */
export const MAX_BODY = 32 * 1024 * 1024
/** How long OpenRouter may take to start answering. */
const START_MS = 120_000

type Runner = NonNullable<Awaited<ReturnType<typeof authenticateRunner>>>
type Ctx = Context<{ Variables: { runner: Runner } }>

/** Anthropic's error types, by status, as Claude Code reads them. */
const ANTHROPIC_ERRORS: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  503: 'overloaded_error',
}

/**
 * An error as the protocol's API gives it: OpenAI's (`error.message`), which Pi's and Codex's
 * clients read, or Anthropic's (`type: "error"`, `error.type`), which Claude Code reads.
 */
export const failureBody = (protocol: IncludedProtocol, status: number, message: string) =>
  protocol === 'messages'
    ? { type: 'error', error: { type: ANTHROPIC_ERRORS[status] ?? 'api_error', message } }
    : { error: { message, code: status } }

const failure = (c: Ctx, status: number, message: string, protocol: IncludedProtocol = 'chat') =>
  c.json(failureBody(protocol, status, message), status as never)

/** OpenRouter refused Brigade's own key or account (its credits, say): not the workspace's doing. */
const UNAVAILABLE = "Brigade's included AI is unavailable right now. Try again in a few minutes."

const num = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined

/** Only providers at the model's highest price, the cheapest first. */
const providerLimit = (model: IncludedModel) => ({
  sort: 'price',
  max_price: { request: 0, prompt: model.maxPrice.input, completion: model.maxPrice.output },
})

const pick = (body: Record<string, unknown>, keys: readonly string[]) =>
  Object.fromEntries(keys.filter((key) => Object.hasOwn(body, key)).map((key) => [key, body[key]]))

/**
 * The tools a request may give the model: those its harness runs itself (functions), never one
 * OpenRouter or the vendor runs and bills apart (web search, code execution, MCP, OpenRouter's
 * `openrouter:*`). The first other tool's type, or undefined when all are allowed.
 */
export function refusedTool(tools: unknown, allowed: readonly (string | undefined)[]) {
  if (tools === undefined || tools === null) return undefined
  if (!Array.isArray(tools)) return 'tools'
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') return 'tools'
    const type = (tool as { type?: unknown }).type
    if (type !== undefined && typeof type !== 'string') return 'tools'
    if (!allowed.includes(type)) return type ?? 'tools'
  }
  return undefined
}

/** Chat completions: function tools only. */
const CHAT_TOOLS = ['function'] as const
/** Anthropic's Messages: custom tools (no type, or `custom`) only. */
const MESSAGES_TOOLS = [undefined, 'custom'] as const
/** OpenAI's Responses: functions, Codex's freeform tools and its local shell, all run by Codex. */
const RESPONSES_TOOLS = ['function', 'custom', 'local_shell'] as const

/**
 * The request as it goes to OpenRouter's chat completions: the model's own id, its answer capped at
 * what the reservation pays for, its cost reported, only providers at the model's highest price,
 * and none of what would spend more than was reserved (another model, a plugin such as web search,
 * several answers).
 */
export function upstreamBody(
  body: Record<string, unknown>,
  model: IncludedModel,
  openRouterId: string,
  maxOutput: number,
) {
  // Keep the Pi chat fields only. An arbitrary runner request must never enable paid extras.
  const rest = pick(body, [
    'messages',
    'tools',
    'tool_choice',
    'parallel_tool_calls',
    'stream',
    'temperature',
    'top_p',
    'stop',
    'reasoning',
    'response_format',
    'seed',
    'frequency_penalty',
    'presence_penalty',
  ])
  const maxCompletion = body.max_completion_tokens
  return {
    ...rest,
    model: openRouterId,
    ...(maxCompletion !== undefined
      ? { max_completion_tokens: maxOutput }
      : { max_tokens: maxOutput }),
    usage: { include: true },
    ...(rest.stream === true ? { stream_options: { include_usage: true } } : {}),
    provider: providerLimit(model),
  }
}

/** Anthropic's least thinking budget: a request that cannot afford it runs without thinking. */
const MIN_THINKING = 1_024

/**
 * The request as it goes to OpenRouter's Messages (Claude Code's): its fields that cost nothing
 * apart, `max_tokens` at what the reservation pays for (a thinking budget kept under it), and the
 * same routing. Dropped: `speed` (fast is billed at a premium), `service_tier`, `models` and
 * `fallbacks`, `plugins`, `mcp_servers`, server-tool settings, `provider` and `route`.
 */
export function messagesBody(
  body: Record<string, unknown>,
  model: IncludedModel,
  maxOutput: number,
) {
  const rest = pick(body, [
    'messages',
    'system',
    'stream',
    'temperature',
    'top_p',
    'top_k',
    'stop_sequences',
    'tools',
    'tool_choice',
    'thinking',
    'metadata',
    'cache_control',
    'context_management',
  ])
  const output = body.output_config
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const kept = pick(output as Record<string, unknown>, ['effort', 'format'])
    if (Object.keys(kept).length) rest.output_config = kept
  }
  const thinking = rest.thinking as { type?: unknown; budget_tokens?: unknown } | undefined
  if (thinking && thinking.type === 'enabled' && typeof thinking.budget_tokens === 'number') {
    if (thinking.budget_tokens >= maxOutput)
      rest.thinking =
        maxOutput - 1 >= MIN_THINKING
          ? { ...thinking, budget_tokens: maxOutput - 1 }
          : { type: 'disabled' }
  }
  return {
    ...rest,
    model: model.openRouterId,
    max_tokens: maxOutput,
    provider: providerLimit(model),
  }
}

/**
 * The request as it goes to OpenRouter's Responses (Codex's): its fields that cost nothing apart,
 * `max_output_tokens` at what the reservation pays for, nothing stored, and the same routing.
 * Dropped: `service_tier` (priority is billed at a premium), `background`, `previous_response_id`
 * (OpenRouter keeps no responses), `models`, `plugins`, `max_tool_calls`, `provider`; `include`
 * keeps only the reasoning Codex sends back.
 */
export function responsesBody(
  body: Record<string, unknown>,
  model: IncludedModel,
  maxOutput: number,
) {
  const rest = pick(body, [
    'input',
    'instructions',
    'tools',
    'tool_choice',
    'parallel_tool_calls',
    'stream',
    'temperature',
    'top_p',
    'reasoning',
    'text',
    'prompt_cache_key',
  ])
  const include = Array.isArray(body.include)
    ? body.include.filter((i) => i === 'reasoning.encrypted_content')
    : []
  return {
    ...rest,
    ...(include.length ? { include } : {}),
    model: model.openRouterId,
    max_output_tokens: maxOutput,
    store: false,
    provider: providerLimit(model),
  }
}

/** The model a request names, on its protocol's endpoint: by its harness's id or OpenRouter's. */
export function requestedModel(protocol: IncludedProtocol, name: string) {
  const model =
    protocol === 'chat'
      ? includedModelByOpenRouterId(name)
      : (includedModel(name) ?? includedModelByOpenRouterId(name))
  return model?.protocol === protocol ? model : undefined
}

/** What a protocol's request asks of its answer's length. */
const requestedOutput = (protocol: IncludedProtocol, body: Record<string, unknown>) =>
  protocol === 'chat'
    ? (num(body.max_completion_tokens) ?? num(body.max_tokens))
    : protocol === 'messages'
      ? num(body.max_tokens)
      : num(body.max_output_tokens)

/** The request to OpenRouter for a protocol, or the tool type that refuses it. */
function buildUpstream(
  protocol: IncludedProtocol,
  body: Record<string, unknown>,
  model: IncludedModel,
  maxOutput: number,
) {
  if (protocol === 'messages') return messagesBody(body, model, maxOutput)
  if (protocol === 'responses') return responsesBody(body, model, maxOutput)
  return upstreamBody(body, model, model.openRouterId, maxOutput)
}

const TOOLS: Record<IncludedProtocol, readonly (string | undefined)[]> = {
  chat: CHAT_TOOLS,
  messages: MESSAGES_TOOLS,
  responses: RESPONSES_TOOLS,
}

/**
 * Anthropic's beta flags Claude Code sends that change nothing of the price, passed on: none that
 * turns on a server tool, a faster tier or files kept by the provider.
 */
const ANTHROPIC_BETAS = [
  'claude-code-',
  'interleaved-thinking-',
  'fine-grained-tool-streaming-',
  'context-management-',
  'context-1m-',
  'prompt-caching-',
  'extended-cache-ttl-',
  'token-efficient-tools-',
  'effort-',
  'structured-outputs-',
  'output-128k-',
]

/** The `anthropic-beta` header passed on: only flags of ANTHROPIC_BETAS. */
export const anthropicBetas = (header: string | undefined) =>
  (header ?? '')
    .split(',')
    .map((flag) => flag.trim())
    .filter((flag) => flag && ANTHROPIC_BETAS.some((prefix) => flag.startsWith(prefix)))
    .join(',')

const count = (value: unknown) => (typeof value === 'number' && value >= 0 ? value : undefined)

/**
 * What an answer (or one streamed event of it) says of its cost, in any of the three protocols:
 * chat completions' `usage` (prompt_tokens, completion_tokens), Messages' (`message.usage` on
 * message_start, `usage` on message_delta: input_tokens, apart from cache writes and reads, and
 * output_tokens, both running totals), Responses' (`response.usage` on response.completed), each
 * with OpenRouter's `cost`.
 */
export function readUsage(chunk: unknown, seen: CallResult) {
  if (!chunk || typeof chunk !== 'object') return
  const value = chunk as Record<string, unknown>
  const inner = [value.message, value.response].find(
    (v): v is Record<string, unknown> => !!v && typeof v === 'object',
  )
  const id = inner?.id ?? value.id
  if (typeof id === 'string' && !seen.generationId) seen.generationId = id
  const usage = (value.usage ?? inner?.usage) as Record<string, unknown> | null | undefined
  if (!usage || typeof usage !== 'object') return
  if (typeof usage.cost === 'number') seen.costUsd = usage.cost
  const input =
    count(usage.prompt_tokens) ??
    (count(usage.input_tokens) === undefined
      ? undefined
      : count(usage.input_tokens)! +
        (count(usage.cache_creation_input_tokens) ?? 0) +
        (count(usage.cache_read_input_tokens) ?? 0))
  const output = count(usage.completion_tokens) ?? count(usage.output_tokens)
  // Running totals: an event may say less than one before it did (message_delta without input).
  if (input !== undefined) seen.inputTokens = Math.max(seen.inputTokens ?? 0, input)
  if (output !== undefined) seen.outputTokens = Math.max(seen.outputTokens ?? 0, output)
}

/**
 * A streamed answer passed on as it comes, its events read on the way for the call's id and
 * usage. `onEnd` is told once, whether it ended, failed or the runner stopped reading.
 */
export function metered(
  upstream: ReadableStream<Uint8Array>,
  onEnd: (seen: CallResult, complete: boolean) => void,
  /** What is known before (the generation's id, from OpenRouter's X-Generation-Id header). */
  seen: CallResult = {},
) {
  const reader = upstream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let terminal = false
  let finalUsage = false
  let ended = false
  const end = (complete: boolean) => {
    if (ended) return
    ended = true
    onEnd(seen, complete && terminal && finalUsage)
  }
  const scan = (text: string) => {
    buffer += text
    let at: number
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim()
      buffer = buffer.slice(at + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') {
        terminal = true
        continue
      }
      if (
        seen.generationId &&
        !data.includes('"usage"') &&
        !data.includes('message_stop') &&
        !data.includes('response.completed')
      )
        continue
      try {
        const event = JSON.parse(data)
        if (event?.type === 'message_stop' || event?.type === 'response.completed') terminal = true
        // Initial Messages counters describe only the first token. Never use them as a final bill.
        if (
          event?.type === 'response.completed' ||
          event?.type === 'message_delta' ||
          (Array.isArray(event?.choices) && event.usage)
        ) {
          delete seen.costUsd
          finalUsage = !!(event.usage ?? event.response?.usage)
        }
        readUsage(event, seen)
      } catch {
        // Not JSON (a comment, a keep-alive): passed on as it is.
      }
    }
    // An event never ends: nothing of it is kept past a megabyte.
    if (buffer.length > 1024 * 1024) buffer = ''
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          scan(`${decoder.decode()}\n`)
          controller.close()
          end(true)
          return
        }
        scan(decoder.decode(value, { stream: true }))
        controller.enqueue(value)
      } catch (error) {
        end(false)
        controller.error(error)
      }
    },
    async cancel(reason) {
      end(false)
      await reader.cancel(reason).catch(() => undefined)
    },
  })
}

/**
 * What a generation cost, from OpenRouter, for an answer cut before it said: asked a few times, as
 * OpenRouter writes it down a moment after the answer ends. `fetcher` and `waitMs` are for tests.
 */
export async function generationCost(
  id: string,
  key: string,
  options: { fetcher?: typeof fetch; waitMs?: number; tries?: number } = {},
) {
  const fetcher = options.fetcher ?? fetch
  for (let attempt = 0; attempt < (options.tries ?? 3); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, options.waitMs ?? 2_000))
    const response = await fetcher(`${OPENROUTER}/generation?id=${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${key}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null)
    if (!response?.ok) continue
    const body = (await response.json().catch(() => null)) as {
      data?: { total_cost?: unknown; tokens_prompt?: unknown; tokens_completion?: unknown }
    } | null
    if (typeof body?.data?.total_cost === 'number') return body.data.total_cost
  }
  return undefined
}

/** Seams for tests: OpenRouter's address and fetch. */
export const upstream = {
  url: OPENROUTER,
  fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
}

/**
 * The runner's token: `authorization: Bearer`, or on Messages `x-api-key`, as Anthropic's clients
 * send their key.
 */
export function runnerAuthorization(path: string, headers: Headers) {
  const bearer = headers.get('authorization') ?? undefined
  if (bearer) return bearer
  const key = path.endsWith('/v1/messages') ? headers.get('x-api-key')?.trim() : undefined
  return key ? `Bearer ${key}` : undefined
}

const protocolOf = (path: string): IncludedProtocol =>
  path.endsWith('/v1/messages') ? 'messages' : path.endsWith('/v1/responses') ? 'responses' : 'chat'

/** Which models a protocol runs, for its refusal. */
const modelsFor = (protocol: IncludedProtocol) =>
  ({
    chat: 'GLM 5.3, Kimi K3.1 Pro, DeepSeek V4.1 Flash or Gemini 3.8 Flash on Pi',
    messages: 'Claude Haiku 5.5 on Claude Code',
    responses: 'GPT-6 Luna on Codex',
  })[protocol]

/** One call in a protocol: checked, reserved, sent to OpenRouter, streamed back and settled. */
async function relay(c: Ctx, protocol: IncludedProtocol) {
  const fail = (status: number, message: string) => failure(c, status, message, protocol)
  const key = includedSource.key()
  if (!includedAvailable() || !key) return fail(404, 'AI included is not set up on this Brigade')
  const { runner } = c.var
  // Only the workspace's cloud computer: AI included is the cloud's, and a member's own computer
  // could read the runner's token there.
  const computer = await prisma.computer.findFirst({
    where: { id: runner.computerId, workspaceId: runner.workspaceId },
    select: { kind: true },
  })
  if (computer?.kind !== 'cloud')
    return fail(403, 'AI included runs on the workspace’s cloud computer only')
  if (Number(c.req.header('content-length') ?? 0) > MAX_BODY)
    return fail(413, 'This request is too large')
  const text = await c.req.text()
  if (text.length > MAX_BODY) return fail(413, 'This request is too large')
  let body: Record<string, unknown>
  try {
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
    body = parsed as Record<string, unknown>
  } catch {
    return fail(400, 'The request is not JSON')
  }
  const name = typeof body.model === 'string' ? body.model : ''
  const model = requestedModel(protocol, name)
  if (!model)
    return fail(
      400,
      `AI included does not run ${name || 'this model'} here. Pick ${modelsFor(protocol)} for this teammate, or connect an account of your own for other models.`,
    )
  const tool = refusedTool(body.tools, TOOLS[protocol])
  if (tool)
    return fail(
      400,
      `AI included does not run the ${tool} tool: only the tools the teammate runs itself. Connect an account of your own for it.`,
    )
  // Document processing and audio/video can carry separate fees. Inspect content blocks,
  // including nested tool results, without walking user-defined function schemas.
  const parts: unknown[] = [body.input, body.messages, body.system]
  let image = false
  while (parts.length) {
    const part = parts.pop()
    if (Array.isArray(part)) {
      for (const item of part) parts.push(item)
      continue
    }
    if (!part || typeof part !== 'object') continue
    const block = part as Record<string, unknown>
    if (
      typeof block.type === 'string' &&
      [
        'file',
        'input_file',
        'document',
        'audio',
        'input_audio',
        'video',
        'video_url',
        'input_video',
      ].includes(block.type)
    )
      return fail(
        400,
        'Use text or images for AI included. File, audio and video processing are not included.',
      )
    if (['image', 'image_url', 'input_image'].includes(String(block.type))) image = true
    parts.push(block.content, block.output)
  }
  const asked = requestedOutput(protocol, body)
  const reservation = await reserveCall({
    workspaceId: runner.workspaceId,
    organizationId: runner.organizationId,
    computerId: runner.computerId,
    model,
    // Its whole context window at its highest price: what a call may bill, whatever it carries.
    inputTokens: model.contextTokens,
    ...(asked ? { requestedOutput: asked } : {}),
  })
  if (!reservation.ok && reservation.reason === 'busy') {
    c.header('Retry-After', '5')
    return fail(503, 'Other AI requests are still running. Try again shortly.')
  }
  if (!reservation.ok && reservation.reason === 'model_limit')
    return fail(400, 'This model needs a larger reservation. Choose a lower-cost included model.')
  if (!reservation.ok)
    return fail(
      402,
      reservation.reason === 'no_plan' ? INCLUDED_NO_PLAN : includedUsedUp(reservation.resetsAt),
    )
  const later = onThisClient()
  const settle = (result: CallResult) =>
    later(() => settleCall(reservation.callId, result)).catch((error: unknown) =>
      console.error(`included-ai: call ${reservation.callId} not settled: ${String(error)}`),
    )
  // An incomplete response has no trustworthy final token count. Try the provider's
  // generation record, then keep the entire hold if the charge is still unknown.
  async function finish(seen: CallResult, complete: boolean, upstreamStatus: number) {
    const result = { ...seen, upstreamStatus }
    if (
      complete &&
      typeof result.costUsd === 'number' &&
      Number.isFinite(result.costUsd) &&
      result.costUsd > 0
    )
      return settle(result)
    if (result.generationId) {
      const cost = await generationCost(result.generationId, key!, { fetcher: upstream.fetch })
      if (cost !== undefined && Number.isFinite(cost) && cost > 0)
        return settle({
          generationId: result.generationId,
          upstreamStatus,
          costUsd: cost,
          source: 'generation',
          // A recovered charge does not make an interrupted stream's counters final.
          ...(complete && { inputTokens: result.inputTokens, outputTokens: result.outputTokens }),
        })
    }
    return settle({
      generationId: result.generationId,
      upstreamStatus,
      source: complete ? 'unknown' : 'interrupted',
    })
  }
  const betas = protocol === 'messages' ? anthropicBetas(c.req.header('anthropic-beta')) : ''
  let answer: Response
  try {
    const payload = buildUpstream(protocol, body, model, reservation.maxOutput)
    if (image) Object.assign(payload.provider.max_price, { image: 0 })
    answer = await upstream.fetch(`${upstream.url}${INCLUDED_PROTOCOL_PATHS[protocol]}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        // How OpenRouter names the app in its activity.
        'http-referer': 'https://www.brigade.lol',
        'x-title': 'Brigade',
        ...(protocol === 'messages' ? { 'anthropic-version': '2023-06-01' } : {}),
        ...(betas ? { 'anthropic-beta': betas } : {}),
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(START_MS),
    })
  } catch {
    await settle({ source: 'transport' })
    return fail(502, 'OpenRouter could not be reached. Try again in a moment.')
  }
  if (!answer.ok) {
    // Only explicit pre-generation refusals release the hold. A gateway error can
    // arrive after the upstream provider accepted the call.
    const error = await answer.text().catch(() => '')
    const generationId = answer.headers.get('x-generation-id') ?? undefined
    if (!generationId && [400, 401, 402, 403, 404, 413, 422, 429].includes(answer.status))
      await settle({ costUsd: 0, source: 'refused', upstreamStatus: answer.status })
    else if (generationId) await finish({ generationId }, false, answer.status)
    else await settle({ source: 'upstream', upstreamStatus: answer.status })
    if (answer.status === 401 || answer.status === 402 || answer.status === 403) {
      // Brigade's own key or credits: never the workspace's out of credits.
      console.error(`included-ai: OpenRouter refused Brigade's key (${answer.status})`)
      return fail(503, UNAVAILABLE)
    }
    return new Response(
      error ||
        JSON.stringify(
          failureBody(protocol, answer.status, `OpenRouter answered ${answer.status}`),
        ),
      {
        status: answer.status,
        headers: { 'content-type': answer.headers.get('content-type') ?? 'application/json' },
      },
    )
  }
  const generationId = answer.headers.get('x-generation-id') ?? undefined
  const known: CallResult = generationId ? { generationId } : {}
  const streamed = (answer.headers.get('content-type') ?? '').includes('text/event-stream')
  if (!streamed || !answer.body) {
    const result: CallResult = { ...known }
    const json = (await answer.json().catch(() => null)) as unknown
    readUsage(json, result)
    await finish(result, !!json, answer.status)
    return json ? c.json(json, 200) : fail(502, 'OpenRouter gave no answer')
  }
  // Streamed: settled once it ends, cut or not; the API Worker keeps its client until then.
  let done!: () => void
  callsUnderWay.set(c.req.raw, new Promise<void>((resolve) => (done = resolve)))
  const stream = metered(
    answer.body,
    (seen, complete) => {
      void finish(seen, complete, answer.status).finally(done)
    },
    known,
  )
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    },
  })
}

export const runnerIncludedAi = new Hono<{ Variables: { runner: Runner } }>()
  .use(async (c, next) => {
    const runner = await authenticateRunner(runnerAuthorization(c.req.path, c.req.raw.headers))
    if (!runner) return failure(c, 401, 'Unknown runner token', protocolOf(c.req.path))
    c.set('runner', runner)
    await next()
  })
  .post('/v1/chat/completions', (c) => relay(c, 'chat'))
  .post('/v1/messages', (c) => relay(c, 'messages'))
  .post('/v1/responses', (c) => relay(c, 'responses'))
