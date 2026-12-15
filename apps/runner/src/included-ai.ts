// AI included (docs/included-ai.md): an OpenRouter account that comes with the workspace's plan
// (AccountRef.included), with no key on this computer. Pi runs its models through the API's proxy
// (/runner/included-ai/v1), which adds Brigade's own OpenRouter key and meters each call against
// the plan's credits; Pi's credential there is the runner's own token, held in the runner like the
// rest of its config, never given to a teammate's sandbox, environment or files.
import type { AccountRef } from '@brigade/contracts'

/** The proxy's path on the API: OpenRouter's API from `/v1` on (chat completions). */
export const INCLUDED_AI_PATH = '/runner/included-ai/v1'

let api: { apiUrl: string; token: string } | undefined

/** Where the runner's API is, and its token: set once the runner starts (index.ts). */
export function configureIncludedAi(config: { apiUrl: string; token: string }) {
  api = { apiUrl: config.apiUrl, token: config.token }
}

/** Only for tests. */
export const forgetIncludedAi = () => {
  api = undefined
}

/** Whether an account is AI included's, run through the API rather than on a key of its own. */
export const isIncluded = (account: AccountRef) =>
  account.provider === 'openrouter' && account.included === true

/** What Pi calls for an included account: the proxy's address, and the token it sends there. */
export function includedEndpoint() {
  if (!api) throw new Error('AI included needs the runner to be linked to Brigade')
  return {
    baseUrl: new URL(INCLUDED_AI_PATH, api.apiUrl.replace(/\/+$/, '/')).toString(),
    token: api.token,
  }
}

/**
 * Claude Code and Codex on AI included: each runs one native model of its vendor, which the API's
 * proxy maps to OpenRouter's (anthropic/claude-haiku-5.5, openai/gpt-6-luna) and meters as Pi's.
 * The harness calls Anthropic's Messages API or OpenAI's Responses API as it would its vendor's,
 * at a relay of the runner's (included-relay.ts): the runner's token never reaches it.
 */
export const INCLUDED_NATIVE = {
  claude_code: { model: 'claude-haiku-5-5', path: '/messages' },
  codex: { model: 'gpt-6-luna', path: '/responses' },
} as const

/** A harness AI included runs through the relay: Claude Code or Codex (Pi calls the proxy itself). */
export type RelayedHarness = keyof typeof INCLUDED_NATIVE

/**
 * The harness, when a turn on `account` with it goes through the relay: AI included's account
 * under Claude Code or Codex. Undefined for any other account (theirs run as before) and for Pi.
 */
export function relayedHarness(account: AccountRef, harness: string): RelayedHarness | undefined {
  if (!isIncluded(account)) return undefined
  return harness === 'claude_code' || harness === 'codex' ? harness : undefined
}

/** The model a relayed harness runs: the teammate's, else its included one (never the vendor's default). */
export const includedNativeModel = (harness: RelayedHarness, model: string | null) =>
  model ?? INCLUDED_NATIVE[harness].model
