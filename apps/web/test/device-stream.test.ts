import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  cacheDeviceIceServers,
  createDeviceWebRtcClient,
  fetchDeviceIceServers,
  getCachedDeviceIceServers,
  hasNonLocalIceServers,
  hasRelayIceCandidate,
  hasRemoteIceCandidate,
  hasTurnIceServers,
  invalidateDeviceIceServers,
  isH264MimeType,
  isPeerConnectionConnected,
  normalizeTouchPoint,
  renderedVideoRect,
} from '../lib/device-stream'

test('renderedVideoRect accounts for object-contain pillarboxing and letterboxing', () => {
  // Portrait iPhone (9:19.5) inside a square 400x400 container -> pillarboxed horizontally.
  const pillar = renderedVideoRect({ left: 100, top: 50, width: 400, height: 400 }, 390, 844)
  assert.ok(Math.abs(pillar.height - 400) < 0.01)
  assert.ok(pillar.width < 200)
  assert.ok(pillar.left > 100)
  assert.equal(pillar.top, 50)

  // Landscape video (16:9) inside a tall 300x600 container -> letterboxed vertically.
  const letter = renderedVideoRect({ left: 0, top: 0, width: 300, height: 600 }, 1600, 900)
  assert.equal(letter.width, 300)
  assert.ok(Math.abs(letter.height - 168.75) < 0.01)
  assert.ok(letter.top > 200)

  // Unknown video size falls back to container box.
  assert.deepEqual(renderedVideoRect({ left: 10, top: 20, width: 300, height: 600 }, 0, 0), {
    left: 10,
    top: 20,
    width: 300,
    height: 600,
  })
})

test('normalizeTouchPoint clamps coordinates and maps accurately inside letterboxed video', () => {
  const container = { left: 0, top: 0, width: 400, height: 400 }
  // 200x400 portrait video centered inside 400x400 container sits at x in [100, 300].
  const center = normalizeTouchPoint(200, 200, container, 200, 400)
  assert.equal(center.x, 0.5)
  assert.equal(center.y, 0.5)

  const leftEdge = normalizeTouchPoint(100, 0, container, 200, 400)
  assert.equal(leftEdge.x, 0)
  assert.equal(leftEdge.y, 0)

  // Outside rendered bounds clamps cleanly to [0, 1].
  const out = normalizeTouchPoint(50, 900, container, 200, 400)
  assert.equal(out.x, 0)
  assert.equal(out.y, 1)
})

test('WebRTC codec and ICE candidate helpers classify H.264 and srflx/relay candidates', () => {
  assert.equal(isH264MimeType('video/H264'), true)
  assert.equal(isH264MimeType('video/vp8'), false)

  const hostOnly = 'v=0\r\na=candidate:1 1 UDP 2122252543 192.168.1.5 51234 typ host\r\n'
  const withSrflx = `${hostOnly}a=candidate:2 1 UDP 1686052607 203.0.113.10 51234 typ srflx raddr 192.168.1.5 rport 51234\r\n`
  const withRelay = `${hostOnly}a=candidate:3 1 UDP 41885439 198.51.100.2 3478 typ relay\r\n`
  assert.equal(hasRemoteIceCandidate(hostOnly), false)
  assert.equal(hasRemoteIceCandidate(withSrflx), true)
  assert.equal(hasRemoteIceCandidate(withRelay), true)
  // With TURN, the offer goes once a relay candidate is in: a server-reflexive one is not enough.
  assert.equal(hasRelayIceCandidate(withSrflx), false)
  assert.equal(hasRelayIceCandidate(withRelay), true)
  assert.equal(hasTurnIceServers([{ urls: ['stun:stun.cloudflare.com:3478'] }]), false)
  assert.equal(
    hasTurnIceServers([
      { urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478'] },
    ]),
    true,
  )

  assert.equal(hasNonLocalIceServers([]), false)
  assert.equal(hasNonLocalIceServers([{ urls: ['stun:stun.cloudflare.com:3478'] }]), true)
  assert.equal(hasNonLocalIceServers([{ urls: 'turns:turn.cloudflare.com:5349' }]), true)

  assert.equal(
    isPeerConnectionConnected({ connectionState: 'connected', iceConnectionState: 'connected' }),
    true,
  )
  assert.equal(
    isPeerConnectionConnected({ connectionState: 'connecting', iceConnectionState: 'connected' }),
    false,
  )
  assert.equal(
    isPeerConnectionConnected({
      connectionState: 'disconnected',
      iceConnectionState: 'disconnected',
    }),
    false,
  )
  assert.equal(
    isPeerConnectionConnected({
      connectionState: undefined as unknown as RTCPeerConnectionState,
      iceConnectionState: 'completed',
    }),
    true,
  )
})

test('createDeviceWebRtcClient tears down an expired peer and reconnects with a fresh peerSessionId', async () => {
  const origRtc = globalThis.RTCPeerConnection
  const origRtp = (globalThis as { RTCRtpReceiver?: unknown }).RTCRtpReceiver
  const origFetch = globalThis.fetch

  const peers: FakePeer[] = []
  class FakePeer {
    iceGatheringState = 'complete'
    connectionState = 'new'
    iceConnectionState = 'new'
    localDescription: { sdp: string } | null = null
    closed = false
    ontrack: unknown = null
    oniceconnectionstatechange: (() => void) | null = null
    onconnectionstatechange: (() => void) | null = null

    constructor() {
      peers.push(this)
    }
    addTransceiver() {
      return {}
    }
    addEventListener() {}
    removeEventListener() {}
    async createOffer() {
      return { type: 'offer', sdp: 'v=0\r\noffer' }
    }
    async setLocalDescription(desc: { sdp: string }) {
      this.localDescription = desc
    }
    async setRemoteDescription() {
      this.connectionState = 'connected'
      this.iceConnectionState = 'connected'
      this.onconnectionstatechange?.()
    }
    close() {
      this.closed = true
    }
  }

  const offeredPeerIds: string[] = []
  const closeBeacons: string[] = []
  const heartbeats: string[] = []
  const statuses: Array<{ status: string; detail?: string }> = []

  ;(globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = FakePeer
  ;(globalThis as unknown as { RTCRtpReceiver: unknown }).RTCRtpReceiver = {}
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/device/ice')) {
      return new Response(
        JSON.stringify({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/device/webrtc/offer')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { peerSessionId: string }
      offeredPeerIds.push(body.peerSessionId)
      return new Response(JSON.stringify({ sdp: 'v=0\r\nanswer' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/device/webrtc/close')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { peerSessionId: string }
      closeBeacons.push(body.peerSessionId)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch

  const fakeVideo = {
    srcObject: null,
    videoWidth: 0,
    videoHeight: 0,
    onloadedmetadata: null,
    onplaying: null,
    onresize: null,
    play: async () => {},
  } as unknown as HTMLVideoElement

  const client = createDeviceWebRtcClient({
    threadId: 'sess-1',
    deviceId: 'UDID-1',
    platform: 'ios',
    video: fakeVideo,
    initialIceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }],
    sendHeartbeat: (peerId) => {
      heartbeats.push(peerId)
      return true
    },
    onStatus: (status, detail) => statuses.push({ status, detail }),
  })

  try {
    // Wait for first offer/answer & initial heartbeat.
    for (let i = 0; i < 40 && heartbeats.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(offeredPeerIds.length, 1)
    const firstPeerId = offeredPeerIds[0]!
    assert.equal(heartbeats[0], firstPeerId)
    assert.equal(peers[0]?.closed, false)

    // Expiry for a different peerSessionId is ignored.
    client.handlePeerExpired('99999999-9999-4999-8999-999999999999', 'stale')
    assert.equal(peers[0]?.closed, false)

    // Expiry for the active peerSessionId immediately closes the peer without a redundant close
    // beacon, switches to reconnecting, and establishes a fresh peerSessionId.
    client.handlePeerExpired(firstPeerId, 'Viewer heartbeat timed out')
    assert.equal(peers[0]?.closed, true)
    assert.equal(closeBeacons.length, 0)
    assert.ok(
      statuses.some(
        (s) => s.status === 'reconnecting' && /Viewer heartbeat timed out/.test(s.detail ?? ''),
      ),
    )

    // Wait for the 1 s reconnect backoff + second offer.
    for (let i = 0; i < 40 && offeredPeerIds.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.equal(offeredPeerIds.length, 2)
    assert.notEqual(offeredPeerIds[1], firstPeerId)
    assert.ok(heartbeats.includes(offeredPeerIds[1]!))
  } finally {
    client.close()
    invalidateDeviceIceServers('sess-1')
    globalThis.RTCPeerConnection = origRtc
    ;(globalThis as { RTCRtpReceiver?: unknown }).RTCRtpReceiver = origRtp
    globalThis.fetch = origFetch
  }
})

test('fetchDeviceIceServers caches and deduplicates concurrent /device/ice requests per thread', async () => {
  const origFetch = globalThis.fetch
  let iceCalls = 0
  globalThis.fetch = (async () => {
    iceCalls += 1
    await new Promise((r) => setTimeout(r, 15))
    return new Response(
      JSON.stringify({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch
  try {
    invalidateDeviceIceServers('sess-cache')
    const [a, b] = await Promise.all([
      fetchDeviceIceServers('sess-cache'),
      fetchDeviceIceServers('sess-cache'),
    ])
    assert.equal(iceCalls, 1)
    assert.deepEqual(a, b)
    assert.deepEqual(getCachedDeviceIceServers('sess-cache'), a)

    // Explicit cache update & invalidation.
    cacheDeviceIceServers('sess-cache', [{ urls: ['turn:turn.cloudflare.com:3478'] }])
    assert.deepEqual(getCachedDeviceIceServers('sess-cache'), [
      { urls: ['turn:turn.cloudflare.com:3478'] },
    ])
    invalidateDeviceIceServers('sess-cache')
    assert.equal(getCachedDeviceIceServers('sess-cache'), undefined)
  } finally {
    invalidateDeviceIceServers('sess-cache')
    globalThis.fetch = origFetch
  }
})
