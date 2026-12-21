import { noteThreads, type NoteThread } from '@brigade/contracts'
import type { ThreadChild } from './api'

type Entry = {
  key: string
  kind: string
  brigade?: string
  text?: string
  at?: number
  message?: string
  steeredTo?: string
}
type Run = Pick<ThreadChild, 'id' | 'origin' | 'status' | 'report' | 'tickets'>

/** A schedule's failure note is a snapshot. A retry that finds nothing new
 * never wakes its parent again, so the snapshot may be the only card. */
export function recoveredRuns(items: readonly Entry[], children: readonly Run[]) {
  const runs = new Map(children.filter((c) => c.origin === 'schedule').map((c) => [c.id, c]))
  // null keeps just the disclosure when the result has its own card below.
  const cards = new Map<string, NoteThread | null>()
  const replacement = new Map<string, string>()
  const missedUpdates = new Set<string>()
  let recoveredAt: number | undefined
  for (const item of items) {
    if (!runs.size) break
    if (item.kind === 'slot' || item.kind === 'preparing' || item.kind === 'note') continue
    if (
      recoveredAt !== undefined &&
      item.at !== undefined &&
      item.at < recoveredAt &&
      item.kind === 'error' &&
      /^Could not put .* files for this thread back on this computer, so its turn did not start \(Error: tar /.test(
        item.message ?? '',
      )
    ) {
      missedUpdates.add(item.key)
      continue
    }
    recoveredAt = undefined
    if (
      item.kind !== 'user' ||
      item.brigade !== 'report' ||
      !item.text?.startsWith('A run of your schedule ') ||
      item.at === undefined
    )
      continue
    const original = noteThreads(item.text)?.threads[0]
    if (!original) continue
    const previous = replacement.get(original.id)
    if (original.status === 'report' && previous !== undefined) cards.set(previous, null)
    if (original.status !== 'failed') continue
    const run = runs.get(original.id)
    if (!run || (run.status !== 'idle' && run.status !== 'done') || run.tickets.length) continue
    const report = run.report
    if (
      !report ||
      (report.status !== 'nothing' && report.status !== 'report') ||
      !(Date.parse(report.at) > item.at)
    )
      continue
    if (previous !== undefined) cards.set(previous, null)
    replacement.set(original.id, item.key)
    cards.set(item.key, { ...original, status: report.status, summary: report.summary })
    // The parent didn't recover. Only quiet a restore failure for the now
    // obsolete failure notice, never an actual turn or a new request.
    if (report.status === 'nothing' && !item.steeredTo) recoveredAt = Date.parse(report.at)
  }
  return { cards, missedUpdates }
}
