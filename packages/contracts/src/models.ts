// The models a teammate can run, per harness. The single list: the teammate form's
// picker, the API's validation and the labels shown elsewhere all read it. To add a
// model when it's released, add a line to its harness below; order is display order.
import type { Effort, HarnessId, TeammateHarness } from './runner.js'

export type HarnessModel = {
  /** What the harness CLI takes as its model (Claude Code `--model`, Codex `-m`). */
  id: string
  /** As the vendor names it in its own picker. */
  label: string
  description: string
  /**
   * The effort the CLI runs it at when Brigade sends none, from the vendor's docs
   * (Claude Code's model config, OpenAI's model guide). Unset where they don't say.
   */
  effort?: Effort
  /**
   * The efforts the model takes, lowest first, where they differ from the usual Low to Max
   * (USUAL_EFFORTS): fewer for Antigravity's models, which each have their own thinking levels,
   * more for one that takes Ultra or Persistent. Another effort runs at the nearest of these.
   */
  efforts?: readonly Effort[]
}

const CLAUDE_MODELS = [
  {
    id: 'claude-opus-5-6',
    label: 'Opus 5.6',
    description: 'For complex coding, analysis and long tasks.',
    effort: 'medium',
  },
  {
    id: 'claude-opus-5-5',
    label: 'Opus 5.5',
    description: 'Previous Opus model.',
    effort: 'medium',
  },
  {
    id: 'claude-fable-5-2',
    label: 'Fable 5.2',
    description: 'Anthropic’s most capable model, for the hardest long tasks.',
    effort: 'high',
  },
  {
    id: 'claude-fable-5-1',
    label: 'Fable 5.1',
    description: 'Previous Fable model.',
    effort: 'high',
  },
  {
    id: 'claude-sonnet-5-6',
    label: 'Sonnet 5.6',
    description: 'Fast and capable for everyday coding and agent work.',
    effort: 'medium',
  },
  {
    id: 'claude-sonnet-5-5',
    label: 'Sonnet 5.5',
    description: 'Previous Sonnet model.',
    effort: 'medium',
  },
  {
    id: 'claude-haiku-5-5',
    label: 'Haiku 5.5',
    description: 'Fastest and cheapest, for simple tasks.',
    effort: 'medium',
  },
  {
    id: 'claude-mythos-1',
    label: 'DeepSeek · V4.1 Flash (GenUR)',
    description: 'GenUR CC Multi shell → deepseek-v4.1-flash-1214.',
    effort: 'medium',
  },
  {
    id: 'claude-mythos-2',
    label: 'Gemini · 3.8 Flash (GenUR)',
    description: 'GenUR CC Multi shell → gemini-3.8-flash.',
    effort: 'medium',
  },
  {
    id: 'claude-mythos-4',
    label: 'Gemini · 4 Argon (GenUR)',
    description: 'GenUR CC Multi shell → gemini-4-argon.',
    effort: 'medium',
  },
  {
    id: 'claude-mythos-8',
    label: 'Gemini · 4 Hydrogen 1M (GenUR)',
    description: 'GenUR CC Multi shell → gemini-4-hydrogen (1M).',
    effort: 'medium',
  },
  {
    id: 'claude-mythos-9',
    label: 'Gemini · 4 Neon 1M (GenUR)',
    description: 'GenUR CC Multi shell → gemini-4-neon (1M).',
    effort: 'medium',
  },
  {
    id: 'claude-mythos-7',
    label: 'Kimi · K3.1 Pro (GenUR)',
    description: 'GenUR CC Multi shell → kimi-k3.1-pro.',
    effort: 'medium',
  },
] as const satisfies readonly HarnessModel[]

const CODEX_MODELS = [
  // <codex-models:start>
  // Upstream's list and wording; the default efforts and GPT-6.1 Terra as `codex debug models` gives
  // them on this computer (this fork). Keep `efforts` when syncing: the sync script predates it.
  {
    id: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    description: 'Latest workhorse model for coding and everyday work.',
    effort: 'low',
  },
  {
    id: 'gpt-6.3-astra',
    label: 'GPT-6.3 Astra',
    description: 'Latest frontier model for the most demanding work.',
    effort: 'medium',
    // As Codex's model list gives it on a ChatGPT account: Ultra (Max, handing parts of the work
    // to sub-agents) and Persistent (more time on one message, for hours) besides the usual five.
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  },
  {
    id: 'gpt-6.2-astra',
    label: 'GPT-6.2 Astra',
    description: 'Previous frontier model.',
    effort: 'low',
  },
  {
    id: 'gpt-6.1-terra',
    label: 'GPT-6.1 Terra',
    description: 'Efficient model that excels at visual understanding and computer use.',
    effort: 'low',
  },
  {
    id: 'gpt-6.1-sol',
    label: 'GPT-6.1 Sol',
    description: 'Previous workhorse model.',
    effort: 'medium',
  },
  {
    id: 'gpt-6-astra',
    label: 'GPT-6 Astra',
    description: 'Older generation frontier model.',
    effort: 'medium',
  },
  {
    id: 'gpt-6-sol',
    label: 'GPT-6 Sol',
    description: 'Older generation workhorse model.',
    effort: 'medium',
  },
  {
    id: 'gpt-6-luna',
    label: 'GPT-6 Luna',
    description: 'Fast and affordable model for easier tasks.',
    effort: 'medium',
  },
  {
    id: 'gpt-5.6-sol',
    label: 'GPT-5.6 Sol',
    description: 'Older generation workhorse model.',
    effort: 'low',
  },
  {
    id: 'gpt-5.6-terra',
    label: 'GPT-5.6 Terra',
    description: 'Older balanced model for straightforward work.',
    effort: 'medium',
  },
  {
    id: 'gpt-5.6-luna',
    label: 'GPT-5.6 Luna',
    description: 'Older fast and efficient model.',
    effort: 'medium',
  },
  // <codex-models:end>
] as const satisfies readonly HarnessModel[]

// Antigravity's own Gemini models, as `agy acp` names them (its session's `model` option); the
// thinking level goes on the model's id (antigravityModelId). Only Gemini: Google offers its
// other models only to its own and a few named editors' clients.
const ANTIGRAVITY_MODELS = [
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    description: 'Google’s newest Gemini, on Google AI Pro and Ultra plans as Google opens it.',
    effort: 'high',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash',
    description: 'Fast Gemini for everyday coding and agent work.',
    effort: 'high',
    efforts: ['low', 'medium', 'high'],
  },
] as const satisfies readonly HarnessModel[]

/** What starts the id of a model Pi runs on an OpenRouter account: `openrouter/<OpenRouter's id>`. */
export const OPENROUTER_PREFIX = 'openrouter/'

// Models Pi runs on an OpenRouter account (an API key the person pays OpenRouter for), as
// `openrouter/` and OpenRouter's own id: chosen for tool use over long agent sessions, each in Pi's
// own OpenRouter catalog (@earendil-works/pi-ai's openrouter.models), which Pi only runs a model
// from. Their efforts are the thinking levels that catalog gives each.
const OPENROUTER_MODELS = [
  {
    id: 'openrouter/anthropic/claude-opus-5.5',
    label: 'Claude Opus 5.5 (OpenRouter)',
    description: 'Anthropic’s Opus 5.5, billed to your OpenRouter credits.',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    id: 'openrouter/moonshotai/kimi-k3.1-pro',
    label: 'Kimi K3.1 Pro',
    description: 'Moonshot’s strongest Kimi, for long agentic coding work.',
    efforts: ['low', 'high', 'max'],
  },
  {
    id: 'openrouter/z-ai/glm-5.3',
    label: 'GLM 5.3',
    description: 'Z.ai’s open-weight model: capable and inexpensive.',
    efforts: ['low', 'high', 'max'],
  },
  {
    id: 'openrouter/qwen/qwen3.8-max-0902',
    label: 'Qwen3.8 Max',
    description: 'Alibaba’s largest Qwen.',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'openrouter/x-ai/grok-4.7',
    label: 'Grok 4.7',
    description: 'xAI’s latest Grok.',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'openrouter/google/gemini-4-argon',
    label: 'Gemini 4 Argon',
    description: 'Google’s Gemini 4, through Google’s API.',
    efforts: ['low', 'medium', 'high'],
  },
  {
    id: 'openrouter/google/gemini-3.8-flash',
    label: 'Gemini 3.8 Flash (OpenRouter)',
    description: 'Google’s fast Gemini for everyday coding and agent work.',
    efforts: ['low', 'medium', 'high'],
  },
  {
    id: 'openrouter/deepseek/deepseek-v4.1-flash',
    label: 'DeepSeek V4.1 Flash',
    description: 'Very fast and very cheap, for simple tasks.',
    efforts: ['low', 'high', 'max'],
  },
] as const satisfies readonly HarnessModel[]

/**
 * What starts the id of a model Pi runs on an OpenAI-compatible endpoint: `endpoint/<account
 * id>/<the endpoint's own id>`. Its models are the account's (Account.endpoint), listed at its
 * sign-in, not HARNESS_MODELS: the account id says which endpoint it runs on.
 */
export const ENDPOINT_PREFIX = 'endpoint/'
const ENDPOINT_MODEL = /^endpoint\/([A-Za-z0-9_-]{1,64})\/(.{1,200})$/s

/** A model of an OpenAI-compatible endpoint's account, as a teammate's model. */
export const endpointModel = (accountId: string, model: string) =>
  `${ENDPOINT_PREFIX}${accountId}/${model}`

/** The account and the endpoint's own id of an endpoint's model; undefined for any other model. */
export const parseEndpointModel = (model: string | null | undefined) => {
  const match = model ? ENDPOINT_MODEL.exec(model) : null
  return match ? { accountId: match[1]!, model: match[2]! } : undefined
}

/** Models missing from the pinned @earendil-works/pi-ai catalog. */
const PI_MISSING_MODELS: ReadonlySet<string> = new Set([
  'gpt-6.3-astra',
  'claude-opus-5-6',
  'claude-sonnet-5-6',
])

export const HARNESS_MODELS = {
  claude_code: CLAUDE_MODELS,
  codex: CODEX_MODELS,
  // Keep older selections recognizable. piRunsOn restricts runs to OpenRouter and endpoints.
  pi: [
    ...CLAUDE_MODELS.filter((m) => !PI_MISSING_MODELS.has(m.id)),
    ...CODEX_MODELS.filter((m) => !PI_MISSING_MODELS.has(m.id)),
    ...OPENROUTER_MODELS,
  ],
  antigravity: ANTIGRAVITY_MODELS,
} as const satisfies Record<TeammateHarness, readonly HarnessModel[]>

/** What a Pi teammate on Default runs: Pi has no account default of its own to fall back on. */
export const PI_DEFAULT_MODEL = 'claude-opus-5-5'

/**
 * What a Codex teammate on Default runs, and the image tool. The Codex adapter's
 * own default (GPT-5.5) was retired for ChatGPT sign-ins on 2026-10-14.
 */
export const CODEX_DEFAULT_MODEL = 'gpt-6.2-sol'

/**
 * What a Codex teammate on Default runs on a ChatGPT plan that has no GPT-6.2 in Codex: Free and
 * Go, which Codex refuses it on ("The 'gpt-6.2-sol' model is not supported when using Codex with
 * a ChatGPT account"). The model OpenAI's model guide names for those plans.
 */
export const CODEX_SMALL_PLAN_MODEL = 'gpt-6-luna'

/** The ChatGPT plans (Codex's `planType`) whose Codex runs no GPT-6.2 model. */
export const CODEX_SMALL_PLANS: readonly string[] = ['free', 'go']

/**
 * What an Antigravity teammate on Default runs: the model `agy` itself starts on, named so a
 * thread's effort has a model to go on.
 */
export const ANTIGRAVITY_DEFAULT_MODEL = 'gemini-3.8-flash'

/** The model a turn asks for: on Default, Claude Code runs the account's own, the others ours. */
export const runModel = (harness: TeammateHarness, model: string | null) =>
  model ??
  (harness === 'codex'
    ? CODEX_DEFAULT_MODEL
    : harness === 'pi'
      ? PI_DEFAULT_MODEL
      : harness === 'antigravity'
        ? ANTIGRAVITY_DEFAULT_MODEL
        : null)

/** The efforts every model takes, unless its own list says otherwise: Low to Max. */
export const USUAL_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly Effort[]

/** One of those: what a harness takes when no model of it takes Ultra or Persistent. */
export type UsualEffort = (typeof USUAL_EFFORTS)[number]

/** The efforts a model takes: its own list, else the usual five (also for a model not listed). */
const effortsOf = (model: HarnessModel | undefined): readonly Effort[] =>
  model?.efforts?.length ? model.efforts : USUAL_EFFORTS

/**
 * The levels the effort slider offers for a thread on this model: Low to Max, and Ultra and
 * Persistent where the model takes them. A model with fewer levels of its own (Antigravity's) still
 * shows all five, and runs the nearest it takes.
 */
export const effortLevels = (harness: TeammateHarness, model: string | null): readonly Effort[] => {
  const id = runModel(harness, model)
  const models: readonly HarnessModel[] = HARNESS_MODELS[harness]
  const takes = effortsOf(models.find((m) => m.id === id))
  return EFFORTS.map((e) => e.id).filter(
    (e) => (USUAL_EFFORTS as readonly Effort[]).includes(e) || takes.includes(e),
  )
}

/**
 * The effort a model runs at: the one asked for where it takes it, else the nearest it takes (a
 * tie goes to the lower), and its own when none is asked for.
 */
export const modelEffort = (
  harness: TeammateHarness,
  model: string | null,
  effort: Effort | null,
): Effort | null => {
  const id = runModel(harness, model)
  const models: readonly HarnessModel[] = HARNESS_MODELS[harness]
  const known = models.find((m) => m.id === id)
  const wanted = effort ?? known?.effort ?? null
  const takes = effortsOf(known)
  if (!wanted || takes.includes(wanted)) return wanted
  const rank = (e: Effort) => EFFORTS.findIndex((x) => x.id === e)
  return [...takes].sort(
    (a, b) =>
      Math.abs(rank(a) - rank(wanted)) - Math.abs(rank(b) - rank(wanted)) || rank(a) - rank(b),
  )[0]!
}

/**
 * What `agy acp` takes as its model (session/set_model): the model's id with its thinking level,
 * as `agy models` lists them (gemini-3.8-flash-high).
 */
export const antigravityModelId = (model: string | null, effort: Effort | null) => {
  const id = runModel('antigravity', model)!
  const level = modelEffort('antigravity', model, effort)
  return level ? `${id}-${level}` : id
}

/**
 * A harness as the database keeps it (its Harness enum, which Account.provider shares): a
 * TeammateHarness, or a login only an account has (openrouter), which no teammate row holds.
 */
export type StoredHarness = TeammateHarness | HarnessId

/**
 * A stored harness as a teammate runs it: the API takes only a TeammateHarness for a teammate, so
 * any other value (an account's login) reads as Claude Code, the database's default.
 */
export const teammateHarness = (harness: StoredHarness): TeammateHarness =>
  harness === 'openrouter' || harness === 'endpoint' ? 'claude_code' : harness

/**
 * The login a teammate's turns run on: Claude Code's and Codex's own, and for Pi the login of its
 * model's vendor. Accounts, usage and limits are the login's; the harness only runs the turns.
 */
export const loginOf = (harness: StoredHarness, model: string | null): HarnessId => {
  if (harness !== 'pi') return harness
  const id = runModel(harness, model)
  if (id?.startsWith(OPENROUTER_PREFIX)) return 'openrouter'
  if (parseEndpointModel(id)) return 'endpoint'
  return CODEX_MODELS.some((m) => m.id === id) ? 'codex' : 'claude_code'
}

/**
 * A login's vendor, as people know it: Claude, Codex (ChatGPT), Antigravity (Google) or
 * OpenRouter.
 */
export const loginName = (login: HarnessId) =>
  login === 'codex'
    ? 'Codex'
    : login === 'antigravity'
      ? 'Antigravity'
      : login === 'openrouter'
        ? 'OpenRouter'
        : login === 'endpoint'
          ? 'OpenAI-compatible endpoint'
          : 'Claude'

/** The harness as its vendor names it. */
export const harnessName = (harness: TeammateHarness) =>
  harness === 'codex'
    ? 'Codex'
    : harness === 'pi'
      ? 'Pi'
      : harness === 'antigravity'
        ? 'Antigravity'
        : 'Claude Code'

/** A teammate's model: null is Default (runModel). */
export const isHarnessModel = (harness: TeammateHarness, model: string | null) =>
  model === null ||
  HARNESS_MODELS[harness].some((m) => m.id === model) ||
  // An endpoint's models are its account's: only Pi runs them.
  (harness === 'pi' && !!parseEndpointModel(model))

/** Every harness a teammate can run on, as TeammateHarness lists them. */
const HARNESS_IDS = Object.keys(HARNESS_MODELS) as readonly TeammateHarness[]

/** A harness and one of its models: what a teammate's turns run on. */
export type HarnessRun = { harness: TeammateHarness; model: string | null }

/**
 * What a thread runs its starting teammate on: the harness and model picked for the thread
 * (Session.harness, Session.model), while that harness still lists the model, else the teammate's
 * own. Another harness than the teammate's runs on its own login, in a new session told the
 * conversation so far, as when a teammate is moved to another harness.
 */
export const threadRun = (
  teammate: { harness: StoredHarness; model: string | null },
  thread: { harness: string | null; model: string | null },
): HarnessRun => {
  const harness = (HARNESS_IDS as readonly string[]).includes(thread.harness ?? '')
    ? (thread.harness as TeammateHarness)
    : null
  return harness && thread.model && isHarnessModel(harness, thread.model)
    ? { harness, model: thread.model }
    : { harness: teammateHarness(teammate.harness), model: teammate.model }
}

/** The vendor's name for a model id, or the id itself for one no longer listed. */
export const modelLabel = (harness: TeammateHarness, model: string | null) =>
  model === null
    ? 'Default'
    : (HARNESS_MODELS[harness].find((m) => m.id === model)?.label ??
      parseEndpointModel(model)?.model ??
      model)

/** A thread's effort choices, lowest first, as Claude Code and Codex name them. */
export const EFFORTS = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra high' },
  { id: 'max', label: 'Max' },
  { id: 'ultra', label: 'Ultra' },
  { id: 'persistent', label: 'Persistent' },
] as const satisfies readonly { id: Effort; label: string }[]

/** An effort's name, or Default for none. */
export const effortLabel = (effort: Effort | null) =>
  EFFORTS.find((e) => e.id === effort)?.label ?? 'Default'

/**
 * The effort a thread with none runs at, for the slider's Default mark: the model's own,
 * else Medium, the level of today's models (and a guess for the account's own model).
 */
export const defaultEffort = (harness: TeammateHarness, model: string | null): Effort => {
  const id = runModel(harness, model)
  const models: readonly HarnessModel[] = HARNESS_MODELS[harness]
  return models.find((m) => m.id === id)?.effort ?? 'medium'
}
