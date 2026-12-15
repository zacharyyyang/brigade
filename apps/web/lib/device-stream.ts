'use client'
// WebRTC video streaming and WorkspaceHub input channel for mobile device simulators (docs/devices.md).
// Video travels directly peer-to-peer (or via short-lived Cloudflare TURN relay) between the
// member's computer and this browser; only SDP signaling and touch/keyboard input go through API.
import {
  ApiToBrowser,
  type DeviceIceServer,
  type DeviceInputEvent,
  type DevicePlatform,
  type DeviceScreenState,
} from '@brigade/contracts'
import { api, pinnedWorkspace, WORKSPACE_PIN_HEADER } from './api'
import { API_URL } from './config'
import { keepAlive, liveSocket } from './live-socket'

export type Rect = { left: number; top: number; width: number; height: number }

/**
 * Computes the actual rendered rectangle of an `object-contain` video inside its DOM element box
 * so pointer/touch coordinates map accurately even when letterboxed.
 */
export function renderedVideoRect(rect: Rect, videoWidth: number, videoHeight: number): Rect {
  if (rect.width <= 0 || rect.height <= 0 || videoWidth <= 0 || videoHeight <= 0) {
    return rect
  }
  const containerAspect = rect.width / rect.height
  const videoAspect = videoWidth / videoHeight
  if (Math.abs(containerAspect - videoAspect) < 0.001) return rect
  if (containerAspect > videoAspect) {
    const renderedWidth = rect.height * videoAspect
    return {
      left: rect.left + (rect.width - renderedWidth) / 2,
      top: rect.top,
      width: renderedWidth,
      height: rect.height,
    }
  }
  const renderedHeight = rect.width / videoAspect
  return {
    left: rect.left,
    top: rect.top + (rect.height - renderedHeight) / 2,
    width: rect.width,
    height: renderedHeight,
  }
}

/** Normalizes a client pointer coordinate into clamped [0, 1] device screen space. */
export function normalizeTouchPoint(
  clientX: number,
  clientY: number,
  elementRect: Rect,
  videoWidth = 0,
  videoHeight = 0,
): { x: number; y: number } {
  const box = renderedVideoRect(elementRect, videoWidth, videoHeight)
  const w = Math.max(1, box.width)
  const h = Math.max(1, box.height)
  const x = Math.min(1, Math.max(0, (clientX - box.left) / w))
  const y = Math.min(1, Math.max(0, (clientY - box.top) / h))
  return { x, y }
}

export function isH264MimeType(mimeType: string): boolean {
  return mimeType.toLowerCase() === 'video/h264'
}

export function hasRemoteIceCandidate(sdp: string): boolean {
  return /^a=candidate:.*\btyp (?:srflx|relay)\b/im.test(sdp)
}

export function hasRelayIceCandidate(sdp: string): boolean {
  return /^a=candidate:.*\btyp relay\b/im.test(sdp)
}

export function hasTurnIceServers(servers: DeviceIceServer[]): boolean {
  return servers.some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls]
    return urls.some((u) => /^turns?:/i.test(u))
  })
}

export function hasNonLocalIceServers(servers: DeviceIceServer[]): boolean {
  return servers.some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls]
    return urls.some((u) => /^(?:stuns?|turns?):/i.test(u))
  })
}

export type DeviceStreamStatus = 'connecting' | 'live' | 'reconnecting' | 'error' | 'closed'

export type DeviceWebRtcOptions = {
  threadId: string
  deviceId: string
  platform: DevicePlatform
  video: HTMLVideoElement
  initialIceServers?: DeviceIceServer[]
  /** Sends a presence heartbeat on an existing WorkspaceHub socket; returns true if sent. */
  sendHeartbeat?: (peerSessionId: string) => boolean
  onStatus: (status: DeviceStreamStatus, detail?: string) => void
  onVideoSize?: (width: number, height: number) => void
  /** Each time the computer answered an offer: its device hub runs, started with this offer's TURN. */
  onAnswered?: () => void
}

const FIRST_ICE_WAIT_MS = 2_000
const EXTENDED_ICE_WAIT_MS = 4_000
const FIRST_FRAME_TIMEOUT_MS = 15_000
const MAX_RECONNECTS = 3
const RECONNECT_DELAYS_MS = [300, 1_000, 2_000] as const
const ICE_CACHE_TTL_MS = 15 * 60_000
export const PEER_HEARTBEAT_INTERVAL_MS = 30_000

const iceServerCache = new Map<string, { servers: DeviceIceServer[]; cachedAt: number }>()
const iceServerInflight = new Map<string, Promise<DeviceIceServer[]>>()

export function getCachedDeviceIceServers(
  threadId: string,
  now = Date.now(),
): DeviceIceServer[] | undefined {
  const entry = iceServerCache.get(threadId)
  if (!entry) return undefined
  if (now - entry.cachedAt >= ICE_CACHE_TTL_MS) {
    iceServerCache.delete(threadId)
    return undefined
  }
  return entry.servers
}

export function cacheDeviceIceServers(
  threadId: string,
  servers: DeviceIceServer[],
  now = Date.now(),
): void {
  if (servers.length === 0) return
  iceServerCache.set(threadId, { servers, cachedAt: now })
}

export function invalidateDeviceIceServers(threadId: string): void {
  iceServerCache.delete(threadId)
}

export function fetchDeviceIceServers(threadId: string): Promise<DeviceIceServer[]> {
  const cached = getCachedDeviceIceServers(threadId)
  if (cached) return Promise.resolve(cached)
  const inflight = iceServerInflight.get(threadId)
  if (inflight) return inflight
  const task = api<{ iceServers: DeviceIceServer[] }>(`/threads/${threadId}/device/ice`)
    .then((res) => {
      cacheDeviceIceServers(threadId, res.iceServers)
      return res.iceServers
    })
    .finally(() => {
      if (iceServerInflight.get(threadId) === task) iceServerInflight.delete(threadId)
    })
  iceServerInflight.set(threadId, task)
  return task
}

export function prefetchDeviceIceServers(threadId: string): void {
  if (getCachedDeviceIceServers(threadId) || iceServerInflight.has(threadId)) return
  void fetchDeviceIceServers(threadId).catch(() => undefined)
}

export function isPeerConnectionConnected(
  peer: Pick<RTCPeerConnection, 'connectionState' | 'iceConnectionState'>,
): boolean {
  if (peer.connectionState === 'connected') return true
  if (peer.connectionState === undefined) {
    return peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed'
  }
  return false
}

/**
 * Waits for the offer's candidates before sending it (the hub takes no trickled ones). Gathering
 * often reports complete only seconds after the candidates that matter: with TURN, a relay
 * candidate is enough, and with STUN only, a server-reflexive one. Sent as soon as it has one,
 * else when gathering completes, else after FIRST_ICE_WAIT_MS (EXTENDED_ICE_WAIT_MS while one
 * is expected and none came).
 */
async function waitForIceGathering(
  pc: RTCPeerConnection,
  expectRemoteCandidate: boolean,
  signal: AbortSignal,
  expectRelay = false,
): Promise<void> {
  if (pc.iceGatheringState === 'complete') return
  const enough = () => {
    if (!expectRemoteCandidate) return false
    const sdp = pc.localDescription?.sdp ?? ''
    return expectRelay ? hasRelayIceCandidate(sdp) : hasRemoteIceCandidate(sdp)
  }
  if (enough()) return
  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      if (pc.iceGatheringState === 'complete' || signal.aborted || enough()) return resolve()
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        pc.removeEventListener('icegatheringstatechange', onState)
        pc.removeEventListener('icecandidate', onCandidate)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const onState = () => {
        if (pc.iceGatheringState === 'complete') done()
      }
      const onCandidate = () => {
        if (enough()) done()
      }
      const timer = setTimeout(done, ms)
      pc.addEventListener('icegatheringstatechange', onState)
      pc.addEventListener('icecandidate', onCandidate)
      signal.addEventListener('abort', done, { once: true })
    })

  await wait(FIRST_ICE_WAIT_MS)
  if (
    !signal.aborted &&
    expectRemoteCandidate &&
    (pc.iceGatheringState as RTCIceGatheringState) !== 'complete' &&
    !hasRemoteIceCandidate(pc.localDescription?.sdp ?? '')
  ) {
    await wait(EXTENDED_ICE_WAIT_MS - FIRST_ICE_WAIT_MS)
  }
}

function sendCloseBeacon(
  threadId: string,
  deviceId: string,
  platform: DevicePlatform,
  peerSessionId: string,
) {
  const pinned = pinnedWorkspace()
  void fetch(`${API_URL}/api/threads/${threadId}/device/webrtc/close`, {
    method: 'POST',
    credentials: 'include',
    keepalive: true,
    headers: {
      'content-type': 'application/json',
      ...(pinned ? { [WORKSPACE_PIN_HEADER]: pinned } : {}),
    },
    body: JSON.stringify({ deviceId, platform, peerSessionId }),
  }).catch(() => undefined)
}

export function createDeviceWebRtcClient(options: DeviceWebRtcOptions): {
  reconnect: (freshIceServers?: DeviceIceServer[]) => void
  handlePeerExpired: (peerSessionId: string, reason?: string) => void
  close: () => void
} {
  let closed = false
  let attempt = 0
  let pc: RTCPeerConnection | undefined
  let activePeerSessionId: string | undefined
  let abortController: AbortController | undefined
  let frameTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let fallbackSocket: WebSocket | undefined
  let stopFallbackKeepAlive: (() => void) | undefined
  let pendingHeartbeatPeer: string | undefined
  let iceServersCache =
    options.initialIceServers && options.initialIceServers.length > 0
      ? options.initialIceServers
      : getCachedDeviceIceServers(options.threadId)
  if (options.initialIceServers && options.initialIceServers.length > 0) {
    cacheDeviceIceServers(options.threadId, options.initialIceServers)
  }

  const closeFallbackSocket = () => {
    stopFallbackKeepAlive?.()
    stopFallbackKeepAlive = undefined
    fallbackSocket?.close()
    fallbackSocket = undefined
    pendingHeartbeatPeer = undefined
  }

  const sendPresenceHeartbeat = (peerSessionId: string) => {
    if (closed) return
    if (options.sendHeartbeat?.(peerSessionId)) return
    const payload = JSON.stringify({
      type: 'device.peer.heartbeat',
      sessionId: options.threadId,
      peerSessionId,
    })
    if (fallbackSocket?.readyState === WebSocket.OPEN) {
      fallbackSocket.send(payload)
      return
    }
    pendingHeartbeatPeer = peerSessionId
    if (fallbackSocket?.readyState === WebSocket.CONNECTING) return
    closeFallbackSocket()
    pendingHeartbeatPeer = peerSessionId
    const ws = liveSocket()
    fallbackSocket = ws
    stopFallbackKeepAlive = keepAlive(ws)
    ws.onopen = () => {
      if (closed || !pendingHeartbeatPeer) return
      const id = pendingHeartbeatPeer
      pendingHeartbeatPeer = undefined
      ws.send(
        JSON.stringify({
          type: 'device.peer.heartbeat',
          sessionId: options.threadId,
          peerSessionId: id,
        }),
      )
    }
    ws.onmessage = (event) => {
      if (closed) return
      let json: unknown
      try {
        json = JSON.parse(String(event.data))
      } catch {
        return
      }
      const parsed = ApiToBrowser.safeParse(json)
      if (!parsed.success) return
      if (parsed.data.type === 'device.peer.expired') {
        handlePeerExpired(parsed.data.peerSessionId, parsed.data.reason)
      }
    }
    ws.onclose = () => {
      if (fallbackSocket === ws) {
        stopFallbackKeepAlive?.()
        stopFallbackKeepAlive = undefined
        fallbackSocket = undefined
      }
    }
  }

  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  const syncHeartbeat = (peer: RTCPeerConnection, peerSessionId: string) => {
    if (closed) {
      stopHeartbeat()
      return
    }
    if (isPeerConnectionConnected(peer)) {
      if (!heartbeatTimer) {
        sendPresenceHeartbeat(peerSessionId)
        heartbeatTimer = setInterval(() => {
          if (closed || pc !== peer || !isPeerConnectionConnected(peer)) {
            stopHeartbeat()
            return
          }
          sendPresenceHeartbeat(peerSessionId)
        }, PEER_HEARTBEAT_INTERVAL_MS)
      }
    } else {
      stopHeartbeat()
    }
  }

  const cleanupPeer = () => {
    stopHeartbeat()
    pendingHeartbeatPeer = undefined
    clearTimeout(frameTimer)
    frameTimer = undefined
    abortController?.abort()
    abortController = undefined
    if (activePeerSessionId) {
      sendCloseBeacon(options.threadId, options.deviceId, options.platform, activePeerSessionId)
      activePeerSessionId = undefined
    }
    if (pc) {
      pc.ontrack = null
      pc.oniceconnectionstatechange = null
      pc.onconnectionstatechange = null
      try {
        pc.close()
      } catch {
        // Already closed.
      }
      pc = undefined
    }
    if (options.video.srcObject) {
      const stream = options.video.srcObject as MediaStream
      for (const track of stream.getTracks()) track.stop()
      options.video.srcObject = null
    }
  }

  const scheduleReconnect = (reason: string) => {
    if (closed) return
    if (attempt >= MAX_RECONNECTS) {
      options.onStatus('error', reason)
      return
    }
    attempt += 1
    options.onStatus('reconnecting', `${reason} — reconnecting (${attempt}/${MAX_RECONNECTS})…`)
    clearTimeout(reconnectTimer)
    const delay = RECONNECT_DELAYS_MS[attempt - 1] ?? RECONNECT_DELAYS_MS.at(-1)!
    reconnectTimer = setTimeout(() => {
      if (!closed) void start()
    }, delay)
  }

  const handlePeerExpired = (peerSessionId: string, reason?: string) => {
    if (closed || activePeerSessionId !== peerSessionId) return
    // Already expired or closed on the runner; skip redundant close beacon and tear down immediately.
    activePeerSessionId = undefined
    cleanupPeer()
    iceServersCache = undefined
    invalidateDeviceIceServers(options.threadId)
    scheduleReconnect(reason ?? 'Video session expired')
  }

  const start = async () => {
    cleanupPeer()
    if (closed) return
    const ac = new AbortController()
    abortController = ac
    options.onStatus(attempt > 0 ? 'reconnecting' : 'connecting')

    try {
      let iceServers = iceServersCache ?? getCachedDeviceIceServers(options.threadId)
      if (!iceServers || iceServers.length === 0) {
        iceServers = await fetchDeviceIceServers(options.threadId)
        if (ac.signal.aborted || closed) return
      }
      iceServersCache = iceServers

      const peerSessionId = crypto.randomUUID()
      activePeerSessionId = peerSessionId
      const peer = new RTCPeerConnection({
        iceServers: iceServers as RTCIceServer[],
      })
      pc = peer

      const transceiver = peer.addTransceiver('video', { direction: 'recvonly' })
      try {
        const caps = RTCRtpReceiver.getCapabilities?.('video')
        if (caps?.codecs && typeof transceiver.setCodecPreferences === 'function') {
          const h264 = caps.codecs.filter((c) => isH264MimeType(c.mimeType))
          const rest = caps.codecs.filter((c) => !isH264MimeType(c.mimeType))
          if (h264.length > 0) transceiver.setCodecPreferences([...h264, ...rest])
        }
      } catch {
        // Optional browser optimization; proceed with default codec order.
      }

      let gotFrame = false
      const markLive = () => {
        if (closed || ac.signal.aborted) return
        if (options.video.videoWidth > 0 && options.video.videoHeight > 0) {
          options.onVideoSize?.(options.video.videoWidth, options.video.videoHeight)
        }
        if (!gotFrame) {
          gotFrame = true
          attempt = 0
          clearTimeout(frameTimer)
          frameTimer = undefined
          options.onStatus('live')
        }
      }

      options.video.onloadedmetadata = markLive
      options.video.onplaying = markLive
      options.video.onresize = () => {
        if (options.video.videoWidth > 0 && options.video.videoHeight > 0) {
          options.onVideoSize?.(options.video.videoWidth, options.video.videoHeight)
        }
      }

      peer.ontrack = (event) => {
        if (closed || ac.signal.aborted) return
        const stream = event.streams[0] ?? new MediaStream([event.track])
        options.video.srcObject = stream
        void options.video.play().catch(() => undefined)
      }

      peer.oniceconnectionstatechange = () => {
        if (closed || ac.signal.aborted) return
        syncHeartbeat(peer, peerSessionId)
        if (peer.iceConnectionState === 'failed' || peer.iceConnectionState === 'disconnected') {
          scheduleReconnect('Video stream interrupted')
        }
      }

      peer.onconnectionstatechange = () => {
        if (closed || ac.signal.aborted) return
        syncHeartbeat(peer, peerSessionId)
        if (peer.connectionState === 'failed') {
          scheduleReconnect('Peer connection failed')
        }
      }

      const offer = await peer.createOffer()
      await peer.setLocalDescription(offer)
      await waitForIceGathering(
        peer,
        hasNonLocalIceServers(iceServers),
        ac.signal,
        hasTurnIceServers(iceServers),
      )
      if (closed || ac.signal.aborted) return

      const localSdp = peer.localDescription?.sdp
      if (!localSdp) throw new Error('Could not build WebRTC offer')

      const answer = await api<{ sdp: string; iceServers?: DeviceIceServer[] }>(
        `/threads/${options.threadId}/device/webrtc/offer`,
        {
          method: 'POST',
          body: {
            deviceId: options.deviceId,
            platform: options.platform,
            peerSessionId,
            sdp: localSdp,
          },
        },
      )
      if (closed || ac.signal.aborted) return
      if (answer.iceServers && answer.iceServers.length > 0) {
        iceServersCache = answer.iceServers
        cacheDeviceIceServers(options.threadId, answer.iceServers)
      }

      await peer.setRemoteDescription({ type: 'answer', sdp: answer.sdp })
      options.onAnswered?.()

      frameTimer = setTimeout(() => {
        if (!gotFrame && !closed && !ac.signal.aborted) {
          scheduleReconnect('No video frame arrived in time')
        }
      }, FIRST_FRAME_TIMEOUT_MS)
    } catch (error) {
      if (closed || ac.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      // Refresh ICE credentials on next reconnect attempt.
      iceServersCache = undefined
      invalidateDeviceIceServers(options.threadId)
      scheduleReconnect(message)
    }
  }

  const onPageHide = () => {
    if (activePeerSessionId) {
      sendCloseBeacon(options.threadId, options.deviceId, options.platform, activePeerSessionId)
      activePeerSessionId = undefined
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', onPageHide)
  }

  void start()

  return {
    reconnect: (freshIceServers?: DeviceIceServer[]) => {
      if (closed) return
      attempt = 0
      if (freshIceServers && freshIceServers.length > 0) {
        iceServersCache = freshIceServers
        cacheDeviceIceServers(options.threadId, freshIceServers)
      } else {
        iceServersCache = undefined
        invalidateDeviceIceServers(options.threadId)
      }
      clearTimeout(reconnectTimer)
      void start()
    },
    handlePeerExpired,
    close: () => {
      closed = true
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide)
      }
      clearTimeout(reconnectTimer)
      cleanupPeer()
      closeFallbackSocket()
      options.onStatus('closed')
    },
  }
}

export type DeviceInputChannel = {
  send: (event: DeviceInputEvent) => void
  sendHeartbeat: (peerSessionId: string) => boolean
  close: () => void
}

export function createDeviceInputChannel(options: {
  threadId: string
  deviceId: string
  platform: DevicePlatform
  onScreen: (screen: DeviceScreenState) => void
  onClosed: (reason?: string) => void
  onPeerExpired?: (peerSessionId: string, reason?: string) => void
}): DeviceInputChannel {
  let closed = false
  let socket: WebSocket | undefined
  let stopKeepAlive: (() => void) | undefined
  const streamId = crypto.randomUUID()

  const ws = liveSocket()
  socket = ws
  stopKeepAlive = keepAlive(ws)

  ws.onopen = () => {
    if (closed) return
    ws.send(
      JSON.stringify({
        type: 'device.input.open',
        streamId,
        sessionId: options.threadId,
        deviceId: options.deviceId,
        platform: options.platform,
      }),
    )
  }

  ws.onmessage = (event) => {
    if (closed) return
    let json: unknown
    try {
      json = JSON.parse(String(event.data))
    } catch {
      return
    }
    const parsed = ApiToBrowser.safeParse(json)
    if (!parsed.success) return
    const msg = parsed.data
    if (msg.type === 'device.screen' && msg.streamId === streamId) {
      options.onScreen(msg.screen)
    } else if (msg.type === 'device.input.closed' && msg.streamId === streamId) {
      options.onClosed(msg.reason)
    } else if (msg.type === 'device.peer.expired') {
      options.onPeerExpired?.(msg.peerSessionId, msg.reason)
    }
  }

  ws.onclose = () => {
    if (!closed) options.onClosed('Input connection closed')
  }

  return {
    send: (event) => {
      if (closed || socket?.readyState !== WebSocket.OPEN) return
      socket.send(JSON.stringify({ type: 'device.input.send', streamId, event }))
    },
    sendHeartbeat: (peerSessionId) => {
      if (closed || socket?.readyState !== WebSocket.OPEN) return false
      socket.send(
        JSON.stringify({
          type: 'device.peer.heartbeat',
          sessionId: options.threadId,
          peerSessionId,
        }),
      )
      return true
    },
    close: () => {
      if (closed) return
      closed = true
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'device.input.close', streamId }))
      }
      stopKeepAlive?.()
      socket?.close()
    },
  }
}

export async function downloadDeviceScreenshot(
  threadId: string,
  deviceId: string,
  deviceName: string,
): Promise<void> {
  const pinned = pinnedWorkspace()
  const response = await fetch(`${API_URL}/api/threads/${threadId}/device/screenshot`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'content-type': 'application/json',
      ...(pinned ? { [WORKSPACE_PIN_HEADER]: pinned } : {}),
    },
    body: JSON.stringify({ deviceId }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    throw new Error((body as { error?: string }).error ?? `Screenshot failed (${response.status})`)
  }
  const blob = await response.blob()
  const url = URL.createObjectURL(blob)
  try {
    const a = document.createElement('a')
    const slug =
      deviceName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'device'
    a.href = url
    a.download = `${slug}-${new Date().toISOString().replace(/[:.]/g, '-')}.png`
    document.body.appendChild(a)
    a.click()
    a.remove()
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
