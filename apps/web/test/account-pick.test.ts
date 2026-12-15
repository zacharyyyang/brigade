import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultAccount, pickAccount, pickComputer } from '../lib/account-pick'
import { accountRuns, endpointModel, runningAccounts } from '@brigade/contracts'

// Ada's default on the cloud computer was added first; Bob's own came later.
const adas = { id: 'ada', mine: false, isDefault: true }
const bobs = { id: 'bob', mine: true, isDefault: true }

test("a member's own default comes before a shared one added earlier", () => {
  assert.equal(defaultAccount([adas, bobs])?.id, 'bob')
})

test('their own account, even not default, before a shared one', () => {
  assert.equal(defaultAccount([adas, { ...bobs, isDefault: false }])?.id, 'bob')
})

test('without one of their own, the shared default', () => {
  assert.equal(defaultAccount([{ id: 'cat', mine: false, isDefault: false }, adas])?.id, 'ada')
})

test('a pick stays, while it is usable', () => {
  assert.equal(pickAccount([adas, bobs], 'ada')?.id, 'ada')
  assert.equal(pickAccount([adas, bobs], 'gone')?.id, 'bob')
})

test('a new thread goes to the computer that has an account it can run on, unless one was picked', () => {
  const cloud = { id: 'cloud' }
  const mac = { id: 'mac' }
  const claude = { computer: mac, provider: 'claude_code' }
  const runs = (a: { provider: string }) => a.provider === 'claude_code'
  // The cloud computer is listed first, the Claude login is on the Mac.
  assert.equal(pickComputer([cloud, mac], [claude], runs)?.id, 'mac')
  assert.equal(pickComputer([cloud, mac], [claude], runs, 'cloud')?.id, 'cloud')
  // Nowhere to run: the first, where the box says why.
  assert.equal(pickComputer([cloud, mac], [], runs)?.id, 'cloud')
  assert.equal(pickComputer([], [claude], runs), undefined)
})

test("an endpoint's model goes to the computer of its own endpoint, not the first with any", () => {
  // Endpoint A on the cloud computer (listed first), endpoint B on the Mac; the teammate runs B's.
  const cloud = { id: 'cloud' }
  const mac = { id: 'mac' }
  const a = { id: 'acc_a', computer: cloud, provider: 'endpoint' }
  const b = { id: 'acc_b', computer: mac, provider: 'endpoint' }
  const model = endpointModel('acc_b', 'llama-4')
  const runs = (account: { id: string; provider: string }) => accountRuns(account, 'pi', model)
  assert.equal(pickComputer([cloud, mac], [a, b], runs)?.id, 'mac')
  assert.ok(!runs(a))
  assert.ok(runs(b))
  // With B gone, no computer has it: the first, where the box says it has no account.
  assert.equal(pickComputer([cloud, mac], [a], runs)?.id, 'cloud')
})

test("AI included's account runs Claude Code on Haiku only where no Claude account is", () => {
  const cloud = { id: 'cloud' }
  const included = {
    id: 'inc',
    computer: cloud,
    provider: 'openrouter',
    included: true,
    mine: false,
    isDefault: true,
  }
  const claude = {
    id: 'claude',
    computer: cloud,
    provider: 'claude_code',
    mine: true,
    isDefault: true,
  }
  const pick = (accounts: (typeof included | typeof claude)[], model: string | null) =>
    pickAccount(runningAccounts(accounts, 'claude_code', model))?.id
  assert.equal(pick([included], 'claude-haiku-5-5'), 'inc')
  assert.equal(pick([included, claude], 'claude-haiku-5-5'), 'claude')
  // Claude Code's Default and a model AI included does not run need a Claude account.
  assert.equal(pick([included], null), undefined)
  assert.equal(pick([included], 'claude-opus-5-5'), undefined)
  const runs = (a: { id: string; provider: string; included?: boolean }) =>
    accountRuns(a, 'claude_code', 'claude-haiku-5-5')
  assert.equal(pickComputer([{ id: 'mac' }, cloud], [included], runs)?.id, 'cloud')
})
