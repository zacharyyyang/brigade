// Side chats (docs/side-panel.md, Side chat): a conversation beside a thread, in a tab of its
// panel, on the same teammate, computer and folder, started from a copy of the thread's
// conversation. Its first turn is told where it is (sideChatNote) and what the thread did since its
// last finished turn (sideDigest), which the copy may not hold: both built by code, no model.

/** The digest of what the thread did since its last finished turn, at most: its oldest lines go first. */
export const SIDE_DIGEST_MAX = 8_000

/** Each line of the digest, at most: a long message or command is cut. */
const LINE_MAX = 600

/** The title of a new side chat: its tab and Details name it so. */
export const SIDE_CHAT_TITLE = 'Side chat'

/** A stored event of the thread, as the digest reads it. */
export type DigestEvent = {
  type: string
  text?: unknown
  toolName?: unknown
  input?: unknown
  isError?: unknown
}

const oneLine = (text: string, max = LINE_MAX) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** What a tool call was about, in a few words: its command, file, path or query. */
function callOf(toolName: string, input: unknown): string {
  const name = toolName.replace(/^mcp__[^_]+(?:_[^_]+)*__/, '')
  if (!input || typeof input !== 'object') return name
  const i = input as Record<string, unknown>
  const what = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'title', 'description']
    .map((key) => i[key])
    .find((v): v is string => typeof v === 'string' && v.trim() !== '')
  return what ? `${name}: ${what}` : name
}

/**
 * What the thread did since its last finished turn, from its stored events in order: the person's
 * messages, its teammate's messages and the tools it ran, a line each. Empty when its last turn
 * ended and nothing came since. At most `max` characters, its oldest lines cut first.
 */
export function sideDigest(events: DigestEvent[], max = SIDE_DIGEST_MAX): string {
  const last = events.findLastIndex((e) => e.type === 'turn.completed')
  const lines: string[] = []
  for (const e of events.slice(last + 1)) {
    if (e.type === 'message.user' && typeof e.text === 'string' && e.text.trim())
      lines.push(`- The person wrote: ${oneLine(e.text)}`)
    else if (e.type === 'message.done' && typeof e.text === 'string' && e.text.trim())
      lines.push(`- The teammate wrote: ${oneLine(e.text)}`)
    else if (e.type === 'tool.started' && typeof e.toolName === 'string')
      lines.push(`- Ran ${oneLine(callOf(e.toolName, e.input), 300)}`)
    else if (e.type === 'tool.finished' && e.isError === true && typeof e.toolName === 'string')
      lines.push(`- ${oneLine(e.toolName, 100)} failed`)
  }
  // The newest lines are kept: they say where the thread is now.
  let size = 0
  let from = lines.length
  while (from > 0 && size + lines[from - 1]!.length + 1 <= max) size += lines[--from]!.length + 1
  const kept = lines.slice(from)
  if (from > 0 && kept.length) kept.unshift(`- (${from} earlier steps left out)`)
  return kept.join('\n')
}

/**
 * What a side chat's first turn is told before the person's message: that it is a side chat
 * beside the thread, which may still be running in the same folder, and must not take its task
 * over; then what that thread did since its last finished turn.
 */
export function sideChatNote(input: {
  parentTitle: string
  digest: string
  /** Its conversation so far is a copy of the thread's (a fork), not a written account. */
  forked: boolean
}) {
  const title = oneLine(input.parentTitle, 200).replace(/["\n]/g, '')
  return [
    `You are in a side chat beside the thread "${title}": the person asks you something on the side while that thread keeps its own course. ${
      input.forked
        ? 'Your conversation so far is a copy of that thread’s.'
        : 'What that thread said so far is told below.'
    } The main thread may still be running, in the same folder as you: do not continue or redo its task, and leave its files and branches as they are unless the person asks you to change them here. Answer what the person asks in this side chat.`,
    input.digest &&
      `What the main thread did since its last finished turn (your copy may hold part of it):\n\n${input.digest}`,
  ]
    .filter(Boolean)
    .join('\n\n')
}
