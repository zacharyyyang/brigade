// Brigade Cloud's offers as onboarding, Settings › Billing and the sidebar show them
// (docs/billing.md): Your own AI ($15, the `starter` tier: the person's Claude or ChatGPT
// plan, with a free trial of 7 days with 10 cloud hours after Stripe Checkout), AI
// included ($29, the `included` tier: monthly AI credits, no AI account needed, no overage),
// and Max ($99, the `cloud` tier, offered in Settings only). Pure, for the tests.
import type { BillingResponse } from '@brigade/contracts'

export type Tier = NonNullable<BillingResponse['plan']>['tier']
export type Trial = NonNullable<BillingResponse['trial']>

/** Each tier's name and monthly price in dollars, as people see them. */
export const PLAN_INFO: Record<Tier, { name: string; amount: number }> = {
  starter: { name: 'Your own AI', amount: 15 },
  included: { name: 'AI included', amount: 29 },
  // The tier's code name stays `cloud` (the API's PLANS): people see Max.
  cloud: { name: 'Max', amount: 99 },
}

/** The free trial of Your own AI: whichever runs out first. */
export const TRIAL_DAYS = 7
export const TRIAL_HOURS = 10
/** AI included's AI credits each month, in dollars. */
export const INCLUDED_CREDITS = 10

const DAY_MS = 24 * 3_600_000

/** The workspace runs on AI included, paid and active: it needs no AI account of its own. */
export const includedActive = (billing: BillingResponse | undefined) =>
  !!billing?.enabled && !!billing.plan?.active && billing.plan.tier === 'included'

/** The trial matters while no plan is active: a paid plan replaces it. */
export const trialOf = (billing: BillingResponse | undefined): Trial | null =>
  billing?.enabled && billing.trial && !billing.plan?.active ? billing.trial : null

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
const hoursText = (hours: number) =>
  `${hours.toLocaleString('en-US', { maximumFractionDigits: 1 })} cloud ${hours === 1 ? 'hour' : 'hours'}`

/** What is left of an active trial: whole days (rounded up) and cloud hours. */
export function trialLeft(trial: Trial, now: number) {
  const ms = trial.endsAt ? Date.parse(trial.endsAt) - now : TRIAL_DAYS * DAY_MS
  const days = Math.max(0, Math.ceil(ms / DAY_MS))
  const hours = Math.max(0, Math.round((TRIAL_HOURS - trial.usedMinutes / 60) * 10) / 10)
  // How far along it is, by whichever runs out first.
  const byTime = trial.endsAt ? 1 - Math.max(0, ms) / (TRIAL_DAYS * DAY_MS) : 0
  const byHours = Math.min(1, trial.usedMinutes / 60 / TRIAL_HOURS)
  return { days, hours, share: Math.min(1, Math.max(byTime, byHours)) }
}

/** The trial in a line, for Settings › Billing. */
export function trialLine(trial: Trial, now: number) {
  if (trial.status === 'pending') return 'Starts when you connect Claude or ChatGPT'
  if (trial.status === 'expired')
    return 'Ended: teammates’ cloud work is paused until you subscribe'
  const left = trialLeft(trial, now)
  return `${plural(left.days, 'day')} or ${hoursText(left.hours)} left`
}

/** From this share of the trial (days or hours), the sidebar shows it. */
export const TRIAL_SHOW_FROM = 5 / 7
/** How long after its end the sidebar still says the trial ended. */
export const ENDED_SHOWN_DAYS = 14

/**
 * The sidebar's card for the trial: near its end (the last two days, or the last two hours),
 * and once it ended with no plan; null otherwise, the trial's hours included (it is not
 * Starter's period, which Upgrade to Max would follow).
 */
export function trialCard(trial: Trial | null, now: number) {
  if (!trial || trial.status === 'pending') return null
  if (trial.status === 'expired') {
    // Long over, someone who stayed on their own computer for free: no longer news.
    if (trial.endsAt && now - Date.parse(trial.endsAt) > ENDED_SHOWN_DAYS * DAY_MS) return null
    return {
      ended: true,
      percent: 100,
      title: 'Free trial ended',
      line: 'Teammates’ cloud work is paused until you subscribe.',
    }
  }
  const left = trialLeft(trial, now)
  if (left.share < TRIAL_SHOW_FROM && left.hours > 2) return null
  return {
    ended: false,
    percent: left.share * 100,
    title: 'Free trial',
    line: `${plural(left.days, 'day')} or ${hoursText(left.hours)} left. Then work pauses until you subscribe.`,
  }
}

/**
 * Onboarding's computer step, where billing asks for a plan first: the two offers, the trial's
 * sign-in on the cloud computer, or the person's own computer. Brigade.app's own window and a
 * computer already linked or on its way go to their computer; a trial reserved already, to its
 * sign-in.
 */
export type PlanStep = 'plans' | 'trial' | 'computer'
export function firstPlanStep(input: {
  trial: Trial | null
  inApp: boolean
  machineLinked: boolean
}): PlanStep {
  if (input.trial?.status === 'pending') return 'trial'
  if (input.inApp || input.machineLinked) return 'computer'
  return 'plans'
}
