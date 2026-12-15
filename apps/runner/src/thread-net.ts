// Each thread's own network on a workspace cloud computer: a network
// namespace per thread (the root thread helper's, installed by the API's
// setup), where its teammates' processes run. Two threads can then run the
// same app on the same ports without reaching each other, its database
// container's published port included: each teammate has one rootless Docker
// for all its threads, and the thread's localhost reaches what its containers
// publish (docker-proxy.ts).
//
// The runner stays outside: it reaches a thread's loopback at the thread's
// address (what the host sends there goes to its 127.0.0.1), for a preview's
// proxy and the harness's bridge. Where there is no helper yet (a computer
// whose setup is older, a member's machine), threads share the computer's
// network as before.
//
// Where the helper can, the same processes also share the thread's own /tmp,
// /var/tmp and /dev/shm, processes and IPC (its holder): two threads' apps use
// the same socket and lock files (PostgreSQL's /tmp/.s.PGSQL.5433, say) without
// colliding, and one's `pkill node` leaves the other's alone. A quiet thread's
// namespaces are taken down once none of its processes is left (takeDown), and
// come back at the same address with its next command.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { CLOUD } from './config.js'

const run = promisify(execFile)
export const THREAD_HELPER = '/usr/local/sbin/brigade-thread'

/**
 * A thread's network: its namespace's name for the helper, its address the host
 * reaches, and whether its /tmp, processes and IPC are its own too.
 */
export type ThreadNet = { thread: string; address: string; isolated?: boolean }

const ENABLED = CLOUD && process.env.BRIGADE_THREAD_NETWORK !== '0'
const nets = new Map<string, Promise<ThreadNet | null>>()
/** Threads whose namespaces were taken down since they were last used. */
const down = new Set<string>()

/**
 * How long the helper's `up` may take. It waits for the helper's lock: a resumed computer
 * brings all its threads back at once, over a disk still being restored, and on Nov 4 one
 * waited past the 30 seconds it had then.
 */
const UP_TIMEOUT_MS = 120_000
/** Tries of `up`, a little apart, before the thread's command fails. */
const UP_TRIES = 3
const UP_AGAIN_MS = 5_000

/**
 * The thread's network, made if needed; null where threads have none (see above): no helper
 * on this computer, which then stays so until the runner restarts, so that a thread's preview
 * and its commands never end up on two networks (as when the setup arrives after the runner).
 * When the helper fails, tried again (netWithTries), then a rejection: the thread's command
 * fails rather than running on the computer's network, next to every other thread's, and the
 * next one tries again.
 */
export function threadNet(sessionId: string): Promise<ThreadNet | null> {
  if (!ENABLED) return Promise.resolve(null)
  down.delete(sessionId)
  let net = nets.get(sessionId)
  if (!net) {
    const made = existsSync(THREAD_HELPER)
      ? netWithTries(sessionId, async () => {
          const { stdout } = await run('sudo', ['-n', THREAD_HELPER, 'up', sessionId], {
            cwd: '/',
            timeout: UP_TIMEOUT_MS,
          })
          return { thread: sessionId, address: stdout.trim(), isolated: await isolate(sessionId) }
        })
      : Promise.resolve(null)
    net = made
    nets.set(sessionId, made)
    made.catch(() => {
      if (nets.get(sessionId) === made) nets.delete(sessionId)
    })
  }
  return net
}

/** `up` tried `tries` times, `againMs` more apart each time; its last failure, said plainly. */
export async function netWithTries(
  sessionId: string,
  up: () => Promise<ThreadNet>,
  tries = UP_TRIES,
  againMs = UP_AGAIN_MS,
): Promise<ThreadNet> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await up()
    } catch (error) {
      const why = ((error as { stderr?: string }).stderr || (error as Error).message).trim()
      if (attempt >= tries)
        throw new Error(
          `This thread's own network could not be set up on the computer (${why}), so nothing of it ran. Send a message to try again.`,
        )
      console.warn(`thread ${sessionId}'s network, try ${attempt} of ${tries}: ${why}`)
      await new Promise((resolve) => setTimeout(resolve, againMs * attempt))
    }
  }
}

/** Its holder, started: false with an older helper (the setup arrives after the runner) or when it failed. */
function isolate(sessionId: string) {
  return run('sudo', ['-n', THREAD_HELPER, 'isolate', sessionId], {
    cwd: '/',
    timeout: 30_000,
  }).then(
    () => true,
    (error: { stderr?: string } & Error) => {
      console.warn(
        `thread ${sessionId} shares /tmp and processes: ${(error.stderr || error.message).trim()}`,
      )
      return false
    },
  )
}

/**
 * The directory of the Node the runner runs on (/opt/brigade/node/bin on a cloud computer), put
 * first on the PATH of what a teammate runs. sudo keeps the runner's environment but PATH, which
 * becomes the computer's secure_path, where `node` is the system's (v20 on Ubuntu 24.04): too old
 * for most projects, so each teammate and each preview script downloaded a Node of its own.
 */
const NODE_DIR = dirname(process.execPath)

/**
 * How to run a command as a teammate: in its thread's namespaces when the
 * thread has them, else as today. All keep the runner's environment (-E), and
 * find the runner's Node first (NODE_DIR); a project that needs another one
 * still puts its own first, as before.
 */
export function asTeammate(runAs: string, net: ThreadNet | null, nodeDir = NODE_DIR) {
  const withNode = ['/bin/sh', '-c', 'PATH="$0${PATH:+:$PATH}"; export PATH; exec "$@"', nodeDir]
  if (!net) return { file: 'sudo', args: ['-n', '-E', '-u', runAs, '--', ...withNode] }
  const how = net.isolated ? 'enter' : 'run'
  return { file: 'sudo', args: ['-n', '-E', THREAD_HELPER, how, net.thread, runAs, ...withNode] }
}

/**
 * Take down a quiet thread's namespaces, keeping its address, once none of its
 * processes is left; with purge (its folder is deleted), its /tmp too. True
 * when they are down; false while something of the thread still runs (another
 * teammate's, say), with an older helper, or when it failed.
 */
export async function takeDown(sessionId: string, purge = false) {
  if (!ENABLED) return false
  if (down.has(sessionId) && !purge) return true
  try {
    await run('sudo', ['-n', THREAD_HELPER, 'down', sessionId, ...(purge ? ['purge'] : [])], {
      cwd: '/',
      timeout: 60_000,
    })
  } catch (error) {
    const { code, stderr } = error as { code?: number; stderr?: string }
    // 3: some of its processes are left; an older helper has no `down`.
    if (code !== 3 && !stderr?.includes('unknown command'))
      console.warn(`could not take down thread ${sessionId}: ${(stderr || String(error)).trim()}`)
    return false
  }
  nets.delete(sessionId)
  down.add(sessionId)
  return true
}

/**
 * Every thread's holder brought in line with the computer's mounts (the helper's `sync`): what
 * boat retired on the computer once its disk was restored, dropped in the holder too. Nothing
 * where threads have no namespaces; an older helper has no `sync`.
 */
export async function syncHolders() {
  if (!ENABLED || !existsSync(THREAD_HELPER)) return
  try {
    await run('sudo', ['-n', THREAD_HELPER, 'sync'], { cwd: '/', timeout: 120_000 })
  } catch (error) {
    const { stderr } = error as { stderr?: string }
    if (!stderr?.includes('unknown command'))
      console.warn(
        `could not bring the threads' holders in line with the disk: ${(stderr || String(error)).trim()}`,
      )
  }
}

/**
 * Boat restores a resumed computer's disk lazily, through mounts of its own that it retires once
 * the disk is whole, and a thread's holder started before keeps them in its own mount table,
 * until boat cuts them off and every path of the thread fails (the helper's lazy_gone). The
 * helper's `enter` drops them before a command, once nothing runs in the thread or they were cut
 * off (sync_plan: never from under a running preview); this does the same for every holder once
 * the restore is over, so a quiet thread nobody enters lets go of them too: `sync` some time after
 * (boat retires its mounts within seconds of saying the disk restored), and once more later. A
 * runner that starts after the restore does so as well, for the holders the one before left. A
 * restore only happens as the computer boots: watched for `forMs` after the start. Returns how to
 * stop watching.
 */
export function syncHoldersAfterRestore(
  restoring: () => Promise<boolean>,
  sync: () => Promise<unknown> = syncHolders,
  { everyMs = 30_000, afterMs = [60_000, 5 * 60_000], forMs = 3 * 60 * 60_000 } = {},
): () => void {
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (ms: number, then: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      then()
    }, ms)
    timer.unref?.()
    timers.add(timer)
  }
  // As if a restore had just ended, for a runner that starts after one.
  let was = true
  let checking = false
  const check = async () => {
    if (checking) return
    checking = true
    try {
      const now = await restoring().catch(() => false)
      if (was && !now) for (const ms of afterMs) later(ms, () => void sync().catch(() => undefined))
      was = now
    } finally {
      checking = false
    }
  }
  const watch = setInterval(() => void check(), everyMs)
  watch.unref?.()
  void check()
  later(forMs, () => clearInterval(watch))
  return () => {
    clearInterval(watch)
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }
}

/**
 * The teammate's Docker, as the thread sees it: the socket of its proxy in the
 * thread (docker-proxy.ts), which starts that Docker on first use, or null
 * where the computer has no rootless Docker. What its containers publish there
 * is the thread's.
 */
export async function threadDocker(net: ThreadNet, runAs: string) {
  const { stdout } = await run('sudo', ['-n', THREAD_HELPER, 'docker', net.thread, runAs], {
    cwd: '/',
    timeout: 120_000,
  })
  return stdout.trim() || null
}

/**
 * The teammate's Docker socket in a thread gone, with the thread's ports (its
 * containers are stopped first); with purge, what an older runner's Docker of
 * the thread kept too.
 */
export async function stopThreadDocker(sessionId: string, runAs: string, purge = false) {
  if (!ENABLED) return
  await run(
    'sudo',
    ['-n', THREAD_HELPER, 'docker-stop', sessionId, runAs, ...(purge ? ['purge'] : [])],
    { cwd: '/', timeout: 120_000 },
  )
}

/** Stop the teammate's Docker, its containers with it: none of its threads uses it. */
export async function stopTeammateDocker(runAs: string) {
  if (!ENABLED) return
  await run('sudo', ['-n', THREAD_HELPER, 'docker-down', runAs], { cwd: '/', timeout: 120_000 })
}

/** The teammate's Docker socket in a thread, where the helper puts it. */
export const dockerSocket = (sessionId: string, runAs: string) =>
  `/run/brigade-docker/${sessionId}/${runAs}/docker.sock`

/** Whether the teammate has a Docker socket in the thread (the helper's docker made it). */
export const hasThreadDocker = (sessionId: string, runAs: string) =>
  ENABLED && existsSync(dirname(dockerSocket(sessionId, runAs)))

/**
 * The teammate's browser on the host's loopback, reachable from the thread's
 * namespace at the same address and port, by the teammate's user only.
 */
export async function bridgeBrowser(net: ThreadNet, runAs: string) {
  await run('sudo', ['-n', THREAD_HELPER, 'browser', net.thread, runAs], {
    cwd: '/',
    timeout: 30_000,
  })
}

/**
 * The runner's shared browser MCP hub on the host's loopback, reachable from the thread's
 * namespace at the same address and port, by the teammate's user only. Returns false on an older
 * helper that lacks `browser-mcp`, so callers can fall back to the per-turn stdio relay.
 */
export async function bridgeBrowserMcp(
  net: ThreadNet,
  runAs: string,
  port: number,
): Promise<boolean> {
  try {
    await run('sudo', ['-n', THREAD_HELPER, 'browser-mcp', net.thread, runAs, String(port)], {
      cwd: '/',
      timeout: 30_000,
    })
    return true
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? ''
    if (stderr.includes('unknown command')) return false
    throw error
  }
}
