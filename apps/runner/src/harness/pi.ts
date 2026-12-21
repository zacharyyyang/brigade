// Pi runs inside the runner. Production sessions require OpenRouter or an OpenAI-compatible endpoint
// (requirePiAccount in index.ts). The adapter retains older providers for local fixtures.
// Its file tools and shell go through the thread's sandbox as the teammate's own user.
//
// Logins rotate their refresh token at each refresh, the previous one dying then: if Pi refreshed
// on its own, Claude Code or Codex on the same login would be signed out, and Brigade's backup of
// the login (account-backups.ts) would keep a dead copy. So Pi never refreshes and never writes a
// login. Before each request it reads the access token the login holds now (loginCredentials):
// - Claude: on a cloud computer, the account's long-lived token from `claude setup-token`, which
//   never refreshes; elsewhere the access token in Claude Code's own credentials file. One that
//   expired is refreshed by Claude Code's next turn, not by Pi: Pi's turn fails, saying so.
// - Codex: the access token in its auth.json. One about to expire is refreshed by Codex itself
//   (refreshCodexLogin, a `codex app-server` asked `account/read` with refreshToken), then read
//   again.
// - OpenRouter: the account's API key (openrouter.ts), which never expires nor refreshes, read by
//   the runner alone: it never reaches the teammate's sandbox. AI included's account has none: Pi
//   calls the API's proxy with the runner's own token (included-ai.ts).
// - An OpenAI-compatible endpoint: under a provider of its own (`endpoint-<account id>`), with the
//   models it listed, at the runner's relay to it (endpoint-relay.ts), which holds its key: Pi gets
//   the relay's token instead, and never calls the endpoint itself.
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { PiCredentialStore, PiHarnessExtensionFactory } from '@ai-sdk/harness-pi'
import {
  type AccountRef,
  type UsualEffort,
  type HarnessId,
  type ThreadSkill,
  OPENROUTER_PREFIX,
  parseEndpointModel,
  SKILL_ENTRY,
} from '@brigade/contracts'
import { accountDir, accountToken } from '../accounts.js'
import { refreshCodexLogin } from '../codex-usage.js'
import { type Endpoint, readEndpoint, reachableNow } from '../endpoint.js'
import { NOT_PUBLIC } from '../endpoint-net.js'
import { relayFor, relayPrefix } from '../endpoint-relay.js'
import { includedEndpoint, isIncluded } from '../included-ai.js'
import { readKey } from '../openrouter.js'
import type { PiPackage } from '../pi-package.js'
import { BRIGADE_CALL_TOOL } from './antigravity-tools.js'
import { capTextOutput, DEFAULT_TOOL_OUTPUT_MAX_CHARS } from './output-cap.js'

type Credential = NonNullable<Awaited<ReturnType<PiCredentialStore['read']>>>

/**
 * Pi's provider for a login: Anthropic's API, the ChatGPT backend Codex uses, or OpenRouter's API.
 * None for a Google account (Antigravity's): Pi never runs on one (loginOf).
 */
export const PI_PROVIDER: Partial<Record<HarnessId, string>> = {
  claude_code: 'anthropic',
  codex: 'openai-codex',
  openrouter: 'openrouter',
}

/** Pi's provider for an account: an endpoint's is its own, named after the account. */
export const piProviderOf = (account: AccountRef) =>
  account.provider === 'endpoint' ? `endpoint-${account.id}` : PI_PROVIDER[account.provider]

/**
 * What Pi runs an endpoint account on: the runner's relay to it (endpoint-relay.ts) in place of its
 * address, the relay's token in place of its key, and the models its sign-in listed. Undefined for
 * any other account. Pi never calls the endpoint itself, nor holds its key.
 */
export type PiEndpoint = Endpoint & { name: string }

export async function endpointOf(account: AccountRef): Promise<PiEndpoint | undefined> {
  if (account.provider !== 'endpoint') return undefined
  const dir = accountDir(account)
  const read = async () => {
    const endpoint = dir ? await readEndpoint(dir) : undefined
    if (!endpoint)
      throw new PiLoginError(
        'Pi found no endpoint to run on: sign in to this endpoint again under Accounts.',
      )
    return endpoint
  }
  const endpoint = await read()
  // Said at once, rather than by each request the relay refuses.
  if (!(await reachableNow(endpoint.baseUrl))) throw new PiLoginError(NOT_PUBLIC)
  const relay = await relayFor(account.id, read)
  return {
    // Under the endpoint's own host and path, which Pi reads to know what the endpoint takes
    // (pi-ai's detectCompat: Together's max_tokens, no `store`…) as if it called it itself.
    baseUrl: `${relay.baseUrl}${relayPrefix(endpoint.baseUrl)}`,
    key: relay.token,
    models: endpoint.models,
    ...(endpoint.limits ? { limits: endpoint.limits } : {}),
    name: new URL(endpoint.baseUrl).host,
  }
}

/** How long a token must still hold for a request to go out on it, as Pi itself asks (5 min). */
const VALID_MS = 5 * 60_000

/** Why a turn on Pi cannot read its login, said to the person through the turn's error. */
export class PiLoginError extends Error {}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

/** A JWT's expiry, in ms, without checking it: the token is the login's own. */
export function jwtExpiry(token: string): number | undefined {
  const payload = token.split('.')[1]
  if (!payload) return undefined
  const claims = record(parse(Buffer.from(payload, 'base64url').toString('utf8')))
  return typeof claims?.exp === 'number' ? claims.exp * 1000 : undefined
}

/** The ChatGPT account a Codex access token is for, which the backend wants beside it. */
function chatgptAccount(token: string): string | undefined {
  const payload = token.split('.')[1]
  if (!payload) return undefined
  const claims = record(parse(Buffer.from(payload, 'base64url').toString('utf8')))
  const auth = record(claims?.['https://api.openai.com/auth'])
  return typeof auth?.chatgpt_account_id === 'string' ? auth.chatgpt_account_id : undefined
}

/** Where a login's files are: Brigade's folder for the account, else the CLI's own. */
function loginDir(account: AccountRef, env: NodeJS.ProcessEnv, home: string) {
  const dir = accountDir(account)
  if (dir) return dir
  return account.provider === 'codex'
    ? (env.CODEX_HOME ?? join(home, '.codex'))
    : (env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'))
}

export type LoginReadOptions = {
  /** Has the login's own CLI refresh it (Codex's), resolved once its file holds the new tokens. */
  refresh?: (account: AccountRef) => Promise<void>
  now?: () => number
  env?: NodeJS.ProcessEnv
  home?: string
  /** The account's long-lived Claude token, if it has one (accountToken). */
  claudeToken?: (account: AccountRef) => string | undefined
}

/**
 * The login's credential for Pi, as it is now, or undefined for a provider it is not. Never its
 * refresh token: Pi has nothing to refresh with.
 */
async function readLogin(
  account: AccountRef,
  providerId: string,
  options: LoginReadOptions,
): Promise<Credential | undefined> {
  if (providerId !== piProviderOf(account)) return undefined
  const now = options.now?.() ?? Date.now()
  if (account.provider === 'endpoint') {
    // The relay's token, not the endpoint's key: the relay sends the key (endpoint-relay.ts).
    return { type: 'api_key', key: (await endpointOf(account))!.key }
  }
  if (isIncluded(account)) {
    // AI included: no key on this computer. The API's proxy takes the runner's own token and adds
    // Brigade's key there (included-ai.ts).
    try {
      return { type: 'api_key', key: includedEndpoint().token }
    } catch (error) {
      throw new PiLoginError(error instanceof Error ? error.message : String(error))
    }
  }
  if (account.provider === 'openrouter') {
    // Only ever signed in through Brigade: its key is in the account's folder.
    const dir = accountDir(account)
    const key = dir ? await readKey(dir) : undefined
    if (!key)
      throw new PiLoginError(
        'Pi found no OpenRouter key to run on: sign in to this OpenRouter account again under Accounts.',
      )
    return { type: 'api_key', key }
  }
  const dir = loginDir(account, options.env ?? process.env, options.home ?? homedir())
  if (account.provider === 'claude_code') {
    // A long-lived token (cloud computers): Pi sends it as Claude Code does, with its headers.
    const token = (options.claudeToken ?? defaultClaudeToken)(account)
    if (token) return { type: 'api_key', key: token }
    const file = record(
      parse(await readFile(join(dir, '.credentials.json'), 'utf8').catch(() => '')),
    )
    const oauth = record(file?.claudeAiOauth)
    const access = typeof oauth?.accessToken === 'string' ? oauth.accessToken : undefined
    if (!access)
      throw new PiLoginError(
        'Pi found no Claude login to run on: sign in to this Claude account again under Accounts.',
      )
    const expires = typeof oauth?.expiresAt === 'number' ? oauth.expiresAt : undefined
    if (expires !== undefined && expires - now < VALID_MS)
      throw new PiLoginError(
        'The Claude login’s access token has expired. Claude Code refreshes it on its next turn on this account; Pi never does, so that Claude Code stays signed in. Try again after a Claude Code turn.',
      )
    // An api_key credential: Pi uses it as it is, and never tries to refresh it.
    return { type: 'api_key', key: access }
  }
  const auth = record(parse(await readFile(join(dir, 'auth.json'), 'utf8').catch(() => '')))
  const tokens = record(auth?.tokens)
  const access = typeof tokens?.access_token === 'string' ? tokens.access_token : undefined
  if (!access)
    throw new PiLoginError(
      'Pi found no ChatGPT login to run on: sign in to this Codex account again under Accounts.',
    )
  const accountId =
    (typeof tokens?.account_id === 'string' ? tokens.account_id : undefined) ??
    chatgptAccount(access)
  return {
    type: 'oauth',
    access,
    // Pi refreshes only through modify (loginCredentials), which never runs its refresh.
    refresh: '',
    expires: jwtExpiry(access) ?? now + VALID_MS * 2,
    ...(accountId ? { accountId } : {}),
  }
}

const defaultClaudeToken = (account: AccountRef) => accountToken(account).CLAUDE_CODE_OAUTH_TOKEN

/**
 * Pi's credential store on a login: reads it as it is now at each request, and writes nothing.
 * Pi refreshes an OAuth credential inside `modify`; here the login's own CLI refreshes it instead
 * (Codex's, by `refresh`), and Pi's refresh is never run. Without one, Pi's request fails, saying
 * why, rather than spend the login's refresh token.
 */
export function loginCredentials(
  account: AccountRef,
  options: LoginReadOptions = {},
): PiCredentialStore {
  const refresh = options.refresh ?? refreshCodexLogin
  return {
    read: (providerId) => readLogin(account, providerId, options),
    async list() {
      const providerId = piProviderOf(account)
      if (!providerId) return []
      const credential = await readLogin(account, providerId, options).catch(() => undefined)
      return credential ? [{ providerId, type: credential.type }] : []
    },
    async modify(providerId) {
      const current = await readLogin(account, providerId, options)
      if (current?.type !== 'oauth') return current
      const now = options.now?.() ?? Date.now()
      if (current.expires - now >= VALID_MS) return current
      // Codex refreshes it (or already did, for another turn): Pi takes what it wrote.
      await refresh(account).catch((error: unknown) => {
        throw new PiLoginError(
          `Codex could not refresh this ChatGPT login (${error instanceof Error ? error.message : String(error)}). Sign in to it again under Accounts if it keeps failing.`,
        )
      })
      const after = await readLogin(account, providerId, options)
      if (after?.type === 'oauth' && after.expires - (options.now?.() ?? Date.now()) < VALID_MS)
        throw new PiLoginError(
          'This ChatGPT login’s access token is still expired after Codex refreshed it. Sign in to it again under Accounts.',
        )
      return after
    },
    // Signing out is the login's own CLI's, from Accounts.
    async delete() {},
  }
}

/**
 * Pi's model reference: the provider of the teammate's login, so Pi never picks another one. An
 * OpenRouter model's id is already `openrouter/` and OpenRouter's own (OPENROUTER_PREFIX).
 */
export const piModel = (account: AccountRef, model: string) => {
  const provider = piProviderOf(account)
  if (!provider) throw new PiLoginError('Pi does not run on a Google account')
  const id = model.startsWith(OPENROUTER_PREFIX)
    ? model.slice(OPENROUTER_PREFIX.length)
    : (parseEndpointModel(model)?.model ?? model)
  return `${provider}/${id}`
}

/**
 * Conservative default context window when an OpenAI-compatible `/models` response omits it.
 * Using 64k instead of 128k ensures Pi triggers auto-compaction before smaller/local models
 * (32k–64k) overflow; endpoints that advertise `context_length` / `max_model_len` use their real
 * value via `endpoint.limits`.
 */
export const DEFAULT_ENDPOINT_CONTEXT_WINDOW = 65_536

/**
 * Pi's provider for an endpoint: its address, OpenAI's chat completions, and the models it listed,
 * using any per-model context/output limits detected from `/models` (or conservative defaults so
 * Pi's compaction fires on time for smaller models).
 */
export const endpointProvider = (endpoint: PiEndpoint) => ({
  name: endpoint.name,
  baseUrl: endpoint.baseUrl.replace(/\/+$/, ''),
  api: 'openai-completions' as const,
  models: endpoint.models.map((id) => {
    const reported = endpoint.limits?.[id]
    const contextWindow = reported?.contextWindow ?? DEFAULT_ENDPOINT_CONTEXT_WINDOW
    const maxTokens = Math.min(
      reported?.maxTokens ?? 16_384,
      Math.max(1_024, Math.floor(contextWindow / 2)),
    )
    return {
      id,
      name: id,
      input: ['text' as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow,
      maxTokens,
    }
  }),
})

/** Brigade's skills as Pi lists them: written in the thread's `.agents/skills` (skills.ts). */
export const piSkills = (workDir: string, skills: Pick<ThreadSkill, 'name' | 'description'>[]) =>
  skills
    .filter((skill) => /^[a-z0-9][a-z0-9-]*$/.test(skill.name))
    .map((skill) => ({
      name: skill.name,
      description: skill.description,
      filePath: join(workDir, '.agents', 'skills', skill.name, SKILL_ENTRY),
    }))

/** The opening line of Pi's own system prompt (pi-coding-agent's buildSystemPromptSections). */
const PI_PREAMBLE =
  'You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.'

/**
 * The system prompt Pi built, without what it says about itself: its opening line, which tells the
 * model it runs "inside pi, a coding agent harness", and the section pointing at Pi's own docs.
 * Brigade's instructions, which say who the teammate is, follow as Pi's addendum; the tools, rules,
 * skills and working directory stay.
 */
export function withoutPiIdentity(prompt: string) {
  return prompt
    .replace(PI_PREAMBLE, '')
    .replace(/<docs>\nPi documentation[\s\S]*?<\/docs>\n*/, '')
    .replace(/^\s+/, '')
}

/** A Pi extension that gives each turn the system prompt without Pi's identity. */
const brigadeIdentity: PiHarnessExtensionFactory = (pi) => {
  pi.on('before_agent_start', (event) => ({ systemPrompt: withoutPiIdentity(event.systemPrompt) }))
}

/**
 * A Pi extension that guards context against huge single MCP / proxy tool outputs (e.g.
 * `browser_snapshot` accessibility trees or verbose MCP results) by spooling oversized text blocks
 * to `.brigade-tool-outputs/` and returning a head+tail preview. Built-in file/shell tools
 * (`read`, `bash`, `grep`, `find`, etc.) and `brigade_tools` are never capped so teammates can
 * freely read spooled files and large source files without recursive truncation. Image blocks and
 * `structuredContent` pass through intact.
 */
export function toolOutputGuard(options: {
  workDir: string
  runAs?: string
  maxChars?: number
}): PiHarnessExtensionFactory {
  const maxChars = options.maxChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS
  return (pi) => {
    pi.on('tool_result', async (event) => {
      if (!event.toolName.startsWith('mcp__') && event.toolName !== BRIGADE_CALL_TOOL) return
      if (!Array.isArray(event.content) || event.content.length === 0) return
      let totalText = 0
      for (const block of event.content) {
        if (block.type === 'text' && typeof block.text === 'string') totalText += block.text.length
      }
      if (totalText <= maxChars) return
      // Distribute budget across text blocks while keeping all image blocks intact.
      const textBlocks = event.content.filter((b) => b.type === 'text').length
      const perBlock = Math.min(
        maxChars,
        Math.max(500, Math.floor(maxChars / Math.max(1, textBlocks))),
      )
      let changed = false
      const content = await Promise.all(
        event.content.map(async (block) => {
          if (
            block.type !== 'text' ||
            typeof block.text !== 'string' ||
            block.text.length <= perBlock
          )
            return block
          const capped = await capTextOutput(block.text, {
            workDir: options.workDir,
            runAs: options.runAs,
            toolName: event.toolName,
            maxChars: perBlock,
          })
          if (!capped.truncated) return block
          changed = true
          return { ...block, text: capped.text }
        }),
      )
      if (!changed) return
      return {
        content,
        ...(event.structuredContent !== undefined
          ? { structuredContent: event.structuredContent }
          : {}),
      }
    })
  }
}

/**
 * The Pi harness for a turn on `account`. Brigade's own tools reach it as the agent's tools, its MCP
 * servers (the teammate's browser) through Pi's own MCP client, which names their tools as Claude
 * Code does (`mcp__browser__browser_click`), and its skills as Pi's resources.
 */
export function createPiHarness(input: {
  /** Pi's package (loadPi): the runner installs it on first use, not in its bundle. */
  pi: PiPackage
  account: AccountRef
  /** No Pi model takes Ultra nor Persistent (modelEffort). */
  effort: UsualEffort | undefined
  mcpServers: Record<string, unknown>
  skills: ReturnType<typeof piSkills>
  /** An endpoint account's (endpointOf): Pi gets a provider for it, at the runner's relay. */
  endpoint?: PiEndpoint
  /** Spool oversized tool outputs (e.g. browser_snapshot) to `.brigade-tool-outputs/` here. */
  outputGuard?: { workDir: string; runAs?: string; maxChars?: number }
  /** Tests: another store, and providers' addresses (a local server for the vendor's API). */
  credentials?: PiCredentialStore
  providers?: Parameters<PiPackage['createPi']>[0] extends infer S
    ? S extends { providers?: infer P }
      ? P
      : never
    : never
}) {
  // AI included: Pi's own OpenRouter provider, its catalog and the way it talks to OpenRouter as
  // they are, at the API's proxy (included-ai.ts) rather than OpenRouter itself.
  const included = isIncluded(input.account)
    ? { openrouter: { baseUrl: includedEndpoint().baseUrl } }
    : undefined
  const extensions: PiHarnessExtensionFactory[] = [
    brigadeIdentity,
    ...(input.outputGuard ? [toolOutputGuard(input.outputGuard)] : []),
  ]
  return input.pi.createPi({
    // An empty record: no key from the runner's own environment, only the login's (credentials).
    auth: {},
    credentials: input.credentials ?? loginCredentials(input.account),
    mcpServers: input.mcpServers,
    resources: { skills: input.skills },
    extensionFactories: extensions,
    ...(input.effort ? { thinkingLevel: input.effort } : {}),
    ...(input.providers || input.endpoint || included
      ? {
          providers: {
            ...included,
            ...(input.endpoint
              ? { [piProviderOf(input.account)!]: endpointProvider(input.endpoint) }
              : {}),
            ...input.providers,
          } as never,
        }
      : {}),
  })
}
