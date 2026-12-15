// The Brigade runner, as the API's install script sets it up in ~/.brigade: Node.js, the runner
// bundle and its wrapper, bin/brigade-runner, which starts the new runner when it updates
// itself (exit code 75). Brigade.app installs it with that same script, links it with a code
// from the dashboard, and keeps `brigade-runner start` running. The runner keeps updating
// itself as before.
//
// Windows: the API's install.ps1 sets up the same ~/.brigade, with Node.js and Git for Windows
// in folders of their own (bin\node-path.txt names Node). The app starts node itself rather than
// the wrapper (bin\brigade-runner.cmd): with no signals on Windows, it asks the runner to stop
// over the IPC channel between them, and starts it again when it exits 75 (an update).
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { home, logFile } from './settings.js'
import * as workspaces from './workspaces.js'

const run = promisify(execFile)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export type Status =
  /** No runner installed yet, or installed but not linked to a workspace. */
  | { kind: 'notConnected' }
  | { kind: 'installing' }
  | { kind: 'running'; workspace: string }
  /** A runner started elsewhere (a terminal) is running: two would fight over the same computer. */
  | { kind: 'elsewhere' }
  /** The runner stopped and will start again shortly. */
  | { kind: 'restarting'; reason: string }
  | { kind: 'stopped' }
  /** A platform the runner does not run on. */
  | { kind: 'unsupported' }

export function label(status: Status) {
  switch (status.kind) {
    case 'notConnected':
      return 'Not connected to a workspace'
    case 'installing':
      return 'Setting up…'
    // Its workspace shows in the Workspace submenu just below.
    case 'running':
      return '● Running'
    case 'elsewhere':
      return 'Runner already running in a terminal'
    case 'restarting':
      return `Restarting: ${status.reason}`
    case 'stopped':
      return 'Stopped'
    case 'unsupported':
      return 'Teammates run on macOS, Windows and Linux'
  }
}

/** Whether this computer can run teammates. */
export const runnerSupported = (platform = process.platform) =>
  platform === 'darwin' || platform === 'linux' || platform === 'win32'

const WINDOWS = process.platform === 'win32'

/** Exit code of a runner that updated itself: the new one starts at once. */
export const UPDATED = 75

const wrapper = () => join(home(), 'bin', 'brigade-runner')

/** Windows: the Node.js the installer set up, as bin\node-path.txt names it. */
function windowsNode() {
  try {
    return readFileSync(join(home(), 'bin', 'node-path.txt'), 'utf8')
      .split(/\r?\n/)[0]!
      .trim()
  } catch {
    return undefined
  }
}

/** The runner's entry point, run by node on Windows. */
const windowsEntry = () => join(home(), 'runner', 'dist', 'index.js')

/** Whether the runner is installed. */
const installed = () =>
  WINDOWS ? Boolean(windowsNode() && existsSync(windowsEntry())) : existsSync(wrapper())

/** What runs `brigade-runner <args>`: the wrapper, or on Windows node with the runner's entry. */
export function runnerCommand(args: string[], platform = process.platform): [string, string[]] {
  if (platform !== 'win32') return [wrapper(), args]
  return [windowsNode() ?? 'node.exe', [windowsEntry(), ...args]]
}

/** The home of the workspace the runner runs for: its runner.json, runner.pid, state. */
const workspaceHome = () => workspaces.homeOf(workspaces.active())

/** The workspace this computer runs for, from its runner's own config. */
export function workspace(): string | undefined {
  try {
    const config = JSON.parse(readFileSync(join(workspaceHome(), 'runner.json'), 'utf8'))
    return typeof config.workspaceName === 'string' ? config.workspaceName : undefined
  } catch {
    return undefined
  }
}

/** The log, appended to; started over once it passes 5 MB. A file descriptor for a child. */
function openLog() {
  const path = logFile()
  mkdirSync(dirname(path), { recursive: true })
  try {
    if (statSync(path).size > 5_000_000) renameSync(path, `${path}.1`)
  } catch {}
  return openSync(path, 'a')
}

/** Commands the runner starts (git, the harness CLIs) are found where a person's shell finds them. */
export function pathEnv(path = process.env.PATH) {
  const base = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
  return path ? `${base}:${path}` : base
}

/**
 * A command whose output goes to the runner's log, in a process group of its own. On Windows,
 * without a window, and with an IPC channel when `ipc` (the runner itself: see terminate). The
 * PATH stays as Windows gives it, under its own name (Path): the runner finds its own tools.
 */
function start(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  ipc = false,
): ChildProcess {
  const log = openLog()
  try {
    if (WINDOWS)
      return spawn(program, args, {
        env: { ...process.env, ...env },
        stdio: ipc ? ['ignore', log, log, 'ipc'] : ['ignore', log, log],
        // Not detached: a detached process gets no console, and each console program the runner
        // starts would open a window of its own. The runner ends with the app (Node's job object).
        windowsHide: true,
      })
    return spawn(program, args, {
      env: { ...process.env, PATH: pathEnv(), ...env },
      stdio: ['ignore', log, log],
      // A process group (and session) of its own, so stop() reaches node behind the wrapper.
      detached: true,
    })
  } finally {
    closeSync(log)
  }
}

/** Runs a command to its end: its exit code, or an error when it could not start. */
function complete(program: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return new Promise<number | null>((resolve, reject) => {
    let child: ChildProcess
    try {
      child = start(program, args, env)
    } catch (error) {
      return reject(error)
    }
    child.once('error', reject)
    child.once('exit', (code) => resolve(code))
  })
}

/** Exit code of a runner that found another one running from the same home. */
export const ALREADY_RUNNING = 3

async function output(program: string, args: string[]) {
  try {
    return (await run(program, args)).stdout
  } catch (error) {
    // pgrep exits 1 when nothing matches; its output is still the answer.
    return (error as { stdout?: string }).stdout ?? ''
  }
}

/** Windows: whether a process runs, and is node (pids are given out again). */
async function windowsNodeRuns(pid: number) {
  const listed = await output('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'])
  return /^"node\.exe"/im.test(listed)
}

/** A runner this app did not start (one in a terminal) running from this workspace's home: the
 * one holding its runner.pid, as every runner since October writes it (claimRunner). Only this
 * home's: a runner from another home (a dev or test runner with a BRIGADE_HOME of its own) does
 * not fight this one, and taking it for ours left the Mac offline. A pid given out again to
 * something else after a runner was killed is not a runner. */
async function runningElsewhere() {
  let holder: number
  try {
    holder = Number(readFileSync(join(workspaceHome(), 'runner.pid'), 'utf8').trim())
  } catch {
    return false
  }
  if (!Number.isInteger(holder) || holder <= 0 || !alive(holder)) return false
  if (WINDOWS) return windowsNodeRuns(holder)
  const command = await output('ps', ['-o', 'command=', '-p', String(holder)])
  return /\b(node|tsx)\b/.test(command) && /\bstart\b/.test(command)
}

/** The process group of the runner this app started, kept until it exits: a runner left
 * behind when the app was killed is the app's to stop, not "elsewhere". */
const groupFile = () => join(home(), 'desktop-runner.pgid')

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const signalGroup = (group: number, signal: NodeJS.Signals) => {
  try {
    process.kill(-group, signal)
  } catch {}
}

/** The runner node process of a home, as its runner.pid says, when it runs in `group`: the
 * group this app signals. A pid given out again to another process, or a runner not yet
 * written there, is not waited for. */
async function runnerIn(home: string, group: number) {
  let pid: number
  try {
    pid = Number(readFileSync(join(home, 'runner.pid'), 'utf8').trim())
  } catch {
    return undefined
  }
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) return undefined
  const pgid = Number((await output('ps', ['-o', 'pgid=', '-p', String(pid)])).trim())
  return pgid === group ? pid : undefined
}

/** Until a runner's node process has ended, at most until `deadline`: whether it has. */
async function ended(pid: number | undefined, deadline: number) {
  while (pid !== undefined && alive(pid)) {
    if (Date.now() >= deadline) return false
    await sleep(100)
  }
  return true
}

/** Stops a runner group an earlier run of this app left behind. */
async function stopOrphan() {
  let group: number
  try {
    group = Number(readFileSync(groupFile(), 'utf8').trim())
  } catch {
    return
  }
  if (Number.isInteger(group) && group > 1 && WINDOWS) {
    // The runner ends with the app that started it (see start): one left is ended with its tree.
    if (alive(group) && (await windowsNodeRuns(group))) await taskkill(group)
  } else if (Number.isInteger(group) && group > 1) {
    const command = await output('ps', ['-o', 'command=', '-p', String(group)])
    if (command.includes('brigade-runner')) {
      // Node, not only the wrapper: node outlives it while it saves its threads.
      const node = await runnerIn(workspaceHome(), group)
      signalGroup(group, 'SIGTERM')
      const deadline = Date.now() + 60_000
      while (alive(group) && Date.now() < deadline) await sleep(200)
      await ended(node, deadline)
      // Whatever of the group is left (a child that ignores SIGTERM) goes with it.
      signalGroup(group, 'SIGKILL')
      // Its node process removes runner.pid as it exits.
      await sleep(500)
    }
  }
  rmSync(groupFile(), { force: true })
}

/** `home`: the BRIGADE_HOME it runs from. */
type Running = { process: ChildProcess; exited: Promise<number | null>; home: string }

/** Windows: ends a process and all it started. */
const taskkill = (pid: number) =>
  new Promise<void>((resolve) =>
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()),
  )

/** SIGTERM to the whole group (the wrapper and node): the runner freezes a turn in progress and
 * carries on with it after the next start. Killed after a minute. The wrapper, a shell, ends at
 * once on the signal while node is still saving its threads: done once node has ended too, so a
 * runner started next (an update's relaunch, a new link) never finds the old one still there.
 * On Windows, which has no SIGTERM, the same ask goes over the IPC channel, and the end is its
 * process tree's. */
async function terminate(child: Running, graceMs: number) {
  const group = child.process.pid
  if (!group) return
  const deadline = Date.now() + graceMs
  const node = WINDOWS ? undefined : await runnerIn(child.home, group)
  if (WINDOWS) {
    try {
      if (child.process.connected) child.process.send('brigade:stop')
    } catch {}
  } else signalGroup(group, 'SIGTERM')
  const done = await Promise.race([child.exited.then(() => true), sleep(graceMs).then(() => false)])
  if (WINDOWS) {
    if (!done) {
      await taskkill(group)
      await child.exited
    }
    return
  }
  if (!done || !(await ended(node, deadline))) {
    signalGroup(group, 'SIGKILL')
    await child.exited
  }
}

/**
 * Windows: the API's install.ps1, downloaded, then run by Windows PowerShell (on every Windows 10
 * and 11) from a file rather than piped in, which antivirus tools take for an attack.
 */
async function windowsInstaller(api: string): Promise<[string, string[]]> {
  const response = await fetch(`${api}/runner/install.ps1`)
  if (!response.ok) throw new Error(`Could not download the installer (${response.status})`)
  const file = join(tmpdir(), `brigade-install-${process.pid}-${Date.now()}.ps1`)
  // PowerShell 5.1 reads a file without a byte order mark as the system's code page.
  writeFileSync(file, `\ufeff${await response.text()}`)
  const system = process.env.SystemRoot ?? 'C:\\Windows'
  return [
    join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
  ]
}

export type SupervisorOptions = {
  /** Brigade Computer Use.app, given to the runner (macOS). */
  helper?: string
  onChange: (status: Status) => void
  /** How long a stopping runner gets before it is killed. */
  graceMs?: number
  /** The first wait before a failed runner starts again. */
  backoffMs?: number
  /** Whether a runner this app did not start runs here (tests replace it). */
  runningElsewhere?: () => Promise<boolean>
  /** How often it looks again while a runner started elsewhere runs. */
  elsewhereMs?: number
}

export class Supervisor {
  status: Status = { kind: 'stopped' }
  private child: Running | undefined
  private wanted = false
  /** Increments on each start, so an old loop stops when a new one begins. */
  private generation = 0
  /** Starts, stops, links and switches, one at a time: none runs for a workspace another is
   * changing. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: SupervisorOptions) {}

  private set(status: Status) {
    this.status = status
    this.options.onChange(status)
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work)
    this.queue = next.catch(() => {})
    return next
  }

  /** Keeps `brigade-runner start` running until stop(), restarting it when it exits. */
  start() {
    return this.serial(() => this.startNow())
  }

  stop() {
    return this.serial(() => this.stopNow())
  }

  private async startNow() {
    await this.stopNow()
    if (!runnerSupported()) return this.set({ kind: 'unsupported' })
    this.wanted = true
    const generation = ++this.generation
    void this.supervise(generation)
  }

  private current(generation: number) {
    return this.wanted && this.generation === generation
  }

  private async supervise(generation: number) {
    let backoff = this.options.backoffMs ?? 2_000
    const first = backoff
    while (this.current(generation)) {
      const name = installed() ? workspace() : undefined
      if (!name) return this.set({ kind: 'notConnected' })
      await stopOrphan()
      if (!this.current(generation)) return
      // Not for good: once it stops (a terminal closed, an old runner done saving), this one runs.
      if (await (this.options.runningElsewhere ?? runningElsewhere)()) {
        if (!this.current(generation)) return
        if (this.status.kind !== 'elsewhere') this.set({ kind: 'elsewhere' })
        await sleep(this.options.elsewhereMs ?? 5_000)
        continue
      }
      // Checked again just before the spawn, with nothing awaited in between: a stop or a new
      // start meanwhile ends this loop before it starts a runner of its own.
      if (!this.current(generation)) return
      let child: ChildProcess
      const runnerHome = workspaceHome()
      try {
        const [program, args] = runnerCommand(['start'])
        child = start(
          program,
          args,
          {
            BRIGADE_HOME: runnerHome,
            ...(this.options.helper && { BRIGADE_COMPUTER_USE_APP: this.options.helper }),
            // The wrapper says so on macOS and Linux: an update exits 75, for a new start.
            ...(WINDOWS && { BRIGADE_SUPERVISED: '1' }),
          },
          WINDOWS,
        )
      } catch (error) {
        this.set({ kind: 'restarting', reason: (error as Error).message })
        await sleep(backoff)
        continue
      }
      let failure: string | undefined
      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code))
        // It never started (a missing or broken wrapper): no exit follows.
        child.once('error', (error) => {
          failure = error.message
          resolve(null)
        })
      })
      const running: Running = { process: child, exited, home: runnerHome }
      this.child = running
      const started = Date.now()
      if (child.pid) writeFileSync(groupFile(), String(child.pid))
      this.set({ kind: 'running', workspace: name })
      const code = await exited
      // stop() took it: it is stop()'s to end and report.
      if (this.child !== running) return
      this.child = undefined
      rmSync(groupFile(), { force: true })
      if (!this.current(generation)) return
      // Another runner holds this home: looked at again shortly, as above.
      if (code === ALREADY_RUNNING) {
        this.set({ kind: 'elsewhere' })
        await sleep(this.options.elsewhereMs ?? 5_000)
        continue
      }
      // Updated (Windows, where no wrapper runs it again): the new runner, at once.
      if (code === UPDATED) {
        backoff = first
        continue
      }
      // A runner that ran for a while gets a quick restart; one that keeps failing waits longer.
      backoff = Date.now() - started > 60_000 ? first : Math.min(backoff * 2, 60_000)
      const reason = failure ?? (code === null ? 'stopped' : `exited with code ${code}`)
      this.set({ kind: 'restarting', reason })
      await sleep(backoff)
    }
  }

  private async stopNow() {
    this.wanted = false
    const child = this.child
    this.child = undefined
    if (child) {
      await terminate(child, this.options.graceMs ?? 60_000)
      rmSync(groupFile(), { force: true })
    }
    if (!['notConnected', 'elsewhere', 'unsupported'].includes(this.status.kind))
      this.set({ kind: 'stopped' })
  }

  /**
   * Installs the runner with the API's script (Node.js too when needed), links the home of the
   * workspace the link names (`workspaceId`, see workspaces.ts) with a dashboard code, then
   * runs it for that workspace. Resolves with what went wrong, if anything.
   */
  connect(api: string, code: string, workspaceId: string | undefined) {
    return this.serial(async (): Promise<string | undefined> => {
      const { key, created } = workspaces.homeForLink(workspaceId, api)
      await this.stopNow()
      this.set({ kind: 'installing' })
      const target = workspaces.homeOf(key)
      let error: string | undefined
      let installer: string | undefined
      try {
        const [program, args] = WINDOWS
          ? await windowsInstaller(api)
          : ['sh', ['-c', 'curl -fsSL "$1/runner/install.sh" | sh', 'sh', api]]
        if (WINDOWS) installer = args.at(-1)
        const done = await complete(program, args, { BRIGADE_INSTALL_DIR: home() })
        if (done !== 0) error = 'The runner could not be installed. See the logs.'
        else {
          mkdirSync(target, { recursive: true })
          const [runner, linkArgs] = runnerCommand(['link', code, '--api', api])
          const linked = await complete(runner, linkArgs, { BRIGADE_HOME: target })
          if (linked !== 0)
            error =
              'This link code did not work: it may have expired. Get a new one in the dashboard.'
        }
      } catch (failure) {
        error = (failure as Error).message
      }
      if (installer) rmSync(installer, { force: true })
      if (!error) workspaces.setActive(key)
      // A home made for this link and never linked: nothing in it to keep.
      else if (created && !existsSync(join(target, 'runner.json')))
        rmSync(target, { recursive: true, force: true })
      // Linked: run it. Failed: back to whatever this computer was before.
      await this.startNow()
      return error
    })
  }

  /** Runs the runner for another workspace linked here: the current one stops (its turns are
   * saved, and carry on when it runs again), then the other's starts. */
  switch(key: string) {
    return this.serial(async () => {
      await this.stopNow()
      workspaces.setActive(key)
      await this.startNow()
    })
  }
}
