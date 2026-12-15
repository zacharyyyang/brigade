// Where Codex keeps the threads it runs on the machine's own ChatGPT login (a member's computer).
// Codex saves each thread (sessions/, its state database) in its home, ~/.codex, which the
// person's own Codex apps read too: ChatGPT's and Codex's desktop apps listed every Brigade
// thread as one of theirs. So those turns run in a home of Brigade's own that shares only what
// makes them the same Codex: the login, the person's config and instructions, linked.
//
// Codex keeps a linked auth.json linked: it writes its refreshed tokens to the link's target and
// takes that target's commit lock (codex-rs/login, storage_file.rs and storage_commit.rs), so
// both homes stay signed in to the one login. A login in the system's keyring is keyed by its
// home's path, which another home cannot read: those turns stay in ~/.codex, as do threads
// already started there (their conversation is in its sessions), and Windows, where a link needs
// rights a person may not have. Its state database stays in it too (codexHomeEnv), even when the
// person's config puts theirs elsewhere (sqlite_home): there it would list Brigade's threads.
import { lstat, mkdir, readdir, readFile, readlink, rm, symlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HOME } from './config.js'

/** The machine's own Codex home: the person's, where their own Codex apps look. */
export const machineCodexHome = () => process.env.CODEX_HOME || join(homedir(), '.codex')

/** Brigade's own Codex home for the machine's login. */
export const BRIGADE_CODEX_HOME = join(HOME, 'codex-home')

/**
 * What Brigade's home shares with the machine's: its login, and what the person set for Codex
 * (config.toml, their instructions and skills), as turns ran with them in ~/.codex.
 */
const SHARED = ['auth.json', 'config.toml', 'AGENTS.md', 'AGENTS.override.md', 'skills']

/** A login kept somewhere else than auth.json (keyring, auto, ephemeral): not shareable by a link. */
const NOT_FILE_STORE = /^\s*cli_auth_credentials_store\s*=\s*["'](?!file["'])/m

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  )

/** Whether a new thread can run in Brigade's home: the machine's login is a file it can link to. */
async function isolatable(machine: string) {
  const auth = await lstat(join(machine, 'auth.json')).catch(() => undefined)
  if (!auth || !(auth.isFile() || auth.isSymbolicLink())) return false
  const config = await readFile(join(machine, 'config.toml'), 'utf8').catch(() => '')
  return !NOT_FILE_STORE.test(config)
}

/**
 * Link what is shared into Brigade's home, once each: a file the person adds later is linked on
 * the next turn. Concurrent turns may link the same file: the second finds it there.
 */
async function link(machine: string, own: string) {
  await mkdir(own, { recursive: true, mode: 0o700 })
  for (const name of SHARED) {
    const target = join(machine, name)
    const path = join(own, name)
    const at = await lstat(path).catch(() => undefined)
    if (name === 'auth.json') {
      // The login must be the machine's own, never a copy that could fall behind its refreshes.
      if (at?.isSymbolicLink() && (await readlink(path).catch(() => '')) === target) continue
      if (at) await rm(path, { force: true })
    } else if (at || !(await exists(target))) continue
    await symlink(target, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
  }
}

/**
 * Whether a Codex home has a saved thread by this id: sessions/YYYY/MM/DD/rollout-…-<id>.jsonl,
 * or .jsonl.zst once Codex compressed it.
 */
export async function hasThread(home: string, threadId: string) {
  const ends = [`-${threadId}.jsonl`, `-${threadId}.jsonl.zst`]
  const found = (names: string[]) => names.some((name) => ends.some((end) => name.endsWith(end)))
  const list = (dir: string) => readdir(dir).catch(() => [] as string[])
  for (const root of ['sessions', 'archived_sessions']) {
    const base = join(home, root)
    if (found(await list(base))) return true
    for (const year of await list(base))
      for (const month of await list(join(base, year)))
        for (const day of await list(join(base, year, month)))
          if (found(await list(join(base, year, month, day)))) return true
  }
  return false
}

/**
 * The environment of a turn in that home, with Codex's state database there too, whatever the
 * runner's environment (CODEX_SQLITE_HOME) or the person's config.toml (sqlite_home, which wins
 * over that variable) says: Brigade's Codex bridge starts app-server with it as a --config
 * (BRIGADE_CODEX_SQLITE_HOME, patches/@ai-sdk__harness-codex), which wins over both.
 */
export const codexHomeEnv = (home: string | undefined): Record<string, string> =>
  home ? { CODEX_HOME: home, CODEX_SQLITE_HOME: home, BRIGADE_CODEX_SQLITE_HOME: home } : {}

/**
 * The CODEX_HOME a turn on the machine's own Codex login runs with: Brigade's own, or undefined
 * for the machine's (~/.codex). `threadId`: the Codex thread it resumes, whose home it keeps.
 */
export async function machineCodexEnv(
  threadId?: string,
  options: { platform?: NodeJS.Platform; machine?: string; own?: string } = {},
): Promise<string | undefined> {
  const {
    platform = process.platform,
    machine = machineCodexHome(),
    own = BRIGADE_CODEX_HOME,
  } = options
  if (platform === 'win32') return undefined
  if (threadId) {
    // A thread goes on in the home its conversation is in, whatever changed since: Brigade's...
    if (await hasThread(own, threadId)) {
      await link(machine, own).catch((error) =>
        console.warn(`could not link Codex's login into ${own}: ${String(error)}`),
      )
      return own
    }
    // ...or the machine's, where threads started before Brigade had its own.
    if (await hasThread(machine, threadId)) return undefined
  }
  if (!(await isolatable(machine))) return undefined
  try {
    await link(machine, own)
    return own
  } catch (error) {
    console.warn(`Codex runs in ${machine}: could not link its login (${String(error)})`)
    return undefined
  }
}
