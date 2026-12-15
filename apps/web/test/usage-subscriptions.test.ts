import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Account } from '../lib/api'
import { currentUsage, defaultSubscription, subscriptions } from '../lib/usage-subscriptions'

// The usage menu shows a subscription signed in on several computers once, with the usage its
// latest login read (lib/usage-subscriptions.ts).
const now = Date.UTC(2026, 10, 28, 14)
const iso = (hoursAgo: number) => new Date(now - hoursAgo * 60 * 60_000).toISOString()
const cloud = { id: 'c1', name: 'Workspace computer', kind: 'cloud' } as const
const mac = { id: 'c2', name: 'MacBook-Pro.local', kind: 'member_machine' } as const

const account = (id: string, over: Partial<Account> = {}): Account => ({
  id,
  provider: 'claude_code',
  source: 'brigade',
  label: id,
  email: 'ada@example.com',
  plan: null,
  status: 'ready',
  exhaustedUntil: null,
  isDefault: false,
  lastUsage: [{ window: 'seven_day', utilization: 0.1, resetsAt: null }],
  lastUsageAt: iso(1),
  subscription: id,
  computer: cloud,
  login: null,
  mine: true,
  shared: true,
  addedBy: 'Ada',
  ...over,
})

test("one subscription's logins show once, with every computer and the latest usage", () => {
  const latest = [{ window: 'seven_day', utilization: 0.02, resetsAt: null }]
  const shown = subscriptions(
    [
      account('a1', { lastUsageAt: iso(12), isDefault: true }),
      account('a2', {
        subscription: 'a1',
        computer: mac,
        plan: 'max',
        lastUsage: latest,
        lastUsageAt: iso(1),
      }),
    ],
    now,
  )
  assert.equal(shown.length, 1)
  assert.deepEqual(shown[0]!.computers, [cloud, mac])
  assert.deepEqual(shown[0]!.usage, latest)
  assert.equal(shown[0]!.plan, 'max')
  assert.equal(shown[0]!.isDefault, true)
})

test('out of usage once every login is: a reply on one proves it works there', () => {
  const until = new Date(now + 60 * 60_000).toISOString()
  const later = new Date(now + 2 * 60 * 60_000).toISOString()
  const [working] = subscriptions(
    [account('a1'), account('a2', { subscription: 'a1', exhaustedUntil: until })],
    now,
  )
  assert.equal(working!.exhaustedUntil, null)
  const [out] = subscriptions(
    [
      account('a1', { exhaustedUntil: later }),
      account('a2', { subscription: 'a1', exhaustedUntil: until }),
    ],
    now,
  )
  assert.equal(out!.exhaustedUntil, until)
})

test("nothing to show, or another member's quiet for a week, is left out", () => {
  const shown = subscriptions(
    [
      account('a1', { lastUsage: null, lastUsageAt: null }),
      account('b1', { mine: false, addedBy: 'Bob', lastUsageAt: iso(8 * 24) }),
      account('b2', { mine: false, addedBy: 'Bob', email: 'bob@example.com' }),
      account('a3', { email: 'ada@work.example', lastUsageAt: iso(30 * 24) }),
    ],
    now,
  )
  assert.deepEqual(
    shown.map((s) => s.key),
    ['b2', 'a3'],
  )
})

test("an older API's accounts, without subscriptions, each show", () => {
  const { subscription: _, ...older } = account('a1')
  assert.equal(subscriptions([older, { ...older, id: 'a2' }], now).length, 2)
})

test("the summary stands for the member's own default, not a shared one added first", () => {
  const accounts = [
    account('b1', { mine: false, isDefault: true, addedBy: 'Bob', email: 'bob@example.com' }),
    account('a1', { isDefault: true }),
  ]
  const shown = subscriptions(accounts, now)
  assert.equal(defaultSubscription(accounts, 'claude_code', shown)?.key, 'a1')
  assert.equal(defaultSubscription(accounts, 'codex', shown), undefined)
})

test('a window that reset since it was read shows 0%, without its past reset', () => {
  const later = new Date(now + 60 * 60_000).toISOString()
  assert.deepEqual(
    currentUsage(
      [
        { window: 'five_hour', utilization: 0.34, resetsAt: iso(10) },
        { window: 'seven_day', utilization: 0.46, resetsAt: later },
      ],
      now,
    ),
    [
      { window: 'five_hour', utilization: 0, resetsAt: null },
      { window: 'seven_day', utilization: 0.46, resetsAt: later },
    ],
  )
})

test('subscriptions keep pausedThreads count and stay visible while threads are paused', () => {
  const shown = subscriptions(
    [
      account('a1', {
        provider: 'antigravity',
        lastUsage: null,
        lastUsageAt: null,
        pausedThreads: 4,
      }),
    ],
    now,
  )
  assert.equal(shown.length, 1)
  assert.equal(shown[0]!.accountId, 'a1')
  assert.equal(shown[0]!.pausedThreads, 4)
})
