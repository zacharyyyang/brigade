// An Antigravity Google account's subscription limits. Antigravity's ACP stream reports no limits;
// since CLI 1.5.22, `agy usage --json` returns the account's quota buckets read-only. Like Codex,
// the runner reads them once a turn is over, without holding it up.
//
// `agy usage` ignores --gemini-dir and GEMINI_HOME/GEMINI_DIR and reads
// $HOME/.gemini/antigravity-cli/antigravity-oauth-token (and on macOS, the login Keychain for
// $HOME unless AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1). For a Brigade-signed-in account, we run it
// with a private HOME inside the account's own folder (.usage-home, 0700) holding a 0600 copy of
// its login and AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 — away from the host's ~/.gemini and without
// touching the OS Keychain (which would otherwise pop up "Keychain Not Found" on token refresh).
// Removed with the account folder when the account is removed.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AccountRef } from '@brigade/contracts'
import { accountDir } from './accounts.js'
import type { Limits } from './codex-usage.js'
import {
  AGY_TOKEN_FILE,
  agyPath,
  agyTokenIn,
  holdAccount,
  isRemoved,
  refreshTokenOf,
} from './harness/antigravity.js'
import { harnessEnv } from './harness/env.js'

/** Longest a read may take; the process is stopped after it. */
const READ_MS = 30_000
/** Each `agy` launch unpacks ~1 GB, so read at most this often per account. */
const EVERY_MS = 5 * 60_000
/** Cap buffered output from `agy usage --json`. */
const MAX_STDOUT_BYTES = 256 * 1024
/** Private HOME inside a Brigade-signed-in account's folder for `agy usage --json`. */
export const USAGE_HOME_DIR = '.usage-home'

type RawBucket = {
  id?: unknown
  name?: unknown
  window?: unknown
  remaining_fraction?: unknown
  reset_time?: unknown
}
type RawGroup = {
  name?: unknown
  buckets?: unknown
}

const WINDOW_ORDER = new Map<string, number>([
  ['five_hour', 0],
  ['seven_day', 1],
])

/** Map Antigravity's bucket window/id to Brigade's standard window names (five_hour, seven_day). */
function windowName(bucket: RawBucket): string | undefined {
  const win = typeof bucket.window === 'string' ? bucket.window.trim().toLowerCase() : ''
  const id = typeof bucket.id === 'string' ? bucket.id.trim().toLowerCase() : ''
  if (win === '5h' || id.endsWith('-5h')) return 'five_hour'
  if (win === 'weekly' || id.endsWith('-weekly')) return 'seven_day'
  const raw = win || id
  if (!raw) return undefined
  return raw.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || undefined
}

const isThirdParty = (groupName: string, id: string) =>
  id.startsWith('3p-') || /\b(?:claude|gpt)\b/i.test(groupName)

const isGemini = (groupName: string, id: string) =>
  id.startsWith('gemini-') || (!isThirdParty(groupName, id) && /gemini/i.test(groupName))

/**
 * The Gemini quota windows in `agy usage --json`'s output; none when unreadable or empty.
 * Brigade runs only Gemini models on Antigravity, so 3p (Claude/GPT) buckets are left out.
 */
export function antigravityLimits(reply: unknown): Limits {
  const root = reply as {
    status?: unknown
    command?: { name?: unknown; data?: { groups?: unknown } }
  } | null
  if (root?.status !== 'SUCCESS' || root.command?.name !== 'usage') return []
  const groups = Array.isArray(root.command.data?.groups)
    ? (root.command.data.groups as RawGroup[])
    : []
  const all: { groupName: string; id: string; bucket: RawBucket }[] = []
  for (const group of groups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.buckets)) continue
    const groupName = typeof group.name === 'string' ? group.name : ''
    for (const raw of group.buckets) {
      if (!raw || typeof raw !== 'object') continue
      const bucket = raw as RawBucket
      const id = typeof bucket.id === 'string' ? bucket.id.trim().toLowerCase() : ''
      all.push({ groupName, id, bucket })
    }
  }
  const gemini = all.filter((e) => isGemini(e.groupName, e.id))
  const chosen = gemini.length > 0 ? gemini : all.filter((e) => !isThirdParty(e.groupName, e.id))

  const seen = new Set<string>()
  const result: Limits = []
  for (const { bucket } of chosen) {
    const remaining = bucket.remaining_fraction
    if (typeof remaining !== 'number' || !Number.isFinite(remaining)) continue
    const window = windowName(bucket)
    if (!window || seen.has(window)) continue
    seen.add(window)
    const parsedReset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN
    // Unused buckets report the Unix epoch (1970-01-01T00:00:00Z): drop it.
    const resetsAt =
      Number.isFinite(parsedReset) && parsedReset > 0 ? new Date(parsedReset).toISOString() : null
    result.push({
      window,
      utilization: Math.min(1, Math.max(0, 1 - remaining)),
      resetsAt,
    })
  }
  return result.sort(
    (a, b) => (WINDOW_ORDER.get(a.window) ?? 99) - (WINDOW_ORDER.get(b.window) ?? 99),
  )
}

/** Run `agy usage --json` once with the given environment, respecting timeout and abort signal. */
function runUsage(
  bin: string,
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'))
    const child = spawn(bin, ['usage', '--json'], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    let settled = false
    const onAbort = () => done(new Error('aborted'))
    const done = (error: Error | null, result?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (error) {
        child.stdout.destroy()
        child.kill()
        reject(error)
      } else {
        resolve(result)
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => done(new Error('Antigravity did not answer in time')), timeoutMs)
    timer.unref?.()

    let stdout = ''
    let overflow = false
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length + chunk.length > MAX_STDOUT_BYTES) {
        overflow = true
        return
      }
      stdout += chunk
    })
    child.on('error', (error) => done(error))
    child.on('close', (code) => {
      if (code !== 0) return done(new Error(`exit ${code ?? 'unknown'}`))
      if (overflow) return done(new Error('usage output exceeded size limit'))
      try {
        done(null, JSON.parse(stdout.trim()))
      } catch {
        done(new Error('invalid JSON output'))
      }
    })
  })
}

/** Copy the account's login into `<dir>/.usage-home/.gemini/antigravity-cli/antigravity-oauth-token`. */
async function syncUsageHome(dir: string, login: string): Promise<string> {
  const usageHome = join(dir, USAGE_HOME_DIR)
  await mkdir(usageHome, { recursive: true, mode: 0o700 })
  await chmod(usageHome, 0o700)
  const file = agyTokenIn(join(usageHome, '.gemini'))
  const current = await readFile(file, 'utf8').catch(() => undefined)
  if (refreshTokenOf(current) !== refreshTokenOf(login)) {
    const temp = `${file}.brigade-${randomUUID()}`
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(temp, login, { mode: 0o600 })
    await chmod(temp, 0o600)
    await rename(temp, file).catch(async (error: unknown) => {
      await rm(temp, { force: true })
      throw error
    })
  }
  return usageHome
}

/** Serialize `agy usage` launches across accounts so two ~1 GB unpacks never overlap. */
let queue: Promise<unknown> = Promise.resolve()
function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.catch(() => undefined).then(work)
  queue = run.catch(() => undefined)
  return run
}

const reads = new Map<string, Promise<Limits | null>>()
const readAt = new Map<string, number>()
const lastLogin = new Map<string, string>()

/**
 * The Antigravity account's Gemini quota limits now, or null: read too recently, CLI not
 * installed, signed out, removed, or unreadable. Never rejects, and never holds up a turn:
 * call it once the turn is over.
 */
export function readAntigravityLimits(
  account: AccountRef,
  options: {
    bin?: string
    accountDir?: string | null
    everyMs?: number
    timeoutMs?: number
  } = {},
): Promise<Limits | null> {
  if (account.provider !== 'antigravity' || isRemoved(account.id)) return Promise.resolve(null)
  const bin = options.bin ?? agyPath()
  if (!existsSync(bin)) return Promise.resolve(null)
  const key = `${account.source}:${account.id}`
  const running = reads.get(key)
  if (running) return running.then(() => null)

  const dir = options.accountDir !== undefined ? options.accountDir : accountDir(account)
  const everyMs = options.everyMs ?? EVERY_MS
  const timeoutMs = options.timeoutMs ?? READ_MS

  const read = (async (): Promise<Limits | null> => {
    let login: string | undefined
    let loginHash: string | undefined
    if (dir !== null) {
      login = await readFile(join(dir, AGY_TOKEN_FILE), 'utf8').catch(() => undefined)
      const refresh = refreshTokenOf(login)
      if (!login || !refresh) return null
      loginHash = createHash('sha256').update(refresh).digest('hex').slice(0, 16)
    }

    const sameLogin = loginHash === undefined || loginHash === lastLogin.get(key)
    if (sameLogin && Date.now() - (readAt.get(key) ?? 0) < everyMs) return null
    readAt.set(key, Date.now())
    if (loginHash !== undefined) lastLogin.set(key, loginHash)

    const hold = holdAccount(account.id)
    try {
      if (hold.signal.aborted || isRemoved(account.id)) return null
      const usageHome = dir !== null && login ? await syncUsageHome(dir, login) : undefined
      if (hold.signal.aborted || isRemoved(account.id)) {
        if (usageHome) await rm(usageHome, { recursive: true, force: true }).catch(() => undefined)
        return null
      }

      const env = harnessEnv({
        AGY_CLI_DISABLE_AUTO_UPDATE: '1',
        ...(usageHome ? { HOME: usageHome, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } : {}),
      })
      if (usageHome) {
        delete env.GEMINI_HOME
        delete env.GEMINI_DIR
      }
      const cwd = usageHome ?? homedir()

      const parsed = await enqueue(async () => {
        if (hold.signal.aborted || isRemoved(account.id)) return null
        return runUsage(bin, env, cwd, timeoutMs, hold.signal)
      })
      if (!parsed || hold.signal.aborted || isRemoved(account.id)) return null
      const limits = antigravityLimits(parsed)
      return limits.length ? limits : null
    } catch (error) {
      if (!hold.signal.aborted) {
        console.warn(
          `could not read the limits of Antigravity account ${account.id}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      return null
    } finally {
      hold.release()
    }
  })().finally(() => reads.delete(key))

  reads.set(key, read)
  return read
}
