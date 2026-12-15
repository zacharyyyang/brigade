import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

// A sign-in on a computer whose runner went away. A connection that drops and comes back keeps
// the sign-ins its runner says it still runs (hello's signIns), where every one was cancelled
// before, link and all. One whose computer stays away is given up after LOGIN_AWAY_MS, where it
// said "signing in" for as long as the computer stayed off (Kyle, 8 Dec).
process.env.DATABASE_URL ??= 'postgresql://test@127.0.0.1:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
const { PROTOCOL_VERSION } = await import('@brigade/contracts')
type HubHost = import('../src/hub/host.js').HubHost
type RunnerConn = import('../src/hub/host.js').RunnerConn
const { WorkspaceHub } = await import('../src/hub/workspace-hub.js')
const { onRunnerClose, giveUpLoginsAway } = await import('../src/hub/runner-messages.js')
const { inHub } = await import('../src/hub/context.js')
const { beginLogin, loginForAccount, loginsLost, LOGIN_AWAY_MS } = await import('../src/logins.js')
const { prisma } = await import('../src/db.js')

// No database: the rows it writes, as asked.
const written: unknown[] = []
Object.defineProperty(prisma, 'account', {
  value: {
    updateMany: async (args: unknown) => {
      written.push(args)
      return { count: 1 }
    },
  },
  configurable: true,
})

class Host implements HubHost {
  readonly hibernates = false
  scheduled = new Map<string, number>()
  schedule(key: string, delayMs: number) {
    this.scheduled.set(key, delayMs)
  }
  cancel(key: string) {
    this.scheduled.delete(key)
  }
  load<T>(): T | undefined {
    return undefined
  }
  save() {}
  persist() {}
}

function setup() {
  const host = new Host()
  const hub = new WorkspaceHub('ws', host)
  const told: { memberId: string; message: unknown }[] = []
  hub.sendToMember = (memberId, message) => void told.push({ memberId, message })
  const conn: RunnerConn = {
    kind: 'runner',
    id: 'conn-1',
    runnerId: 'runner-1',
    computerId: 'c-1',
    organizationId: 'org',
    workspaceId: 'ws',
    connectedAt: Date.now(),
    protocolVersion: PROTOCOL_VERSION,
    socket: { send() {}, close() {} } as never,
    heardAt: Date.now(),
    queue: Promise.resolve(),
    retries: new Map(),
    warnedInline: false,
  }
  hub.runners.set('c-1', conn)
  return { hub, host, conn, told }
}

const login = (accountId: string, computerId = 'c-1') =>
  beginLogin({
    accountId,
    memberId: 'm-1',
    computerId,
    account: { id: accountId, provider: 'codex', source: 'brigade' } as never,
  })

test('a runner back from a dropped connection keeps the sign-ins it still runs', async () => {
  const { hub } = setup()
  await inHub(hub, async () => {
    const live = login('acct-live')
    const gone = login('acct-gone')
    login('acct-elsewhere', 'c-2')
    // It says it still runs one: only the other is lost.
    assert.deepEqual(
      loginsLost('c-1', [live.loginId]).map((l) => l.accountId),
      ['acct-gone'],
    )
    // An older runner says nothing: both are lost, as after a restart.
    assert.deepEqual(
      loginsLost('c-1', undefined).map((l) => l.accountId),
      ['acct-live', 'acct-gone'],
    )
    // A restarted runner runs none.
    assert.equal(loginsLost('c-1', []).length, 2)
    assert.ok(gone)
  })
})

test('a computer that goes away with a sign-in under way has it given up later, not at once', async () => {
  const { hub, host, conn, told } = setup()
  await inHub(hub, async () => {
    login('acct-1')
    onRunnerClose(hub, conn)
    assert.equal(host.scheduled.get('logins:c-1'), LOGIN_AWAY_MS)
    // Still under way meanwhile: it may come back.
    assert.ok(loginForAccount('acct-1'))
    assert.equal(told.length, 0)
    written.length = 0
    await hub.onTimer('logins:c-1')
    assert.equal(loginForAccount('acct-1'), undefined, 'the sign-in ended')
    assert.deepEqual(written, [
      { where: { id: 'acct-1', status: 'signing_in' }, data: { status: 'needs_sign_in' } },
    ])
    assert.equal(told.length, 1)
    assert.equal(told[0]!.memberId, 'm-1')
    assert.deepEqual(
      { ...(told[0]!.message as object), error: undefined },
      { type: 'account.login', accountId: 'acct-1', state: 'failed', error: undefined },
    )
    assert.match((told[0]!.message as { error: string }).error, /offline/)
  })
})

test('a computer back before the delay keeps its sign-in', async () => {
  const { hub, conn, told } = setup()
  await inHub(hub, async () => {
    login('acct-1')
    onRunnerClose(hub, conn)
    // Connected again (its hello cancels the timer; were it to fire anyway, nothing happens).
    hub.runners.set('c-1', conn)
    await giveUpLoginsAway(hub, 'c-1')
    assert.ok(loginForAccount('acct-1'))
    assert.equal(told.length, 0)
  })
})

test('a computer that goes away with no sign-in under way sets no timer', async () => {
  const { hub, host, conn } = setup()
  await inHub(hub, async () => {
    onRunnerClose(hub, conn)
    assert.equal(host.scheduled.has('logins:c-1'), false)
  })
})

test('a row that could not be written keeps its sign-in, tried again soon, and the others go on', async () => {
  const { hub, host, conn, told } = setup()
  const { LOGIN_AWAY_RETRY_MS } = await import('../src/logins.js')
  const account = prisma.account as unknown as { updateMany: (args: unknown) => Promise<unknown> }
  const updateMany = account.updateMany
  account.updateMany = async (args: unknown) => {
    if ((args as { where: { id: string } }).where.id === 'acct-1') throw new Error('db down')
    return updateMany(args)
  }
  try {
    await inHub(hub, async () => {
      login('acct-1')
      login('acct-2')
      hub.runners.delete(conn.computerId)
      await giveUpLoginsAway(hub, 'c-1')
      assert.ok(loginForAccount('acct-1'), 'kept, to give up again')
      assert.equal(loginForAccount('acct-2'), undefined, 'the other one was given up')
      assert.deepEqual(
        told.map((t) => (t.message as { accountId: string }).accountId),
        ['acct-2'],
      )
      // That sign-in alone, on a timer of its own.
      const kept = loginForAccount('acct-1')!
      assert.equal(host.scheduled.get(`logins:c-1:${kept.loginId}`), LOGIN_AWAY_RETRY_MS)
      assert.equal(host.scheduled.has('logins:c-1'), false)
    })
  } finally {
    account.updateMany = updateMany
  }
})

test('a sign-in whose outcome is being written is left to it', async () => {
  const { hub, conn, told } = setup()
  await inHub(hub, async () => {
    const pending = login('acct-1')
    const { updateLogin } = await import('../src/logins.js')
    updateLogin(pending.loginId, { finishing: true })
    hub.runners.delete(conn.computerId)
    await giveUpLoginsAway(hub, 'c-1')
    assert.ok(loginForAccount('acct-1'))
    assert.equal(told.length, 0)
  })
})

test('a retry for an old sign-in never shortens the wait of a newer one', async () => {
  const { hub, host, conn, told } = setup()
  await inHub(hub, async () => {
    const old = login('acct-1')
    // The runner came back, a new sign-in started for another account, and it went away again.
    const fresh = login('acct-2')
    onRunnerClose(hub, conn)
    assert.equal(host.scheduled.get('logins:c-1'), LOGIN_AWAY_MS)
    // The old one's retry fires: only it is given up.
    await hub.onTimer(`logins:c-1:${old.loginId}`)
    assert.equal(loginForAccount('acct-1'), undefined)
    assert.equal(loginForAccount('acct-2')?.loginId, fresh.loginId)
    assert.deepEqual(
      told.map((t) => (t.message as { accountId: string }).accountId),
      ['acct-1'],
    )
    assert.equal(host.scheduled.get('logins:c-1'), LOGIN_AWAY_MS)
  })
})

test('a link said again after a code came is not shown over the code being checked', async () => {
  const { hub, conn, told } = setup()
  const { onRunnerMessage } = await import('../src/hub/runner-messages.js')
  const { updateLogin } = await import('../src/logins.js')
  conn.protocolVersion = PROTOCOL_VERSION
  await inHub(hub, async () => {
    const pending = login('acct-1')
    const prompt = {
      type: 'account.login.prompt',
      loginId: pending.loginId,
      url: 'https://claude.ai/oauth/authorize?code=true&state=s1',
      flow: 'paste',
    }
    await onRunnerMessage(hub, conn, JSON.stringify(prompt))
    assert.equal(loginForAccount('acct-1')!.last.state, 'open_url')
    // The member pasted the code, which went on this connection (submitLoginCode).
    updateLogin(pending.loginId, {
      last: { type: 'account.login', accountId: 'acct-1', state: 'verifying' },
      codeOn: conn.id,
    })
    told.length = 0
    // The link said again on that connection was on its way before the code came: ignored.
    await onRunnerMessage(hub, conn, JSON.stringify(prompt))
    assert.equal(loginForAccount('acct-1')!.last.state, 'verifying')
    assert.equal(told.length, 0)
    // Said again on a newer connection: the code never reached the runner, the link shows again.
    const newer = { ...conn, id: 'conn-2', queue: Promise.resolve() }
    hub.runners.set('c-1', newer)
    await onRunnerMessage(hub, newer, JSON.stringify(prompt))
    assert.equal(loginForAccount('acct-1')!.last.state, 'open_url')
    assert.equal(told.length, 1)
    updateLogin(pending.loginId, {
      last: { type: 'account.login', accountId: 'acct-1', state: 'verifying' },
      codeOn: conn.id,
    })
    // Another link, though, shows.
    await onRunnerMessage(
      hub,
      conn,
      JSON.stringify({ ...prompt, url: 'https://claude.ai/oauth/authorize?code=true&state=s2' }),
    )
    assert.equal(loginForAccount('acct-1')!.last.state, 'open_url')
  })
})

test('a code sent to the computer notes the connection it went on', async () => {
  const { hub, conn } = setup()
  const { submitLoginCode } = await import('../src/logins.js')
  await inHub(hub, async () => {
    login('acct-1')
    assert.equal(submitLoginCode('acct-1', 'm-1', 'the-code'), 'ok')
    const pending = loginForAccount('acct-1')!
    assert.equal(pending.last.state, 'verifying')
    assert.equal(pending.codeOn, conn.id)
  })
})

test('a queued sign-in that expires between hello and flushQueue is settled, not left stuck', async () => {
  const { hub, conn, told } = setup()
  const { startLogin, loginRows } = await import('../src/logins.js')
  const prevReady = loginRows.ready
  const prevRunnerCommand = Object.getOwnPropertyDescriptor(prisma, 'runnerCommand')
  const sentToRunner: string[] = []
  conn.socket = { send: (text: string) => void sentToRunner.push(text), close() {} } as never
  loginRows.ready = async () => false
  Object.defineProperty(prisma, 'runnerCommand', {
    value: { findMany: async () => [] },
    configurable: true,
  })
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  try {
    // Computer is waking/restarting: dispatch queues account.login.start without sending.
    hub.runners.delete('c-1')
    ;(hub as unknown as { restarting: Map<string, { until: number }> }).restarting.set('c-1', {
      until: Date.now() + 60_000,
    })
    await inHub(hub, async () => {
      const state = await startLogin(
        {
          accountId: 'acct-exp',
          memberId: 'm-1',
          computerId: 'c-1',
          account: { id: 'acct-exp', provider: 'codex', source: 'brigade' } as never,
        },
        { id: 'c-1', kind: 'cloud' },
      )
      assert.equal((state as { state: string }).state, 'starting')
      // Just before QUEUE_TTL_MS (10 min): hello keeps it via queuedLoginIds.
      mock.timers.tick(10 * 60_000 - 50)
      const kept = hub.queuedLoginIds('c-1')
      assert.equal(kept.length, 1)
      assert.equal(loginsLost('c-1', kept).length, 0)

      // Clock crosses QUEUE_TTL_MS before flushQueue runs, while the runner is now online.
      mock.timers.tick(100)
      ;(hub as unknown as { restarting: Map<string, unknown> }).restarting.delete('c-1')
      hub.runners.set('c-1', conn)
      written.length = 0
      told.length = 0
      await hub.flushQueue('c-1', conn)

      assert.equal(sentToRunner.length, 0, 'expired start is not sent to the runner')
      assert.equal(loginForAccount('acct-exp'), undefined, 'live login is cleared')
      assert.deepEqual(written, [
        { where: { id: 'acct-exp', status: 'signing_in' }, data: { status: 'needs_sign_in' } },
      ])
      assert.equal(told.length, 1)
      assert.equal((told[0]!.message as { state: string }).state, 'failed')

      // A keepLive retry now starts a fresh attempt rather than returning the stuck one.
      const retry = await startLogin(
        {
          accountId: 'acct-exp',
          memberId: 'm-1',
          computerId: 'c-1',
          account: { id: 'acct-exp', provider: 'codex', source: 'brigade' } as never,
        },
        { id: 'c-1', kind: 'cloud' },
        { keepLive: true },
      )
      assert.equal((retry as { state: string }).state, 'starting')
      assert.equal(sentToRunner.length, 1, 'fresh retry is sent immediately to the online runner')
    })
  } finally {
    mock.timers.reset()
    loginRows.ready = prevReady
    if (prevRunnerCommand) Object.defineProperty(prisma, 'runnerCommand', prevRunnerCommand)
  }
})
