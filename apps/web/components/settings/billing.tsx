'use client'
// Billing: the workspace's plan. Brigade is free on members' own machines (Free); Brigade Cloud,
// per workspace, adds the cloud computer: Your own AI (the `starter` tier) for a number of hours
// a month on the members' own Claude or ChatGPT plan, with its free trial; AI included, the same
// hours with monthly AI credits and no AI account needed; Max without a limit of hours
// (lib/plans.ts). Owners and admins subscribe through Stripe Checkout, move from Your own AI to
// Max in Stripe's portal, and manage the subscription (card, invoices, cancel) there.
import type { BillingResponse, IncludedAiStatus } from '@brigade/contracts'
import { Check, Cloud, Gauge, Laptop, Layers } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { isAdmin, useDashboard } from '@/components/dashboard'
import { ActivityIndicator } from '@/components/ui/activity-indicator'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { hoursTone } from '@/components/cloud-hours-banner'
import { Progress } from '@/components/ui/progress'
import { api, openStripe, startTrial, subscribeToCloud, upgradeToCloud, useApi } from '@/lib/api'
import {
  INCLUDED_CREDITS,
  PLAN_INFO as PLANS,
  TRIAL_DAYS,
  trialLeft,
  trialLine,
  trialOf,
  type Tier,
  type Trial,
} from '@/lib/plans'
import { openSettings, useSettingsParams } from '@/lib/settings-dialog'
import { cn } from '@/lib/utils'

const TIER_ICONS: Record<Tier, ReactNode> = {
  starter: <Gauge />,
  included: <Layers />,
  cloud: <Cloud />,
}

/** Where Checkout charges in euros (Stripe picks by the customer's country): the euro zone. */
const EURO_REGIONS = new Set(
  'AT BE CY DE EE ES FI FR GR HR IE IT LT LU LV MT NL PT SI SK'.split(' '),
)

/** The currency sign this browser's region pays in: € in the euro zone, else $. */
function useCurrency() {
  const [sign, setSign] = useState('$')
  useEffect(() => {
    const region = navigator.languages
      .map((language) => language.split('-')[1]?.toUpperCase())
      .find(Boolean)
    if (region && EURO_REGIONS.has(region)) setSign('€')
  }, [])
  return sign
}

type Offer = {
  key: 'free' | Tier
  name: string
  icon: ReactNode
  /** The price a month, in the page's currency; 0 for Free. */
  amount: number
  /** Who it is for, in a line. */
  audience: string
  /** The plan below it, whose features it has too: its list opens with "Everything in …". */
  includes?: string
  /** What sets it apart, in bold. */
  headline: string
  features: string[]
}

/**
 * The plans side by side: Free, where every workspace starts, then the Cloud plans, each opening
 * with the plan below it and what it adds (AI included, where the API offers it, stands beside
 * Your own AI). Only what the product does: check a line against the code before changing it.
 */
const OFFERS: Offer[] = [
  {
    key: 'free',
    name: 'Free',
    icon: <Laptop />,
    amount: 0,
    audience: 'For trying it on your own computer',
    headline: 'Unlimited teammates, threads and members',
    features: [
      'Claude Code or Codex, on your own Claude or ChatGPT plan',
      'GitHub, Notion, Linear, Stripe and many more Apps',
      'Apps for Mac, Windows and Linux, and alerts on your phone',
      'Teammates work while your computer is on',
    ],
  },
  {
    key: 'starter',
    name: PLANS.starter.name,
    icon: TIER_ICONS.starter,
    amount: PLANS.starter.amount,
    audience: 'Always-on teammates on your Claude or ChatGPT plan',
    includes: 'Free',
    headline: 'A cloud computer for 100 hours a month',
    features: [
      'Teammates keep working with your laptop closed',
      'Schedules and triggers run on time, even at 3 a.m.',
      'A live desktop you can watch or take over',
      'An email address for each teammate, with the Inbox',
      'Dictation in every message box',
    ],
  },
  {
    key: 'included',
    name: PLANS.included.name,
    icon: TIER_ICONS.included,
    amount: PLANS.included.amount,
    audience: 'No Claude or ChatGPT account needed',
    includes: 'Free',
    headline: 'A cloud computer for 100 hours a month',
    features: [
      `$${INCLUDED_CREDITS} of AI credits every month`,
      'No automatic overages: work pauses when credits run out',
      'Teammates keep working with your laptop closed',
    ],
  },
  {
    key: 'cloud',
    name: PLANS.cloud.name,
    icon: TIER_ICONS.cloud,
    amount: PLANS.cloud.amount,
    audience: 'For a team that works around the clock',
    includes: PLANS.starter.name,
    headline: 'A cloud computer with no hour limit, 24/7',
    features: ['Priority support'],
  },
]

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })

/** What the plan's status means for the workspace, in a line. */
function standing(plan: NonNullable<BillingResponse['plan']>) {
  if (plan.complimentary) return 'Included by Brigade'
  if (plan.status === 'past_due')
    return plan.active
      ? 'Payment failed. Update your card to keep Cloud running.'
      : 'Cloud is paused. Update your card to complete your first payment.'
  if (plan.cancelAt) return `Ends on ${day(plan.cancelAt)}`
  if (plan.status === 'trialing' && plan.periodEnd)
    return `Trial ends and billing starts on ${day(plan.periodEnd)}`
  if (plan.active && plan.periodEnd) return `Renews on ${day(plan.periodEnd)}`
  if (plan.active) return 'Active'
  return 'Ended'
}

/** A plan's name and line, beside its icon. */
function PlanHead({ tier, line, dot }: { tier: Tier; line: ReactNode; dot?: boolean }) {
  return (
    <div className="flex items-start gap-4">
      <span
        aria-hidden
        className="flex size-11 shrink-0 items-center justify-center rounded-md bg-primary/15 text-primary [&_svg]:size-5"
      >
        {TIER_ICONS[tier]}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-semibold">{PLANS[tier].name}</span>
        <span className="flex items-center gap-2 text-sm text-muted-foreground">
          {dot !== undefined && (
            <span
              aria-hidden
              className={cn(
                'size-2 shrink-0 rounded-full',
                dot ? 'bg-primary' : 'bg-muted-foreground/40',
              )}
            />
          )}
          {line}
        </span>
      </div>
    </div>
  )
}

/** The plan's hours this period: how many the cloud computer ran, and when they start over. */
function Hours({
  hours,
  tier,
}: {
  hours: NonNullable<NonNullable<BillingResponse['plan']>['hours']>
  tier: Tier
}) {
  const left = hours.used < hours.included
  const used = Math.min(hours.used, hours.included)
  const tone = hoursTone(hours.used, hours.included)
  return (
    <div className="flex flex-col gap-2 rounded-lg bg-muted/60 px-4 py-3.5">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="font-medium">
          {used.toLocaleString(undefined, { maximumFractionDigits: 1 })} of {hours.included} hours
          used
        </span>
        <span className="text-muted-foreground">Starts over on {day(hours.resetsAt)}</span>
      </div>
      <Progress
        value={(used / hours.included) * 100}
        aria-label="Cloud computer hours used"
        className={tone?.track}
        indicatorClassName={tone?.fill}
      />
      <p className="text-[0.8125rem] leading-snug text-muted-foreground">
        {left
          ? 'Hours count while the cloud computer is on. It goes to sleep 30 minutes after teammates finish, and wakes when they have work.'
          : tier === 'starter'
            ? 'This month’s hours are used up: the cloud computer sleeps, and teammates’ work waits for it, until they start over or you upgrade.'
            : 'This month’s hours are used up: the cloud computer sleeps, and teammates’ work waits for it, until they start over.'}
      </p>
    </div>
  )
}

/**
 * Your own AI's free trial, while no plan is active: waiting for Claude or ChatGPT on the cloud
 * computer, under way (days and hours left), or ended, with cloud work paused.
 */
function TrialStatus({ trial, now }: { trial: Trial; now: number }) {
  const active = trial.status === 'active'
  const left = active ? trialLeft(trial, now) : null
  return (
    <Card className="max-w-xl gap-4 px-6 py-5">
      <div className="flex items-start gap-4">
        <span
          aria-hidden
          className="flex size-11 shrink-0 items-center justify-center rounded-md bg-primary/15 text-primary [&_svg]:size-5"
        >
          <Gauge />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="font-semibold">{PLANS.starter.name} · free trial</span>
          <span className="flex items-center gap-2 text-sm text-muted-foreground">
            <span
              aria-hidden
              className={cn(
                'size-2 shrink-0 rounded-full',
                trial.status === 'expired' ? 'bg-muted-foreground/40' : 'bg-primary',
              )}
            />
            {trialLine(trial, now)}
          </span>
        </div>
      </div>
      {left && (
        <Progress
          value={left.share * 100}
          aria-label="Free trial used"
          className={left.share >= 1 ? 'bg-destructive/20' : undefined}
          indicatorClassName={left.share >= 1 ? 'bg-destructive' : undefined}
        />
      )}
      {trial.status === 'pending' && (
        <Button
          variant="outline"
          className="self-start"
          onClick={() => openSettings('/app/computers')}
        >
          Connect on the cloud computer
        </Button>
      )}
    </Card>
  )
}

export default function BillingPage() {
  const { me } = useDashboard()
  const admin = isAdmin(me)
  const billing = useApi<BillingResponse>('/billing')
  // The Stripe page being opened, by the button that asked for it: its spinner, and every
  // button off meanwhile.
  const [opening, setOpening] = useState<string | null>(null)
  const busy = opening !== null
  const [error, setError] = useState<string>()
  const [welcome, setWelcome] = useState(false)
  const [upgradedNow, setUpgradedNow] = useState(false)

  // Back from Checkout (/app/billing?subscribed=1), or the portal's upgrade (?upgraded=1): say so.
  const params = useSettingsParams()
  const subscribed = params.has('subscribed')
  const upgraded = params.has('upgraded')
  useEffect(() => {
    if (subscribed) setWelcome(true)
  }, [subscribed])
  useEffect(() => {
    if (upgraded) setUpgradedNow(true)
  }, [upgraded])

  async function go(key: string, open: () => Promise<void>) {
    setOpening(key)
    setError(undefined)
    try {
      await open()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      // Opened in a new tab (a preview's frame), this page stays.
      setOpening(null)
    }
  }

  const manage = () =>
    go('manage', () =>
      openStripe(
        async () => (await api<{ url: string }>('/billing/portal', { method: 'POST' })).url,
      ),
    )

  const data = billing.data
  const plan = data?.plan
  const active = !!plan?.active
  const tier: Tier = plan?.tier ?? 'cloud'
  const credits = useApi<IncludedAiStatus>(
    active && tier === 'included' ? '/included-ai' : null,
  ).data
  const currency = useCurrency()
  const trial = trialOf(data)
  // The trial's days go by without an event: read the time on each load.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => setNow(Date.now()), [data])
  // Your own AI's trial runs (or waits for its sign-in): Free is no longer all there is.
  const onTrial = trial?.status === 'pending' || trial?.status === 'active'
  const offers = OFFERS.filter((offer) => offer.key !== 'included' || data?.aiIncludedAvailable)

  return (
    <div className="flex flex-col gap-7">
      <header className="flex flex-col gap-2">
        <h1 className="text-2xl font-extrabold tracking-tight">Billing</h1>
        <p className="max-w-prose text-muted-foreground">
          Your teammates run free on your own computer. Add a cloud computer so they keep working
          when it’s off. {!admin && 'Only owners and admins can change the plan.'}
        </p>
      </header>

      {welcome && active && (
        <p role="status" className="rounded-lg bg-accent p-4 text-sm text-accent-foreground">
          Welcome to {PLANS[tier].name}. Your cloud computer is being set up: it shows in Computers
          within a few minutes.
        </p>
      )}
      {upgradedNow && active && tier === 'cloud' && (
        <p role="status" className="rounded-lg bg-accent p-4 text-sm text-accent-foreground">
          You’re on Max now: the cloud computer has no limit of hours.
        </p>
      )}

      {!data ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : !data.enabled ? (
        <Card className="max-w-xl px-6 py-5 text-sm text-muted-foreground">
          Billing is off on this Brigade server: the cloud computer, when there is one, is included.
        </Card>
      ) : plan && (active || plan.status === 'past_due') ? (
        <Card className="max-w-xl gap-5 px-6 py-5">
          <PlanHead tier={tier} line={standing(plan)} dot={active} />
          {plan.hours && <Hours hours={plan.hours} tier={tier} />}
          {tier === 'included' && (
            <p className="text-[0.8125rem] leading-snug text-muted-foreground">
              {credits?.active ? (
                <strong className="block text-foreground">
                  ${Math.floor(credits.remainingUsd * 100) / 100} of ${credits.creditUsd} in AI
                  credits left
                </strong>
              ) : (
                <>Includes ${INCLUDED_CREDITS} of AI credits each month. </>
              )}
              When credits run out, work pauses until renewal. No automatic overages.
            </p>
          )}
          {admin && !plan.complimentary && (
            <div className="flex flex-wrap gap-2">
              {active && tier === 'starter' && (
                <Button disabled={busy} onClick={() => void go('upgrade', () => upgradeToCloud())}>
                  {opening === 'upgrade' && <ActivityIndicator label="Opening Stripe" />}
                  <span>Upgrade to Max · $99</span>
                </Button>
              )}
              <Button variant="outline" disabled={busy} onClick={() => void manage()}>
                {opening === 'manage' && <ActivityIndicator label="Opening Stripe" />}
                <span>Manage billing</span>
              </Button>
            </div>
          )}
        </Card>
      ) : (
        <div className="flex flex-col gap-4">
          {plan && (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <span aria-hidden className="size-2 shrink-0 rounded-full bg-muted-foreground/40" />
              {PLANS[tier].name}: {standing(plan)}
              {admin && !plan.complimentary && (
                <Button
                  variant="link"
                  className="h-auto p-0"
                  disabled={busy}
                  onClick={() => void manage()}
                >
                  Invoices
                </Button>
              )}
            </p>
          )}
          {trial && trial.status !== 'pending' && <TrialStatus trial={trial} now={now} />}
          <div
            className={cn(
              'grid gap-4',
              offers.length > 3 ? 'max-w-3xl sm:grid-cols-2' : 'max-w-4xl md:grid-cols-3',
            )}
          >
            {offers.map((offer) => {
              const current = offer.key === 'free'
              // AI included where offered, else Max.
              const featured = offer.key === (offers.length > 3 ? 'included' : 'cloud')
              return (
                <Card
                  key={offer.key}
                  className={cn('gap-4 px-5 py-5', featured && 'border-primary/60')}
                >
                  <div className="flex items-center gap-2.5">
                    <span
                      aria-hidden
                      className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/15 text-primary [&_svg]:size-4"
                    >
                      {offer.icon}
                    </span>
                    <span className="font-semibold">{offer.name}</span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <p className="flex items-baseline gap-1">
                      <span className="text-3xl font-extrabold tracking-tight">
                        {currency}
                        {offer.amount}
                      </span>
                      {offer.amount > 0 && (
                        <span className="text-sm text-muted-foreground">/ month</span>
                      )}
                    </p>
                    <p className="text-sm text-muted-foreground">{offer.audience}</p>
                  </div>
                  <ul className="flex flex-col gap-2 text-sm">
                    {offer.includes && (
                      <li className="flex gap-2">
                        <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
                        Everything in {offer.includes}
                      </li>
                    )}
                    <li className="flex gap-2 font-semibold">
                      <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
                      {offer.headline}
                    </li>
                    {offer.features.map((feature) => (
                      <li key={feature} className="flex gap-2">
                        <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
                        {feature}
                      </li>
                    ))}
                  </ul>
                  {current ? (
                    !onTrial && (
                      <Button variant="outline" className="mt-auto" disabled>
                        Current plan
                      </Button>
                    )
                  ) : offer.key === 'starter' &&
                    admin &&
                    (data.trialAvailable || trial?.status === 'pending') ? (
                    <div className="mt-auto flex flex-col gap-2">
                      <p className="text-xs text-muted-foreground">
                        Card required. {currency}15/month after 7 days unless canceled. Includes 10
                        trial hours.
                      </p>
                      <Button
                        className="mt-auto"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void go('trial', () => startTrial('billing'))}
                      >
                        {opening === 'trial' && <ActivityIndicator />}
                        <span>Start {TRIAL_DAYS}-day free trial</span>
                      </Button>
                    </div>
                  ) : (
                    admin && (
                      <Button
                        className="mt-auto"
                        variant={featured ? 'default' : 'outline'}
                        disabled={busy}
                        onClick={() =>
                          void go(offer.key, () => subscribeToCloud('billing', offer.key as Tier))
                        }
                      >
                        {opening === offer.key && <ActivityIndicator label="Opening Stripe" />}
                        <span>Get {offer.name}</span>
                      </Button>
                    )
                  )}
                </Card>
              )
            })}
          </div>
          <p className="max-w-4xl text-[0.8125rem] leading-snug text-muted-foreground">
            {offers.some((offer) => offer.key === 'included')
              ? `Except on ${PLANS.included.name}, which comes with its AI credits, teammates run on your own Claude or ChatGPT plan, and your provider bills you for it.`
              : 'Teammates run on your own Claude or ChatGPT plan, and your provider bills you for it.'}{' '}
            A cloud hour counts while the cloud computer is on; it goes to sleep 30 minutes after
            teammates finish. Switch or cancel anytime.
          </p>
        </div>
      )}

      {error && <p className="text-sm text-destructive-text">{error}</p>}
    </div>
  )
}
