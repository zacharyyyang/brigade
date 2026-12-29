// Device simulator tools (expo-device-hub and agent-device), installed on first use rather than
// carried in the runner's bundle.
//
// expo-device-hub (~38 MB unpacked, with sharp and node-datachannel) would push the runner bundle
// past the 25 MiB Worker asset limit (#849, #888). As with Pi (pi-package.ts), the bundle carries
// only the manifest and lockfile (apps/runner/devices/). On first use the runner installs that
// exact tree with the pnpm it carries (`--frozen-lockfile --ignore-scripts`: pnpm verifies every
// package against the SHA-512 integrity in pnpm-lock.yaml), beside the runner
// (<install dir>/devices/<lockfile hash>), so runner updates keep the install.
//
// expo-device-hub wraps serve-sim and serve-emu (Apache-2.0); their LICENSE and NOTICE files stay
// intact inside the installed tree.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { movableInstall } from '../windows.js'

const run = promisify(execFile)

/** The runner's own folder (dist/..), where the bundle keeps devices/package.json and pnpm-lock.yaml. */
const RUNNER_DIR = fileURLToPath(new URL('../..', import.meta.url))
export const DEVICE_MANIFEST_DIR = join(RUNNER_DIR, 'devices')

/** Where installs go: beside the runner (<install dir>/devices), not inside it, so updates keep them. */
export const DEVICE_INSTALL_ROOT = join(dirname(RUNNER_DIR.replace(/\/$/, '')), 'devices')

/** Longest an install may take: a stalled one fails, and the next call tries again. */
export const DEVICE_INSTALL_DEADLINE_MS = 5 * 60_000

const HUB_ENTRY = ['node_modules', 'expo-device-hub', 'dist', 'server', 'cli.mjs'] as const
const AGENT_ENTRY = ['node_modules', 'agent-device', 'bin', 'agent-device.mjs'] as const
const SERVE_SIM_NOTICE = [
  'node_modules',
  'expo-device-hub',
  'vendor',
  'serve-sim',
  'NOTICE',
] as const
const SENTINEL = '.install-complete'

export type DeviceToolchain = {
  readonly dir: string
  readonly lockHash: string
  readonly hubEntryPath: string
  readonly agentDeviceEntryPath: string
}

/** Deterministic install directory for a given lockfile: one folder per lockfile hash. */
export async function deviceInstallDir(
  manifestDir = DEVICE_MANIFEST_DIR,
  root = DEVICE_INSTALL_ROOT,
) {
  const lock = await readFile(join(manifestDir, 'pnpm-lock.yaml'))
  const lockHash = createHash('sha256').update(lock).digest('hex').slice(0, 16)
  return { dir: join(root, lockHash), lockHash }
}

/** Resolve entries from a completed install folder, verifying the sentinel and Apache-2.0 NOTICE. */
export async function installedToolchainIn(
  dir: string,
  lockHash: string,
): Promise<DeviceToolchain | undefined> {
  const sentinel = await readFile(join(dir, SENTINEL), 'utf8').catch(() => undefined)
  if (sentinel?.trim() !== lockHash) return undefined
  const hubEntryPath = join(dir, ...HUB_ENTRY)
  const agentDeviceEntryPath = join(dir, ...AGENT_ENTRY)
  if (!existsSync(hubEntryPath) || !existsSync(agentDeviceEntryPath)) return undefined
  // Preserve Apache-2.0 attribution for vendored serve-sim.
  if (!existsSync(join(dir, ...SERVE_SIM_NOTICE))) return undefined
  return { dir, lockHash, hubEntryPath, agentDeviceEntryPath }
}

/** pnpm's CLI, from the runner's own dependencies (the bundle carries it). */
function pnpmCli() {
  return join(dirname(createRequire(import.meta.url).resolve('pnpm')), 'bin', 'pnpm.cjs')
}

async function installToolchain(
  manifestDir: string,
  dir: string,
  lockHash: string,
  deadlineMs: number,
) {
  await mkdir(dirname(dir), { recursive: true, mode: 0o755 })
  const staging = await mkdtemp(`${dir}.`)
  try {
    for (const file of ['package.json', 'pnpm-lock.yaml'])
      await copyFile(join(manifestDir, file), join(staging, file))
    await run(
      process.execPath,
      [
        pnpmCli(),
        'install',
        '--frozen-lockfile',
        '--prod',
        '--ignore-workspace',
        ...movableInstall(),
        // Prebuilt native addons (@img/sharp-*, @node-datachannel/*) are optional deps; no scripts run.
        '--ignore-scripts',
        '--reporter=silent',
      ],
      {
        cwd: staging,
        timeout: deadlineMs,
        maxBuffer: 16 * 1024 * 1024,
      },
    ).catch((error: { stderr?: string; killed?: boolean; message?: string }) => {
      const why = error.killed
        ? `no end within ${Math.round(deadlineMs / 1000)} seconds`
        : (error.stderr?.trim().split('\n').slice(-3).join(' ') ?? error.message ?? String(error))
      throw new Error(`Device tools could not be installed: ${why}`)
    })
    await writeFile(join(staging, SENTINEL), `${lockHash}\n`, 'utf8')
    if (!(await installedToolchainIn(staging, lockHash)))
      throw new Error(
        'Device tools were installed, but required entry points or NOTICE files are missing',
      )
    await rm(dir, { recursive: true, force: true })
    await rename(staging, dir)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

let installing: Promise<DeviceToolchain> | undefined

/**
 * Ensures the lockfile-pinned device tools (expo-device-hub and agent-device) are installed.
 * Concurrent callers share one install; a failed install is retried on the next call.
 */
export function ensureDeviceToolchain(
  options: {
    manifestDir?: string
    root?: string
    deadlineMs?: number
  } = {},
): Promise<DeviceToolchain> {
  const custom = options.manifestDir !== undefined || options.root !== undefined
  if (installing && !custom) return installing
  const work = (async () => {
    const manifestDir = options.manifestDir ?? DEVICE_MANIFEST_DIR
    const root = options.root ?? DEVICE_INSTALL_ROOT
    const { dir, lockHash } = await deviceInstallDir(manifestDir, root)
    let ready = await installedToolchainIn(dir, lockHash)
    if (!ready) {
      await installToolchain(
        manifestDir,
        dir,
        lockHash,
        options.deadlineMs ?? DEVICE_INSTALL_DEADLINE_MS,
      )
      ready = await installedToolchainIn(dir, lockHash)
    }
    if (!ready) throw new Error('Device tools were installed, but could not be verified')
    return ready
  })()
  if (custom) return work
  installing = work
  work.catch(() => {
    if (installing === work) installing = undefined
  })
  return work
}
