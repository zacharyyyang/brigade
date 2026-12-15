// Windows machines at boat (docs/windows-vms.md): a boat VM made from a Windows template, a
// snapshot of a VM where `winvm build` installed Windows (QEMU under KVM, dockur/windows) once.
// A copy boots that Windows in about a minute instead of installing it for an hour or more.
import { execCommand, waitUntilReady } from '@boatdev/sdk'
import type { ComputerRef, ComputerSize, ExecResult, HostedPort } from '../types.js'
import { boatClient, createBoatProvider } from './index.js'

const PROVIDER = 'boat'
const SIZES: Record<ComputerSize, 'small' | 'default' | 'large'> = {
  '2x4': 'small',
  '4x8': 'default',
  '8x16': 'large',
}

/** The port of Windows' screen in a browser (dockur's web viewer), on the Linux VM. */
export const WINDOWS_VIEWER_PORT = 8006

/** boat runs one command for at most 600 s; `winvm up` gets less, to answer before that. */
const BOOT_SECONDS = 540
const COMMAND_SECONDS = 600

/** How long a new copy may take to have its template's disk copied in, asking every `everyMs`. */
export const WINDOWS_HYDRATE_WAIT = { forMs: 30 * 60_000, everyMs: 5_000 }

/**
 * A PowerShell script as `powershell -EncodedCommand` takes it (base64 of UTF-16LE), so no shell
 * between here and Windows (bash, ssh, PowerShell itself) reads its quotes or `$`. Progress bars
 * are off: in a session without a console, PowerShell writes them to stderr as CLIXML.
 * Windows caps a command line at 32,767 characters, so a script of about 12,000 at most: copy a
 * longer one in (`winvm cp`) and run the file.
 */
export function encodePowerShell(script: string): string {
  const full = `$ProgressPreference = 'SilentlyContinue'\n${script}`
  return Buffer.from(full, 'utf16le').toString('base64')
}

/** The command that runs `script` in Windows, from the Linux VM. */
export function windowsCommand(script: string): string {
  return `winvm ssh powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(script)}`
}

/** Where a new copy is while it comes up (create's `onStep`). */
export type WindowsStep = 'created' | 'ready' | 'hydrated' | 'booted'

export interface WindowsMachines {
  /**
   * Make a VM from `template` (a named snapshot of this boat account, or a share code `bsh_…`
   * another account made) and boot its Windows: answers once Windows answers over SSH.
   * The same `key` again gives the same VM: a retry makes no second one.
   */
  create(spec: {
    template: string
    name: string
    key: string
    /** Its size; omitted, the template's own. */
    size?: ComputerSize
    /** boat's own stop, `ttlSeconds` after the last keepAlive; null for none. Default 2 h. */
    autoStopSeconds?: number | null
    onCreated?: (ref: ComputerRef) => Promise<void> | void
    onStep?: (step: WindowsStep, ms: number) => void
  }): Promise<ComputerRef>
  /** Boot Windows again after the VM was started (Windows does not start by itself). */
  boot(ref: ComputerRef): Promise<void>
  /** Run a PowerShell script in Windows, for at most `timeoutSeconds` (600 at most). */
  run(ref: ComputerRef, script: string, options?: { timeoutSeconds?: number }): Promise<ExecResult>
  /** Back to the template's Windows, booted: every change since the copy was made is dropped. */
  reset(ref: ComputerRef): Promise<void>
  /** Windows' screen in a browser (dockur's web viewer), on a public address with a token. */
  viewer(ref: ComputerRef): Promise<HostedPort>
  start(ref: ComputerRef): Promise<void>
  stop(ref: ComputerRef): Promise<void>
  destroy(ref: ComputerRef): Promise<void>
  keepAlive(ref: ComputerRef): Promise<void>
}

export function createBoatWindows(options: {
  apiKey: string
  basePath?: string
  /** Tests: the fetch to use, and a shorter wait for the disk. */
  send?: typeof fetch
  hydrateWait?: { forMs: number; everyMs: number }
}): WindowsMachines {
  const boat = boatClient(options.apiKey, options.basePath, options.send)
  const hydrateWait = options.hydrateWait ?? WINDOWS_HYDRATE_WAIT
  const DEFAULT_TTL = 2 * 3600
  // Each VM's own auto-stop, for keepAlive (a VM made by another process keeps the default).
  const ttls = new Map<string, number | null>()
  const vms = (ttlSeconds: number | null) =>
    createBoatProvider({ ...options, autoStopSeconds: ttlSeconds })

  function idOf(ref: ComputerRef) {
    if (ref.provider !== PROVIDER) throw new Error(`Not a ${PROVIDER} machine: ${ref.provider}`)
    return ref.id
  }

  async function sh(ref: ComputerRef, command: string, timeoutSeconds = COMMAND_SECONDS) {
    const result = await execCommand(boat, idOf(ref), command, undefined, timeoutSeconds)
    if (!('exitCode' in result)) throw new Error('boat started the command in the background')
    return {
      exitCode: result.exitCode ?? 1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    }
  }

  async function mustSh(ref: ComputerRef, command: string, what: string) {
    const result = await sh(ref, command)
    if (result.exitCode !== 0)
      throw new Error(
        `${what} failed (${result.exitCode}): ${tail(result.stderr || result.stdout)}`,
      )
    return result
  }

  /**
   * A copy is up before its disk is: boat copies the template's files in behind it. Windows'
   * disk is one large file, read all over at boot, so it boots once the copy is done.
   */
  async function hydrated(ref: ComputerRef) {
    const deadline = Date.now() + hydrateWait.forMs
    for (;;) {
      const { sandbox } = await boat.get({ sandboxId: idOf(ref) })
      if (sandbox.hydrated !== false) return
      if (Date.now() + hydrateWait.everyMs > deadline)
        throw new Error(
          `boat had not copied the template into ${ref.id} after ${Math.round(hydrateWait.forMs / 60_000)} min`,
        )
      await new Promise((resolve) => setTimeout(resolve, hydrateWait.everyMs))
    }
  }

  const boot = (ref: ComputerRef) => mustSh(ref, `winvm up ${BOOT_SECONDS}`, 'Booting Windows')

  return {
    async create(spec) {
      const begun = Date.now()
      const step = (s: WindowsStep) => spec.onStep?.(s, Date.now() - begun)
      const ttlSeconds = spec.autoStopSeconds === undefined ? DEFAULT_TTL : spec.autoStopSeconds
      // noEnv: the VM gets none of this boat account's secrets.
      const created = await boat.create(
        {
          from: spec.template,
          noEnv: true,
          ttlSeconds,
          ...(spec.size ? { type: SIZES[spec.size] } : {}),
        },
        async ({ init }) => ({
          headers: { ...(init.headers as Record<string, string>), 'Idempotency-Key': spec.key },
        }),
      )
      const ref = { provider: PROVIDER, id: created.sandbox.id }
      ttls.set(ref.id, ttlSeconds)
      await spec.onCreated?.(ref)
      step('created')
      await boat.update({ sandboxId: ref.id, name: spec.name })
      await waitUntilReady(boat, ref.id)
      step('ready')
      await hydrated(ref)
      step('hydrated')
      await boot(ref)
      step('booted')
      return ref
    },

    async boot(ref) {
      await hydrated(ref)
      await boot(ref)
    },

    run: (ref, script, runOptions) =>
      sh(ref, windowsCommand(script), Math.min(runOptions?.timeoutSeconds ?? 300, COMMAND_SECONDS)),

    async reset(ref) {
      await mustSh(ref, 'winvm reset', 'Resetting Windows')
      await boot(ref)
    },

    async viewer(ref) {
      const hosted = await boat.hostPort({
        sandboxId: idOf(ref),
        hostPortRequest: { port: WINDOWS_VIEWER_PORT, title: 'Windows' },
      })
      if (!hosted.url) throw new Error(`boat did not host port ${WINDOWS_VIEWER_PORT}`)
      return { origin: new URL(hosted.url).origin, url: hosted.url }
    },

    async start(ref) {
      await vms(null).start(ref)
    },
    stop: (ref) => vms(null).stop(ref),
    destroy: (ref) => vms(null).destroy(ref),
    keepAlive: (ref) => vms(ttls.get(ref.id) ?? DEFAULT_TTL).keepAlive(ref),
  }
}

/** Save `sandboxId`'s disk as the template `name` (a named snapshot), once it is ready. */
export async function saveWindowsTemplate(options: {
  apiKey: string
  basePath?: string
  send?: typeof fetch
  sandboxId: string
  name: string
  wait?: { forMs: number; everyMs: number }
}): Promise<{ name: string; sizeBytes: number | null }> {
  const boat = boatClient(options.apiKey, options.basePath, options.send)
  const wait = options.wait ?? { forMs: 60 * 60_000, everyMs: 10_000 }
  await boat.saveNamedSnapshot({ sandboxId: options.sandboxId, name: options.name })
  const deadline = Date.now() + wait.forMs
  for (;;) {
    const { snapshot } = await boat.getNamedSnapshot({ name: options.name })
    if (snapshot.status === 'ready')
      return { name: snapshot.name, sizeBytes: snapshot.sizeBytes ?? null }
    if (snapshot.status === 'failed')
      throw new Error(`boat could not save ${options.name}: ${snapshot.error ?? 'no reason given'}`)
    if (Date.now() + wait.everyMs > deadline)
      throw new Error(
        `boat was still saving ${options.name} after ${Math.round(wait.forMs / 60_000)} min`,
      )
    await new Promise((resolve) => setTimeout(resolve, wait.everyMs))
  }
}

function tail(text: string, lines = 5) {
  return text.trim().split('\n').slice(-lines).join(' | ')
}
