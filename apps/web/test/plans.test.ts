import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BillingResponse } from '@brigade/contracts'
import {
  firstPlanStep,
  includedActive,
  trialCard,
  trialLeft,
  trialLine,
  trialOf,
  type Trial,
} from '../lib/plans'

// Brigade Cloud's offers as onboarding, Billing and the sidebar read them (lib/plans.ts).
const DAY = 24 * 3_600_000
const now = Date.parse('2026-12-12T12:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const plan = (
  tier: 'cloud' | 'starter' | 'included',
  active = true,
): NonNullable<BillingResponse['plan']> => ({
  tier,
  hours: null,
  status: active ? 'active' : 'canceled',
  active,
  complimentary: false,
  periodEnd: null,
  cancelAt: null,
})

test('AI included counts only paid and active, with billing on', () => {
  assert.equal(includedActive(undefined), false)
  assert.equal(includedActive({ enabled: true, plan: plan('included') }), true)
  assert.equal(includedActive({ enabled: true, plan: plan('included', false) }), false)
  assert.equal(includedActive({ enabled: true, plan: plan('starter') }), false)
  assert.equal(includedActive({ enabled: false, plan: plan('included') }), false)
})

test('the trial matters only while no plan is active, and an older API has none', () => {
  const trial: Trial = { status: 'active', endsAt: iso(now + 3 * DAY), usedMinutes: 60 }
  assert.equal(trialOf({ enabled: true, plan: null }), null)
  assert.deepEqual(trialOf({ enabled: true, plan: null, trial }), trial)
  assert.equal(trialOf({ enabled: true, plan: plan('starter'), trial }), null)
  // A plan that ended: the trial (expired) shows again.
  assert.deepEqual(trialOf({ enabled: true, plan: plan('starter', false), trial }), trial)
  assert.equal(trialOf({ enabled: false, plan: null, trial }), null)
})

test('what is left of a trial: days rounded up, hours, and the share by whichever ends first', () => {
  const left = trialLeft({ status: 'active', endsAt: iso(now + 2.5 * DAY), usedMinutes: 90 }, now)
  assert.equal(left.days, 3)
  assert.equal(left.hours, 8.5)
  assert.ok(Math.abs(left.share - 4.5 / 7) < 1e-9)
  const hoursFirst = trialLeft(
    { status: 'active', endsAt: iso(now + 6 * DAY), usedMinutes: 570 },
    now,
  )
  assert.equal(hoursFirst.hours, 0.5)
  assert.equal(hoursFirst.share, 0.95)
  const over = trialLeft({ status: 'active', endsAt: iso(now - DAY), usedMinutes: 700 }, now)
  assert.deepEqual([over.days, over.hours, over.share], [0, 0, 1])
})

test('Billing says where the trial stands', () => {
  assert.equal(
    trialLine({ status: 'pending', endsAt: null, usedMinutes: 0 }, now),
    'Starts when you connect Claude or ChatGPT',
  )
  assert.equal(
    trialLine({ status: 'active', endsAt: iso(now + DAY / 2), usedMinutes: 540 }, now),
    '1 day or 1 cloud hour left',
  )
  assert.match(
    trialLine({ status: 'expired', endsAt: iso(now - DAY), usedMinutes: 600 }, now),
    /paused until you subscribe/,
  )
})

test('the sidebar shows the trial near its end and once it ended, never at its start', () => {
  assert.equal(trialCard(null, now), null)
  assert.equal(trialCard({ status: 'pending', endsAt: null, usedMinutes: 0 }, now), null)
  // Day 2, two hours used: quiet.
  assert.equal(
    trialCard({ status: 'active', endsAt: iso(now + 5 * DAY), usedMinutes: 120 }, now),
    null,
  )
  // The last two days.
  const late = trialCard({ status: 'active', endsAt: iso(now + 1.5 * DAY), usedMinutes: 120 }, now)
  assert.equal(late?.ended, false)
  assert.equal(late?.line, '2 days or 8 cloud hours left. Then work pauses until you subscribe.')
  // The last two hours, early in the week.
  assert.ok(trialCard({ status: 'active', endsAt: iso(now + 6 * DAY), usedMinutes: 500 }, now))
  // Ended: paused until they subscribe, for two weeks after its end.
  const ended = trialCard({ status: 'expired', endsAt: iso(now - DAY), usedMinutes: 600 }, now)
  assert.equal(ended?.ended, true)
  assert.equal(ended?.title, 'Free trial ended')
  assert.equal(
    trialCard({ status: 'expired', endsAt: iso(now - 15 * DAY), usedMinutes: 600 }, now),
    null,
  )
})

test('onboarding starts on the plans, a trial waiting for its sign-in, or the computer', () => {
  const pending: Trial = { status: 'pending', endsAt: null, usedMinutes: 0 }
  assert.equal(firstPlanStep({ trial: null, inApp: false, machineLinked: false }), 'plans')
  assert.equal(firstPlanStep({ trial: pending, inApp: true, machineLinked: true }), 'trial')
  assert.equal(firstPlanStep({ trial: null, inApp: true, machineLinked: false }), 'computer')
  assert.equal(firstPlanStep({ trial: null, inApp: false, machineLinked: true }), 'computer')
  assert.equal(
    firstPlanStep({
      trial: { status: 'expired', endsAt: null, usedMinutes: 600 },
      inApp: false,
      machineLinked: false,
    }),
    'plans',
  )
})
