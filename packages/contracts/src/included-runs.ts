// Which accounts run a teammate's harness and model, AI included's among them
// (docs/included-ai.md): the API's usableAccounts and the dashboard's pickers read these. Apart from
// models.ts, which included-ai.ts reads: no import cycle between them.
import { includedModel } from './included-ai.js'
import {
  HARNESS_MODELS,
  loginOf,
  OPENROUTER_PREFIX,
  parseEndpointModel,
  runModel,
  type StoredHarness,
} from './models.js'
import type { TeammateHarness } from './runner.js'

const listed = (harness: TeammateHarness, model: string) =>
  (HARNESS_MODELS[harness] as readonly { id: string }[]).some((m) => m.id === model)

/**
 * The harness a model AI included runs on: OpenRouter's ids on Pi, and the few native ones on their
 * own vendor's harness, Claude's on Claude Code and GPT's on Codex (each through the API's proxy,
 * never on Pi). Undefined for a model it does not run (includedModel).
 */
export const includedHarness = (model: string | null | undefined): TeammateHarness | undefined => {
  if (!model || !includedModel(model)) return undefined
  if (model.startsWith(OPENROUTER_PREFIX)) return listed('pi', model) ? 'pi' : undefined
  if (listed('claude_code', model)) return 'claude_code'
  if (listed('codex', model)) return 'codex'
  return undefined
}

/**
 * Whether AI included's account (Account.included) runs a teammate's harness and model: one of its
 * models, on that model's own harness (includedHarness). Never Claude Code's Default (the account's
 * own model), nor Pi on a Claude or GPT model, nor a model it does not list.
 */
export const includedRuns = (harness: StoredHarness, model: string | null) => {
  if (harness === 'openrouter' || harness === 'endpoint') return false
  const id = runModel(harness, model)
  return !!id && includedHarness(id) === harness
}

/**
 * Whether an account runs a teammate's model: its provider is the model's login (loginOf), and for
 * an endpoint's model it is the model's own account, never another endpoint (which may not have
 * it). AI included's account runs only its own models, each on its harness (includedRuns): Claude
 * Code's and Codex's too, though its provider is OpenRouter.
 */
export const accountRuns = (
  account: { id: string; provider: string; included?: boolean | null },
  harness: StoredHarness,
  model: string | null,
) => {
  if (account.included) return includedRuns(harness, model)
  const login = loginOf(harness, model)
  return (
    account.provider === login &&
    (login !== 'endpoint' || parseEndpointModel(model)?.accountId === account.id)
  )
}

/**
 * The accounts that run a teammate's harness and model (accountRuns), as the API's usableAccounts
 * keeps them: AI included's account stands in for Claude Code's or Codex's own login only where no
 * account of that login is there, so that a person's own plan comes first and the two are never
 * fallbacks of each other in one turn. On Pi's OpenRouter models it is one OpenRouter account
 * among the others.
 */
export const runningAccounts = <
  A extends { id: string; provider: string; included?: boolean | null },
>(
  accounts: readonly A[],
  harness: StoredHarness,
  model: string | null,
): A[] => {
  const login = loginOf(harness, model)
  const runs = accounts.filter((a) => accountRuns(a, harness, model))
  const own = runs.filter((a) => !(a.included && a.provider !== login))
  return own.length ? own : runs
}
