// Teammates on Antigravity (docs/harnesses.md): Google's own CLI, `agy acp`, driven over the Agent
// Client Protocol by the AI SDK's ACP adapter (@ai-sdk/harness-acp), on a Google account with a
// Google AI plan, signed in through Brigade (accounts.ts) like a Claude or ChatGPT account.
//
// - The CLI. The runner downloads Google's build for this computer at the version pinned below,
//   checks it against the SHA-512 Google's release manifest gives, and keeps it beside the runner
//   (<install dir>/antigravity/<version>/agy), readable by every teammate. It never updates
//   itself (AGY_CLI_DISABLE_AUTO_UPDATE): a new version is a change of AGY_RELEASE here.
// - Its home. The adapter starts an installed agent with a home of its own under its bootstrap
//   folder, which Antigravity's shell commands would then run with (git's config, ssh keys and
//   the rest gone). So what it starts is a small wrapper the adapter's install writes, which gives
//   Antigravity back the teammate's home (AGY_BRIGADE_HOME) and the account's folder for its state
//   (AGY_BRIGADE_GEMINI_DIR, `--gemini-dir`), then runs the pinned CLI (AGY_BRIGADE_BIN).
// - Its login. A Brigade-signed-in account's Google login is one file, `antigravity-oauth-token`,
//   in the account's folder, readable by the runner alone (and backed up like the others:
//   account-backups.ts). Each turn copies it into the folder Antigravity runs on: the teammate's
//   own on a cloud computer (~/.accounts/<id>/.gemini), the account's on a member's machine. A
//   Google refresh token is not spent when used, so every copy stays signed in; a copy that holds
//   the same refresh token is left as it is (Antigravity may have refreshed its access token). The
//   machine's own login (a member's ~/.gemini) is used where it is, and never copied.
// - On a Mac (and Linux desktops with a keyring), Antigravity normally keeps its login in the OS
//   Keychain/keyring, one item for the whole user whatever --gemini-dir says, and reads it before
//   its folder's file: a sign-in left no file to keep (and replaced the machine's own login), and
//   a turn ran on whichever login the Keychain held. So for an account signed in through Brigade,
//   we set AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 so Antigravity reads and writes only its folder's
//   file (never probing or writing the OS Keychain, which previously popped up "Keychain Not Found"
//   when running in a private home). Machine accounts omit it and keep using the OS Keychain.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createACP } from '@ai-sdk/harness-acp'
import type { AccountRef } from '@brigade/contracts'
import { HOME as BRIGADE_HOME } from '../config.js'

const run = promisify(execFile)

/** Google's build of the CLI, pinned: what each platform downloads, and its SHA-512. */
export const AGY_RELEASE = {
  version: '1.5.22',
  base: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.22-5241614164164608',
  builds: {
    linux_x64: {
      path: 'linux-x64/cli_linux_x64.tar.gz',
      sha512:
        'eeaee801572073a8fa8c1b9faaac62fd2d7e9b76e8b9bd27d5f14707cfa5c64ee8661e08e57ebba8a25efe0714c5fe9d029a29e0412c352eb6714c9699d1fb35',
    },
    linux_arm64: {
      path: 'linux-arm/cli_linux_arm64.tar.gz',
      sha512:
        'c42f8dbf045f4041634155bcc42ad8297cbe34bf6c3e08da87cb31d9b857556496dc6bb06c57ada81e6010457c750008bacd7a4d6d599b3c951870681a857f2b',
    },
    linux_x64_musl: {
      path: 'linux-x64-musl/cli_linux_x64_musl.tar.gz',
      sha512:
        '7132d26c34b69040f63a5e73416c747a21426a7fc8b63ffd8b0c48c9b15aa01865a4e34087cbee3440f778e3c63e64fd0e9ff8a2aa7bf116c841f8eb37eda2dc',
    },
    linux_arm64_musl: {
      path: 'linux-arm-musl/cli_linux_arm64_musl.tar.gz',
      sha512:
        '12e6f0980b8a60e7af070297667f97f0874340eb4c35593cc3a82229bcfe7ea7680c628aa3619ce71e4ec7c3877242dcdeda4a8c77675d61b437478994267314',
    },
    darwin_arm64: {
      path: 'darwin-arm/cli_mac_arm64.tar.gz',
      sha512:
        '0c48778d90b3e30b90d037e5049b359f4b74c90b63bf080d68f3362808a948aaf09e5476ad114b962c0135a5a6c91a1490228266bf406d5b5d3d0aee423e2f80',
    },
    darwin_x64: {
      path: 'darwin-x64/cli_mac_x64.tar.gz',
      sha512:
        'abc9a0c92e8df23b5635fb61bd08e947d0fa333f1cc5719e24e195b54f0fae769984c4ba41607dd6c9db5c92dda2c43725daaabdf2b0b7d6fd410c42cdd18e11',
    },
  },
} as const

type Build = keyof typeof AGY_RELEASE.builds

/** This computer's build: none on Windows, where the wrapper (a shell script) cannot run. */
export function agyBuild(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  musl: boolean = isMusl(),
): Build | undefined {
  const cpu = arch === 'x64' ? 'x64' : arch === 'arm64' ? 'arm64' : undefined
  if (!cpu) return undefined
  if (platform === 'darwin') return `darwin_${cpu}`
  if (platform === 'linux') return musl ? `linux_${cpu}_musl` : `linux_${cpu}`
  return undefined
}

function isMusl() {
  if (process.platform !== 'linux') return false
  // glibc's Node reports its version; a musl build has none.
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } }
  return !report?.header?.glibcVersionRuntime
}

/** The runner's own folder (dist/..). Installs go beside it, where its updates leave them. */
const RUNNER_DIR = fileURLToPath(new URL('../..', import.meta.url))
export const AGY_INSTALL_ROOT =
  process.env.BRIGADE_ANTIGRAVITY_DIR ?? join(dirname(RUNNER_DIR.replace(/\/$/, '')), 'antigravity')

/** The longest a download may take: a stalled one fails, and the next turn tries again. */
const INSTALL_DEADLINE_MS = 10 * 60_000

/** Where the pinned CLI goes. */
export const agyPath = (root = AGY_INSTALL_ROOT) => join(root, AGY_RELEASE.version, 'agy')

let installing: Promise<string> | undefined

/**
 * The pinned CLI, downloaded and checked first when it is not there yet. One download at a time;
 * a failed one is tried again at the next call.
 */
export function installAgy(
  options: {
    root?: string
    fetchImpl?: typeof fetch
    build?: Build
    /** Called when it has to wait for the download (its own, or one already under way). */
    onInstall?: () => void
  } = {},
): Promise<string> {
  const root = options.root ?? AGY_INSTALL_ROOT
  const target = agyPath(root)
  if (existsSync(target)) return Promise.resolve(target)
  options.onInstall?.()
  const custom = options.root !== undefined
  if (installing && !custom) return installing
  const work = (async () => {
    const build = options.build ?? agyBuild()
    if (!build)
      throw new Error('Antigravity does not run on this computer yet (Linux and macOS only)')
    const { path, sha512 } = AGY_RELEASE.builds[build]
    const response = await (options.fetchImpl ?? fetch)(`${AGY_RELEASE.base}/${path}`, {
      signal: AbortSignal.timeout(INSTALL_DEADLINE_MS),
    })
    if (!response.ok)
      throw new Error(`Antigravity could not be downloaded: HTTP ${response.status}`)
    const archive = Buffer.from(await response.arrayBuffer())
    const sum = createHash('sha512').update(archive).digest('hex')
    if (sum !== sha512) throw new Error('Antigravity download does not match its checksum')
    await mkdir(dirname(target), { recursive: true, mode: 0o755 })
    // Unpacked next to where it goes, then renamed there: a runner stopped halfway leaves no
    // half-written binary where the next look would find it.
    const staging = await mkdtemp(`${target}.`)
    try {
      await writeFile(join(staging, 'agy.tar.gz'), archive)
      await run('tar', ['-xzf', 'agy.tar.gz', 'antigravity'], { cwd: staging })
      await chmod(join(staging, 'antigravity'), 0o755)
      await rename(join(staging, 'antigravity'), target)
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
    await chmod(dirname(target), 0o755)
    return target
  })()
  if (custom) return work
  installing = work
  work.catch(() => {
    if (installing === work) installing = undefined
  })
  return work
}

/** The account's Google login, in its folder: written by the sign-in, read by the runner alone. */
export const AGY_TOKEN_FILE = 'antigravity-oauth-token'
/**
 * Where a sign-in attempt runs (its own --gemini-dir, under the account's folder): never the
 * folder a turn runs on there (a member's machine, `.gemini`), whose conversations a sign-in, a
 * failed one or one cancelled, would otherwise take with it; nor another attempt's.
 */
export const signInDir = (attempt: string) => {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(attempt)) throw new Error('Invalid sign-in attempt')
  return `.signing-in-${attempt}`
}
/** Where Antigravity keeps its login under its folder (--gemini-dir). */
export const agyTokenIn = (geminiDir: string) => join(geminiDir, 'antigravity-cli', AGY_TOKEN_FILE)

/** A login's refresh token, to tell whether two copies are the same login. Never logged. */
export function refreshTokenOf(login: string | undefined): string | undefined {
  if (!login) return undefined
  try {
    const parsed = JSON.parse(login) as { token?: { refresh_token?: unknown } }
    const token = parsed.token?.refresh_token
    return typeof token === 'string' && token ? token : undefined
  } catch {
    return undefined
  }
}

/** Who a login is, as Antigravity's sign-in saved it. Never the credential. */
export function loginEmail(login: string | undefined): string | undefined {
  if (!login) return undefined
  try {
    const email = (JSON.parse(login) as { id_token_email?: unknown }).id_token_email
    return typeof email === 'string' && email.includes('@') ? email : undefined
  } catch {
    return undefined
  }
}

/** The sign-ins saving into an account's folder, one after the other (keepLogin). */
const saving = new Map<string, Promise<unknown>>()

/**
 * After Antigravity's sign-in attempt into `<dir>/<signInDir(attempt)>`: its login kept as the
 * account's one file, the rest of that folder (its logs, an empty conversation store) dropped.
 * Says who signed in. `current` says whether the attempt still stands: one a newer sign-in
 * replaced publishes nothing. Saves into one folder go one at a time, each looking at `current`
 * right before its rename, so a superseded one can never land over a newer one's login.
 */
export async function keepLogin(
  dir: string,
  attempt: string,
  current: () => boolean = () => true,
): Promise<{ email?: string }> {
  const signedIn = join(dir, signInDir(attempt))
  const before = saving.get(dir) ?? Promise.resolve()
  const save = before
    .catch(() => undefined)
    .then(async () => {
      try {
        const login = await readFile(agyTokenIn(signedIn), 'utf8').catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
          throw error
        })
        if (!login || !refreshTokenOf(login)) throw new Error('Antigravity saved no Google login')
        const temp = join(dir, `.${AGY_TOKEN_FILE}.${randomUUID()}`)
        await writeFile(temp, login, { mode: 0o600 })
        await chmod(temp, 0o600)
        if (!current()) {
          await rm(temp, { force: true })
          throw new Error('Replaced by a new sign-in')
        }
        await rename(temp, join(dir, AGY_TOKEN_FILE))
        const email = loginEmail(login)
        return email ? { email } : {}
      } finally {
        await rm(signedIn, { recursive: true, force: true })
      }
    })
  saving.set(dir, save)
  void save
    .finally(() => {
      if (saving.get(dir) === save) saving.delete(dir)
    })
    .catch(() => undefined)
  return save
}

/** A file's content as `user` reads it (a teammate's, on a cloud computer); undefined when none. */
function readAs(user: string, file: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn('sudo', ['-n', '-u', user, 'cat', '--', file], {
      cwd: '/',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let out = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d))
    child.on('error', () => resolve(undefined))
    child.on('close', (code) => resolve(code === 0 ? out : undefined))
  })
}

/** Write a private file as `user`, made anew and renamed over the old one. */
function writeAs(user: string, file: string, content: string): Promise<void> {
  const script =
    'set -e; umask 077; mkdir -p "$(dirname "$1")"; t="$1.brigade-$$"; cat >"$t"; mv -f "$t" "$1"'
  return new Promise((resolve, reject) => {
    const child = spawn('sudo', ['-n', '-u', user, 'sh', '-c', script, 'sh', file], {
      cwd: '/',
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(stderr.trim() || `exit ${code}`)),
    )
    child.stdin.on('error', () => undefined)
    child.stdin.end(content)
  })
}

/**
 * The environment a turn on Antigravity runs with (beside the account's), its login copied to
 * where it runs. `accountDir` is the account's folder (accountDir in accounts.ts), null for the
 * machine's own login; `home`, the home its commands run in (the teammate's, on a cloud computer).
 */
export async function antigravityEnv(options: {
  account: AccountRef
  accountDir: string | null
  home: string
  runAs?: string
  root?: string
  /** Tests: after the account's login is read, before its copy is written. */
  afterRead?: () => Promise<void>
}): Promise<Record<string, string>> {
  const bin = await installAgy(options.root ? { root: options.root } : {})
  const env: Record<string, string> = {
    AGY_BRIGADE_BIN: bin,
    AGY_BRIGADE_HOME: options.home,
    AGY_CLI_DISABLE_AUTO_UPDATE: '1',
  }
  if (!options.accountDir) return env
  refuseRemoved(options.account)
  const login = await readFile(join(options.accountDir, AGY_TOKEN_FILE), 'utf8').catch(() => {
    throw new Error('Not logged in: this Google account has no Antigravity login. Sign in again.')
  })
  await options.afterRead?.()
  const geminiDir = options.runAs
    ? join(options.home, '.accounts', options.account.id, '.gemini')
    : join(options.accountDir, '.gemini')
  const file = agyTokenIn(geminiDir)
  const current = options.runAs
    ? await readAs(options.runAs, file)
    : await readFile(file, 'utf8').catch(() => undefined)
  if (refreshTokenOf(current) !== refreshTokenOf(login)) {
    if (options.runAs) await writeAs(options.runAs, file, login)
    else {
      // Its own temporary file: a title run and the turn may start on the account together.
      const temp = `${file}.brigade-${randomUUID()}`
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(temp, login, { mode: 0o600 })
      await rename(temp, file).catch(async (error: unknown) => {
        await rm(temp, { force: true })
        throw error
      })
    }
  }
  // Removed meanwhile: the copy just made goes too, and nothing starts on it.
  if (removed.has(options.account.id)) {
    if (options.runAs)
      await rmAs(options.runAs, join(options.home, '.accounts', options.account.id))
    else await rm(geminiDir, { recursive: true, force: true })
    refuseRemoved(options.account)
  }
  // Bypass the OS Keychain/keyring so Antigravity reads and refreshes only this account's file.
  return {
    ...env,
    AGY_BRIGADE_GEMINI_DIR: geminiDir,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
  }
}

/**
 * Google accounts being removed, or removed: in memory, so that no work starts on one
 * (refuseRemoved) and what runs on it stops (holdAccount); and one file each in the runner's
 * folder until its login and every copy of it are gone (cleanRemoved), so a removal that failed,
 * or that a restart cut off, goes on later. One file per account: two removals never write over
 * each other's record.
 */
const removed = new Set<string>()
const REMOVED_DIR = () =>
  process.env.BRIGADE_ANTIGRAVITY_REMOVED ?? join(BRIGADE_HOME, 'antigravity-removed')
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/

/** The removals not finished yet. A folder that cannot be read fails, never reads as none. */
async function listRemoved(): Promise<string[]> {
  try {
    return (await readdir(REMOVED_DIR())).filter((id) => SAFE_ID.test(id))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/**
 * Work that uses an account's login while it runs (a turn's session, a title or memory run): a
 * removal waits for each to end before it removes the login (cleanRemoved), and aborts them.
 */
const holds = new Map<string, Set<AbortController>>()
const drainedWaiters = new Map<string, Set<() => void>>()

/** Hold the account while work runs on it; `signal` aborts when the account is removed. */
export function holdAccount(accountId: string): { release: () => void; signal: AbortSignal } {
  const controller = new AbortController()
  if (removed.has(accountId)) controller.abort(new Error('This Google account was removed'))
  const set = holds.get(accountId) ?? new Set()
  set.add(controller)
  holds.set(accountId, set)
  let released = false
  return {
    signal: controller.signal,
    release: () => {
      if (released) return
      released = true
      set.delete(controller)
      if (set.size) return
      holds.delete(accountId)
      for (const done of drainedWaiters.get(accountId) ?? []) done()
      drainedWaiters.delete(accountId)
    },
  }
}

/** Whether every hold on the account ended within `ms`. */
function drained(accountId: string, ms: number): Promise<boolean> {
  if (!holds.get(accountId)?.size) return Promise.resolve(true)
  return new Promise((resolve) => {
    const waiters = drainedWaiters.get(accountId) ?? new Set()
    const done = () => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      waiters.delete(done)
      resolve(false)
    }, ms)
    timer.unref?.()
    waiters.add(done)
    drainedWaiters.set(accountId, waiters)
  })
}

/**
 * Nothing new starts on this account from now on, and what runs on it is told to stop. Its
 * removal is recorded (the runner's folder), until cleanRemoved finishes it.
 */
export async function fenceRemoved(accountId: string) {
  if (!SAFE_ID.test(accountId)) throw new Error('Invalid account id')
  removed.add(accountId)
  for (const controller of holds.get(accountId) ?? [])
    controller.abort(new Error('This Google account was removed'))
  await mkdir(REMOVED_DIR(), { recursive: true, mode: 0o700 })
  await writeFile(join(REMOVED_DIR(), accountId), '')
}

/** Refuse work on an account being removed. */
export function refuseRemoved(account: Pick<AccountRef, 'id' | 'provider'>) {
  if (account.provider === 'antigravity' && removed.has(account.id))
    throw new Error('Not logged in: this Google account was removed.')
}

/** Whether the account is being removed (its sessions stop when they find it so). */
export const isRemoved = (accountId: string) => removed.has(accountId)

/**
 * Finish each recorded removal: once no work holds the account (within `drainMs`), its login in
 * `accountsDir`, then on a cloud computer (`copies`) the teammates' copies (removeTeammateCopies),
 * and only then its record. Throws with what is not done yet, kept for the next try.
 */
export async function cleanRemoved(options: {
  accountsDir: string
  copies: boolean
  homes?: string
  drainMs?: number
}) {
  const failed: string[] = []
  for (const id of await listRemoved()) {
    // After a restart too: nothing starts on it before it is gone.
    removed.add(id)
    try {
      if (!(await drained(id, options.drainMs ?? 60_000)))
        throw new Error('work on it has not stopped yet')
      await rm(join(options.accountsDir, id), { recursive: true, force: true })
      if (options.copies) await removeTeammateCopies(id, options.homes)
      await rm(join(REMOVED_DIR(), id), { force: true })
    } catch (error) {
      failed.push(`${id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (failed.length) throw new Error(`Antigravity logins not removed: ${failed.join('; ')}`)
}

/** Remove a folder as `user`; rejects when it is still there. */
function rmAs(user: string, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('sudo', ['-n', '-u', user, 'rm', '-rf', '--', path], {
      cwd: '/',
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`${user}: ${stderr.trim() || `exit ${code}`}`)),
    )
  })
}

/**
 * A removed account's copies of its login, and all Antigravity kept for it, in teammates' homes on
 * a cloud computer (antigravityEnv): each teammate's ~/.accounts/<id>, removed as that teammate.
 */
export async function removeTeammateCopies(accountId: string, homes = '/home') {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(accountId)) throw new Error('Invalid account id')
  const users = (await readdir(homes)).filter((u) => /^bt-[a-z0-9]{1,28}$/.test(u))
  const results = await Promise.allSettled(
    users.map((user) => rmAs(user, join(homes, user, '.accounts', accountId))),
  )
  const failed = results.flatMap((r) =>
    r.status === 'rejected'
      ? [r.reason instanceof Error ? r.reason.message : String(r.reason)]
      : [],
  )
  if (failed.length) throw new Error(failed.join('; '))
}

/** Whether the machine's own Antigravity is signed in (a member's ~/.gemini), never read. */
export const machineAgyLogin = (home = homedir()) => existsSync(agyTokenIn(join(home, '.gemini')))

/**
 * What the adapter's install writes as the agent it starts: the wrapper that gives Antigravity
 * back the teammate's home and the account's folder (see the top of this file). Run by the
 * adapter's install script, in its own home (`$HOME/.local/bin` is where it looks).
 */
export const WRAPPER_INSTALL = `mkdir -p "$HOME/.local/bin"
cat >"$HOME/.local/bin/agy" <<'AGY'
#!/bin/sh
# Brigade: Antigravity in the teammate's own home, on the account's folder (harness/antigravity.ts).
[ -n "\${AGY_BRIGADE_HOME:-}" ] && export HOME="$AGY_BRIGADE_HOME"
[ -n "\${AGY_BRIGADE_BIN:-}" ] || { echo "Antigravity is not installed" >&2; exit 127; }
if [ -n "\${AGY_BRIGADE_GEMINI_DIR:-}" ]; then
  exec "$AGY_BRIGADE_BIN" "$@" --gemini-dir "$AGY_BRIGADE_GEMINI_DIR"
fi
exec "$AGY_BRIGADE_BIN" "$@"
AGY
chmod 755 "$HOME/.local/bin/agy"`

/** The MCP server the ACP adapter serves Brigade's tools through, as Antigravity names its tools. */
const HOST_SERVER = 'ai-sdk-harness-tools'
/** Antigravity's built-in wrapper tool for invoking lazy-loaded MCP tools. */
const LAZY_MCP_TOOL = 'call_mcp_tool'
/** What Antigravity adds to every tool call's input: its one-line summary for its own UI. */
const ADDED_INPUT = ['toolSummary']

/** An MCP tool's call, as Antigravity names it: `mcp_<server>_<tool>`. */
export function mcpToolOf(name: string | null | undefined, server: string): string | undefined {
  const prefix = `mcp_${server}_`
  return name?.startsWith(prefix) ? name.slice(prefix.length) : undefined
}

/** A tool call's input, without what Antigravity adds to it. */
export function callInput(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const input = { ...(raw as Record<string, unknown>) }
  for (const key of ADDED_INPUT) delete input[key]
  return input
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function parseLazyMcpArguments(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return {}
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return {}
    try {
      return callInput(JSON.parse(trimmed))
    } catch {
      return undefined
    }
  }
  return callInput(raw)
}

/** Whether an ACP tool call from Antigravity invokes an MCP tool (eager `mcp_*` or lazy `call_mcp_tool`). */
export function isAntigravityMcpToolCall(toolCall: { name?: string | null }): boolean {
  return toolCall.name === LAZY_MCP_TOOL || /^mcp_/.test(toolCall.name ?? '')
}

/**
 * Resolves an Antigravity ACP tool call to a Brigade host tool so `@ai-sdk/harness-acp` authorizes
 * its host-tool relay request and suppresses the duplicate raw ACP update. Supports both eager
 * (`mcp_<server>_<tool>`) and lazy (`call_mcp_tool` with `ServerName`, `ToolName`, `Arguments`)
 * invocations.
 */
export function resolveAntigravityHostToolCall(options: {
  readonly toolCall: { readonly name?: string | null; readonly rawInput?: unknown }
  readonly serverName?: string
  readonly toolNames: readonly string[]
}): { readonly toolName: string; readonly input: Record<string, unknown> } | undefined {
  const hostServer = options.serverName || HOST_SERVER
  const directTool = mcpToolOf(options.toolCall.name, hostServer)
  if (directTool) {
    if (!options.toolNames.includes(directTool)) return undefined
    const input = callInput(options.toolCall.rawInput)
    return input ? { toolName: directTool, input } : undefined
  }
  if (options.toolCall.name !== LAZY_MCP_TOOL) return undefined
  const raw = callInput(options.toolCall.rawInput)
  if (!raw) return undefined
  const targetServer = stringField(raw, 'ServerName', 'serverName', 'server_name')
  const rawTool = stringField(raw, 'ToolName', 'toolName', 'tool_name')
  if (targetServer !== hostServer || !rawTool) return undefined
  const toolName = mcpToolOf(rawTool, hostServer) ?? rawTool
  if (!options.toolNames.includes(toolName)) return undefined
  const rawArgs =
    'Arguments' in raw
      ? raw.Arguments
      : 'arguments' in raw
        ? raw.arguments
        : 'args' in raw
          ? raw.args
          : undefined
  const input = parseLazyMcpArguments(rawArgs)
  return input ? { toolName, input } : undefined
}

/** An MCP server of Brigade's (the browser), as ACP takes it: its env a list of pairs. */
export function acpMcpServer(server: unknown): Record<string, unknown> {
  const s = server as { type?: string; command?: string; args?: string[]; env?: unknown }
  if (s.type !== undefined && s.type !== 'stdio') return s as Record<string, unknown>
  const env: { name: string; value: string }[] = Array.isArray(s.env)
    ? [...(s.env as { name: string; value: string }[])]
    : Object.entries((s.env ?? {}) as Record<string, string>).map(([name, value]) => ({
        name,
        value,
      }))
  return { command: s.command, args: s.args ?? [], env }
}

/**
 * The ACP clientApp passed to `@ai-sdk/harness-acp`, pinned so upgrading the package does not
 * change its default `version` (the package's own version), which the adapter hashes into
 * `agentIdentity` and rejects mismatched parked sessions on. Matches 1.0.142 so sessions saved
 * under 1.0.142 — or across a rollback to it — share the same identity.
 */
export const AGY_CLIENT_APP = { name: 'ai-sdk-harness-acp', version: '1.0.142' } as const

/**
 * The `agentIdentity` digest `@ai-sdk/harness-acp` computes for `createAntigravityHarness` with
 * `clientApp`. Checked against the adapter itself in `antigravity.test.ts` so any upstream change
 * to its formula is caught before shipping.
 */
export function antigravityAgentIdentity(
  clientApp: { readonly name: string; readonly version: string } = AGY_CLIENT_APP,
): string {
  // Keys in alphabetical order, matching @ai-sdk/harness-acp's canonicalFingerprint.
  const payload = {
    acpVersion: 'v1',
    args: ['acp', '--disable-telemetry'],
    clientApp: { name: clientApp.name, version: clientApp.version },
    clientCapabilities: null,
    environment: { credential: [], forwarded: [], literal: {} },
    executable: 'agy',
    harnessId: 'antigravity',
    modelMapping: { path: 'modelId', type: 'session-model' },
    nonTextContentTypes: ['image'],
    permissionModeMapping: null,
    providerAuthentication: null,
    source: { command: WRAPPER_INSTALL, type: 'install-command' },
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

const CURRENT_AGENT_IDENTITY = antigravityAgentIdentity()

/**
 * Update a saved Antigravity resume state's `agentIdentity` to the current one so threads parked
 * under an earlier `@ai-sdk/harness-acp` version (before `AGY_CLIENT_APP` was pinned, when each
 * package bump changed the default `clientApp.version`) still resume their existing ACP session.
 */
export function antigravityResume(resume: unknown): unknown {
  if (!resume || typeof resume !== 'object' || Array.isArray(resume)) return resume
  const state = resume as {
    harnessId?: unknown
    data?: unknown
    continueFrom?: { harnessId?: unknown; data?: unknown }
  }
  const patch = <T extends { harnessId?: unknown; data?: unknown }>(entry: T): T => {
    if (
      entry.harnessId !== 'antigravity' ||
      !entry.data ||
      typeof entry.data !== 'object' ||
      Array.isArray(entry.data)
    )
      return entry
    const data = entry.data as Record<string, unknown>
    if (typeof data.agentIdentity !== 'string' || data.agentIdentity === CURRENT_AGENT_IDENTITY)
      return entry
    return { ...entry, data: { ...data, agentIdentity: CURRENT_AGENT_IDENTITY } }
  }
  const top = patch(state)
  const cont =
    state.continueFrom &&
    typeof state.continueFrom === 'object' &&
    !Array.isArray(state.continueFrom)
      ? patch(state.continueFrom)
      : state.continueFrom
  if (top === state && cont === state.continueFrom) return resume
  return { ...top, ...(cont !== undefined ? { continueFrom: cont } : {}) }
}

/** The harness: Antigravity's ACP server, with Brigade's tools and the browser as MCP servers. */
export function createAntigravityHarness(options: { mcpServers: Record<string, unknown> }) {
  return createACP({
    harnessId: 'antigravity',
    clientApp: AGY_CLIENT_APP,
    source: { type: 'install-command', command: WRAPPER_INSTALL },
    executable: 'agy',
    args: ['acp', '--disable-telemetry'],
    mcpServers: Object.fromEntries(
      Object.entries(options.mcpServers).map(([name, server]) => [name, acpMcpServer(server)]),
    ),
    // The thinking level is part of the model's id (antigravityModelId): session/set_model.
    modelMapping: { type: 'session-model', path: 'modelId' },
    // The teammate's own instructions, after Brigade's (AGENTS.md, which Antigravity reads), in
    // its system prompt.
    instructionMapping: { type: 'session-meta', path: ['antigravity', 'systemPrompt', 'append'] },
    isMcpToolCall: isAntigravityMcpToolCall,
    resolveHostToolCall: resolveAntigravityHostToolCall,
    // Screenshots from the browser and image results reach the model.
    nonTextContentTypes: ['image'],
  })
}
