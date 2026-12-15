// OpenRouter accounts (docs/harnesses.md, behind the pi_harness feature): an API key the person
// pays OpenRouter for, which Pi runs OpenRouter's models on. Its "sign-in" is the key pasted where
// another account's code is (accounts.ts): checked with OpenRouter, then kept in the account's
// folder, readable by the runner alone, and backed up like the other logins (account-backups.ts).
// Pi runs inside the runner and reads it there for each request (harness/pi.ts): it never reaches
// a teammate's environment, its commands or its files.
import { createHash, randomUUID } from 'node:crypto'
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AccountRef } from '@brigade/contracts'

/** The key's file in the account's folder (ACCOUNT_LOGIN_FILES). */
export const OPENROUTER_KEY_FILE = 'openrouter-api-key'
/** Where a person makes a key, opened from the account's sign-in. */
export const OPENROUTER_KEYS_URL = 'https://openrouter.ai/settings/keys'
const API = 'https://openrouter.ai/api/v1'
/** How long the key check waits for OpenRouter. */
const CHECK_MS = 15_000

/** What OpenRouter says of a key (GET /key): never the key itself. */
export type KeyInfo = {
  /** OpenRouter's name for it: the key's own label, or its masked value. */
  label?: string
  /** Its spending limit in USD, if it has one, and what remains of it. */
  limit?: number
  limitRemaining?: number
  /** USD spent on it so far. */
  usage?: number
  isFreeTier?: boolean
}

/** Never let a key reach a message: OpenRouter's start with sk-or-. */
export const redactKey = (text: string) => text.replace(/sk-or-[A-Za-z0-9_-]+/g, '[key]')

const num = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/**
 * Ask OpenRouter about a key. Throws, saying why, when OpenRouter refuses it or cannot be reached.
 * `fetcher` is for tests.
 */
export async function checkKey(key: string, fetcher: typeof fetch = fetch): Promise<KeyInfo> {
  let response: Response
  try {
    response = await fetcher(`${API}/key`, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(CHECK_MS),
    })
  } catch (error) {
    throw new Error(
      `Could not reach OpenRouter to check the key: ${redactKey(error instanceof Error ? error.message : String(error))}`,
    )
  }
  if (response.status === 401 || response.status === 403)
    throw new Error(
      'OpenRouter refused this key. Check that you copied all of it, and that it is not disabled.',
    )
  if (!response.ok) throw new Error(`OpenRouter could not check the key (HTTP ${response.status})`)
  const body = (await response.json().catch(() => undefined)) as
    { data?: Record<string, unknown> } | undefined
  const data = body?.data ?? {}
  const given = typeof data.label === 'string' ? data.label.trim() : ''
  // A key with no name of its own is labelled with its masked value (sk-or-v1-0e6...1c3): its end.
  const label = /^sk-or-/.test(given)
    ? `Key ending ${given.slice(-3)}`
    : redactKey(given).slice(0, 120)
  return {
    ...(label ? { label } : {}),
    ...(num(data.limit) !== undefined ? { limit: num(data.limit) } : {}),
    ...(num(data.limit_remaining) !== undefined
      ? { limitRemaining: num(data.limit_remaining) }
      : {}),
    ...(num(data.usage) !== undefined ? { usage: num(data.usage) } : {}),
    ...(typeof data.is_free_tier === 'boolean' ? { isFreeTier: data.is_free_tier } : {}),
  }
}

/** The account's key, or undefined without one. `dir` is the account's folder (accountDir). */
export async function readKey(dir: string): Promise<string | undefined> {
  const key = await readFile(join(dir, OPENROUTER_KEY_FILE), 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  return key?.trim() || undefined
}

/** The rename that lands a login file: a seam for tests, which hold it midway. */
export const loginFileOps = { rename }

/** Each folder's commit under way: one at a time, in the order they were asked. */
const committing = new Map<string, Promise<unknown>>()

/**
 * Put a login file in an account's folder, the runner's alone: a new file renamed over the old,
 * one commit at a time per folder. `current` is asked right before the rename, after any commit
 * asked before this one: a sign-in cancelled or replaced meanwhile commits nothing (false), and
 * never overwrites what a newer one kept.
 */
export async function commitLoginFile(
  dir: string,
  name: string,
  content: string,
  current: () => boolean = () => true,
  /** Told once the rename is under way: from then on it lands, whatever is asked meanwhile. */
  renaming: () => void = () => {},
): Promise<boolean> {
  const before = committing.get(dir) ?? Promise.resolve()
  const commit = before
    .catch(() => undefined)
    .then(async () => {
      if (!current()) return false
      const temp = join(dir, `.${name}.${randomUUID()}`)
      try {
        await writeFile(temp, content, { mode: 0o600 })
        await chmod(temp, 0o600)
        // Asked again with nothing awaited before the rename: a cancel lands before or after it.
        if (!current()) {
          await rm(temp, { force: true })
          return false
        }
        renaming()
        await loginFileOps.rename(temp, join(dir, name))
      } catch (error) {
        await rm(temp, { force: true })
        throw error
      }
      // The folder too: teammates never reach it (a Claude or Codex account's is shared with them).
      await chmod(dir, 0o700)
      return true
    })
  committing.set(dir, commit)
  void commit
    .finally(() => {
      if (committing.get(dir) === commit) committing.delete(dir)
    })
    .catch(() => undefined)
  return commit
}

/** Once the folder's commits under way have ended, landed or not (an account's removal waits). */
export const commitsEnded = (dir: string) =>
  (committing.get(dir) ?? Promise.resolve()).then(
    () => undefined,
    () => undefined,
  )

/** Keep the key in the account's folder (commitLoginFile): false when `current` said no. */
export const saveKey = (
  dir: string,
  key: string,
  current?: () => boolean,
  committing?: () => void,
) => commitLoginFile(dir, OPENROUTER_KEY_FILE, `${key}\n`, current, committing)

/**
 * Which key it is, for telling two accounts apart without the key (Account.vendorOrg): two keys
 * under one name are two subscriptions, one key on two computers one.
 */
export const keyId = (key: string) =>
  `key:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`

type Prompt = { url: string; flow: 'paste' }
type Done = { ok: boolean; error?: string; email?: string; org?: string }

/**
 * An OpenRouter account's sign-in: it asks for the key at once (the dashboard's paste step, with a
 * link to OpenRouter's keys page), checks the key given and keeps it. A key OpenRouter refuses
 * fails the sign-in and leaves the account's key as it was, for "Sign in again".
 */
export class KeyLogin {
  private finished = false
  private checking = false
  /** Its key's rename is under way: it lands, so the sign-in ends saying so, cancelled or not. */
  private committing = false
  private readonly timer: NodeJS.Timeout

  constructor(
    readonly account: AccountRef,
    private readonly dir: string,
    onPrompt: (prompt: Prompt) => void,
    private readonly onDone: (done: Done) => void,
    timeoutMs: number,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.timer = setTimeout(() => this.cancel('Sign-in timed out'), timeoutMs)
    // Once the caller holds it, as a CLI's prompt comes after its start.
    queueMicrotask(() => {
      if (!this.finished) onPrompt({ url: OPENROUTER_KEYS_URL, flow: 'paste' })
    })
  }

  /** The key the person pasted. Checked, then kept; never logged. */
  submit(code: string) {
    const key = code.replace(/\s+/g, '')
    if (this.finished || this.checking) return
    this.checking = true
    void (async () => {
      try {
        if (!/^sk-or-[A-Za-z0-9_-]{10,}$/.test(key))
          throw new Error('That is not an OpenRouter API key: it starts with sk-or-.')
        const info = await checkKey(key, this.fetcher)
        // Kept only while this is still the account's sign-in (not cancelled, not replaced).
        const kept = await saveKey(
          this.dir,
          key,
          () => !this.finished,
          () => (this.committing = true),
        )
        if (!kept) return
        this.finish({ ok: true, org: keyId(key), ...(info.label ? { email: info.label } : {}) })
      } catch (error) {
        this.finish({
          ok: false,
          error: redactKey(error instanceof Error ? error.message : String(error)).slice(0, 300),
        })
      } finally {
        this.checking = false
      }
    })()
  }

  /**
   * Stop it: the account's key, if it had one, stays. Once its own key's rename is under way, too
   * late: the key lands, and the sign-in ends saying it did (a replacing sign-in commits after it).
   */
  cancel(reason = 'Cancelled', _keepDir = false) {
    if (this.committing) return
    this.finish({ ok: false, error: reason })
  }

  private finish(done: Done) {
    if (this.finished) return
    this.finished = true
    clearTimeout(this.timer)
    this.onDone(done)
  }
}

/** A usage limit as turns report them (usage.updated): utilization 0..1. */
type Limit = { window: string; utilization: number; resetsAt: string | null }

/**
 * The key's spending limit as a usage limit, read from OpenRouter after a turn on it (its API says
 * none during one): none for a key without a limit, or when OpenRouter cannot say. Never throws.
 */
export async function keyLimits(
  account: AccountRef,
  dir: string | null,
  fetcher: typeof fetch = fetch,
): Promise<Limit[]> {
  if (account.provider !== 'openrouter' || !dir) return []
  try {
    const key = await readKey(dir)
    if (!key) return []
    const { limit, limitRemaining } = await checkKey(key, fetcher)
    if (!limit || limitRemaining === undefined) return []
    const utilization = Math.min(1, Math.max(0, 1 - limitRemaining / limit))
    return [{ window: 'key_limit', utilization, resetsAt: null }]
  } catch {
    return []
  }
}
