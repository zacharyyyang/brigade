'use client'
// A design a teammate made, on its canvas: its pages from the sandbox origin
// (another site than the dashboard, no cookies, sandboxed documents) as boards
// that pan and zoom, an options set as one row per option. Beside a thread or
// the library, or expanded over the page. Around it: select an element and
// change its text, size, spacing and look by hand (saved into the page as a
// new version, by this member); ask the thread that made it about an element;
// knobs to try values and save them; export; hand-off to a thread that builds
// it. The pages and the canvas talk through the bridge the sandbox host adds to
// them (apps/api/src/design-bridge.ts), by postMessage only. A save by anyone else
// (a teammate working on it) shows at once: the boards whose page changed load it.
//
// Around the canvas, three places: top left, where you are (all the screens, or one opened
// alone, picked from a list or stepped through with ← →); top right, how it shows (fit or fill,
// knobs); at the bottom, what you do (select, comment, hand, play, undo). The bar above holds the
// design's title and menu, Share, expand and close.
import {
  DESIGN_ENTRY,
  designBoards,
  designName,
  designOptionsOf,
  formatMention,
  screenHeight,
  type DesignBoard,
  type DesignEditOp,
  type DesignKnob,
  type DesignOption,
  type DesignView as DesignViewInfo,
} from '@brigade/contracts'
import {
  ArrowUp,
  ChevronDown,
  Copy,
  Download,
  Ellipsis,
  ExternalLink,
  Hand,
  Hammer,
  Library,
  Link2,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Minimize2,
  MousePointer2,
  PanelRightClose,
  Palette,
  Play,
  Send,
  Redo2,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Square,
  Undo2,
  X,
} from 'lucide-react'
import Link from 'next/link'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { TeammateAvatar, useDashboard } from '@/components/dashboard'
import { MinimizeButton } from '@/components/document-panel'
import {
  DesignCanvas,
  type CanvasBoard,
  type CanvasGroup,
  type CanvasHandle,
  type CanvasMode,
  type DragPhase,
  type Inspected,
  type PageMessage,
  type Selected,
} from '@/components/design-canvas'
import { DesignEdits, type DesignChange } from '@/components/design-edits'
import { FitFill, ScreenNav, stepScreen, stepsScreens } from '@/components/design-screen-nav'
import { DesignProperties, hex } from '@/components/design-properties'
import { NewThread, useLastTeammate, useThreadDraft } from '@/components/new-thread'
import { SidePanel, useInSideTabs } from '@/components/side-panel'
import { ShareButton, useShare } from '@/components/share-button'
import { FileHeader, FileKindTile, HeaderDivider } from '@/components/file-frame'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/ui/tooltip'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { api, blobOfDataUrl, uploadFile } from '@/lib/api'
import { useStartThread } from '@/lib/start-thread'
import { useMediaQuery } from '@/lib/use-media-query'
import { openBesideThread } from '@/lib/thread-side'
import { movedTranslate } from '@/lib/design-move'
import { stepOption } from '@/lib/design-options'
import {
  addDesignEdit,
  designEditsOf,
  designEditText,
  removeDesignEdit,
  setDesignEdits,
  updateDesignEdit,
  useDesignEdits,
  useEditsSender,
} from '@/lib/pending-edits'
import { API_URL } from '@/lib/config'
import { useLive } from '@/lib/use-live'
import { cn } from '@/lib/utils'

/** What a comment is about: an element on a board, else the whole design. */
type Target = {
  board: CanvasBoard
  element: Pick<Inspected, 'dataId' | 'path' | 'label' | 'line' | 'tag'> | null
}

/** A new thread to start, with its first message written. */
type Starting = {
  title: string
  description: string
  text: string
  teammateId?: string
  projectId?: string
  /** What the message becomes as it is sent: the box shows a short line, this adds the rest. */
  compose?: (text: string) => string
  /** Once its thread has started with the message: what it carried is sent. */
  onSent?: () => void
  /** Once it is over: the box closed without sending, or the thread started or failed to. */
  onSettled?: () => void
}

/** Wide enough for the properties beside the canvas. */
const WIDE = 900

/** Whether the member folded the panel beside the canvas, kept across designs. */
const FOLDED = 'brigade:design-panel-folded'

const mention = (folder: string) => formatMention({ kind: 'design', id: folder, label: folder })

/** Where a comment is, for the teammate: the design, its board, the element and its line. */
function commentWhere(input: { folder: string; target: Target | null }) {
  const t = input.target
  const board = t
    ? ` on the board ${t.board.title ? `“${t.board.title}” (\`${t.board.file}\`, ` : `\`${t.board.file}\` (`}${t.board.width}px wide)`
    : ''
  const on = t?.element
    ? t.element.dataId
      ? `, on \`${t.element.dataId}\``
      : `, on the element \`${t.element.path}\``
    : ''
  const line = t?.element?.line ? ` at line ${t.element.line} of \`${t.board.file}\`` : ''
  const quote = t?.element?.label
    ? `\n\n> <${t.element.tag}> ${t.element.label.replace(/`/g, "'")}`
    : ''
  return `Comment on the design ${mention(input.folder)}${board}${on}${line}:${quote}`
}

function commentText(input: { folder: string; target: Target | null; body: string }) {
  return `${commentWhere(input)}\n\n${input.body.trim()}`
}

/** What a pending comment's row names: its element, else its board, else the design. */
function commentLabel(target: Target | null, folder: string) {
  if (!target) return designName(folder)
  const e = target.element
  if (e) return e.label || e.dataId || e.tag
  return target.board.title ?? target.board.file
}

const handoffText = (folder: string) =>
  `Build the design ${mention(folder)} in the product. Match each of its boards, with the ` +
  "product's own components and conventions and the values in its knobs.json, then open a pull request."

function download(href: string, name: string) {
  const a = document.createElement('a')
  a.href = href
  a.download = name
  a.click()
}

/** A page of the design on the sandbox origin: the entry's address with its file in place. */
const pageUrl = (view: DesignViewInfo, file: string) =>
  view.url.slice(0, -DESIGN_ENTRY.length) + file.split('/').map(encodeURIComponent).join('/')

/** The undo of an op: what the element had before it, from what the page said about it. */
function undoOf(op: DesignEditOp, before: Inspected | undefined): DesignEditOp {
  if ('style' in op)
    return {
      id: op.id,
      style: Object.fromEntries(Object.keys(op.style).map((p) => [p, before?.inline[p] ?? null])),
    }
  if ('text' in op) return { id: op.id, text: before?.text ?? '' }
  return {
    id: op.id,
    attrs: Object.fromEntries(Object.keys(op.attrs).map((a) => [a, before?.attrs[a] ?? null])),
  }
}

/** An op as a message to the pages, to show it before it is saved. */
function live(op: DesignEditOp): Record<string, unknown> {
  if ('style' in op) return { type: 'brigade:style', bid: op.id, style: op.style }
  if ('text' in op) return { type: 'brigade:text', bid: op.id, text: op.text }
  return { type: 'brigade:attrs', bid: op.id, attrs: op.attrs }
}

/** The design's canvas and everything around it. `version` changes when its files do. */
function DesignFrame({
  folder,
  version,
  options,
  threadId,
  expanded,
  onExpand,
  onCollapse,
  onMinimize,
  onInfo,
  onStart,
  title,
  about,
  description,
  libraryHref,
  picker,
  controls,
  hidden = false,
  board: openOn,
  boardAt,
}: {
  /** The design's library folder ("acme/pricing.design"). */
  folder: string
  version?: string
  /** The options offered with it, it included: one row each. */
  options?: string[]
  /** Shown beside this thread: comments go to it. */
  threadId?: string
  expanded: boolean
  onExpand?: () => void
  /** Back to the panel beside the page (expanded over it). */
  onCollapse?: () => void
  /** Put away to a button, the page behind showing (a phone, where the panel covers it). */
  onMinimize?: () => void
  onInfo?: (info: DesignViewInfo) => void
  onStart: (start: Starting) => void
  title: string
  /** What it is and where it lives, in the title's menu. */
  about: ReactNode
  description?: string
  /** The design in the library, from the title's menu (not when already there). */
  libraryHref?: string
  /** First in the title's menu: the options to switch between. */
  picker?: ReactNode
  /** The panel's own buttons, at the end of the bar: expand, close. */
  controls: ReactNode
  /** Kept beside a thread while another one shows: changes wait until it shows again. */
  hidden?: boolean
  /** Opens on this board alone, by its file ("signin.html"), once it loads. */
  board?: string
  /** With `board`: its place in the design's list, when two boards show that page. */
  boardAt?: number
}) {
  const folders = useMemo(
    () => (options && options.length > 1 && options.includes(folder) ? options : [folder]),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- by their names
    [folder, options?.join('\n')],
  )
  const [views, setViews] = useState<Record<string, DesignViewInfo>>({})
  const [error, setError] = useState<string>()
  const [reloadAll, setReloadAll] = useState(0)
  /** Reload: every board loads its page again, whatever version it shows. */
  const forced = useRef(false)
  /** The library changed: the view again, quietly; only boards whose page changed load. */
  const [refreshes, setRefreshes] = useState(0)
  const quiet = useRef(false)
  /** A change came while hidden or while this person's own were on their way: a look once done. */
  const behind = useRef(false)
  const hiddenRef = useRef(hidden)
  hiddenRef.current = hidden
  const root = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const canvas = useRef<CanvasHandle>(null)
  const [mode, setMode] = useState<CanvasMode>('select')
  const [selection, setSelection] = useState<Selected[]>([])
  const [inspected, setInspected] = useState<Record<string, Inspected>>({})
  const [tab, setTab] = useState<'properties' | 'knobs' | null>(null)
  const [folded, setFolded] = useState(false)
  useEffect(() => setFolded(localStorage.getItem(FOLDED) === '1'), [])
  const fold = (next: boolean) => {
    setFolded(next)
    if (next) localStorage.setItem(FOLDED, '1')
    else localStorage.removeItem(FOLDED)
  }
  const [values, setValues] = useState<Record<string, string>>({})
  /** A board opened alone, by its key; null: all of them. */
  const [focus, setFocus] = useState<string | null>(null)
  /** The board opened alone fills the canvas's width (else it is fitted whole). */
  const [fill, setFill] = useState(false)
  /** Every knob, not only those of the board in view. */
  const [allKnobs, setAllKnobs] = useState(false)
  const [notice, setNotice] = useState<{ text: string; href?: string; error?: boolean }>()
  const [busy, setBusy] = useState<string>()
  const [slides, setSlides] = useState(0)
  const [, rerender] = useState(0)
  /** The version of the page each board shows. */
  const shown = useRef(new Map<string, string>())
  /** Each board's address: kept while its page is the one it shows, so a new view does not reload it. */
  const [srcs, setSrcs] = useState<Record<string, string>>({})
  const srcsRef = useRef(srcs)
  srcsRef.current = srcs
  const thumbnail = useRef<ReturnType<typeof setTimeout>>(undefined)
  const view = views[folder]
  const shareLink = useShare(view?.entryId)

  const edits = useRef<DesignEdits>(null)
  edits.current ??= new DesignEdits({
    onSaved: (f, file, result) => {
      setNotice({ text: 'Saved.' })
      // Its boards show this version now: changed in place, not loaded again.
      for (const b of canvasBoards())
        if (b.folder === f && b.file === file) shown.current.set(b.key, result.sha256)
      // The gallery's picture is the first board's.
      const first = canvasBoards().find((b) => b.folder === f)
      if (first?.file !== file) return
      clearTimeout(thumbnail.current)
      thumbnail.current = setTimeout(() => {
        canvas.current
          ?.capture(first.key, { ratio: 0.5, maxHeight: first.height ?? screenHeight(first.width) })
          .then(async ([image]) => {
            if (!image) return
            // The picture goes to the bucket, then the API files it as the design's thumbnail.
            const upload = await uploadFile('library', blobOfDataUrl(image.data), {
              name: `${f}/thumbnail.png`,
            })
            await api('/designs/thumbnail', {
              method: 'PUT',
              body: { path: f, uploadId: upload.id },
            })
          })
          .catch(() => undefined)
      }, 3000)
    },
    onLost: (f, file, message) => {
      setNotice({ text: message, error: true })
      canvas.current?.reload(f, file)
    },
    onChange: () => {
      rerender((n) => n + 1)
      // What changed while this person's own changes were saving: now that theirs are known.
      if (behind.current && !hiddenRef.current && !edits.current?.busy) refreshNow()
    },
  })
  const canvasBoards = () => canvas.current?.boards() ?? []

  function refreshNow() {
    behind.current = false
    quiet.current = true
    setRefreshes((n) => n + 1)
  }
  // Someone saved in the library (a teammate working on this design, often): the view again.
  // Not while hidden, nor while this person's own changes are on their way, whose answers say
  // which versions are theirs: once they are.
  useLive((message) => {
    if (message.type !== 'library.updated') return
    if (hiddenRef.current || edits.current!.busy) behind.current = true
    else refreshNow()
  })
  useEffect(() => {
    if (!hidden && behind.current && !edits.current!.busy) refreshNow()
  }, [hidden])

  useEffect(() => {
    let live = true
    const force = forced.current
    forced.current = false
    // A look because the library changed: what shows stays as it is if it fails.
    const quietly = quiet.current
    quiet.current = false
    const known = views
    const previous = known[folder]
    // A save answered while the view was asked may be missing from it: asked again then.
    const saves = edits.current!.saves
    if (!quietly) setError(undefined)
    Promise.all(
      folders.map((f) =>
        api<DesignViewInfo>('/designs/view', { body: { path: f } }).then((v) => [f, v] as const),
      ),
    ).then(
      (loaded) => {
        if (!live) return
        if (quietly && (edits.current!.busy || edits.current!.saves !== saves)) {
          behind.current = true
          if (!edits.current!.busy && !hiddenRef.current) refreshNow()
          return
        }
        const next = Object.fromEntries(loaded)
        setViews(next)
        // A board keeps its page while that is the version it shows (as loaded, or as this
        // canvas saved it since); another version (someone else saved it), or other styles,
        // scripts or images it loads, load it again, and what was selected on it goes.
        const before = srcsRef.current
        const after: Record<string, string> = {}
        const reloaded = new Set<string>()
        // Boards to load again whose address came back the same (an API before view
        // addresses were unique): their frames are loaded again by hand.
        const same = new Map<string, { folder: string; file: string }>()
        for (const [f, v] of loaded) {
          const assetsChanged =
            known[f]?.assets !== undefined &&
            v.assets !== undefined &&
            known[f]!.assets !== v.assets
          // A board's key is its place in the design's list, whatever the order it is drawn in.
          designBoards(v.manifest).forEach((b) => {
            const key = `${f}#${b.index}`
            const sha = v.files[b.file]
            const keep =
              !force && !assetsChanged && before[key] && sha && shown.current.get(key) === sha
            after[key] = keep ? before[key]! : pageUrl(v, b.file)
            if (before[key] && !keep) {
              reloaded.add(key)
              if (after[key] === before[key])
                same.set(`${f}\n${b.file}`, { folder: f, file: b.file })
            }
          })
        }
        setSrcs(after)
        // Someone else's save (a teammate at work): the canvas follows it, or says what changed.
        if (quietly && !force && Object.keys(before).length) {
          const added = Object.keys(after).filter((k) => !before[k])
          const changed = [...reloaded].filter((k) => after[k])
          if (added.length || changed.length) canvas.current?.changed({ added, changed })
        }
        for (const { folder: f, file } of same.values()) canvas.current?.reload(f, file)
        if (reloaded.size) {
          setSelection((all) => all.filter((s) => !reloaded.has(s.board)))
          // Their elements are numbered anew: where they were moved by hand is read again.
          moved.current.clear()
        }
        for (const [f, v] of loaded)
          for (const [file, sha] of Object.entries(v.files)) edits.current!.seen(f, file, sha)
        const primary = next[folder]
        if (primary) {
          const saved = Object.fromEntries(primary.knobs.map((k) => [k.var, k.value]))
          // Values being tried stay, unless their knob's saved value changed meanwhile.
          setValues((tried) =>
            quietly && previous
              ? Object.fromEntries(
                  primary.knobs.map((k) => {
                    const was = previous.knobs.find((o) => o.var === k.var)
                    return [
                      k.var,
                      was?.value === k.value && tried[k.var] !== undefined
                        ? tried[k.var]!
                        : k.value,
                    ]
                  }),
                )
              : saved,
          )
          onInfo?.(primary)
        }
      },
      (e: Error) => live && !quietly && setError(e.message),
    )
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per design, version, reload and change
  }, [folders, version, reloadAll, refreshes])

  useEffect(() => {
    const element = root.current
    if (!element) return
    // Hidden, it keeps the width it had: its layout does not change while out of sight.
    const observer = new ResizeObserver(([entry]) => {
      if (entry!.contentRect.width > 0) setWidth(entry!.contentRect.width)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // What waits is saved when the canvas goes.
  useEffect(() => () => edits.current?.flushAll(), [])

  const groups: CanvasGroup[] = useMemo(
    () =>
      folders.flatMap((f) => {
        const v = views[f]
        if (!v) return []
        return [
          {
            key: f,
            title: v.manifest?.title || designName(f),
            boards: designBoards(v.manifest).map((b) => ({
              ...b,
              key: `${f}#${b.index}`,
              folder: f,
              src: srcs[`${f}#${b.index}`] ?? pageUrl(v, b.file),
            })),
          },
        ]
      }),
    [folders, views, srcs],
  )
  const boardByKey = (key: string) => groups.flatMap((g) => g.boards).find((b) => b.key === key)
  /** Every board, in reading order: the list to pick one from and to step through. */
  const allBoards = groups.flatMap((g) => g.boards)
  const focused = focus ? boardByKey(focus) : undefined
  // A board that went away (the design changed): all of them again.
  useEffect(() => {
    if (focus && groups.length && !focused) setFocus(null)
  }, [focus, focused, groups.length])
  // Asked to open on a board: once it is there.
  const opened = useRef(false)
  useEffect(() => {
    if (opened.current || !openOn) return
    const own = groups.find((g) => g.key === folder)?.boards ?? []
    const b =
      own.find((x) => x.file === openOn && x.index === boardAt) ??
      own.find((x) => x.file === openOn)
    if (!b) return
    opened.current = true
    setFocus(b.key)
  }, [groups, folder, openOn, boardAt])

  function openBoard(key: string | null) {
    setFocus(key)
    setSelection([])
    setAllKnobs(false)
  }
  /** The board before or after the one open alone: whether there was one. */
  function step(by: 1 | -1) {
    const next = stepScreen(allBoards, focus, by)
    if (next) openBoard(next)
    return !!next
  }

  const wide = width >= WIDE
  /** Too narrow for the bar's labels: icons only. */
  const compact = width > 0 && width < 520
  const last = selection.at(-1)
  const lastInspected = last ? inspected[`${last.board}:${last.h}`] : undefined
  const lastBoard = last ? boardByKey(last.board) : undefined
  // The thread that made the design takes comments: this one, else the one that made it, if this member may write to it.
  const commentThread = threadId ?? (view?.thread?.mayPrompt ? view.thread.id : undefined)
  const panel = wide ? (tab ?? 'properties') : tab === 'properties' ? null : tab

  const onMessage = useCallback(
    (board: CanvasBoard, m: PageMessage) => {
      if (m.type === 'ready') {
        shown.current.set(board.key, String(m.sha))
        edits.current!.seen(board.folder, board.file, String(m.sha))
        if (board.folder === folder && board.key.endsWith('#0')) setSlides(Number(m.slides) || 0)
      } else if (m.type === 'inspected') {
        const element = m.element
        const key = `${board.key}:${element.h}`
        setInspected((all) => ({ ...all, [key]: element }))
        // A selection made by Escape (its parent) learns its number here.
        setSelection((all) =>
          all.map((s) =>
            s.board === board.key && s.h === element.h && s.bid !== element.bid
              ? { ...s, bid: element.bid }
              : s,
          ),
        )
        // The page says where the element is now: a move made by hand is in it.
        if (element.bid !== null) moved.current.delete(moveKey(board, element.bid))
        if (picking.current === key) {
          picking.current = null
          onPicked.current(board, element)
        }
      } else if (m.type === 'typed' && m.text !== null) {
        const element = inspected[`${board.key}:${m.h}`]
        change(board, [{ id: m.bid, text: m.text }], element)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reads the latest through state setters
    [folder, inspected],
  )

  /** A person's change to one page: shown on every board of it at once, saved shortly, undoable. */
  function change(board: CanvasBoard, ops: DesignEditOp[], before?: Inspected, coalesce?: string) {
    const entry: DesignChange = {
      folder: board.folder,
      file: board.file,
      ops,
      undo: ops.map((op) => undoOf(op, before)),
      ...(coalesce
        ? { coalesce: `${board.key}:${ops.map((o) => o.id).join(',')}:${coalesce}` }
        : {}),
    }
    for (const op of ops) canvas.current?.postToFile(board.folder, board.file, live(op))
    edits.current!.push(entry)
    refreshInspected()
  }

  /** The panel shows what the pages say after a change. */
  function refreshInspected() {
    for (const s of selection) canvas.current?.post(s.board, { type: 'brigade:inspect', h: s.h })
  }

  function applyUndo(entry: DesignChange | null) {
    if (!entry) return
    moved.current.clear()
    for (const op of entry.ops) canvas.current?.postToFile(entry.folder, entry.file, live(op))
    refreshInspected()
  }

  /** A style for every selected element written in its page. */
  function onStyle(style: Record<string, string | null>, coalesce?: string) {
    for (const s of selection) {
      const board = boardByKey(s.board)
      const element = inspected[`${s.board}:${s.h}`]
      if (!board || s.bid === null || !element?.editable.style) continue
      change(board, [{ id: s.bid, style }], element, coalesce)
    }
  }

  function onAttrs(attrs: Extract<DesignEditOp, { attrs: unknown }>['attrs']) {
    if (!last || !lastBoard || last.bid === null || !lastInspected?.editable.attrs) return
    change(lastBoard, [{ id: last.bid, attrs }], lastInspected)
  }

  function onText(text: string) {
    if (!last || !lastBoard || last.bid === null || !lastInspected?.editable.text) return
    change(lastBoard, [{ id: last.bid, text }], lastInspected)
  }

  // -- Moving elements by hand ---------------------------------------------------

  /** Where an element moved by hand was put last, until its page says so itself. */
  const moved = useRef(new Map<string, string>())
  const moveKey = (board: CanvasBoard, bid: number) => `${board.folder}\n${board.file}\n${bid}`
  type Moving = { key: string; board: CanvasBoard; bid: number; from: string; before: Inspected }
  /** The elements being dragged: each once, where it started and what it had. */
  const dragged = useRef<Map<string, Moving> | null>(null)

  /** The selected elements that can move: written in their page, each element once. */
  function movable(): Moving[] {
    const all = new Map<string, Moving>()
    for (const s of selection) {
      const board = boardByKey(s.board)
      const element = inspected[`${s.board}:${s.h}`]
      if (!board || s.bid === null || !element?.editable.style) continue
      const key = moveKey(board, s.bid)
      if (all.has(key)) continue
      const from = moved.current.get(key) ?? element.computed.translate ?? 'none'
      all.set(key, { key, board, bid: s.bid, from, before: element })
    }
    return [...all.values()]
  }

  /** Dragging the selection on the canvas: shown as it moves, saved as a change once dropped. */
  function onDrag(phase: DragPhase, delta: { x: number; y: number }) {
    if (phase === 'start') {
      dragged.current = new Map()
      if (selection.length && !movable().length && lastInspected) {
        setNotice({
          text: lastInspected.scripted
            ? `The page's script made this element: ask ${view?.teammate?.name ?? 'the teammate'} to move it.`
            : 'This element cannot be moved by hand.',
        })
      }
    }
    const list = dragged.current
    if (!list) return
    // An element picked as the drag began joins it once its page has described it.
    for (const m of movable()) if (!list.has(m.key)) list.set(m.key, m)
    for (const m of list.values()) {
      const translate =
        phase === 'cancel'
          ? (m.before.inline.translate ?? null)
          : movedTranslate(m.from, delta.x, delta.y)
      if (phase !== 'end') {
        canvas.current?.postToFile(m.board.folder, m.board.file, {
          type: 'brigade:style',
          bid: m.bid,
          style: { translate },
        })
      } else if (translate !== null && translate !== movedTranslate(m.from, 0, 0)) {
        moved.current.set(m.key, translate)
        change(m.board, [{ id: m.bid, style: { translate } }], m.before)
      } else {
        // Dropped where it was: what the page had.
        canvas.current?.postToFile(m.board.folder, m.board.file, {
          type: 'brigade:style',
          bid: m.bid,
          style: { translate: m.before.inline.translate ?? null },
        })
      }
    }
    if (phase === 'end' || phase === 'cancel') dragged.current = null
  }

  /** The arrow keys move the selection by a pixel, ⇧ by ten: one step of undo while they go. */
  function nudge(dx: number, dy: number) {
    const list = movable()
    for (const m of list) {
      const translate = movedTranslate(m.from, dx, dy)
      moved.current.set(m.key, translate)
      change(m.board, [{ id: m.bid, style: { translate } }], m.before, 'nudge')
    }
    return list.length > 0
  }

  // -- Comment: pick elements to say what should change on each ------------------

  /** In Comment, the element just picked, until its page describes it. */
  const picking = useRef<string | null>(null)

  function onSelect(next: Selected[]) {
    setSelection(next)
    // An element picked in Select, the panel folded: it opens on its properties.
    if (wide && folded && next.length && mode === 'select') {
      fold(false)
      setTab('properties')
    }
    const last = next.at(-1)
    picking.current = mode === 'comment' && last ? `${last.board}:${last.h}` : null
  }

  function onKeyDown(e: KeyboardEvent) {
    const mod = e.metaKey || e.ctrlKey
    const arrows: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      applyUndo(e.shiftKey ? edits.current!.redo() : edits.current!.undo())
    } else if (mode === 'select' && !mod && !e.altKey && arrows[e.key] && selection.length) {
      const [x, y] = arrows[e.key]!
      const by = e.shiftKey ? 10 : 1
      if (nudge(x * by, y * by)) e.preventDefault()
    } else if (
      focus &&
      !mod &&
      !e.altKey &&
      !e.shiftKey &&
      (e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
      selection.length === 0
    ) {
      // One board open alone: the previous or next one.
      if (step(e.key === 'ArrowRight' ? 1 : -1)) e.preventDefault()
    } else if (e.key === 'Escape') {
      if (mode === 'comment' && selection.length === 0) {
        e.preventDefault()
        setMode('select')
        return
      }
      if (selection.length === 0 && focus) {
        e.preventDefault()
        openBoard(null)
        return
      }
      if (selection.length === 0) return
      e.preventDefault()
      const parent = lastInspected?.parent
      setSelection(
        parent !== null && parent !== undefined && last
          ? [{ board: last.board, h: parent, bid: null }]
          : [],
      )
    } else if (!mod && !e.altKey && (e.key === 'v' || e.key === 'h' || e.key === 'c')) {
      e.preventDefault()
      if (e.key === 'c') setSelection([])
      setMode(e.key === 'v' ? 'select' : e.key === 'h' ? 'hand' : 'comment')
    } else if ((e.key === 'Enter' || e.key === 'F2') && last && lastInspected?.editable.text) {
      e.preventDefault()
      canvas.current?.retype(last)
    }
  }

  // -- Export -----------------------------------------------------------------

  const name = designName(folder)
  const exportBoard = () =>
    lastBoard ?? focused ?? canvasBoards().find((b) => b.folder === folder) ?? groups[0]?.boards[0]

  async function exporting(label: string, work: () => Promise<void>) {
    setBusy(label)
    setNotice(undefined)
    try {
      await work()
    } catch (e) {
      setNotice({ text: (e as Error).message, error: true })
    }
    setBusy(undefined)
  }

  const exportPng = (which?: CanvasBoard) =>
    exporting('Capturing…', async () => {
      const board = which ?? exportBoard()
      if (!board) return
      const [image] = await canvas.current!.capture(board.key)
      if (image) download(image.data, `${name}-${board.file.replace(/\.html$/, '')}.png`)
    })

  /** A link that opens the design on this board alone, in the library. */
  async function copyBoardLink(board: CanvasBoard) {
    // The board by its place too: two boards may show one page (a design's viewports).
    const query = new URLSearchParams({
      design: board.folder,
      board: board.file,
      screen: String(board.index),
    })
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/app/library?${query}`)
      setNotice({ text: `Copied a link to ${board.title ?? board.file}.` })
    } catch {
      setNotice({ text: 'Could not copy the link.', error: true })
    }
  }

  const exportPptx = () =>
    exporting('Making the deck…', async () => {
      const board = groups.find((g) => g.key === folder)?.boards[0]
      if (!board) return
      const images = await canvas.current!.capture(board.key, { slides: true })
      const { default: PptxGenJS } = await import('pptxgenjs')
      const deck = new PptxGenJS()
      const first = images[0]!
      // The slides' own shape, 10 inches wide.
      deck.defineLayout({ name: 'DESIGN', width: 10, height: (10 * first.height) / first.width })
      deck.layout = 'DESIGN'
      deck.title = view?.manifest?.title ?? name
      for (const image of images) {
        const slide = deck.addSlide()
        slide.addImage({ data: image.data, x: 0, y: 0, w: '100%', h: '100%' })
        if (image.notes) slide.addNotes(image.notes)
      }
      await deck.writeFile({ fileName: `${name}.pptx` })
    })

  // -- Comments ----------------------------------------------------------------

  const target: Target | null = lastBoard
    ? { board: lastBoard, element: lastInspected ?? null }
    : null
  const commentFolder = lastBoard?.folder ?? folder

  // Beside its thread, a comment waits in the thread's composer with the other edits, to go
  // in one message (lib/pending-edits.ts). Elsewhere, or when that composer cannot take it
  // (the member may not write there), comments stack on the canvas, kept for this design
  // until they are sent together, to the thread that made it (or a new one).
  const editsSender = useEditsSender(threadId)
  const pending = !!threadId && !!editsSender
  const stackKey = pending ? threadId! : `design:${folder}`
  const designEdits = useDesignEdits(stackKey)
  const boardKeys = new Set(groups.flatMap((g) => g.boards.map((b) => b.key)))
  const ownEdits = designEdits.filter(
    (e) => folders.includes(e.folder) || (e.board && boardKeys.has(e.board)),
  )
  /**
   * The comment being written or read, in a bubble beside its element: a new one (on the element
   * just clicked in Comment), or one waiting in the composer (its pin clicked).
   */
  const [bubble, setBubble] = useState<{
    board: string
    rect: { x: number; y: number; width: number; height: number }
    target: Target | null
    /** The pending edit it shows; absent: a new comment. */
    edit?: string
  } | null>(null)
  /** A comment's number: its place among the composer's edits. */
  const numberOf = (id: string) => {
    const at = editsSender?.order.indexOf(id) ?? -1
    return at >= 0 ? at + 1 : designEdits.findIndex((e) => e.id === id) + 1
  }
  /**
   * The board a comment is on now: the one with its key while it shows the same page, else the
   * first that shows that page (boards before it deleted or duplicated), else none.
   */
  const boardOfEdit = (e: (typeof designEdits)[number]) => {
    if (!e.board) return undefined
    const b = boardByKey(e.board)
    if (!e.file || (b && b.file === e.file)) return b
    return allBoards.find((o) => o.folder === e.folder && o.file === e.file)
  }
  /** The comments on an element, numbered; those whose board went away have no pin. */
  const stacked = ownEdits.flatMap((e) => {
    if (!e.board || !e.rect) return []
    return [
      {
        key: e.id,
        board: boardOfEdit(e)?.key,
        rect: e.rect,
        n: numberOf(e.id),
        open: bubble?.edit === e.id,
      },
    ]
  })
  const pins = stacked.flatMap((p) => (p.board ? [{ ...p, board: p.board }] : []))

  // Leaving Comment, or the board going away, closes it.
  useEffect(() => {
    if (bubble && !bubble.edit && mode !== 'comment') setBubble(null)
  }, [bubble, mode])

  function openPin(id: string) {
    const e = ownEdits.find((x) => x.id === id)
    const board = e && boardOfEdit(e)?.key
    if (!board || !e.rect) return
    if (focus && focus !== board) openBoard(board)
    setBubble({ board, rect: e.rect, target: null, edit: id })
  }

  /** A pin from the list: brought into view, its bubble open. */
  function goToPin(id: string) {
    const e = ownEdits.find((x) => x.id === id)
    const board = e && boardOfEdit(e)?.key
    if (!board || !e.rect) return
    const rect = e.rect
    if (focus && focus !== board) openBoard(board)
    // Once the board is the one shown.
    requestAnimationFrame(() => canvas.current?.reveal(board, rect))
    setBubble({ board, rect, target: null, edit: id })
  }

  const onPicked = useRef<(board: CanvasBoard, element: Inspected) => void>(() => {})
  // In Comment, a click on an element opens a bubble beside it to write what should change.
  onPicked.current = (board, element) => {
    setSelection([])
    setBubble({ board: board.key, rect: element.rect, target: { board, element } })
  }

  /**
   * A comment, on an element (`at`, else the selection's) or the whole design: beside its thread
   * it waits in the composer with the other edits; elsewhere it goes to the thread at once.
   */
  async function sendComment(
    body: string,
    at: Target | null = target,
    rect: { x: number; y: number; width: number; height: number } | null = at?.element
      ? (lastInspected?.rect ?? null)
      : null,
  ) {
    const where = at?.board.folder ?? commentFolder
    if (pending && threadId) {
      addDesignEdit(threadId, {
        folder: where,
        board: at?.board.key ?? null,
        ...(at ? { file: at.board.file } : {}),
        rect,
        label: commentLabel(at, where),
        where: commentWhere({ folder: where, target: at }),
        note: body.trim(),
      })
      return true
    }
    const text = commentText({ folder: where, target: at, body })
    if (!commentThread) {
      onStart({
        title: 'Send the comment in a new thread',
        description: view?.thread
          ? `Another member started the thread that made this design. Start one to ${view.teammate?.name ?? 'a teammate'}.`
          : 'No thread made this design that you can write to. Start one.',
        text,
        ...(view?.teammate ? { teammateId: view.teammate.id } : {}),
      })
      return true
    }
    try {
      await api(`/threads/${commentThread}/messages`, { body: { text } })
      setNotice(
        commentThread === threadId
          ? { text: 'Sent to this thread.' }
          : {
              text: `Sent to “${view?.thread?.title ?? 'the thread'}”.`,
              href: `/app/threads/${commentThread}`,
            },
      )
      return true
    } catch (e) {
      setNotice({ text: (e as Error).message, error: true })
      return false
    }
  }

  /** A board's place in the design's list: its key ends with it. */
  const indexOf = (key: string) => Number(key.slice(key.lastIndexOf('#') + 1))

  /** A board as `design.json` has it: the fields the canvas knows, and those it does not. */
  type Board = DesignBoard & Record<string, unknown>

  /** The design's boards as the view gives them: its own, else those shown for its viewports. */
  const viewRef = useRef(view)
  viewRef.current = view
  /** The boards of the view shown now (read through its ref: callbacks made once use it too). */
  const viewBoards = (): Board[] => {
    const v = viewRef.current
    const manifest = v?.manifest ?? null
    if (manifest?.boards?.length && v?.boards?.length === manifest.boards.length)
      return v.boards as Board[]
    if (manifest?.boards?.length) return manifest.boards
    // Without boards of its own: those the canvas shows, without places, so they stay in rows.
    return designBoards(manifest)
      .sort((p, q) => p.index - q.index)
      .map(({ x: _x, y: _y, row: _row, index: _index, ...b }) => b)
  }
  /**
   * The boards and the version of `design.json` they are, as this canvas last knew them (the
   * view's, or what its own last save wrote), and `order`: the version whose boards' order the
   * canvas shows. A key names a board by its place in that order, so a change made on a list in
   * another order (a delete or a duplicate saved, the view not back yet) would hit another board.
   */
  const known = useRef<{ boards: Board[]; sha: string | null; order: string | null } | null>(null)
  /** Versions of `design.json` this canvas wrote or wrote over: a view of one is behind. */
  const ours = useRef(new Set<string>())
  /** Changes to the boards, one after the other, each made on the list the last one wrote. */
  const boardQueue = useRef<Promise<unknown>>(Promise.resolve())
  const boardSaves = useRef(0)
  /** The view as the canvas shows it: the known list follows it, unless a save is on its way. */
  const followView = useCallback(() => {
    const v = viewRef.current
    if (!v || boardSaves.current) return
    const sha = v.manifestSha ?? null
    // The version this canvas wrote last, back in the view: same list, its order shown now.
    if (known.current && known.current.sha === sha) known.current.order = sha
    // A view from before what this canvas wrote: a newer one is on its way.
    else if (known.current && sha && ours.current.has(sha)) return
    else known.current = { boards: viewBoards(), sha, order: sha }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reads the view through its ref
  }, [])
  useEffect(() => followView(), [view, followView])

  function queueBoards<T>(work: () => Promise<T>): Promise<T> {
    boardSaves.current++
    const run = boardQueue.current
      .catch(() => {})
      .then(work)
      .finally(() => {
        boardSaves.current--
        followView()
      })
    boardQueue.current = run
    return run
  }

  /**
   * Writes a list over the version `base`, and knows it as the last one. Boards at `copies` are
   * copies: the API makes each its page as it writes the list, and gives the list with them.
   */
  async function putBoards(
    boards: Board[],
    base: string | null,
    order: string | null | 'new',
    more: { trash?: string[]; copies?: { index: number; from: string }[] } = {},
  ) {
    const saved = await api<{ sha256: string; boards: Board[] }>('/designs/boards', {
      method: 'PUT',
      body: {
        path: folder,
        boards,
        base,
        ...(more.trash?.length ? { trash: more.trash } : {}),
        ...(more.copies?.length ? { copies: more.copies } : {}),
      },
    })
    if (base) ours.current.add(base)
    known.current = {
      boards: saved.boards,
      sha: saved.sha256,
      order: order === 'new' ? saved.sha256 : order,
    }
    return saved
  }

  /**
   * A change to the boards themselves (moved, renamed, resized, deleted, duplicated), saved into
   * `design.json`. Made in turn, on the list the last change wrote (`change` gets it and gives
   * the new one, with the pages it copied), and refused when the order of the boards changed
   * since the canvas showed it: a key names a board by its place in that order. It is a step of
   * undo, as a page's change is: undo puts the list back (copied pages to the trash), redo makes
   * the change again, both only on the version the step left, else they say so and it stays.
   */
  async function changeBoards(
    change: (boards: Board[]) => { after: Board[]; copies?: Set<Board> } | null,
    done: string,
    options: { reorders?: boolean } = {},
  ) {
    setNotice(undefined)
    const shown = viewRef.current?.manifestSha ?? null
    const fail = (message: string) => {
      setNotice({ text: message, error: true })
      return new Error(message)
    }
    const order = (current: { order: string | null }) => (options.reorders ? 'new' : current.order)
    /** The change on the list known now; null when there is nothing to change. */
    const apply = async (said: string) => {
      const current = known.current!
      const result = change(current.boards)
      if (!result) return null
      const copies = result.after.flatMap((b, index) =>
        result.copies?.has(b) ? [{ index, from: b.file }] : [],
      )
      try {
        const saved = await putBoards(result.after, current.sha, order(current), { copies })
        setNotice({ text: `${said}.` })
        // The copies' pages, made with it: an undo sends them to the trash.
        const made = copies.map((c) => saved.boards[c.index]!.file)
        return { before: current.boards, made, at: saved.sha256 }
      } catch (e) {
        throw fail((e as Error).message)
      }
    }
    let step: { before: Board[]; made: string[]; at: string } | null
    try {
      step = await queueBoards(async () => {
        known.current ??= { boards: viewBoards(), sha: shown, order: shown }
        if (known.current.order !== shown) throw fail('The screens are updating. Try again.')
        return apply(done)
      })
    } catch (e) {
      if (!(e instanceof Error) || !e.message) return
      setNotice({ text: e.message, error: true })
      return
    }
    if (!step) return
    const s = step
    /** Runs a history action in turn, only on the version the step left. */
    const onIts = (work: () => Promise<void>) =>
      queueBoards(async () => {
        if (known.current?.sha !== s.at)
          throw fail('The screens changed since: this can’t be undone any more.')
        await work()
      })
    edits.current!.pushStep({
      kind: 'design',
      undo: () =>
        onIts(async () => {
          const current = known.current!
          try {
            s.at = (
              await putBoards(s.before, current.sha, order(current), { trash: s.made })
            ).sha256
          } catch (e) {
            throw fail((e as Error).message)
          }
          setNotice({ text: `${done}: undone.` })
        }),
      redo: () =>
        onIts(async () => {
          const again = await apply(`${done}: redone`)
          if (!again) throw fail('Nothing to redo.')
          Object.assign(s, again)
        }),
    })
  }

  /** The places in the design's list of the boards named by these keys, on this design. */
  const placesOf = (keys: string[]) =>
    [...new Set(keys.filter((k) => k.startsWith(`${folder}#`)).map(indexOf))].sort((a, b) => a - b)

  function deleteBoards(keys: string[]) {
    const gone = new Set(placesOf(keys))
    if (!gone.size) return
    if (focus && keys.includes(focus)) openBoard(null)
    setSelection([])
    void changeBoards(
      (boards) => {
        const after = boards.filter((_, i) => !gone.has(i))
        if (!after.length) {
          setNotice({ text: 'A design keeps one screen at least.', error: true })
          return null
        }
        return { after }
      },
      gone.size === 1 ? 'Deleted' : `Deleted ${gone.size} screens`,
      { reorders: true },
    )
  }

  /** Where a copy of a board with a place goes: to its right, past any board already there. */
  function freePlace(boards: Board[], board: Board) {
    const width = board.width ?? 1280
    const height = board.height ?? screenHeight(width)
    const meets = (x: number, y: number) =>
      boards.some((o) => {
        if (o.x === undefined || o.y === undefined) return false
        const w = o.width ?? 1280
        const h = o.height ?? screenHeight(w)
        return x < o.x + w && o.x < x + width && y < o.y + h && o.y < y + height
      })
    let x = board.x! + width + 80
    while (meets(x, board.y!)) x += width + 80
    return { x, y: board.y! }
  }

  /**
   * Copies of boards, each beside its own (to its right, in free room, when boards have places,
   * else after it in its row), showing a copy of its page, made by the API as it saves the list
   * (none is made when it is refused). Undo puts the list back and sends the copies' pages to the
   * trash; redo duplicates again, with new copies.
   */
  function duplicateBoards(keys: string[]) {
    const which = placesOf(keys)
    if (!which.length) return
    void changeBoards(
      (boards) => {
        const after = [...boards]
        const copies = new Set<Board>()
        // From the last, so the places of the ones before do not move.
        for (const i of [...which].reverse()) {
          const board = boards[i]
          if (!board) continue
          // Its page for now: the copy's, once saved.
          const copy: Board = {
            ...board,
            ...(board.title ? { title: `${board.title} copy`.slice(0, 120) } : {}),
            ...(board.x !== undefined && board.y !== undefined ? freePlace(after, board) : {}),
          }
          copies.add(copy)
          after.splice(i + 1, 0, copy)
        }
        return copies.size ? { after, copies } : null
      },
      which.length === 1 ? 'Duplicated' : `Duplicated ${which.length} screens`,
      { reorders: true },
    )
  }

  /** A comment stacked on the canvas, away from a composer that could take it. */
  function stack(
    body: string,
    at: Target,
    rect: { x: number; y: number; width: number; height: number },
  ) {
    addDesignEdit(stackKey, {
      folder: at.board.folder,
      board: at.board.key,
      file: at.board.file,
      rect,
      label: commentLabel(at, at.board.folder),
      where: commentWhere({ folder: at.board.folder, target: at }),
      note: body.trim(),
    })
  }

  // The teammate who made the design, as the dashboard knows it: a thread with them starts at once.
  const { teammates } = useDashboard()
  const router = useRouter()
  const madeBy = teammates.find((t) => t.id === view?.teammate?.id)
  const starter: {
    start?: (text: string, projectId?: string) => Promise<{ id: string }>
    why?: string
  } = useStartThread(madeBy)

  /**
   * Ask the teammate about the design: its thread (the one that made it, else a new one with
   * the teammate who did, in the box). Beside its own thread, the composer is there already:
   * only once the design is expanded over it, to go back to it.
   */
  const askLabel = `Ask ${madeBy?.name ?? view?.teammate?.name ?? 'a teammate'}`
  // Wide enough for the panel to sit beside the page (else it covers it).
  const besidePage = useMediaQuery('(min-width: 1280px)')
  // The teammate's own face, as in the thread; a spark when nobody made it.
  const askIcon = madeBy ? (
    <TeammateAvatar teammate={madeBy} className="size-4 text-[0.5rem]" />
  ) : (
    <Sparkles aria-hidden />
  )
  const askAction: { label: string; tip?: string; href?: string; onClick?: () => void } | null =
    threadId && commentThread === threadId
      ? !besidePage && onMinimize
        ? {
            label: askLabel,
            tip: 'The thread, the design put away to its button',
            onClick: onMinimize,
          }
        : expanded && onCollapse
          ? { label: askLabel, tip: 'Back to the thread, beside the design', onClick: onCollapse }
          : null
      : commentThread
        ? {
            label: askLabel,
            tip: `Open “${view?.thread?.title ?? 'its thread'}”, with the design beside it`,
            onClick: () => {
              // On a wide screen the thread opens with this design beside it, as left here.
              if (window.matchMedia('(min-width: 1280px)').matches)
                openBesideThread(commentThread, { kind: 'file', path: folder })
              router.push(`/app/threads/${commentThread}`)
            },
          }
        : {
            label: askLabel,
            tip: 'Start a thread about this design',
            onClick: () =>
              onStart({
                title: `Ask about ${view?.manifest?.title || designName(folder)}`,
                description: madeBy
                  ? `No thread made this design that you can write to. Start one with ${madeBy.name}.`
                  : 'No thread made this design that you can write to. Start one.',
                text: `About the design ${mention(folder)}: `,
                ...(madeBy ? { teammateId: madeBy.id } : {}),
                ...(view?.projectId ? { projectId: view.projectId } : {}),
              }),
          }

  /**
   * The stacked comments on their way: one batch at a time, so a second click cannot send it
   * again (to a second new thread). They stay stacked until it has them.
   */
  const stackSending = useRef(false)
  const [stackInFlight, setStackInFlight] = useState(false)

  /** The stacked comments, in one message: to the thread that made the design, else a new one. */
  async function sendStack() {
    if (stackSending.current) return
    stackSending.current = true
    setStackInFlight(true)
    try {
      await sendStackNow()
    } finally {
      stackSending.current = false
      setStackInFlight(false)
    }
  }

  async function sendStackNow() {
    const list = ownEdits.filter((e) => e.note.trim())
    if (!list.length || pending) return
    const text = list.map(designEditText).join('\n\n')
    const done = () =>
      setDesignEdits(
        stackKey,
        designEditsOf(stackKey).filter((e) => !list.includes(e)),
      )
    if (!commentThread) {
      // A thread with the teammate who made it, in the design's project, at once.
      if (starter.start) {
        setBusy('Sending…')
        try {
          const thread = await starter.start(text, view?.projectId ?? undefined)
          done()
          setNotice({
            text: `Sent to ${madeBy?.name ?? 'the teammate'} in a new thread.`,
            href: `/app/threads/${thread.id}`,
          })
        } catch (e) {
          setNotice({ text: (e as Error).message, error: true })
        }
        setBusy(undefined)
        return
      }
      // Nobody to send it to yet, or no computer to run on: the new-thread box, with a short
      // first line to write over; the comments follow it as they are sent.
      const about = `${list.length === 1 ? 'A comment' : `${list.length} comments`} on ${view?.manifest?.title || designName(folder)}`
      let settled = () => {}
      const over = new Promise<void>((resolve) => (settled = resolve))
      onStart({
        title:
          list.length === 1
            ? 'Send the comment in a new thread'
            : `Send ${list.length} comments in a new thread`,
        description: madeBy
          ? `${starter.why} Pick where it runs.`
          : 'No teammate made this design. Pick one to send them to.',
        text: `${about}.`,
        compose: (written) => `${written.trim()}\n\n${text}`,
        // The comments stay stacked until the thread has them: the box closed, they wait still.
        onSent: done,
        // Sending stays on its way until then: another Send all cannot start a second thread.
        onSettled: settled,
        ...(madeBy ? { teammateId: madeBy.id } : {}),
        ...(view?.projectId ? { projectId: view.projectId } : {}),
      })
      return over
    }
    setBusy('Sending…')
    try {
      await api(`/threads/${commentThread}/messages`, { body: { text } })
      done()
      setNotice(
        commentThread === threadId
          ? { text: 'Sent to this thread.' }
          : {
              text: `Sent to “${view?.thread?.title ?? 'the thread'}”.`,
              href: `/app/threads/${commentThread}`,
            },
      )
    } catch (e) {
      setNotice({ text: (e as Error).message, error: true })
    }
    setBusy(undefined)
  }

  // -- Knobs -------------------------------------------------------------------

  function setKnob(knob: DesignKnob, value: string) {
    setValues({ ...values, [knob.var]: value })
    for (const b of groups.find((g) => g.key === folder)?.boards ?? [])
      canvas.current?.post(b.key, { type: 'brigade:vars', vars: { [knob.var]: value } })
  }
  const changed = view ? view.knobs.filter((k) => values[k.var] !== k.value) : []

  async function saveKnobs() {
    if (!view) return
    setBusy('Saving…')
    setNotice(undefined)
    try {
      const { knobs } = await api<{ knobs: DesignKnob[] }>('/designs/knobs', {
        method: 'PUT',
        body: {
          path: folder,
          values: Object.fromEntries(changed.map((k) => [k.var, values[k.var]])),
        },
      })
      setViews((all) => ({ ...all, [folder]: { ...view, knobs } }))
      setNotice({ text: 'Saved to knobs.json.' })
    } catch (e) {
      setNotice({ text: (e as Error).message, error: true })
    }
    setBusy(undefined)
  }

  function resetKnobs() {
    if (!view) return
    const saved = Object.fromEntries(view.knobs.map((k) => [k.var, k.value]))
    setValues(saved)
    for (const b of groups.find((g) => g.key === folder)?.boards ?? [])
      canvas.current?.post(b.key, { type: 'brigade:vars', vars: saved })
  }

  // A page that loads again gets the knob values being tried.
  const tried = useRef(values)
  tried.current = values
  const onPage = useCallback(
    (board: CanvasBoard, m: PageMessage) => {
      if (m.type === 'ready' && board.folder === folder && changed.length)
        canvas.current?.post(board.key, { type: 'brigade:vars', vars: tried.current })
      onMessage(board, m)
    },
    [folder, changed.length, onMessage],
  )

  const shared =
    !!lastBoard &&
    groups
      .flatMap((g) => g.boards)
      .filter((b) => b.folder === lastBoard.folder && b.file === lastBoard.file).length > 1
  // The knobs of the board in view (open alone, else the one selected), unless all are asked for.
  const knobsBoard = focused ?? lastBoard
  const knobsFile = knobsBoard?.folder === folder ? knobsBoard.file : undefined
  const boardKnobs =
    view && knobsFile && !allKnobs
      ? view.knobs.filter((k) => !k.boards || k.boards.includes(knobsFile))
      : view?.knobs
  const knobsPanel = view && view.knobs.length > 0 && (
    <Knobs
      knobs={boardKnobs ?? view.knobs}
      {...(knobsBoard && knobsFile && boardKnobs && boardKnobs.length < view.knobs.length
        ? {
            scope: {
              board: knobsBoard.title ?? knobsBoard.file,
              total: view.knobs.length,
              onShowAll: () => setAllKnobs(true),
            },
          }
        : {})}
      values={values}
      onChange={setKnob}
      changed={changed.length}
      busy={Boolean(busy)}
      onSave={() => void saveKnobs()}
      onReset={resetKnobs}
    />
  )

  return (
    <div
      ref={root}
      className="flex min-h-0 flex-1 flex-col"
      // A board open alone: ← and → from anywhere in the design (the screen list, its arrows),
      // as from the canvas, which handles them first.
      onKeyDown={(e) => {
        if (e.defaultPrevented || !focus || selection.length) return
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
        if (!stepsScreens(e.target)) return
        if (step(e.key === 'ArrowRight' ? 1 : -1)) e.preventDefault()
      }}
    >
      <FileHeader>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              className="h-9 min-w-0 shrink justify-start gap-2 rounded-lg px-1.5"
              tooltip={
                picker ? 'Switch options, export, hand off' : 'About this design, export, hand off'
              }
            >
              <FileKindTile kind="design" icon={Palette} />
              <span className="truncate text-[0.9375rem] font-semibold">{title}</span>
              <ChevronDown aria-hidden className="shrink-0 text-muted-foreground" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-80">
            {picker}
            <DropdownMenuLabel className="flex flex-col gap-1.5 font-normal">
              <span className="text-xs break-words text-muted-foreground">{about}</span>
              {description && <span className="text-xs leading-relaxed">{description}</span>}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            {libraryHref && (
              <DropdownMenuItem asChild>
                <Link href={libraryHref}>
                  <Library aria-hidden />
                  Open in the library
                </Link>
              </DropdownMenuItem>
            )}
            {view && (
              <DropdownMenuItem asChild>
                <a
                  href={
                    (lastBoard ?? focused)
                      ? (srcs[(lastBoard ?? focused)!.key] ?? view.url)
                      : view.url
                  }
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  <ExternalLink aria-hidden />
                  Open in a new tab
                </a>
              </DropdownMenuItem>
            )}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger disabled={!view}>
                <Download aria-hidden />
                Export
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuItem asChild>
                  <a href={`${API_URL}/api/designs/zip?path=${encodeURIComponent(folder)}`}>
                    HTML (.zip)
                  </a>
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!view}
                  onSelect={() => {
                    const board = exportBoard()
                    if (board) canvas.current?.post(board.key, { type: 'brigade:print' })
                  }}
                >
                  PDF (print)
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!view} onSelect={() => void exportPng()}>
                  Image (.png),{' '}
                  {lastBoard ? 'the selected board' : focused ? 'this board' : 'the first board'}
                </DropdownMenuItem>
                {slides > 0 && (
                  <DropdownMenuItem onSelect={() => void exportPptx()}>
                    PowerPoint (.pptx)
                  </DropdownMenuItem>
                )}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuItem
              disabled={!view}
              onSelect={() =>
                onStart({
                  title: 'Hand off the design',
                  description:
                    'Start a thread that builds it. Mention the repository it goes in (type @).',
                  text: handoffText(folder),
                })
              }
            >
              <Hammer aria-hidden />
              Hand off: start a thread that builds it
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                setSelection([])
                shown.current.clear()
                forced.current = true
                setReloadAll((n) => n + 1)
              }}
            >
              <RotateCw aria-hidden />
              Reload
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="flex-1" />
        {view && <ShareButton key={view.entryId} name={title} link={shareLink} label={!compact} />}
        <HeaderDivider />
        {controls}
      </FileHeader>

      {(busy || notice) && (
        <p
          role="status"
          className={cn(
            'border-b px-3 py-1.5 text-xs',
            notice?.error ? 'text-destructive-text' : 'text-muted-foreground',
          )}
        >
          {busy ?? notice?.text}
          {!busy && notice?.href && (
            <>
              {' '}
              <Link href={notice.href} className="font-medium text-primary hover:underline">
                Open it
              </Link>
            </>
          )}
        </p>
      )}

      <div className="relative flex min-h-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1">
          {/* Where you are (left) and how it shows (right): one row, so they never overlap. */}
          <div className="pointer-events-none absolute inset-x-2 top-2 z-10 flex items-start gap-2">
            {allBoards.length > 1 && (
              <ScreenNav groups={groups} focus={focus} onOpen={openBoard} start={lastBoard?.key} />
            )}

            <div className="pointer-events-none ml-auto flex shrink-0 items-center gap-0.5 rounded-full border bg-background p-1 shadow-sm [&>*]:pointer-events-auto">
              {focused && <FitFill fill={fill} onFill={setFill} />}
              {stacked.length > 0 && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 gap-1 rounded-full px-2 tabular-nums"
                      tooltip={
                        pending
                          ? 'Comments waiting in the composer'
                          : 'Your comments, sent together'
                      }
                      aria-label={`Comments, ${stacked.length}`}
                    >
                      <MessageSquare aria-hidden />
                      {stacked.length}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="max-h-[60vh] w-80 overflow-y-auto">
                    <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                      {stacked.length === 1 ? '1 comment' : `${stacked.length} comments`}
                      {pending ? ', sent with your next message' : ', sent together'}
                    </DropdownMenuLabel>
                    {stacked
                      .slice()
                      .sort((a, b) => a.n - b.n)
                      .map((p) => {
                        const e = ownEdits.find((x) => x.id === p.key)!
                        return (
                          <DropdownMenuItem
                            key={p.key}
                            className="items-start gap-2"
                            onSelect={() => goToPin(p.key)}
                          >
                            <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full rounded-bl-[3px] bg-primary text-[0.625rem] font-semibold text-primary-foreground tabular-nums">
                              {p.n}
                            </span>
                            <span className="flex min-w-0 flex-col">
                              <span className="truncate text-xs text-muted-foreground">
                                {(p.board && boardByKey(p.board)?.title) ?? e.label}
                              </span>
                              <span className="line-clamp-2 text-sm">
                                {e.note || 'No note yet'}
                              </span>
                            </span>
                          </DropdownMenuItem>
                        )
                      })}
                    {(!pending || editsSender) && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          disabled={!!(pending && editsSender?.disabled) || !!busy || stackInFlight}
                          onSelect={() => (pending ? editsSender?.send() : void sendStack())}
                        >
                          <Send aria-hidden />
                          Send {stacked.length === 1 ? 'it' : `all ${stacked.length}`} now
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              <Hint
                label={mode === 'play' ? 'Stop playing' : 'Play: use the pages as in a browser'}
              >
                <button
                  type="button"
                  aria-label="Play"
                  aria-pressed={mode === 'play'}
                  onClick={() => {
                    setSelection([])
                    setMode(mode === 'play' ? 'select' : 'play')
                  }}
                  className={cn(
                    'flex size-7 items-center justify-center rounded-full',
                    mode === 'play'
                      ? 'bg-accent text-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <Play aria-hidden className="size-3.5" />
                </button>
              </Hint>
              {view && (wide || view.knobs.length > 0) && (
                <Button
                  type="button"
                  variant={(wide ? !folded : tab === 'knobs') ? 'secondary' : 'ghost'}
                  size="icon-sm"
                  className="rounded-full"
                  tooltip={wide ? (folded ? 'Show the panel' : 'Hide the panel') : 'Knobs'}
                  aria-label={wide ? 'Panel' : 'Knobs'}
                  aria-pressed={wide ? !folded : tab === 'knobs'}
                  onClick={() => {
                    // Beside the canvas: the panel, on the tab picked last (Properties at first).
                    if (wide) fold(!folded)
                    else setTab(tab === 'knobs' ? null : 'knobs')
                  }}
                >
                  <SlidersHorizontal aria-hidden />
                </Button>
              )}
            </div>
          </div>

          {error ? (
            <p className="p-4 pt-14 text-sm text-destructive-text">{error}</p>
          ) : groups.length === 0 ? (
            <p className="p-4 pt-14 text-sm text-muted-foreground">Loading…</p>
          ) : (
            <DesignCanvas
              handle={canvas}
              groups={groups}
              mode={mode}
              selection={selection}
              pins={pins}
              onPin={openPin}
              above={(place, size) => {
                if (!bubble) return null
                const box = place(bubble.board, bubble.rect)
                if (!box) return null
                const edit = bubble.edit ? ownEdits.find((e) => e.id === bubble.edit) : undefined
                if (bubble.edit && !edit) return null
                const width = 288
                const left = Math.min(Math.max(8, box.left + 16), size.width - width - 8)
                const top = Math.min(Math.max(8, box.top - 8), size.height - 200)
                return (
                  <CommentBubble
                    key={bubble.edit ?? `${bubble.board}:${bubble.rect.x}:${bubble.rect.y}`}
                    style={{ left, top, width }}
                    on={
                      edit
                        ? edit.label
                        : bubble.target
                          ? commentLabel(bubble.target, bubble.target.board.folder)
                          : ''
                    }
                    {...(edit ? { n: numberOf(edit.id), note: edit.note } : {})}
                    to={pending ? 'Goes with your next message' : 'Sent with the other comments'}
                    onClose={() => setBubble(null)}
                    onSave={async (body) => {
                      if (edit) {
                        updateDesignEdit(stackKey, edit.id, body.trim())
                        setBubble(null)
                        return
                      }
                      if (!bubble.target) return
                      if (pending) {
                        if (await sendComment(body, bubble.target, bubble.rect)) setBubble(null)
                        return
                      }
                      stack(body, bubble.target, bubble.rect)
                      setBubble(null)
                    }}
                    {...(edit
                      ? {
                          onRemove: () => {
                            removeDesignEdit(stackKey, edit.id)
                            setBubble(null)
                          },
                        }
                      : {})}
                  />
                )
              }}
              focus={focus}
              fill={fill}
              onOpenBoard={openBoard}
              onPlaceBoards={(places) => {
                const at = new Map(places.map((p) => [indexOf(p.key), p]))
                void changeBoards(
                  (boards) => ({
                    after: boards.map((b, i) => {
                      const p = at.get(i)
                      return p ? { ...b, x: p.x, y: p.y } : b
                    }),
                  }),
                  'Moved',
                )
              }}
              onRenameBoard={(key, title) => {
                const i = indexOf(key)
                void changeBoards((boards) => {
                  if (!boards[i] || (boards[i].title ?? '') === title) return null
                  return {
                    after: boards.map((b, j) => {
                      if (j !== i) return b
                      const { title: _, ...rest } = b
                      return title ? { ...rest, title } : rest
                    }),
                  }
                }, 'Renamed')
              }}
              onResizeBoard={(key, size, places) => {
                const i = indexOf(key)
                const at = places && new Map(places.map((p) => [indexOf(p.key), p]))
                void changeBoards(
                  (boards) => ({
                    after: boards.map((b, j) => {
                      const p = at?.get(j)
                      return { ...b, ...(p ? { x: p.x, y: p.y } : {}), ...(j === i ? size : {}) }
                    }),
                  }),
                  'Resized',
                )
              }}
              onDeleteBoards={(keys) => void deleteBoards(keys)}
              onDuplicateBoards={(keys) => void duplicateBoards(keys)}
              boardActions={(b) => (
                <>
                  <BoardAction label="Open it alone" onClick={() => openBoard(b.key)}>
                    <Square aria-hidden />
                  </BoardAction>
                  <DropdownMenu>
                    <Hint label="More">
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label={`More for ${b.title ?? b.file}`}
                          className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground [&>svg]:size-3.5"
                          onPointerDown={(e) => e.stopPropagation()}
                        >
                          <Ellipsis aria-hidden />
                        </button>
                      </DropdownMenuTrigger>
                    </Hint>
                    <DropdownMenuContent align="end" className="w-52">
                      {groups.length === 1 && (
                        <>
                          <DropdownMenuItem onSelect={() => void duplicateBoards([b.key])}>
                            <Copy aria-hidden />
                            Duplicate
                            <DropdownMenuShortcut>⌘D</DropdownMenuShortcut>
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            variant="destructive"
                            onSelect={() => void deleteBoards([b.key])}
                          >
                            <Trash2 aria-hidden />
                            Delete
                            <DropdownMenuShortcut>⌫</DropdownMenuShortcut>
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                        </>
                      )}
                      <DropdownMenuItem onSelect={() => void copyBoardLink(b)}>
                        <Link2 aria-hidden />
                        Copy a link to it
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => void exportPng(b)}>
                        <Download aria-hidden />
                        Export as an image (.png)
                      </DropdownMenuItem>
                      <DropdownMenuItem asChild>
                        <a href={srcs[b.key] ?? b.src} target="_blank" rel="noreferrer noopener">
                          <ExternalLink aria-hidden />
                          Open in a new tab
                        </a>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              )}
              onSelect={onSelect}
              onMessage={onPage}
              onKeyDown={onKeyDown}
              onDrag={onDrag}
              onDoubleClick={(s) => {
                if (inspected[`${s.board}:${s.h}`]?.editable.text) canvas.current?.retype(s)
              }}
            />
          )}

          <div className="pointer-events-none absolute bottom-3 left-1/2 z-10 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 flex-col items-center gap-1.5">
            {mode === 'comment' && view && (
              <p
                role="status"
                className="max-w-full truncate rounded-full bg-foreground/85 px-3 py-1 text-xs text-background shadow-sm"
              >
                Click an element to comment on it · Esc to stop
              </p>
            )}
            {!pending && stacked.length > 0 && (
              <div className="pointer-events-auto flex items-center gap-1 rounded-full border bg-background py-1 pr-1 pl-3 text-xs shadow-sm">
                <span className="text-muted-foreground">
                  {stacked.length === 1 ? '1 comment' : `${stacked.length} comments`}
                </span>
                <Button
                  type="button"
                  size="sm"
                  className="h-6 rounded-full px-2.5 text-xs"
                  disabled={!!busy || stackInFlight}
                  onClick={() => void sendStack()}
                >
                  Send {stacked.length === 1 ? 'it' : 'all'}
                </Button>
              </div>
            )}
            <div className="pointer-events-auto flex items-center gap-0.5 rounded-full border bg-background p-1 shadow-sm">
              <div role="radiogroup" aria-label="Mode" className="flex shrink-0 gap-0.5">
                {(
                  [
                    [
                      'select',
                      MousePointer2,
                      'Select: pick elements to change, drag them to move them (V)',
                    ],
                    ['hand', Hand, 'Hand: drag to move around the canvas (H)'],
                    [
                      'comment',
                      MessageSquarePlus,
                      `Comment: click an element and say what should change there${ownEdits.length ? ` · ${ownEdits.length} waiting in the composer` : ''} (C)`,
                    ],
                  ] as const
                ).map(([m, Icon, title]) => (
                  <Hint key={m} label={title}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={mode === m}
                      aria-label={
                        m === 'comment' && ownEdits.length
                          ? `comment, ${ownEdits.length} waiting`
                          : m
                      }
                      disabled={m === 'comment' && !view}
                      onClick={() => {
                        if (m === 'comment') {
                          setSelection([])
                          setMode(mode === 'comment' ? 'select' : 'comment')
                          return
                        }
                        setMode(m)
                      }}
                      className={cn(
                        'relative flex size-7 items-center justify-center rounded-full',
                        mode === m
                          ? 'bg-accent text-foreground'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <Icon aria-hidden className="size-3.5" />
                      {m === 'comment' && ownEdits.length > 0 && (
                        <span className="absolute -top-1 -right-1 rounded-full bg-primary px-1 text-[0.625rem] leading-3.5 font-semibold text-primary-foreground tabular-nums">
                          {ownEdits.length}
                        </span>
                      )}
                    </button>
                  </Hint>
                ))}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                tooltip="Undo (⌘Z)"
                aria-label="Undo"
                disabled={!edits.current.canUndo}
                onClick={() => applyUndo(edits.current!.undo())}
              >
                <Undo2 aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                tooltip="Redo (⇧⌘Z)"
                aria-label="Redo"
                disabled={!edits.current.canRedo}
                onClick={() => applyUndo(edits.current!.redo())}
              >
                <Redo2 aria-hidden />
              </Button>
              {view && askAction && (
                <>
                  <span aria-hidden className="mx-0.5 h-5 w-px bg-border" />
                  {askAction.href ? (
                    <Button asChild variant="ghost" size="sm" className="h-7 rounded-full px-3">
                      <Link href={askAction.href}>
                        {askIcon}
                        {askAction.label}
                      </Link>
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 rounded-full px-3"
                      tooltip={askAction.tip}
                      onClick={askAction.onClick}
                    >
                      {askIcon}
                      {askAction.label}
                    </Button>
                  )}
                </>
              )}
              {edits.current.busy && (
                <span className="px-1.5 text-xs text-muted-foreground">Saving…</span>
              )}
            </div>
          </div>
        </div>

        {wide && view && !folded && (
          <aside aria-label="Properties" className="flex w-[300px] shrink-0 flex-col border-l">
            <div role="tablist" className="flex items-center gap-1 border-b px-2 py-1.5">
              {(
                [
                  ['properties', 'Properties'],
                  ...(view.knobs.length ? ([['knobs', 'Knobs']] as const) : []),
                ] as const
              ).map(([t, label]) => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  aria-selected={panel === t}
                  onClick={() => setTab(t)}
                  className={cn(
                    'rounded-md px-2 py-1 text-xs',
                    panel === t
                      ? 'bg-secondary font-medium'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {label}
                </button>
              ))}
              <span className="flex-1" />
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                tooltip="Hide the panel"
                aria-label="Hide the panel"
                className="text-muted-foreground"
                onClick={() => fold(true)}
              >
                <PanelRightClose aria-hidden />
              </Button>
            </div>
            {panel === 'knobs' ? (
              knobsPanel
            ) : lastInspected ? (
              <DesignProperties
                element={lastInspected}
                count={selection.length}
                shared={shared}
                {...(view.teammate ? { teammate: view.teammate.name } : {})}
                onStyle={onStyle}
                onAttrs={onAttrs}
                onText={onText}
                onAsk={() => {
                  // A comment on it, in its bubble.
                  if (last && lastBoard && lastInspected)
                    setBubble({
                      board: last.board,
                      rect: lastInspected.rect,
                      target: { board: lastBoard, element: lastInspected },
                    })
                }}
              />
            ) : (
              <p className="p-3 text-xs text-muted-foreground">
                {mode === 'play'
                  ? 'Play: the pages work as they would in a browser. Switch to Select to change them.'
                  : mode === 'comment'
                    ? 'Comment: click an element, then say what should change there.'
                    : mode === 'hand'
                      ? 'Hand: drag anywhere to move around the canvas. Switch to Select (V) to change elements.'
                      : 'Select an element on a board to change its text, size, spacing and look; drag it, or use the arrow keys, to move it. Space + drag, the Hand (H) or the trackpad pans, pinch or ⌘ + scroll zooms, ⇧1 fits everything.'}
              </p>
            )}
          </aside>
        )}
      </div>

      {!wide && tab === 'knobs' && knobsPanel && (
        <section aria-label="Knobs" className="flex max-h-[60%] min-h-0 flex-col border-t">
          <div className="flex items-center gap-1 px-3 pt-1.5">
            <span className="text-xs font-medium">Knobs</span>
            <span className="flex-1" />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close"
              onClick={() => setTab(null)}
            >
              <X aria-hidden />
            </Button>
          </div>
          <div className="min-h-0 overflow-y-auto [&>div]:max-h-none [&>div]:border-0">
            {knobsPanel}
          </div>
        </section>
      )}
    </div>
  )
}

/**
 * A comment in a bubble beside its element, as on a design tool's canvas: write it and press
 * Enter; a comment waiting in the composer opens in it again, to change or remove it.
 */
function CommentBubble({
  style,
  on,
  n,
  note = '',
  to,
  onSave,
  onRemove,
  onClose,
}: {
  style: React.CSSProperties
  /** What it is about: the element. */
  on: string
  /** Its number, once it waits in the composer. */
  n?: number
  note?: string
  /** Where it goes. */
  to: string
  onSave: (body: string) => Promise<void> | void
  onRemove?: () => void
  onClose: () => void
}) {
  const [body, setBody] = useState(note)
  const [saving, setSaving] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = box.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  async function save() {
    if (!body.trim() || saving) return
    setSaving(true)
    try {
      await onSave(body)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div
      role="dialog"
      aria-label={n ? `Comment ${n}` : 'New comment'}
      className="pointer-events-auto absolute flex flex-col rounded-xl border bg-popover text-popover-foreground shadow-lg"
      style={style}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-1.5 px-3 pt-2.5 text-xs text-muted-foreground">
        {n !== undefined && (
          <span className="flex size-4 shrink-0 items-center justify-center rounded-full rounded-bl-[2px] bg-primary text-[0.5625rem] font-semibold text-primary-foreground tabular-nums">
            {n}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{on}</span>
        <button
          type="button"
          aria-label="Close"
          className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={onClose}
        >
          <X aria-hidden className="size-3.5" />
        </button>
      </div>
      <Textarea
        ref={box}
        aria-label="Comment"
        value={body}
        rows={2}
        placeholder="Add a comment…"
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onClose()
          } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            void save()
          }
        }}
        className="max-h-48 min-h-12 resize-none rounded-none border-0 bg-transparent px-3 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
      />
      <div className="flex items-center gap-1.5 px-2 pb-2 pl-3">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{to}</span>
        {onRemove && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 text-muted-foreground"
            onClick={onRemove}
          >
            Remove
          </Button>
        )}
        <Button
          type="button"
          size="icon-sm"
          className="size-7 rounded-full"
          tooltip={n ? 'Save (↵)' : 'Add (↵)'}
          aria-label={n ? 'Save' : 'Add'}
          disabled={!body.trim() || saving || (!!n && body.trim() === note.trim())}
          onClick={() => void save()}
        >
          <ArrowUp aria-hidden />
        </Button>
      </div>
    </div>
  )
}

/** A board's action, beside its title on the canvas. */
function BoardAction({
  label,
  onClick,
  href,
  children,
}: {
  label: string
  onClick?: () => void
  href?: string
  children: ReactNode
}) {
  const className =
    'flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground [&>svg]:size-3.5'
  return (
    <Hint label={label}>
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noreferrer noopener"
          aria-label={label}
          className={className}
        >
          {children}
        </a>
      ) : (
        <button type="button" aria-label={label} className={className} onClick={onClick}>
          {children}
        </button>
      )}
    </Hint>
  )
}

/** A range knob's number and unit, from its value ("12px"). */
const numberOf = (value: string) => Number.parseFloat(value)

function Knobs({
  knobs,
  scope,
  values,
  onChange,
  changed,
  busy,
  onSave,
  onReset,
}: {
  knobs: DesignKnob[]
  /** Only the knobs of one board are shown: which, and how to see them all. */
  scope?: { board: string; total: number; onShowAll: () => void }
  values: Record<string, string>
  onChange: (knob: DesignKnob, value: string) => void
  changed: number
  busy: boolean
  onSave: () => void
  onReset: () => void
}) {
  return (
    <div className="flex max-h-[40%] flex-col gap-3 overflow-y-auto border-b px-3 py-3 data-[wide]:max-h-none">
      {scope && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">For {scope.board}</span>
          <button
            type="button"
            className="ml-auto shrink-0 font-medium text-primary hover:underline"
            onClick={scope.onShowAll}
          >
            Show all {scope.total}
          </button>
        </p>
      )}
      {knobs.length === 0 && (
        <p className="text-xs text-muted-foreground">No knobs for this board.</p>
      )}
      {knobs.map((k) => {
        const value = values[k.var] ?? k.value
        const id = `knob-${k.var}`
        const label = k.label ?? k.var
        return (
          <div key={k.var} className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-3">
            <Hint label={k.var}>
              <label htmlFor={id} className="truncate text-xs font-medium">
                {label}
              </label>
            </Hint>
            {k.type === 'color' ? (
              <div className="flex items-center gap-2">
                <input
                  id={id}
                  type="color"
                  value={hex(value)}
                  onChange={(e) => onChange(k, e.target.value)}
                  className="h-7 w-10 cursor-pointer rounded border bg-transparent"
                />
                <Input
                  aria-label={`${label}, as CSS`}
                  value={value}
                  onChange={(e) => onChange(k, e.target.value)}
                  className="h-7 font-mono text-xs"
                />
              </div>
            ) : k.type === 'range' ? (
              <div className="flex items-center gap-2">
                <input
                  id={id}
                  type="range"
                  min={k.min ?? 0}
                  max={k.max ?? 100}
                  step={k.step ?? 1}
                  value={Number.isFinite(numberOf(value)) ? numberOf(value) : (k.min ?? 0)}
                  onChange={(e) => onChange(k, `${e.target.value}${k.unit ?? ''}`)}
                  className="min-w-0 flex-1 accent-primary"
                />
                <span className="w-14 text-right font-mono text-xs tabular-nums">{value}</span>
              </div>
            ) : k.type === 'select' && k.options?.length ? (
              <select
                id={id}
                value={value}
                onChange={(e) => onChange(k, e.target.value)}
                className="h-7 rounded-md border bg-transparent px-2 text-xs"
              >
                {!k.options.some((o) => o.value === value) && (
                  <option value={value}>{value}</option>
                )}
                {k.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            ) : (
              <Input
                id={id}
                value={value}
                onChange={(e) => onChange(k, e.target.value)}
                className="h-7 font-mono text-xs"
              />
            )}
          </div>
        )
      })}
      <div className="flex items-center justify-end gap-2">
        <span className="mr-auto text-xs text-muted-foreground">
          {changed ? `${changed} changed, not saved` : 'Saved values'}
        </span>
        <Button size="sm" variant="outline" disabled={!changed || busy} onClick={onReset}>
          Reset
        </Button>
        <Button size="sm" disabled={!changed || busy} onClick={onSave}>
          Save
        </Button>
      </div>
    </div>
  )
}

/** A thread to start from the viewer: a comment nobody can receive yet, or a hand-off. */
function StartThreadDialog({ start, onClose }: { start: Starting; onClose: () => void }) {
  const { teammates } = useDashboard()
  const router = useRouter()
  const draft = useThreadDraft()
  const [lastId, setLastId] = useLastTeammate()
  const [chosen, setChosen] = useState(start.teammateId)
  const teammate =
    teammates.find((t) => t.id === chosen) ?? teammates.find((t) => t.id === lastId) ?? teammates[0]
  const { setText } = draft
  useEffect(() => setText(start.text), [start.text, setText])
  /** Sent: it settles once the thread has started (or failed to), not as the box closes. */
  const sending = useRef(false)

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (o) return
        if (!sending.current) start.onSettled?.()
        onClose()
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{start.title}</DialogTitle>
          <DialogDescription>{start.description}</DialogDescription>
        </DialogHeader>
        {teammate ? (
          <NewThread
            teammate={teammate}
            picker={{
              teammates,
              onChange: (id) => {
                setChosen(id)
                setLastId(id)
              },
            }}
            draft={draft}
            rows={start.compose ? 2 : 6}
            {...(start.compose ? { compose: start.compose } : {})}
            {...(start.projectId ? { projectId: start.projectId } : {})}
            {...(start.onSent
              ? {
                  // Once it has started, what it carried is sent, and the thread opens.
                  onSending: (thread: Promise<{ id: string }>) => {
                    sending.current = true
                    onClose()
                    thread
                      .then(
                        (t) => {
                          start.onSent!()
                          router.push(`/app/threads/${t.id}`)
                        },
                        () => {},
                      )
                      .finally(() => start.onSettled?.())
                  },
                }
              : {})}
            autoFocus
            openAtOnce
          />
        ) : (
          <p className="text-sm text-muted-foreground">Add a teammate first.</p>
        )}
      </DialogContent>
    </Dialog>
  )
}

/**
 * A design put away, as a minimized document: a round button in the thread's top right corner,
 * under its Preview and documents (where the thread keeps a place for it), the design back on a
 * tap; elsewhere at the window's top right.
 */
function MinimizedDesign({ title, onRestore }: { title: string; onRestore: () => void }) {
  const [corner, setCorner] = useState<Element | null>(null)
  useEffect(() => setCorner(document.querySelector('[data-design-corner]')), [])
  const button = (
    <Button
      type="button"
      variant="outline"
      size="icon"
      className={cn(
        'rounded-full bg-card/90 shadow-sm backdrop-blur',
        !corner && 'fixed top-2.5 right-2 z-40',
      )}
      aria-label={`Open the design ${title}`}
      tooltip={title}
      onClick={onRestore}
    >
      <Palette aria-hidden />
    </Button>
  )
  return corner ? createPortal(button, corner) : button
}

/** A design beside the page, or expanded over it. */
export function DesignPanel({
  folder,
  version,
  threadId,
  onClose,
  libraryLink = true,
  options,
  expand = false,
  hidden = false,
  board,
  boardAt,
}: {
  folder: string
  version?: string
  /** Shown beside this thread: comments go to it. */
  threadId?: string
  onClose: () => void
  /** A button to the design in the library (not when already there). */
  libraryLink?: boolean
  /** The options offered with this one, it included: shown side by side at first, a row each. */
  options?: string[]
  /** Opens over the whole page rather than beside it. */
  expand?: boolean
  /**
   * Kept beside a thread while another one shows (components/kept-previews.tsx): its pages stay
   * as they were, not loaded again when it shows.
   */
  hidden?: boolean
  /** Opens on this board alone, by its file in the design ("signin.html"). */
  board?: string
  /** With `board`: its place in the design's list (`screen` in a link). */
  boardAt?: number
}) {
  const [info, setInfo] = useState<DesignViewInfo>()
  const [expanded, setExpanded] = useState(expand)
  const tabbed = useInSideTabs()
  /** Put away to its button, on a phone: the thread behind shows. */
  const [minimized, setMinimized] = useState(false)
  const [start, setStart] = useState<Starting>()
  const sideBySide = !!options && options.length > 1
  // The option shown, switched from the title's menu; null: all of them side by side.
  const [picked, setPicked] = useState<string | null>(sideBySide ? null : folder)
  // Another design: its title, not the last one's, until it loads.
  const [shown, setShown] = useState(folder)
  if (shown !== folder) {
    setShown(folder)
    setMinimized(false)
    setInfo(undefined)
    setPicked(sideBySide ? null : folder)
  }
  // The options offered with it, with their titles, from the library.
  const [offered, setOffered] = useState<DesignOption[]>()
  const set = designOptionsOf(folder)
  useEffect(() => {
    setOffered(undefined)
    if (!set) return
    let live = true
    api<DesignOption[]>('/designs/options', { body: { path: folder } }).then(
      (o) => live && setOffered(o),
      () => {},
    )
    return () => {
      live = false
    }
  }, [folder, set])
  const choices: DesignOption[] = offered ?? (options ?? []).map((path) => ({ path, title: null }))
  const switchable = choices.length > 1
  const all = picked === null && switchable
  const current = picked ?? folder
  const slash = current.lastIndexOf('/')
  const parent = slash >= 0 ? current.slice(0, slash) : ''
  const titleOf = (path: string) => choices.find((o) => o.path === path)?.title || designName(path)
  const title = info?.manifest?.title || titleOf(current)

  // Switching remounts the canvas, which had the focus: the panel takes it back, so the
  // next arrow still reaches it.
  const refocus = useRef<HTMLElement | null>(null)
  useEffect(() => {
    refocus.current?.focus({ preventScroll: true })
    refocus.current = null
  }, [current, all])

  function pick(next: string | null) {
    if (next === picked) return
    setInfo(undefined)
    setPicked(next)
  }

  // Left and right arrows go to the previous and next option, while the panel has the focus.
  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (!switchable || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    const target = e.target as HTMLElement
    if (
      target.closest('input, textarea, select, [contenteditable], [role="menu"], [role="slider"]')
    )
      return
    const paths = choices.map((o) => o.path)
    const next = stepOption(paths, all ? null : current, e.key === 'ArrowRight' ? 1 : -1)
    if (!next) return
    e.preventDefault()
    refocus.current = e.currentTarget
    pick(next)
  }

  useEffect(() => {
    if (!expanded || hidden) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      // The canvas takes Escape while something is selected on it.
      if (e.key !== 'Escape' || start || e.defaultPrevented) return
      e.stopPropagation()
      setExpanded(false)
    }
    // As the key comes back up: after the canvas had it.
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expanded, start, hidden])

  return (
    <>
      <SidePanel
        aria-label={`Design ${title}`}
        hidden={hidden || minimized}
        onClose={onClose}
        onKeyDown={onKeyDown}
        tabIndex={-1}
        raiseKey={folder}
        // Expanded over the whole page; the same element, so the page keeps its state.
        // The whole screen until the panel sits beside the page: a sheet over a page that
        // scrolls would fight the canvas for the pointer.
        className={cn(
          'outline-none max-xl:top-0 max-xl:h-auto max-xl:rounded-none max-xl:border-t-0',
          expanded &&
            'inset-0 z-50 h-auto rounded-none border-0 xl:inset-0 xl:left-0 xl:z-50 xl:w-auto xl:border-l-0',
        )}
      >
        <DesignFrame
          key={all ? '' : current}
          folder={current}
          {...(current === folder ? { version } : {})}
          {...(all ? { options: choices.map((o) => o.path) } : {})}
          threadId={threadId}
          hidden={hidden}
          {...(board && current === folder
            ? { board, ...(boardAt !== undefined ? { boardAt } : {}) }
            : {})}
          expanded={expanded}
          onExpand={() => setExpanded(true)}
          onCollapse={() => setExpanded(false)}
          onMinimize={() => setMinimized(true)}
          onInfo={setInfo}
          onStart={setStart}
          title={
            all
              ? `${choices.length} options for ${designName(parent.replace(/\.options$/, '.design'))}`
              : title
          }
          {...(switchable
            ? {
                picker: (
                  <>
                    <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                      {choices.length} options
                    </DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={all ? '' : current}
                      onValueChange={(v) => pick(v || null)}
                    >
                      {choices.map((o) => (
                        <DropdownMenuRadioItem key={o.path} value={o.path}>
                          <span className="truncate">{titleOf(o.path)}</span>
                        </DropdownMenuRadioItem>
                      ))}
                      <DropdownMenuRadioItem value="">All side by side</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                    <DropdownMenuSeparator />
                  </>
                ),
              }
            : {})}
          about={
            <>
              Design
              {info?.manifest?.designSystem && ` · ${info.manifest.designSystem}`}
              {info?.teammate && ` · by ${info.teammate.name}`}
              {parent && <span className="font-mono"> · {parent}</span>}
            </>
          }
          {...(!all && info?.manifest?.description
            ? { description: info.manifest.description }
            : {})}
          {...(libraryLink
            ? { libraryHref: `/app/library?design=${encodeURIComponent(current)}` }
            : {})}
          controls={
            // In the thread's tabs, their bar expands and closes it.
            tabbed ? undefined : (
              <>
                <MinimizeButton onMinimize={() => setMinimized(true)} />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  tooltip={expanded ? 'Back to the panel' : 'Expand'}
                  aria-label={expanded ? 'Back to the panel' : 'Expand'}
                  // Below xl the panel is the whole screen already.
                  className="max-xl:hidden"
                  onClick={() => setExpanded(!expanded)}
                >
                  {expanded ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={onClose}
                  aria-label="Close design"
                >
                  <X aria-hidden />
                </Button>
              </>
            )
          }
        />
        {start && !hidden && (
          <StartThreadDialog start={start} onClose={() => setStart(undefined)} />
        )}
      </SidePanel>
      {minimized && !hidden && (
        <MinimizedDesign title={title} onRestore={() => setMinimized(false)} />
      )}
    </>
  )
}
