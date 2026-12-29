// Each teammate's browser on a workspace cloud computer: one Chrome per
// teammate, as its Linux user, with its own profile in its home. Its sign-ins
// persist there for all of the teammate's threads. The harness drives it
// through Playwright's MCP server; a person uses the same windows on the
// desktop during takeover.
//
// A Chrome holds half a gigabyte or more even with nothing open, so it runs
// only while it is used: it starts at a turn's first browser tool call (the
// relay waits for it), or when a person opens it, and stops once no turn or
// person used it for a while. Its sign-ins stay in its profile meanwhile. It
// runs in a cgroup of its own (preview-cgroup.ts), where the memory guard sees
// what it holds and stops it before a turn.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromeLog, chromeLogErrors } from './chrome-log.js'
import type { Candidate } from './memory-guard.js'
import { runnerCgroups } from './preview-cgroup.js'
import {
  dropBrowserSocketDir,
  ensureBrowserSocketDir,
  ensureProfileUser,
  profileUser,
  removeProfileUser,
  teammateHome,
  teammateUser,
} from './teammates.js'
import { pagesFile, parsePages } from './thread-pages.js'

const run = promisify(execFile)
const HELPER = '/usr/local/sbin/brigade-teammate'
const PORT_BASE = 20_000

/** A browser no turn or person used for this long is stopped. */
const IDLE_MS = Number(process.env.BRIGADE_BROWSER_IDLE_MS) || 15 * 60_000

const uids = new Map<string, number>()

/** The debugging port of a teammate's browser, from its uid. The helper lets only that uid connect. */
async function portOf(user: string) {
  let uid = uids.get(user)
  if (uid === undefined) {
    const { stdout } = await run('id', ['-u', user], { cwd: '/' })
    uid = Number(stdout.trim())
    uids.set(user, uid)
  }
  return PORT_BASE + uid
}

/** Owner of a Chrome browser on a cloud computer: a teammate's private browser or a shared profile. */
export type BrowserOwner = { id: string; name: string; owner?: 'teammate' | 'profile' }

export const ownerUser = (id: string, owner: 'teammate' | 'profile' = 'teammate') =>
  owner === 'profile' ? profileUser(id) : teammateUser(id)

/** The debugging port a teammate's or shared profile's browser has, running or not. */
export async function browserPort(id: string, kind: 'teammate' | 'profile' = 'teammate') {
  const user = ownerUser(id, kind)
  if (kind === 'profile') await ensureProfileUser(user)
  return portOf(user)
}

/** When each browser was last used, by Linux user (`bt-*` or `bp-*`). */
const lastUsed = new Map<string, number>()

/** The browser is in use now: it is not stopped for a while. */
export function touchBrowser(
  id: string,
  now = Date.now(),
  kind: 'teammate' | 'profile' = 'teammate',
) {
  lastUsed.set(ownerUser(id, kind), now)
}

/** A tool that drives the browser (Playwright MCP's), whatever the harness prefixes it with. */
export const isBrowserTool = (toolName: string) => /(^|[^a-z])browser_[a-z_]+$/.test(toolName)

/** Whether something listens on 127.0.0.1:port, read from /proc (connecting is firewalled). */
async function listening(port: number) {
  return listeningIn(await readFile('/proc/net/tcp', 'utf8').catch(() => ''), port)
}

function listeningIn(table: string, port: number) {
  const local = `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`
  return table.split('\n').some((line) => {
    const cols = line.trim().split(/\s+/)
    return cols[1] === local && cols[3] === '0A' // LISTEN
  })
}

/**
 * Start the teammate's browser if it is not running, optionally opening a
 * window at `url`. Returns its debugging port.
 */
/** What a browser waits for before it starts (a computer putting the old one's profiles back). */
let beforeStart: () => Promise<void> = () => Promise.resolve()
export const startBrowsersAfter = (wait: () => Promise<void>) => {
  beforeStart = wait
}

export async function ensureBrowser(target: BrowserOwner, url?: string) {
  await beforeStart()
  const owner = target.owner ?? 'teammate'
  const user = ownerUser(target.id, owner)
  if (owner === 'profile') await ensureProfileUser(user)
  const port = await portOf(user)
  touchBrowser(target.id, Date.now(), owner)
  // Being stopped: started again once it is gone, not killed with what is left of it.
  await stopping.get(user)
  // The window title tells people on the desktop whose browser this is.
  const fallback = owner === 'profile' ? 'Shared' : 'Teammate'
  const title = `${target.name.replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, 40) || fallback} browser`
  if (url) await helperBrowser(user, [user, String(port), title, url])
  else if (!(await listening(port))) {
    // Several threads may ask at once: one start, or the others would each open a window.
    // The helper returns before Chrome listens: the start lasts until it does.
    let start = starting.get(user)
    if (!start) {
      start = helperBrowser(user, [user, String(port), title])
        .then(() => untilListening(user, port))
        .finally(() => starting.delete(user))
      starting.set(user, start)
    }
    await start
  }
  await untilListening(user, port)
  return port
}

/**
 * How long Chrome may take to listen. A second or two most of the time; on a computer just
 * resumed, its profile still comes back from the snapshot, and on Nov 4 Chrome took longer than
 * the 20 seconds it had then: the thread was told its browser did not start, while it did.
 */
const LISTEN_WAIT_MS = 60_000

/** Once the browser listens on its port; an error with Chrome's reason when it does not. */
async function untilListening(user: string, port: number) {
  for (let i = 0; i < LISTEN_WAIT_MS / 200 && !(await listening(port)); i++)
    await new Promise((r) => setTimeout(r, 200))
  if (!(await listening(port))) {
    const why = await chromeErrors(user)
    throw new Error(`The browser of ${user} did not start${why ? `: ${why}` : ''}`)
  }
}

const starting = new Map<string, Promise<void>>()

/**
 * The helper's `browser`, in the browser's cgroup where the runner has them:
 * a shell that waits on fd 3 until it is in there, then becomes sudo, so the
 * Chrome it starts is in there from the start.
 */
async function helperBrowser(user: string, args: string[]) {
  const cgroup = await runnerCgroups()
    .then((cgroups) => cgroups?.browser(user))
    .catch(() => undefined)
  if (!cgroup) {
    await run('sudo', ['-n', HELPER, 'browser', ...args], { cwd: '/' })
    return
  }
  const child = spawn(
    'sh',
    ['-c', 'read -r _ <&3; exec "$@"', 'sh', 'sudo', '-n', HELPER, 'browser', ...args],
    {
      cwd: '/',
      stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
    },
  )
  let stderr = ''
  child.stderr!.on('data', (chunk) => (stderr += String(chunk)))
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  const gate = child.stdio[3] as NodeJS.WritableStream
  gate.on('error', () => undefined)
  if (child.pid)
    await cgroup.attach(child.pid).catch((error: unknown) => {
      console.warn(`the browser of ${user} runs outside its cgroup: ${String(error)}`)
    })
  gate.end('\n')
  const code = await exited
  if (code !== 0) throw new Error(stderr.trim() || `The browser helper exited with ${code}`)
}

/** The last errors Chrome printed, from the log the helper keeps in the teammate's home. */
async function chromeErrors(user: string) {
  const { stdout } = await run(
    'sudo',
    ['-n', '-u', user, 'tail', '-c', '4000', chromeLog(teammateHome(user))],
    { cwd: '/' },
  ).catch(() => ({ stdout: '' }))
  return chromeLogErrors(stdout)
}

/**
 * Stop a teammate's browser: asked to quit, as closing it would, then whatever
 * is left of it killed. Its profile and sign-ins stay for its next start.
 */
export function stopBrowser(user: string) {
  if (starting.has(user)) return Promise.resolve()
  let stop = stopping.get(user)
  if (!stop) {
    stop = kill(user).finally(() => stopping.delete(user))
    stopping.set(user, stop)
  }
  return stop
}

const stopping = new Map<string, Promise<void>>()

async function kill(user: string) {
  const port = await portOf(user)
  // The pattern must not start with "-", which pkill would read as an option.
  const profile = `user-data-dir=${teammateHome(user)}/.browser`
  const signal = (name: string) =>
    run('sudo', ['-n', '-u', user, 'pkill', `-${name}`, '-u', user, '-f', profile], {
      cwd: '/',
    }).catch(() => undefined)
  await signal('TERM')
  for (let i = 0; i < 50 && (await listening(port)); i++)
    await new Promise((r) => setTimeout(r, 200))
  const cgroup = await runnerCgroups()
    .then((cgroups) => cgroups?.browser(user))
    .catch(() => undefined)
  await cgroup?.kill()
  await signal('KILL')
  lastUsed.delete(user)
}

/** The teammate users whose browser runs now (it listens on its port), from /etc/passwd. */
async function runningBrowsers() {
  const [passwd, tcp] = await Promise.all([
    readFile('/etc/passwd', 'utf8').catch(() => ''),
    readFile('/proc/net/tcp', 'utf8').catch(() => ''),
  ])
  return passwd.split('\n').flatMap((line) => {
    const [user, , uid] = line.split(':')
    if ((!user?.startsWith('bt-') && !user?.startsWith('bp-')) || !uid) return []
    uids.set(user, Number(uid))
    return listeningIn(tcp, PORT_BASE + Number(uid)) ? [user] : []
  })
}

/**
 * The running browsers to stop now: unused for `idleMs`, and none a person has
 * control of. One the runner never saw used (it started before the runner) is
 * counted from now.
 */
export function idleBrowsers(
  running: string[],
  used: Map<string, number>,
  now: number,
  inUse: (user: string) => boolean,
  idleMs = IDLE_MS,
) {
  for (const user of [...used.keys()]) if (!running.includes(user)) used.delete(user)
  return running.filter((user) => idle(user, used, now, inUse, idleMs))
}

function idle(
  user: string,
  used: Map<string, number>,
  now: number,
  inUse: (user: string) => boolean,
  idleMs: number,
) {
  if (inUse(user) || !used.has(user)) used.set(user, now)
  return now - used.get(user)! >= idleMs
}

/**
 * Stop the idle ones among the running browsers, one at a time. A stop takes up
 * to 10 s, during which another browser may be used or taken control of: each
 * is checked again right before it is stopped.
 */
export async function stopIdle(
  running: string[],
  used: Map<string, number>,
  inUse: (user: string) => boolean,
  stop: (user: string) => Promise<unknown>,
  now: () => number = Date.now,
  idleMs = IDLE_MS,
) {
  for (const user of idleBrowsers(running, used, now(), inUse, idleMs)) {
    if (!idle(user, used, now(), inUse, idleMs)) continue
    console.log(`stopping the browser of ${user}: unused for ${Math.round(idleMs / 60_000)} min`)
    await stop(user)
  }
}

/**
 * Stop the browsers nobody uses, checked every minute. `inUse` says whether a
 * person has control of one of the teammate's threads, using its browser on
 * the desktop.
 */
export function stopIdleBrowsers(inUse: (user: string) => boolean, every = 60_000) {
  let checking = false
  const timer = setInterval(() => {
    if (checking) return
    checking = true
    void runningBrowsers()
      .then((running) => stopIdle(running, lastUsed, inUse, stopBrowser))
      .catch((error: unknown) => console.warn(`could not stop idle browsers: ${String(error)}`))
      .finally(() => (checking = false))
  }, every)
  timer.unref()
  return () => clearInterval(timer)
}

/** The running browsers in cgroups of their own, for the memory guard; none a person has control of. */
export async function browserCandidates(inUse: (user: string) => boolean): Promise<Candidate[]> {
  const cgroups = await runnerCgroups()
  if (!cgroups) return []
  const users = (await runningBrowsers()).filter((user) => !inUse(user))
  return Promise.all(
    users.map(async (user) => {
      const cgroup = await cgroups.browser(user)
      return {
        kind: 'browser' as const,
        memory: await cgroup.resident(),
        lastUsed: lastUsed.get(user) ?? 0,
        stop: () => stopBrowser(user),
      }
    }),
  )
}

/** Opened when a person asks for the browser without a site in mind. */
export const BROWSER_START_PAGE = 'https://www.google.com/'

const PLAYWRIGHT_MCP = join(
  dirname(createRequire(import.meta.url).resolve('@playwright/mcp/package.json')),
  'cli.js',
)

const here = fileURLToPath(import.meta.url)
const RELAY = join(dirname(here), `browser-relay${extname(here)}`)
const FOCUS = join(dirname(here), `browser-focus${extname(here)}`)

/** Where the relay keeps the ids of the tabs a thread opened in the teammate's browser. */
export const threadTabsFile = (user: string, sessionId: string) =>
  `${teammateHome(user)}/.browser-tabs/${sessionId}.json`

/**
 * The harness's MCP server for the teammate's browser, in the shape both
 * Claude Code and Codex use natively. It reaches the browser through a relay
 * that gives each thread its own tabs.
 */
/**
 * The thread's browser MCP server: the relay to its teammate's browser. `lazy` (Claude Code's
 * bridge, createLazyMcpServer): the bridge lists the relay's tools as it listed them last time,
 * under this key, and starts the relay at the turn's first browser tool call, not with Claude
 * Code's process (about 60 MB in a turn that never browses). Codex's config takes no such key.
 */
export const browserMcpServer = (
  target: number | { socket: string },
  tabsFile: string,
  options: { lazy?: boolean } = {},
) => {
  const args =
    typeof target === 'number'
      ? [RELAY, String(target), tabsFile, PLAYWRIGHT_MCP]
      : [RELAY, '--socket', target.socket, tabsFile, PLAYWRIGHT_MCP]
  return {
    command: process.execPath,
    args,
    // The relay and Playwright's server, as installed: another version may list other tools.
    ...(options.lazy
      ? {
          lazy: `browser\0${process.execPath}\0${RELAY}\0${PLAYWRIGHT_MCP}\0${typeof target === 'number' ? 'direct' : 'socket'}`,
        }
      : {}),
  }
}

/**
 * Bring the thread's own tab to the front of its browser (private or shared profile), if the
 * browser runs and the thread has a tab open in it.
 */
export async function focusThreadTab(
  ownerId: string,
  sessionId: string,
  kind: 'teammate' | 'profile' = 'teammate',
) {
  const user = ownerUser(ownerId, kind)
  const port = await portOf(user)
  if (!(await listening(port))) return
  // People watch it on the desktop.
  touchBrowser(ownerId, Date.now(), kind)
  await run(
    'sudo',
    ['-n', '-u', user, process.execPath, FOCUS, String(port), threadTabsFile(user, sessionId)],
    { cwd: '/', timeout: 15_000 },
  )
}

/**
 * A person takes control: the page the thread was on is open for them. Its browser may have stopped
 * since (idle, out of memory, the computer asleep), and nothing else starts it until the teammate's
 * next browser call, so a ticket asking them to act on that page showed an empty desktop. Nothing
 * for a thread that never browsed. `wanted` false once they handed back meanwhile.
 */
export async function openThreadPage(
  target: BrowserOwner & { oneThreadAtATime?: boolean },
  sessionId: string,
  wanted: () => boolean,
): Promise<void> {
  // One thread at a time: not while another one drives this browser, and none does meanwhile.
  if (target.owner === 'profile' && target.oneThreadAtATime)
    await exclusiveBrowsers.during(target.id, sessionId, () => reopen(target, sessionId, wanted))
  else await reopen(target, sessionId, wanted)
}

async function reopen(target: BrowserOwner, sessionId: string, wanted: () => boolean) {
  const kind = target.owner ?? 'teammate'
  const user = ownerUser(target.id, kind)
  await beforeStart()
  const tabsFile = threadTabsFile(user, sessionId)
  const { stdout } = await run('sudo', ['-n', '-u', user, 'cat', pagesFile(tabsFile)], {
    cwd: '/',
  }).catch(() => ({ stdout: '' }))
  if (parsePages(stdout).length === 0 || !wanted()) return
  const port = await ensureBrowser(target)
  if (!wanted()) return
  await run('sudo', ['-n', '-u', user, process.execPath, FOCUS, String(port), tabsFile, '--open'], {
    cwd: '/',
    timeout: 20_000,
  })
}

/** Stop and remove a deleted shared browser profile from disk. */
export async function deleteProfileBrowser(profileId: string) {
  const user = profileUser(profileId)
  await stopBrowser(user).catch(() => undefined)
  await removeProfileUser(user).catch(() => undefined)
}

/**
 * Exclusive lock for shared browser profiles configured with `oneThreadAtATime` (e.g. anti-bot
 * sensitive accounts like Reddit): ensures only one thread drives the profile at a time, and
 * mirrors the active session id to a lock file readable by the host-side CDP relay.
 */
export class BrowserExclusiveLock {
  private readonly holders = new Map<string, string>()
  private readonly waiters = new Map<string, Array<{ sessionId: string; wake: () => void }>>()
  private readonly writes = new Map<string, Promise<void>>()
  /** Holds kept through `during`; `release`: nothing else of the session holds the profile. */
  private readonly kept = new Map<string, { release: boolean }>()

  constructor(
    private readonly writeLock?: (profileId: string, sessionId: string | null) => Promise<void>,
  ) {}

  holder(profileId: string) {
    return this.holders.get(profileId)
  }

  private persist(profileId: string, sessionId: string | null): Promise<void> {
    if (!this.writeLock) return Promise.resolve()
    const prev = this.writes.get(profileId) ?? Promise.resolve()
    const next = prev
      .catch(() => undefined)
      .then(() => this.writeLock!(profileId, sessionId))
      .catch(() => undefined)
    this.writes.set(profileId, next)
    return next
  }

  async acquire(profileId: string, sessionId: string, timeoutMs = 60_000) {
    const current = this.holders.get(profileId)
    if (!current || current === sessionId) {
      const kept = this.kept.get(profileId)
      if (kept) kept.release = false
      this.holders.set(profileId, sessionId)
      await this.persist(profileId, sessionId)
      return
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const entry = {
        sessionId,
        wake: () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        },
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        const q = this.waiters.get(profileId)
        if (q) {
          const i = q.indexOf(entry)
          if (i >= 0) q.splice(i, 1)
        }
        reject(
          new Error(
            'This shared browser profile allows one thread at a time and is currently in use by another thread. Try again shortly.',
          ),
        )
      }, timeoutMs)
      const q = this.waiters.get(profileId) ?? []
      q.push(entry)
      this.waiters.set(profileId, q)
    })
    // Holder was already transferred directly in release(); wait for the lock file write to settle.
    await (this.writes.get(profileId) ?? Promise.resolve())
  }

  /**
   * Hold the profile for the session through `work`, whatever its turns take and release meanwhile,
   * and leave it as they want it. Not run (false) while another session has it: nobody waits here.
   */
  async during(profileId: string, sessionId: string, work: () => Promise<void>) {
    const holder = this.holders.get(profileId)
    if ((holder && holder !== sessionId) || this.kept.has(profileId)) return false
    const kept = { release: !holder }
    this.kept.set(profileId, kept)
    this.holders.set(profileId, sessionId)
    try {
      await this.persist(profileId, sessionId)
      await work()
    } finally {
      this.kept.delete(profileId)
      if (kept.release) await this.release(profileId, sessionId)
    }
    return true
  }

  release(profileId: string, sessionId: string): Promise<void> {
    if (this.holders.get(profileId) !== sessionId) return Promise.resolve()
    const kept = this.kept.get(profileId)
    if (kept) {
      // Released once `during` is through.
      kept.release = true
      return Promise.resolve()
    }
    const next = this.waiters.get(profileId)?.shift()
    if (next) {
      // Transfer ownership directly to the woken waiter before waking so no intervening acquire()
      // can steal the lock between release() and the waiter resuming.
      this.holders.set(profileId, next.sessionId)
      const persisted = this.persist(profileId, next.sessionId)
      next.wake()
      return persisted
    }
    this.holders.delete(profileId)
    return this.persist(profileId, null)
  }
}

export const exclusiveLockFile = (pUser: string) => `${teammateHome(pUser)}/.browser-exclusive`

export const exclusiveBrowsers = new BrowserExclusiveLock(async (profileId, sessionId) => {
  const user = profileUser(profileId)
  await ensureProfileUser(user)
  const file = exclusiveLockFile(user)
  if (sessionId)
    await run(
      'sudo',
      ['-n', '-u', user, 'sh', '-c', 'printf %s "$1" > "$2"', 'sh', sessionId, file],
      {
        cwd: '/',
      },
    )
  else await run('sudo', ['-n', '-u', user, 'rm', '-f', file], { cwd: '/' })
})

/** Active host-side filtered CDP relays for shared browser profiles, keyed by `${sessionId}:${teammateUser}`. */
const profileRelays = new Map<string, ChildProcess>()

/**
 * Prepare the socket directory and paths for a thread's shared browser profile without starting
 * the host-bridge relay process yet. `startProfileRelay` starts the process on first browser use.
 */
export async function prepareProfileRelay(input: {
  profileId: string
  sessionId: string
  teammateUser: string
}) {
  const pUser = profileUser(input.profileId)
  await ensureProfileUser(pUser)
  const socketPath = await ensureBrowserSocketDir(input.sessionId, input.teammateUser, pUser)
  const tabsFile = threadTabsFile(pUser, input.sessionId)
  return { socketPath, tabsFile, profileUser: pUser }
}

/**
 * Start the host-side filtered CDP relay for a shared browser profile under `bp-<profileId>`,
 * exposing a per-thread Unix socket accessible only to `teammateUser`.
 */
export async function startProfileRelay(input: {
  profileId: string
  sessionId: string
  teammateUser: string
  chromePort: number
  oneThreadAtATime: boolean
}) {
  const key = `${input.sessionId}:${input.teammateUser}`
  const existing = profileRelays.get(key)
  if (existing && existing.exitCode === null) {
    const pUser = profileUser(input.profileId)
    const socketPath = await ensureBrowserSocketDir(input.sessionId, input.teammateUser, pUser)
    if (existsSync(socketPath))
      return { socketPath, tabsFile: threadTabsFile(pUser, input.sessionId), profileUser: pUser }
  }
  const pUser = profileUser(input.profileId)
  await ensureProfileUser(pUser)
  await stopProfileRelay(input.sessionId, input.teammateUser)
  const socketPath = await ensureBrowserSocketDir(input.sessionId, input.teammateUser, pUser)
  const tabsFile = threadTabsFile(pUser, input.sessionId)
  const bridgeArgs = [
    '-n',
    '-u',
    pUser,
    process.execPath,
    RELAY,
    '--host-bridge',
    String(input.chromePort),
    tabsFile,
    socketPath,
    ...(input.oneThreadAtATime ? [exclusiveLockFile(pUser), input.sessionId] : []),
  ]
  const child = spawn('sudo', bridgeArgs, { cwd: '/', stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr?.on('data', (chunk) => {
    if (stderr.length < 2000) stderr += String(chunk)
  })
  profileRelays.set(key, child)
  child.once('exit', () => {
    if (profileRelays.get(key) === child) profileRelays.delete(key)
  })
  const deadline = Date.now() + 5_000
  while (!existsSync(socketPath)) {
    if (child.exitCode !== null)
      throw new Error(
        `Shared browser relay did not start${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
      )
    if (Date.now() > deadline)
      throw new Error('Shared browser relay did not open its socket in time')
    await new Promise((r) => setTimeout(r, 50))
  }
  return { socketPath, tabsFile, profileUser: pUser }
}

/** Stop the host-side filtered CDP relay for a thread and remove its socket directory. */
export async function stopProfileRelay(sessionId: string, teammate: string) {
  const key = `${sessionId}:${teammate}`
  const child = profileRelays.get(key)
  if (child) {
    profileRelays.delete(key)
    child.kill('SIGTERM')
  }
  await dropBrowserSocketDir(sessionId, teammate).catch(() => undefined)
}
