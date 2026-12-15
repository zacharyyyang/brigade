// A mobile app's preview (PreviewRecipe.device, docs/devices.md): once its server (Metro, an
// Expo dev server) answers, the app opens on a simulator in the thread's Device view, in dev
// mode on that server, so what is saved shows there at once. In one step for a person, from
// Preview: a device is opened (booted when it is not), the app is built and installed when the
// device does not have it, and the recipe's link points the app's development build at the
// server. Only on a member's own computer, where simulators run (devices/index.ts).
import { execFile, spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import type {
  DeviceInfo,
  DevicePlatform,
  PreviewDevice,
  PreviewDeviceState,
} from '@brigade/contracts'
import { processGroups } from './process-groups.js'
import { ownGroup, posixShell, stopTree } from './windows.js'

const run = promisify(execFile)

/** How long the install command may build and install the app. */
const INSTALL_MS = Number(process.env.BRIGADE_PREVIEW_INSTALL_MS) || 30 * 60_000
/** How often, while it runs, the device is asked whether the app is there yet. */
const INSTALL_POLL_MS = 5_000
/** How long a stopped install command gets to end before it is killed. */
const STOP_GRACE_MS = 5_000
/** The first use of agent-device on a Mac builds its XCTest runner: a couple of minutes, once. */
const LAUNCHER_FIRST_MS = 5 * 60_000

/** What a preview's device step reaches: the thread's devices (DeviceManager.forPreviews). */
export type PreviewDevices = {
  /** A device for the thread, shown in its Device view: the one it has open that fits, else opened (booted). */
  open(input: {
    sessionId: string
    teammateId: string
    platform: DevicePlatform
    name?: string
    os?: string
    /** The step gave up: nothing is opened for the thread, nor announced, after. */
    signal?: AbortSignal
  }): Promise<DeviceInfo>
  /** Whether the app is on the device. `signal`: the step gave up, and the command is stopped. */
  installed(device: DeviceInfo, app: string, signal?: AbortSignal): Promise<boolean>
  /** Close the app on the device, when it runs. */
  stopApp?(device: DeviceInfo, app: string, signal?: AbortSignal): Promise<void>
  /** An Android device reaches these ports of the computer at its own localhost. */
  reverse(device: DeviceInfo, ports: number[], signal?: AbortSignal): Promise<void>
  /** Open a link on the device as is (`simctl openurl`, `am start`): its app opens it. */
  openLink(device: DeviceInfo, url: string, signal?: AbortSignal): Promise<void>
  /** The thread's `agent-device` launcher for the device, which opens an app's link on iOS. */
  launcher?(sessionId: string, device: DeviceInfo): Promise<string>
  /** The environment for commands about devices: `base` with the Android SDK on PATH. */
  env(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv
}

export type DeviceStep = {
  devices: PreviewDevices
  device: PreviewDevice
  sessionId: string
  teammateId: string
  /** The app's port, ${PORT} in the link, and its other ports: an Android device reaches them all. */
  port: number
  ports: number[]
  /** Where the install command runs, and the preview's environment it gets. */
  dir: string
  env: NodeJS.ProcessEnv
  /** The preview's credentials, as the files the vault released them as: sourced first. */
  envFiles?: string[]
  /** Aborted when the preview stops or another takes its place: the step gives up. */
  signal: AbortSignal
  /** A line in the preview's output. */
  log: (line: string) => void
  /** Where it stands, as it changes. */
  state: (state: PreviewDeviceState) => void
  installMs?: number
  pollMs?: number
}

const DEVICE_KIND = { ios: 'an iOS Simulator', android: 'an Android device' } as const

/** The link that opens the app on the preview's server: ${PORT} is its port. */
export const deviceLink = (device: PreviewDevice, port: number) =>
  device.url.replaceAll('${PORT}', String(port))

/**
 * Open the preview's app on a device: what it comes to, also said through `state` and the
 * preview's output as it goes. Nothing is said once `signal` is aborted.
 */
export async function openOnDevice(step: DeviceStep): Promise<PreviewDeviceState> {
  const { devices, device: spec, signal } = step
  let state: PreviewDeviceState = { platform: spec.platform, status: 'opening' }
  const set = (next: PreviewDeviceState) => {
    state = next
    if (!signal.aborted) step.state(next)
  }
  const log = (line: string) => {
    if (!signal.aborted) step.log(line)
  }
  if (signal.aborted) return state
  set(state)
  try {
    log(`[preview] Opening ${spec.name ?? DEVICE_KIND[spec.platform]} for ${spec.app}`)
    const device = await devices.open({
      sessionId: step.sessionId,
      teammateId: step.teammateId,
      platform: spec.platform,
      ...(spec.name ? { name: spec.name } : {}),
      ...(spec.os ? { os: spec.os } : {}),
      signal,
    })
    signal.throwIfAborted()
    set({ ...state, name: device.name })
    if (!(await devices.installed(device, spec.app, signal))) {
      signal.throwIfAborted()
      if (!spec.install?.trim())
        throw new Error(
          `${spec.app} is not installed on ${device.name}, and the preview has no install command to build it`,
        )
      set({ ...state, status: 'installing' })
      log(`[preview] Installing ${spec.app} on ${device.name}: the first build takes a while`)
      await install(step, device)
      log(`[preview] ${spec.app} is installed on ${device.name}`)
      // The install command may have opened it on an address of its own (`expo run:android`:
      // the computer's LAN address and port 8081, which Metro does not serve). The app, starting,
      // takes that link and drops the preview's, opened right after: it is closed first, so the
      // preview's link starts it.
      if (devices.stopApp) {
        await devices.stopApp(device, spec.app, signal)
        signal.throwIfAborted()
      }
    }
    signal.throwIfAborted()
    if (spec.platform === 'android') {
      await devices.reverse(device, [step.port, ...step.ports], signal)
      signal.throwIfAborted()
    }
    const link = deviceLink(spec, step.port)
    log(`[preview] Opening ${link} on ${device.name}`)
    if (spec.platform === 'ios') await openOnIos(step, device, link)
    else await devices.openLink(device, link, signal)
    signal.throwIfAborted()
    set({ platform: spec.platform, name: device.name, status: 'open' })
    log(`[preview] ${spec.app} runs on ${device.name}: what you save shows there`)
  } catch (error) {
    if (signal.aborted) return state
    const reason = message(error).slice(0, 1000)
    set({ ...state, status: 'failed', reason })
    log(`[preview] The app could not be opened on the device: ${reason}`)
  }
  return state
}

/**
 * Run the install command until the app is on the device. A command that goes on once it is
 * there (expo run:* opening it, waiting on the device) is stopped then: the link opens it.
 */
async function install(step: DeviceStep, device: DeviceInfo) {
  const { devices, device: spec, signal } = step
  const env = devices.env({
    // CocoaPods fails without a UTF-8 locale, which an app started from the Dock may not have.
    LANG: 'en_US.UTF-8',
    ...step.env,
    BRIGADE_DEVICE_ID: device.deviceId,
    BRIGADE_DEVICE_NAME: device.name,
    BRIGADE_DEVICE_PLATFORM: device.platform,
  })
  // The preview's credentials first, as its command has them (a private package's token).
  const script = [
    ...(step.envFiles ?? []).map((file) => `set -a; . ${quote(file)}; set +a`),
    spec.install!,
  ].join('\n')
  const child = spawn(posixShell(), ['-c', script], {
    cwd: step.dir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...ownGroup(),
  })
  processGroups.add(child.pid, `the install of ${step.sessionId}'s preview app`)
  // Its output in the preview's, line by line.
  const decoder = new StringDecoder('utf8')
  let partial = ''
  const take = (chunk: Buffer) => {
    const lines = (partial + decoder.write(chunk)).split('\n')
    partial = lines.pop() ?? ''
    for (const line of lines) step.log(line)
  }
  child.stdout.on('data', take)
  child.stderr.on('data', take)
  let ended = false
  const exited = new Promise<number | null>((done) => {
    child.once('error', () => done(null))
    child.once('close', (code) => done(code))
  }).finally(() => {
    ended = true
    if (partial) step.log(partial)
  })
  const stop = async () => {
    if (ended || !child.pid) return
    await stopTree(child.pid, 'SIGTERM')
    const gone = await Promise.race([
      exited.then(() => true),
      sleep(STOP_GRACE_MS).then(() => false),
    ])
    if (!gone) await stopTree(child.pid, 'SIGKILL')
  }
  const minutes = Math.round((step.installMs ?? INSTALL_MS) / 60_000)
  const deadline = Date.now() + (step.installMs ?? INSTALL_MS)
  const aborted = new Promise<'aborted'>((done) => {
    if (signal.aborted) return done('aborted')
    signal.addEventListener('abort', () => done('aborted'), { once: true })
  })
  try {
    for (;;) {
      const code = await Promise.race([
        exited,
        aborted,
        sleep(step.pollMs ?? INSTALL_POLL_MS).then(() => 'poll' as const),
      ])
      signal.throwIfAborted()
      if (code !== 'poll') {
        if (await devices.installed(device, spec.app, signal)) return
        throw new Error(
          code === null
            ? 'The install command could not start'
            : code === 0
              ? `The install command ended, and ${spec.app} is still not on ${device.name}: check the app's id`
              : `The install command failed (exit code ${code})`,
        )
      }
      if (await devices.installed(device, spec.app, signal)) {
        if (!ended) step.log('[preview] The app is on the device: the install command is stopped')
        return
      }
      if (Date.now() > deadline)
        throw new Error(`The install command did not install ${spec.app} within ${minutes} minutes`)
    }
  } finally {
    await stop()
  }
}

/**
 * iOS asks "Open in “App”?" of a link opened from outside its app. agent-device opens the link
 * in the app and answers that confirmation only: once it read the prompt as the one for this
 * app's link, never an alert of the app's own (a permission prompt), and it gives up on a link
 * iOS never answers (iOS 27's `simctl openurl` waits for the answer). The link goes as
 * `--launch-url`, the one way agent-device 0.21.41 both opens a given link and looks for that
 * prompt: as a positional argument (`open <app> <url>`) it opens it and never looks, and from
 * Metro's address (`--metro-host`) it makes the link itself, from the app's one `exp+` scheme,
 * opening the app on no server at all when the app declares two. Without agent-device, the link
 * is opened as is, and the person taps Open.
 */
async function openOnIos(step: DeviceStep, device: DeviceInfo, link: string) {
  const { devices, device: spec, signal } = step
  const tapOpen = `[preview] If ${device.name} asks whether to open ${spec.app}, tap Open`
  if (devices.launcher) {
    try {
      const launcher = await devices.launcher(step.sessionId, device)
      signal.throwIfAborted()
      const { stdout } = await run(launcher, ['open', spec.app, '--launch-url', link, '--json'], {
        env: devices.env(),
        // Its first use on a Mac builds its XCTest runner, once.
        timeout: LAUNCHER_FIRST_MS,
        signal,
      })
      const unanswered =
        field(stdout, 'launchConfirmationReason') ??
        field(stdout, 'launchConfirmationProbeFailure') ??
        (field(stdout, 'launchConfirmation') === 'unanswered' ? 'not answered' : undefined)
      if (unanswered && !signal.aborted) step.log(`${tapOpen} (${unanswered})`)
      return
    } catch (error) {
      signal.throwIfAborted()
      const { stdout, stderr } = error as { stdout?: string; stderr?: string }
      // A link of another app's scheme: the recipe's link is wrong, and opening it as is would too.
      const other = field(stdout, 'foreignAppBundleId')
      if (other)
        throw new Error(`The link opens ${other}, not ${spec.app}: check the preview's device url`)
      const said = field(stdout, 'message') ?? (stderr?.trim() || message(error))
      step.log(`[preview] agent-device could not open the link (${said.slice(0, 300)})`)
    }
  }
  step.log(tapOpen)
  await devices.openLink(device, link, signal)
}

/** A string field anywhere in agent-device's JSON answer. */
function field(json: string | undefined, key: string): string | undefined {
  let value: unknown
  try {
    value = JSON.parse(json ?? '')
  } catch {
    return undefined
  }
  const seen: unknown[] = [value]
  while (seen.length) {
    const next = seen.pop()
    if (!next || typeof next !== 'object') continue
    for (const [name, inner] of Object.entries(next)) {
      if (name === key && typeof inner === 'string') return inner
      seen.push(inner)
    }
  }
  return undefined
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
