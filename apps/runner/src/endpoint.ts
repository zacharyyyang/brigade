// OpenAI-compatible endpoints (docs/harnesses.md, behind the pi_harness feature): an API the person
// chooses (Together, Groq, DeepInfra, their own vLLM or Ollama…), by its address and an API key,
// which Pi runs that API's models on. Its "sign-in" is the key pasted for the address the account
// was added with: the runner lists the endpoint's models with it (GET <address>/models), then keeps
// the address, the key and the models in the account's folder, readable by the runner alone, and
// backed up like the other logins (account-backups.ts). Pi runs inside the runner and calls the
// endpoint through the runner's relay (endpoint-relay.ts), which adds the key: the key never reaches
// a teammate's environment, its commands or its files, nor Pi itself. Every call the runner makes to
// an endpoint goes through endpoint-net.ts, which follows no redirect and, on a cloud computer,
// connects only to public addresses.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type AccountRef, EndpointModels } from '@brigade/contracts'
import { CLOUD } from './config.js'
import { NOT_PUBLIC, guardedFetch, reachableNow } from './endpoint-net.js'
import { commitLoginFile, keyId } from './openrouter.js'

export { privateAddress, reachable, reachableNow } from './endpoint-net.js'

/** The account's file in its folder (ACCOUNT_LOGIN_FILES): its address, key and models. */
export const ENDPOINT_FILE = 'endpoint.json'
/** What the dashboard sends for an endpoint that takes no key (a local Ollama). */
export const NO_KEY = 'none'
/** How long listing the endpoint's models waits for it. */
const LIST_MS = 15_000
/** The most of a `/models` answer read: an endpoint answering more is refused, unread past it. */
const LIST_BYTES = 2 * 1024 * 1024
/**
 * The most an endpoint's file may weigh, under the backups' 64 KiB a file (account-backups.ts): a
 * catalog that would go past it keeps its first models only, so the key is always backed up.
 */
export const ENDPOINT_FILE_MAX = 60_000

/** Per-model context/output limits reported by an OpenAI-compatible `/models` response. */
export type EndpointModelLimits = {
  contextWindow?: number
  maxTokens?: number
}

export type Endpoint = {
  baseUrl: string
  key: string
  models: string[]
  /** Optional per-model limits detected from `/models`, by model id. */
  limits?: Record<string, EndpointModelLimits>
}

/** Never let a key reach a message. */
const redact = (text: string, key: string) =>
  key && key !== NO_KEY ? text.split(key).join('[key]') : text

/** `/models` under the endpoint's address. */
const modelsUrl = (baseUrl: string) => `${baseUrl.replace(/\/+$/, '')}/models`

/** Pick the first finite integer within [min, max] from a candidate list of numeric fields. */
function pickLimit(
  record: Record<string, unknown>,
  keys: readonly string[],
  min: number,
  max: number,
): number | undefined {
  for (const key of keys) {
    const raw = record[key]
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const n = Math.floor(raw)
      if (n >= min && n <= max) return n
    }
  }
  return undefined
}

const CONTEXT_KEYS = [
  'context_length',
  'max_model_len',
  'context_window',
  'max_context_length',
  'n_ctx',
  'input_token_limit',
] as const
const OUTPUT_KEYS = ['max_output_tokens', 'max_completion_tokens', 'max_tokens'] as const

/** Parse optional contextWindow / maxTokens metadata from one `/models` entry. */
export function parseModelLimits(entry: unknown): EndpointModelLimits | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  const record = entry as Record<string, unknown>
  const nested =
    record.top_provider &&
    typeof record.top_provider === 'object' &&
    !Array.isArray(record.top_provider)
      ? (record.top_provider as Record<string, unknown>)
      : undefined
  const contextWindow =
    pickLimit(record, CONTEXT_KEYS, 1_024, 4_000_000) ??
    (nested ? pickLimit(nested, CONTEXT_KEYS, 1_024, 4_000_000) : undefined)
  const maxTokens =
    pickLimit(record, OUTPUT_KEYS, 256, 512_000) ??
    (nested ? pickLimit(nested, OUTPUT_KEYS, 256, 512_000) : undefined)
  if (contextWindow === undefined && maxTokens === undefined) return undefined
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  }
}

/**
 * The endpoint's models and any per-model limits reported by its `/models` response.
 */
export async function listModelsWithLimits(
  baseUrl: string,
  key: string,
  fetcher: typeof fetch = guardedFetch,
  resolve?: (host: string) => Promise<string[]>,
): Promise<{ models: string[]; limits?: Record<string, EndpointModelLimits> }> {
  if (!(await reachableNow(baseUrl, CLOUD, resolve))) throw new Error(NOT_PUBLIC)
  let response: Response
  try {
    response = await fetcher(modelsUrl(baseUrl), {
      headers: {
        accept: 'application/json',
        ...(key && key !== NO_KEY ? { authorization: `Bearer ${key}` } : {}),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(LIST_MS),
    })
  } catch (error) {
    throw new Error(
      `Could not reach ${new URL(baseUrl).host}: ${redact(error instanceof Error ? error.message : String(error), key)}`,
    )
  }
  if (response.status === 401 || response.status === 403)
    throw new Error('The endpoint refused this key.')
  if (!response.ok)
    throw new Error(
      `The endpoint did not list its models (HTTP ${response.status} for ${modelsUrl(baseUrl)}). Check that the address ends where its /models and /chat/completions are, such as …/v1.`,
    )
  const body = (await readJson(response, LIST_BYTES)) as { data?: unknown } | undefined
  const entries = Array.isArray(body?.data) ? body.data : []
  const limitsById = new Map<string, EndpointModelLimits>()
  const ids: string[] = []
  for (const m of entries) {
    if (!m || typeof m !== 'object' || typeof (m as { id?: unknown }).id !== 'string') continue
    const id = (m as { id: string }).id
    ids.push(id)
    const parsed = parseModelLimits(m)
    if (parsed && !limitsById.has(id)) limitsById.set(id, parsed)
  }
  const models = [...new Set(ids)]
    .filter((id) => id.length > 0 && id.length <= 200)
    .sort()
    .slice(0, 300)
  if (models.length === 0) throw new Error('The endpoint listed no models.')
  const parsedModels = EndpointModels.parse(models)
  const limitsEntries = parsedModels.flatMap((id) => {
    const l = limitsById.get(id)
    return l ? [[id, l] as const] : []
  })
  return {
    models: parsedModels,
    ...(limitsEntries.length ? { limits: Object.fromEntries(limitsEntries) } : {}),
  }
}

/**
 * The endpoint's models, as its `/models` lists them (OpenAI's shape: `{ data: [{ id }] }`), sorted.
 * Throws, saying why, when it refuses the key, lists none, or cannot be reached. `fetcher` is for
 * tests.
 */
export async function listModels(
  baseUrl: string,
  key: string,
  fetcher: typeof fetch = guardedFetch,
  resolve?: (host: string) => Promise<string[]>,
): Promise<string[]> {
  return (await listModelsWithLimits(baseUrl, key, fetcher, resolve)).models
}

/**
 * Check the key itself, at no cost: an endpoint's `/models` may answer without one (OpenUncensored's
 * does), so its list says nothing of the key. An empty chat completion is refused before it is read
 * when its key is wrong (401 or 403), and for its missing model otherwise (400): nothing runs, nothing
 * is billed. At best: an endpoint that reads the body before the key answers 400 or 422 to any key,
 * and a wrong one then passes, to fail at the first turn. Throws only when the endpoint refuses the
 * key; an endpoint that answers otherwise, or not at all, is taken at its list.
 */
export async function checkKey(
  baseUrl: string,
  key: string,
  fetcher: typeof fetch = guardedFetch,
): Promise<void> {
  if (!key || key === NO_KEY) return
  let response: Response
  try {
    response = await fetcher(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(LIST_MS),
    })
  } catch {
    return
  }
  await response.body?.cancel().catch(() => undefined)
  if (response.status === 401 || response.status === 403)
    throw new Error('The endpoint refused this key.')
}

/**
 * A response's JSON, read up to `max` bytes: one that says it is longer, or goes past it, is
 * refused before more is read. Undefined for what is not JSON.
 */
async function readJson(response: Response, max: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? NaN)
  if (declared > max) throw new Error('The endpoint’s list of models is too long to read.')
  const reader = response.body?.getReader()
  if (!reader) return undefined
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => undefined)
      throw new Error('The endpoint’s list of models is too long to read.')
    }
    chunks.push(value)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

/**
 * An endpoint as its file keeps it, within ENDPOINT_FILE_MAX: its first models only when all of
 * them would weigh more, so that the file, and its key with it, is always backed up.
 */
export function fitted(endpoint: Endpoint): Endpoint {
  const models = [...endpoint.models]
  let limits = endpoint.limits ? { ...endpoint.limits } : undefined
  const build = (): Endpoint => {
    const kept = new Set(models)
    const pruned =
      limits && Object.fromEntries(Object.entries(limits).filter(([id]) => kept.has(id)))
    return {
      baseUrl: endpoint.baseUrl,
      key: endpoint.key,
      models,
      ...(pruned && Object.keys(pruned).length > 0 ? { limits: pruned } : {}),
    }
  }
  if (limits && Buffer.byteLength(JSON.stringify(build())) > ENDPOINT_FILE_MAX) {
    // Drop optional limits metadata first before trimming models.
    limits = undefined
  }
  while (models.length > 1 && Buffer.byteLength(JSON.stringify(build())) > ENDPOINT_FILE_MAX)
    models.pop()
  return build()
}

/** The account's endpoint, or undefined without one. `dir` is the account's folder (accountDir). */
export async function readEndpoint(dir: string): Promise<Endpoint | undefined> {
  const text = await readFile(join(dir, ENDPOINT_FILE), 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (!text) return undefined
  try {
    const value = JSON.parse(text) as Partial<Endpoint>
    if (
      typeof value.baseUrl !== 'string' ||
      typeof value.key !== 'string' ||
      !EndpointModels.safeParse(value.models).success
    )
      return undefined
    const limits =
      value.limits && typeof value.limits === 'object' && !Array.isArray(value.limits)
        ? Object.fromEntries(
            Object.entries(value.limits).flatMap(([id, entry]) => {
              if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
              const e = entry as Record<string, unknown>
              const contextWindow =
                typeof e.contextWindow === 'number' && Number.isFinite(e.contextWindow)
                  ? Math.floor(e.contextWindow)
                  : undefined
              const maxTokens =
                typeof e.maxTokens === 'number' && Number.isFinite(e.maxTokens)
                  ? Math.floor(e.maxTokens)
                  : undefined
              return contextWindow !== undefined || maxTokens !== undefined
                ? [
                    [
                      id,
                      {
                        ...(contextWindow !== undefined ? { contextWindow } : {}),
                        ...(maxTokens !== undefined ? { maxTokens } : {}),
                      },
                    ] as const,
                  ]
                : []
            }),
          )
        : undefined
    return {
      baseUrl: value.baseUrl,
      key: value.key,
      models: value.models!,
      ...(limits && Object.keys(limits).length > 0 ? { limits } : {}),
    }
  } catch {
    return undefined
  }
}

/** Keep it in the account's folder (commitLoginFile): false when `current` said no. */
export const saveEndpoint = (
  dir: string,
  endpoint: Endpoint,
  current?: () => boolean,
  renaming?: () => void,
) => commitLoginFile(dir, ENDPOINT_FILE, JSON.stringify(fitted(endpoint)), current, renaming)

type Prompt = { url: string; flow: 'paste' }
type Done = { ok: boolean; error?: string; email?: string; org?: string; models?: string[] }

/**
 * An endpoint's sign-in: it asks for the key at once (the dashboard's paste step), lists the
 * endpoint's models with it and keeps the three. A key the endpoint refuses, or an endpoint that
 * lists no model, fails the sign-in and leaves what the account had.
 */
export class EndpointLogin {
  private finished = false
  private checking = false
  /** Its file's rename is under way: it lands, so the sign-in ends saying so, cancelled or not. */
  private committing = false
  private readonly timer: NodeJS.Timeout

  constructor(
    readonly account: AccountRef,
    private readonly dir: string,
    private readonly baseUrl: string,
    onPrompt: (prompt: Prompt) => void,
    private readonly onDone: (done: Done) => void,
    timeoutMs: number,
    private readonly fetcher: typeof fetch | undefined = guardedFetch,
  ) {
    this.timer = setTimeout(() => this.cancel('Sign-in timed out'), timeoutMs)
    queueMicrotask(() => {
      if (!this.finished) onPrompt({ url: baseUrl, flow: 'paste' })
    })
  }

  /** The key the person pasted (NO_KEY for none). Checked, then kept; never logged. */
  submit(code: string) {
    const key = code.trim()
    if (this.finished || this.checking) return
    this.checking = true
    void (async () => {
      try {
        if (/\s/.test(key)) throw new Error('An API key has no spaces in it.')
        // As its file keeps them: the models and any detected limits a backup can hold (fitted).
        const discovered = await listModelsWithLimits(this.baseUrl, key, this.fetcher)
        const { models, limits } = fitted({
          baseUrl: this.baseUrl,
          key,
          models: discovered.models,
          ...(discovered.limits ? { limits: discovered.limits } : {}),
        })
        await checkKey(this.baseUrl, key, this.fetcher)
        // Kept only while this is still the account's sign-in (not cancelled, not replaced).
        const kept = await saveEndpoint(
          this.dir,
          { baseUrl: this.baseUrl, key, models, ...(limits ? { limits } : {}) },
          () => !this.finished,
          () => (this.committing = true),
        )
        if (!kept) return
        this.finish({
          ok: true,
          email: new URL(this.baseUrl).host,
          // Two keys for one address are two accounts: told apart by a digest, never the key.
          org: keyId(`${this.baseUrl}\n${key}`),
          models,
        })
      } catch (error) {
        this.finish({
          ok: false,
          error: redact(error instanceof Error ? error.message : String(error), key).slice(0, 300),
        })
      } finally {
        this.checking = false
      }
    })()
  }

  /**
   * Stop it: what the account had stays. Once its own file's rename is under way, too late: it
   * lands, and the sign-in ends saying it did (a replacing sign-in commits after it).
   */
  cancel(reason = 'Cancelled', _keepDir = false) {
    if (this.committing) return
    this.finish({ ok: false, error: reason })
  }

  private finish(done: Done) {
    if (this.finished) return
    this.finished = true
    clearTimeout(this.timer)
    this.onDone(done)
  }
}
