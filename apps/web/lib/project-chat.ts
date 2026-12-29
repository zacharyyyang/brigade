// How a project's chat (docs/project-chat.md) reads: a turn its threads' news started folds to what
// its lead told the person (message_user), or to one line when it had nothing to tell (end_turn).
import { bareToolName, END_TURN_TOOL, forPeople, inboxParts } from '@brigade/contracts'

/** What an item of a turn is here. */
export type NewsEntry =
  /** What the lead told the person: message.done's `said`. */
  | 'said'
  /** Anything else it wrote. */
  | 'message'
  /** A person's message, given to the turn while it ran. */
  | 'person'
  | 'other'

/**
 * How a turn that news started folds: `said`, to what it told the person; `quiet`, whole, as it had
 * nothing to tell; null, as any other turn (a person wrote in it, or it only answered in words).
 */
export function newsTurn(entries: NewsEntry[], quiet: boolean): 'said' | 'quiet' | null {
  if (entries.includes('person')) return null
  if (entries.includes('said')) return 'said'
  return quiet ? 'quiet' : null
}

/** How many things a prompt of Brigade's told the lead: an inbox's reports, and what came with them. */
export function newsCount(text: string) {
  // Without what only the lead is told, at its end.
  const parts = inboxParts(forPeople(text))
  return parts ? parts.lines.length + (parts.rest ? 1 : 0) : 1
}

/** Why a turn ended quietly, as its lead said: the last `end_turn` call's reason. */
export function quietReason(tools: { toolName: string; input: unknown }[]) {
  const call = tools.findLast((t) => bareToolName(t.toolName) === END_TURN_TOOL)
  const reason = (call?.input as { reason?: unknown } | null | undefined)?.reason
  return typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : ''
}

/** The member's chat first in its project's list, however quiet: that chat, among those shown. */
export const chatFirst = <T extends { chatOfProjectId?: string | null; startedBy: { id: string } }>(
  shown: T[],
  projectId: string | undefined,
  memberId: string | null,
) =>
  projectId
    ? shown.find((t) => t.chatOfProjectId === projectId && t.startedBy.id === memberId)
    : undefined

/** Each piece of work by where it stands. Suggested goals are in none: no work yet. */
export function workGroups<
  T extends {
    state: import('@brigade/contracts').ProjectWorkRow['state']
    queue?: { since: string }
  },
>(work: T[]) {
  const groups = [
    { label: 'Needs you', states: ['needs_you', 'failed'] },
    { label: 'Queued', states: ['queued'], queue: true },
    { label: 'Ready', states: ['ready'], queue: true },
    { label: 'Working', states: ['working'] },
    { label: 'In review', states: ['review'] },
    { label: 'Waiting', states: ['waiting', 'needs_parent'] },
    { label: 'Scheduled', states: ['scheduled'] },
    { label: 'Blocked', states: ['blocked'] },
    { label: 'Paused', states: ['paused'] },
    { label: 'Done', states: ['done'] },
    { label: 'Stopped', states: ['idle', 'cancelled'] },
  ]
  return groups
    .map((g) => {
      const rows = work.filter((r) => g.states.includes(r.state))
      // The lead's priorities order Ready. The runner reports no position across computers.
      if (g.label === 'Queued')
        rows.sort((a, b) => (a.queue?.since ?? '').localeCompare(b.queue?.since ?? ''))
      return { ...g, rows }
    })
    .filter((g) => g.rows.length)
}

/** Give waiting work its own line, even with many other states to summarize. */
export function workSummary<T extends { queue?: boolean; rows: unknown[] }>(groups: T[]) {
  const queue = groups.filter((g) => g.queue)
  const rest = groups.filter((g) => !g.queue)
  const visible = rest.length > 3 ? rest.slice(0, 2) : rest
  const more = rest.slice(visible.length).reduce((sum, g) => sum + g.rows.length, 0)
  return { queue, visible, more }
}
