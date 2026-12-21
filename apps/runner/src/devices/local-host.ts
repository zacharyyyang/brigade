// Local device host on a member's computer: discovers iOS Simulators (macOS + Xcode) and Android
// Emulators / physical devices (Android SDK), runs the lockfile-pinned expo-device-hub in
// WebRTC-only mode on 127.0.0.1, runs the local agent-device HTTP daemon, and cleans up orphaned
// processes on restart.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import type {
  DevicePlatform,
  DevicePlatformAvailability,
  DeviceSummary,
  DeviceTurnConfig,
} from '@brigade/contracts'
import type { AgentDaemonEndpoint } from './agent-shim.js'
import {
  deviceInstallDir,
  ensureDeviceToolchain,
  installedToolchainIn,
  type DeviceToolchain,
} from './toolchain.js'

const run = promisify(execFile)

const HUB_READY_TIMEOUT_MS = 30_000
const HUB_READY_POLL_MS = 50
const DAEMON_READY_TIMEOUT_MS = 30_000
const BOOT_TIMEOUT_MS = 180_000
/**
 * Minimum process uptime before an offline/unresponsive Brigade-owned headless AVD may be treated
 * as frozen. Matches `BOOT_TIMEOUT_MS` (and `expo-device-hub`'s own boot timeout) so an emulator
 * still in a normal cold boot is never reaped.
 */
export const FROZEN_AVD_MIN_AGE_SECONDS = BOOT_TIMEOUT_MS / 1_000
/** Consecutive unresponsive ADB probes required before terminating a Brigade-owned AVD. */
export const FROZEN_AVD_CONFIRM_PROBES = 3
/** Delay between consecutive unresponsiveness confirmation probes. */
export const FROZEN_AVD_CONFIRM_INTERVAL_MS = 2_000
const SCREENSHOT_TIMEOUT_MS = 20_000
const IOS_LIST_TIMEOUT_MS = 15_000
const ADB_LIST_TIMEOUT_MS = 5_000
const ANDROID_PROBE_TIMEOUT_MS = 4_000
const AVD_LIST_TIMEOUT_MS = 8_000
const HUB_TOKEN_PATTERN = /\btoken=([\w.~-]+)/
const DEFAULT_STUN_URL = 'stun:stun.cloudflare.com:3478'
const TURN_REFRESH_BUFFER_MS = 60_000
export const CLOSED_PEER_TTL_MS = 5 * 60_000
/** A viewer that stops sending `device.peer.heartbeat` for this long is pruned and tombstoned. */
export const PEER_HEARTBEAT_TIMEOUT_MS = 90_000
const MAX_CLOSED_PEERS = 512

type HubRecord = { pid: number; port: number; entryPath: string }
type DaemonRecord = { httpPort: number; token: string; pid?: number }

export type TrackedPeer = {
  readonly peerSessionId: string
  readonly sessionId?: string
  readonly deviceId: string
  readonly platform: DevicePlatform
  lastHeartbeatAt: number
}

export type PeerHeartbeatResult =
  | { readonly status: 'ok' }
  | { readonly status: 'expired'; readonly peer: TrackedPeer }
  | { readonly status: 'unknown' }

/**
 * Tracks live WebRTC viewers and recently-closed/pruned peer tombstones so:
 *  - an out-of-order `webrtcClose` arriving before or during `webrtcOffer` prevents a phantom peer,
 *  - passive viewers that keep sending `device.peer.heartbeat` stay alive indefinitely without
 *    needing to tap or type (and without depending on the input channel),
 *  - viewers silent for `PEER_HEARTBEAT_TIMEOUT_MS` (90 s) are pruned and tombstoned so TURN
 *    credentials can always renew and late messages for pruned peers are refused, and
 *  - `shouldRestartHub` only counts genuinely live viewers.
 */
export class PeerRegistry {
  private readonly active = new Map<string, TrackedPeer>()
  private readonly closed = new Map<string, number>()

  private pruneClosed(now: number): void {
    for (const [id, at] of this.closed) {
      if (now - at >= CLOSED_PEER_TTL_MS) this.closed.delete(id)
    }
    while (this.closed.size > MAX_CLOSED_PEERS) {
      const oldest = this.closed.keys().next().value
      if (oldest === undefined) break
      this.closed.delete(oldest)
    }
  }

  private recordTombstone(peerSessionId: string, now: number): void {
    this.pruneClosed(now)
    this.closed.set(peerSessionId, now)
  }

  isClosed(peerSessionId: string, now = Date.now()): boolean {
    this.pruneClosed(now)
    return this.closed.has(peerSessionId)
  }

  markClosed(peerSessionId: string, now = Date.now()): void {
    this.active.delete(peerSessionId)
    this.recordTombstone(peerSessionId, now)
  }

  register(
    peer: {
      readonly peerSessionId: string
      readonly sessionId?: string
      readonly deviceId: string
      readonly platform: DevicePlatform
    },
    now = Date.now(),
  ): boolean {
    if (this.isClosed(peer.peerSessionId, now)) return false
    this.active.set(peer.peerSessionId, {
      ...peer,
      lastHeartbeatAt: now,
    })
    return true
  }

  /**
   * Refreshes a live viewer's liveness timestamp. When a peer missed heartbeats past
   * `PEER_HEARTBEAT_TIMEOUT_MS`, removes and tombstones it and returns `{ status: 'expired', peer }`
   * so the caller can tear down the peer on the hub and notify the browser to reconnect.
   */
  heartbeat(peerSessionId: string, now = Date.now()): PeerHeartbeatResult {
    if (this.isClosed(peerSessionId, now)) return { status: 'unknown' }
    const peer = this.active.get(peerSessionId)
    if (!peer) return { status: 'unknown' }
    if (now - peer.lastHeartbeatAt >= PEER_HEARTBEAT_TIMEOUT_MS) {
      this.active.delete(peerSessionId)
      this.recordTombstone(peerSessionId, now)
      return { status: 'expired', peer }
    }
    peer.lastHeartbeatAt = now
    return { status: 'ok' }
  }

  /** Removes, tombstones, and returns peers that missed heartbeats past `PEER_HEARTBEAT_TIMEOUT_MS`. */
  prune(now = Date.now()): TrackedPeer[] {
    const expired: TrackedPeer[] = []
    for (const [id, peer] of this.active) {
      if (now - peer.lastHeartbeatAt >= PEER_HEARTBEAT_TIMEOUT_MS) {
        this.active.delete(id)
        this.recordTombstone(id, now)
        expired.push(peer)
      }
    }
    return expired
  }

  liveCount(now = Date.now()): number {
    let count = 0
    for (const peer of this.active.values()) {
      if (now - peer.lastHeartbeatAt < PEER_HEARTBEAT_TIMEOUT_MS) count += 1
    }
    return count
  }

  clear(): void {
    this.active.clear()
  }
}

type RunningHub = {
  readonly child: ChildProcess
  readonly origin: string
  readonly token: string
  readonly port: number
  readonly hasTurn: boolean
  readonly turnExpiresAt?: number
}

export function hasTurnCredentials(turn: DeviceTurnConfig | undefined): boolean {
  return Boolean(turn?.turnUrls?.length && turn.turnUsername && turn.turnCredential)
}

/**
 * Decides whether the running expo-device-hub must restart for TURN credentials.
 *
 * Each browser receives its own short-lived TURN credentials independently; two viewers do NOT
 * need to share the same username/credential pair, so a second viewer's fresh credentials must
 * never restart the shared hub and cut the first viewer's stream. Restart only when:
 *   1. No active WebRTC peers are streaming on the hub, AND
 *   2. Either the hub is upgrading from STUN-only to TURN, OR its existing TURN credentials are
 *      approaching expiry.
 */
export function shouldRestartHub(input: {
  readonly runningHasTurn: boolean
  readonly runningExpiresAt?: number
  readonly incomingTurn?: DeviceTurnConfig
  readonly activePeerCount: number
  readonly now?: number
}): boolean {
  if (input.activePeerCount > 0) return false
  const now = input.now ?? Date.now()
  const incomingHasTurn = hasTurnCredentials(input.incomingTurn)
  if (!input.runningHasTurn) return incomingHasTurn
  if (
    input.runningExpiresAt !== undefined &&
    now + TURN_REFRESH_BUFFER_MS >= input.runningExpiresAt
  ) {
    return true
  }
  return false
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

async function isCommandOnPath(command: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which'
    await run(checker, [command], { env, timeout: 5_000 })
    return true
  } catch {
    return false
  }
}

export const ANDROID_CMDLINE_TOOLS_MISSING = (root: string) =>
  `Android SDK Command-line Tools are missing from ${root}. Install them in Android Studio: Settings → Languages & Frameworks → Android SDK → SDK Tools → Android SDK Command-line Tools (latest).`

export const ANDROID_EMULATOR_TOO_OLD = (root: string) =>
  `The Android Emulator in ${root} is too old to stream (it takes no camera image file). Update it in Android Studio: Settings → Languages & Frameworks → Android SDK → SDK Tools → Android Emulator.`

export function detectAndroidSdk(
  env: NodeJS.ProcessEnv = process.env,
  os: NodeJS.Platform = process.platform,
): { root: string | null; adb: boolean; emulator: boolean; avdmanager: boolean } {
  const windows = os === 'win32'
  const adbName = windows ? 'adb.exe' : 'adb'
  const emuName = windows ? 'emulator.exe' : 'emulator'
  // Where expo-device-hub looks for it (AVDMANAGER_SUBPATH): it lists AVDs with it, and without it
  // every listing fails, so an emulator it boots never shows as online.
  const avdName = join('cmdline-tools', 'latest', 'bin', windows ? 'avdmanager.bat' : 'avdmanager')
  const home = env.HOME ?? env.USERPROFILE ?? homedir()
  const explicit = [env.ANDROID_HOME?.trim(), env.ANDROID_SDK_ROOT?.trim()].filter(
    (v): v is string => !!v,
  )
  const candidates = [
    ...explicit,
    join(home, 'Library', 'Android', 'sdk'),
    join(home, 'Android', 'Sdk'),
    join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Android', 'Sdk'),
  ]
  for (const root of candidates) {
    const adb = existsSync(join(root, 'platform-tools', adbName))
    const emulator = existsSync(join(root, 'emulator', emuName))
    if (adb || emulator) {
      return { root, adb, emulator, avdmanager: existsSync(join(root, avdName)) }
    }
  }
  if (explicit[0]) {
    return {
      root: explicit[0],
      adb: existsSync(join(explicit[0], 'platform-tools', adbName)),
      emulator: existsSync(join(explicit[0], 'emulator', emuName)),
      avdmanager: existsSync(join(explicit[0], avdName)),
    }
  }
  return { root: null, adb: false, emulator: false, avdmanager: false }
}

function buildHostEnv(
  baseEnv: NodeJS.ProcessEnv,
  sdkRoot: string | null,
  os: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const sep = os === 'win32' ? ';' : ':'
  const pathVal = baseEnv.PATH ?? baseEnv.Path ?? ''
  if (!sdkRoot) return { ...baseEnv, FORCE_COLOR: '0', NO_COLOR: '1' }
  return {
    ...baseEnv,
    ANDROID_HOME: sdkRoot,
    PATH: [join(sdkRoot, 'platform-tools'), join(sdkRoot, 'emulator'), pathVal]
      .filter(Boolean)
      .join(sep),
    FORCE_COLOR: '0',
    NO_COLOR: '1',
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function psCommand(pid: number): Promise<string> {
  try {
    if (process.platform === 'win32') {
      if (!Number.isSafeInteger(pid) || pid <= 1) return ''
      const { stdout } = await run(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`,
        ],
        { timeout: 5_000 },
      )
      return stdout.trim()
    }
    const { stdout } = await run('ps', ['-o', 'command=', '-p', String(pid)], { timeout: 5_000 })
    return stdout.trim()
  } catch {
    return ''
  }
}

async function writeJsonAtomically(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 })
  await rename(tmp, file)
}

/**
 * A simulator nobody has started is a template of about 17 MB on disk (18,337,792 bytes on Xcode
 * 26); one that has booted once holds its own system data, hundreds of MB to several GB.
 */
const USED_SIMULATOR_MIN_BYTES = 100 * 1024 * 1024

/**
 * Parses `xcrun simctl list devices available --json` into available iOS simulators (booted &
 * shut down), marking as recent those that run or have run (see USED_SIMULATOR_MIN_BYTES), plus a
 * last-used rank map derived from `lastUsedAt` / `lastBootedAt` timestamps.
 */
export function parseSimctlCatalog(stdout: string): {
  devices: DeviceSummary[]
  lastUsedOrder: Map<string, number>
} {
  let parsed: {
    devices?: Record<
      string,
      Array<{
        udid?: unknown
        name?: unknown
        state?: unknown
        isAvailable?: unknown
        dataPathSize?: unknown
        lastUsedAt?: unknown
        lastBootedAt?: unknown
      }>
    >
  }
  try {
    parsed = JSON.parse(stdout) as typeof parsed
  } catch {
    return { devices: [], lastUsedOrder: new Map() }
  }
  const results: DeviceSummary[] = []
  const usedTimestamps: Array<{ id: string; ms: number }> = []
  for (const [runtime, entries] of Object.entries(parsed.devices ?? {})) {
    const match = /SimRuntime\.iOS-(\d+)-(\d+)(?:-(\d+))?$/i.exec(runtime)
    if (!match || !Array.isArray(entries)) continue
    const version = match[3]
      ? `iOS ${match[1]}.${match[2]}.${match[3]}`
      : `iOS ${match[1]}.${match[2]}`
    for (const entry of entries) {
      if (
        typeof entry.udid !== 'string' ||
        !entry.udid ||
        typeof entry.name !== 'string' ||
        !entry.name ||
        entry.isAvailable === false
      ) {
        continue
      }
      const booted = entry.state === 'Booted'
      const size = typeof entry.dataPathSize === 'number' ? entry.dataPathSize : undefined
      const lastUsedMs = [entry.lastUsedAt, entry.lastBootedAt]
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .map((v) => Date.parse(v))
        .filter((ms) => Number.isFinite(ms))
        .reduce<number | undefined>(
          (max, ms) => (max === undefined || ms > max ? ms : max),
          undefined,
        )
      if (lastUsedMs !== undefined) {
        usedTimestamps.push({ id: entry.udid, ms: lastUsedMs })
      }
      const hasUsedSignal = booted || lastUsedMs !== undefined || size !== undefined
      results.push({
        id: entry.udid,
        name: entry.name,
        platform: 'ios',
        version,
        booted,
        physical: false,
        // Unknown when this Xcode does not report sizes or usage timestamps.
        ...(hasUsedSignal
          ? {
              recent: booted || lastUsedMs !== undefined || (size ?? 0) >= USED_SIMULATOR_MIN_BYTES,
            }
          : {}),
      })
    }
  }
  usedTimestamps.sort((a, b) => b.ms - a.ms)
  const lastUsedOrder = new Map<string, number>()
  for (const item of usedTimestamps) {
    if (!lastUsedOrder.has(item.id)) lastUsedOrder.set(item.id, lastUsedOrder.size)
  }
  return { devices: results, lastUsedOrder }
}

/**
 * Parses `xcrun simctl list devices available --json` into available iOS simulators (booted &
 * shut down), marking as recent those that run or have run (see USED_SIMULATOR_MIN_BYTES).
 */
export function parseSimctlDevices(stdout: string): DeviceSummary[] {
  return parseSimctlCatalog(stdout).devices
}

/** Parses `adb devices -l` stdout into online (`state === 'device'`) serials. */
export function parseOnlineAdbSerials(stdout: string): string[] {
  const serials: string[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('List of devices') || line.startsWith('* daemon')) continue
    const parts = line.split(/\s+/)
    const serial = parts[0]
    const state = parts[1]
    if (serial && state === 'device') serials.push(serial)
  }
  return serials
}

/** Parses `adb devices -l` stdout into console ports of emulator serials by state (`offline` / `device`). */
export function parseAdbEmulatorPorts(stdout: string): {
  offline: Set<number>
  online: Set<number>
} {
  const offline = new Set<number>()
  const online = new Set<number>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('List of devices') || line.startsWith('* daemon')) continue
    const parts = line.split(/\s+/)
    const serial = parts[0]
    const state = parts[1]
    const match = serial ? /^emulator-(\d+)$/.exec(serial) : null
    if (!match?.[1]) continue
    const port = Number(match[1])
    if (!Number.isInteger(port)) continue
    if (state === 'offline') offline.add(port)
    else if (state === 'device') online.add(port)
  }
  return { offline, online }
}

/** Parses POSIX `ps` `etime` (`[[dd-]hh:]mm:ss`) into elapsed seconds, or `null` if malformed. */
export function parsePsEtimeSeconds(raw: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(raw.trim())
  if (!match) return null
  const days = match[1] ? Number(match[1]) : 0
  const hours = match[2] ? Number(match[2]) : 0
  const minutes = Number(match[3])
  const seconds = Number(match[4])
  if (
    !Number.isSafeInteger(days) ||
    !Number.isSafeInteger(hours) ||
    !Number.isSafeInteger(minutes) ||
    !Number.isSafeInteger(seconds) ||
    minutes >= 60 ||
    seconds >= 60 ||
    (match[1] !== undefined && hours >= 24)
  ) {
    return null
  }
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds
}

/**
 * Deterministic `-prop` ownership tag passed to every Android emulator launched by this host's
 * `expo-device-hub` (via `EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS`). Stable across runner restarts for
 * the same `stateRoot`, while ensuring external emulators are never matched or terminated.
 */
export function brigadeEmulatorTag(stateRoot: string): string {
  const digest = createHash('sha256').update(stateRoot).digest('hex').slice(0, 12)
  return `brigade.host=${digest}`
}

/** Builds the environment for `expo-device-hub`, stamping Android emulator launches with `emulatorTag`. */
export function buildHubEnv(
  baseEnv: NodeJS.ProcessEnv,
  hubDataDir: string,
  emulatorTag: string,
): NodeJS.ProcessEnv {
  const existing = baseEnv.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS?.trim()
  const hasTag =
    existing !== undefined &&
    existing.split(/\s+/).some((tok, idx, arr) => tok === '-prop' && arr[idx + 1] === emulatorTag)
  const extraArgs = existing
    ? hasTag
      ? existing
      : `${existing} -prop ${emulatorTag}`
    : `-prop ${emulatorTag}`
  return {
    ...baseEnv,
    EXPO_DEVICE_HUB_STATE_DIR: hubDataDir,
    EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: extraArgs,
  }
}

/**
 * Finds PIDs, console ports, and elapsed uptimes of headless (`-no-window`), writable
 * (non-`-read-only`), Brigade-owned (`-prop <ownershipTag>`) Android emulator processes running a
 * specific AVD from `ps -eo pid=,etime=,command=` output. Never matches external emulators,
 * interactive windowed emulators, or read-only secondary instances, and handles SDK paths
 * containing spaces.
 */
export function findHeadlessAvdProcesses(
  psStdout: string,
  avdName: string,
  ownershipTag: string,
): Array<{ pid: number; port: number; elapsedSeconds: number }> {
  if (!ownershipTag) return []
  const matches: Array<{ pid: number; port: number; elapsedSeconds: number }> = []
  for (const rawLine of psStdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const pidEnd = line.search(/\s/)
    if (pidEnd <= 0) continue
    const pid = Number(line.slice(0, pidEnd))
    if (!Number.isInteger(pid) || pid <= 1) continue
    const afterPid = line.slice(pidEnd).trimStart()
    const etimeEnd = afterPid.search(/\s/)
    if (etimeEnd <= 0) continue
    const elapsedSeconds = parsePsEtimeSeconds(afterPid.slice(0, etimeEnd))
    if (elapsedSeconds === null) continue
    const cmd = afterPid.slice(etimeEnd).trim()
    const firstFlag = cmd.search(/\s-/)
    if (firstFlag === -1) continue
    const exe = cmd.slice(0, firstFlag).trim()
    if (!/(?:^|\/)(?:qemu-system-[^\s/]+|emulator)$/.test(exe)) continue
    const tokens = cmd.slice(firstFlag).trim().split(/\s+/)
    if (!tokens.includes('-no-window') || tokens.includes('-read-only')) continue
    if (!tokens.some((tok, idx) => tok === '-prop' && tokens[idx + 1] === ownershipTag)) continue
    const avdIdx = tokens.indexOf('-avd')
    if (avdIdx === -1 || tokens[avdIdx + 1] !== avdName) continue
    const portIdx = tokens.indexOf('-port')
    const port = portIdx !== -1 ? Number(tokens[portIdx + 1]) : Number.NaN
    if (!Number.isInteger(port)) continue
    matches.push({ pid, port, elapsedSeconds })
  }
  return matches
}

const GETPROP_LINE = /^\[(.+?)\]:\s*\[(.*)\]$/

export function parseAdbGetprop(stdout: string): Record<string, string> {
  const props: Record<string, string> = {}
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = GETPROP_LINE.exec(rawLine.trim())
    if (!match?.[1]) continue
    props[match[1]] = match[2] ?? ''
  }
  return props
}

export function parseEmuAvdName(stdout: string): string | null {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line === 'OK') continue
    if (line === 'KO' || line.startsWith('KO:')) return null
    return line
  }
  return null
}

function formatAndroidRelease(release: string | undefined): string {
  const trimmed = release?.trim()
  if (!trimmed) return 'Android'
  return `Android ${/^\d+$/.test(trimmed) ? `${trimmed}.0` : trimmed}`
}

function physicalAndroidName(props: Record<string, string>, serial: string): string {
  const model = props['ro.product.model']?.trim()
  if (!model) return serial
  const manufacturer = props['ro.product.manufacturer']?.trim()
  if (!manufacturer || model.toLowerCase().startsWith(manufacturer.toLowerCase())) return model
  return `${manufacturer} ${model}`
}

function iosFormFactorRank(device: DeviceSummary): number {
  if (device.platform !== 'ios') return 0
  if (/\biPhone\b/i.test(device.name)) return 0
  if (/\biPad\b/i.test(device.name)) return 1
  return 2
}

/**
 * Sorts discovered devices: booted first, then hub-returned (last-used) order, then iPhones
 * before iPads, then newest OS version, then name.
 */
export function sortDevices(
  devices: readonly DeviceSummary[],
  hubOrder?: ReadonlyMap<string, number>,
): DeviceSummary[] {
  return [...devices].sort((a, b) => {
    if (a.booted !== b.booted) return a.booted ? -1 : 1
    const aRank = hubOrder?.get(a.id) ?? Number.POSITIVE_INFINITY
    const bRank = hubOrder?.get(b.id) ?? Number.POSITIVE_INFINITY
    if (aRank !== bRank) return aRank - bRank
    const aForm = iosFormFactorRank(a)
    const bForm = iosFormFactorRank(b)
    if (aForm !== bForm) return aForm - bForm
    const ver = b.version.localeCompare(a.version, undefined, { numeric: true })
    return ver !== 0 ? ver : a.name.localeCompare(b.name, undefined, { numeric: true })
  })
}

/** Lines of the device hub's stderr the runner's log takes, per minute; past that, one notice. */
export const HUB_STDERR_LINES_PER_MINUTE = 30
const HUB_STDERR_MAX_CHARS = 500
/** A line that may carry a secret the runner cannot recognise as one: left out of the log. */
const HUB_SECRET_WORDS = /token|credential|password|secret|authori[sz]ation|bearer|api[-_ ]?key/i

/**
 * A line of expo-device-hub's stderr as the runner's log may show it (errors such as
 * "[hid] Input setup failed" would be lost otherwise), or undefined to leave it out. The hub's
 * session token and its TURN credentials never reach the log: a line holding one of the secrets
 * given, or naming a token, a credential, a password…, is left out whole, and a TURN URL's
 * user info is masked.
 */
export function hubStderrLine(
  line: string,
  secrets: Array<string | undefined>,
): string | undefined {
  const text = line.trim()
  if (!text) return undefined
  if (HUB_TOKEN_PATTERN.test(text) || HUB_SECRET_WORDS.test(text)) return undefined
  for (const secret of secrets) {
    // A value this short (a 1-character username) would leave out lines that hold no secret.
    if (!secret || secret.length < 4) continue
    if (text.includes(secret)) return undefined
  }
  const safe = text.replace(/turns?:[^\s,]*@/gi, 'turn:[redacted]@')
  return safe.length > HUB_STDERR_MAX_CHARS ? `${safe.slice(0, HUB_STDERR_MAX_CHARS)} [cut]` : safe
}

/**
 * Logs expo-device-hub's stderr lines through hubStderrLine, at most
 * HUB_STDERR_LINES_PER_MINUTE a minute, so a hub stuck in a loop does not flood the runner's log.
 */
export function hubStderrLogger(
  secrets: () => Array<string | undefined>,
  log: (line: string) => void = (line) => console.warn(line),
  now: () => number = Date.now,
): (line: string) => void {
  let windowStart = now()
  let count = 0
  let dropped = 0
  return (line) => {
    const safe = hubStderrLine(line, secrets())
    if (safe === undefined) return
    const at = now()
    if (at - windowStart >= 60_000) {
      if (dropped) log(`[device-hub] ${dropped} more stderr lines not logged`)
      windowStart = at
      count = 0
      dropped = 0
    }
    if (count >= HUB_STDERR_LINES_PER_MINUTE) {
      dropped += 1
      return
    }
    count += 1
    log(`[device-hub] ${safe}`)
  }
}

export function buildHubArgs(options: {
  entryPath: string
  port: number
  os: NodeJS.Platform
  turn?: DeviceTurnConfig
}): string[] {
  const stunUrls = options.turn?.stunUrls.length ? options.turn.stunUrls : [DEFAULT_STUN_URL]
  const args = [
    options.entryPath,
    '--port',
    String(options.port),
    '--host',
    '127.0.0.1',
    '--require-token',
    '--hide-sidebar',
    '--hide-boot-device',
    '--transport',
    'webrtc',
    '--webrtc-codec',
    'h264',
    '--stun-url',
    stunUrls.join(','),
  ]
  if (options.turn?.turnUrls?.length && options.turn.turnUsername && options.turn.turnCredential) {
    args.push(
      '--turn-url',
      options.turn.turnUrls.join(','),
      '--turn-username',
      options.turn.turnUsername,
      '--turn-credential',
      options.turn.turnCredential,
    )
  }
  if (options.os !== 'darwin') {
    args.push('--platform', 'android')
  }
  return args
}

export type LocalDeviceHostOptions = {
  readonly frozenAvdMinAgeSeconds?: number
  readonly frozenAvdConfirmProbes?: number
  readonly frozenAvdConfirmIntervalMs?: number
}

export class LocalDeviceHost {
  private toolchain: DeviceToolchain | undefined
  private hub: RunningHub | undefined
  private hubStarting: Promise<RunningHub> | undefined
  private daemon: AgentDaemonEndpoint | undefined
  private daemonStarting: Promise<AgentDaemonEndpoint> | undefined
  /** Per-hub tracking of serve-sim helpers already attached (and in-flight attaches) so offers/input skip redundant starts. */
  private readonly iosHelpers = new WeakMap<
    RunningHub,
    { attached: Set<string>; attaching: Map<string, Promise<void>> }
  >()
  /** In-flight device boots keyed by platform + AVD name (or id), preventing concurrent boots of the same device from colliding or reaping each other. */
  private readonly bootingDevices = new Map<string, Promise<string>>()
  private readonly emulatorTag: string
  private readonly frozenAvdMinAgeSeconds: number
  private readonly frozenAvdConfirmProbes: number
  private readonly frozenAvdConfirmIntervalMs: number
  readonly peers = new PeerRegistry()

  constructor(
    private readonly stateRoot: string,
    private readonly os: NodeJS.Platform = process.platform,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly onPeerExpired?: (peerSessionId: string, reason: string) => void,
    options?: LocalDeviceHostOptions,
  ) {
    this.emulatorTag = brigadeEmulatorTag(stateRoot)
    this.frozenAvdMinAgeSeconds = options?.frozenAvdMinAgeSeconds ?? FROZEN_AVD_MIN_AGE_SECONDS
    this.frozenAvdConfirmProbes = Math.max(
      1,
      options?.frozenAvdConfirmProbes ?? FROZEN_AVD_CONFIRM_PROBES,
    )
    this.frozenAvdConfirmIntervalMs =
      options?.frozenAvdConfirmIntervalMs ?? FROZEN_AVD_CONFIRM_INTERVAL_MS
  }

  private get hubStatePath(): string {
    return join(this.stateRoot, 'hub.json')
  }

  private get hubDataDir(): string {
    return join(this.stateRoot, 'hub')
  }

  private get daemonStateDir(): string {
    return join(this.stateRoot, 'agent-device')
  }

  private get daemonFilePath(): string {
    return join(this.daemonStateDir, 'daemon.json')
  }

  private hostEnv(): NodeJS.ProcessEnv {
    const sdk = detectAndroidSdk(this.env, this.os)
    return buildHostEnv(this.env, sdk.root, this.os)
  }

  /** Reaps orphaned hub and daemon processes left behind by a previous runner crash/update. */
  async reapOrphans(): Promise<void> {
    await this.reapStaleHub()
    await this.stopStaleDaemon()
  }

  private async reapStaleHub(): Promise<void> {
    const raw = await readFile(this.hubStatePath, 'utf8').catch(() => undefined)
    if (!raw) return
    try {
      const record = JSON.parse(raw) as Partial<HubRecord>
      if (
        typeof record.pid === 'number' &&
        record.pid > 1 &&
        typeof record.entryPath === 'string' &&
        isProcessAlive(record.pid)
      ) {
        const cmd = await psCommand(record.pid)
        if (cmd.includes(record.entryPath) || cmd.includes('expo-device-hub')) {
          try {
            process.kill(record.pid, 'SIGTERM')
          } catch {
            // Already exited.
          }
        }
      }
    } catch {
      // Corrupt state file.
    }
    await rm(this.hubStatePath, { force: true }).catch(() => undefined)
  }

  private async stopStaleDaemon(): Promise<void> {
    const raw = await readFile(this.daemonFilePath, 'utf8').catch(() => undefined)
    if (!raw) return
    let pid: number | undefined
    try {
      const record = JSON.parse(raw) as Partial<DaemonRecord>
      if (typeof record.pid === 'number' && record.pid > 1) pid = record.pid
      if (pid !== undefined && !isProcessAlive(pid)) {
        await rm(this.daemonFilePath, { force: true }).catch(() => undefined)
        return
      }
      // Close any Brigade sessions the old daemon still holds before shutting it down so it can
      // stop its XCTest runner cleanly.
      if (typeof record.httpPort === 'number' && typeof record.token === 'string') {
        await this.closeDaemonSessions(`http://127.0.0.1:${record.httpPort}`, record.token)
      }
      // On startup after a crash, `this.toolchain` is not cached yet; resolve an already-installed
      // toolchain without triggering a download so `daemon stop` runs cleanly.
      const toolchain =
        this.toolchain ??
        (await deviceInstallDir()
          .then(({ dir, lockHash }) => installedToolchainIn(dir, lockHash))
          .catch(() => undefined))
      if (toolchain) {
        await run(
          process.execPath,
          [toolchain.agentDeviceEntryPath, 'daemon', 'stop', '--state-dir', this.daemonStateDir],
          { env: { ...this.hostEnv(), AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1' }, timeout: 10_000 },
        ).catch(() => undefined)
      }
      // If the daemon PID is still alive (or the toolchain wasn't available), verify its command
      // line and terminate it directly so crash recovery never leaks an idle-timeout-0 daemon.
      if (pid !== undefined && isProcessAlive(pid)) {
        const cmd = await psCommand(pid)
        if (cmd.includes('agent-device') || cmd.includes(this.daemonStateDir)) {
          try {
            process.kill(pid, 'SIGTERM')
          } catch {
            // Already exited.
          }
          for (let i = 0; i < 10 && isProcessAlive(pid); i++) {
            await sleep(100)
          }
          if (isProcessAlive(pid)) {
            try {
              process.kill(pid, 'SIGKILL')
            } catch {
              // Already exited.
            }
          }
        }
      }
    } catch {
      // Best-effort cleanup.
    }
    if (pid === undefined || !isProcessAlive(pid)) {
      await rm(this.daemonFilePath, { force: true }).catch(() => undefined)
    }
  }

  private async closeDaemonSessions(baseUrl: string, token: string): Promise<void> {
    try {
      const listRes = await fetch(`${baseUrl}/rpc`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'list-sessions',
          method: 'agent_device.command',
          params: { command: 'session_list', positionals: [], flags: {} },
        }),
        signal: AbortSignal.timeout(4_000),
      })
      if (!listRes.ok) return
      const payload = (await listRes.json().catch(() => ({}))) as {
        result?: { sessions?: Array<{ name?: string; session?: string }> }
      }
      const sessions = (payload.result?.sessions ?? [])
        .map((s) => s.name ?? s.session)
        .filter((s): s is string => typeof s === 'string' && s.startsWith('brigade-'))
      for (const session of sessions) {
        await fetch(`${baseUrl}/rpc`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: `close-${session}`,
            method: 'agent_device.command',
            params: { command: 'close', session, positionals: [], flags: {} },
          }),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined)
      }
    } catch {
      // Best-effort cleanup before daemon stop.
    }
  }

  /** Whether the emulator takes `-camera-* imagefile:`, which the hub passes it; per emulator revision. */
  private cameraImageByRevision = new Map<string, boolean>()

  private async emulatorTakesCameraImage(
    sdkRoot: string,
    env: NodeJS.ProcessEnv,
  ): Promise<boolean> {
    let revision = ''
    try {
      revision = await readFile(join(sdkRoot, 'emulator', 'source.properties'), 'utf8')
    } catch {
      // No revision to key it by: asked each time.
    }
    const known = revision ? this.cameraImageByRevision.get(revision) : undefined
    if (known !== undefined) return known
    let takes: boolean
    try {
      const { stdout, stderr } = await run('emulator', ['-help-camera-back'], {
        env,
        timeout: 10_000,
      })
      takes = /imagefile:/.test(`${stdout}\n${stderr}`)
    } catch {
      // Could not ask: let the boot say what is wrong rather than hide the platform.
      return true
    }
    if (revision) this.cameraImageByRevision.set(revision, takes)
    return takes
  }

  async platformAvailability(): Promise<DevicePlatformAvailability[]> {
    const hostEnv = this.hostEnv()
    const ios: DevicePlatformAvailability =
      this.os !== 'darwin'
        ? { platform: 'ios', available: false, reason: 'iOS Simulators require macOS with Xcode.' }
        : (await isCommandOnPath('xcrun', hostEnv))
          ? { platform: 'ios', available: true }
          : {
              platform: 'ios',
              available: false,
              reason: 'Xcode command line tools were not found.',
            }

    const sdk = detectAndroidSdk(this.env, this.os)
    const android: DevicePlatformAvailability = !sdk.root
      ? {
          platform: 'android',
          available: false,
          reason: 'Android SDK was not found. Install it with Android Studio or set ANDROID_HOME.',
        }
      : !sdk.adb
        ? {
            platform: 'android',
            available: false,
            reason: `Android SDK Platform-Tools are missing from ${sdk.root}.`,
          }
        : !sdk.avdmanager
          ? {
              platform: 'android',
              available: false,
              reason: ANDROID_CMDLINE_TOOLS_MISSING(sdk.root),
            }
          : sdk.emulator && !(await this.emulatorTakesCameraImage(sdk.root, hostEnv))
            ? {
                platform: 'android',
                available: false,
                reason: ANDROID_EMULATOR_TOO_OLD(sdk.root),
              }
            : { platform: 'android', available: true }

    return [ios, android]
  }

  async ensureToolchain(): Promise<DeviceToolchain> {
    this.toolchain ??= await ensureDeviceToolchain()
    return this.toolchain
  }

  /** The latest TURN credentials a viewer brought, in memory only: a hub started without any uses them. */
  private lastTurn?: DeviceTurnConfig

  /**
   * Ensures expo-device-hub is running in WebRTC mode. Never restarts while another live viewer is
   * actively streaming (a second viewer's fresh per-request TURN credentials do not require
   * restarting the hub). Stale/detached peers are pruned before checking the live viewer count.
   */
  async ensureHub(turn?: DeviceTurnConfig): Promise<RunningHub> {
    if (hasTurnCredentials(turn)) this.lastTurn = turn
    if (this.hub && this.hub.child.exitCode === null) {
      const expired = this.peers.prune()
      for (const peer of expired) {
        void this.closePeerOnHub(this.hub, peer).catch(() => undefined)
        this.onPeerExpired?.(peer.peerSessionId, 'Viewer heartbeat timed out')
      }
      const restart = shouldRestartHub({
        runningHasTurn: this.hub.hasTurn,
        runningExpiresAt: this.hub.turnExpiresAt,
        incomingTurn: turn,
        activePeerCount: this.peers.liveCount(),
      })
      if (!restart) return this.hub
      await this.stopHub()
    }
    if (this.hubStarting) return this.hubStarting
    // Started by a call without TURN (the agent's device_open, an input channel), the hub takes the
    // last credentials still valid, so the next viewer's offer does not restart it for want of them.
    const usable =
      turn ??
      (this.lastTurn &&
      (this.lastTurn.expiresAt === undefined ||
        Date.now() + TURN_REFRESH_BUFFER_MS < this.lastTurn.expiresAt)
        ? this.lastTurn
        : undefined)
    this.hubStarting = this.spawnHub(usable).finally(() => {
      this.hubStarting = undefined
    })
    return this.hubStarting
  }

  private async spawnHub(turn?: DeviceTurnConfig): Promise<RunningHub> {
    await this.reapStaleHub()
    const toolchain = await this.ensureToolchain()
    await mkdir(this.hubDataDir, { recursive: true, mode: 0o700 })
    const port = await reserveLoopbackPort()
    const origin = `http://127.0.0.1:${port}`
    const env = buildHubEnv(this.hostEnv(), this.hubDataDir, this.emulatorTag)
    const args = buildHubArgs({ entryPath: toolchain.hubEntryPath, port, os: this.os, turn })
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      detached: false,
    })

    let resolveToken!: (token: string) => void
    let rejectToken!: (error: Error) => void
    const tokenPromise = new Promise<string>((resolve, reject) => {
      resolveToken = resolve
      rejectToken = reject
    })
    let tokenFound = false
    let hubToken: string | undefined
    const onLine = (line: string) => {
      const match = HUB_TOKEN_PATTERN.exec(line)
      if (match?.[1] && !tokenFound) {
        tokenFound = true
        hubToken = match[1]
        resolveToken(match[1])
      }
    }
    // Its errors ("[hid] Input setup failed…") go to the runner's log, without its secrets.
    const logStderr = hubStderrLogger(() => [hubToken, turn?.turnUsername, turn?.turnCredential])
    if (child.stdout) createInterface({ input: child.stdout }).on('line', onLine)
    if (child.stderr)
      createInterface({ input: child.stderr }).on('line', (line) => {
        onLine(line)
        logStderr(line)
      })

    child.once('exit', (code) => {
      if (this.hub?.child === child) {
        this.hub = undefined
        this.peers.clear()
      }
      if (!tokenFound) rejectToken(new Error(`expo-device-hub exited before ready (code ${code})`))
    })
    child.once('error', (error) => {
      if (!tokenFound) rejectToken(error)
    })

    try {
      const deadline = Date.now() + HUB_READY_TIMEOUT_MS
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(2_000) })
          if (res.ok) break
        } catch {
          // Not listening yet.
        }
        if (child.exitCode !== null)
          throw new Error(`expo-device-hub exited while starting (code ${child.exitCode})`)
        await sleep(HUB_READY_POLL_MS)
      }
      const token = await Promise.race([
        tokenPromise,
        sleep(HUB_READY_TIMEOUT_MS).then(() => {
          throw new Error('expo-device-hub did not print a session token in time')
        }),
      ])
      const running: RunningHub = {
        child,
        origin,
        token,
        port,
        hasTurn: hasTurnCredentials(turn),
        ...(turn?.expiresAt ? { turnExpiresAt: turn.expiresAt } : {}),
      }
      this.hub = running
      if (child.pid) {
        await writeJsonAtomically(this.hubStatePath, {
          pid: child.pid,
          port,
          entryPath: toolchain.hubEntryPath,
        } satisfies HubRecord)
      }
      return running
    } catch (error) {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore.
      }
      throw error
    }
  }

  async ensureAgentDaemon(): Promise<AgentDaemonEndpoint> {
    if (this.daemon) {
      if (await this.daemonHealthy(this.daemon.baseUrl)) return this.daemon
      this.daemon = undefined
    }
    if (this.daemonStarting) return this.daemonStarting
    this.daemonStarting = this.startAgentDaemon().finally(() => {
      this.daemonStarting = undefined
    })
    return this.daemonStarting
  }

  private async daemonHealthy(baseUrl: string): Promise<boolean> {
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2_000) })
      return res.ok
    } catch {
      return false
    }
  }

  private async readDaemonRecord(): Promise<DaemonRecord | undefined> {
    const raw = await readFile(this.daemonFilePath, 'utf8').catch(() => undefined)
    if (!raw) return undefined
    try {
      const parsed = JSON.parse(raw) as Partial<DaemonRecord>
      if (typeof parsed.httpPort === 'number' && typeof parsed.token === 'string') {
        return { httpPort: parsed.httpPort, token: parsed.token, pid: parsed.pid }
      }
    } catch {
      // Ignore corrupt file.
    }
    return undefined
  }

  private async startAgentDaemon(): Promise<AgentDaemonEndpoint> {
    const toolchain = await this.ensureToolchain()
    await mkdir(this.daemonStateDir, { recursive: true, mode: 0o700 })
    const existing = await this.readDaemonRecord()
    if (existing) {
      const baseUrl = `http://127.0.0.1:${existing.httpPort}`
      if (await this.daemonHealthy(baseUrl)) {
        this.daemon = { baseUrl, token: existing.token }
        return this.daemon
      }
      await rm(this.daemonFilePath, { force: true }).catch(() => undefined)
    }

    const env: NodeJS.ProcessEnv = {
      ...this.hostEnv(),
      AGENT_DEVICE_STATE_DIR: this.daemonStateDir,
      AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
      AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
      AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1',
    }
    // `devices --json` is the lightest command that starts and registers the daemon.
    await run(process.execPath, [toolchain.agentDeviceEntryPath, 'devices', '--json'], {
      env,
      timeout: DAEMON_READY_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    }).catch((error: { stderr?: string; message?: string }) => {
      throw new Error(
        `agent-device daemon failed to start: ${error.stderr?.trim() || error.message || String(error)}`,
      )
    })

    const deadline = Date.now() + DAEMON_READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      const rec = await this.readDaemonRecord()
      if (rec) {
        const baseUrl = `http://127.0.0.1:${rec.httpPort}`
        if (await this.daemonHealthy(baseUrl)) {
          this.daemon = { baseUrl, token: rec.token }
          return this.daemon
        }
      }
      await sleep(100)
    }
    throw new Error('agent-device daemon did not become ready in time')
  }

  /** Releases a stale agent-device session on the local daemon (idempotent if already closed). */
  async releaseAgentSession(session: string): Promise<void> {
    const endpoint = this.daemon
    if (!endpoint) return
    try {
      await fetch(`${endpoint.baseUrl}/rpc`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${endpoint.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: session,
          method: 'agent_device.command',
          params: { command: 'close', session, positionals: [], flags: {} },
        }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      // Best-effort cleanup.
    }
  }

  private async hubFetch(
    hub: RunningHub,
    path: string,
    init: RequestInit = {},
    timeoutMs = 15_000,
  ): Promise<Response> {
    const response = await fetch(`${hub.origin}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${hub.token}`,
        ...(init.body && typeof init.body === 'string'
          ? { 'content-type': 'application/json' }
          : {}),
        ...init.headers,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    return response
  }

  private async listIosSimulators(env: NodeJS.ProcessEnv): Promise<{
    devices: DeviceSummary[]
    lastUsedOrder: Map<string, number>
    failed?: boolean
    error?: string
  }> {
    try {
      const simctl = await run('xcrun', ['simctl', 'list', 'devices', 'available', '--json'], {
        env,
        timeout: IOS_LIST_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
      })
      return parseSimctlCatalog(simctl.stdout)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        devices: [],
        lastUsedOrder: new Map(),
        failed: true,
        error: `Could not list iOS simulators: ${reason}`,
      }
    }
  }

  private async probeAndroidSerial(
    serial: string,
    env: NodeJS.ProcessEnv,
  ): Promise<{ device?: DeviceSummary; error?: string }> {
    const looksLikeEmulator = serial.startsWith('emulator-')
    const getpropPromise = run('adb', ['-s', serial, 'shell', 'getprop'], {
      env,
      timeout: ANDROID_PROBE_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    })
    const avdPromise = looksLikeEmulator
      ? run('adb', ['-s', serial, 'emu', 'avd', 'name'], {
          env,
          timeout: ANDROID_PROBE_TIMEOUT_MS,
        }).catch(() => undefined)
      : undefined
    let props: Record<string, string>
    try {
      const { stdout } = await getpropPromise
      props = parseAdbGetprop(stdout)
    } catch {
      return { error: `Android device ${serial} did not respond in time.` }
    }
    const isEmulator =
      looksLikeEmulator || props['ro.kernel.qemu'] === '1' || props['ro.boot.qemu'] === '1'
    let avdName: string | null = null
    if (isEmulator) {
      const avdOut =
        avdPromise !== undefined
          ? await avdPromise
          : await run('adb', ['-s', serial, 'emu', 'avd', 'name'], {
              env,
              timeout: ANDROID_PROBE_TIMEOUT_MS,
            }).catch(() => undefined)
      avdName = avdOut ? parseEmuAvdName(avdOut.stdout) : null
    }
    return {
      device: {
        id: serial,
        name: isEmulator ? (avdName ?? serial) : physicalAndroidName(props, serial),
        platform: 'android',
        version: formatAndroidRelease(props['ro.build.version.release']),
        booted: true,
        physical: !isEmulator,
        recent: true,
      },
    }
  }

  private async listAndroidDevices(
    env: NodeJS.ProcessEnv,
    sdk: ReturnType<typeof detectAndroidSdk>,
  ): Promise<{
    devices: DeviceSummary[]
    failed?: boolean
    unresponsiveIds?: string[]
    errors: string[]
  }> {
    const errors: string[] = []
    const [adbResult, avdsResult] = await Promise.all([
      run('adb', ['devices', '-l'], { env, timeout: ADB_LIST_TIMEOUT_MS }).then(
        (res) => ({ ok: true as const, stdout: res.stdout }),
        (error: unknown) => ({
          ok: false as const,
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
      sdk.root && sdk.emulator
        ? run('emulator', ['-list-avds'], { env, timeout: AVD_LIST_TIMEOUT_MS }).then(
            (res) => ({ ok: true as const, stdout: res.stdout }),
            (error: unknown) => ({
              ok: false as const,
              error: error instanceof Error ? error.message : String(error),
            }),
          )
        : Promise.resolve({ ok: true as const, stdout: '' }),
    ])

    const devices: DeviceSummary[] = []
    const unresponsiveIds: string[] = []
    let failed = false
    if (!adbResult.ok) {
      failed = true
      errors.push(`Could not list Android devices: ${adbResult.error}`)
    } else {
      const online = parseOnlineAdbSerials(adbResult.stdout)
      const probed = await Promise.all(
        online.map(async (serial) => ({
          serial,
          ...(await this.probeAndroidSerial(serial, env)),
        })),
      )
      for (const entry of probed) {
        if (entry.device) devices.push(entry.device)
        else unresponsiveIds.push(entry.serial)
        if (entry.error) errors.push(entry.error)
      }
    }

    if (!avdsResult.ok) {
      errors.push(`Could not list Android AVDs: ${avdsResult.error}`)
    } else {
      for (const name of avdsResult.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)) {
        if (!devices.some((d) => d.platform === 'android' && d.name === name)) {
          devices.push({
            id: name,
            name,
            platform: 'android',
            version: 'Android',
            booted: false,
            physical: false,
            recent: true,
          })
        }
      }
    }

    return {
      devices,
      ...(failed ? { failed: true } : {}),
      ...(unresponsiveIds.length ? { unresponsiveIds } : {}),
      errors,
    }
  }

  /**
   * Discovers devices directly via `simctl` and bounded `adb` / `emulator` calls rather than
   * through `expo-device-hub`'s `/api/devices`, so iOS and Android never block each other, a frozen
   * emulator times out in seconds without stalling other devices, and listing/restoring never
   * spawns the streaming hub prematurely without TURN credentials.
   */
  async listDevices(platform?: DevicePlatform): Promise<{
    platforms: DevicePlatformAvailability[]
    devices: DeviceSummary[]
    detail?: string
    failedPlatforms?: DevicePlatform[]
    unresponsiveIds?: string[]
  }> {
    const allPlatforms = await this.platformAvailability()
    const platforms = platform ? allPlatforms.filter((p) => p.platform === platform) : allPlatforms
    if (!platforms.some((p) => p.available)) {
      return {
        platforms,
        devices: [],
        detail: platforms
          .map((p) => p.reason)
          .filter(Boolean)
          .join(' '),
      }
    }
    const env = this.hostEnv()
    const wantIos =
      (!platform || platform === 'ios') &&
      this.os === 'darwin' &&
      platforms.some((p) => p.platform === 'ios' && p.available)
    const sdk = detectAndroidSdk(this.env, this.os)
    const wantAndroid =
      (!platform || platform === 'android') &&
      platforms.some((p) => p.platform === 'android' && p.available)

    const [ios, android] = await Promise.all([
      wantIos ? this.listIosSimulators(env) : Promise.resolve(undefined),
      wantAndroid ? this.listAndroidDevices(env, sdk) : Promise.resolve(undefined),
    ])

    const devices: DeviceSummary[] = [...(ios?.devices ?? []), ...(android?.devices ?? [])]
    const errors: string[] = []
    const failedPlatforms: DevicePlatform[] = []
    if (ios?.failed) failedPlatforms.push('ios')
    if (ios?.error) errors.push(ios.error)
    if (android?.failed) failedPlatforms.push('android')
    if (android?.errors.length) errors.push(...android.errors)

    const sorted = sortDevices(devices, ios?.lastUsedOrder)
    const detail = errors.join('\n') || undefined
    return {
      platforms,
      devices: sorted,
      ...(detail ? { detail } : {}),
      ...(failedPlatforms.length ? { failedPlatforms } : {}),
      ...(android?.unresponsiveIds?.length ? { unresponsiveIds: android.unresponsiveIds } : {}),
    }
  }

  /**
   * Stops a frozen Brigade-owned headless (`-no-window`), writable emulator process holding
   * `avdName`'s lock so a fresh boot can succeed. Only touches processes that:
   *  1. Carry this host's `-prop brigade.host=<digest>` ownership tag (external processes are
   *     always preserved),
   *  2. Have been running at least `frozenAvdMinAgeSeconds` (past a normal cold boot), and
   *  3. Remain offline or unresponsive to `adb shell true` across `frozenAvdConfirmProbes`
   *     consecutive probes (so a transient ADB disconnect or guest reboot never kills a healthy
   *     emulator).
   * Never unlinks AVD lock files directly: once the dead PID is gone, AOSP's filelock
   * implementation reclaims stale locks atomically on the next launch.
   */
  private async reapFrozenAvd(avdName: string, env: NodeJS.ProcessEnv): Promise<boolean> {
    if (this.os === 'win32') return false
    const psOut = await run('ps', ['-eo', 'pid=,etime=,command='], {
      timeout: 5_000,
      maxBuffer: 4 * 1024 * 1024,
    }).catch(() => ({ stdout: '' }))
    let suspects = findHeadlessAvdProcesses(psOut.stdout, avdName, this.emulatorTag).filter(
      (proc) => proc.elapsedSeconds >= this.frozenAvdMinAgeSeconds,
    )
    if (suspects.length === 0) return false

    for (let attempt = 0; attempt < this.frozenAvdConfirmProbes; attempt++) {
      if (attempt > 0 && this.frozenAvdConfirmIntervalMs > 0) {
        await sleep(this.frozenAvdConfirmIntervalMs)
      }
      const adbOut = await run('adb', ['devices', '-l'], {
        env,
        timeout: ADB_LIST_TIMEOUT_MS,
      }).catch(() => ({ stdout: '' }))
      const { offline, online } = parseAdbEmulatorPorts(adbOut.stdout)
      const stillFrozen: typeof suspects = []
      for (const proc of suspects) {
        if (!isProcessAlive(proc.pid)) continue
        if (offline.has(proc.port)) {
          stillFrozen.push(proc)
          continue
        }
        if (online.has(proc.port)) {
          const responsive = await run('adb', ['-s', `emulator-${proc.port}`, 'shell', 'true'], {
            env,
            timeout: 3_000,
          }).then(
            () => true,
            () => false,
          )
          if (!responsive) stillFrozen.push(proc)
        }
      }
      suspects = stillFrozen
      if (suspects.length === 0) return false
    }

    const frozen = suspects
    for (const { pid } of frozen) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // Already exited or not owned by this user.
      }
    }
    for (let i = 0; i < 20 && frozen.some(({ pid }) => isProcessAlive(pid)); i++) {
      await sleep(100)
    }
    for (const { pid } of frozen) {
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already exited or not owned by this user.
        }
      }
    }
    for (let i = 0; i < 10 && frozen.some(({ pid }) => isProcessAlive(pid)); i++) {
      await sleep(100)
    }
    const reaped = frozen.filter(({ pid }) => !isProcessAlive(pid))
    if (reaped.length === 0) return false
    const reapedPorts = new Set(reaped.map((p) => p.port))
    for (let i = 0; i < 15; i++) {
      const check = await run('adb', ['devices', '-l'], { env, timeout: 3_000 }).catch(() => ({
        stdout: '',
      }))
      const ports = parseAdbEmulatorPorts(check.stdout)
      if (![...reapedPorts].some((p) => ports.offline.has(p) || ports.online.has(p))) break
      await sleep(200)
    }
    return true
  }

  async bootDevice(device: DeviceSummary, turn?: DeviceTurnConfig): Promise<string> {
    const key =
      device.platform === 'android' && !device.physical
        ? `android:${device.name}`
        : `${device.platform}:${device.id}`
    const inflight = this.bootingDevices.get(key)
    if (inflight) return inflight
    const task = this.bootDeviceOnce(device, turn).finally(() => {
      if (this.bootingDevices.get(key) === task) this.bootingDevices.delete(key)
    })
    this.bootingDevices.set(key, task)
    return task
  }

  private async bootDeviceOnce(device: DeviceSummary, turn?: DeviceTurnConfig): Promise<string> {
    const hub = await this.ensureHub(turn)
    const requestBoot = async () => {
      const res = await this.hubFetch(
        hub,
        '/api/devices/boot',
        {
          method: 'POST',
          body: JSON.stringify({ platform: device.platform, id: device.id, name: device.name }),
        },
        BOOT_TIMEOUT_MS,
      )
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        id?: string
        serial?: string
        error?: string
      }
      return { res, body }
    }
    let { res, body } = await requestBoot()
    if (!res.ok || !body.ok) {
      // A frozen headless emulator for the same AVD holds its lock and makes a second boot exit 1:
      // reap the confirmed offline/unresponsive headless process and retry once.
      if (device.platform === 'android' && !device.physical) {
        const reaped = await this.reapFrozenAvd(device.name, this.hostEnv())
        if (reaped) {
          ;({ res, body } = await requestBoot())
        }
      }
    }
    if (!res.ok || !body.ok) {
      // Fallback for never-booted iOS simulators that serve-sim hadn't indexed yet.
      if (device.platform === 'ios' && this.os === 'darwin') {
        await run('xcrun', ['simctl', 'boot', device.id], {
          env: this.hostEnv(),
          timeout: 60_000,
        }).catch((err: { stderr?: string; message?: string }) => {
          const text = `${err.stderr ?? ''} ${err.message ?? ''}`
          if (!/current state:\s*Booted/i.test(text)) throw err
        })
        await run('xcrun', ['simctl', 'bootstatus', device.id, '-b'], {
          env: this.hostEnv(),
          timeout: BOOT_TIMEOUT_MS,
        })
        await this.attachIosStream(hub, device.id)
        return device.id
      }
      throw new Error(body.error ?? `Failed to boot ${device.name} (HTTP ${res.status})`)
    }
    const resolvedId = body.serial ?? body.id ?? device.id
    if (device.platform === 'ios') {
      await this.attachIosStream(hub, resolvedId)
    }
    return resolvedId
  }

  async attachDevice(device: Pick<DeviceSummary, 'id' | 'platform'>, turn?: DeviceTurnConfig) {
    const hub = await this.ensureHub(turn)
    if (device.platform === 'ios') {
      await this.attachIosStream(hub, device.id)
    }
    return hub
  }

  private iosHelperState(hub: RunningHub) {
    let state = this.iosHelpers.get(hub)
    if (!state) {
      state = { attached: new Set(), attaching: new Map() }
      this.iosHelpers.set(hub, state)
    }
    return state
  }

  private async attachIosStream(hub: RunningHub, udid: string): Promise<void> {
    const state = this.iosHelperState(hub)
    if (state.attached.has(udid)) return
    const inflight = state.attaching.get(udid)
    if (inflight) return inflight
    const task = (async () => {
      const res = await this.hubFetch(
        hub,
        '/vendor/serve-sim/grid/api/start',
        { method: 'POST', body: JSON.stringify({ udid }) },
        BOOT_TIMEOUT_MS,
      )
      // serve-sim answers 500 when its helper for this simulator is already running. Expo's own
      // client ignores this answer too: a helper that truly failed shows up as a stream error.
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        console.warn(
          `[devices] serve-sim helper start for ${udid}: HTTP ${res.status} ${text.slice(0, 200)}`,
        )
      }
      state.attached.add(udid)
    })().finally(() => {
      state.attaching.delete(udid)
    })
    state.attaching.set(udid, task)
    return task
  }

  async shutdownDevice(device: { id: string; platform: DevicePlatform }): Promise<void> {
    const hub = await this.ensureHub()
    if (device.platform === 'ios') {
      this.iosHelpers.get(hub)?.attached.delete(device.id)
    }
    const path =
      device.platform === 'ios' ? '/vendor/serve-sim/grid/api/shutdown' : '/api/devices/shutdown'
    const payload =
      device.platform === 'ios' ? { udid: device.id } : { platform: device.platform, id: device.id }
    const res = await this.hubFetch(
      hub,
      path,
      { method: 'POST', body: JSON.stringify(payload) },
      45_000,
    )
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`Could not shut down device (${res.status}): ${text.slice(0, 200)}`)
    }
  }

  /**
   * The environment commands about devices run with: `base` (the runner's own by default) with
   * the Android SDK's tools on PATH, as the hub has them.
   */
  commandEnv(base: NodeJS.ProcessEnv = this.env): NodeJS.ProcessEnv {
    return buildHostEnv(base, detectAndroidSdk(this.env, this.os).root, this.os)
  }

  /**
   * Whether an app is on a device, by its bundle identifier (iOS) or package name (Android).
   * `signal` stops the command, as the commands below.
   */
  async appInstalled(
    device: { id: string; platform: DevicePlatform },
    app: string,
    signal?: AbortSignal,
  ) {
    if (device.platform === 'ios')
      // Fails for an app the simulator does not have.
      return run('xcrun', ['simctl', 'get_app_container', device.id, app], {
        env: this.hostEnv(),
        timeout: 30_000,
        ...(signal ? { signal } : {}),
      }).then(
        () => true,
        () => false,
      )
    const { stdout } = await run('adb', ['-s', device.id, 'shell', 'pm', 'path', app], {
      env: this.hostEnv(),
      timeout: 30_000,
      ...(signal ? { signal } : {}),
    }).catch(() => ({ stdout: '' }))
    return stdout.includes('package:')
  }

  /** Close an app on the device, when it runs (`simctl terminate`, `am force-stop`). */
  async stopApp(
    device: { id: string; platform: DevicePlatform },
    app: string,
    signal?: AbortSignal,
  ) {
    const [command, args] =
      device.platform === 'ios'
        ? ['xcrun', ['simctl', 'terminate', device.id, app]]
        : ['adb', ['-s', device.id, 'shell', 'am', 'force-stop', app]]
    // simctl fails for an app that does not run: it is closed all the same.
    await run(command, args, {
      env: this.hostEnv(),
      timeout: 30_000,
      ...(signal ? { signal } : {}),
    }).catch((error: unknown) => {
      if (signal?.aborted) throw error
    })
  }

  /** An Android device reaches these ports of this computer at its own localhost (adb reverse). */
  async reversePorts(
    device: { id: string; platform: DevicePlatform },
    ports: number[],
    signal?: AbortSignal,
  ) {
    if (device.platform !== 'android') return
    for (const port of ports) {
      signal?.throwIfAborted()
      await run('adb', ['-s', device.id, 'reverse', `tcp:${port}`, `tcp:${port}`], {
        env: this.hostEnv(),
        timeout: 30_000,
        ...(signal ? { signal } : {}),
      })
    }
  }

  /** Open a link on a device, as tapping it would: the app of its scheme opens it. */
  async openLink(
    device: { id: string; platform: DevicePlatform },
    url: string,
    signal?: AbortSignal,
  ) {
    if (device.platform === 'ios') {
      // On iOS 27 it waits until the person answers "Open in “App”?" (preview-device.ts).
      await run('xcrun', ['simctl', 'openurl', device.id, url], {
        env: this.hostEnv(),
        timeout: 6 * 60_000,
        ...(signal ? { signal } : {}),
      })
      return
    }
    // adb shell runs its words as one line in the device's shell: the link is quoted for it.
    const { stdout } = await run(
      'adb',
      [
        '-s',
        device.id,
        'shell',
        'am',
        'start',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        `'${url.replaceAll("'", "'\\''")}'`,
      ],
      { env: this.hostEnv(), timeout: 60_000, ...(signal ? { signal } : {}) },
    )
    // am says why it could not, on its output, and still exits 0.
    const error = /^Error:.*$/m.exec(stdout)?.[0]
    if (error) throw new Error(`Android could not open the link: ${error}`)
  }

  async screenshot(device: { id: string; platform: DevicePlatform }): Promise<Buffer> {
    const hub = await this.ensureHub()
    const prefix = device.platform === 'ios' ? '/vendor/serve-sim' : '/vendor/serve-emu'
    const res = await this.hubFetch(
      hub,
      `${prefix}/api/screenshot?device=${encodeURIComponent(device.id)}`,
      { method: 'POST' },
      SCREENSHOT_TIMEOUT_MS,
    )
    if (res.ok) return Buffer.from(await res.arrayBuffer())
    if (device.platform === 'ios' && this.os === 'darwin') {
      // Fallback for Xcode 26 runtimes where serve-sim's display-id screenshot flag is rejected.
      const tmp = join(
        this.stateRoot,
        `shot-${Date.now()}-${Math.random().toString(16).slice(2)}.png`,
      )
      try {
        await run('xcrun', ['simctl', 'io', device.id, 'screenshot', '--type=png', tmp], {
          env: this.hostEnv(),
          timeout: SCREENSHOT_TIMEOUT_MS,
        })
        return await readFile(tmp)
      } finally {
        await rm(tmp, { force: true }).catch(() => undefined)
      }
    }
    throw new Error(`Screenshot failed (HTTP ${res.status})`)
  }

  private async closePeerOnHub(
    hub: RunningHub,
    input: { deviceId: string; platform: DevicePlatform; peerSessionId: string },
  ): Promise<void> {
    const path =
      input.platform === 'ios'
        ? `/vendor/serve-sim/helper/${encodeURIComponent(input.deviceId)}/webrtc/close`
        : `/vendor/serve-emu/webrtc/close?device=${encodeURIComponent(input.deviceId)}`
    await this.hubFetch(
      hub,
      path,
      { method: 'POST', body: JSON.stringify({ sessionId: input.peerSessionId }) },
      5_000,
    ).catch(() => undefined)
  }

  heartbeatPeer(peerSessionId: string, now = Date.now()): boolean {
    const result = this.peers.heartbeat(peerSessionId, now)
    if (result.status === 'ok') return true
    if (result.status === 'expired' && this.hub) {
      void this.closePeerOnHub(this.hub, result.peer).catch(() => undefined)
    }
    this.onPeerExpired?.(
      peerSessionId,
      result.status === 'expired'
        ? 'Viewer heartbeat timed out'
        : 'Viewer session expired or closed',
    )
    return false
  }

  async webrtcOffer(input: {
    sessionId?: string
    deviceId: string
    platform: DevicePlatform
    peerSessionId: string
    sdp: string
    turn?: DeviceTurnConfig
  }): Promise<string> {
    if (this.peers.isClosed(input.peerSessionId)) {
      throw new Error('WebRTC peer session was already closed')
    }
    const hub = await this.ensureHub(input.turn)
    if (this.peers.isClosed(input.peerSessionId)) {
      throw new Error('WebRTC peer session was closed while connecting')
    }
    const helperState = input.platform === 'ios' ? this.iosHelperState(hub) : undefined
    const wasAttached = Boolean(helperState?.attached.has(input.deviceId))
    if (input.platform === 'ios' && !wasAttached) {
      await this.attachIosStream(hub, input.deviceId)
    }
    const path =
      input.platform === 'ios'
        ? `/vendor/serve-sim/helper/${encodeURIComponent(input.deviceId)}/webrtc/offer`
        : `/vendor/serve-emu/webrtc/offer?device=${encodeURIComponent(input.deviceId)}`
    const sendOffer = () =>
      this.hubFetch(
        hub,
        path,
        {
          method: 'POST',
          body: JSON.stringify({
            type: 'offer',
            sdp: input.sdp,
            sessionId: input.peerSessionId,
            codec: 'h264',
          }),
        },
        20_000,
      )
    let res = await sendOffer()
    // If the helper was assumed attached on this hub but died independently, re-attach once.
    if (!res.ok && input.platform === 'ios' && wasAttached) {
      helperState?.attached.delete(input.deviceId)
      await this.attachIosStream(hub, input.deviceId)
      res = await sendOffer()
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`WebRTC offer refused (${res.status}): ${text.slice(0, 200)}`)
    }
    const body = (await res.json()) as { type?: string; sdp?: string }
    if (body.type !== 'answer' || typeof body.sdp !== 'string') {
      throw new Error('Device hub returned an invalid WebRTC answer')
    }
    if (
      !this.peers.register({
        peerSessionId: input.peerSessionId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        deviceId: input.deviceId,
        platform: input.platform,
      })
    ) {
      // Close arrived while the offer was in flight: tear down immediately so no phantom peer stays.
      await this.closePeerOnHub(hub, input)
      throw new Error('WebRTC peer session was closed while connecting')
    }
    return body.sdp
  }

  async webrtcClose(input: {
    deviceId: string
    platform: DevicePlatform
    peerSessionId: string
  }): Promise<void> {
    this.peers.markClosed(input.peerSessionId)
    if (!this.hub) return
    await this.closePeerOnHub(this.hub, input)
  }

  async stopHub(): Promise<void> {
    const current = this.hub
    this.hub = undefined
    this.peers.clear()
    if (current) {
      try {
        current.child.kill('SIGTERM')
      } catch {
        // Ignore.
      }
    }
    await rm(this.hubStatePath, { force: true }).catch(() => undefined)
  }

  async stopAll(): Promise<void> {
    await this.stopHub()
    await this.stopStaleDaemon()
    this.daemon = undefined
  }
}
