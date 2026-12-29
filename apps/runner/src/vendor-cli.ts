// The vendor CLIs that sign accounts in and read their limits: `claude` and `codex`. On macOS and
// Linux, the ones on the PATH, as the person installed them, except a Codex sign-in; when none is
// (a Mac with only the Claude app, which has no `claude` command: a sign-in failed with "spawn
// claude ENOENT"), the harnesses' copy, as on Windows. On Windows,
// where the people Brigade runs for rarely have them, and for a Codex sign-in anywhere (`own`),
// the copies the harnesses install for their turns anyway, in the same folder
// (~/.ai-sdk-harness/.harness-bootstrap/<harness>), installed by the sign-in when missing: the
// same files and the same `pnpm install`, so a turn's bootstrap finds them there, with nothing
// downloaded twice. A Mac's own `codex` can be older than the sign-in's flags: Codex before
// October 2025 has no `login --device-auth`, and a sign-in on it failed at once with its usage.
// Turns themselves always run the harnesses' copies (harness/index.ts).
import { execFile } from 'node:child_process'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { findNativePrograms } from '@ai-sdk/harness/agent'
import { harnessEnv } from './harness/env.js'
import { WINDOWS } from './windows.js'

export type Vendor = 'claude' | 'codex'

const require = createRequire(import.meta.url)

/** What each harness package's bootstrap writes, and where its CLI is once installed. */
const VENDORS = {
  claude: {
    harness: '@ai-sdk/harness-claude-code',
    dir: 'claude-code',
    files: ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'],
    cli: ['node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'],
    node: false,
  },
  codex: {
    harness: '@ai-sdk/harness-codex',
    dir: 'codex',
    files: ['package.json', 'pnpm-lock.yaml'],
    cli: ['node_modules', '@openai', 'codex', 'bin', 'codex.js'],
    node: true,
  },
} as const

/** Where a harness package keeps its bridge's files: pnpm-lock.yaml is pnpm-lockfile.yaml there. */
const asset = (harness: string, file: string) =>
  join(
    dirname(require.resolve(harness)),
    'bridge',
    file === 'pnpm-lock.yaml' ? 'pnpm-lockfile.yaml' : file,
  )

/** The harnesses' install folder for a vendor (HarnessAgent's state directory, in the home). */
export const bootstrapDir = (vendor: Vendor, home = homedir()) =>
  join(home, '.ai-sdk-harness', '.harness-bootstrap', VENDORS[vendor].dir)

/** The installed CLI, if it is. */
function installed(vendor: Vendor, home?: string): [string, string[]] | undefined {
  const cli = join(bootstrapDir(vendor, home), ...VENDORS[vendor].cli)
  try {
    const file = statSync(cli)
    if (!file.isFile()) return undefined
    // The Claude package ships a 500-byte shell script as bin/claude.exe. If its optional
    // native download failed, postinstall still succeeds and Windows gets "spawn UNKNOWN".
    // The real executable is hundreds of MB on every platform.
    if (vendor === 'claude' && file.size < 4096) return undefined
    // Codex's command is a script that starts its native program, from an optional package too:
    // without it, it is there and exits at once.
    if (
      vendor === 'codex' &&
      findNativePrograms(bootstrapDir(vendor, home), ['@openai/codex']).missing.length > 0
    )
      return undefined
  } catch {
    // Reading machine logins at connect must also work without access to the install.
    return undefined
  }
  return VENDORS[vendor].node ? [process.execPath, [cli]] : [cli, []]
}

const installing = new Map<Vendor, Promise<void>>()

/** Install a vendor's CLI as the harness's bootstrap does: its files, then `pnpm install`. */
async function install(vendor: Vendor) {
  const dir = bootstrapDir(vendor)
  await mkdir(dir, { recursive: true })
  for (const file of VENDORS[vendor].files)
    await writeFile(join(dir, file), readFileSync(asset(VENDORS[vendor].harness, file)))
  const pnpm = join(dirname(require.resolve('pnpm')), 'bin', 'pnpm.cjs')
  const run = (...args: string[]) =>
    new Promise<void>((resolve, reject) =>
      execFile(
        process.execPath,
        [pnpm, ...args, '--store-dir', '.pnpm-store'],
        { cwd: dir, env: harnessEnv(), windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        (error, _stdout, stderr) =>
          error
            ? reject(
                new Error(
                  `Could not install ${vendor}: ${stderr.trim().slice(-300) || error.message}`,
                ),
              )
            : resolve(),
      ),
    )
  await run('install', '--frozen-lockfile')
  if (vendor === 'claude' && !installed(vendor)) {
    // A retry can fetch the missing package without re-running the wrapper's postinstall.
    // Let the vendor place the correct binary for this machine.
    await run('rebuild', '@anthropic-ai/claude-code')
    if (!installed(vendor))
      throw new Error(
        'Claude Code could not finish installing. Check your connection and try again.',
      )
  }
  if (vendor === 'codex' && !installed(vendor)) {
    // From nothing: pnpm leaves a package it takes for installed as it is. What it downloaded
    // stays in its store.
    await rm(join(dir, 'node_modules'), { recursive: true, force: true, maxRetries: 5 })
    await run('install', '--frozen-lockfile')
    if (!installed(vendor))
      throw new Error('Codex could not finish installing. Check your connection and try again.')
  }
}

/** Whether a command of that name is on the PATH (the person's, harness/env.ts usePersonPath). */
export function onPath(name: string, path = process.env.PATH ?? ''): boolean {
  return path.split(delimiter).some((dir) => {
    if (!dir) return false
    const file = join(dir, name)
    try {
      if (!statSync(file).isFile()) return false
      accessSync(file, constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

/**
 * The command that runs a vendor's CLI, and the arguments it starts with: its name on macOS and
 * Linux when it is on the PATH; on Windows, with `own` on any system, or when the PATH has none,
 * the harnesses' copy, installed first when `install` and missing. Undefined when that copy is
 * wanted, is not installed and `install` is false.
 */
export async function vendorCli(
  vendor: Vendor,
  options: {
    install?: boolean
    own?: boolean
    path?: string
    /** Called when it has to wait for that install (its own, or one already under way). */
    onInstall?: () => void
  } = {},
): Promise<[string, string[]] | undefined> {
  if (!WINDOWS && !options.own && onPath(vendor, options.path)) return [vendor, []]
  let pending = installing.get(vendor)
  // A concurrent install can still be writing the binary. Never run it halfway through.
  const found = pending ? undefined : installed(vendor)
  if (found || !options.install) return found
  options.onInstall?.()
  if (!pending) {
    pending = install(vendor).finally(() => installing.delete(vendor))
    installing.set(vendor, pending)
  }
  await pending
  return installed(vendor)
}

/**
 * Off Windows, a machine with neither the vendor's command nor the harnesses' copy: one with only
 * the Claude app, whose Claude Code login (from another tool, or the Claude app's Code) only a
 * claude can read. Such a runner installs its copy (installOwnClaude) and reads its logins again.
 */
export const missingCli = (vendor: Vendor, path?: string) =>
  !WINDOWS && !onPath(vendor, path) && !installed(vendor)
