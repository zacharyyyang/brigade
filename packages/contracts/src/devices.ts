// Live mobile device simulators and emulators (docs/devices.md): iOS Simulators, Android
// Emulators and physical Android devices on a member's computer, streamed over WebRTC with
// signaling and input relayed through the workspace hub.
import { z } from 'zod'

/** Runners from this protocol version on support local device simulators over WebRTC. */
export const DEVICE_PROTOCOL = 59

export const DevicePlatform = z.enum(['ios', 'android'])
export type DevicePlatform = z.infer<typeof DevicePlatform>

export const DeviceOrientation = z.enum([
  'portrait',
  'portrait_upside_down',
  'landscape_left',
  'landscape_right',
])
export type DeviceOrientation = z.infer<typeof DeviceOrientation>

export const DeviceSummary = z.object({
  id: z.string().min(1).max(256),
  platform: DevicePlatform,
  name: z.string().min(1).max(200),
  version: z.string().max(100),
  booted: z.boolean(),
  physical: z.boolean(),
  /**
   * Whether the member has used this device: running now, booted before, or made by them (an
   * Android AVD). False for the simulators Xcode creates for every model of every installed
   * runtime and nobody has started. Missing from older runners, which cannot tell.
   */
  recent: z.boolean().optional(),
})
export type DeviceSummary = z.infer<typeof DeviceSummary>

export const DevicePlatformAvailability = z.object({
  platform: DevicePlatform,
  available: z.boolean(),
  reason: z.string().max(500).optional(),
})
export type DevicePlatformAvailability = z.infer<typeof DevicePlatformAvailability>

export const DeviceStatus = z.enum(['starting', 'running', 'stopped', 'failed'])
export type DeviceStatus = z.infer<typeof DeviceStatus>

/** A thread's active device session, as device.changed events report it. */
export const DeviceInfo = z.object({
  deviceId: z.string().min(1).max(256),
  platform: DevicePlatform,
  name: z.string().min(1).max(200),
  version: z.string().max(100),
  physical: z.boolean(),
  status: DeviceStatus,
  reason: z.string().max(500).optional(),
})
export type DeviceInfo = z.infer<typeof DeviceInfo>

/** ICE server configuration handed to the browser's RTCPeerConnection. */
export const DeviceIceServer = z.object({
  urls: z.union([z.string().max(500), z.array(z.string().max(500)).max(8)]),
  username: z.string().max(500).optional(),
  credential: z.string().max(500).optional(),
})
export type DeviceIceServer = z.infer<typeof DeviceIceServer>

/**
 * STUN/TURN parameters passed to the runner's expo-device-hub process. The Cloudflare Realtime
 * TURN API key itself never leaves the API Worker: only short-lived session credentials go here.
 */
export const DeviceTurnConfig = z.object({
  stunUrls: z.array(z.string().max(500)).max(8),
  turnUrls: z.array(z.string().max(500)).max(8).optional(),
  turnUsername: z.string().max(500).optional(),
  turnCredential: z.string().max(500).optional(),
  /** Epoch milliseconds when the TURN credentials expire, if any. */
  expiresAt: z.number().int().positive().optional(),
})
export type DeviceTurnConfig = z.infer<typeof DeviceTurnConfig>

/** Screen geometry and input readiness reported back from the runner's local input bridge. */
export const DeviceScreenState = z.object({
  width: z.number().positive(),
  height: z.number().positive(),
  orientation: DeviceOrientation,
  inputConnected: z.boolean(),
  inputUnavailable: z.boolean().optional(),
})
export type DeviceScreenState = z.infer<typeof DeviceScreenState>

export const DeviceHardwareButton = z.enum(['home', 'back', 'recents', 'power', 'appSwitcher'])
export type DeviceHardwareButton = z.infer<typeof DeviceHardwareButton>

/**
 * Input events sent from the browser to the runner over WorkspaceHub. Kept tiny so every frame
 * stays well under Cloudflare's WebSocket payload limit.
 */
export const DeviceInputEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('touch'),
    phase: z.enum(['begin', 'move', 'end']),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
  }),
  z.object({
    type: z.literal('key'),
    phase: z.enum(['down', 'up']),
    code: z.string().max(64),
    key: z.string().max(64),
    metaKey: z.boolean().optional(),
    ctrlKey: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('text'),
    text: z.string().min(1).max(300),
  }),
  z.object({
    type: z.literal('button'),
    button: DeviceHardwareButton,
  }),
  z.object({
    type: z.literal('rotate'),
  }),
])
export type DeviceInputEvent = z.infer<typeof DeviceInputEvent>

export const DeviceListResponse = z.object({
  platforms: z.array(DevicePlatformAvailability),
  devices: z.array(DeviceSummary),
  open: z.array(DeviceInfo),
  detail: z.string().max(2000).optional(),
})
export type DeviceListResponse = z.infer<typeof DeviceListResponse>

export const DeviceOpenRequest = z.object({
  deviceId: z.string().min(1).max(256),
  platform: DevicePlatform,
  boot: z.boolean().optional(),
})
export type DeviceOpenRequest = z.infer<typeof DeviceOpenRequest>

export const DeviceCloseRequest = z.object({
  deviceId: z.string().min(1).max(256).optional(),
  shutdown: z.boolean().optional(),
})
export type DeviceCloseRequest = z.infer<typeof DeviceCloseRequest>

export const DeviceScreenshotRequest = z.object({
  deviceId: z.string().min(1).max(256).optional(),
})
export type DeviceScreenshotRequest = z.infer<typeof DeviceScreenshotRequest>

export const DeviceWebRtcOfferRequest = z.object({
  deviceId: z.string().min(1).max(256),
  platform: DevicePlatform,
  peerSessionId: z.uuid(),
  sdp: z.string().min(1).max(256_000),
})
export type DeviceWebRtcOfferRequest = z.infer<typeof DeviceWebRtcOfferRequest>

export const DeviceWebRtcOfferResponse = z.object({
  type: z.literal('answer'),
  sdp: z.string(),
  iceServers: z.array(DeviceIceServer),
})
export type DeviceWebRtcOfferResponse = z.infer<typeof DeviceWebRtcOfferResponse>

export const DeviceWebRtcCloseRequest = z.object({
  deviceId: z.string().min(1).max(256),
  platform: DevicePlatform,
  peerSessionId: z.uuid(),
})
export type DeviceWebRtcCloseRequest = z.infer<typeof DeviceWebRtcCloseRequest>
