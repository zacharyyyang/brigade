// Leases on one object at a provider (a Google Play app), so two calls never change it at once:
// Play keeps one open edit per app and account, and opening a second loses the first.
import { prisma, type Scope } from './db.js'
import { ConnectorError } from './connectors/types.js'

/** How long a lease outlives the last sign of its call: a dead call's lease goes after it. */
export const LEASE_MS = 5 * 60_000
/** How often a running call moves its lease on, well within LEASE_MS. */
export const RENEW_MS = 60_000
/**
 * A call stops this long before the last expiry it confirmed, so it is done before another call
 * may take the lease over, even when it could not reach the database to renew.
 */
export const MARGIN_MS = 30_000

type LeaseRows = Pick<typeof prisma, 'connectorLease'>
export type Clock = {
  now: () => number
  every: (ms: number, f: () => void) => () => void
  after: (ms: number, f: () => void) => () => void
}
const realClock: Clock = {
  now: Date.now,
  every: (ms, f) => {
    const timer = setInterval(f, ms)
    return () => clearInterval(timer)
  },
  after: (ms, f) => {
    const timer = setTimeout(f, ms)
    return () => clearTimeout(timer)
  },
}

/**
 * Run `work` holding the lease on `key`, or refuse at once when another call holds it. The key is
 * the provider's object (google_play:<package>), not the connection: two connections of the same
 * Google login, in two workspaces, share it. Unscoped: a lease from another workspace must be
 * seen, and taken over once expired; the unique key decides a race.
 *
 * The lease is moved on while `work` runs. `work` gets a signal that aborts once the lease may be
 * lost: a renewal found another holder, or none succeeded until MARGIN_MS before the last expiry
 * it confirmed (the database out of reach). Work must stop calling the provider then: another call
 * may take the lease over at that expiry.
 */
export function leases(
  scope: Pick<Scope, 'organizationId' | 'workspaceId'>,
  connectionId: string,
  holder: string,
  db: LeaseRows = prisma,
  clock: Clock = realClock,
) {
  return async <T>(key: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    let confirmed = clock.now()
    const until = () => new Date(clock.now() + LEASE_MS)
    await db.connectorLease.deleteMany({ where: { key, until: { lt: new Date(confirmed) } } })
    try {
      await db.connectorLease.create({
        data: { ...scope, connectionId, key, holder, until: new Date(confirmed + LEASE_MS) },
      })
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002')
        throw new ConnectorError(
          `Another change to ${key.split(':').pop()} from Brigade is in progress: try again in a few minutes`,
          409,
        )
      throw error
    }
    const lost = new AbortController()
    const lose = (why: string) =>
      lost.abort(
        new ConnectorError(`Stopped before it finished: ${why}. Check the app and try again`),
      )
    // Each deadline comes from the expiry the row holds (confirmed + LEASE_MS), not from when the
    // database answered: a slow answer must not let the call run past the row's expiry.
    const arm = () =>
      clock.after(Math.max(0, confirmed + LEASE_MS - MARGIN_MS - clock.now()), () =>
        lose('Brigade could not keep its hold on this app'),
      )
    let deadline = arm()
    // One renewal at a time: an older write landing after a newer one would move the expiry back.
    let renewing = false
    const stopRenewing = clock.every(RENEW_MS, () => {
      if (renewing || lost.signal.aborted) return
      renewing = true
      const asked = clock.now()
      void db.connectorLease
        .updateMany({ where: { key, holder }, data: { until: new Date(asked + LEASE_MS) } })
        .then(({ count }) => {
          if (lost.signal.aborted) return
          if (!count) return lose('another change took over this app')
          confirmed = asked
          deadline()
          deadline = arm()
        })
        .catch(() => undefined)
        .finally(() => {
          renewing = false
        })
    })
    try {
      // Acquired too late to do anything safely: stop before the first request.
      if (clock.now() >= confirmed + LEASE_MS - MARGIN_MS)
        lose('Brigade took too long to hold this app')
      if (lost.signal.aborted) throw lost.signal.reason
      return await work(lost.signal)
    } finally {
      stopRenewing()
      deadline()
      await db.connectorLease.deleteMany({ where: { key, holder } }).catch(() => undefined)
    }
  }
}
