// Terminals on a thread's computer (docs/decisions.md, Takeover): their size, how many a member may have
// open, and the note a thread gets of what was run in one while nobody had control.
import { z } from 'zod'

/** A terminal's width, in columns. */
export const TerminalCols = z.number().int().min(20).max(400)
/** A terminal's height, in rows. */
export const TerminalRows = z.number().int().min(5).max(200)

/** Terminals a member may have open at once in one thread. */
export const TERMINALS_PER_THREAD = 8

/** Longest a Brigade note may be (thread.note). */
const NOTE_MAX = 2000
const COMMAND_MAX = 200
const COMMANDS_SHOWN = 20
const FILES_SHOWN = 30

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 3)}...` : text

/**
 * What the thread's teammates are told, as Brigade's note, once a terminal opened without control
 * ends: who used it, the commands run (each clipped, the last ones kept), the files changed in the
 * thread's folder since it opened. Null when nothing was run and nothing changed.
 */
export function terminalNote({
  name,
  commands,
  files,
}: {
  name?: string
  commands: string[]
  files: string[]
}): string | null {
  const run = commands.map((c) => c.trim()).filter(Boolean)
  if (run.length === 0 && files.length === 0) return null
  const who = name?.trim() || 'A member'
  const lines = [
    `${who} used a terminal in this thread's folder alongside you, without taking control of the thread.`,
  ]
  if (run.length) {
    const shown = run.slice(-COMMANDS_SHOWN)
    lines.push(
      '',
      run.length > shown.length
        ? `Commands run (the last ${shown.length} of ${run.length}):`
        : 'Commands run:',
      ...shown.map((c) => `- ${clip(c.replace(/\s+/g, ' '), COMMAND_MAX)}`),
    )
  }
  if (files.length) {
    const shown = files.slice(0, FILES_SHOWN)
    lines.push(
      '',
      'Files changed meanwhile:',
      ...shown.map((f) => `- ${clip(f, COMMAND_MAX)}`),
      ...(files.length > shown.length ? [`- and ${files.length - shown.length} more`] : []),
    )
  } else lines.push('', 'No file changed in the folder meanwhile.')
  return clip(lines.join('\n'), NOTE_MAX)
}
