// Code from GitHub, through the API's git proxy (the GitHub credential stays in
// the API). Each teammate keeps a bare cache per repository; each thread gets
// its own checkout borrowing the cache's objects, on a brigade/ branch of its own.
// GitHub stays the source of truth: the computer's disk is a cache, swept of
// checkouts that hold nothing GitHub does not have.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { GitAccess, ThreadSpec } from '@brigade/contracts'
import { CLOUD, HOME } from './config.js'
import { harnessEnv } from './harness/env.js'
import { teammateHome, teammateUser } from './teammates.js'

const REPO = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/
const GIT_TIMEOUT_MS = 15 * 60_000
/** A checkout untouched this long, with everything on GitHub, is removed. */
const STALE_CHECKOUT_DAYS = 14
/** A cache no checkout borrows from, not fetched this long, is removed. */
const STALE_CACHE_DAYS = 30
const STASH_MARK = 'Brigade: uncommitted work when the thread went quiet'

/**
 * Where a backup GitHub would not take is kept instead: the API's bucket. Keyed
 * by repository, thread, teammate and checkout folder.
 */
export type BundleStore = {
  put: (backup: BackupName, bundle: Buffer) => Promise<void>
  get: (backup: BackupName) => Promise<Buffer | null>
}
export type BackupName = {
  repository: string
  sessionId: string
  teammateId: string
  folder: string
}

/**
 * Git configuration for a teammate's processes, as environment so the token is
 * never written to disk: the proxy's token, and on a cloud computer github.com
 * URLs sent to the proxy and the teammate as commit author.
 */
export function gitEnv(git: GitAccess | undefined): Record<string, string> {
  if (!git) return {}
  const config: [string, string][] = [
    [`http.${git.url}.extraHeader`, `Authorization: Bearer ${git.token}`],
  ]
  // A member's own machine keeps the member's git setup; only Brigade's checkouts use the proxy.
  if (CLOUD)
    config.push(
      [`url.${git.url}.insteadOf`, 'https://github.com/'],
      [`url.${git.url}.insteadOf`, 'git@github.com:'],
      [`url.${git.url}.insteadOf`, 'ssh://git@github.com/'],
      ['user.name', git.author.name],
      ['user.email', git.author.email],
    )
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: String(config.length),
  }
  config.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key
    env[`GIT_CONFIG_VALUE_${i}`] = value
  })
  return env
}

type Run = {
  runAs?: string | undefined
  env?: Record<string, string>
  input?: Buffer
  /** Fed to stdin instead of `input`, e.g. a file too large to hold in memory. */
  stdin?: Readable
  /** Where stdout goes instead of the result, e.g. a file. Ended with it. */
  stdout?: Writable
  /** Limit the time without input progress, including after EOF. */
  stdinIdleTimeout?: number
  timeout?: number
}

/**
 * Run a command as the teammate's user (sudo -E: the environment, and the token
 * in it, stay off the command line). Resolves to its stdout; rejects with its stderr.
 */
export function run(file: string, args: string[], options: Run = {}): Promise<Buffer> {
  const { runAs } = options
  const env = harnessEnv({
    ...options.env,
    ...(runAs ? { HOME: teammateHome(runAs), USER: runAs, LOGNAME: runAs } : {}),
  })
  return new Promise((resolve, reject) => {
    const child = spawn(
      runAs ? 'sudo' : file,
      runAs ? ['-n', '-E', '-u', runAs, '--', file, ...args] : args,
      { cwd: '/', env, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const out: Buffer[] = []
    let err = ''
    const timeout = options.timeout ?? GIT_TIMEOUT_MS
    let timeoutReason = ''
    const expire = (reason: string) => {
      if (!child.killed && child.kill('SIGTERM')) timeoutReason = reason
    }
    const timer = setTimeout(() => expire(`after ${timeout}ms`), timeout)
    let idle: NodeJS.Timeout | undefined
    const idleMs = options.stdinIdleTimeout
    const progress = () => {
      if (!idleMs) return
      clearTimeout(idle)
      idle = setTimeout(() => expire(`after ${idleMs}ms without input progress`), idleMs)
    }
    if (options.stdout) child.stdout.pipe(options.stdout)
    else child.stdout.on('data', (d: Buffer) => out.push(d))
    child.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-20_000)))
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(idle)
      options.stdin?.off('data', progress)
      options.stdin?.destroy()
      clearTimeout(timer)
      if (code === 0) return resolve(Buffer.concat(out))
      // A signal leaves code null. Keep the reason even when tar wrote warnings first.
      const stopped = timeoutReason
        ? `${file} timed out ${timeoutReason}`
        : signal
          ? `${file} stopped by ${signal}`
          : ''
      const message = (
        [stopped, err.trim()].filter(Boolean).join('\n') || `${file} exited with ${code}`
      ).replace(/bgit_[\w.-]+/g, '[token]')
      reject(Object.assign(new Error(message), { code, stdout: Buffer.concat(out) }))
    })
    // A command that stops reading early is no failure of the writer's.
    child.stdin.on('error', () => undefined)
    if (options.stdin) {
      // A file stream that cannot be opened (a missing archive file) emits 'error' on a later
      // turn: with no listener it was unhandled and stopped the whole runner. Refuse this run
      // with the read error instead.
      options.stdin.on('error', (error: Error) => {
        child.kill()
        reject(new Error(`${file} could not read its input: ${error.message}`))
      })
      options.stdin.pipe(child.stdin)
      if (idleMs) {
        progress()
        options.stdin.on('data', progress)
      }
    } else child.stdin.end(options.input)
  })
}

/** git as the teammate, with the proxy's token when given. */
const git = async (
  args: string[],
  access: GitAccess | undefined,
  runAs?: string,
  extra: Record<string, string> = {},
) => (await run('git', args, { runAs, env: { ...gitEnv(access), ...extra } })).toString().trim()

const succeeds = (promise: Promise<unknown>) =>
  promise.then(
    () => true,
    () => false,
  )

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 30) || 'teammate'

/** The teammate's branch in a thread: one per thread, the same in each repository. */
export const threadBranch = (spec: ThreadSpec) =>
  `brigade/${slug(spec.teammate.name)}-${spec.sessionId.slice(-8).toLowerCase()}`

/** A checkout folder as it appears in backup names. */
const backupFolder = (dir: string) =>
  basename(dir)
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .toLowerCase()

/** Where a checkout's backup goes on GitHub. */
const wipBranch = (spec: ThreadSpec, folder: string) =>
  `brigade/wip/${spec.sessionId}/${slug(spec.teammate.name)}/${folder}`

// Git can expand an 8.3 path (RUNNER~1) and use different separators from Node.
// Compare the same physical directory during both repair and cleanup.
const cacheIdentity = async (path: string) => {
  if (process.platform !== 'win32') return path
  const canonical = await realpath(path).catch(() => path)
  return canonical.replaceAll('\\', '/').toLowerCase()
}

const alternateCache = (line: string) =>
  (process.platform === 'win32' ? line.replaceAll('\\', '/') : line).replace(/\/objects\/?$/, '')

const cacheRoot = (runAs?: string) =>
  runAs ? `${teammateHome(runAs)}/.repos` : join(HOME, 'repos')
const cachePath = (repository: string, runAs?: string) => `${cacheRoot(runAs)}/${repository}.git`

const caches = new Map<string, Promise<unknown>>()

const TRANSPORT_ERROR =
  /\b(?:early EOF|RPC failed|The remote end hung up|Could not resolve host|Connection (?:timed out|refused|reset)|Recv failure|Failed to connect|SSL |HTTP [45]\d\d|returned error: [45]\d\d|Authentication failed|Repository not found|unable to access)\b/i

const CORRUPT_ERROR =
  /(?:Could not read [0-9a-f]{40,}|unable to read [0-9a-f]{40,}|unable to find [0-9a-f]{40,}|pack has \d+ unresolved deltas?|packfile .+ (?:cannot be accessed|is corrupt|does not match|truncated)|pack(?:ed object)? .+ is corrupt|index file .+ (?:is too small|is corrupt)|non-monotonic index|checksum mismatch|inflate(?: returned|: data stream error)|unknown object type|bad object|invalid sha1 pointer|corrupt loose object|loose object .+ is corrupt|object file .+ is empty|missing (?:blob|tree|commit|tag|necessary objects)|bad (?:tree object|ref|config (?:line|variable))|'origin' does not appear to be a git repository|not a git repository)/i

/**
 * Whether a git failure points to a damaged local cache (a missing or truncated packfile, a
 * corrupt loose object or config) rather than a network, auth or remote error.
 */
export function isCorruptGitError(error: unknown): boolean {
  const text = message(error)
  if (TRANSPORT_ERROR.test(text)) return false
  return CORRUPT_ERROR.test(text)
}

const pathExists = (path: string, runAs?: string) =>
  runAs
    ? succeeds(run('test', ['-e', path], { runAs }))
    : lstat(path).then(
        () => true,
        () => false,
      )

async function ensureDir(path: string, runAs?: string) {
  if (runAs) await run('mkdir', ['-p', '--', path], { runAs })
  else await mkdir(path, { recursive: true })
}

async function moveDir(from: string, to: string, runAs?: string) {
  if (runAs) await run('mv', ['--', from, to], { runAs })
  else await rename(from, to)
}

async function removeDir(path: string, runAs?: string) {
  if (runAs) await run('rm', ['-rf', '--', path], { runAs })
  else await rm(path, { recursive: true, force: true })
}

/**
 * Check that every pack index (*.idx) in the cache has a non-empty matching *.pack file and every
 * pack-*.pack has a non-empty *.idx. An incomplete disk restore can drop a large .pack while
 * leaving its .idx behind, which git rev-parse misses and a no-op fetch does not notice until a
 * checkout tries to read from it.
 */
async function packsIntact(dir: string, runAs?: string): Promise<boolean> {
  if (runAs)
    return succeeds(
      run(
        'sh',
        [
          '-c',
          'D="$1/objects/pack"; [ -d "$D" ] || exit 1; ' +
            'for f in "$D"/*.idx; do [ -e "$f" ] || continue; [ -s "${f%.idx}.pack" ] || exit 1; done; ' +
            'for f in "$D"/pack-*.pack; do [ -e "$f" ] || continue; [ -s "${f%.pack}.idx" ] || exit 1; done',
          'packs',
          dir,
        ],
        { runAs },
      ),
    )
  const packDir = join(dir, 'objects', 'pack')
  const entries = await readdir(packDir).catch(() => null)
  if (!entries) return false
  const nonEmpty = async (name: string) => {
    const info = await stat(join(packDir, name)).catch(() => null)
    return Boolean(info?.isFile() && info.size > 0)
  }
  for (const name of entries) {
    if (name.endsWith('.idx') && !(await nonEmpty(`${name.slice(0, -4)}.pack`))) return false
    if (
      name.startsWith('pack-') &&
      name.endsWith('.pack') &&
      !(await nonEmpty(`${name.slice(0, -5)}.idx`))
    )
      return false
  }
  return true
}

/** Remove temporary pack/index files left behind in a cache by an interrupted or failed fetch. */
async function cleanTmpPacks(dir: string, runAs?: string) {
  if (runAs) {
    await run(
      'sh',
      [
        '-c',
        'D="$1/objects/pack"; [ -d "$D" ] || exit 0; ' +
          'for f in "$D"/tmp_pack_* "$D"/tmp_idx_*; do [ -e "$f" ] && rm -f -- "$f"; done',
        'clean-tmp-packs',
        dir,
      ],
      { runAs },
    ).catch(() => undefined)
    return
  }
  const packDir = join(dir, 'objects', 'pack')
  for (const name of await readdir(packDir).catch(() => []))
    if (name.startsWith('tmp_pack_') || name.startsWith('tmp_idx_'))
      await rm(join(packDir, name), { force: true }).catch(() => undefined)
}

function withCacheLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const previous = caches.get(dir) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(work)
  caches.set(dir, next)
  void next
    .finally(() => {
      if (caches.get(dir) === next) caches.delete(dir)
    })
    .catch(() => undefined)
  return next
}

/**
 * Run as the cache's owner (node -e, passed oldDir and stagingDir): copy any still-intact objects
 * from `oldDir` that `stagingDir` lacks (e.g. commits of branches deleted upstream that an
 * existing checkout still borrows through alternates). Never copies a corrupt pack or loose
 * object: every pack with missing objects is verified with `git verify-pack`, and every missing
 * loose object is inflated and SHA-1 checked before copying.
 */
const RESCUE_OBJECTS_SCRIPT = `
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { chmodSync, copyFileSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { inflateSync } = require('node:zlib')

const [oldDir, stagingDir] = process.argv.slice(1)
const oldObjects = join(oldDir, 'objects')
const stagingObjects = join(stagingDir, 'objects')
const HEX2 = /^[0-9a-f]{2}$/
const HEX38 = /^[0-9a-f]{38}$/
const MAX_BUF = 256 * 1024 * 1024

const statOrNull = (p) => {
  try { return statSync(p) } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null
    throw err
  }
}
const readdirOrEmpty = (p) => {
  try { return readdirSync(p) } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return []
    throw err
  }
}
const linkOrCopy = (src, dst) => {
  try {
    linkSync(src, dst)
  } catch (err) {
    if (!err || (err.code !== 'EXDEV' && err.code !== 'EPERM' && err.code !== 'ENOTSUP')) throw err
    copyFileSync(src, dst)
  }
}
const missingInStaging = (shas) => {
  const missing = []
  for (let i = 0; i < shas.length; i += 5000) {
    const chunk = shas.slice(i, i + 5000)
    const out = execFileSync(
      'git',
      ['--git-dir', stagingDir, 'cat-file', '--batch-check=%(objectname) %(objecttype)'],
      { input: chunk.join('\\n') + '\\n', encoding: 'utf8', maxBuffer: MAX_BUF },
    )
    for (const line of out.split(/\\r?\\n/)) {
      if (line.endsWith(' missing')) missing.push(line.slice(0, -8))
    }
  }
  return missing
}

const OS_ERR = /input\\/output error|permission denied|too many open files|out of memory|cannot allocate memory|no space left|resource temporarily unavailable/i
const isGitContentFailure = (err) => {
  if (!err || typeof err.code === 'string' || err.signal) return false
  // git die() exits with 128 on corrupt pack/idx content; > 128 indicates a signal exit.
  if (typeof err.status !== 'number' || err.status <= 0 || err.status > 128) return false
  return !OS_ERR.test(String(err.stderr || ''))
}
// 1. Intact packfiles that hold at least one object absent from the fresh clone.
const oldPackDir = join(oldObjects, 'pack')
const stagingPackDir = join(stagingObjects, 'pack')
for (const name of readdirOrEmpty(oldPackDir)) {
  if (!name.startsWith('pack-') || !name.endsWith('.idx')) continue
  const base = name.slice(0, -4)
  const oldIdx = join(oldPackDir, name)
  const oldPack = join(oldPackDir, base + '.pack')
  const info = statOrNull(oldPack)
  if (!info || !info.isFile() || info.size === 0) continue
  if (statOrNull(join(stagingPackDir, base + '.pack'))) continue
  let idxBytes
  try {
    idxBytes = readFileSync(oldIdx)
  } catch (err) {
    if (err && err.code === 'ENOENT') continue
    throw err
  }
  let indexOut = ''
  try {
    indexOut = execFileSync('git', ['show-index'], {
      input: idxBytes,
      encoding: 'utf8',
      maxBuffer: MAX_BUF,
    })
  } catch (err) {
    if (!isGitContentFailure(err)) throw err
    continue
  }
  const shas = []
  for (const line of indexOut.split(/\\r?\\n/)) {
    const sha = line.split(' ')[1]
    if (sha && sha.length >= 40) shas.push(sha)
  }
  if (shas.length === 0 || missingInStaging(shas).length === 0) continue
  try {
    execFileSync('git', ['verify-pack', oldIdx], { stdio: 'pipe', maxBuffer: MAX_BUF })
  } catch (err) {
    if (!isGitContentFailure(err)) throw err
    continue
  }
  mkdirSync(stagingPackDir, { recursive: true })
  const dstPack = join(stagingPackDir, base + '.pack')
  const dstIdx = join(stagingPackDir, name)
  try {
    linkOrCopy(oldPack, dstPack)
    linkOrCopy(oldIdx, dstIdx)
  } catch (err) {
    try { rmSync(dstPack, { force: true }) } catch {}
    try { rmSync(dstIdx, { force: true }) } catch {}
    throw err
  }
}

// 2. Intact loose objects absent from the fresh clone (and from any rescued pack above).
const loose = []
for (const sub of readdirOrEmpty(oldObjects)) {
  if (!HEX2.test(sub)) continue
  for (const file of readdirOrEmpty(join(oldObjects, sub))) {
    if (!HEX38.test(file)) continue
    const info = statOrNull(join(oldObjects, sub, file))
    if (info && info.isFile() && info.size > 0) loose.push(sub + file)
  }
}
for (const sha of missingInStaging(loose)) {
  const sub = sha.slice(0, 2)
  const file = sha.slice(2)
  const src = join(oldObjects, sub, file)
  const dstDir = join(stagingObjects, sub)
  const dst = join(dstDir, file)
  if (statOrNull(dst)) continue
  let raw
  try {
    raw = readFileSync(src)
  } catch (err) {
    if (err && err.code === 'ENOENT') continue
    throw err
  }
  try {
    const inflated = inflateSync(raw)
    if (createHash('sha1').update(inflated).digest('hex') !== sha) continue
  } catch (err) {
    if (!err || typeof err.code !== 'string' || !err.code.startsWith('Z_')) throw err
    continue
  }
  mkdirSync(dstDir, { recursive: true })
  try {
    try {
      linkSync(src, dst)
    } catch (err) {
      if (!err || (err.code !== 'EXDEV' && err.code !== 'EPERM' && err.code !== 'ENOTSUP')) throw err
      writeFileSync(dst, raw)
      try { chmodSync(dst, 0o444) } catch {}
    }
  } catch (err) {
    try { rmSync(dst, { force: true }) } catch {}
    throw err
  }
}
`

export async function rescueObjects(oldDir: string, stagingDir: string, runAs?: string) {
  await run(process.execPath, ['-e', RESCUE_OBJECTS_SCRIPT, oldDir, stagingDir], { runAs })
}

/**
 * Clone a fresh bare cache into a hidden sibling folder, configure it, then swap it into `dir`.
 * Leaving `dir` untouched until the clone is whole ensures a failed rebuild (e.g. a network drop)
 * never wipes an existing cache, and a killed clone never leaves a half-configured one at `dir`.
 * When replacing an existing cache, any intact objects it still holds that GitHub no longer has
 * (deleted upstream branches borrowed by existing checkouts) are copied into the fresh clone first;
 * if rescuing them fails operationally (e.g. ENOSPC), the swap is aborted so `dir` stays intact.
 */
async function cloneCache(dir: string, remote: string, access: GitAccess, runAs?: string) {
  const parent = dirname(dir)
  await ensureDir(parent, runAs)
  const staging = join(parent, `.brigade-cache-cloning-${basename(dir)}-${randomUUID()}.tmp`)
  let replacing = false
  try {
    await git(['clone', '--bare', '--quiet', remote, staging], access, runAs)
    for (const [key, value] of [
      ['remote.origin.fetch', '+refs/heads/*:refs/heads/*'],
      // Never prune or auto-gc: checkouts borrow this cache's objects through alternates,
      // and a detached background gc would race with fetches, clones and VM stops.
      ['gc.pruneExpire', 'never'],
      ['gc.auto', '0'],
    ] as const)
      await git(['-C', staging, 'config', key, value], access, runAs)
    replacing = await pathExists(dir, runAs)
    if (replacing) await rescueObjects(dir, staging, runAs)
  } catch (error) {
    await removeDir(staging, runAs).catch(() => undefined)
    throw error
  }
  if (replacing) {
    const old = join(parent, `.brigade-cache-broken-${basename(dir)}-${randomUUID()}.tmp`)
    await moveDir(dir, old, runAs)
    try {
      await moveDir(staging, dir, runAs)
    } catch (error) {
      await moveDir(old, dir, runAs).catch(() => undefined)
      await removeDir(staging, runAs).catch(() => undefined)
      throw error
    }
    await removeDir(old, runAs).catch(() => undefined)
  } else {
    try {
      await moveDir(staging, dir, runAs)
    } catch (error) {
      await removeDir(staging, runAs).catch(() => undefined)
      throw error
    }
  }
}

/** The teammate's bare cache of a repository, created or brought up to date. One at a time per cache. */
function refreshCache(dir: string, remote: string, access: GitAccess, runAs?: string) {
  return withCacheLock(dir, async () => {
    if (await succeeds(git(['-C', dir, 'rev-parse', '--git-dir'], access, runAs))) {
      if (!(await packsIntact(dir, runAs))) {
        console.warn(`rebuilding corrupt git cache ${dir}: missing or empty packfile`)
        await cloneCache(dir, remote, access, runAs)
        return
      }
      try {
        // No --prune: checkouts may still borrow objects of branches deleted upstream.
        // gc.auto=0: keep existing caches from spawning detached gc against alternates borrowers.
        await git(
          ['-C', dir, '-c', 'gc.auto=0', 'fetch', '--quiet', '--tags', 'origin'],
          access,
          runAs,
        )
        return
      } catch (error) {
        await cleanTmpPacks(dir, runAs)
        if (!isCorruptGitError(error)) throw error
        console.warn(`rebuilding corrupt git cache ${dir}: ${message(error)}`)
        await cloneCache(dir, remote, access, runAs)
        return
      }
    }
    await cloneCache(dir, remote, access, runAs)
  })
}

/** Replace a cache whose corruption only showed up when a checkout read from it. */
function rebuildCache(dir: string, remote: string, access: GitAccess, runAs?: string) {
  return withCacheLock(dir, async () => {
    await cloneCache(dir, remote, access, runAs)
  })
}

export type CheckoutInput = { repository: string; base?: string; directory?: string }

/**
 * Check a repository out in the thread's working directory, on the teammate's
 * branch for the thread. An existing checkout is fetched, never reset. A new one
 * continues the thread's branch, or restores its backup. Setting it up is the
 * teammate's own work, from the repository's instructions.
 */
export async function checkout(input: {
  spec: ThreadSpec
  workDir: string
  runAs?: string
  request: CheckoutInput
  bundles: BundleStore
}) {
  const { spec, workDir, runAs, request } = input
  const access = spec.git
  if (!access)
    throw new Error(
      'This teammate has no GitHub connection. Do not stop to explain it: open a ticket (open_ticket) with an ' +
        'access ask of kind connection, app { kind: "github", scope: "read" or "read_write" as the work needs, ' +
        'repository: "owner/name" }, ' +
        'and the person gives you access from the ticket.',
    )
  const match = request.repository
    .trim()
    .replace(/\.git$/, '')
    .match(REPO)
  if (!match) throw new Error('Give the repository as owner/name, e.g. acme/web')
  const [, owner, name] = match as unknown as [string, string, string]
  const repository = `${owner}/${name}`.toLowerCase()
  if (request.base !== undefined && !BRANCH.test(request.base))
    throw new Error('Invalid base branch')
  const folder = request.directory ?? name
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(folder) || folder.startsWith('.'))
    throw new Error('directory is a folder name inside your working directory, e.g. "web"')

  const remote = `${access.url}${owner}/${name}.git`
  const dir = `${workDir}/${folder}`
  const branch = threadBranch(spec)

  const cache = cachePath(repository, runAs)
  await refreshCache(cache, remote, access, runAs)
  if (await succeeds(git(['-C', dir, 'rev-parse', '--git-dir'], access, runAs))) {
    try {
      await git(['-C', dir, 'fetch', '--quiet', 'origin'], access, runAs)
    } catch (error) {
      await cleanTmpPacks(join(dir, '.git'), runAs)
      if (!isCorruptGitError(error)) throw error
      console.warn(`rebuilding git cache ${cache} after checkout fetch failed: ${message(error)}`)
      await rebuildCache(cache, remote, access, runAs)
      await git(['-C', dir, 'fetch', '--quiet', 'origin'], access, runAs)
    }
    return {
      directory: dir,
      branch: await git(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], access, runAs),
      status: await git(['-C', dir, 'status', '--short', '--branch'], access, runAs),
      note: 'Already checked out: fetched from GitHub, your files are untouched.',
    }
  }
  const cloneArgs = [
    'clone',
    '--quiet',
    '--reference',
    cache,
    ...(request.base ? ['--branch', request.base] : []),
    remote,
    dir,
  ]
  try {
    await git(cloneArgs, access, runAs)
  } catch (error) {
    if (!isCorruptGitError(error)) throw error
    console.warn(`rebuilding git cache ${cache} after clone failed: ${message(error)}`)
    await removeDir(dir, runAs).catch(() => undefined)
    await rebuildCache(cache, remote, access, runAs)
    await git(cloneArgs, access, runAs)
  }
  const base = await git(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], access, runAs)
  const at = (ref: string) =>
    git(['-C', dir, 'rev-parse', '--verify', '--quiet', ref], access, runAs).catch(() => '')
  // Back in a thread (e.g. after its checkout was swept): continue its branch on GitHub,
  // or the backup made when it went quiet if that holds more.
  const pushed = Boolean(await at(`refs/remotes/origin/${branch}`))
  const restored = await restore({
    spec,
    dir,
    runAs,
    access,
    repository,
    branch,
    pushed,
    bundles: input.bundles,
  })
  if (!restored)
    await git(
      [
        '-C',
        dir,
        'checkout',
        '--quiet',
        '-b',
        branch,
        ...(pushed ? ['--track', `origin/${branch}`] : []),
      ],
      access,
      runAs,
    )
  return {
    directory: dir,
    branch,
    base,
    continued: pushed,
    ...(restored ? { restored } : {}),
    note:
      `Work on ${branch} (from ${base}). Before changing anything, read the repository's AGENTS.md, ` +
      'CLAUDE.md or README and set it up as they say (install dependencies, copy example config). ' +
      `Commit as you go and push with \`git push -u origin HEAD\`; ` +
      'only branches under brigade/ can be pushed. Open a pull request with the GitHub tool when it is ready.',
  }
}

/**
 * A new checkout of a thread: start from the backup Brigade made when the
 * thread went quiet (on GitHub, or in the bucket when the branch never reached
 * GitHub), unless the branch on GitHub moved past it. Returns where it came
 * from, or undefined when there is nothing newer than the branch.
 */
async function restore(input: {
  spec: ThreadSpec
  dir: string
  runAs: string | undefined
  access: GitAccess
  repository: string
  branch: string
  /** The thread's branch is on GitHub. */
  pushed: boolean
  bundles: BundleStore
}) {
  const { spec, dir, runAs, access, branch, pushed } = input
  const folder = backupFolder(dir)
  const wip = wipBranch(spec, folder)
  const g = (args: string[], extra?: Record<string, string>) =>
    git(['-C', dir, ...args], access, runAs, extra)
  let commit = await g(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${wip}`]).catch(
    () => '',
  )
  let from = `GitHub (${wip})`
  if (!commit) {
    if (pushed) return undefined
    const bundle = await input.bundles
      .get({
        repository: input.repository,
        sessionId: spec.sessionId,
        teammateId: spec.teammate.id,
        folder,
      })
      .catch(() => null)
    if (!bundle) return undefined
    const file = `${dir}/.git/brigade-restore.bundle`
    await run('sh', ['-c', 'cat >"$1"', 'write', file], { runAs, input: bundle })
    try {
      await g(['fetch', '--quiet', file, '+refs/brigade/backup:refs/brigade/restored'])
      commit = await g(['rev-parse', 'refs/brigade/restored'])
    } finally {
      await run('rm', ['-f', file], { runAs }).catch(() => undefined)
    }
    from = "Brigade's backup storage"
  }
  // A snapshot of uncommitted changes sits on the commit it was made from: check that out, apply it.
  const parents = (await g(['rev-list', '--parents', '-n', '1', commit])).split(' ').length - 1
  const subject = await g(['log', '-1', '--format=%s', commit])
  const snapshot = parents === 2 && subject.includes(STASH_MARK)
  const base = snapshot ? `${commit}^1` : commit
  // A backup older than what was pushed since: the branch on GitHub wins.
  if (
    pushed &&
    !(await succeeds(g(['merge-base', '--is-ancestor', `refs/remotes/origin/${branch}`, base])))
  )
    return undefined
  await g(['checkout', '--quiet', '-b', branch, base])
  if (snapshot) await g(['stash', 'apply', '--quiet', commit])
  if (pushed) await g(['branch', '--quiet', `--set-upstream-to=origin/${branch}`])
  await g(['update-ref', '-d', 'refs/brigade/restored']).catch(() => undefined)
  return `Your unpushed work in this thread was restored from ${from}. Check it with git status and git log.`
}

/**
 * Back up what a teammate has not pushed in each of its checkouts of a thread:
 * commits, and changes to tracked files as one more commit, to
 * brigade/wip/<thread>/<teammate>/<folder> on GitHub, or to the bucket when
 * GitHub will not take it (a read-only grant, say). Its own branch and files
 * are left alone. New untracked files are not backed up: they may hold secrets.
 */
export async function backup(input: {
  spec: ThreadSpec
  workDir: string
  runAs?: string
  bundles: BundleStore
}) {
  const { spec, workDir, runAs } = input
  const access = spec.git
  if (!access) return
  const found = await run('find', [workDir, '-mindepth', '2', '-maxdepth', '2', '-name', '.git'], {
    runAs,
  }).catch(() => Buffer.alloc(0))
  const author = {
    GIT_AUTHOR_NAME: access.author.name,
    GIT_AUTHOR_EMAIL: access.author.email,
    GIT_COMMITTER_NAME: access.author.name,
    GIT_COMMITTER_EMAIL: access.author.email,
  }
  for (const marker of found.toString().split('\n').filter(Boolean)) {
    const dir = marker.replace(/\/\.git$/, '')
    const folder = backupFolder(dir)
    const ref = `refs/heads/${wipBranch(spec, folder)}`
    const g = (args: string[], extra?: Record<string, string>) =>
      git(['-C', dir, ...args], access, runAs, extra)
    try {
      // Only checkouts that push through Brigade.
      const url = await g(['ls-remote', '--get-url', 'origin'])
      if (!url.startsWith(access.url)) continue
      const repository = url
        .slice(access.url.length)
        .replace(/\.git$/, '')
        .toLowerCase()
      const snapshot = await g(['stash', 'create', STASH_MARK], author)
      const commit = snapshot || (await g(['rev-parse', '--verify', '--quiet', 'HEAD']))
      // Already on GitHub (pushed, or nothing done): nothing to keep.
      if (await g(['branch', '--remotes', '--contains', commit])) continue
      try {
        await g(['push', '--quiet', '--force', 'origin', `${commit}:${ref}`])
        console.log(`backed up ${dir} to ${ref.replace(/^refs\/heads\//, '')}`)
      } catch (error) {
        // GitHub would not take it: a bundle of what it lacks, in Brigade's own storage.
        await g(['update-ref', 'refs/brigade/backup', commit])
        try {
          const bundle = await run(
            'git',
            [
              '-C',
              dir,
              'bundle',
              'create',
              '--quiet',
              '-',
              'refs/brigade/backup',
              '--not',
              '--remotes',
            ],
            { runAs },
          )
          await input.bundles.put(
            { repository, sessionId: spec.sessionId, teammateId: spec.teammate.id, folder },
            bundle,
          )
          console.log(`backed up ${dir} to Brigade's storage (GitHub refused: ${message(error)})`)
        } finally {
          await g(['update-ref', '-d', 'refs/brigade/backup']).catch(() => undefined)
        }
      }
    } catch (error) {
      console.warn(`could not back up ${dir}: ${message(error)}`)
    }
  }
}

/**
 * A repository got a push on GitHub: fetch it into the caches this computer
 * already has, with the fetch-only tokens the API sent. Creates none.
 */
export async function prefetch(
  repository: string,
  teammates: { teammateId: string; url: string; token: string }[],
) {
  if (!REPO.test(repository)) return
  const access = (t: (typeof teammates)[number]): GitAccess => ({
    url: t.url,
    token: t.token,
    author: { name: 'Brigade', email: 'brigade@brigade.invalid' },
  })
  // On a member's machine all teammates share one cache.
  const targets = CLOUD
    ? teammates.map((t) => ({ t, runAs: teammateUser(t.teammateId) }))
    : teammates.slice(0, 1).map((t) => ({ t, runAs: undefined }))
  for (const { t, runAs } of targets) {
    const dir = cachePath(repository.toLowerCase(), runAs)
    if (!(await succeeds(run('test', ['-d', dir], { runAs })))) continue
    await refreshCache(dir, `${t.url}${repository}.git`, access(t), runAs).catch((error) =>
      console.warn(
        `could not fetch ${repository} for ${runAs ?? 'this machine'}: ${message(error)}`,
      ),
    )
  }
}

/**
 * A thread folder put back from its archive: its checkouts borrow objects from
 * the teammate's caches, which may have been swept meanwhile. Fetch those again.
 * `moved`: the folder came from another computer, whose caches were elsewhere:
 * the checkouts borrow from this computer's caches instead.
 */
export async function repairCaches(
  workDir: string,
  access: GitAccess,
  runAs?: string,
  moved = false,
) {
  const markers = await findAs(runAs, [
    workDir,
    '-maxdepth',
    '4',
    '-name',
    'node_modules',
    '-prune',
    '-o',
    '-name',
    '.git',
    '-type',
    'd',
    '-print',
  ])
  for (const marker of markers) {
    const file = `${marker}/objects/info/alternates`
    const lines = (await run('cat', [file], { runAs }).catch(() => Buffer.alloc(0)))
      .toString()
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const borrowed = lines.map(alternateCache)
    let changed = false
    for (const [i, cache] of borrowed.entries()) {
      if ((await pathExists(cache, runAs)) && (await packsIntact(cache, runAs))) continue
      try {
        const url = await git(['-C', marker, 'ls-remote', '--get-url', 'origin'], access, runAs)
        if (!url.startsWith(access.url)) continue
        const repository = url.slice(access.url.length).replace(/\.git$/, '')
        if (!REPO.test(repository)) continue
        const ours = cachePath(repository.toLowerCase(), runAs)
        const relocated = (await cacheIdentity(ours)) !== (await cacheIdentity(cache))
        if (relocated && !moved) continue
        await refreshCache(ours, `${access.url}${repository}.git`, access, runAs)
        if (relocated) {
          lines[i] = `${ours}/objects`
          changed = true
        }
      } catch (error) {
        console.warn(`could not fetch ${cache} again for ${marker}: ${message(error)}`)
      }
    }
    if (changed)
      await run('tee', [file], { runAs, input: Buffer.from(`${lines.join('\n')}\n`) }).catch(
        (error) =>
          console.warn(`could not point ${marker} at this computer's cache: ${message(error)}`),
      )
  }
}

/** The teammate users on this cloud computer, or one entry for this machine's own user. */
export async function owners(): Promise<(string | undefined)[]> {
  if (!CLOUD) return [undefined]
  const names = await readdir('/home').catch(() => [] as string[])
  return names.filter((n) => /^bt-[a-z0-9]{1,28}$/.test(n))
}

/** The shared browser profile users (`bp-<id>`) on this cloud computer. */
export async function profileOwners(): Promise<string[]> {
  if (!CLOUD) return []
  const names = await readdir('/home').catch(() => [] as string[])
  return names.filter((n) => /^bp-[a-z0-9]{1,28}$/.test(n))
}

const findAs = async (runAs: string | undefined, args: string[]) =>
  (await run('find', args, { runAs }).catch(() => Buffer.alloc(0)))
    .toString()
    .split(/\r?\n/)
    .filter(Boolean)

/**
 * Free disk: remove checkouts untouched for STALE_CHECKOUT_DAYS that hold
 * nothing GitHub lacks (no changes, untracked files, stashes or unpushed
 * commits), then caches no checkout borrows from. A thread that comes back
 * checks its repository out again and continues its branch.
 */
export async function sweep(inUse: (sessionId: string) => boolean) {
  const removed: string[] = []
  for (const runAs of await owners()) {
    const threadsRoot = runAs ? `${teammateHome(runAs)}/threads` : join(HOME, 'teammates')
    const depth = runAs ? '3' : '5' // threads/<thread>/<folder>/.git, or teammates/<id>/threads/<thread>/<folder>/.git
    const markers = await findAs(runAs, [
      threadsRoot,
      '-mindepth',
      depth,
      '-maxdepth',
      depth,
      '-name',
      '.git',
      '-type',
      'd',
    ])
    const kept: string[] = []
    for (const marker of markers) {
      const dir = marker.replace(/\/\.git$/, '')
      const sessionId = dir.split('/').at(-2) ?? ''
      const g = (args: string[]) => git(['-C', dir, ...args], undefined, runAs)
      try {
        if (inUse(sessionId)) throw new Error('in use')
        const recent = await findAs(runAs, [
          marker,
          '-maxdepth',
          '1',
          '(',
          '-name',
          'index',
          '-o',
          '-name',
          'HEAD',
          '-o',
          '-name',
          'FETCH_HEAD',
          ')',
          '-mtime',
          `-${STALE_CHECKOUT_DAYS}`,
        ])
        if (recent.length > 0) throw new Error('recent')
        // --no-optional-locks: looking must not refresh the index, which would make it look recent.
        if (await g(['--no-optional-locks', 'status', '--porcelain'])) throw new Error('changes')
        if (await g(['stash', 'list'])) throw new Error('stashes')
        if (await g(['rev-list', '-n', '1', '--branches', 'HEAD', '--not', '--remotes']))
          throw new Error('unpushed commits')
        await run('rm', ['-rf', '--', dir], { runAs })
        removed.push(dir)
      } catch {
        kept.push(dir)
      }
    }
    // Caches that no remaining checkout borrows from.
    const borrowed = new Set<string>()
    for (const dir of kept) {
      const alternates = await run('cat', [`${dir}/.git/objects/info/alternates`], { runAs }).catch(
        () => Buffer.alloc(0),
      )
      for (const line of alternates.toString().split('\n'))
        if (line.trim()) borrowed.add(await cacheIdentity(alternateCache(line.trim())))
    }
    const root = cacheRoot(runAs)
    for (const cache of await findAs(runAs, [
      root,
      '-mindepth',
      '2',
      '-maxdepth',
      '2',
      '-name',
      '*.git',
      '-type',
      'd',
    ])) {
      if (borrowed.has(await cacheIdentity(cache))) continue
      const recent = await findAs(runAs, [
        cache,
        '-maxdepth',
        '1',
        '(',
        '-name',
        'FETCH_HEAD',
        '-o',
        '-name',
        'packed-refs',
        '-o',
        '-name',
        'HEAD',
        ')',
        '-mtime',
        `-${STALE_CACHE_DAYS}`,
      ])
      if (recent.length > 0) continue
      await run('rm', ['-rf', '--', cache], { runAs }).catch(() => undefined)
      removed.push(cache)
    }
    // Leftover staging folders from a cache creation or rebuild cut off by a crash.
    // Real caches always end in `.git`, so `.brigade-cache-*.tmp` never matches a repository.
    for (const leftover of await findAs(runAs, [
      root,
      '-mindepth',
      '2',
      '-maxdepth',
      '2',
      '-name',
      '.brigade-cache-*.tmp',
      '-type',
      'd',
      '-mtime',
      '+0',
    ])) {
      if (borrowed.has(await cacheIdentity(leftover))) continue
      await removeDir(leftover, runAs).catch(() => undefined)
      removed.push(leftover)
    }
  }
  for (const dir of removed) console.log(`removed ${dir}: nothing in it that GitHub lacks`)
  return removed
}

/**
 * A branch a sub-thread starts from (start_child's `repos`, docs/sub-threads.md), pushed to
 * GitHub first so that it finds it there, whatever computer it runs on. From the checkout of that
 * repository in this thread's working directory that has the branch; refused, saying so, when that
 * checkout is on it with uncommitted changes (they would not reach the sub-thread). A branch that
 * is only on GitHub is there already. Returns what it did, for the call's result.
 */
export async function pushForSubthread(input: {
  spec: ThreadSpec
  workDir: string
  runAs?: string
  repository: string
  branch: string
}) {
  const { spec, workDir, runAs } = input
  const access = spec.git
  if (!access)
    throw new Error(
      'This teammate has no GitHub connection: it cannot hand a branch to a sub-thread.',
    )
  const match = input.repository
    .trim()
    .replace(/\.git$/, '')
    .match(REPO)
  if (!match)
    throw new Error(`Give each repository as owner/name: “${input.repository}” is not one`)
  if (!BRANCH.test(input.branch)) throw new Error(`“${input.branch}” is not a branch name`)
  const repository = `${match[1]}/${match[2]}`.toLowerCase()
  for (const dir of await checkoutsIn(workDir, runAs)) {
    const g = (args: string[]) => git(['-C', dir, ...args], access, runAs)
    const url = await g(['ls-remote', '--get-url', 'origin']).catch(() => '')
    if (!url.startsWith(access.url)) continue
    const of = url
      .slice(access.url.length)
      .replace(/\.git$/, '')
      .toLowerCase()
    if (of !== repository) continue
    const local = await g(['rev-parse', '--verify', '--quiet', `refs/heads/${input.branch}`]).catch(
      () => '',
    )
    if (!local) continue
    const head = await g(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')
    // New files too (those .gitignore leaves out aside): the sub-thread would start without them.
    const changed = head === input.branch ? await g(['status', '--porcelain']) : ''
    if (changed) {
      const files = changed
        .split('\n')
        // `XY path`; the output comes trimmed, so the first line may have lost its leading space.
        .map((l) => l.replace(/^[ MTADRCU?!]{1,2} /, ''))
        .filter(Boolean)
      throw new Error(
        `${basename(dir)} has uncommitted changes on ${input.branch} (${files.slice(0, 5).join(', ')}${files.length > 5 ? `, and ${files.length - 5} more` : ''}): ` +
          'commit them (or remove what it does not need) first, so that the sub-thread gets them, then call start_child again.',
      )
    }
    await g(['push', '--quiet', 'origin', `refs/heads/${input.branch}:refs/heads/${input.branch}`])
    return { repository, branch: input.branch, pushed: true }
  }
  // Not checked out here: it must be on GitHub already.
  const remote = `${access.url}${match[1]}/${match[2]}.git`
  const onGitHub = await git(
    ['ls-remote', '--heads', remote, `refs/heads/${input.branch}`],
    access,
    runAs,
  ).catch(() => '')
  if (!onGitHub)
    throw new Error(
      `${input.branch} is neither checked out here nor on GitHub for ${repository}: check out the repository, or name a branch that exists.`,
    )
  return { repository, branch: input.branch, pushed: false }
}

/**
 * The git checkouts directly in a working directory. As the teammate's user on a cloud computer
 * (its folder is theirs); elsewhere, the runner's own, read with Node: Windows' find.exe takes
 * none of GNU find's options.
 */
async function checkoutsIn(workDir: string, runAs?: string) {
  if (runAs) {
    const found = await run(
      'find',
      [workDir, '-mindepth', '2', '-maxdepth', '2', '-name', '.git'],
      { runAs },
    ).catch(() => Buffer.alloc(0))
    return found
      .toString()
      .split('\n')
      .filter(Boolean)
      .map((marker) => marker.replace(/\/\.git$/, ''))
  }
  const entries = await readdir(workDir, { withFileTypes: true }).catch(() => [])
  const dirs: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(workDir, entry.name)
    if (
      await stat(join(dir, '.git')).then(
        () => true,
        () => false,
      )
    )
      dirs.push(dir)
  }
  return dirs
}
