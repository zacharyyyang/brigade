import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://test@localhost/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')

const { DEFAULT_STUN_URL, clearDeviceTurnCache, generateDeviceTurnCredentials } =
  await import('../src/devices-turn.js')
const { onBrowserMessage } = await import('../src/hub/browser-messages.js')
const { onRunnerMessage } = await import('../src/hub/runner-messages.js')
const { WorkspaceHub } = await import('../src/hub/workspace-hub.js')
import type { BrowserConn, HubHost, RunnerConn } from '../src/hub/host.js'

const noopHost = (): HubHost => ({
  hibernates: false,
  schedule: () => {},
  cancel: () => {},
  load: () => undefined,
  save: () => {},
  persist: () => {},
})

test('generateDeviceTurnCredentials falls back to Cloudflare STUN when secrets are unset', async () => {
  const creds = await generateDeviceTurnCredentials({})
  assert.deepEqual(creds.iceServers, [{ urls: [DEFAULT_STUN_URL] }])
  assert.equal(creds.turn, undefined)
})

test('generateDeviceTurnCredentials parses short-lived Cloudflare TURN credentials and preserves STUN', async () => {
  let calledUrl = ''
  let calledAuth = ''
  const fakeFetch: typeof fetch = async (input, init) => {
    calledUrl = String(input)
    calledAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '')
    return new Response(
      JSON.stringify({
        iceServers: {
          urls: [
            'stun:stun.cloudflare.com:3478',
            'turn:turn.cloudflare.com:3478?transport=udp',
            'turns:turn.cloudflare.com:5349?transport=tcp',
          ],
          username: 'turn-user-1',
          credential: 'turn-secret-1',
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }

  const creds = await generateDeviceTurnCredentials(
    {
      CLOUDFLARE_TURN_KEY_ID: 'key-123',
      CLOUDFLARE_TURN_API_TOKEN: 'api-token-xyz',
    },
    fakeFetch,
  )

  assert.equal(
    calledUrl,
    'https://rtc.live.cloudflare.com/v1/turn/keys/key-123/credentials/generate-ice-servers',
  )
  assert.equal(calledAuth, 'Bearer api-token-xyz')
  assert.equal(creds.iceServers.length, 1)
  assert.ok(creds.turn)
  assert.deepEqual(creds.turn.stunUrls, ['stun:stun.cloudflare.com:3478'])
  assert.deepEqual(creds.turn.turnUrls, [
    'turn:turn.cloudflare.com:3478?transport=udp',
    'turns:turn.cloudflare.com:5349?transport=tcp',
  ])
  assert.equal(creds.turn.turnUsername, 'turn-user-1')
  assert.equal(creds.turn.turnCredential, 'turn-secret-1')
  assert.ok(creds.turn.expiresAt > Date.now())
})

test('generateDeviceTurnCredentials falls back cleanly to STUN when Cloudflare API errors', async () => {
  const failingFetch: typeof fetch = async () => new Response('upstream error', { status: 502 })
  const creds = await generateDeviceTurnCredentials(
    {
      CLOUDFLARE_TURN_KEY_ID: 'key-123',
      CLOUDFLARE_TURN_API_TOKEN: 'api-token-xyz',
    },
    failingFetch,
  )
  assert.deepEqual(creds.iceServers, [{ urls: [DEFAULT_STUN_URL] }])
  assert.equal(creds.turn, undefined)
})

test('generateDeviceTurnCredentials caches minted TURN credentials and deduplicates concurrent requests', async () => {
  clearDeviceTurnCache()
  let calls = 0
  const env = {
    CLOUDFLARE_TURN_KEY_ID: 'cache-key',
    CLOUDFLARE_TURN_API_TOKEN: 'cache-token',
  }
  const fakeFetch: typeof fetch = async () => {
    calls += 1
    await new Promise((r) => setTimeout(r, 15))
    return new Response(
      JSON.stringify({
        iceServers: {
          urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp'],
          username: `u-${calls}`,
          credential: `c-${calls}`,
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  try {
    let clock = 1_000_000
    const [a, b] = await Promise.all([
      generateDeviceTurnCredentials(env, fakeFetch, { useCache: true, now: () => clock }),
      generateDeviceTurnCredentials(env, fakeFetch, { useCache: true, now: () => clock }),
    ])
    assert.equal(calls, 1)
    assert.equal(a.turn?.turnUsername, 'u-1')
    assert.equal(b.turn?.turnUsername, 'u-1')

    // Subsequent call within the reuse window hits cache without calling Cloudflare again.
    clock += 60_000
    const c = await generateDeviceTurnCredentials(env, fakeFetch, {
      useCache: true,
      now: () => clock,
    })
    assert.equal(calls, 1)
    assert.equal(c.turn?.turnUsername, 'u-1')

    // After the reuse window expires, fresh credentials are minted.
    clock += 20 * 60_000
    const d = await generateDeviceTurnCredentials(env, fakeFetch, {
      useCache: true,
      now: () => clock,
    })
    assert.equal(calls, 2)
    assert.equal(d.turn?.turnUsername, 'u-2')
  } finally {
    clearDeviceTurnCache()
  }
})

test('WorkspaceHub tracks device input streams, relays disconnects and settles device answers', async () => {
  const hub = new WorkspaceHub('ws-1', noopHost())
  const runnerSent: unknown[] = []
  const browserSent: unknown[] = []

  const runner: RunnerConn = {
    kind: 'runner',
    id: 'r-conn-1',
    runnerId: 'runner-1',
    computerId: 'comp-1',
    organizationId: 'org-1',
    workspaceId: 'ws-1',
    connectedAt: Date.now(),
    protocolVersion: 59,
    socket: {
      send: (text) => runnerSent.push(JSON.parse(text)),
      close: () => {},
    },
    heardAt: Date.now(),
    queue: Promise.resolve(),
    retries: new Map(),
    warnedInline: false,
  }
  hub.takeOver(runner)

  const browser: BrowserConn = {
    kind: 'browser',
    id: 'b-conn-1',
    scope: {
      organizationId: 'org-1',
      workspaceId: 'ws-1',
      memberId: 'mem-1',
      userId: 'user-1',
      role: 'owner',
    },
    sessions: new Set(['sess-1']),
    visibleUntil: 0,
    terminals: [],
    deviceStreams: [],
    socket: {
      send: (text) => browserSent.push(JSON.parse(text)),
      close: () => {},
    },
  }
  hub.browserOpened(browser)

  // Register a device stream and verify lookup + device.peer.heartbeat relay + device.peer.expired routing.
  hub.addDeviceStream(browser, {
    streamId: 'stream-1',
    computerId: 'comp-1',
    sessionId: 'sess-1',
  })
  assert.equal(hub.deviceStreamOf('stream-1')?.conn, browser)
  const hbPeer = '22222222-2222-4222-8222-222222222222'
  await onBrowserMessage(
    hub,
    browser,
    JSON.stringify({ type: 'device.peer.heartbeat', sessionId: 'sess-1', peerSessionId: hbPeer }),
    { hasDevicesFeature: async () => true, dropLapsed: async () => false },
  )
  assert.ok(
    runnerSent.some(
      (m) =>
        typeof m === 'object' &&
        m !== null &&
        (m as { type?: string; peerSessionId?: string }).type === 'device.peer.heartbeat' &&
        (m as { peerSessionId?: string }).peerSessionId === hbPeer,
    ),
  )
  assert.equal(hub.devicePeerOf(hbPeer)?.conn, browser)

  // Runner reporting device.peer.expired routes it back to the owning browser socket and clears tracking.
  await onRunnerMessage(
    hub,
    runner,
    JSON.stringify({
      type: 'device.peer.expired',
      peerSessionId: hbPeer,
      reason: 'Viewer heartbeat timed out',
    }),
  )
  assert.equal(hub.devicePeerOf(hbPeer), undefined)
  assert.ok(
    browserSent.some(
      (m) =>
        typeof m === 'object' &&
        m !== null &&
        (m as { type?: string; peerSessionId?: string }).type === 'device.peer.expired' &&
        (m as { peerSessionId?: string }).peerSessionId === hbPeer,
    ),
  )

  // Turning off the `devices` feature flag stops heartbeats even with an open device stream,
  // closes open streams on both sides, and emits device.peer.expired to the browser.
  const disabledPeer = '33333333-3333-4333-8333-333333333333'
  const runnerCountBeforeDisable = runnerSent.length
  await onBrowserMessage(
    hub,
    browser,
    JSON.stringify({
      type: 'device.peer.heartbeat',
      sessionId: 'sess-1',
      peerSessionId: disabledPeer,
    }),
    { hasDevicesFeature: async () => false, dropLapsed: async () => false },
  )
  const runnerAfterDisable = runnerSent.slice(runnerCountBeforeDisable)
  assert.equal(
    runnerAfterDisable.some(
      (m) =>
        typeof m === 'object' &&
        m !== null &&
        (m as { type?: string }).type === 'device.peer.heartbeat',
    ),
    false,
  )
  assert.ok(
    runnerAfterDisable.some(
      (m) =>
        typeof m === 'object' &&
        m !== null &&
        (m as { type?: string; streamId?: string }).type === 'device.input.close' &&
        (m as { streamId?: string }).streamId === 'stream-1',
    ),
  )
  assert.equal(hub.deviceStreamOf('stream-1'), undefined)
  assert.ok(
    browserSent.some(
      (m) =>
        typeof m === 'object' &&
        m !== null &&
        (m as { type?: string; peerSessionId?: string }).type === 'device.peer.expired' &&
        (m as { peerSessionId?: string }).peerSessionId === disabledPeer,
    ),
  )

  // Re-attach stream-1 so the browserClosed test below still exercises closing an open stream.
  hub.addDeviceStream(browser, {
    streamId: 'stream-1',
    computerId: 'comp-1',
    sessionId: 'sess-1',
  })

  // askRunner settles device.webrtc.answer through ANSWERS.
  const pending = hub.askRunner(
    'comp-1',
    {
      type: 'device.webrtc.offer',
      requestId: 'req-1',
      sessionId: 'sess-1',
      deviceId: 'UDID-1',
      platform: 'ios',
      peerSessionId: '11111111-1111-4111-8111-111111111111',
      sdp: 'v=0\r\n',
    },
    5_000,
  )
  const handled = hub.answered('comp-1', {
    type: 'device.webrtc.answer',
    requestId: 'req-1',
    ok: true,
    sdp: 'v=0\r\nanswer',
  })
  assert.equal(handled, true)
  const answer = await pending
  assert.ok(
    'type' in answer && answer.type === 'device.webrtc.answer' && answer.sdp === 'v=0\r\nanswer',
  )

  // Closing the browser sends device.input.close to the runner.
  hub.browserClosed(browser)
  assert.equal(hub.deviceStreamOf('stream-1'), undefined)
  assert.ok(
    runnerSent.some(
      (m) =>
        typeof m === 'object' &&
        m !== null &&
        (m as { type?: string; streamId?: string }).type === 'device.input.close' &&
        (m as { streamId?: string }).streamId === 'stream-1',
    ),
  )

  // Re-open browser stream, then disconnect runner -> browser receives device.input.closed.
  hub.browserOpened(browser)
  hub.addDeviceStream(browser, {
    streamId: 'stream-2',
    computerId: 'comp-1',
    sessionId: 'sess-1',
  })
  hub.runnerClosed(runner)
  assert.equal(hub.deviceStreamOf('stream-2'), undefined)
  assert.ok(
    browserSent.some(
      (m) =>
        typeof m === 'object' &&
        m !== null &&
        (m as { type?: string; streamId?: string }).type === 'device.input.closed' &&
        (m as { streamId?: string }).streamId === 'stream-2',
    ),
  )
})
