// What a page of a long thread needs from before it to mark a teammate's turn on another model or
// effort than its turn before (thread-view.tsx in the dashboard): that turn, the model its usage
// named and its end. Plain, so it is tested without a database.

type Row = { seq: number; type: string; data: unknown }

const field = (row: Row, key: string) => (row.data as Record<string, unknown> | null)?.[key]

/**
 * Each teammate's latest turn.started among `rows` (in seq order), the first usage.updated naming a
 * model after it (before the next turn starts: Claude Code's can come after its turn ends; after
 * the last account switch in it, as another account may run another model) and the first
 * turn.completed after it.
 */
export function lastRuns<R extends Row>(rows: R[]): R[] {
  const starts = new Map<string, number>()
  rows.forEach((r, i) => {
    if (r.type === 'turn.started') starts.set(String(field(r, 'teammateId')), i)
  })
  return [...starts].flatMap(([teammateId, i]) => {
    const after = rows.slice(i + 1)
    const next = after.findIndex((r) => r.type === 'turn.started')
    const turn = next < 0 ? after : after.slice(0, next)
    const switched = turn.findLastIndex(
      (r) => r.type === 'account.switched' && !!field(r, 'toAccountId'),
    )
    const usage = turn
      .slice(switched + 1)
      .find(
        (r) =>
          r.type === 'usage.updated' &&
          !!field(r, 'model') &&
          (field(r, 'teammateId') ?? teammateId) === teammateId,
      )
    const end = after.find((r) => r.type === 'turn.completed')
    return [rows[i]!, usage, end].filter((r) => r !== undefined)
  })
}
