// A Markdown file a thread names that is not in the library: in a teammate's working folder on
// its computer, or given to the thread. It opens in the document panel like a library document
// (components/document-panel.tsx), in the same editor, and saves back to the computer
// (components/thread-file-view.tsx).
import type { EditTarget, ThreadFile } from '@brigade/contracts'

export type ThreadFileTarget = {
  kind: 'thread_file'
  threadId: string
  /** Whose working folder it is in; unset for a file given to the thread. */
  teammateId?: string
  /** As the thread names it (what was opened, without a `:line`), read again just so. */
  path: string
  /** A file given to the thread: its original, to download. */
  attachmentId?: string
}

/** What the document panel opens: a library or memory document, or a thread's file. */
export type DocumentTarget = EditTarget | ThreadFileTarget

/**
 * Opens in the document panel rather than the file panel: a Markdown file of a working folder
 * or given to the thread, read whole as text (one cut at 1 MB stays in the file panel, which
 * says so and offers the whole file).
 */
export const opensAsDocument = (file: ThreadFile) =>
  file.contentType === 'text/markdown' &&
  file.text !== undefined &&
  !file.truncated &&
  (file.source === 'thread' || file.source === 'attachment')

/** The file's target, as read from `path` (as opened, a `:line` dropped) in `threadId`. */
export const threadFileTarget = (
  threadId: string,
  file: ThreadFile,
  path: string,
): ThreadFileTarget => ({
  kind: 'thread_file',
  threadId,
  ...(file.source === 'thread' && file.teammateId ? { teammateId: file.teammateId } : {}),
  path: path.replace(/:\d+(:\d+)?$/, ''),
  ...(file.source === 'attachment' && file.attachmentId ? { attachmentId: file.attachmentId } : {}),
})

/** Reads it as the file panel does: GET /threads/:id/file. */
export const threadFileQuery = (target: ThreadFileTarget) =>
  `/threads/${target.threadId}/file?${new URLSearchParams({
    path: target.path,
    ...(target.teammateId ? { teammateId: target.teammateId } : {}),
  })}`

/**
 * Whether a read answered the file the target names: the API falls back to other folders, a
 * file given to the thread or the library when the path is not where it looked first.
 */
export const isTargetFile = (target: ThreadFileTarget, file: ThreadFile) =>
  target.teammateId
    ? file.source === 'thread' && file.teammateId === target.teammateId
    : file.source === 'attachment'

const FRONT_MATTER = /^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/

/**
 * A file's YAML front matter (a skill's name and description, say), which the editor has no
 * block for: kept aside while it is edited, and written back in front of it as it was.
 */
export function splitFrontMatter(text: string): { front: string; body: string } {
  const match = FRONT_MATTER.exec(text)
  if (!match) return { front: '', body: text }
  return {
    front: match[0].endsWith('\n') ? match[0] : `${match[0]}\n`,
    body: text.slice(match[0].length),
  }
}

/**
 * The text to write for what the editor holds: the front matter it was opened with, then the
 * body, ending with a newline when the file did.
 */
export function joinFrontMatter(front: string, body: string, endsWithNewline: boolean) {
  const text = front + body
  if (endsWithNewline && !text.endsWith('\n')) return `${text}\n`
  return text
}
