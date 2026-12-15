// Which model a Codex teammate on Default runs, per account. Brigade's default (GPT-6.2 Sol) runs
// on Plus, Pro and work plans; ChatGPT's Free and Go plans refuse it in Codex, failing every turn
// with "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account". Such an
// account runs GPT-6 Luna instead: known from its plan, once Codex said it (account/read, read
// after turns: account-identity.ts), or from that refusal itself, after which the turn is run
// again on it (HarnessThread.run). Kept for the runner's life: a plan changes rarely, and an
// account found refusing is tried on the default again only after a restart.
import { CODEX_DEFAULT_MODEL, CODEX_SMALL_PLAN_MODEL, CODEX_SMALL_PLANS } from '@brigade/contracts'

/** Accounts whose ChatGPT plan Codex named as one without GPT-6.2 (CODEX_SMALL_PLANS). */
const smallPlans = new Set<string>()
/** Accounts Codex refused the default model on, whatever their plan said. */
const refused = new Set<string>()

/** What Codex said the account's ChatGPT plan is (its `planType`). */
export function rememberCodexPlan(accountId: string, plan: string | undefined) {
  if (!plan) return
  if (CODEX_SMALL_PLANS.includes(plan.toLowerCase())) smallPlans.add(accountId)
  else smallPlans.delete(accountId)
}

/** Codex refused the default model on the account: its next turns run the small plans' one. */
export const refusedDefault = (accountId: string) => void refused.add(accountId)

/** The model a Codex teammate on Default runs on the account. */
export const codexDefaultFor = (accountId: string | undefined) =>
  accountId && (smallPlans.has(accountId) || refused.has(accountId))
    ? CODEX_SMALL_PLAN_MODEL
    : CODEX_DEFAULT_MODEL

/** Whether the account runs the default model already on the small plans' one. */
export const onSmallPlanModel = (accountId: string) =>
  codexDefaultFor(accountId) === CODEX_SMALL_PLAN_MODEL

/** Codex refusing a model the ChatGPT sign-in's plan does not have, in its own words. */
export const modelRefused = (message: string) =>
  /model is not supported when using Codex with a ChatGPT account/i.test(message)

/** Only for tests. */
export function forgetCodexPlans() {
  smallPlans.clear()
  refused.clear()
}
