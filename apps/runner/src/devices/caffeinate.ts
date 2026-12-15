// macOS sleep prevention while a device simulator session is active.
//
// Holding `caffeinate -di` keeps the display/idle timer from putting a plugged-in Mac to sleep
// while the member watches or drives its simulator from another computer or a phone. The PID is
// recorded on disk so a runner restarting after a crash reaps any orphaned `caffeinate` process
// after verifying its command line.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

type SpawnLike = (command: string, args: string[]) => Pick<ChildProcess, 'pid' | 'kill' | 'once'>

type CaffeinateRecord = { pid: number }

export class CaffeinateLock {
  private holders = new Set<string>()
  private child: Pick<ChildProcess, 'pid' | 'kill' | 'once'> | undefined

  constructor(
    private readonly stateFile: string,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly spawnProc: SpawnLike = (cmd, args) =>
      spawn(cmd, args, { stdio: 'ignore', detached: false }),
  ) {}

  get active(): boolean {
    return this.holders.size > 0 && this.child !== undefined
  }

  get count(): number {
    return this.holders.size
  }

  /** Hold the sleep lock for `key` (idempotent). */
  async acquire(key: string): Promise<void> {
    this.holders.add(key)
    if (this.platform !== 'darwin' || this.child) return
    const child = this.spawnProc('caffeinate', ['-di'])
    this.child = child
    child.once('exit', () => {
      if (this.child === child) this.child = undefined
    })
    if (child.pid) await this.saveRecord({ pid: child.pid })
  }

  /** Release `key`; stops `caffeinate` once no holders remain. */
  async release(key: string): Promise<void> {
    this.holders.delete(key)
    if (this.holders.size === 0) await this.stop()
  }

  /** Stop `caffeinate` unconditionally and clear all holders. */
  async stop(): Promise<void> {
    this.holders.clear()
    const current = this.child
    this.child = undefined
    if (current) {
      try {
        current.kill('SIGTERM')
      } catch {
        // Already exited.
      }
    }
    await rm(this.stateFile, { force: true }).catch(() => undefined)
  }

  /** Stop an orphaned `caffeinate` left behind by a previous runner process. */
  async reapOrphan(): Promise<boolean> {
    const raw = await readFile(this.stateFile, 'utf8').catch(() => undefined)
    if (!raw) return false
    let reaped = false
    try {
      const record = JSON.parse(raw) as Partial<CaffeinateRecord>
      if (typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 1) {
        const command = await psCommand(record.pid)
        if (command && /\bcaffeinate\b/.test(command)) {
          try {
            process.kill(record.pid, 'SIGTERM')
            reaped = true
          } catch {
            // Already gone.
          }
        }
      }
    } catch {
      // Corrupt state file; remove below.
    }
    await rm(this.stateFile, { force: true }).catch(() => undefined)
    return reaped
  }

  private async saveRecord(record: CaffeinateRecord): Promise<void> {
    try {
      await mkdir(dirname(this.stateFile), { recursive: true, mode: 0o700 })
      const tmp = `${this.stateFile}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify(record), { mode: 0o600 })
      await rename(tmp, this.stateFile)
    } catch {
      // Non-fatal: the child is still tracked in memory for normal shutdown.
    }
  }
}

async function psCommand(pid: number): Promise<string> {
  try {
    const { stdout } = await run('ps', ['-o', 'command=', '-p', String(pid)], { timeout: 5_000 })
    return stdout.trim()
  } catch {
    return ''
  }
}
