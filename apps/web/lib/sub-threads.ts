// A thread's child threads under it in the sidebar (components/sidebar-threads.tsx): which
// show unfolded, and which listed thread holds the one open.
import type { SidebarChild, ThreadSummary } from '@/lib/api'

export type Group = 'waiting' | 'working' | 'rest'

// Paused waits on a person too: one who took control of its computer, or usage to come back.
export const groupOf = (status: string): Group =>
  status === 'waiting' || status === 'paused'
    ? 'waiting'
    : status === 'starting' || status === 'running'
      ? 'working'
      : 'rest'

/**
 * Where a row goes: by its status, but a failed one that asks something of the member (it waits
 * on them, src/failed.ts in the API, or a ticket in it does) goes with those waiting, its dot
 * still red.
 */
export const groupWith = (status: string, ask: string | undefined): Group =>
  status === 'failed' && ask ? 'waiting' : groupOf(status)

type Tree = { id: string; children?: Tree[] }

/**
 * The thread `id` is this one, or one of its child threads, at any depth: a list's row holds
 * its threads and their own child threads.
 */
export const holds = (t: Tree, id: string): boolean =>
  t.id === id || !!t.children?.some((c) => holds(c, id))

// A review may have no row of its own. Its work still belongs to the visible branch.
type Branch = { children?: SidebarChild[]; hiddenReviewWorking?: boolean }

function activeBranch(c: SidebarChild): boolean {
  return groupOf(c.status) === 'working' || !!c.children?.some(activeBranch)
}

/**
 * The most urgent state below a thread, at any depth: one waiting on this member (a ticket, a
 * question, a failed one waiting on them), then one working; null when none is. A row with
 * sub-threads shows it, so a level-2 "needs you" is never hidden under two folds.
 */
export function urgentBelow(
  t: Branch,
  needsYou: Record<string, string>,
): { status: 'waiting'; ask: string } | { status: 'running' } | null {
  let working = !!t.hiddenReviewWorking
  for (const c of t.children ?? []) {
    const ask = needsYou[c.id]
    const group = groupOf(c.status)
    if (group === 'waiting' || (ask && group === 'rest'))
      return { status: 'waiting', ask: ask ?? 'needs you' }
    const below = urgentBelow(c, needsYou)
    if (below?.status === 'waiting') return below
    if (below || group === 'working') working = true
  }
  return working ? { status: 'running' } : null
}

/**
 * A thread's child threads as they show unfolded: waiting on a person (a ticket for this
 * member counts, and a failed one waiting on them, still red), then working, then the latest;
 * the first `cap` and the one open (or the one holding it), or all of them. `hidden`: how many
 * the "+N more" stands for.
 */
export function subThreadRows(
  items: SidebarChild[],
  {
    needsYou,
    activeId,
    all,
    cap,
  }: { needsYou: Record<string, string>; activeId: string | null; all: boolean; cap: number },
) {
  const rank: Record<Group, number> = { waiting: 0, working: 1, rest: 2 }
  const ordered = items
    .map((c, i) => {
      const ask = needsYou[c.id] as string | undefined
      const row =
        ask && groupOf(c.status) === 'rest' && c.status !== 'failed'
          ? { ...c, status: 'waiting', ask }
          : { ...c, ask }
      // What waits below it rises to it (needs you, then working); a failed one keeps its red dot.
      const below = urgentBelow(c, needsYou)
      const group = groupWith(row.status, row.ask)
      if (below?.status === 'waiting' && group !== 'waiting' && row.status !== 'failed')
        return { row: { ...row, status: 'waiting', ask: below.ask }, i }
      if (below?.status === 'running' && group === 'rest' && row.status !== 'failed')
        return { row: { ...row, status: 'running' }, i }
      return { row, i }
    })
    .sort(
      (a, b) =>
        rank[groupWith(a.row.status, a.row.ask)] - rank[groupWith(b.row.status, b.row.ask)] ||
        a.i - b.i,
    )
    .map(({ row }) => row)
  const shown = all
    ? ordered
    : ordered.filter((c, i) => i < cap || (!!activeId && holds(c, activeId)))
  return { shown, hidden: ordered.length - shown.length }
}

/**
 * The thread without its child threads that review a pull request, at any depth: they show
 * in it (its pull request card opens them), not in the sidebar. Unless one needs the member
 * (a ticket, a failed review waiting on them), or is the thread open, so the sidebar still
 * shows where they are.
 */
export function withoutReviews<T extends Branch>(
  t: T,
  needsYou: Record<string, string>,
  openId: string | null,
): T {
  if (!t.children) return t
  const children: SidebarChild[] = []
  let hiddenReviewWorking = false
  for (const c of t.children) {
    if (c.review && !needsYou[c.id] && c.id !== openId) {
      if (activeBranch(c)) hiddenReviewWorking = true
      continue
    }
    children.push(withoutReviews(c, needsYou, openId))
  }
  return { ...t, children, hiddenReviewWorking }
}

/** The threads with what each waiting on a person asks, those shown as waiting. */
export function withAsks(
  threads: ThreadSummary[],
  needsYou: Record<string, string>,
  openId: string | null,
) {
  const asks = new Map<string, string>()
  const all = threads.map((thread) => {
    const t = withoutReviews(thread, needsYou, openId)
    // A failed thread's pull request is not ready for a person: the thread waits on them, its
    // red dot says what to do (src/failed.ts in the API).
    const ask =
      needsYou[t.id] ??
      (t.pullsWaiting && t.status !== 'failed'
        ? 'review PR'
        : t.status === 'waiting'
          ? 'needs you'
          : undefined)
    // A request for this member takes priority over work elsewhere in the tree.
    const below = ask ? null : urgentBelow(t, needsYou)
    if (below?.status === 'waiting' && t.status !== 'failed') {
      asks.set(t.id, below.ask)
      return groupOf(t.status) === 'waiting' ? t : { ...t, status: 'waiting' }
    }
    if (!ask) {
      // childrenWorking counts the children awaited together. A child reporting individually
      // or still working after a wait expires also keeps the parent active.
      const working = below?.status === 'running' || t.childrenWorking || t.external
      return working && groupOf(t.status) === 'rest' && t.status !== 'failed'
        ? { ...t, status: 'running' }
        : t
    }
    asks.set(t.id, ask)
    // Failed, it keeps its red dot; it is listed with those waiting all the same (groupIn).
    return groupOf(t.status) === 'rest' && t.status !== 'failed' ? { ...t, status: 'waiting' } : t
  })
  return { all, asks }
}
