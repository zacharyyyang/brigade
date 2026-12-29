// A project's chat (docs/project-chat.md, the project_chat feature): one conversation per person
// and project, whose teammate leads the work there. It starts threads of its own, hears all they
// report in one inbox, one turn at a time, and writes to the person only when it matters. Nothing
// here applies to any other thread.
import { z } from 'zod'

/** The threads a chat's lead may have at work at once, right under it. Internal, not a setting. */
export const CHAT_THREADS_AT_WORK = 12
/** At work at once under one of those threads (its own sub-threads). */
export const CHAT_HELPERS_AT_WORK = 8
/** At work at once in all, over both levels. */
export const CHAT_TREE_AT_WORK = 24
/** Threads a chat's lead may start in 24 hours. */
export const CHAT_THREADS_A_DAY = 40
/**
 * Turns its threads' news may start in 24 hours with no word from the person: past it, the inbox
 * is held until they write (ChatPause `limit`).
 */
export const CHAT_NEWS_TURNS = 100
/**
 * How long merges wait for one another before their lead hears of them, so that several pull requests
 * merged in a row reach it as one update.
 */
export const CHAT_MERGE_WINDOW_MS = 60_000
/**
 * Open work nobody is on wakes its lead after this long with no activity, then after twice as long
 * each time nothing changed, CHAT_CHECKS times at most.
 */
export const CHAT_CHECK_MS = 4 * 60 * 60_000
export const CHAT_CHECKS = 5
/** Goals a lead may have suggested at once, waiting for the person. */
export const CHAT_SUGGESTIONS = 3
/** The furthest a task may wait for a date, or before what it waits for is checked. */
export const TASK_WAIT_MAX_DAYS = 90
/** The longest message of the person's added to a brief, word for word. */
export const PERSON_WORDS_MAX = 4_000

/**
 * Why a chat's inbox is held, until the person writes: they stopped its turn, a turn failed, or
 * its threads' news started too many turns without them (CHAT_NEWS_TURNS).
 */
export type ChatPause = 'stopped' | 'failed' | 'limit'

/** How the inbox's prompt begins. */
export const INBOX_HEAD = 'From your project’s threads:'
/** How it begins with none of their reports: a wake-up, a merge, a reply. */
const NEWS_HEAD = 'News for you:'
/** What follows, for the lead only. */
export const INBOX_HINT =
  'The person did not write this, and is not waiting for an answer. Do what it calls for: `read_child` ' +
  'for a report in full, `message_thread` to answer a thread or send it on, `start_child` for what ' +
  'comes next. Before you end, go through every open task: start what is ready, and pause what you ' +
  'cannot move with what it waits for. Then tell the person with `message_user` only what they would ' +
  'want to hear now (a result, a problem, every choice you need from them, together), or call ' +
  '`end_turn` when there is nothing.'
/** INBOX_HINT as leads were told it before, still in their chats' messages. */
export const INBOX_HINT_BEFORE =
  'The person did not write this, and is not waiting for an answer. Do what it calls for: `read_child` ' +
  'for a report in full, `message_thread` to answer a thread or send it on, `start_child` for what ' +
  'comes next. Then tell the person with `message_user` only what they would want to hear now (a ' +
  'result, a problem, a choice only they can make), or call `end_turn` when there is nothing.'

/** One report's line (inboxLine). */
const REPORT_LINE = /^- .+? · “.*” \([a-z0-9]+\): /

/** Whether a wake-up's note is one report's line, to list with the others. */
export const isInboxLine = (note: string) => REPORT_LINE.test(note) && !note.includes('\n')

/** The note of reports it waited for together (batchNote: reviews it asked for), all in. */
const BATCH_NOTE = /^(?:The child thread you were|\d+ child threads you were) waiting for ha/

/** Everything that came for a chat since its last turn, in one prompt: the reports, then the rest. */
export function inboxNote(notes: string[]) {
  const linesOf = (note: string) =>
    isInboxLine(note)
      ? [note]
      : BATCH_NOTE.test(note)
        ? note.split('\n').filter((l) => REPORT_LINE.test(l))
        : []
  const lines = notes.flatMap(linesOf)
  const others = notes.filter((n) => !linesOf(n).length)
  return [
    lines.length ? `${INBOX_HEAD}\n${lines.join('\n')}` : NEWS_HEAD,
    ...others,
    INBOX_HINT,
  ].join('\n\n')
}

/** An inbox's reports, and what came with them, read back without its hint; null: not one. */
export function inboxParts(note: string): { lines: string[]; rest: string } | null {
  if (!note.startsWith(`${INBOX_HEAD}\n`)) return null
  const [first = '', ...rest] = note.slice(INBOX_HEAD.length + 1).split('\n\n')
  return { lines: first.split('\n').filter(Boolean), rest: rest.join('\n\n').trim() }
}

/** Above the person's words in a brief (childPrompt): whose they are, and how far they count. */
export const PERSON_WORDS_HEAD =
  'The project chat owner’s messages for this work, word for word in order (excerpts marked when shortened). ' +
  'Use only the part relevant to this task. A quote, a brief or an earlier yes never authorizes a new action. ' +
  'Obtain any required approvals directly in this thread.'

export type TaskPriority = 'high' | 'normal' | 'low'

/**
 * What a paused task waits for. `person`: an answer only they can give, an open ticket of the chat
 * until then. `event`: something outside, looked at again at `until`, when its lead is woken.
 * `hold`: the person paused it, or set its question aside: only what they write after
 * `since` releases it. Unset on a task paused before these.
 */
export type TaskWait =
  | { kind: 'person'; ask: string; since: string }
  | { kind: 'event'; for: string; until: string; since: string }
  | { kind: 'hold'; since: string }

/** What a message in a project's chat settles: a task's question (by its ticket), or a suggested goal. */
export const TaskAnswer = z.object({
  id: z.string().min(1).max(64),
  ticketId: z.string().min(1).max(64).optional(),
})
export type TaskAnswer = z.infer<typeof TaskAnswer>

/** A goal the lead suggests: nothing is done on it until the person starts it. */
export type SuggestedGoal = {
  id: string
  version: number
  goal: string
  expected: string
  why: string
}
export type ChatTask = {
  id: string
  version: number
  priority: TaskPriority
  state: 'queued' | 'active' | 'delegated' | 'paused' | 'done'
  threadId: string | null
  blockedBy: string[]
  work: ChatWork
}

/** Notes are scoped to one project chat. Only the API can attach a member event. */
export type ChatWork = {
  chatId: string
  requestIds: number[]
  finishedBy?: 'lead' | 'worker'
  checkpoint?: string
  next?: string
  goal: string
  expected: string
  decisions: string[]
  dependsOn: string[]
  result?: string
  /** Why it is paused. */
  wait?: TaskWait
  /** On a suggested goal: why it is worth doing now. */
  why?: string
}

/** A thread a chat leads, for its roster. */
export type RosterThread = {
  id: string
  title: string
  teammate: string
  level: number
  /** What it is at, in the Tree section's words (TreeNodeState). */
  state: string
  /** What it waits on the person for: its open questions' and tickets' titles. */
  asks: string[]
  pullRequests: { repository: string; number: number; state: string }[]
  work?: ChatWork
  reported?: string
  /** When it last changed. */
  at: string
}

const STATES: Record<string, string> = {
  working: 'working',
  queued: 'queued on its computer, not running yet',
  waiting: 'waiting for its own sub-threads',
  needs_you: 'needs the person',
  needs_parent: 'waits for your answer',
  failed: 'failed',
  done: 'reported',
  cancelled: 'cancelled',
  idle: 'idle',
}

const one = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

/** How long ago, for the lead: minutes, hours, then days. */
function ago(at: string, now: number) {
  const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000))
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`
}

/** Threads a roster lists; the settled ones past it are only counted. */
const ROSTER_THREADS = 40

/**
 * Every thread a chat leads and what each is at, given to its lead with each turn: it never works
 * from what it remembers. The ones at work or waiting first, each before its own sub-threads.
 */
export function chatRoster(threads: RosterThread[], now = Date.now(), limit = 39000) {
  const head = `Your project’s threads as of ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC (Brigade’s list; the person does not see this note):`
  if (!threads.length) return `${head}\nNone yet.`
  const shown = threads.slice(0, ROSTER_THREADS)
  const lines = shown.map((t) => {
    const facts = [
      `${STATES[t.state] ?? t.state}, ${ago(t.at, now)}`,
      ...(t.work
        ? [
            'request IDs ' + (t.work.requestIds.join(', ') || 'handed over'),
            'goal ' + one(t.work.goal, 100),
            'expected ' + one(t.work.expected, 140),
            ...(t.work.decisions.length
              ? ['decisions ' + one(t.work.decisions.slice(-3).join(' / '), 180)]
              : []),
            ...(t.work.dependsOn.length ? ['depends on ' + t.work.dependsOn.join(', ')] : []),
            ...(t.work.result ? ['verified result ' + one(t.work.result, 140)] : []),
          ]
        : []),
      ...(t.reported ? ['reported ' + one(t.reported, 160)] : []),
      ...t.asks.slice(0, 3).map((a) => `asks them “${one(a, 120)}”`),
      ...t.pullRequests
        .slice(0, 3)
        .map((p) => `${p.repository}#${p.number} ${p.state === 'open' ? 'open' : p.state}`),
    ]
    return `${t.level > 1 ? '  ' : ''}- “${one(t.title, 100)}” (${t.id}), ${t.teammate}: ${facts.join('; ')}`
  })
  // Keep the roster within ThreadSpec.chat's limit, without cutting a line in half.
  let size = 0
  for (const [i, line] of lines.entries()) {
    size += line.length + 1
    if (size > limit) {
      lines.length = i
      break
    }
  }
  const more = threads.length - lines.length
  if (more) lines.push(`And ${more} more: \`list_children\` shows them.`)
  return [head, ...lines].join('\n')
}

/** What one of a chat's threads waits on a person for (GET /threads/:id/asks). */
export type ChatAsk = {
  id: string
  /** Ticket kind. Approvals use the existing member-scoped Tickets response. */
  type: string
  title: string
  createdAt: string
  thread: { id: string; title: string; teammate: { id: string; name: string } }
  mayAnswer: boolean
  /** A question's or a request's, whole; null for the others. */
  payload: Record<string, unknown> | null
}

/** A member's chat of a project, on its page (GET /projects/:id/chat). */
export type ProjectChatSummary = {
  id: string
  status: string
  pause: ChatPause | null
  teammate: { id: string; name: string }
  updatedAt: string
  /** What its lead last told the person, cut short. */
  said: string | null
}

/** One row in the project chat's work panel. */
export type ProjectWorkRow = {
  id: string
  title: string
  teammate: { id: string; name: string }
  parentId: string
  state:
    | import('./children.js').TreeNodeState
    | 'ready'
    | 'blocked'
    | 'paused'
    | 'review'
    | 'queued'
    /** Paused until a date. */
    | 'scheduled'
    | 'suggested'
  /** The executor is waiting for its computer. A task awaiting assignment is 'ready' instead. */
  queue?: { reason: 'slot' | 'memory'; since: string; computer: string }
  task?: Omit<ChatTask, 'work'>
  /** A goal its lead suggests (`suggested`): no task yet. */
  goal?: SuggestedGoal
  mayManage?: boolean
  lead?: boolean
  status: string
  mayWrite: boolean
  pulls: { repository: string; number: number; title: string | null }[]
  work?: ChatWork
  report?: string
}

/** A task's date for its lead, to the minute, in UTC. */
const utc = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`

/** What a paused task waits for, in its lead's words (its list of tasks). */
export function waitLine(wait: TaskWait | undefined, now = Date.now()) {
  if (!wait) return 'paused with no reason: resume it, or pause it again with what it waits for'
  if (wait.kind === 'person') return `waits for the person: “${wait.ask}”`
  if (wait.kind === 'hold') return 'paused by the person: leave it until they ask for it'
  return Date.parse(wait.until) <= now
    ? `was waiting until ${utc(wait.until)} for “${wait.for}”: check it now`
    : `waits until ${utc(wait.until)} for “${wait.for}”`
}
