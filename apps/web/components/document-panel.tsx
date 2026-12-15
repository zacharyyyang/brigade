'use client'
// Documents open in a panel beside whatever page is showing, the way an
// artifact opens beside a chat: from the library, a thread, search. Any library
// file opens here, shown as what it is (lib/file-view.ts): a Markdown document
// in the live editor, another text file as text, anything else as the library
// previews it; memory files too. Each one opened is a tab; from two on, a row of tabs shows them, with a dot on those
// a teammate changed since you last looked. The panel stays open while you
// move between pages, and its tabs across a reload. Minimized (⌄, ⌘. or a
// swipe down on a phone), it folds into a round button, with what it shows
// kept as it was: under a thread's Preview, else at the top right of the page
// (DocumentsButton). A click on it brings it back.
import { toolFolderOf, type LibraryFile, type ThreadFile } from '@brigade/contracts'
import {
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  Copy,
  Download,
  FileText,
  FolderInput,
  History,
  Library,
  Link2,
  List,
  Pin,
  PinOff,
  Pause,
  Pencil,
  Play,
  Redo2,
  Scan,
  Trash2,
  Undo2,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import Link from 'next/link'
import { TeammateAvatar, useDashboard } from '@/components/dashboard'
import { useDocumentDiscussion } from '@/components/document-discussion'
import { useThreadFileDiscussion } from '@/components/thread-file-discussion'
import { useHandOff } from '@/components/list-items'
import { DocumentEditor } from '@/components/document-editor'
import { FilesBesideMenu } from '@/components/document-path'
import type { DocumentHandle } from '@/components/document-editor'
import {
  AskButton,
  BarNote,
  FileHeader,
  FileTitleMenu,
  FLOATING_BAR_ROOM,
  FloatingBar,
  HeaderDivider,
} from '@/components/file-frame'
import { fileKind, kindStyle, type CardKind } from '@/components/library-cards'
import { pinDone, pinLocally, usePinnedFiles } from '@/components/sidebar-pinned-files'
import { fileIcon } from '@/components/file-icon'
import { FilePreview, togglePlay } from '@/components/file-preview'
import { FileRenameDialog } from '@/components/file-rename'
import { FileHistory } from '@/components/library-history'
import { ImageHeaderActions } from '@/components/image-actions'
import { TextFile } from '@/components/library-text-file'
import { PUBLIC_LINK, ShareButton, useShare } from '@/components/share-button'
import { PanelExpandButton, SidePanel } from '@/components/side-panel'
import { ToolPanel } from '@/components/tool-view'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/ui/tooltip'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { api, ApiError, attachmentUrl, uploadNewToLibrary } from '@/lib/api'
import { changedSince, type Stamps } from '@/lib/document-changes'
import { foldIntoButton, unfoldFromButton } from '@/lib/fold-animation'
import {
  downloadable,
  fileView,
  lookupAfter,
  type FileLookup,
  type FileView,
} from '@/lib/file-view'
import { contentUrl } from '@/lib/library-urls'
import { isMac, useIsMac } from '@/lib/platform'
import { openIntent, prepareDocument } from '@/lib/prepare-document'
import { threadFileTarget, type DocumentTarget, type ThreadFileTarget } from '@/lib/thread-files'
import { useLive } from '@/lib/use-live'
import { cn } from '@/lib/utils'

export type OpenDocument = {
  /** A library or memory document, or a thread's Markdown file (lib/thread-files.ts). */
  target: DocumentTarget
  /** "refunds.md", "Workspace memory". */
  title: string
  /** The folder, or what the document is for. */
  subtitle?: string
  /**
   * A library file: what it is, when the opener knew (the library's list, a thread's file), so
   * it shows at once. Otherwise the panel asks the API (lib/file-view.ts).
   */
  contentType?: string
  editable?: boolean
}

/** "1:05": a video's time, in seconds. */
const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`

/** The zoom steps of an image or a PDF in the panel: 1 fits its width. */
const ZOOMS = [0.5, 0.75, 1, 1.5, 2, 3]

/** Whether it shows in the live editor (lib/file-view.ts), as far as the opener knew. */
const inEditor = (document: OpenDocument) =>
  document.target.kind !== 'library' || fileView(document.title, document, undefined) === 'editor'

/** `history`: open on its History, as the library's row menu asks. */
type OpenOptions = { history?: boolean }

type DocumentPanel = {
  /** The tab in front, while the panel shows (not minimized). */
  current: OpenDocument | null
  /** The tab in front while the panel is minimized to its button (DocumentsButton). */
  minimized: OpenDocument | null
  tabs: OpenDocument[]
  /** Library files a teammate changed since you last had them in front. */
  changed: ReadonlySet<string>
  /** Shows it, in its tab: a new one after the tab in front. */
  open: (document: OpenDocument, options?: OpenOptions) => void
  /** Shows it in place of the tab in front (or in its own tab, when it has one already). */
  replace: (document: OpenDocument) => void
  /** The tab, by its key, that was opened on its History: it shows that first. */
  historyFor: string | null
  /** Hides the panel; its tabs come back with the next document opened. */
  close: () => void
  /** Puts it away in its button, what it shows kept; `restore` (or opening a document) brings it back. */
  minimize: () => void
  restore: () => void
  /** Closes a document's tab, e.g. once the file is deleted. */
  remove: (target: DocumentTarget) => void
  /** Closes every tab, and the panel. */
  closeAll: () => void
  /**
   * The document Ask stepped aside from, below xl: the reply that mentions it offers
   * to open it again (AskedDocument), until the person dismisses that.
   */
  asked: OpenDocument | null
  setAsked: (document: OpenDocument | null) => void
}

const Context = createContext<DocumentPanel | null>(null)
const TABS_KEY = 'brigade:open-documents'
/** Before tabs: the one document open. */
const OPEN_KEY = 'brigade:open-document'

const keyOf = (target: DocumentTarget) => JSON.stringify(target)

export function useDocumentPanel() {
  const value = useContext(Context)
  if (!value) throw new Error('useDocumentPanel outside DocumentPanelProvider')
  return value
}

/** The panel, where there is one (the dashboard); null elsewhere. */
export const useOptionalDocumentPanel = () => useContext(Context)

/** A library file's panel title: its name, and its folder below; what it is, when known. */
export function libraryDocument(file: {
  id: string
  path: string
  contentType?: string
  editable?: boolean
}): OpenDocument {
  const slash = file.path.lastIndexOf('/')
  return {
    target: { kind: 'library', id: file.id },
    title: file.path.slice(slash + 1),
    ...(slash > 0 ? { subtitle: file.path.slice(0, slash) } : {}),
    ...(file.contentType !== undefined ? { contentType: file.contentType } : {}),
    ...(file.editable !== undefined ? { editable: file.editable } : {}),
  }
}

/**
 * A thread's Markdown file, read from `path` in `threadId` (lib/thread-files.ts): its name,
 * and its folder below.
 */
export function threadFileDocument(threadId: string, file: ThreadFile, path: string): OpenDocument {
  const target = threadFileTarget(threadId, file, path)
  // Where it is in the teammate's folder, as the read says, whatever way it was named.
  const shown = file.source === 'thread' ? file.path : target.path
  const slash = shown.lastIndexOf('/')
  return {
    target,
    title: shown.slice(slash + 1),
    ...(slash > 0 ? { subtitle: shown.slice(0, slash) } : {}),
    contentType: file.contentType,
  }
}

type Tabs = { tabs: OpenDocument[]; active: string | null; minimized?: boolean }

export function DocumentPanelProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<Tabs>({ tabs: [], active: null })
  const [changed, setChanged] = useState<ReadonlySet<string>>(new Set())
  const [asked, setAsked] = useState<OpenDocument | null>(null)
  const [historyFor, setHistoryFor] = useState<string | null>(null)

  // What was open before a reload, in this tab.
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(TABS_KEY)
      if (saved) return setState(JSON.parse(saved) as Tabs)
      const one = sessionStorage.getItem(OPEN_KEY)
      if (one) {
        const document = JSON.parse(one) as OpenDocument
        setState({ tabs: [document], active: keyOf(document.target) })
      }
    } catch {}
  }, [])

  const update = useCallback((next: (s: Tabs) => Tabs) => {
    setState((s) => {
      const state = next(s)
      try {
        if (state.tabs.length) sessionStorage.setItem(TABS_KEY, JSON.stringify(state))
        else sessionStorage.removeItem(TABS_KEY)
        sessionStorage.removeItem(OPEN_KEY)
      } catch {}
      return state
    })
  }, [])

  const seen = useCallback((target: DocumentTarget) => {
    if (target.kind !== 'library') return
    setChanged((c) => {
      if (!c.has(target.id)) return c
      const next = new Set(c)
      next.delete(target.id)
      return next
    })
  }, [])

  const open = useCallback(
    (document: OpenDocument, options: OpenOptions = {}) => {
      const key = keyOf(document.target)
      // Opening it now rather than once the editor's code is in: both at once.
      if (inEditor(document) && document.target.kind !== 'thread_file')
        prepareDocument(document.target)
      seen(document.target)
      setHistoryFor(options.history ? key : null)
      update(({ tabs, active }) => {
        const at = tabs.findIndex((t) => keyOf(t.target) === key)
        if (at >= 0) return { tabs: tabs.with(at, document), active: key, minimized: false }
        const after = tabs.findIndex((t) => keyOf(t.target) === active)
        return { tabs: tabs.toSpliced(after + 1, 0, document), active: key, minimized: false }
      })
    },
    [update, seen],
  )
  const replace = useCallback(
    (document: OpenDocument) => {
      const key = keyOf(document.target)
      if (inEditor(document) && document.target.kind !== 'thread_file')
        prepareDocument(document.target)
      seen(document.target)
      setHistoryFor(null)
      update(({ tabs, active }) => {
        const at = tabs.findIndex((t) => keyOf(t.target) === key)
        if (at >= 0) return { tabs: tabs.with(at, document), active: key, minimized: false }
        const front = tabs.findIndex((t) => keyOf(t.target) === active)
        if (front < 0) return { tabs: [...tabs, document], active: key, minimized: false }
        return { tabs: tabs.with(front, document), active: key, minimized: false }
      })
    },
    [update, seen],
  )
  const close = useCallback(
    () => update((s) => ({ ...s, active: null, minimized: false })),
    [update],
  )
  // Each way in or out (⌄, ⌘., a swipe, the button, a page change) shows where it goes.
  const minimize = useCallback(() => {
    foldIntoButton()
    update((s) => (s.active ? { ...s, minimized: true } : s))
  }, [update])
  const restore = useCallback(() => {
    unfoldFromButton()
    update((s) => {
      // What changed while it was put away has been seen once it is back.
      const front = s.tabs.find((t) => keyOf(t.target) === s.active)
      if (front) seen(front.target)
      return { ...s, minimized: false }
    })
  }, [update, seen])
  const closeAll = useCallback(() => update(() => ({ tabs: [], active: null })), [update])
  const remove = useCallback(
    (target: DocumentTarget) => {
      const key = keyOf(target)
      update(({ tabs, active }) => {
        const at = tabs.findIndex((t) => keyOf(t.target) === key)
        if (at < 0) return { tabs, active }
        const rest = tabs.toSpliced(at, 1)
        if (active !== key) return { tabs: rest, active }
        // The neighbour comes in front, as in an editor.
        const next = rest[Math.min(at, rest.length - 1)]
        if (next) seen(next.target)
        return { tabs: rest, active: next ? keyOf(next.target) : null }
      })
    },
    [update, seen],
  )

  const front = state.tabs.find((t) => keyOf(t.target) === state.active) ?? null
  const current = state.minimized ? null : front
  const minimized = state.minimized ? front : null
  const value = useMemo(
    () => ({
      current,
      minimized,
      tabs: state.tabs,
      changed,
      open,
      replace,
      historyFor,
      close,
      minimize,
      restore,
      remove,
      closeAll,
      asked,
      setAsked,
    }),
    [
      current,
      minimized,
      state.tabs,
      changed,
      open,
      replace,
      historyFor,
      close,
      minimize,
      restore,
      remove,
      closeAll,
      asked,
    ],
  )
  // Kept while the panel is hidden, so what changed meanwhile still shows when it comes back.
  const stamps = useRef<Stamps>(new Map())
  const watched = state.tabs.flatMap((t) => (t.target.kind === 'library' ? [t.target.id] : []))
  return (
    <Context.Provider value={value}>
      {children}
      {front && (state.tabs.length > 1 || state.minimized) && watched.length > 0 && (
        <WatchChanges
          stamps={stamps.current}
          ids={watched}
          // Minimized, the one in front is out of sight too: its changes are marked.
          front={!state.minimized && front.target.kind === 'library' ? front.target.id : null}
          onChanged={(ids) => setChanged((c) => new Set([...c, ...ids]))}
        />
      )}
    </Context.Provider>
  )
}

/**
 * Marks the library files open in tabs behind the one in front when a
 * teammate changes them: each time the library changes, compares when each
 * was last written with what it was before.
 */
function WatchChanges({
  stamps,
  ids,
  front,
  onChanged,
}: {
  stamps: Stamps
  ids: string[]
  front: string | null
  onChanged: (ids: string[]) => void
}) {
  const latest = useRef({ ids, front, onChanged })
  latest.current = { ids, front, onChanged }

  const check = useCallback(async () => {
    let files: LibraryFile[]
    try {
      files = await api<LibraryFile[]>('/library')
    } catch {
      return
    }
    const { ids, front, onChanged } = latest.current
    const marked = changedSince(stamps, files, ids, front)
    if (marked.length) onChanged(marked)
  }, [stamps])

  // A look as it shows and each time the tabs change: what changed while the
  // panel was hidden, and where each new tab's file stands, to compare with later.
  const opened = ids.join()
  useEffect(() => {
    void check()
  }, [opened, check])

  useLive((message) => {
    if (message.type === 'library.updated') void check()
  })
  return null
}

/**
 * A library file as the API has it now (GET /library/:id), again each time the library
 * changes: undefined until it answers, or when it never could; null once it says the file is
 * gone. A refresh that fails keeps what was read (lookupAfter). A route the API does not have
 * yet answers 404 without that message: not taken for gone.
 */
function useLibraryFile(id: string | null) {
  const [state, setState] = useState<FileLookup<LibraryFile>>()
  const asked = useRef(0)
  const load = useCallback(() => {
    if (!id) return
    const ask = ++asked.current
    api<LibraryFile>(`/library/${id}`).then(
      (file) => ask === asked.current && setState((s) => lookupAfter(s, id, { file })),
      (e: Error) => {
        if (ask !== asked.current) return
        const gone = e instanceof ApiError && e.status === 404 && e.message === 'File not found'
        setState((s) => lookupAfter(s, id, gone ? { gone: true } : { error: e.message }))
      },
    )
  }, [id])
  useEffect(() => load(), [load])
  useLive((message) => {
    if (message.type === 'library.updated') load()
  })
  const now = state?.id === id ? state : undefined
  return { file: now?.file, error: now?.error, reload: load }
}

const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')

/** A tab's icon: a memory file's, else its file's by what it is, as far as known. */
function iconOf(document: OpenDocument) {
  if (document.target.kind === 'thread_file') return FileText
  if (document.target.kind !== 'library') return BookOpen
  if (document.contentType) return fileIcon(document.contentType)
  return FileText
}

/** The open document, beside the page. Rendered once, by the dashboard. */
export function DocumentPanel() {
  const { current: shown, minimized, minimize, restore } = useDocumentPanel()
  // Minimized, it stays mounted, hidden: an edit not saved yet is still there when it is back.
  const current = shown ?? minimized
  useMinimizeShortcut(Boolean(shown), Boolean(minimized), minimize, restore)
  return current ? <DocumentView current={current} hidden={!shown} /> : null
}

/**
 * A document in a thread's side tab (components/file-panel.tsx): the same view as in Documents,
 * under the tab bar, which closes it and takes what Documents' own tabs would.
 */
export type DocumentInTab = {
  onClose: () => void
  /** Renamed or moved from its menu: the tab follows it to its new path. */
  onMoved: (path: string) => void
  /** A file to open beside it (a copy made of it), by its library path. */
  onOpen: (path: string) => void
}

/**
 * A document as Documents shows it: its header (name, menu, saving, sharing), the editor or the
 * file, and the bar under it (undo, redo, Ask). In Documents' own panel, or in a thread's tab.
 */
export function DocumentView({
  current,
  hidden = false,
  inTab,
}: {
  current: OpenDocument
  hidden?: boolean
  inTab?: DocumentInTab
}) {
  const panel = useDocumentPanel()
  const { tabs, historyFor, minimize, setAsked } = panel
  // In a tab, what would close or replace a Documents tab closes or opens one beside the thread.
  const close = inTab ? inTab.onClose : panel.close
  const closeAll = inTab ? inTab.onClose : panel.closeAll
  const remove = inTab ? () => inTab.onClose() : panel.remove
  const open = inTab
    ? (d: OpenDocument) => inTab.onOpen(d.subtitle ? `${d.subtitle}/${d.title}` : d.title)
    : panel.open
  const replace = inTab
    ? (d: OpenDocument) => inTab.onMoved(d.subtitle ? `${d.subtitle}/${d.title}` : d.title)
    : panel.replace
  const shown = !hidden
  const { me, teammates } = useDashboard()
  const swipe = useSwipeDown(minimize)
  const [history, setHistory] = useState(false)
  // The editor again after a restore, with what was restored.
  const [opened, setOpened] = useState(0)
  // The tab in front now, for what finishes later (a copy made, a rename saved).
  const frontKey = useRef('')
  const key = JSON.stringify(current?.target ?? null)
  frontKey.current = key
  // What shows now, for a copy made since.
  const frontView = useRef<FileView | 'other'>('other')
  // Each Rename or Move dialog opened, numbered: a late answer closes only its own.
  const dialogs = useRef(0)
  // Each tab opens on the file, unless it was opened on its History.
  // By whether it is in a tab, not by its callbacks: a render of the thread keeps History open.
  const tabbedIn = Boolean(inTab)
  useEffect(() => setHistory(!tabbedIn && historyFor === key), [key, historyFor, tabbedIn])
  const libraryId = current?.target.kind === 'library' ? current.target.id : null
  const looked = useLibraryFile(libraryId)
  // Where it is now (moved since it opened, it says so), else where it was opened from.
  const opener = current?.subtitle ? `${current.subtitle}/${current.title}` : current?.title
  const path = looked.file?.path ?? opener
  const file = useMemo(
    () => (libraryId && path ? { id: libraryId, path } : null),
    [libraryId, path],
  )
  // A thread's file: Ask goes to the thread it came from (components/thread-file-discussion.ts).
  const threadFile: ThreadFileTarget | null =
    current?.target.kind === 'thread_file' ? current.target : null
  const libraryDiscussion = useDocumentDiscussion(file)
  const threadDiscussion = useThreadFileDiscussion(threadFile)
  const discussion = libraryDiscussion ?? threadDiscussion
  const link = useShare(libraryId)
  const share = link.share
  const askName = discussion?.teammate?.name
  const discuss = discussion?.ask
  // Below xl the panel lies over the page (the whole screen on a phone): it steps
  // aside, so the thread Ask opens shows, and the reply offers it again.
  const onAsk = useMemo(
    () =>
      discuss &&
      current &&
      (async (passage?: string) => {
        await discuss(passage)
        // Beside the thread, a tab leaves it in view already.
        if (inTab || window.matchMedia('(min-width: 1280px)').matches) return
        setAsked(current)
        close()
      }),
    [discuss, current, close, setAsked, inTab],
  )
  // Checklist lines picked in it go to a teammate (docs/lists.md).
  const handOff = useHandOff(file, discussion?.teammate ?? null)
  const pins = usePinnedFiles()
  const mac = useIsMac()
  // What the editor in front offers the bar and the header: undo, redo, a list's progress, Save.
  const [editing, setEditing] = useState<DocumentHandle | null>(null)
  // A Rename or Move dialog, for the file in front when it opened (its tab's key).
  const [renaming, setRenaming] = useState<{
    mode: 'rename' | 'move'
    key: string
    id: number
  } | null>(null)
  // An image's zoom (1: it fits), a PDF's zoom and the page in view; each file opens fitted.
  const [zoom, setZoom] = useState(1)
  const [pdfPage, setPdfPage] = useState<{ page: number; count: number }>()
  const zoomedKey = JSON.stringify(current?.target ?? null)
  useEffect(() => {
    setZoom(1)
    setPdfPage(undefined)
  }, [zoomedKey])
  const onPdfPage = useCallback((page: number, count: number) => setPdfPage({ page, count }), [])
  // A video, played from the bar: where it is.
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null)
  const [playing, setPlaying] = useState({ on: false, time: 0, duration: 0, muted: false })
  useEffect(() => {
    if (!videoEl) return
    const update = () =>
      setPlaying({
        on: !videoEl.paused,
        time: videoEl.currentTime,
        duration: Number.isFinite(videoEl.duration) ? videoEl.duration : 0,
        muted: videoEl.muted,
      })
    const events = [
      'play',
      'pause',
      'timeupdate',
      'loadedmetadata',
      'ended',
      'volumechange',
    ] as const
    for (const e of events) videoEl.addEventListener(e, update)
    update()
    return () => {
      for (const e of events) videoEl.removeEventListener(e, update)
    }
  }, [videoEl])
  const ask = useMemo(
    () => (askName && onAsk ? { teammate: askName, onAsk, onHandOff: handOff.start } : undefined),
    [askName, onAsk, handOff.start],
  )
  const target = current.target
  /** Pins it in the sidebar or unpins it, there at once (components/sidebar-pinned-files.tsx). */
  async function togglePin(file: LibraryFile) {
    const on = !pins.data?.some((f) => f.id === file.id)
    pinLocally(file, on)
    try {
      await api(`/library/${file.id}/pin`, { method: on ? 'POST' : 'DELETE' })
      pinDone(file.id, true)
    } catch (e) {
      pinDone(file.id, false)
      alert((e as Error).message)
    }
  }
  /** A copy beside it, "notes copy.md", opened in a tab of its own; never over another file. */
  async function duplicate(id: string, at: string) {
    try {
      const response = await fetch(contentUrl(id), { credentials: 'include' })
      if (!response.ok) throw new Error('This file could not be read to copy it.')
      const name = at.slice(at.lastIndexOf('/') + 1)
      const dot = name.lastIndexOf('.')
      const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
      const folderOf = parentOf(at)
      const copyAt = (n: number) =>
        [folderOf, `${stem} copy${n === 1 ? '' : ` ${n}`}${ext}`].filter(Boolean).join('/')
      const blob = await response.blob()
      const copy = new globalThis.File([blob], `${stem} copy${ext}`, { type: blob.type })
      const made = await uploadNewToLibrary(copy, copyAt, new Set())
      // The copy of a file only viewed opens in its own tab, while that file is still in front.
      // A document or text file's copy stays in the background: switching away from one being
      // edited could lose what its editor has not saved yet.
      if (frontKey.current === key && !['editor', 'text'].includes(frontView.current))
        open(libraryDocument(made))
    } catch (e) {
      alert((e as Error).message)
    }
  }
  /** To the library's trash, where it can be restored; its tab closes. */
  async function trash(id: string) {
    try {
      await api(`/library/${id}`, { method: 'DELETE' })
      remove({ kind: 'library', id })
    } catch (e) {
      alert((e as Error).message)
    }
  }
  // A tool (its folder, as its mention names it, or its page) opens as the tool, not as its
  // `index.html`; minimized, it is kept hidden, its page as it was when it is back.
  const tool = target.kind === 'library' && path ? toolFolderOf(path) : undefined
  if (
    tool &&
    (path === tool || path === `${tool}/index.html`) &&
    (me.features?.includes('apps') ?? false)
  )
    return (
      <ToolPanel
        key={tool}
        folder={tool}
        onClose={() => remove(target)}
        inDocuments={!inTab}
        hidden={!shown}
        onMinimize={minimize}
      />
    )
  const view: FileView =
    target.kind === 'library' ? fileView(current.title, current, looked.file) : 'editor'
  frontView.current = view
  const contentType = looked.file?.contentType ?? current.contentType
  const Icon =
    target.kind === 'thread_file'
      ? FileText
      : target.kind !== 'library'
        ? BookOpen
        : contentType
          ? fileIcon(contentType)
          : FileText
  const name = path ? path.slice(path.lastIndexOf('/') + 1) : current.title
  const tabbed = !inTab && tabs.length > 1
  const folder = path ? parentOf(path) : (current.subtitle ?? '')
  const inEditorNow = !history && (target.kind !== 'library' || view === 'editor')
  // The tools of what shows instead of the editor: an image's zoom, a PDF's pages.
  const isImage = !history && view !== 'editor' && !!contentType?.startsWith('image/')
  const isPdf = !history && view !== 'editor' && contentType === 'application/pdf'
  const zoomTools = (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="rounded-full"
        tooltip="Zoom out"
        aria-label="Zoom out"
        disabled={zoom <= ZOOMS[0]!}
        onClick={() => setZoom((z) => ZOOMS.findLast((n) => n < z) ?? z)}
      >
        <ZoomOut aria-hidden />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="rounded-full"
        tooltip="Fit"
        aria-label="Fit"
        aria-pressed={zoom === 1}
        onClick={() => setZoom(1)}
      >
        <Scan aria-hidden />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="rounded-full"
        tooltip="Zoom in"
        aria-label="Zoom in"
        disabled={zoom >= ZOOMS.at(-1)!}
        onClick={() => setZoom((z) => ZOOMS.find((n) => n > z) ?? z)}
      >
        <ZoomIn aria-hidden />
      </Button>
    </>
  )
  const isVideo = !history && view !== 'editor' && !!contentType?.startsWith('video/')
  const fileTools: ReactNode = isVideo ? (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="rounded-full"
        tooltip={playing.on ? 'Pause' : 'Play'}
        aria-label={playing.on ? 'Pause' : 'Play'}
        disabled={!videoEl}
        onClick={() => videoEl && void togglePlay(videoEl)}
      >
        {playing.on ? <Pause aria-hidden /> : <Play aria-hidden />}
      </Button>
      <input
        type="range"
        min={0}
        max={playing.duration || 0}
        step={0.1}
        value={playing.time}
        aria-label="Position"
        disabled={!playing.duration}
        onChange={(e) => {
          if (videoEl) videoEl.currentTime = Number(e.target.value)
        }}
        className="mx-1 h-1 w-28 cursor-pointer accent-primary sm:w-44"
      />
      <BarNote>
        {clock(playing.time)} / {clock(playing.duration)}
      </BarNote>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="rounded-full"
        tooltip={playing.muted ? 'Unmute' : 'Mute'}
        aria-label={playing.muted ? 'Unmute' : 'Mute'}
        aria-pressed={playing.muted}
        disabled={!videoEl}
        onClick={() => {
          if (videoEl) videoEl.muted = !videoEl.muted
        }}
      >
        {playing.muted ? <VolumeX aria-hidden /> : <Volume2 aria-hidden />}
      </Button>
    </>
  ) : isImage ? (
    <>
      {zoomTools}
      <BarNote>{zoom === 1 ? 'Fit' : `${Math.round(zoom * 100)}%`}</BarNote>
    </>
  ) : isPdf ? (
    <>
      {zoomTools}
      {pdfPage && (
        <BarNote>
          {pdfPage.page} / {pdfPage.count}
        </BarNote>
      )}
    </>
  ) : null
  const kind: CardKind =
    target.kind === 'thread_file'
      ? 'doc'
      : target.kind !== 'library'
        ? 'memory'
        : contentType === 'application/pdf'
          ? 'file'
          : fileKind({ contentType: contentType ?? 'text/markdown', path: path ?? current.title })
  const pinned = target.kind === 'library' && !!pins.data?.some((f) => f.id === target.id)
  const menu = (
    <FileTitleMenu
      compact={Boolean(inTab)}
      kind={kind}
      icon={Icon}
      name={name}
      tooltip={
        target.kind === 'library'
          ? 'Where it is, history, download'
          : target.kind === 'thread_file'
            ? 'Where it is'
            : undefined
      }
    >
      <DropdownMenuLabel className="flex flex-col gap-1 font-normal">
        <span className="text-xs break-words text-muted-foreground">
          {target.kind === 'library'
            ? ['Library', ...(folder ? folder.split('/') : [])].join(' › ')
            : target.kind === 'thread_file'
              ? [
                  target.teammateId
                    ? `${teammates.find((t) => t.id === target.teammateId)?.name ?? 'Teammate'}’s folder`
                    : 'Given to the thread',
                  ...(folder ? folder.split('/') : []),
                ].join(' › ')
              : (current.subtitle ?? current.title)}
        </span>
        {share && <span className="text-xs text-muted-foreground">{PUBLIC_LINK}</span>}
      </DropdownMenuLabel>
      {target.kind === 'thread_file' && (
        <>
          <DropdownMenuItem onSelect={() => void navigator.clipboard.writeText(target.path)}>
            <Copy aria-hidden />
            Copy path
          </DropdownMenuItem>
          {target.attachmentId && (
            <DropdownMenuItem asChild>
              <a href={attachmentUrl(target.attachmentId, true)}>
                <Download aria-hidden />
                Download
              </a>
            </DropdownMenuItem>
          )}
        </>
      )}
      {target.kind === 'library' && (
        <>
          <FilesBesideMenu fileId={target.id} path={path ?? current.title} />
          <DropdownMenuItem asChild>
            <Link href={`/app/library?file=${target.id}`}>
              <Library aria-hidden />
              Show in Library
            </Link>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {view !== 'missing' && (
            <>
              <DropdownMenuItem
                onSelect={() => setRenaming({ mode: 'rename', key, id: ++dialogs.current })}
              >
                <Pencil aria-hidden />
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => setRenaming({ mode: 'move', key, id: ++dialogs.current })}
              >
                <FolderInput aria-hidden />
                Move to…
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void duplicate(target.id, path ?? current.title)}>
                <Copy aria-hidden />
                Duplicate
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem
            onSelect={() =>
              void navigator.clipboard.writeText(`${location.origin}/app/library?file=${target.id}`)
            }
          >
            <Link2 aria-hidden />
            Copy link
          </DropdownMenuItem>
          {looked.file && (
            <DropdownMenuItem onSelect={() => void togglePin(looked.file!)}>
              {pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
              {pinned ? 'Unpin from sidebar' : 'Pin to sidebar'}
            </DropdownMenuItem>
          )}
          {view !== 'missing' && (
            <DropdownMenuItem onSelect={() => setHistory((h) => !h)}>
              <History aria-hidden />
              {history ? 'Back to the file' : 'Version history'}
            </DropdownMenuItem>
          )}
          {downloadable(view) && (
            <DropdownMenuItem asChild>
              <a href={contentUrl(target.id, true)}>
                <Download aria-hidden />
                Download
              </a>
            </DropdownMenuItem>
          )}
          {view !== 'missing' && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => void trash(target.id)}>
                <Trash2 aria-hidden />
                Move to trash
              </DropdownMenuItem>
            </>
          )}
        </>
      )}
    </FileTitleMenu>
  )
  const body = (
    <>
      {/* On a phone, where it fills the screen: swiped down, it goes to its pill. */}
      <div {...(inTab ? {} : swipe)} className="shrink-0">
        <div
          aria-hidden
          className="mx-auto mt-2 h-1 w-9 rounded-full bg-muted-foreground/40 md:hidden"
        />
        {tabbed && <DocumentTabs />}
        {/* In a tab, whose label names it: no name here, its menu behind a ⋮ at the end. */}
        <FileHeader className={inTab ? 'h-10 border-b-0' : undefined}>
          {!inTab && menu}
          <span className="flex-1" />
          {inEditorNow && editing?.saving && (
            <>
              <span className="px-1.5 text-xs whitespace-nowrap text-muted-foreground">
                {editing.saving.dirty ? 'Unsaved changes' : 'Saved'}
              </span>
              {editing.saving.dirty && (
                <Button
                  size="sm"
                  className="rounded-full"
                  disabled={editing.saving.busy}
                  onClick={editing.saving.save}
                >
                  Save
                </Button>
              )}
            </>
          )}
          {target.kind === 'library' && view === 'preview' && contentType?.startsWith('image/') && (
            <ImageHeaderActions src={contentUrl(target.id)} name={name} />
          )}
          {target.kind === 'library' && (
            <ShareButton key={target.id} name={name} link={link} label />
          )}
          {inTab && menu}
          {/* In a tab, the tab bar expands and closes it. */}
          {!inTab && (
            <>
              <HeaderDivider />
              <MinimizeButton onMinimize={minimize} />
              <PanelExpandButton />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={closeAll}
                aria-label={tabbed ? 'Close all documents' : 'Close document'}
                tooltip={tabbed ? 'Close all' : 'Close'}
              >
                <X aria-hidden />
              </Button>
            </>
          )}
        </FileHeader>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {history && target.kind === 'library' && view !== 'missing' ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <FileHistory
              file={{ id: target.id, path: path ?? current.title }}
              onRestored={() => {
                setHistory(false)
                setOpened((n) => n + 1)
                looked.reload()
              }}
            />
          </div>
        ) : target.kind !== 'library' || view === 'editor' ? (
          <div className={cn('min-h-0 flex-1 overflow-y-auto px-2 pt-4', FLOATING_BAR_ROOM)}>
            <DocumentEditor
              key={`${key}:${opened}`}
              target={current.target}
              label={current.title}
              className="min-h-full"
              ask={ask}
              onHandle={setEditing}
            />
          </div>
        ) : (
          <div className={cn('min-h-0 flex-1 overflow-auto', FLOATING_BAR_ROOM)}>
            {view === 'missing' ? (
              <p className="p-4 text-sm text-muted-foreground">
                {name} is no longer in the library.
              </p>
            ) : view === 'loading' ? (
              <p className="p-4 text-sm text-muted-foreground">
                {looked.error ?? `Opening ${name}…`}
              </p>
            ) : view === 'text' && contentType ? (
              <TextFile
                key={`${key}:${opened}`}
                file={{
                  id: target.id,
                  path: path ?? current.title,
                  contentType,
                  updatedAt: looked.file?.updatedAt ?? '',
                }}
                onSaved={looked.reload}
              />
            ) : (
              <FilePreview
                key={`${target.id}:${looked.file?.updatedAt ?? ''}`}
                url={contentUrl(target.id, false, looked.file?.updatedAt)}
                previewUrl={`/library/${target.id}/preview`}
                name={name}
                contentType={contentType ?? ''}
                download={contentUrl(target.id, true)}
                {...(zoom !== 1 ? { zoom } : {})}
                pdf={{ scale: zoom, onPage: onPdfPage }}
                video={setVideoEl}
              />
            )}
          </div>
        )}
        {!history && (
          <FloatingBar
            ask={
              discussion?.teammate &&
              onAsk && (
                <AskButton
                  label={`Ask ${discussion.teammate.name}`}
                  icon={
                    <TeammateAvatar
                      teammate={discussion.teammate}
                      className="size-4 text-[0.5rem]"
                    />
                  }
                  tooltip={`Talk about this file with ${discussion.teammate.name}`}
                  onClick={() => void onAsk()}
                />
              )
            }
          >
            {inEditorNow && editing && (
              <>
                {editing.undo && editing.redo && (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="rounded-full"
                      tooltip={`Undo (${mac ? '⌘' : 'Ctrl+'}Z)`}
                      aria-label="Undo"
                      onClick={editing.undo}
                    >
                      <Undo2 aria-hidden />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="rounded-full"
                      tooltip={`Redo (${mac ? '⇧⌘Z' : 'Ctrl+Y'})`}
                      aria-label="Redo"
                      onClick={editing.redo}
                    >
                      <Redo2 aria-hidden />
                    </Button>
                  </>
                )}
                {editing.progress && (
                  <BarNote>
                    {editing.progress.done} of {editing.progress.total} done
                  </BarNote>
                )}
              </>
            )}
            {fileTools}
          </FloatingBar>
        )}
      </div>
      {handOff.dialog}
      {renaming?.key === key && target.kind === 'library' && (
        <FileRenameDialog
          file={{ id: target.id, path: path ?? current.title }}
          mode={renaming.mode}
          onClose={() => setRenaming(null)}
          onDone={(moved) => {
            // Saved after its dialog was dismissed, maybe with another file in front by then:
            // only this dialog closes, and only its own file's tab takes the new name.
            const id = renaming.id
            setRenaming((r) => (r?.id === id ? null : r))
            if (frontKey.current !== key) return
            replace(libraryDocument(moved))
            looked.reload()
          }}
        />
      )}
    </>
  )
  if (inTab) return body
  return (
    <SidePanel
      aria-label={current.title}
      onClose={close}
      onPageChange={minimize}
      raiseKey={current}
      besideSidebar
      hidden={!shown}
      data-document-panel
    >
      {body}
    </SidePanel>
  )
}

/** ⌘. (Ctrl+. elsewhere) minimizes the document in front, and brings it back. */
function useMinimizeShortcut(
  shown: boolean,
  minimized: boolean,
  minimize: () => void,
  restore: () => void,
) {
  useEffect(() => {
    if (!shown && !minimized) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.shiftKey || e.altKey) return
      const command = isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
      if (!command || e.code !== 'Period') return
      // Not over a dialog, which has the keyboard.
      if (document.querySelector('[role=dialog][data-state=open]')) return
      e.preventDefault()
      if (minimized) restore()
      else minimize()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [shown, minimized, minimize, restore])
}

/** A swipe down with a finger, from the top of the panel: `onSwipe`. Only a touch, never a mouse. */
function useSwipeDown(onSwipe: () => void) {
  const start = useRef<{ x: number; y: number } | null>(null)
  return {
    onTouchStart: (e: React.TouchEvent) => {
      const touch = e.touches[0]
      start.current =
        e.touches.length === 1 && touch ? { x: touch.clientX, y: touch.clientY } : null
    },
    onTouchEnd: (e: React.TouchEvent) => {
      const from = start.current
      const touch = e.changedTouches[0]
      start.current = null
      if (!from || !touch) return
      const dy = touch.clientY - from.y
      const dx = Math.abs(touch.clientX - from.x)
      if (dy > 64 && dx < dy / 2) onSwipe()
    },
    onTouchCancel: () => {
      start.current = null
    },
  }
}

export function MinimizeButton({ onMinimize }: { onMinimize: () => void }) {
  const mac = useIsMac()
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      onClick={onMinimize}
      aria-label="Minimize"
      tooltip={`Minimize (${mac ? '⌘' : 'Ctrl+'}.)`}
    >
      <ChevronDown aria-hidden />
    </Button>
  )
}

/**
 * The minimized documents: a round button, like a thread's Preview and under it in a thread,
 * at the top right of other pages (DocumentsCorner). A click brings the panel back; it grows
 * out of the button, as it folded into it (lib/fold-animation.ts). From two documents, how many;
 * marked when a teammate changed one meanwhile.
 */
export function DocumentsButton({ className }: { className?: string }) {
  const { minimized, tabs, changed, restore } = useDocumentPanel()
  const mac = useIsMac()
  if (!minimized) return null
  const Icon = iconOf(minimized)
  const count = tabs.length
  const anyChanged = tabs.some((t) => t.target.kind === 'library' && changed.has(t.target.id))
  const names = count > 1 ? tabs.map((t) => t.title).join(', ') : minimized.title
  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      data-documents-button
      className={cn('relative rounded-full bg-card/90 shadow-sm backdrop-blur', className)}
      onClick={restore}
      aria-label={`Open ${count > 1 ? `${count} documents: ` : ''}${names}${anyChanged ? ', changed' : ''}`}
      tooltip={`${names} (${mac ? '⌘' : 'Ctrl+'}.)`}
    >
      <Icon aria-hidden />
      {count > 1 ? (
        <span
          aria-hidden
          className={cn(
            'absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full border px-1 font-mono text-[0.625rem] leading-none',
            anyChanged
              ? 'border-primary bg-primary text-primary-foreground'
              : 'bg-secondary text-secondary-foreground',
          )}
        >
          {count}
        </span>
      ) : (
        anyChanged && (
          <span
            aria-hidden
            className="absolute top-0.5 right-0.5 size-2 rounded-full bg-primary ring-2 ring-card"
          />
        )
      )}
    </Button>
  )
}

/**
 * The button's place on pages other than a thread (a thread has its own, under Preview). Wider
 * than a phone, it floats at the top right of the page as it scrolls, beside a panel open there.
 * On a phone, under the top bar's +: the page moves down to make room, and it scrolls away with
 * the bar. Page buttons near that corner (marked data-corner-clear) step aside while it shows.
 */
export function DocumentsCorner() {
  const { minimized } = useDocumentPanel()
  const corner = useRef<HTMLDivElement>(null)
  useCornerClear(corner, Boolean(minimized))
  if (!minimized) return null
  return (
    <div
      ref={corner}
      data-documents-corner
      className="pointer-events-none relative z-30 h-12 shrink-0 md:sticky md:top-0 md:h-0"
    >
      <DocumentsButton className="pointer-events-auto absolute top-0 right-4 md:top-3.5 md:right-2" />
    </div>
  )
}

/** How far a page button near the corner steps aside: the button and a gap. */
const CLEAR = 44

/**
 * Marks the page's buttons that the corner's button would touch (data-corner-clear) so they
 * step aside (globals.css): only where the page reaches the corner, as on a laptop, never on a
 * wide screen where they stand clear of it. Measured where each would be without stepping aside.
 */
function useCornerClear(corner: React.RefObject<HTMLDivElement | null>, on: boolean) {
  useEffect(() => {
    const clear = () =>
      document
        .querySelectorAll('[data-corner-shifted]')
        .forEach((el) => el.removeAttribute('data-corner-shifted'))
    if (!on) return clear
    let frame = 0
    const measure = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const button = corner.current?.querySelector('[data-documents-button]')
        const box = button?.getBoundingClientRect()
        for (const el of document.querySelectorAll<HTMLElement>('[data-corner-clear]')) {
          const at = el.getBoundingClientRect()
          const shifted = el.hasAttribute('data-corner-shifted')
          const right = at.right + (shifted ? CLEAR : 0)
          const near =
            box !== undefined &&
            box.width > 0 &&
            at.height > 0 &&
            right > box.left - 8 &&
            at.top < box.bottom + 8 &&
            at.bottom > box.top - 8
          if (near !== shifted) el.toggleAttribute('data-corner-shifted', near)
        }
      })
    }
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(document.body)
    // Pages and their buttons come and go (an email opened in the Inbox).
    const changes = new MutationObserver(measure)
    changes.observe(document.body, { childList: true, subtree: true })
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, { capture: true, passive: true })
    return () => {
      cancelAnimationFrame(frame)
      resized.disconnect()
      changes.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, { capture: true })
      clear()
    }
  }, [corner, on])
}

const ChangedDot = () => <span aria-hidden className="size-1.5 flex-none rounded-full bg-primary" />

/** A tab per open document, and a menu of them all for those the row cannot fit. */
/** A tab's kind, for its icon's colour: a memory file, else as the Library's cards. */
function tabKind(t: OpenDocument): CardKind {
  if (t.target.kind === 'thread_file') return 'doc'
  if (t.target.kind !== 'library') return 'memory'
  if (!t.contentType || t.contentType === 'application/pdf') return t.contentType ? 'file' : 'doc'
  return fileKind({ contentType: t.contentType, path: t.title })
}

function DocumentTabs() {
  const { current, tabs, changed, open, remove, closeAll } = useDocumentPanel()
  const row = useRef<HTMLDivElement>(null)
  const active = current ? keyOf(current.target) : null
  const isChanged = (t: OpenDocument) => t.target.kind === 'library' && changed.has(t.target.id)

  // The tab in front stays in view.
  useEffect(() => {
    row.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])

  return (
    <div className="flex h-10 shrink-0 flex-nowrap items-center gap-1 border-b pr-1.5">
      <div
        ref={row}
        role="tablist"
        aria-label="Open documents"
        className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-1.5 [scrollbar-width:none]"
      >
        {tabs.map((t) => {
          const key = keyOf(t.target)
          const selected = key === active
          const changed = isChanged(t)
          const Icon = iconOf(t)
          return (
            <div
              key={key}
              className={cn(
                'group flex h-7 shrink-0 items-center gap-1 rounded-full pr-1 pl-2.5 text-xs',
                selected
                  ? 'bg-muted text-foreground'
                  : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
              )}
            >
              <Hint label={t.subtitle ? `${t.subtitle}/${t.title}` : t.title}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  {...openIntent(
                    !selected && inEditor(t) && t.target.kind !== 'thread_file' ? t.target : null,
                  )}
                  onClick={() => open(t)}
                  // A middle click closes it, as in a browser.
                  onAuxClick={(e) => {
                    if (e.button === 1) remove(t.target)
                  }}
                  className="flex min-w-0 items-center gap-1.5 outline-none focus-visible:underline"
                >
                  <Icon
                    aria-hidden
                    style={kindStyle(tabKind(t))}
                    className="size-3.5 shrink-0 text-[var(--kind)]"
                  />
                  <span className="max-w-40 truncate">{t.title}</span>
                  {changed && <span className="sr-only">, changed</span>}
                </button>
              </Hint>
              <Hint label="Close">
                <button
                  type="button"
                  aria-label={`Close ${t.title}`}
                  onClick={() => remove(t.target)}
                  className="grid size-4 shrink-0 place-items-center rounded-full hover:bg-foreground/10"
                >
                  {/* Changed: a dot, which turns into the close button under the pointer. */}
                  {changed ? (
                    <>
                      <span className="flex group-hover:hidden">
                        <ChangedDot />
                      </span>
                      <X aria-hidden className="hidden size-3 group-hover:block" />
                    </>
                  ) : (
                    <X
                      aria-hidden
                      className={cn('size-3', !selected && 'opacity-0 group-hover:opacity-100')}
                    />
                  )}
                </button>
              </Hint>
            </div>
          )
        })}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="All open documents"
            tooltip="All open documents"
            className="relative"
          >
            {/* Not a chevron: the one below it minimizes. */}
            <List aria-hidden />
            {tabs.some((t) => isChanged(t)) && (
              <span className="absolute top-1 right-1 flex">
                <ChangedDot />
              </span>
            )}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          {tabs.map((t) => (
            <DropdownMenuItem
              key={keyOf(t.target)}
              onSelect={() => open(t)}
              className={cn(keyOf(t.target) === active && 'bg-accent/60 font-medium')}
            >
              <span className="flex w-1.5 shrink-0 justify-center">
                {isChanged(t) && <ChangedDot />}
              </span>
              <span className="flex min-w-0 flex-col">
                <span className="truncate">{t.title}</span>
                {t.subtitle && (
                  <span className="truncate text-xs text-muted-foreground">{t.subtitle}</span>
                )}
              </span>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={closeAll}>Close all</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/**
 * Above a reply that mentions the document Ask stepped aside from: a tap opens it
 * again. Gone once the reply is sent (it no longer mentions it) or dismissed.
 */
export function AskedDocument({ text }: { text: string }) {
  const documents = useOptionalDocumentPanel()
  const asked = documents?.asked
  if (!documents || !asked) return null
  const named =
    asked.target.kind === 'library'
      ? `(document:${asked.target.id})`
      : asked.target.kind === 'thread_file'
        ? `\`${asked.target.path}\``
        : null
  if (!named || !text.includes(named)) return null
  if (documents.current && keyOf(documents.current.target) === keyOf(asked.target)) return null
  return (
    <div className="flex items-center gap-2 pl-2 text-sm text-muted-foreground">
      <FileText className="size-4 shrink-0" aria-hidden />
      <Hint label={`Open ${asked.title}`}>
        <button
          type="button"
          onClick={() => documents.open(asked)}
          aria-label={`Open ${asked.title}`}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none hover:text-foreground focus-visible:underline"
        >
          <span className="min-w-0 truncate font-medium text-foreground">{asked.title}</span>
          <ArrowUpRight aria-hidden className="size-4 shrink-0" />
        </button>
      </Hint>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="shrink-0 rounded-full"
        onClick={() => documents.setAsked(null)}
        aria-label={`Don’t offer ${asked.title} again`}
        tooltip="Dismiss"
      >
        <X aria-hidden />
      </Button>
    </div>
  )
}
