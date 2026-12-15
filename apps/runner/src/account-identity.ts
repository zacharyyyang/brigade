// Who each account a turn ran on is signed in as, told to the API (account.identity): one
// subscription signed in on several computers then shows once in the usage menu. Read from the vendor's own CLI, never from its credentials: Claude's
// `auth status`, Codex's `account/read` (it calls no model and spends no usage). Read once a turn
// is over, never holding it up.
import type { AccountRef, RunnerToApi } from '@brigade/contracts'
import { identity, type Identity } from './accounts.js'
import { rememberCodexPlan } from './codex-plan.js'
import { readCodexIdentity } from './codex-usage.js'

/**
 * One read per account at most this often. A login Brigade signed in has a folder of its own and
 * changes only through Brigade's sign-in (account.login.done), so hours; the machine's own login
 * can be signed in as someone else at any time, so after nearly every turn: it would otherwise
 * show under the person it was.
 */
const EVERY_MS = { brigade: 6 * 60 * 60_000, machine: 60_000 }

/** By account: when it was last told, and what. */
const told = new Map<string, { at: number; said: string }>()

type Send = (message: Extract<RunnerToApi, { type: 'account.identity' }>) => boolean

/**
 * Read who the account is signed in as and send it, unless read lately (a machine login: unless
 * it said the same). Never rejects. `read` is for tests.
 */
export async function reportIdentity(
  account: AccountRef,
  send: Send,
  read: (account: AccountRef) => Promise<Identity> = readIdentity,
  now = Date.now(),
): Promise<void> {
  if (account.provider === 'antigravity') return
  const key = `${account.source}:${account.id}`
  const last = told.get(key)
  if (last && now - last.at < EVERY_MS[account.source]) return
  // Held while it reads: turns ending together read once.
  told.set(key, { at: now, said: last?.said ?? '' })
  try {
    const found = await read(account)
    // Its ChatGPT plan says which model a Codex teammate on Default runs on it (codex-plan.ts).
    if (account.provider === 'codex') rememberCodexPlan(account.id, found.plan)
    if (!found.email && !found.plan && !found.org) return
    const said = JSON.stringify(found)
    // A machine login read again saying the same is told only every few hours.
    if (account.source === 'machine' && last?.said === said && now - last.at < EVERY_MS.brigade) {
      told.set(key, { at: now, said })
      return
    }
    if (send({ type: 'account.identity', accountId: account.id, ...found }))
      told.set(key, { at: now, said })
    // Not connected: told after the next turn rather than hours later.
    else if (last) told.set(key, last)
    else told.delete(key)
  } catch (error) {
    console.warn(
      `could not read who account ${account.id} is signed in as: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

const readIdentity = (account: AccountRef) =>
  account.provider === 'codex' ? readCodexIdentity(account) : identity(account)

/** Only for tests. */
export const forgetIdentityReads = () => told.clear()
