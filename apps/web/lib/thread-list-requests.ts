import type { ApiToBrowser } from '@brigade/contracts'
import { holds } from './sub-threads'

export const isThreadList = (path: string) => path === '/threads' || path.startsWith('/threads?')

/** A read (false), explicit reload (true), shared socket message or reconnect token. */
export type ListRefresh = boolean | ApiToBrowser | symbol
type Flight = { source: ListRefresh; current: Promise<unknown>; next?: Promise<unknown> }
const flights = new Map<string, Flight>()

/**
 * Readers can share a GET. A change heard during it needs a GET started after the
 * change, so all changes during that flight share one more, even if the first fails.
 * There is no result cache or delay before a request. Both calls report their own errors.
 */
export function readThreadList<T>(
  key: string,
  get: () => Promise<T>,
  refresh: ListRefresh,
): Promise<T> {
  const start = () => {
    const flight: Flight = {
      source: refresh,
      current: get().finally(() => {
        if (!flight.next) flights.delete(key)
      }),
    }
    flights.set(key, flight)
    return flight.current as Promise<T>
  }
  const active = flights.get(key)
  if (!active) return start()
  // Each listener is handed the very same event. Its siblings need the first
  // listener's read, while a later event (even with identical data) needs another.
  if (refresh && (refresh === true || refresh !== active.source) && !active.next)
    active.next = active.current.then(start, start)
  return (active.next ?? active.current) as Promise<T>
}

type Row = { id: string; children?: Row[] }

/** Messages without thread ids can affect every row. Child changes also affect their parent. */
export function affectsSidebarRows(
  message: ApiToBrowser,
  ids: readonly string[],
  rows: readonly Row[],
) {
  if (message.type === 'thread.updated')
    return ids.includes(message.sessionId) || rows.some((row) => holds(row, message.sessionId))
  return message.type === 'pulls.updated' || message.type === 'lists.updated'
}
