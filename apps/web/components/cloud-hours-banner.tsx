'use client'
// Brigade Cloud's hours at the foot of the sidebar, once they run low (docs/billing.md): from 80%
// of the period's hours, how many are used and when they start over, with Upgrade to Max for
// owners and admins on Your own AI (not on AI included, whose AI credits Max would drop); at
// 100%, that the cloud computer sleeps until then. Your own AI's free trial instead, near its end
// and once it ended, with Subscribe (lib/plans.ts). Not dismissible: past the hours or the trial,
// teammates' cloud work waits. Folded to icons, a round button.
import type { BillingResponse } from '@brigade/contracts'
import { Gauge } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ActivityIndicator } from '@/components/ui/activity-indicator'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Hint } from '@/components/ui/tooltip'
import { subscribeToCloud, upgradeToCloud, useApi, type ComputersResponse } from '@/lib/api'
import { PLAN_INFO, trialCard, trialOf } from '@/lib/plans'
import { openSettings } from '@/lib/settings-dialog'

/** The share of the period's hours from which the card shows. */
export const SHOW_FROM = 0.8

/** How often the hours are read again while the dashboard is open. */
const EVERY_MS = 5 * 60_000

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: 'long', day: 'numeric' })

/**
 * The bar's colours for a share of the hours: orange from SHOW_FROM, red once used up, the
 * account cards' tones (account-card.tsx). The app's own colour below.
 */
export function hoursTone(used: number, included: number) {
  if (used >= included) return { track: 'bg-destructive/20', fill: 'bg-destructive' }
  if (used >= included * SHOW_FROM) return { track: 'bg-warning/20', fill: 'bg-warning' }
  return null
}

/** What the card says for these hours, or null below SHOW_FROM. */
export function hoursCard(hours: { used: number; included: number; resetsAt: string }) {
  if (hours.used < hours.included * SHOW_FROM) return null
  const usedUp = hours.used >= hours.included
  return {
    usedUp,
    tone: hoursTone(hours.used, hours.included)!,
    percent: Math.min(100, (hours.used / hours.included) * 100),
    title: usedUp
      ? 'Cloud hours used up'
      : `${Math.floor(hours.used)} of ${hours.included} cloud hours`,
    line: usedUp
      ? `Back on ${day(hours.resetsAt)}. Teammates’ cloud work waits until then.`
      : `Starts over on ${day(hours.resetsAt)}`,
  }
}

export function CloudHoursBanner({ admin }: { admin: boolean }) {
  const computers = useApi<ComputersResponse>('/computers')
  // The plan and its trial; an older API without them, or the demo: hours only.
  const billing = useApi<BillingResponse>('/billing')
  const { reload } = computers
  const { reload: reloadBilling } = billing
  const [opening, setOpening] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  // Hours and days go by without an event: read them again now and then.
  useEffect(() => {
    const timer = setInterval(() => {
      void reload()
      void reloadBilling()
      setNow(Date.now())
    }, EVERY_MS)
    return () => clearInterval(timer)
  }, [reload, reloadBilling])

  const trial = trialOf(billing.data)
  const tier = billing.data?.plan?.active ? billing.data.plan.tier : undefined
  const hours = computers.data?.cloudHours
  // The trial's own card, or none while it runs: its hours are not a plan's to upgrade.
  const card = trial ? trialCard(trial, now) : hours ? hoursCard(hours) : null
  if (!card) return null
  const toTrial = !!trial
  // Upgrade to Max from Your own AI (or a plan the page could not read); none on AI included.
  const upgradable = !toTrial && tier !== 'included' && tier !== 'cloud'
  const actionLabel = toTrial
    ? `Subscribe · $${PLAN_INFO.starter.amount}/month`
    : upgradable
      ? 'Upgrade to Max'
      : null
  const tone =
    'tone' in card
      ? card.tone
      : card.ended
        ? { track: 'bg-destructive/20', fill: 'bg-destructive' }
        : { track: 'bg-warning/20', fill: 'bg-warning' }

  // Stripe's Checkout (after the trial) or its portal at the upgrade's confirmation; Billing,
  // where it says why, if that fails.
  async function act() {
    setOpening(true)
    try {
      if (toTrial) await subscribeToCloud('billing', 'starter')
      else await upgradeToCloud()
    } catch {
      openSettings('/app/billing')
    } finally {
      setOpening(false)
    }
  }

  return (
    <div className="mx-2 group-data-[collapsible=icon]:mx-0">
      <div className="bg-card flex flex-col gap-2 rounded-lg border p-3 text-sm group-data-[collapsible=icon]:hidden">
        <p className="font-semibold">{card.title}</p>
        <Progress
          value={card.percent}
          aria-label="Cloud computer hours used"
          className={tone.track}
          indicatorClassName={tone.fill}
        />
        <p className="text-muted-foreground text-[0.8125rem] leading-snug">
          {card.line}
          {!admin &&
            actionLabel &&
            ` Ask an owner or admin to ${toTrial ? 'subscribe' : 'upgrade'}.`}
        </p>
        {admin && actionLabel && (
          <Button
            size="sm"
            className="mt-0.5 w-full rounded-full"
            disabled={opening}
            onClick={() => void act()}
          >
            {opening && <ActivityIndicator label="Opening Stripe" />}
            <span>{actionLabel}</span>
          </Button>
        )}
      </div>
      <Hint side="right" label={`${card.title}. ${card.line}`}>
        <button
          type="button"
          onClick={() => (admin && actionLabel ? void act() : openSettings('/app/billing'))}
          aria-label={card.title}
          className="bg-primary text-primary-foreground hidden size-8 items-center justify-center rounded-full group-data-[collapsible=icon]:flex"
        >
          {opening ? <ActivityIndicator /> : <Gauge className="size-4" aria-hidden />}
        </button>
      </Hint>
    </div>
  )
}
