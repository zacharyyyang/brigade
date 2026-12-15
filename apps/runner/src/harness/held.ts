// Calls Brigade keeps waiting for a person's approval (the API's HeldCall) whose tool returned
// without their result: the connection dropped while the call waited (STILL_WAITING). A new
// session that carries the thread on (a switch of account, of harness, a lost conversation) is
// told only what was said, never the calls made: told none of these, it made the same call again
// in its own words, and the person had two emails to approve for one reply (Dec 14). Each is
// kept by its ticket until the person decides it (thread.settle): from then on, the thread's
// message with the decision says what to do (a credential's approval asks for the call again).
import { readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

/**
 * What the teammate's tool says of a call that waited on a person when the connection dropped:
 * the API keeps it with its ticket, makes it once someone decides, and tells the thread.
 */
export const STILL_WAITING =
  'This is still waiting for a person to approve it (its ticket is open). Do not make the call again: ' +
  'once they decide, Brigade makes it and its result comes to this thread as a message. End your turn, ' +
  'or go on with work that does not depend on it.'

/** STILL_WAITING for the call on this ticket: the ticket says which decision ends it. */
export const stillWaitingOn = (ticketId: string) => `${STILL_WAITING} Its ticket: ${ticketId}.`

/** A call kept waiting for a person, as a new session is told it. */
export type HeldNote = {
  toolCallId: string
  toolName: string
  input: unknown
  at: string
  /** The ticket whose decision ends the wait. */
  ticketId: string
}

/** The newest kept: older ones were decided long ago or will not be. */
export const HELD_KEPT = 10
/** Kept this long: a ticket left open longer is unlikely to be the work under way. */
export const HELD_MAX_AGE_MS = 7 * 24 * 60 * 60_000
/** The most of a call's input a handoff quotes. */
const INPUT_CHARS = 400

const TICKET =
  /This is still waiting for a person to approve it \(its ticket is open\)\.[^]*?Its ticket: ([A-Za-z0-9_-]{1,64})\./

/**
 * The ticket a tool's result says its call waits on, kept by Brigade, or undefined. One that
 * names none (a runner before tickets were named) cannot be told decided, so it is not kept.
 */
export function stillWaiting(output: unknown) {
  const text = typeof output === 'string' ? output : JSON.stringify(output ?? '')
  return text ? TICKET.exec(text)?.[1] : undefined
}

/** `held` with `note` added (once per ticket), only the newest HELD_KEPT within HELD_MAX_AGE_MS. */
export function keepHeld(
  held: HeldNote[] | undefined,
  note: HeldNote | undefined,
  now = Date.now(),
) {
  const all = [
    ...(held ?? []).filter((h) => h.ticketId !== note?.ticketId),
    ...(note ? [note] : []),
  ]
  return all.filter((h) => now - Date.parse(h.at) < HELD_MAX_AGE_MS).slice(-HELD_KEPT)
}

/**
 * The call's input in a line, its short fields first (who to, what about), so a long one (an
 * email's body) is what a cut takes, wherever it came in the call.
 */
function quote(input: unknown) {
  let parsed = input
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input)
    } catch {
      parsed = input
    }
  }
  let text: string
  try {
    text =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? JSON.stringify(
            Object.fromEntries(
              Object.entries(parsed as Record<string, unknown>).sort(
                ([, a], [, b]) =>
                  (JSON.stringify(a) ?? '').length - (JSON.stringify(b) ?? '').length,
              ),
            ),
          )
        : (JSON.stringify(parsed) ?? '')
  } catch {
    text = String(parsed)
  }
  text = text.replace(/\s+/g, ' ')
  return text.length > INPUT_CHARS ? `${text.slice(0, INPUT_CHARS)} [cut]` : text
}

/** What a new session is told of the calls still waiting, or nothing when there are none. */
export function heldSection(held: HeldNote[] | undefined, now = Date.now()) {
  const kept = keepHeld(held, undefined, now)
  if (!kept.length) return undefined
  return [
    'Calls of the previous session still waiting for a person to approve them, each with its ' +
      'ticket open: once they decide, Brigade makes the call and its result comes to this thread ' +
      'as a message (a message above may already give it). Do not make any of them again, not even ' +
      'reworded or as a new draft: to change one, say so in your reply and let the person edit or ' +
      'deny its ticket.',
    ...kept.map((h) => `- ${h.toolName} (${h.at}): ${quote(h.input)}`),
  ].join('\n')
}

/**
 * A ticket decided while no session of the thread is loaded here: its note goes from the saved
 * state on disk (HarnessThread's, `file`), written whole. False when it had none.
 */
export async function forgetHeldIn(file: string, ticketId: string) {
  const text = await readFile(file, 'utf8').catch(() => undefined)
  if (!text) return false
  let state: { held?: HeldNote[] }
  try {
    state = JSON.parse(text) as { held?: HeldNote[] }
  } catch {
    return false
  }
  if (!state.held?.some((h) => h.ticketId === ticketId)) return false
  state.held = state.held.filter((h) => h.ticketId !== ticketId)
  if (!state.held.length) delete state.held
  const temp = `${file}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(state), { mode: 0o600 })
  await rename(temp, file)
  return true
}
