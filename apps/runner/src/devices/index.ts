// DeviceManager: coordinates Phase 1 local device simulators (iOS Simulators and Android
// Emulators on the member's computer), WebRTC signaling, WorkspaceHub input bridging, per-session
// agent-device launchers, macOS caffeinate sleep locks, and runner-restart cleanup.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  DeviceInfo,
  DeviceInputEvent,
  DeviceListResponse,
  DevicePlatform,
  DevicePlatformAvailability,
  DeviceScreenState,
  DeviceSummary,
  DeviceTurnConfig,
} from '@brigade/contracts'
import {
  agentDeviceSessionName,
  bindAgentDeviceLauncher,
  pruneAgentDeviceLaunchers,
  removeAgentDeviceLauncher,
  writeAgentDeviceConfig,
} from './agent-shim.js'
import { CaffeinateLock } from './caffeinate.js'
import { DeviceInputBridge } from './input-bridge.js'
import { LocalDeviceHost } from './local-host.js'
import type { PreviewDevices } from '../preview-device.js'

export const CLOUD_PHASE1_NOTICE =
  'No local device simulators are available on a cloud computer in Phase 1. Cloud simulators (Expo Simulators) arrive in Phase 2; to use your Mac iOS Simulator now, run this thread (or a sub-thread with computer: "mine") on your Mac.'

/** Whether a device's version ("iOS 26.3", "Android 15") is `os` or under it: "26" takes 26.x. */
export function onVersion(version: string, os: string) {
  const number = /\d+(?:\.\d+)*/.exec(version)?.[0]
  return !!number && (number === os || number.startsWith(`${os}.`))
}

export function pngDimensions(png: Buffer): { width: number; height: number } {
  if (png.length < 24) return { width: 0, height: 0 }
  const isPng =
    png.readUInt32BE(0) === 0x89504e47 &&
    png.readUInt32BE(4) === 0x0d0a1a0a &&
    png.readUInt32BE(12) === 0x49484452
  return isPng
    ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
    : { width: 0, height: 0 }
}

const shellWord = (value: string) =>
  /^[a-zA-Z0-9_./:-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\"'\"'")}'`

export function buildAgentQuickStart(device: DeviceInfo, command: string): string {
  const exe = shellWord(command)
  const note =
    device.platform === 'ios'
      ? 'First iOS automation use builds an XCTest runner (~2 minutes); later commands are fast.'
      : 'The Android snapshot helper installs itself on first use.'
  return [
    `The member can watch ${device.name} (${device.version}) live in the Device view.`,
    `Drive it with ${exe}. It is pre-bound to this device and session (no --platform, --udid, --serial, --config or --session flags needed). Use this exact path.`,
    'Run open <bundle-or-package-id> before snapshots or taps so agent-device attaches to the app. Use device_screenshot just to inspect the screen.',
    `  ${exe} open <bundle-or-package-id> --relaunch`,
    `  ${exe} snapshot -i`,
    `  ${exe} press @e3 --settle`,
    `  ${exe} fill @e5 "text" --settle`,
    `  ${exe} install <app> <path-to-.app-or-.apk>`,
    'Prefer accessibility refs (@eN) over raw coordinates. The launcher is removed when the device closes.',
    note,
  ].join('\n')
}

/** A restored device no viewer or teammate takes up within this long closes. */
const RESTORE_CLAIM_MS = 15 * 60_000
/** The first wait before asking again whether a restored device's thread was deleted. */
const GONE_RETRY_MS = 30_000
/** First wait before retrying a failed/unresponsive platform probe during startup restore. */
const RESTORE_RETRY_MS = 5_000
const RESTORE_MAX_RETRIES = 6

type PersistedOpen = { sessionId: string; device: DeviceInfo; teammateId?: string }

function isPersistedOpen(value: unknown): value is PersistedOpen {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  const device = entry.device as Record<string, unknown> | undefined
  return (
    typeof entry.sessionId === 'string' &&
    (entry.teammateId === undefined || typeof entry.teammateId === 'string') &&
    !!device &&
    typeof device.deviceId === 'string' &&
    (device.platform === 'ios' || device.platform === 'android') &&
    typeof device.name === 'string'
  )
}

export type DeviceManagerOptions = {
  readonly stateRoot: string
  readonly cloud: boolean
  readonly emitChanged: (sessionId: string, info: DeviceInfo, teammateId?: string) => void
  readonly onScreen: (streamId: string, screen: DeviceScreenState) => void
  readonly onInputClosed: (streamId: string, reason?: string) => void
  readonly onPeerExpired?: (peerSessionId: string, reason?: string) => void
  /**
   * Whether the API deleted a thread (its deletion notice may have been missed while no runner
   * ran): a restored device of a deleted thread is closed. Asked in the background, after restore.
   */
  readonly threadGone?: (sessionId: string) => Promise<boolean>
  /** How long a restored device waits to be claimed (a viewer's offer, a device_open) before it closes. */
  readonly restoreClaimMs?: number
  /** Initial backoff before retrying a failed startup restore probe (defaults to 5 s). */
  readonly restoreRetryMs?: number
  readonly host?: LocalDeviceHost
  readonly caffeinate?: CaffeinateLock
}

export class DeviceManager {
  readonly host: LocalDeviceHost
  readonly caffeinate: CaffeinateLock
  readonly inputBridge: DeviceInputBridge
  /** Counts the runner's connections to the API lost (connectionLost). */
  private connection = 0
  /** Open devices per thread sessionId -> Map<deviceId, DeviceInfo>. */
  private readonly openByThread = new Map<string, Map<string, DeviceInfo>>()
  /** Active WebRTC peer session IDs keyed by `${sessionId}:${deviceId}` so close tears them down. */
  private readonly peersByDevice = new Map<
    string,
    Set<{ peerSessionId: string; platform: DevicePlatform }>
  >()
  /** Last discovered device catalog so open() can pick a device without re-listing. */
  private lastDevices: DeviceSummary[] = []
  /** Whether each platform could be used when last listed, and why not. */
  private lastPlatforms: DevicePlatformAvailability[] = []
  /** Teammate that opened each device, kept with it so a restored device reports to the same one. */
  private readonly openedBy = new Map<string, string>()
  /** Settles once the devices open before a restart are back (restore()); calls that ask whether a device is open wait for it. */
  private ready: Promise<void> = Promise.resolve()
  /** Writes of the open devices file, one after another. */
  private saving: Promise<void> = Promise.resolve()
  /**
   * Restored devices (`${sessionId}:${deviceId}`) no viewer or teammate has taken up yet. Those still
   * here after restoreClaimMs close: a thread moved to another computer, or deleted while the API
   * could not be asked, keeps no device (nor the Mac awake) for good.
   */
  private readonly unclaimed = new Set<string>()
  /** Android devices from open.json waiting for a retry after adb failed or the emulator timed out. */
  private readonly pendingRestore = new Map<string, PersistedOpen>()
  /** iOS devices restored optimistically after simctl failed, waiting for a retry to confirm they are still booted. */
  private readonly pendingVerify = new Map<string, PersistedOpen>()
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private readonly closingUnclaimed = new Set<Promise<void>>()
  private unclaimedScheduled = false

  constructor(private readonly options: DeviceManagerOptions) {
    const handlePeerExpired = (peerSessionId: string, reason: string) => {
      for (const [key, peers] of this.peersByDevice) {
        for (const peer of peers) {
          if (peer.peerSessionId === peerSessionId) peers.delete(peer)
        }
        if (peers.size === 0) this.peersByDevice.delete(key)
      }
      options.onPeerExpired?.(peerSessionId, reason)
    }
    this.host =
      options.host ??
      new LocalDeviceHost(options.stateRoot, undefined, undefined, handlePeerExpired)
    this.caffeinate =
      options.caffeinate ?? new CaffeinateLock(join(options.stateRoot, 'caffeinate.json'))
    this.inputBridge = new DeviceInputBridge(options.onScreen, options.onInputClosed)
  }

  /** Reaps orphaned helpers (hub, agent-device daemon, caffeinate, stale launchers) on startup. */
  async reapOrphans(): Promise<void> {
    if (this.options.cloud) return
    await Promise.all([
      this.host.reapOrphans(),
      this.caffeinate.reapOrphan(),
      pruneAgentDeviceLaunchers(this.options.stateRoot, new Set()),
    ])
  }

  private get openFile(): string {
    return join(this.options.stateRoot, 'open.json')
  }

  /**
   * Keeps the devices open in each thread on disk, so a runner restart (an update, a crash) does not
   * forget them while their simulators keep running and the dashboard still shows them.
   */
  private persist(): Promise<void> {
    if (this.options.cloud) return Promise.resolve()
    const threads: PersistedOpen[] = []
    const seen = new Set<string>()
    for (const [sessionId, devices] of this.openByThread) {
      for (const device of devices.values()) {
        const key = `${sessionId}:${device.deviceId}`
        seen.add(key)
        const teammateId = this.openedBy.get(key)
        threads.push({ sessionId, device, ...(teammateId ? { teammateId } : {}) })
      }
    }
    for (const [key, entry] of this.pendingRestore) {
      if (!seen.has(key)) threads.push(entry)
    }
    const write = async () => {
      await mkdir(this.options.stateRoot, { recursive: true })
      const temp = `${this.openFile}.${process.pid}.tmp`
      await writeFile(temp, JSON.stringify({ version: 1, open: threads }), { mode: 0o600 })
      await rename(temp, this.openFile)
    }
    this.saving = this.saving.then(write, write).catch((error) => {
      console.warn(`could not save open devices: ${String(error)}`)
    })
    return this.saving
  }

  /**
   * On startup: reaps orphaned helpers, then takes back the devices threads had open before this
   * runner (an update, a crash). A device still booted is open again (its stream reconnects); one
   * shut down meanwhile is reported stopped, so the dashboard stops showing it. Its agent launcher is
   * not rebound: the teammate calls device_open again, which attaches to the booted device. Calls
   * that ask whether a device is open wait until this is done, so none is refused meanwhile.
   */
  start(): Promise<void> {
    if (this.options.cloud) return Promise.resolve()
    this.ready = (async () => {
      await this.reapOrphans().catch((error) =>
        console.warn(`device orphan cleanup failed: ${String(error)}`),
      )
      await this.restoreOpen().catch((error) =>
        console.warn(`could not restore open devices: ${String(error)}`),
      )
    })()
    return this.ready
  }

  private mergeCatalog(
    platform: DevicePlatform | undefined,
    result: { platforms: DevicePlatformAvailability[]; devices: DeviceSummary[] },
  ): void {
    if (!platform) {
      this.lastDevices = result.devices
      this.lastPlatforms = result.platforms
      return
    }
    const freshDevices = result.devices.filter((d) => d.platform === platform)
    this.lastDevices = [...this.lastDevices.filter((d) => d.platform !== platform), ...freshDevices]
    const freshPlatform = result.platforms.find((p) => p.platform === platform)
    if (freshPlatform) {
      this.lastPlatforms = [
        ...this.lastPlatforms.filter((p) => p.platform !== platform),
        freshPlatform,
      ]
    }
  }

  private async restoreEntry(entry: PersistedOpen): Promise<void> {
    const { sessionId, device, teammateId } = entry
    let map = this.openByThread.get(sessionId)
    if (!map) {
      map = new Map()
      this.openByThread.set(sessionId, map)
    }
    const key = `${sessionId}:${device.deviceId}`
    const alreadyOpen = map.has(device.deviceId)
    const running: DeviceInfo = { ...device, status: 'running' }
    map.set(device.deviceId, running)
    if (teammateId) this.openedBy.set(key, teammateId)
    if (!alreadyOpen) {
      this.unclaimed.add(key)
      await this.caffeinate.acquire(key)
    }
  }

  private scheduleUnclaimedCleanup(): void {
    if (this.unclaimedScheduled || this.unclaimed.size === 0) return
    this.unclaimedScheduled = true
    this.later(() => {
      this.unclaimedScheduled = false
      this.closeUnclaimed()
    }, this.options.restoreClaimMs ?? RESTORE_CLAIM_MS)
  }

  private async closeOptimisticallyRestored(entry: PersistedOpen, reason: string): Promise<void> {
    const { sessionId, device, teammateId } = entry
    const map = this.openByThread.get(sessionId)
    if (!map?.has(device.deviceId)) {
      this.options.emitChanged(sessionId, { ...device, status: 'stopped', reason }, teammateId)
      return
    }
    const key = `${sessionId}:${device.deviceId}`
    map.delete(device.deviceId)
    if (map.size === 0) {
      this.openByThread.delete(sessionId)
      this.inputBridge.closeForSession(sessionId)
    }
    this.openedBy.delete(key)
    this.unclaimed.delete(key)
    this.inputBridge.closeForDevice(sessionId, device.deviceId, reason)
    const peers = this.peersByDevice.get(key)
    if (peers) {
      this.peersByDevice.delete(key)
      for (const peer of peers) {
        await this.host
          .webrtcClose({
            deviceId: device.deviceId,
            platform: peer.platform,
            peerSessionId: peer.peerSessionId,
          })
          .catch(() => undefined)
      }
    }
    await this.caffeinate.release(key)
    this.options.emitChanged(sessionId, { ...device, status: 'stopped', reason }, teammateId)
  }

  private async restorePlatform(
    platform: DevicePlatform,
    entries: PersistedOpen[],
    attempt: number,
  ): Promise<void> {
    const active =
      attempt === 0
        ? entries
        : entries.filter((entry) => {
            const key = `${entry.sessionId}:${entry.device.deviceId}`
            return this.pendingRestore.has(key) || this.pendingVerify.has(key)
          })
    if (active.length === 0) return

    let listed: DeviceSummary[] | undefined
    let unresponsive = new Set<string>()
    try {
      const res = await this.host.listDevices(platform)
      if (!res.failedPlatforms?.includes(platform)) {
        this.mergeCatalog(platform, res)
        listed = res.devices
        unresponsive = new Set(res.unresponsiveIds ?? [])
      }
    } catch (error) {
      console.warn(`could not list ${platform} devices to restore them: ${String(error)}`)
    }

    const retryMs = this.options.restoreRetryMs ?? RESTORE_RETRY_MS
    const canRetry = attempt + 1 < RESTORE_MAX_RETRIES

    if (!listed) {
      if (platform === 'ios') {
        // iOS simulator UDIDs are globally unique: restore optimistically so viewers can
        // reconnect immediately once CoreSimulator wakes, and verify in the background.
        for (const entry of active) {
          const key = `${entry.sessionId}:${entry.device.deviceId}`
          if (attempt === 0) {
            await this.restoreEntry(entry)
          }
          if (canRetry) this.pendingVerify.set(key, entry)
          else this.pendingVerify.delete(key)
        }
      } else {
        // Android serials (emulator-5554) can be reused by a different AVD: wait for adb to
        // confirm the AVD name rather than attaching blindly, and retry with backoff.
        for (const entry of active) {
          const key = `${entry.sessionId}:${entry.device.deviceId}`
          if (canRetry) {
            this.pendingRestore.set(key, entry)
          } else {
            this.pendingRestore.delete(key)
            this.options.emitChanged(
              entry.sessionId,
              {
                ...entry.device,
                status: 'stopped',
                reason: 'Did not respond after Brigade restarted',
              },
              entry.teammateId,
            )
          }
        }
      }
      if (canRetry) {
        this.later(
          () => void this.restorePlatform(platform, active, attempt + 1),
          Math.min(retryMs * 2 ** attempt, 60_000),
        )
      } else if (attempt > 0) {
        await this.persist()
      }
      return
    }

    // The same device still booted: its id and its name, since an Android serial (emulator-5554)
    // goes to the next emulator started once the first one stops.
    // An emulator whose AVD name could not be read is named by its serial: nothing tells it
    // from the next one on that serial, so it is not restored.
    const stillThere = (device: DeviceInfo) =>
      !(device.platform === 'android' && device.name === device.deviceId) &&
      listed.some(
        (d) =>
          d.booted &&
          d.id === device.deviceId &&
          d.platform === device.platform &&
          d.name === device.name,
      )

    const retryLater: PersistedOpen[] = []
    const restoredSessions = new Set<string>()
    for (const entry of active) {
      const { sessionId, device, teammateId } = entry
      const key = `${sessionId}:${device.deviceId}`
      if (stillThere(device)) {
        this.pendingRestore.delete(key)
        this.pendingVerify.delete(key)
        const wasOpen = this.isOpen(sessionId, device.deviceId)
        await this.restoreEntry(entry)
        if (!wasOpen) restoredSessions.add(sessionId)
        continue
      }
      if (unresponsive.has(device.deviceId) && canRetry) {
        this.pendingRestore.set(key, entry)
        retryLater.push(entry)
        continue
      }
      const wasOptimistic = this.pendingVerify.delete(key)
      this.pendingRestore.delete(key)
      const reason = unresponsive.has(device.deviceId)
        ? 'Did not respond after Brigade restarted'
        : 'Shut down while Brigade restarted'
      if (wasOptimistic) {
        await this.closeOptimisticallyRestored(entry, reason)
      } else {
        this.options.emitChanged(sessionId, { ...device, status: 'stopped', reason }, teammateId)
      }
    }

    if (attempt > 0) {
      await this.persist()
      if (restoredSessions.size > 0) {
        this.scheduleUnclaimedCleanup()
        this.dropDeletedThreads([...restoredSessions])
      }
    }
    if (retryLater.length > 0) {
      this.later(
        () => void this.restorePlatform(platform, retryLater, attempt + 1),
        Math.min(retryMs * 2 ** attempt, 60_000),
      )
    }
  }

  private async restoreOpen(): Promise<void> {
    let saved: PersistedOpen[]
    try {
      const parsed = JSON.parse(await readFile(this.openFile, 'utf8')) as { open?: unknown }
      saved = Array.isArray(parsed.open) ? parsed.open.filter(isPersistedOpen) : []
    } catch {
      return
    }
    if (saved.length === 0) return

    const byPlatform = new Map<DevicePlatform, PersistedOpen[]>()
    for (const entry of saved) {
      const group = byPlatform.get(entry.device.platform) ?? []
      group.push(entry)
      byPlatform.set(entry.device.platform, group)
    }

    await Promise.all(
      [...byPlatform.entries()].map(([platform, entries]) =>
        this.restorePlatform(platform, entries, 0),
      ),
    )

    await this.persist()
    if (this.unclaimed.size === 0) return
    this.scheduleUnclaimedCleanup()
    this.dropDeletedThreads([...this.openByThread.keys()])
  }

  private later(run: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      run()
    }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }

  /** A viewer's offer or a device_open took the restored device up: it stays. */
  private claim(sessionId: string, deviceId: string): void {
    const key = `${sessionId}:${deviceId}`
    this.unclaimed.delete(key)
    this.pendingVerify.delete(key)
  }

  private closeUnclaimed(): void {
    for (const key of [...this.unclaimed]) {
      this.unclaimed.delete(key)
      const at = key.indexOf(':')
      const sessionId = key.slice(0, at)
      const deviceId = key.slice(at + 1)
      const closing = this.close({ sessionId, deviceId })
        .catch((error) =>
          console.warn(`could not close unclaimed device ${deviceId}: ${String(error)}`),
        )
        .finally(() => {
          this.closingUnclaimed.delete(closing)
        })
      this.closingUnclaimed.add(closing)
    }
  }

  /**
   * Closes the restored devices of threads the API deleted while no runner heard of it. Asked again
   * while the API cannot answer (no network yet), until the device is claimed or closed.
   */
  private dropDeletedThreads(sessionIds: string[], attempt = 0): void {
    const gone = this.options.threadGone
    if (!gone) return
    for (const sessionId of sessionIds) {
      void gone(sessionId)
        .then((deleted) => (deleted ? this.close({ sessionId }) : undefined))
        .catch((error) => {
          console.warn(`could not check thread ${sessionId} of a restored device: ${String(error)}`)
          const waiting = [...this.unclaimed].some((key) => key.startsWith(`${sessionId}:`))
          if (waiting && attempt < 6) {
            this.later(
              () => this.dropDeletedThreads([sessionId], attempt + 1),
              Math.min(GONE_RETRY_MS * 2 ** attempt, RESTORE_CLAIM_MS),
            )
          }
        })
    }
  }

  has(sessionId: string): boolean {
    return (this.openByThread.get(sessionId)?.size ?? 0) > 0
  }

  isOpen(sessionId: string, deviceId: string): boolean {
    return this.openByThread.get(sessionId)?.has(deviceId) ?? false
  }

  /** Whether someone watches one of the thread's devices now: a stream live in its Device view. */
  watched(sessionId: string): boolean {
    for (const [key, peers] of this.peersByDevice)
      if (key.startsWith(`${sessionId}:`) && peers.size > 0) return true
    return false
  }

  openForThread(sessionId: string): DeviceInfo[] {
    return [...(this.openByThread.get(sessionId)?.values() ?? [])]
  }

  async list(sessionId: string, platform?: DevicePlatform): Promise<DeviceListResponse> {
    if (this.options.cloud) {
      return {
        platforms: [
          { platform: 'ios', available: false, reason: CLOUD_PHASE1_NOTICE },
          { platform: 'android', available: false, reason: CLOUD_PHASE1_NOTICE },
        ],
        devices: [],
        open: [],
        detail: CLOUD_PHASE1_NOTICE,
      }
    }
    await this.ready
    const res = await this.host.listDevices(platform)
    this.mergeCatalog(platform, res)
    const platforms = platform
      ? res.platforms.filter((p) => p.platform === platform)
      : res.platforms
    const devices = platform ? res.devices.filter((d) => d.platform === platform) : res.devices
    return {
      platforms,
      devices,
      open: this.openForThread(sessionId),
      ...(res.detail ? { detail: res.detail } : {}),
    }
  }

  private pickDevice(input: { deviceId?: string; platform?: DevicePlatform }): DeviceSummary {
    if (input.deviceId) {
      const exact = this.lastDevices.find((d) => d.id === input.deviceId)
      if (exact) return exact
      throw new Error(`Device ${input.deviceId} was not found. Call device_list for current ids.`)
    }
    const candidates = this.lastDevices.filter(
      (d) => input.platform === undefined || d.platform === input.platform,
    )
    if (candidates.length === 0) {
      throw new Error(
        input.platform
          ? `No ${input.platform} devices were found on this computer. Call device_list to see why.`
          : 'No simulators or emulators were found on this computer. Call device_list to see why.',
      )
    }
    const platforms = new Set(candidates.map((d) => d.platform))
    if (input.platform === undefined && platforms.size > 1) {
      throw new Error('Both iOS and Android devices are available; pass platform or deviceId.')
    }
    return candidates.find((d) => d.booted) ?? candidates[0]!
  }

  async open(input: {
    sessionId: string
    deviceId?: string
    platform?: DevicePlatform
    boot?: boolean
    turn?: DeviceTurnConfig
    forAgent?: boolean
    teammateId?: string
    /**
     * Who asked gave up (a mobile app's preview that stopped): a boot under way goes on, but the
     * device is not taken for the thread once it is up, nor said to be running there.
     */
    signal?: AbortSignal
  }): Promise<{ device: DeviceInfo; command?: string; quickStart?: string }> {
    if (this.options.cloud) {
      throw new Error(CLOUD_PHASE1_NOTICE)
    }
    await this.ready
    input.signal?.throwIfAborted()
    if (
      this.lastDevices.length === 0 ||
      (input.deviceId && !this.lastDevices.some((d) => d.id === input.deviceId)) ||
      (input.platform && !this.lastDevices.some((d) => d.platform === input.platform))
    ) {
      await this.list(input.sessionId, input.platform)
    }
    const target = this.pickDevice({ deviceId: input.deviceId, platform: input.platform })
    // A platform the computer cannot stream (a missing SDK tool, an old emulator) says why at once,
    // rather than after a boot that cannot come online.
    const platform = this.lastPlatforms.find((p) => p.platform === target.platform)
    if (platform && !platform.available && !target.booted) {
      throw new Error(
        platform.reason ?? `${target.platform} devices cannot be opened on this computer.`,
      )
    }
    input.signal?.throwIfAborted()
    const starting: DeviceInfo = {
      deviceId: target.id,
      platform: target.platform,
      name: target.name,
      version: target.version,
      physical: target.physical,
      status: 'starting',
    }
    this.options.emitChanged(input.sessionId, starting, input.teammateId)

    let resolvedId = target.id
    try {
      if (!target.booted && input.boot !== false) {
        resolvedId = await this.host.bootDevice(target, input.turn)
      } else {
        await this.host.attachDevice({ id: target.id, platform: target.platform }, input.turn)
      }
      // Given up on while it booted: not taken for the thread (below).
      input.signal?.throwIfAborted()
      const running: DeviceInfo = {
        deviceId: resolvedId,
        platform: target.platform,
        name: target.name,
        version: target.version,
        physical: target.physical,
        status: 'running',
      }
      let map = this.openByThread.get(input.sessionId)
      if (!map) {
        map = new Map()
        this.openByThread.set(input.sessionId, map)
      }
      this.claim(input.sessionId, resolvedId)
      this.pendingRestore.delete(`${input.sessionId}:${resolvedId}`)
      const alreadyOpen = map.has(resolvedId)
      map.set(resolvedId, running)
      if (input.teammateId) this.openedBy.set(`${input.sessionId}:${resolvedId}`, input.teammateId)
      // Opening a device the thread has open already (after a restart, to get a launcher back)
      // keeps its one sleep lock.
      const key = `${input.sessionId}:${resolvedId}`
      if (!alreadyOpen) await this.caffeinate.acquire(key)
      await this.persist()
      // Given up on while the lock or the write took their time: what this open took is given
      // back, unless the thread had the device open before, or opened it again since.
      if (input.signal?.aborted) {
        if (!alreadyOpen && map.get(resolvedId) === running) {
          map.delete(resolvedId)
          if (this.openedBy.get(key) === input.teammateId) this.openedBy.delete(key)
          await this.caffeinate.release(key)
          await this.persist()
        }
        input.signal.throwIfAborted()
      }
      this.options.emitChanged(input.sessionId, running, input.teammateId)

      if (!input.forAgent) return { device: running }

      const command = await this.agentLauncher(input.sessionId, running)
      return {
        device: running,
        command,
        quickStart: buildAgentQuickStart(running, command),
      }
    } catch (error) {
      // Given up on: not a failure of the device. Its Device view does not stay on "starting":
      // the device as the thread has it, open by another or not at all.
      if (input.signal?.aborted) {
        const kept = this.openByThread.get(input.sessionId)?.get(resolvedId)
        this.options.emitChanged(
          input.sessionId,
          kept ?? { ...starting, deviceId: resolvedId, status: 'stopped' },
          input.teammateId,
        )
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      this.options.emitChanged(
        input.sessionId,
        { ...starting, status: 'failed', reason: message },
        input.teammateId,
      )
      throw error
    }
  }

  /** The `agent-device` launcher bound to a device the thread has open, for this thread's session. */
  private async agentLauncher(sessionId: string, device: DeviceInfo): Promise<string> {
    // Release any previous thread's stale agent-device claim on this same device.
    for (const [otherThread, devices] of this.openByThread) {
      if (otherThread !== sessionId && devices.has(device.deviceId)) {
        await this.host.releaseAgentSession(agentDeviceSessionName(otherThread, device.deviceId))
      }
    }
    const toolchain = await this.host.ensureToolchain()
    const endpoint = await this.host.ensureAgentDaemon()
    const session = agentDeviceSessionName(sessionId, device.deviceId)
    const configPath = await writeAgentDeviceConfig(this.options.stateRoot, session, endpoint)
    return bindAgentDeviceLauncher({
      stateRoot: this.options.stateRoot,
      session,
      entryPath: toolchain.agentDeviceEntryPath,
      configPath,
      platform: device.platform,
      deviceId: device.deviceId,
    })
  }

  /**
   * A device for a mobile app's preview (preview-device.ts): one the thread has open that fits,
   * else the first that fits on this computer (a booted one first), opened in the thread's
   * Device view, which shows it. `name` and `os` narrow it down: its name as listed, its OS
   * version's start (a version the computer does not know yet, as an AVD never booted, does not
   * fit). A physical device (a phone on USB) is taken only by its name: a development build and
   * port mappings go on it only when the recipe names it.
   */
  async openForPreview(input: {
    sessionId: string
    teammateId: string
    platform: DevicePlatform
    name?: string
    os?: string
    /** The preview stopped: nothing is opened for the thread, nor announced, after. */
    signal?: AbortSignal
  }): Promise<DeviceInfo> {
    if (this.options.cloud) throw new Error(CLOUD_PHASE1_NOTICE)
    await this.ready
    const fits = (d: {
      platform: DevicePlatform
      name: string
      version: string
      physical: boolean
    }) =>
      d.platform === input.platform &&
      (input.name ? d.name.toLowerCase() === input.name.toLowerCase() : !d.physical) &&
      (!input.os || onVersion(d.version, input.os))
    input.signal?.throwIfAborted()
    const open = this.openForThread(input.sessionId).find((d) => d.status === 'running' && fits(d))
    if (open) {
      // The one the Device view shows, though the thread opened another since.
      this.options.emitChanged(input.sessionId, open, input.teammateId)
      return open
    }
    const { platforms, devices } = await this.list(input.sessionId, input.platform)
    const platform = platforms.find((p) => p.platform === input.platform)
    const kind = input.platform === 'ios' ? 'iOS Simulator' : 'Android device or emulator'
    if (platform && !platform.available)
      throw new Error(platform.reason ?? `No ${kind} can be opened on this computer.`)
    const target = devices.find(fits)
    if (!target) {
      const named = [
        input.name ? `named "${input.name}"` : '',
        input.os ? `on version ${input.os}` : '',
      ]
        .filter(Boolean)
        .join(' ')
      const others = devices
        .filter((d) => d.platform === input.platform && (input.name || !d.physical))
        .slice(0, 8)
        .map((d) => `${d.name} (${d.version})`)
      throw new Error(
        `No ${kind}${named ? ` ${named}` : ''} on this computer` +
          (others.length ? `. It has ${others.join(', ')}.` : '.'),
      )
    }
    const { device } = await this.open({
      sessionId: input.sessionId,
      teammateId: input.teammateId,
      deviceId: target.id,
      platform: target.platform,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    return device
  }

  /**
   * What a mobile app's preview reaches (preview-device.ts): devices open in the thread's Device
   * view, and the commands that install and open the app on them.
   */
  forPreviews(): PreviewDevices {
    return {
      open: (input) => this.openForPreview(input),
      installed: (device, app, signal) =>
        this.host.appInstalled({ id: device.deviceId, platform: device.platform }, app, signal),
      stopApp: (device, app, signal) =>
        this.host.stopApp({ id: device.deviceId, platform: device.platform }, app, signal),
      reverse: (device, ports, signal) =>
        this.host.reversePorts({ id: device.deviceId, platform: device.platform }, ports, signal),
      openLink: (device, url, signal) =>
        this.host.openLink({ id: device.deviceId, platform: device.platform }, url, signal),
      launcher: (sessionId, device) => this.agentLauncher(sessionId, device),
      env: (base) => this.host.commandEnv(base),
    }
  }

  async close(input: {
    sessionId: string
    deviceId?: string
    shutdown?: boolean
    teammateId?: string
  }): Promise<void> {
    await this.ready
    let removedPending = false
    for (const [key, entry] of [...this.pendingRestore]) {
      if (
        entry.sessionId === input.sessionId &&
        (!input.deviceId || entry.device.deviceId === input.deviceId)
      ) {
        this.pendingRestore.delete(key)
        removedPending = true
      }
    }
    for (const [key, entry] of [...this.pendingVerify]) {
      if (
        entry.sessionId === input.sessionId &&
        (!input.deviceId || entry.device.deviceId === input.deviceId)
      ) {
        this.pendingVerify.delete(key)
      }
    }
    const map = this.openByThread.get(input.sessionId)
    if (!map || map.size === 0) {
      if (removedPending) await this.persist()
      return
    }
    const targets = input.deviceId
      ? map.has(input.deviceId)
        ? [map.get(input.deviceId)!]
        : []
      : [...map.values()]
    let firstShutdownError: Error | undefined
    for (const dev of targets) {
      map.delete(dev.deviceId)
      this.openedBy.delete(`${input.sessionId}:${dev.deviceId}`)
      this.unclaimed.delete(`${input.sessionId}:${dev.deviceId}`)
      this.inputBridge.closeForDevice(input.sessionId, dev.deviceId, 'Device closed')
      const peerKey = `${input.sessionId}:${dev.deviceId}`
      const peers = this.peersByDevice.get(peerKey)
      if (peers) {
        this.peersByDevice.delete(peerKey)
        for (const peer of peers) {
          await this.host
            .webrtcClose({
              deviceId: dev.deviceId,
              platform: peer.platform,
              peerSessionId: peer.peerSessionId,
            })
            .catch(() => undefined)
        }
      }
      const session = agentDeviceSessionName(input.sessionId, dev.deviceId)
      await this.host.releaseAgentSession(session)
      await removeAgentDeviceLauncher(this.options.stateRoot, session)
      await this.caffeinate.release(`${input.sessionId}:${dev.deviceId}`)
      let shutdownError: string | undefined
      if (input.shutdown) {
        try {
          await this.host.shutdownDevice({ id: dev.deviceId, platform: dev.platform })
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error))
          shutdownError = err.message
          firstShutdownError ??= err
        }
      }
      this.options.emitChanged(
        input.sessionId,
        {
          ...dev,
          status: 'stopped',
          reason: shutdownError
            ? `Closed (shutdown failed: ${shutdownError})`
            : input.shutdown
              ? 'Device shut down'
              : 'Closed',
        },
        input.teammateId,
      )
    }
    if (map.size === 0) {
      this.openByThread.delete(input.sessionId)
      this.inputBridge.closeForSession(input.sessionId)
    }
    await this.persist()
    if (firstShutdownError) throw firstShutdownError
  }

  async screenshot(input: {
    sessionId: string
    deviceId?: string
  }): Promise<{ device: DeviceInfo; png: Buffer; width: number; height: number }> {
    if (this.options.cloud) throw new Error(CLOUD_PHASE1_NOTICE)
    await this.ready
    const open = this.openForThread(input.sessionId)
    const target = input.deviceId ? open.find((d) => d.deviceId === input.deviceId) : open.at(-1)
    if (!target) {
      throw new Error(
        input.deviceId
          ? `Device ${input.deviceId} is not open in this thread. Call device_open first.`
          : 'No device is open in this thread. Call device_open first.',
      )
    }
    const png = await this.host.screenshot({ id: target.deviceId, platform: target.platform })
    const dims = pngDimensions(png)
    return { device: target, png, ...dims }
  }

  async webrtcOffer(input: {
    sessionId: string
    deviceId: string
    platform: DevicePlatform
    peerSessionId: string
    sdp: string
    turn?: DeviceTurnConfig
  }): Promise<string> {
    if (this.options.cloud) throw new Error(CLOUD_PHASE1_NOTICE)
    await this.ready
    if (!this.isOpen(input.sessionId, input.deviceId)) {
      throw new Error(`Device ${input.deviceId} is not open in this thread. Open the device first.`)
    }
    const answer = await this.host.webrtcOffer(input)
    if (!this.isOpen(input.sessionId, input.deviceId)) {
      await this.host
        .webrtcClose({
          deviceId: input.deviceId,
          platform: input.platform,
          peerSessionId: input.peerSessionId,
        })
        .catch(() => undefined)
      throw new Error(`Device ${input.deviceId} was closed while connecting.`)
    }
    const peerKey = `${input.sessionId}:${input.deviceId}`
    let peers = this.peersByDevice.get(peerKey)
    if (!peers) {
      peers = new Set()
      this.peersByDevice.set(peerKey, peers)
    }
    peers.add({ peerSessionId: input.peerSessionId, platform: input.platform })
    this.claim(input.sessionId, input.deviceId)
    return answer
  }

  async webrtcClose(input: {
    deviceId: string
    platform: DevicePlatform
    peerSessionId: string
  }): Promise<void> {
    if (this.options.cloud) return
    for (const [key, peers] of this.peersByDevice) {
      for (const peer of peers) {
        if (peer.peerSessionId === input.peerSessionId) peers.delete(peer)
      }
      if (peers.size === 0) this.peersByDevice.delete(key)
    }
    await this.host.webrtcClose(input)
  }

  heartbeatPeer(peerSessionId: string): void {
    if (this.options.cloud) return
    this.host.heartbeatPeer?.(peerSessionId)
  }

  async openInputBridge(input: {
    streamId: string
    sessionId: string
    deviceId: string
    platform: DevicePlatform
  }): Promise<void> {
    if (this.options.cloud) {
      this.options.onInputClosed(input.streamId, CLOUD_PHASE1_NOTICE)
      return
    }
    // Asked on this connection to the API: one that drops meanwhile forgot the stream.
    const connection = this.connection
    await this.ready
    if (connection !== this.connection) return
    if (!this.isOpen(input.sessionId, input.deviceId)) {
      this.options.onInputClosed(input.streamId, 'Device is not open in this thread')
      return
    }
    try {
      const hub = await this.host.attachDevice({ id: input.deviceId, platform: input.platform })
      if (connection !== this.connection) return
      if (!this.isOpen(input.sessionId, input.deviceId)) {
        this.options.onInputClosed(input.streamId, 'Device is not open in this thread')
        return
      }
      this.inputBridge.open({
        ...input,
        hubOrigin: hub.origin,
        hubToken: hub.token,
      })
    } catch (error) {
      this.options.onInputClosed(
        input.streamId,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /**
   * The runner's connection to the API dropped (a 1006, a deploy): the API forgot every input
   * stream it relayed (WorkspaceHub.runnerClosed) and cannot ask to close them, and the
   * dashboards open new ones once it is back. Their sockets to the device hub close now, as do
   * those still being opened, else they pile up to serve-sim's limit of HID clients per
   * simulator. The hub, the devices and their WebRTC video go on.
   */
  connectionLost(): void {
    this.connection += 1
    this.inputBridge.closeAll()
  }

  sendInput(streamId: string, event: DeviceInputEvent): void {
    this.inputBridge.send(streamId, event)
  }

  closeInputBridge(streamId: string): void {
    this.inputBridge.close(streamId)
  }

  /**
   * Stops helpers cleanly on runner shutdown or auto-update (simulators themselves keep running).
   * The open devices file stays: the next runner restores them (restore()).
   */
  async stopAll(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    await Promise.allSettled([...this.closingUnclaimed])
    await this.saving
    this.inputBridge.closeAll()
    for (const [sessionId, devices] of [...this.openByThread]) {
      for (const dev of devices.values()) {
        const session = agentDeviceSessionName(sessionId, dev.deviceId)
        await this.host.releaseAgentSession(session)
        await removeAgentDeviceLauncher(this.options.stateRoot, session)
      }
    }
    this.unclaimed.clear()
    this.unclaimedScheduled = false
    this.pendingRestore.clear()
    this.pendingVerify.clear()
    this.openByThread.clear()
    this.openedBy.clear()
    this.peersByDevice.clear()
    await this.caffeinate.stop()
    await this.host.stopAll()
  }

  /** Seat-scoped adapter passed to HarnessThread for MCP device tools. */
  forSeat(seat: { sessionId: string; teammateId: string; workDir: string }) {
    let shotCount = 0
    return {
      list: () => this.list(seat.sessionId),
      open: (input: { deviceId?: string; platform?: DevicePlatform; boot?: boolean }) =>
        this.open({
          sessionId: seat.sessionId,
          teammateId: seat.teammateId,
          deviceId: input.deviceId,
          platform: input.platform,
          boot: input.boot,
          forAgent: true,
        }),
      screenshot: async (input: { deviceId?: string }) => {
        const { device, png, width, height } = await this.screenshot({
          sessionId: seat.sessionId,
          deviceId: input.deviceId,
        })
        shotCount += 1
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const path = `images/device-${stamp}-${shotCount}.png`
        const absolute = join(seat.workDir, path)
        await mkdir(join(seat.workDir, 'images'), { recursive: true })
        await writeFile(absolute, png)
        return { device, path, width, height }
      },
      close: (input: { deviceId?: string; shutdown?: boolean }) =>
        this.close({
          sessionId: seat.sessionId,
          teammateId: seat.teammateId,
          deviceId: input.deviceId,
          shutdown: input.shutdown,
        }),
    }
  }
}
