// The usage menu's rows: one per subscription, not per login. An account is a login on one
// computer, so a plan signed in on the member's Mac and on the cloud computer is two accounts
// with one usage (the API names their subscription: src/subscriptions.ts there).
import { defaultAccount } from '@/lib/account-pick'
import type { Account } from '@/lib/api'

/** A shared account another member added shows only while it reported this lately. */
const OTHERS_STALE_MS = 7 * 24 * 60 * 60_000

export type Subscription = {
  key: string
  /** One login id of this subscription (preferring the default), for actions like "Usage is back". */
  accountId: string
  provider: Account['provider']
  /** Its email, else the computer its only login is on. */
  email: string | null
  plan: string | null
  /** The computers it is signed in on, as Account['computer']. */
  computers: Account['computer'][]
  /** Its latest usage, from whichever login read it last. */
  usage: Account['lastUsage']
  /** Out of usage until then (ISO), once all its logins are: the soonest of their resets. */
  exhaustedUntil: string | null
  /** Paused threads waiting on a usage limit for this provider that the member can resume. */
  pausedThreads: number
  mine: boolean
  /** Who added it, for another member's. */
  addedBy: string
  /** Its member's default for its provider. */
  isDefault: boolean
}

/**
 * The usage as it stands now: a window that reset since it was read starts over at 0%, rather
 * than showing what it was before its reset.
 */
export const currentUsage = (usage: NonNullable<Account['lastUsage']>, now = Date.now()) =>
  usage.map((l) =>
    l.resetsAt && new Date(l.resetsAt).getTime() <= now
      ? { ...l, utilization: 0, resetsAt: null }
      : l,
  )

const time = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : 0)

const outAt = (a: Account, now: number) => time(a.exhaustedUntil) > now

/**
 * The accounts as subscriptions, in the API's order of their first login: each with the usage of
 * the login that read it last. Ones with nothing to show (no usage read, not out of usage) and
 * another member's that reported nothing for a week are left out.
 */
export function subscriptions(accounts: Account[], now = Date.now()): Subscription[] {
  const groups = new Map<string, Account[]>()
  for (const a of accounts) {
    const key = a.subscription ?? a.id
    groups.set(key, [...(groups.get(key) ?? []), a])
  }
  return [...groups].flatMap(([key, logins]) => {
    const read = logins
      .filter((a) => a.lastUsage?.length)
      .sort((a, b) => time(b.lastUsageAt) - time(a.lastUsageAt))[0]
    // Out once every login is: each keeps its own mark (src/subscriptions.ts in the API).
    const out = logins.every((a) => outAt(a, now))
      ? [...logins].sort((a, b) => time(a.exhaustedUntil) - time(b.exhaustedUntil))[0]
      : undefined
    const pausedThreads = Math.max(0, ...logins.map((a) => a.pausedThreads ?? 0))
    if (!read && !out && pausedThreads === 0) return []
    const first = logins[0]!
    if (
      !first.mine &&
      !out &&
      pausedThreads === 0 &&
      now - time(read?.lastUsageAt) > OTHERS_STALE_MS
    )
      return []
    const computers = logins
      .map((a) => a.computer)
      .filter((c, i, all) => all.findIndex((d) => d.id === c.id) === i)
    const primary = logins.find((a) => a.isDefault) ?? first
    return [
      {
        key,
        accountId: primary.id,
        provider: first.provider,
        email: logins.find((a) => a.email)?.email ?? null,
        plan: logins.find((a) => a.plan)?.plan ?? null,
        computers,
        usage: read?.lastUsage ?? null,
        exhaustedUntil: out?.exhaustedUntil ?? null,
        pausedThreads,
        mine: first.mine,
        addedBy: first.addedBy,
        isDefault: logins.some((a) => a.isDefault),
      },
    ]
  })
}

/**
 * Each provider's subscription that new threads use: the member's default's (account-pick.ts),
 * so a shared account another member added first never stands for theirs.
 */
export function defaultSubscription(
  accounts: Account[],
  provider: Account['provider'],
  shown: Subscription[],
): Subscription | undefined {
  const account = defaultAccount(accounts.filter((a) => a.provider === provider))
  if (!account) return undefined
  return shown.find((s) => s.key === (account.subscription ?? account.id))
}
