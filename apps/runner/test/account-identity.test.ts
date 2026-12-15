import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import type { AccountRef } from '@brigade/contracts'
import { forgetIdentityReads, reportIdentity } from '../src/account-identity.js'

// Who an account a turn ran on is signed in as, told to the API after its turns, at most every
// few hours per account (account.identity).
const claude: AccountRef = { id: 'acct1', provider: 'claude_code', source: 'brigade' }
const hour = 60 * 60_000

beforeEach(() => forgetIdentityReads())

test('a login Brigade signed in: told once, then again only hours later', async () => {
  const sent: unknown[] = []
  const send = (m: unknown) => (sent.push(m), true)
  let reads = 0
  const read = async () => (reads++, { email: 'ada@example.com', org: 'org-1' })
  await reportIdentity(claude, send, read, 0)
  await reportIdentity(claude, send, read, hour)
  assert.equal(reads, 1)
  assert.deepEqual(sent, [
    { type: 'account.identity', accountId: 'acct1', email: 'ada@example.com', org: 'org-1' },
  ])
  await reportIdentity(claude, send, read, 7 * hour)
  assert.equal(reads, 2)
  // Another account has its own.
  await reportIdentity({ ...claude, id: 'acct2' }, send, read, 7 * hour)
  assert.equal(reads, 3)
})

test('nothing told when the CLI names no one (a Claude token) or cannot say', async () => {
  const sent: unknown[] = []
  const send = (m: unknown) => (sent.push(m), true)
  await reportIdentity(claude, send, async () => ({}), 0)
  await reportIdentity(
    { ...claude, id: 'acct2' },
    send,
    () => Promise.reject(new Error('offline')),
    0,
  )
  await reportIdentity(
    { ...claude, id: 'g', provider: 'antigravity' },
    send,
    async () => ({ email: 'x@example.com' }),
    0,
  )
  assert.deepEqual(sent, [])
})

test("the machine's own login is read again after nearly every turn, told when it changed", async () => {
  const machine: AccountRef = { id: 'm1', provider: 'codex', source: 'machine' }
  const sent: { email?: string }[] = []
  const send = (m: { email?: string }) => (sent.push(m), true)
  let who = 'ada@example.com'
  const read = async () => ({ email: who })
  await reportIdentity(machine, send, read, 0)
  await reportIdentity(machine, send, read, 2 * 60_000)
  assert.equal(sent.length, 1, 'the same person, not told again')
  // Signed in as someone else outside Brigade.
  who = 'bob@example.com'
  await reportIdentity(machine, send, read, 4 * 60_000)
  assert.deepEqual(
    sent.map((m) => m.email),
    ['ada@example.com', 'bob@example.com'],
  )
})

test('not connected: told after the next turn, not hours later', async () => {
  let connected = false
  const sent: unknown[] = []
  const send = (m: unknown) => (connected ? (sent.push(m), true) : false)
  const read = async () => ({ org: 'org-1' })
  await reportIdentity(claude, send, read, 0)
  connected = true
  await reportIdentity(claude, send, read, 1000)
  assert.equal(sent.length, 1)
})
