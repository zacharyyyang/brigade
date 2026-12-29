import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { isHostBridgeDenied, isHostBridgeInitMethod } from '../src/browser-policy.js'
import {
  BrowserExclusiveLock,
  browserMcpServer,
  idleBrowsers,
  isBrowserTool,
  stopIdle,
} from '../src/browsers.js'
import { chromeLogErrors } from '../src/chrome-log.js'
import { profileUser } from '../src/teammates.js'

const MIN = 60_000

test('browser tools, as each harness names them, start the browser; others do not', () => {
  assert.equal(isBrowserTool('mcp__browser__browser_navigate'), true)
  assert.equal(isBrowserTool('browser.browser_snapshot'), true)
  assert.equal(isBrowserTool('browser_click'), true)
  assert.equal(isBrowserTool('mcp__harness-tools__start_preview'), false)
  assert.equal(isBrowserTool('Bash'), false)
  assert.equal(isBrowserTool('mcp__harness-tools__fill_credential'), false)
})

test('a browser nobody used for the idle time is stopped, one in use is not', () => {
  const used = new Map([
    ['bt-a', 0],
    ['bt-b', 10 * MIN],
  ])
  assert.deepEqual(
    idleBrowsers(['bt-a', 'bt-b'], used, 15 * MIN, () => false, 15 * MIN),
    ['bt-a'],
  )
  // Used again since: it stays.
  used.set('bt-a', 14 * MIN)
  assert.deepEqual(
    idleBrowsers(['bt-a', 'bt-b'], used, 16 * MIN, () => false, 15 * MIN),
    [],
  )
})

test('a browser the runner never saw used is counted from when it first sees it', () => {
  const used = new Map<string, number>()
  assert.deepEqual(
    idleBrowsers(['bt-a'], used, 100 * MIN, () => false, 15 * MIN),
    [],
  )
  assert.equal(used.get('bt-a'), 100 * MIN)
  assert.deepEqual(
    idleBrowsers(['bt-a'], used, 115 * MIN, () => false, 15 * MIN),
    ['bt-a'],
  )
})

test('a browser a person has control of is never idle, and is counted from when they hand back', () => {
  const used = new Map([['bt-a', 0]])
  let controlled = true
  assert.deepEqual(
    idleBrowsers(['bt-a'], used, 60 * MIN, () => controlled, 15 * MIN),
    [],
  )
  controlled = false
  assert.deepEqual(
    idleBrowsers(['bt-a'], used, 70 * MIN, () => controlled, 15 * MIN),
    [],
  )
  assert.deepEqual(
    idleBrowsers(['bt-a'], used, 75 * MIN, () => controlled, 15 * MIN),
    ['bt-a'],
  )
})

test('a stopped browser is forgotten', () => {
  const used = new Map([['bt-a', 0]])
  assert.deepEqual(
    idleBrowsers([], used, 60 * MIN, () => false, 15 * MIN),
    [],
  )
  assert.equal(used.has('bt-a'), false)
})

test("Chrome's last errors, without the ones repeated inside later ones", () => {
  const log = [
    '[1:2:0101/000000.000:INFO:x.cc(1)] fine',
    '[1:2:0101/000000.000:ERROR:ozone.cc(10)] Missing X server or $DISPLAY',
    '[1:2:0101/000000.000:ERROR:browser.cc(20)] Unable to show message box: Missing X server or $DISPLAY',
    '[1:2:0101/000000.000:FATAL:main.cc(30)] The platform failed to initialize.  Exiting.',
  ].join('\n')
  assert.equal(
    chromeLogErrors(log),
    'Missing X server or $DISPLAY / The platform failed to initialize.  Exiting.',
  )
  assert.equal(chromeLogErrors(''), '')
})

test('a browser used or taken control of while another one stops is not stopped', async () => {
  let clock = 20 * MIN
  const used = new Map([
    ['bt-a', 0],
    ['bt-b', 0],
    ['bt-c', 0],
  ])
  const controlled = new Set<string>()
  const stopped: string[] = []
  await stopIdle(
    ['bt-a', 'bt-b', 'bt-c'],
    used,
    (user) => controlled.has(user),
    async (user) => {
      stopped.push(user)
      // The stop takes a while: meanwhile b is used, and a person takes control of c.
      clock += 10_000
      used.set('bt-b', clock)
      controlled.add('bt-c')
    },
    () => clock,
    15 * MIN,
  )
  assert.deepEqual(stopped, ['bt-a'])
})

test('profileUser formats shared browser profile Linux users with bp- prefix', () => {
  assert.equal(profileUser('cm123abc'), 'bp-cm123abc')
  assert.throws(() => profileUser(''), /Invalid browser profile id/)
})

test('browserMcpServer builds direct and shared socket args', () => {
  const direct = browserMcpServer(21000, '/home/bt-a/.browser-tabs/s1.json', { lazy: true })
  assert.equal(direct.args[1], '21000')
  assert.match(direct.lazy ?? '', /direct$/)

  const shared = browserMcpServer(
    { socket: '/run/brigade-browser/s1/bt-a/cdp.sock' },
    '/home/bt-a/.browser-tabs/s1.json',
    { lazy: true },
  )
  assert.equal(shared.args[1], '--socket')
  assert.equal(shared.args[2], '/run/brigade-browser/s1/bt-a/cdp.sock')
  assert.match(shared.lazy ?? '', /socket$/)
})

test('BrowserExclusiveLock serializes threads and wakes the next waiter on release', async () => {
  const writes: Array<[string, string | null]> = []
  const lock = new BrowserExclusiveLock(async (profileId, sessionId) => {
    writes.push([profileId, sessionId])
  })
  await lock.acquire('p1', 's1')
  assert.equal(lock.holder('p1'), 's1')
  // Re-acquiring for the same session is a no-op.
  await lock.acquire('p1', 's1')
  // Releasing by a non-holder does nothing.
  lock.release('p1', 's2')
  assert.equal(lock.holder('p1'), 's1')

  let s2Acquired = false
  const waiting = lock.acquire('p1', 's2', 1000).then(() => {
    s2Acquired = true
  })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(s2Acquired, false)

  lock.release('p1', 's1')
  await waiting
  assert.equal(s2Acquired, true)
  assert.equal(lock.holder('p1'), 's2')

  // A third session times out while s2 holds the lock.
  await assert.rejects(() => lock.acquire('p1', 's3', 30), /one thread at a time/)
  await lock.release('p1', 's2')
  assert.equal(lock.holder('p1'), undefined)
  assert.deepEqual(writes[writes.length - 1], ['p1', null])
})

test('BrowserExclusiveLock hands lock straight to queued waiter so an intervening acquire cannot steal it', async () => {
  const lock = new BrowserExclusiveLock()
  await lock.acquire('p1', 's1')
  const s2Wait = lock.acquire('p1', 's2', 1000)
  // Release hands ownership synchronously to s2 before s2 resumes.
  lock.release('p1', 's1')
  assert.equal(lock.holder('p1'), 's2')
  // An acquire arriving before s2's microtask resumes must queue behind s2, not steal the lock.
  let s3Acquired = false
  const s3Wait = lock.acquire('p1', 's3', 1000).then(() => {
    s3Acquired = true
  })
  await s2Wait
  assert.equal(s3Acquired, false)
  assert.equal(lock.holder('p1'), 's2')
  lock.release('p1', 's2')
  await s3Wait
  assert.equal(s3Acquired, true)
  assert.equal(lock.holder('p1'), 's3')
  lock.release('p1', 's3')
})

test('host-bridge policy denies cookie extraction and browser-wide destructive CDP calls', () => {
  assert.equal(isHostBridgeDenied('Storage.getCookies'), true)
  assert.equal(isHostBridgeDenied('Network.getCookies'), true)
  assert.equal(isHostBridgeDenied('Network.getAllCookies'), true)
  assert.equal(isHostBridgeDenied('Browser.close'), true)
  assert.equal(isHostBridgeDenied('Target.createBrowserContext'), true)
  assert.equal(isHostBridgeDenied('Page.navigate'), false)
  assert.equal(isHostBridgeDenied('Target.createTarget'), false)
  assert.equal(isHostBridgeInitMethod('Browser.getVersion'), true)
  assert.equal(isHostBridgeInitMethod('Target.getTargets'), true)
  assert.equal(isHostBridgeInitMethod('Target.createTarget'), false)
})

test('host-bridge denies cookie/close calls and enforces exclusive lock across turns on an open socket', async (t) => {
  if (process.platform === 'win32') return t.skip('Cloud bridge requires a Unix domain socket')
  const dir = mkdtempSync(join(tmpdir(), 'brigade-host-bridge-'))
  const upstreamSeen: string[] = []
  const cdpHttp = createServer((req, res) => {
    if (req.url === '/json/version') {
      const { port } = cdpHttp.address() as { port: number }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser` }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const cdpWss = new WebSocketServer({ server: cdpHttp })
  cdpWss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as { id?: number; method?: string }
      if (m.method) upstreamSeen.push(m.method)
      if (m.id !== undefined) {
        const result = m.method === 'Target.createTarget' ? { targetId: 'tab-1' } : { ok: true }
        ws.send(JSON.stringify({ id: m.id, result }))
      }
    })
  })
  await new Promise<void>((resolve) => cdpHttp.listen(0, '127.0.0.1', resolve))
  const { port } = cdpHttp.address() as { port: number }
  const socketPath = join(dir, 'cdp.sock')
  const tabsFile = join(dir, 'tabs.json')
  const lockFile = join(dir, 'exclusive.lock')
  writeFileSync(lockFile, 's1')

  const relayPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'browser-relay.ts')
  const bridge = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      relayPath,
      '--host-bridge',
      String(port),
      tabsFile,
      socketPath,
      lockFile,
      's1',
    ],
    {
      env: { ...process.env, BRIGADE_BROWSER_LOCK_WAIT_MS: '350' },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  )
  try {
    const deadline = Date.now() + 5_000
    while (!existsSync(socketPath)) {
      if (Date.now() > deadline) throw new Error('host-bridge socket did not appear')
      await new Promise((r) => setTimeout(r, 50))
    }
    const client = new WebSocket(`ws+unix://${socketPath}:/`)
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve())
      client.once('error', reject)
    })
    const call = (id: number, method: string, params: Record<string, unknown> = {}) =>
      new Promise<{ id: number; result?: unknown; error?: { message: string } }>((resolve) => {
        const onMsg = (raw: Buffer) => {
          const msg = JSON.parse(String(raw)) as {
            id?: number
            result?: unknown
            error?: { message: string }
          }
          if (msg.id === id) {
            client.off('message', onMsg)
            resolve(msg as { id: number; result?: unknown; error?: { message: string } })
          }
        }
        client.on('message', onMsg)
        client.send(JSON.stringify({ id, method, params }))
      })

    // Denied CDP methods are rejected without reaching upstream Chrome.
    const cookies = await call(1, 'Storage.getCookies')
    assert.match(cookies.error?.message ?? '', /not allowed on a shared browser profile/)
    const close = await call(2, 'Browser.close')
    assert.match(close.error?.message ?? '', /not allowed on a shared browser profile/)
    assert.equal(upstreamSeen.length, 0)

    // Allowed action succeeds while s1 holds the lock.
    const created = await call(3, 'Target.createTarget', { url: 'about:blank' })
    assert.deepEqual(created.result, { targetId: 'tab-1' })
    assert.deepEqual(upstreamSeen, ['Target.createTarget'])

    // Another thread (s2) takes the lock: s1's ALREADY-OPEN connection is now blocked.
    writeFileSync(lockFile, 's2')
    const blocked = await call(4, 'Target.createTarget', { url: 'https://reddit.com' })
    assert.match(blocked.error?.message ?? '', /one thread at a time/)
    assert.deepEqual(upstreamSeen, ['Target.createTarget'])

    // Once s1 regains the lock, s1's open connection works again.
    writeFileSync(lockFile, 's1')
    const resumed = await call(5, 'Target.createTarget', { url: 'https://reddit.com' })
    assert.deepEqual(resumed.result, { targetId: 'tab-1' })

    client.close()
  } finally {
    bridge.kill('SIGTERM')
    cdpWss.close()
    cdpHttp.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a page opened again on a one-thread-at-a-time profile keeps other threads out until it is there', async () => {
  const lock = new BrowserExclusiveLock()
  let started = () => {}
  const startup = new Promise<void>((resolve) => (started = resolve))
  const reopening = lock.during('p1', 'a', () => startup)
  // Another thread asks for the profile while its browser still starts.
  let b = false
  const waiting = lock.acquire('p1', 'b', 1000).then(() => (b = true))
  // A turn of the same thread may come and go meanwhile.
  await lock.acquire('p1', 'a')
  await lock.release('p1', 'a')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(b, false)
  assert.equal(lock.holder('p1'), 'a')
  started()
  assert.equal(await reopening, true)
  await waiting
  assert.equal(lock.holder('p1'), 'b')
  // Another thread's: left alone.
  let ran = false
  assert.equal(await lock.during('p1', 'a', async () => void (ran = true)), false)
  assert.equal(ran, false)
})

test("opening a page again leaves the profile to the thread's own turn", async () => {
  const lock = new BrowserExclusiveLock()
  await lock.acquire('p1', 'a')
  await lock.during('p1', 'a', async () => {})
  assert.equal(lock.holder('p1'), 'a')
  await lock.release('p1', 'a')
  // Its turn starts while the page opens, and goes on after.
  await lock.during('p1', 'a', () => lock.acquire('p1', 'a'))
  assert.equal(lock.holder('p1'), 'a')
  await assert.rejects(
    lock.during('p1', 'a', async () => {
      throw new Error('no browser')
    }),
  )
  await lock.release('p1', 'a')
  assert.equal(lock.holder('p1'), undefined)
})
