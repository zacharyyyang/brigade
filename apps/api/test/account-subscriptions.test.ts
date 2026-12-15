import assert from 'node:assert/strict'
import { test } from 'node:test'
import { subscriptionIds } from '../src/subscriptions.js'

// One subscription signed in on several computers (src/subscriptions.ts): which logins the usage
// menu shows as one.

const row = (
  id: string,
  over: Partial<{
    memberId: string
    provider: string
    email: string | null
    vendorOrg: string | null
  }> = {},
  day = Number(id.replace(/\D/g, '')) || 1,
) => ({
  id,
  memberId: 'm1',
  provider: 'claude_code',
  email: 'ada@example.com',
  vendorOrg: null,
  createdAt: new Date(Date.UTC(2026, 10, day)),
  ...over,
})

test("one member's logins under one email are one subscription, named by the oldest", () => {
  const ids = subscriptionIds([row('a2'), row('a1', { email: ' ADA@example.com ' })])
  assert.equal(ids.get('a1'), 'a1')
  assert.equal(ids.get('a2'), 'a1')
})

test('two organizations under one email stay apart; an unknown one joins only a single one', () => {
  // Personal and team under one email: a token that can't tell which stands alone.
  const both = subscriptionIds([
    row('a1'),
    row('a2', { vendorOrg: 'team' }),
    row('a3', { vendorOrg: 'personal' }),
  ])
  assert.deepEqual(
    ['a1', 'a2', 'a3'].map((id) => both.get(id)),
    ['a1', 'a2', 'a3'],
  )
  // One organization known: it is that one, oldest or not. None known: the unknown ones are one.
  const one = subscriptionIds([row('a1'), row('a2', { vendorOrg: 'personal' }), row('a4')])
  assert.deepEqual(
    ['a1', 'a2', 'a4'].map((id) => one.get(id)),
    ['a2', 'a2', 'a2'],
  )
  const none = subscriptionIds([row('a1'), row('a4')])
  assert.equal(none.get('a4'), 'a1')
})

test("another member's, another provider's and an unknown email stay their own", () => {
  const ids = subscriptionIds([
    row('a1'),
    row('a2', { memberId: 'm2' }),
    row('a3', { provider: 'codex' }),
    row('a4', { email: null }),
    row('a5', { email: null }),
  ])
  for (const id of ['a2', 'a3', 'a4', 'a5']) assert.equal(ids.get(id), id)
})
