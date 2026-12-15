// Which of a routine's runs wait on a person (src/schedules.ts fire, board-calls.ts read_board):
// the run itself, its ticket, question or approval open (status waiting); or a sub-thread it waits
// for (awaited), at either level below it. A run whose turn ended while it waits for its
// sub-threads is idle, and the ticket its sub-thread opened is the one a person has to answer. A
// sub-thread it started without waiting for it (wait: false) leaves the run free.
import type { ScopedDb } from './db.js'

export async function runsWaitingOnPerson(db: ScopedDb, runIds: string[]): Promise<Set<string>> {
  if (!runIds.length) return new Set()
  const [own, children, grandchildren] = await Promise.all([
    db.session.findMany({
      where: { id: { in: runIds }, status: 'waiting' },
      select: { id: true },
    }),
    db.session.findMany({
      where: { parentId: { in: runIds }, awaited: true, status: 'waiting' },
      select: { parentId: true },
    }),
    db.session.findMany({
      where: {
        awaited: true,
        status: 'waiting',
        parent: { parentId: { in: runIds }, awaited: true },
      },
      select: { parent: { select: { parentId: true } } },
    }),
  ])
  return new Set([
    ...own.map((r) => r.id),
    ...children.flatMap((c) => (c.parentId ? [c.parentId] : [])),
    ...grandchildren.flatMap((g) => (g.parent?.parentId ? [g.parent.parentId] : [])),
  ])
}
