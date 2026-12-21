import assert from 'node:assert/strict'
import { test } from 'node:test'

// Onboarding's "Sign in with …" sent twice (two tabs, two clicks) reuses one account row
// (routes/accounts.ts); in the hub, the second request must not replace the attempt whose link
// the member may have opened already: with keepLive it is returned as it stands (src/logins.ts).
process.env.DATABASE_URL ??= 'postgresql://test@localhost/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
const { inHub } = await import('../src/hub/context.js')
const { startLogin, loginForAccount, endLogin, updateLogin, loginRows } =
  await import('../src/logins.js')
// The account's row, as the test sets it (no database here).
let ready = false
loginRows.claim = async (_input, pending) => !ready && !pending

function fakeHub() {
  const maps = new Map<string, Map<string, unknown>>()
  const dispatched: { loginId: string }[] = []
  const hub = {
    workspaceId: 'ws-login-start',
    local: (key: string, make: () => Map<string, unknown>) => {
      if (!maps.has(key)) maps.set(key, make())
      return maps.get(key)
    },
    durable: (key: string) => {
      if (!maps.has(key)) maps.set(key, new Map())
      return maps.get(key)
    },
    dispatch: async (_computer: unknown, message: { loginId: string }) => {
      dispatched.push(message)
      // The runner's answer takes a while: a second request comes in meanwhile.
      await new Promise((resolve) => setTimeout(resolve, 10))
      return 'sent'
    },
    sendToMember: (_memberId: string, message: unknown) => sent.push(message),
  }
  const sent: unknown[] = []
  return { hub: hub as never, dispatched, sent }
}

const input = {
  accountId: 'acct-1',
  memberId: 'm-1',
  computerId: 'c-1',
  account: { id: 'acct-1', provider: 'claude_code', source: 'brigade' } as never,
}
const computer = { id: 'c-1', kind: 'member_machine' }

test('two requests at once with keepLive make one attempt, and keep it', async (t) => {
  ready = false
  const checks = t.mock.method(loginRows, 'claim')
  const { hub, dispatched } = fakeHub()
  await inHub(hub, async () => {
    await Promise.all([
      startLogin(input, computer, { keepLive: true }),
      startLogin(input, computer, { keepLive: true }),
    ])
    // A delayed second write must see the first attempt. Otherwise it can put the row
    // back in signing_in after a fast failure instead of retrying it.
    assert.deepEqual(
      checks.mock.calls.map((call) => call.arguments[1]),
      [false, true],
    )
    assert.equal(dispatched.length, 1, 'one sign-in started on the computer')
    const first = loginForAccount('acct-1')!
    assert.equal(first.loginId, dispatched[0]!.loginId)
    // A later retry while it is under way: still that one.
    await startLogin(input, computer, { keepLive: true })
    assert.equal(dispatched.length, 1)
    assert.equal(loginForAccount('acct-1')!.loginId, first.loginId)
    // Once it ended (failed, cancelled), a retry starts a new one.
    endLogin(first.loginId)
    await startLogin(input, computer, { keepLive: true })
    assert.equal(dispatched.length, 2)
  })
})

test('without keepLive (Sign in again), a new attempt replaces the one under way', async () => {
  const { hub, dispatched } = fakeHub()
  await inHub(hub, async () => {
    await startLogin(input, computer)
    await startLogin(input, computer)
    assert.equal(dispatched.length, 2)
    assert.equal(loginForAccount('acct-1')!.loginId, dispatched[1]!.loginId)
  })
})

test('a late dispatch never covers the device code with the starting state', async () => {
  const { noteLogin } = await import('../src/hub/runner-messages.js')
  const { hub, sent, dispatched } = fakeHub()
  await inHub(hub, async () => {
    const starting = startLogin(
      { ...input, account: { id: input.accountId, provider: 'codex', source: 'brigade' } },
      computer,
    )
    const prompt = {
      url: 'https://auth.openai.com/codex/device',
      userCode: 'TEST-12345',
      flow: 'device',
    } as const
    await noteLogin(hub, { computerId: computer.id } as never, {
      type: 'account.login.prompt',
      loginId: dispatched[0]!.loginId,
      ...prompt,
    })
    await starting
    assert.deepEqual(sent, [
      { type: 'account.login', accountId: input.accountId, state: 'open_url', ...prompt },
    ])
  })
})

test('a retry as an attempt succeeds starts no other: finishing, then ready', async () => {
  ready = false
  const { hub, dispatched } = fakeHub()
  await inHub(hub, async () => {
    await startLogin(input, computer, { keepLive: true })
    const first = loginForAccount('acct-1')!
    // The runner said it succeeded; its row is being written (noteLogin): the attempt stays.
    updateLogin(first.loginId, { finishing: true })
    await startLogin(input, computer, { keepLive: true })
    assert.equal(dispatched.length, 1)
    // Written ready, then ended: a retry finds the row ready and starts nothing.
    ready = true
    endLogin(first.loginId)
    assert.equal(await startLogin(input, computer, { keepLive: true }), 'ready')
    assert.equal(dispatched.length, 1)
    assert.equal(loginForAccount('acct-1'), undefined)
  })
})

test("the computer installing a sign-in's CLI is shown until its link, never after", async () => {
  ready = false
  const { noteLogin } = await import('../src/hub/runner-messages.js')
  const { hub, sent } = fakeHub()
  await inHub(hub, async () => {
    await startLogin(input, computer)
    const login = loginForAccount('acct-1')!
    const conn = { computerId: 'c-1' } as never
    const installing = {
      type: 'account.login.progress',
      loginId: login.loginId,
      step: 'installing',
    }
    // From another computer: ignored.
    await noteLogin(hub, { computerId: 'c-2' } as never, installing as never)
    assert.equal(loginForAccount('acct-1')!.last.state, 'starting')
    sent.length = 0
    await noteLogin(hub, conn, installing as never)
    const shown = { type: 'account.login', accountId: 'acct-1', state: 'installing' }
    assert.deepEqual(loginForAccount('acct-1')!.last, shown, 'a dashboard opened later sees it too')
    assert.deepEqual(sent, [shown])
    // Its link: shown. A late word of the install never hides it.
    await noteLogin(hub, conn, {
      type: 'account.login.prompt',
      loginId: login.loginId,
      url: 'https://auth.openai.com/codex/device',
      userCode: 'ABCD-12345',
      flow: 'device',
    } as never)
    sent.length = 0
    await noteLogin(hub, conn, installing as never)
    assert.equal(loginForAccount('acct-1')!.last.state, 'open_url')
    assert.deepEqual(sent, [])
  })
})
