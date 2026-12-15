'use client'
// A thread's Markdown file (lib/thread-files.ts) in the document editor, as a library document
// shows: rich text, the same toolbar, Ask and Undo in the panel's bar. It saves on its own a
// moment after the last change, to the teammate's working folder on its computer, against the
// hash it was read at: a change made there since (the teammate writing it) is never written
// over without asking. While it shows, it checks every few seconds whether the file changed on
// the computer: with nothing waiting to be saved, it takes the new text in place.
//
// Edits not saved yet (the computer offline, a conflict to settle) are kept as the code editor
// keeps them (lib/code-drafts.ts): closed and opened again, the file shows them and saves them,
// still against the hash they started from. The file's front matter, which the editor has no
// block for, is kept aside and written back as it was. Its relative images load from the teammate's folder. Nothing can be uploaded into
// it: it is no library document.
import type { SavedThreadFile, SaveThreadFile, ThreadFile } from '@brigade/contracts'
import { blocksToMarkdown, markdownToBlocks } from '@brigade/editor'
import { useCreateBlockNote } from '@blocknote/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { blockDropCursor, blockDropExtension } from '@/components/document-block-drop'
import { blockSelectExtension } from '@/components/document-block-select'
import {
  DocumentBlockNoteView,
  editorSchema,
  type DocumentBlockEditor,
} from '@/components/document-blocks'
import { checkboxTapExtension } from '@/components/document-checkbox'
import { checklistLookExtension } from '@/components/document-checklist'
import type { DocumentEditorProps, DocumentHandle } from '@/components/document-editor'
import { DocumentLoading, documentFadeIn } from '@/components/document-loading'
import { relativeFile } from '@/components/file-links'
import { useThreadAccess } from '@/components/thread-file-discussion'
import { api, ApiError, documentFileUrl, threadImageUrl } from '@/lib/api'
import { draftKey, getDraft, setDraft } from '@/lib/code-drafts'
import { debouncedSave } from '@/lib/debounced-save'
import {
  isTargetFile,
  joinFrontMatter,
  splitFrontMatter,
  threadFileQuery,
  type ThreadFileTarget,
} from '@/lib/thread-files'
import { cn } from '@/lib/utils'

/** How long after the last change it saves. */
const SAVE_MS = 800
/** How often a file that shows is checked for changes on the computer. */
const WATCH_MS = 2500
/** How long watching waits after the computer did not answer (offline, restarting). */
const OFFLINE_PAUSE_MS = 15_000

type Props = Omit<DocumentEditorProps, 'target'> & { target: ThreadFileTarget }

/**
 * The saves of an editor of a file that closed, by teammate's folder, until they are done: a
 * file of that folder opens again only then, so it reads what they wrote and the edits they
 * kept, and their answers can no longer change what the new editor keeps. By folder rather than
 * by path: the same file can be named several ways (`draft.md`, `./draft.md`, its absolute path),
 * and which file a name reads is only known once it is read.
 */
const closing = new Map<string, Promise<void>>()
const folderOf = (target: ThreadFileTarget) =>
  JSON.stringify([target.threadId, target.teammateId ?? ''])

export function ThreadFileView(props: Props) {
  const { target } = props
  const [file, setFile] = useState<ThreadFile>()
  const [error, setError] = useState<string>()
  const access = useThreadAccess(target.threadId)
  useEffect(() => {
    let live = true
    const saving = closing.get(folderOf(target)) ?? Promise.resolve()
    void saving
      .then(() => api<ThreadFile>(threadFileQuery(target)))
      .then(
        (f) => {
          if (!live) return
          // Not where it was: the API looked elsewhere (another folder, the library).
          if (!isTargetFile(target, f)) return setError(`${target.path} is no longer there.`)
          if (f.text === undefined) return setError(`${target.path} is not a text file.`)
          setFile(f)
        },
        (e: Error) => live && setError(e.message),
      )
    return () => {
      live = false
    }
  }, [target])

  if (error) return <p className="text-sm text-destructive-text">{error}</p>
  if (!file || access === undefined) return <DocumentLoading />
  // Whole, in a teammate's folder, from a runner that writes files, for who may write in the thread.
  const editable =
    !!access?.mayPrompt &&
    file.source === 'thread' &&
    !!file.teammateId &&
    !!file.hash &&
    !file.truncated
  return <ThreadFileEditor {...props} file={file} editable={editable} />
}

function ThreadFileEditor({
  target,
  file,
  editable,
  label,
  className,
  ask,
  onHandle,
}: Props & { file: ThreadFile; editable: boolean }) {
  const { threadId } = target
  const teammateId = file.teammateId
  const folder = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : ''
  const editor = useCreateBlockNote({
    schema: editorSchema,
    // Its relative images, from the teammate's folder; nothing uploaded into it.
    resolveFileUrl: async (url: string) => {
      if (url.startsWith('asset:')) return documentFileUrl(url)
      const path = file.source === 'thread' ? relativeFile(url, folder) : undefined
      return path ? threadImageUrl(threadId, path, teammateId) : url
    },
    dropCursor: blockDropCursor(),
    extensions: [
      checklistLookExtension(),
      checkboxTapExtension(),
      blockDropExtension(),
      blockSelectExtension(),
    ],
  })

  /** Where its unsaved edits are kept, shared with the code editor; none while read only. */
  const key = editable && teammateId ? draftKey(threadId, teammateId, file.path) : undefined
  // Edits left unsaved when it last closed, as it opens.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as it opens
  const kept = useMemo(() => (key ? getDraft(key) : undefined), [])
  /** The text that fills the editor: the file, or the edits kept; again when it changed there. */
  const [source, setSource] = useState(() => ({
    text: kept?.text ?? file.text ?? '',
    n: 0,
    unsaved: !!kept,
  }))
  /** What the editor writes for the text on the computer, as last read or saved. */
  const savedBody = useRef('')
  /** The latest text sent or about to be: what the computer holds once saves are done. */
  const queued = useRef('')
  /** The file's front matter, kept aside, and whether it ends with a newline. */
  const shape = useRef({ front: '', newline: true })
  /** The hash a save expects to find on the computer. */
  const base = useRef(kept ? kept.base : file.hash)
  /** While the stored text fills it, its changes are not the person's. */
  const filling = useRef(true)
  /** Counts saves, so a check for changes that a save overtook is not taken for one. */
  const saves = useRef(0)
  /** Saves run one after another, each from the hash the one before left. */
  const queue = useRef<Promise<void>>(Promise.resolve())
  /** The editor's text as last converted, for what runs outside renders. */
  const current = useRef('')
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [error, setError] = useState<string>()
  const [gone, setGone] = useState(false)
  // For callbacks that outlive the render they were made in.
  const state = useRef({ conflict })
  state.current = { conflict }

  /** Unsaved edits, kept outside the panel; none once everything is on the computer. */
  const keep = (body: string) => {
    if (!key) return
    if (body === savedBody.current && queued.current === savedBody.current)
      return setDraft(key, undefined)
    const { front, newline } = shape.current
    setDraft(key, { text: joinFrontMatter(front, body, newline), base: base.current })
  }

  const write = async (body: string, force: boolean, seq: number) => {
    saves.current++
    setSaving(true)
    setError(undefined)
    const { front, newline } = shape.current
    try {
      const { hash } = await api<SavedThreadFile>(`/threads/${threadId}/file`, {
        method: 'PUT',
        body: {
          path: file.path,
          teammateId: teammateId!,
          text: joinFrontMatter(front, body, newline),
          ...(force || !base.current ? {} : { base: base.current }),
        } satisfies SaveThreadFile,
      })
      base.current = hash
      savedBody.current = body
      setConflict(false)
      setGone(false)
      // Changed since it was sent (typed on, or undone back): that waits for its own save.
      keep(current.current)
    } catch (e) {
      // Not on the computer: the next change, or Retry, sends it again. A save queued after
      // this one still goes, and stays what the computer will hold.
      if (seq === sent.current) queued.current = savedBody.current
      if (e instanceof ApiError && e.status === 409 && /changed since/.test(e.message)) {
        autosave.cancel()
        setConflict(true)
      } else setError((e as Error).message)
      keep(current.current)
    } finally {
      saves.current++
      setSaving(false)
    }
  }
  /** Counts saves queued: whether one is the latest. */
  const sent = useRef(0)
  const save = (body: string, force = false) => {
    const seq = ++sent.current
    queued.current = body
    queue.current = queue.current.then(() => {
      // A conflict found meanwhile: the person decides, not a save that waited.
      if (state.current.conflict && !force) {
        if (seq === sent.current) queued.current = savedBody.current
        return
      }
      return write(body, force, seq)
    })
    return queue.current
  }
  const saveRef = useRef(save)
  saveRef.current = save
  const [autosave] = useState(() => debouncedSave((text) => saveRef.current(text), SAVE_MS))
  // Closed (another tab in front, the panel gone): what waits is saved now, and kept if it fails.
  // The file opens again once these saves are done.
  useEffect(
    () => () => {
      autosave.close()
      const key = folderOf(target)
      const done = Promise.all([closing.get(key), queue.current]).then(() => {
        if (closing.get(key) === done) closing.delete(key)
      })
      closing.set(key, done)
    },
    [autosave, target],
  )

  useEffect(() => {
    // Only the last read fills the editor: an earlier one, still converting, would replace
    // blocks that are gone by then.
    let live = true
    filling.current = true
    const { front, body } = splitFrontMatter(source.text)
    shape.current = { front, newline: source.text.endsWith('\n') }
    void (async () => {
      const blocks = await markdownToBlocks(editor, body)
      if (!live) return
      // Out of the undo history: Undo goes back to the person's own edits, never to before the
      // file was read.
      editor.transact((tr) => {
        tr.setMeta('addToHistory', false)
        editor.replaceBlocks(editor.document, blocks as never)
      })
      const text = await blocksToMarkdown(editor, editor.document)
      if (!live) return
      current.current = text
      filling.current = false
      if (source.unsaved) {
        // Edits kept from before: not on the computer, so saved now, from the hash they
        // started from (a change made there since asks which to keep).
        savedBody.current = queued.current = ''
        autosave.schedule(text)
        return
      }
      savedBody.current = queued.current = text
    })()
    return () => {
      live = false
    }
  }, [editor, source, autosave])

  /** The file as it is now on the computer, in place of what shows. Whether it came in. */
  const takeTheirs = async (asked: boolean) => {
    const before = saves.current
    const now = await api<ThreadFile>(threadFileQuery(target)).catch(() => null)
    if (!now || !isTargetFile(target, now) || now.text === undefined || !now.hash) return false
    // Saved or typed meanwhile, unless the person asked for theirs: what they did stays, the
    // next check asks again.
    const pending =
      autosave.pending ||
      queued.current !== savedBody.current ||
      current.current !== savedBody.current
    if (before !== saves.current || (!asked && pending)) return false
    autosave.cancel()
    base.current = now.hash
    if (key) setDraft(key, undefined)
    setConflict(false)
    setGone(false)
    setError(undefined)
    setSource((s) => ({ text: now.text!, n: s.n + 1, unsaved: false }))
    return true
  }
  const theirs = useRef(takeTheirs)
  theirs.current = takeTheirs

  // While it shows: has it changed on the computer?
  const watched = !!teammateId && !!file.hash
  useEffect(() => {
    if (!watched) return
    let stopped = false
    let pausedUntil = 0
    const check = async () => {
      if (document.visibilityState !== 'visible' || Date.now() < pausedUntil) return
      if (filling.current || state.current.conflict) return
      const before = saves.current
      try {
        const { hashes } = await api<{ hashes: Record<string, string | null> }>(
          `/threads/${threadId}/code/hashes`,
          { body: { teammateId, paths: [file.path] } },
        )
        // A save started or ended meanwhile: its own change, not someone else's.
        if (stopped || before !== saves.current || saves.current % 2) return
        const now = hashes[file.path]
        if (now === undefined || now === base.current) return setGone(false)
        if (now === null) return setGone(true)
        setGone(false)
        const pending =
          autosave.pending ||
          queued.current !== savedBody.current ||
          current.current !== savedBody.current
        if (pending) {
          autosave.cancel()
          return setConflict(true)
        }
        await theirs.current(false)
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 409) return
        // A runner too old to tell: no watching. Offline or restarting: again in a while.
        if (/Update Brigade/.test(e.message)) stopped = true
        else pausedUntil = Date.now() + OFFLINE_PAUSE_MS
      }
    }
    const timer = setInterval(() => !stopped && void check(), WATCH_MS)
    const onFocus = () => {
      pausedUntil = 0
      if (!stopped) void check()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      stopped = true
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [watched, threadId, teammateId, file.path, autosave])

  useEditorHandle(editor, onHandle, !editable)

  const problem = gone
    ? 'This file is no longer on the computer.'
    : error
      ? `Could not save: ${error.replace(/\.$/, '')}. Your edits are kept here.`
      : undefined
  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <div className={documentFadeIn}>
        <DocumentBlockNoteView
          editor={editor}
          documentId=""
          label={label}
          ask={ask}
          readOnly={!editable}
          onChange={() => {
            if (filling.current || !editable) return
            void blocksToMarkdown(editor, editor.document).then((body) => {
              if (filling.current) return
              current.current = body
              keep(body)
              if (state.current.conflict) return
              // Compared with what the computer will hold once saves are done: undone back to
              // what was saved while a save was on its way still saves, to put that back.
              if (body !== queued.current) autosave.schedule(body)
              else autosave.cancel()
            })
          }}
        />
      </div>
      {(problem || conflict) && (
        <div
          role="alert"
          className="sticky bottom-0 mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-[color-mix(in_oklch,var(--warning)_14%,var(--card))] px-3 py-2 text-xs text-foreground"
        >
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
          <span className="min-w-0 flex-1">
            {conflict ? 'This file changed on the computer while you were editing it.' : problem}
          </span>
          {conflict ? (
            <>
              <button
                type="button"
                className="font-medium underline-offset-2 hover:underline"
                onClick={() => {
                  if (!window.confirm('Drop your edits and show the file as it is now?')) return
                  void theirs.current(true)
                }}
              >
                Show theirs
              </button>
              <button
                type="button"
                disabled={saving}
                className="font-medium underline-offset-2 hover:underline"
                onClick={() => void save(current.current, true)}
              >
                Keep mine
              </button>
            </>
          ) : (
            error && (
              <button
                type="button"
                disabled={saving}
                className="font-medium underline-offset-2 hover:underline"
                onClick={() => void save(current.current)}
              >
                Retry
              </button>
            )
          )}
        </div>
      )}
    </div>
  )
}

/** Tells the panel around the editor what it can act on: undo and redo, while it can be edited. */
function useEditorHandle(
  editor: DocumentBlockEditor,
  onHandle: DocumentEditorProps['onHandle'],
  readOnly: boolean,
) {
  useEffect(() => {
    if (!onHandle) return
    const handle: DocumentHandle = {
      ...(readOnly ? {} : { undo: () => editor.undo(), redo: () => editor.redo() }),
      progress: null,
    }
    onHandle(handle)
  }, [editor, onHandle, readOnly])
  useEffect(() => (onHandle ? () => onHandle(null) : undefined), [onHandle])
}
