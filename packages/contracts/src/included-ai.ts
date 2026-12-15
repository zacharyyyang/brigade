// AI included (docs/included-ai.md): the plan's monthly AI credits, which teammates spend on Pi
// through Brigade's own OpenRouter key. The key stays on the API: a cloud computer's runner calls
// the API's proxy (/runner/included-ai/v1) with its own token, and the API meters each call
// against the workspace's credits for its billing period, strictly, whatever runs at once.
/** What a plan includes each billing period, in USD of OpenRouter's prices. No overage. */
export const INCLUDED_AI_CREDIT_USD = 10

/**
 * The wire protocol a model's harness speaks to the proxy, and the OpenRouter endpoint it goes to:
 * Pi OpenAI's chat completions, Claude Code Anthropic's Messages, Codex OpenAI's Responses.
 */
export type IncludedProtocol = 'chat' | 'messages' | 'responses'

/** The proxy's path, under /runner/included-ai/v1, and OpenRouter's, under /api/v1, per protocol. */
export const INCLUDED_PROTOCOL_PATHS: Record<IncludedProtocol, string> = {
  chat: '/chat/completions',
  messages: '/messages',
  responses: '/responses',
}

/**
 * A model AI included runs, with the most a million tokens may cost on it, in USD: what the API
 * reserves before each call, and what OpenRouter may route it at (its `provider.max_price`), so
 * a call never costs more per token than was reserved. About 1.5× OpenRouter's list price, for
 * its providers' spread, and never below its dearest input or output rate (a long-context tier,
 * a cache write), which a call may be billed at.
 */
export type IncludedModel = {
  /**
   * As teammates name it, the harness's own id: for Pi `openrouter/` and OpenRouter's id
   * (HARNESS_MODELS.pi), for Claude Code and Codex the vendor's (claude-haiku-5-5, gpt-6-luna).
   */
  id: string
  /** The harness that runs it on the included account. */
  harness: 'pi' | 'claude_code' | 'codex'
  /** What the harness sends the proxy, and the proxy OpenRouter. */
  protocol: IncludedProtocol
  /** OpenRouter's own id, as the request to OpenRouter names it. */
  openRouterId: string
  /** USD per million input tokens, and per million output (reasoning included). */
  maxPrice: { input: number; output: number }
  /** The most it writes in one answer, when the request asks for more or says nothing. */
  maxOutput: number
  /** Its context window on OpenRouter: the most input a call may bill, which is reserved. */
  contextTokens: number
}

/**
 * The models AI included runs, the default first: models that work well on long agent sessions at
 * a price $10 a month lasts on (a turn of a few dozen calls costs cents). Each through its own
 * harness: Pi for OpenRouter's catalog, Claude Code for Claude Haiku, Codex for GPT-6 Luna, one
 * included account for all. Larger Claude, GPT and Gemini models cost 10 to 50 times more: a member
 * brings their own account for those.
 */
export const INCLUDED_MODELS: readonly IncludedModel[] = [
  // Default: capable and very cheap ($0.07 in, $1.40 out per million on OpenRouter).
  {
    id: 'openrouter/z-ai/glm-5.3',
    harness: 'pi',
    protocol: 'chat',
    openRouterId: 'z-ai/glm-5.3',
    maxPrice: { input: 0.11, output: 2.1 },
    maxOutput: 32_768,
    contextTokens: 1_048_576,
  },
  // Moonshot's strongest Kimi, for harder work ($0.25 in, $8.80 out).
  {
    id: 'openrouter/moonshotai/kimi-k3.1-pro',
    harness: 'pi',
    protocol: 'chat',
    openRouterId: 'moonshotai/kimi-k3.1-pro',
    maxPrice: { input: 0.38, output: 13.2 },
    maxOutput: 32_768,
    contextTokens: 1_048_576,
  },
  // Very fast and nearly free, for simple tasks ($0.15 in, $0.20 out).
  {
    id: 'openrouter/deepseek/deepseek-v4.1-flash',
    harness: 'pi',
    protocol: 'chat',
    openRouterId: 'deepseek/deepseek-v4.1-flash',
    maxPrice: { input: 0.23, output: 0.72 },
    maxOutput: 32_768,
    contextTokens: 1_048_576,
  },
  // Google's fast Gemini through Pi ($0.825 in, $4.125 out, reasoning at the output rate).
  {
    id: 'openrouter/google/gemini-3.8-flash',
    harness: 'pi',
    protocol: 'chat',
    openRouterId: 'google/gemini-3.8-flash',
    maxPrice: { input: 1.24, output: 6.19 },
    maxOutput: 32_768,
    contextTokens: 1_048_576,
  },
  // Claude Haiku 5.5 in Claude Code, on Anthropic's Messages ($0.10 in, $0.50 out; past 100k
  // tokens of prompt $0.50 in and $2.50 out, a one-hour cache write there $1).
  {
    id: 'claude-haiku-5-5',
    harness: 'claude_code',
    protocol: 'messages',
    openRouterId: 'anthropic/claude-haiku-5.5',
    maxPrice: { input: 1, output: 2.5 },
    maxOutput: 32_768,
    contextTokens: 1_000_000,
  },
  // GPT-6 Luna in Codex, on OpenAI's Responses ($0.10 in, $0.50 out; past 272k tokens of prompt
  // $0.20 in and $0.75 out, a cache write there $0.25).
  {
    id: 'gpt-6-luna',
    harness: 'codex',
    protocol: 'responses',
    openRouterId: 'openai/gpt-6-luna',
    maxPrice: { input: 0.25, output: 0.75 },
    maxOutput: 32_768,
    contextTokens: 1_050_000,
  },
]

/** What a teammate provisioned on AI included runs (ensureIncludedAI). */
export const INCLUDED_DEFAULT_MODEL = 'openrouter/z-ai/glm-5.3'

/** The model AI included runs for a teammate's model id (its harness's own), or undefined. */
export const includedModel = (model: string | null | undefined) =>
  INCLUDED_MODELS.find((m) => m.id === model)

/** The same by OpenRouter's own id (Pi's requests to the proxy name it so). */
export const includedModelByOpenRouterId = (id: string) =>
  INCLUDED_MODELS.find((m) => m.openRouterId === id)

/** "3d 4h 5m": how long until `at`, as the runner reads "resets in" (EventMapper.exhaustedBy). */
export function resetsIn(at: Date, now = Date.now()) {
  const minutes = Math.max(1, Math.ceil((at.getTime() - now) / 60_000))
  const d = Math.floor(minutes / 1440)
  const h = Math.floor((minutes % 1440) / 60)
  const m = minutes % 60
  return [d && `${d}d`, h && `${h}h`, m && `${m}m`].filter(Boolean).join(' ')
}

/**
 * The proxy's 402 once the period's credits are used up. The runner reads it as out of credits
 * (EventMapper.outOfCredits: the thread pauses at once) until "resets in" (exhaustedBy).
 */
export const includedUsedUp = (resetsAt: Date, now?: number) =>
  `Insufficient credits: this workspace's AI included credits for this billing period are used up. They reset in ${resetsIn(resetsAt, now)}.`

/** The proxy's 402 without a paid AI included plan: out of credits too, with no reset to wait for. */
export const INCLUDED_NO_PLAN =
  'Payment required: AI included comes with the AI included plan, which this workspace does not have now. An owner or admin can subscribe in Settings › Billing.'

/** The usage window an included account reports (Account.lastUsage): the period's credits. */
export const INCLUDED_AI_WINDOW = 'included_credits'

/**
 * GET /api/included-ai: the workspace's AI included, for Settings › Billing and the accounts page.
 * available: this Brigade offers it (its OpenRouter key is set). active: the workspace has a paid
 * AI included plan now. The amounts are this billing period's, in USD; null without an active plan.
 */
export type IncludedAiStatus = {
  available: boolean
  active: boolean
  period: { start: string; end: string } | null
  creditUsd: number
  /** Settled calls' cost. */
  spentUsd: number
  /** Calls under way, at most what they may cost. */
  reservedUsd: number
  /** What is left to start calls with: credit − spent − reserved, never below 0. */
  remainingUsd: number
  /** The included account on the cloud computer, once provisioned. */
  accountId: string | null
  /** The models it runs (teammate model ids), default first. */
  models: string[]
}
