'use client'
// The canvas a design opens on: its boards (its pages, each at a size) laid out
// in a world that pans and zooms. A board is its page from the sandbox origin
// in a frame; the bridge in the page (apps/api/src/design-bridge.ts) says what
// is under the pointer, what an element is and how tall the page is, by
// postMessage only. In Select a clear layer over each board takes the pointer,
// so the page gets no clicks and the canvas asks the page what is under it; in
// Play the pages work. In Select, dragging a selected element moves it (the view turns
// the move into a style of the element); in Comment a click picks an element to say
// what should change there. Outlines and titles are drawn above the world, in screen
// pixels, so they stay sharp at any zoom. Only a few boards are live at once
// (those filling most of the view, once it holds still); the others, and boards
// too small on screen to use, show a picture taken of their page.
//
// Boards without a place of their own sit in rows (designBoards), a section's under its name;
// each row's top follows its boards' heights as their pages are measured. One board can be
// opened alone (`focus`): fitted whole, or filling the canvas's width and scrolled. A title above
// each board is as wide as the board on screen, so titles never run into each other, and carries
// the board's actions. Zoomed in, a map in the corner shows where the view is.
import {
  BOARD_GAP,
  BOARD_HEIGHT_MAX,
  ROW_GAP,
  screenHeight,
  type PlacedBoard,
} from '@brigade/contracts'
import { ChevronDown, X } from 'lucide-react'
import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { blobOfDataUrl } from '@/lib/api'
import { cn } from '@/lib/utils'

export type Rect = { x: number; y: number; width: number; height: number }

/** An element of a page, as the bridge describes it. `h` is its handle in that page, for this load. */
export type PageElement = {
  h: number
  /** Its number in the page's source; null when the page's script made it. */
  bid: number | null
  tag: string
  label: string
  rect: Rect
}

/** What the properties panel shows about an element. */
export type Inspected = PageElement & {
  line: number | null
  dataId: string | null
  path: string
  /** Its text, when it holds no other element. */
  text: string | null
  computed: Record<string, string>
  inline: Record<string, string>
  attrs: Record<string, string>
  editable: { style: boolean; attrs: boolean; text: boolean }
  scripted: boolean
  parent: number | null
}

export type Captured = { data: string; width: number; height: number; notes: string }

/** A board as the canvas gets it: a page of a design (`folder`), placed within its group. */
export type CanvasBoard = PlacedBoard & {
  key: string
  folder: string
  /** The page on the sandbox origin. */
  src: string
}

/** A design among the ones shown (an options set shows several), its boards in a row. */
export type CanvasGroup = { key: string; title?: string; boards: CanvasBoard[] }

/** A selected element: its board, its handle in that page, its number in the page's source. */
export type Selected = { board: string; h: number; bid: number | null }

/** Messages from a page the view handles. */
export type PageMessage =
  | { type: 'ready'; sha: string; file: string; slides: number }
  | { type: 'inspected'; element: Inspected }
  | { type: 'typed'; h: number; bid: number; text: string | null }

/** The canvas's modes: see DesignCanvasInner's `mode`. */
export type CanvasMode = 'select' | 'comment' | 'hand' | 'play'

/** How far an element was dragged, in its page's pixels. */
export type DragPhase = 'start' | 'move' | 'end' | 'cancel'

export type CanvasHandle = {
  /** Send a message to a board's page. */
  post: (board: string, message: Record<string, unknown>) => void
  /** Send a message to every board showing this page. */
  postToFile: (folder: string, file: string, message: Record<string, unknown>) => void
  /** Bring an element of a board to the middle of the view, at the zoom it has. */
  reveal: (board: string, rect: Rect) => void
  /** Load a page again, on every board showing it (all of a design without `file`). */
  reload: (folder: string, file?: string) => void
  capture: (
    board: string,
    options?: { slides?: boolean; ratio?: number; maxHeight?: number },
  ) => Promise<Captured[]>
  /** Retype an element's text in place, in its page. */
  retype: (selected: Selected) => void
  fit: (what?: 'all' | 'selection') => void
  /** The boards as drawn, in reading order. */
  boards: () => CanvasBoard[]
  /**
   * Someone else saved boards (a teammate working on the design): while the view still fits
   * everything it follows them; once the person moved it, a note says what changed, out of view.
   */
  changed: (keys: { added: string[]; changed: string[] }) => void
}

type FromPage =
  | PageMessage
  | { type: 'hit'; seq: number; element: PageElement | null }
  | { type: 'rects'; rects: Record<string, Rect | null> }
  | {
      type: 'size'
      height: number
      frame: number
      width?: number
      frameWidth?: number
      resized: boolean
    }
  | { type: 'wheel'; dx: number; dy: number; zoom: boolean; x: number; y: number; lines: boolean }
  | { type: 'scrolled'; dx: number; dy: number }
  | { type: 'captured'; id: string; images?: Captured[]; error?: string }

/** Messages that change what a page shows. */
const CHANGES = new Set(['brigade:style', 'brigade:text', 'brigade:attrs', 'brigade:vars'])

/** Space above a group of boards for its name, and above a section for its own. */
const GROUP_TITLE = 200
const GROUP_GAP = 240
const SECTION_TITLE = 200
const SECTION_GAP = 360
/** A board opened alone, filling the canvas's width, grows up to this. */
const FILL_MAX = 2
/** Narrower than this on screen, a board's title is its number; narrower still, nothing. */
const TITLE_SHORT = 64
const TITLE_NONE = 14
/** Wide enough on screen for a board's actions beside its title. */
const TITLE_ACTIONS = 200
/**
 * Boards that show their live page at once: each is a whole document in a frame, laid out,
 * painted and run, and each zoom paints them all again. The others show a picture of their page.
 * A phone ends the tab past a few.
 */
const LIVE_MAX = 6
const LIVE_MAX_TOUCH = 2
/** Narrower than this on screen, a board that has a picture shows it rather than its page. */
const PICTURE_BELOW = 400
/** How wide a board's picture is taken, at most. */
const PICTURE_WIDTH = 800
/** How long the view holds still before boards change between page and picture. */
const SETTLE_MS = 200
const ZOOM_MIN = 0.02
/** The widest a board grows to fit its page: the widest a design may set. */
const BOARD_WIDTH_MAX = 4000
const ZOOM_MAX = 4
/** What the frame of a board is set to before its page says how tall it is. */
const startHeight = (board: PlacedBoard) => board.height ?? screenHeight(board.width)

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const selectedKey = (s: Selected) => `${s.board}:${s.h}`

/** How a board's height settles: see onSize. */
type Sizing = { phase: 'initial' | 'checking' | 'whole' | 'scrolls' }

function DesignCanvasInner({
  groups,
  mode,
  selection,
  pins,
  onPin,
  above,
  onSelect,
  onMessage,
  onKeyDown,
  onDoubleClick,
  onDrag,
  focus = null,
  fill = false,
  onOpenBoard,
  boardActions,
  onPlaceBoards,
  onRenameBoard,
  onResizeBoard,
  onDeleteBoards,
  onDuplicateBoards,
  handle,
  className,
}: {
  groups: CanvasGroup[]
  /**
   * Select: pick elements, drag selected ones to move them; Comment: pick elements to comment
   * on; Hand: drag anywhere to move the view; Play: the pages work.
   */
  mode: CanvasMode
  selection: Selected[]
  /** Comments waiting in the thread's composer: a numbered pin on each element. */
  pins?: { key: string; board: string; rect: Rect; n: number; open?: boolean }[]
  /** A pin clicked: its comment opens. */
  onPin?: (key: string) => void
  /**
   * What sits over the boards and takes the pointer (a comment's bubble): drawn with `place`,
   * which gives where a board's element is on screen (null when out of sight), in the canvas.
   */
  above?: (
    place: (
      board: string,
      rect: Rect,
    ) => { left: number; top: number; width: number; height: number } | null,
    size: { width: number; height: number },
  ) => ReactNode
  onSelect: (selection: Selected[]) => void
  onMessage: (board: CanvasBoard, message: PageMessage) => void
  /** Keys the canvas does not take itself (Escape, undo). */
  onKeyDown?: (e: ReactKeyboardEvent) => void
  onDoubleClick?: (selected: Selected) => void
  /**
   * The selection dragged in Select: once it starts, as it moves and when it ends, by how far
   * from where it started, in the pages' pixels. Cancelled by Escape or a lost pointer.
   */
  onDrag?: (phase: DragPhase, delta: { x: number; y: number }) => void
  /** One board opened alone (by its key): the others are put away. */
  focus?: string | null
  /** The board opened alone fills the canvas's width, and scrolls; else it is fitted whole. */
  fill?: boolean
  /** A board's title clicked, or "Show" on a note of changes made out of view: open it alone. */
  onOpenBoard?: (key: string) => void
  /** A board's actions, beside its title while the pointer is on it. */
  boardActions?: (board: CanvasBoard) => ReactNode
  /**
   * Boards moved by hand (dragged by their title, or selected with a marquee and dragged): where
   * every board of the design now is, by key, to save. Without it boards do not move.
   */
  onPlaceBoards?: (places: { key: string; x: number; y: number }[]) => void
  /** A board's title retyped (double-click it): its new name, empty to take it away. */
  onRenameBoard?: (key: string, title: string) => void
  /** A selected board resized by its handles: its new width, and height when it was dragged. */
  onResizeBoard?: (
    key: string,
    size: { width: number; height?: number },
    /** Resized by its left or top edge: every board's place, this one moved. */
    places?: { key: string; x: number; y: number }[],
  ) => void
  /** The selected boards, to delete (⌫) or duplicate (⌘D). */
  onDeleteBoards?: (keys: string[]) => void
  onDuplicateBoards?: (keys: string[]) => void
  handle?: Ref<CanvasHandle>
  className?: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [touch, setTouch] = useState(false)
  useEffect(() => setTouch(window.matchMedia('(pointer: coarse)').matches), [])
  const [view, setView] = useState({ x: 40, y: 40, zoom: 0.25 })
  const viewRef = useRef(view)
  viewRef.current = view
  // The view once it holds still: which boards are live follows it, not each step of a gesture.
  const [settled, setSettled] = useState(view)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(view), SETTLE_MS)
    return () => clearTimeout(timer)
  }, [view])
  /** Boards whose page said it is ready, since their frame last loaded. */
  const [ready, setReady] = useState<Record<string, boolean>>({})
  const readyRef = useRef(ready)
  readyRef.current = ready
  const waiting = useRef(new Map<string, (() => void)[]>())
  /** Each board's picture (a blob: URL), and the page version it shows. */
  const [pictures, setPictures] = useState<Record<string, { url: string; sha: string }>>({})
  const picturesRef = useRef(pictures)
  picturesRef.current = pictures
  /** Boards whose page changed since their picture was taken. */
  const stale = useRef(new Set<string>())
  const shas = useRef(new Map<string, string>())
  /** Boards kept live whatever the view: one being captured for an export. */
  const [pinned, setPinned] = useState<string[]>([])
  /** A board tapped while it showed its picture: live, however small, while it is in view. */
  const [opened, setOpened] = useState<string | null>(null)
  const [checks, recheck] = useState(0)
  const [heights, setHeights] = useState<Record<string, number>>({})
  // Boards whose page is wider than they are: drawn as wide as the page, not cut at their edge.
  const [widths, setWidths] = useState<Record<string, number>>({})
  const [scrolling, setScrolling] = useState<Record<string, boolean>>({})
  const sizing = useRef(new Map<string, Sizing>())
  const [reloads, setReloads] = useState<Record<string, number>>({})
  const [hover, setHover] = useState<{ board: string; element: PageElement } | null>(null)
  const [rects, setRects] = useState<Record<string, Rect | null>>({})
  const [retyping, setRetyping] = useState<Selected | null>(null)
  /** The selection being dragged: the pointer is down and has moved. */
  const [dragging, setDragging] = useState(false)
  const [panning, setPanning] = useState<'space' | 'drag' | null>(null)
  const frames = useRef(new Map<string, HTMLIFrameElement>())
  const seqs = useRef({
    next: 1,
    hover: new Map<string, number>(),
    select: new Map<number, boolean>(),
    /** Select hits sent as the pointer went down: the selection may be dragged once it comes. */
    dragAfter: new Set<number>(),
  })
  const captures = useRef(new Map<string, (m: Extract<FromPage, { type: 'captured' }>) => void>())
  const fitted = useRef(false)
  /** Boards someone else added or changed while the person looked elsewhere: a note says so. */
  const [changes, setChanges] = useState<{ added: string[]; changed: string[]; at: number }>()

  /** Boards selected as boards (their title clicked, or caught in a marquee), by key. */
  const [boardSel, setBoardSel] = useState<string[]>([])
  /** A marquee being drawn on the canvas, in the world. */
  const [marquee, setMarquee] = useState<Rect | null>(null)
  /** Boards being dragged, by how far; the guides they snapped to and the gaps around them. */
  const [moving, setMoving] = useState<{
    keys: string[]
    dx: number
    dy: number
    guides: { x: number[]; y: number[] }
    gaps: { x: number; y: number; length: number; across: boolean }[]
  } | null>(null)
  /** Where boards were moved to, in the world, until the design saved with them comes back. */
  const [placed, setPlaced] = useState<Record<string, { x: number; y: number }>>({})
  /** A board's size set by hand: while its handles are dragged, then until the design comes back. */
  const [sized, setSized] = useState<
    Record<string, { width: number; height?: number; x?: number; y?: number }>
  >({})
  useEffect(() => {
    setPlaced({})
    setSized({})
    setBoardSel([])
  }, [groups])
  // A board whose width or height the design sets anew: what was measured of its page was for
  // the old size, and is measured again.
  const setSizes = useRef(new Map<string, string>())
  useEffect(() => {
    const stale: string[] = []
    for (const g of groups)
      for (const b of g.boards) {
        const size = `${b.width}x${b.height ?? ''}`
        const was = setSizes.current.get(b.key)
        if (was !== undefined && was !== size) stale.push(b.key)
        setSizes.current.set(b.key, size)
      }
    if (!stale.length) return
    for (const key of stale) sizing.current.delete(key)
    const drop = <T,>(all: Record<string, T>) => {
      const next = { ...all }
      for (const key of stale) delete next[key]
      return next
    }
    setHeights(drop)
    setWidths(drop)
    setScrolling(drop)
  }, [groups])
  const movable = !!onPlaceBoards && groups.length === 1
  /** The board whose title is being retyped. */
  const [renaming, setRenaming] = useState<string | null>(null)
  const cancelRename = useRef(false)
  /** Boards nudged with the arrow keys: saved once the keys rest. */
  const nudged = useRef<ReturnType<typeof setTimeout>>(undefined)

  // Groups one under the other, each under its name. In a group, boards laid out in rows go in
  // their rows, each row under the one before it (its top follows the heights measured), a section
  // under its name; boards with places of their own go where the design put them.
  const layout = useMemo(() => {
    // `frame`: how tall the board is drawn; `height` stays the one the design set, if any.
    const boards: (CanvasBoard & { group: string; frame: number })[] = []
    const titles: { key: string; title: string; x: number; y: number; width: number }[] = []
    const sections: { key: string; title: string; x: number; y: number; width: number }[] = []
    let top = 0
    for (const group of groups) {
      if (group.boards.length === 0) continue
      const titled = groups.length > 1 && group.title
      const y0 = top + (titled ? GROUP_TITLE : 0)
      let bottom = y0
      let right = 0
      const drawnWidth = (b: CanvasBoard) => Math.max(b.width, widths[b.key] ?? b.width)
      if (group.boards.every((b) => b.row !== undefined)) {
        const rows = new Map<number, CanvasBoard[]>()
        for (const b of group.boards) rows.set(b.row!, [...(rows.get(b.row!) ?? []), b])
        let y = y0
        let section: string | undefined
        let first = true
        for (const [row, members] of [...rows].sort((a, b) => a[0] - b[0])) {
          const own = members[0]!.section ?? ''
          const starts = first || own !== section
          if (!first) y += starts ? SECTION_GAP + ROW_GAP : ROW_GAP
          if (starts && own) {
            y += SECTION_TITLE
            sections.push({ key: `${group.key}#row${row}`, title: own, x: 0, y, width: 0 })
          }
          let x = 0
          let tallest = 0
          for (const b of members) {
            const frame = b.height ?? heights[b.key] ?? startHeight(b)
            const width = drawnWidth(b)
            boards.push({ ...b, x, y, width, group: group.key, frame })
            x += width + BOARD_GAP
            tallest = Math.max(tallest, frame)
          }
          right = Math.max(right, x - BOARD_GAP)
          y += tallest
          section = own
          first = false
        }
        bottom = y
      } else {
        // A board drawn wider pushes the boards after it in its row along by as much.
        const extra = (b: CanvasBoard) => drawnWidth(b) - b.width
        for (const b of group.boards) {
          const frame = b.height ?? heights[b.key] ?? startHeight(b)
          const shift = group.boards
            .filter((o) => o.y === b.y && o.x < b.x)
            .reduce((sum, o) => sum + extra(o), 0)
          const width = drawnWidth(b)
          boards.push({ ...b, x: b.x + shift, y: y0 + b.y, width, group: group.key, frame })
          bottom = Math.max(bottom, y0 + b.y + frame)
          right = Math.max(right, b.x + shift + width)
        }
        // A section's name above its first board (the top one, then the left one), where the
        // boards were put: the room left above it is what the rows had for the name.
        for (const name of new Set(group.boards.map((b) => b.section).filter(Boolean))) {
          const own = boards.filter((b) => b.group === group.key && b.section === name)
          const first = own.reduce((a, b) => (b.y < a.y || (b.y === a.y && b.x < a.x) ? b : a))
          const right = Math.max(...own.filter((b) => b.y === first.y).map((b) => b.x + b.width))
          sections.push({
            key: `${group.key}#${name}`,
            title: name!,
            x: first.x,
            y: first.y,
            width: right - first.x,
          })
        }
      }
      // Moved by hand, not saved yet; or being moved. Resized by hand.
      for (const b of boards) {
        if (b.group !== group.key) continue
        const size = sized[b.key]
        if (size) {
          b.width = size.width
          if (size.height) b.frame = size.height
          if (size.x !== undefined) b.x = size.x
          if (size.y !== undefined) b.y = size.y
        }
        const at = placed[b.key]
        if (at) {
          b.x = at.x
          b.y = at.y
        }
        if (moving?.keys.includes(b.key)) {
          b.x += moving.dx
          b.y += moving.dy
        }
      }
      for (const t of sections) if (t.key.startsWith(`${group.key}#row`)) t.width = right
      // At the top of its boards: drawn just above their titles.
      if (titled) titles.push({ key: group.key, title: group.title!, x: 0, y: y0, width: right })
      top = bottom + GROUP_GAP
    }
    return { boards, titles, sections }
  }, [groups, heights, widths, placed, moving, sized])
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  // Opened alone: that board only, where it is in the world (the others keep their pictures).
  const focused = focus ? layout.boards.find((b) => b.key === focus) : undefined
  const shownBoards = useMemo(() => (focused ? [focused] : layout.boards), [focused, layout.boards])
  const focusRef = useRef({ focused, fill })
  focusRef.current = { focused, fill }
  const boardOf = useCallback(
    (key: string) => layoutRef.current.boards.find((b) => b.key === key),
    [],
  )

  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry!.contentRect
      // Hidden (kept beside a thread while another shows): the boards stay as they were.
      if (width === 0 && height === 0) return
      setSize({ width, height })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const post = useCallback((board: string, message: Record<string, unknown>) => {
    // A change to the page: its picture is taken again.
    if (CHANGES.has(String(message.type)) && picturesRef.current[board]) {
      stale.current.add(board)
      recheck((n) => n + 1)
    }
    // The page's origin is opaque: '*' is the only target; what is sent is not secret.
    frames.current.get(board)?.contentWindow?.postMessage(message, '*')
  }, [])

  // -- Pan and zoom -----------------------------------------------------------

  const zoomAt = useCallback((x: number, y: number, factor: number) => {
    fitted.current = true
    setView((v) => {
      const zoom = clamp(v.zoom * factor, ZOOM_MIN, ZOOM_MAX)
      const k = zoom / v.zoom
      return { zoom, x: x - (x - v.x) * k, y: y - (y - v.y) * k }
    })
  }, [])
  const panBy = useCallback((dx: number, dy: number) => {
    fitted.current = true
    setView((v) => ({ ...v, x: v.x - dx, y: v.y - dy }))
  }, [])

  const fitTo = useCallback(
    (rect: Rect | null, most = 1) => {
      if (!rect || !size.width) return
      const pad = 48
      const zoom = clamp(
        Math.min((size.width - pad * 2) / rect.width, (size.height - pad * 2) / rect.height, most),
        ZOOM_MIN,
        ZOOM_MAX,
      )
      setView({
        zoom,
        x: (size.width - rect.width * zoom) / 2 - rect.x * zoom,
        y: Math.max(pad, (size.height - rect.height * zoom) / 2) - rect.y * zoom,
      })
    },
    [size],
  )
  const bounds = useCallback((items: Rect[]): Rect | null => {
    if (items.length === 0) return null
    const x = Math.min(...items.map((r) => r.x))
    const y = Math.min(...items.map((r) => r.y))
    return {
      x,
      y,
      width: Math.max(...items.map((r) => r.x + r.width)) - x,
      height: Math.max(...items.map((r) => r.y + r.height)) - y,
    }
  }, [])
  const allBounds = useCallback(
    () =>
      bounds([
        ...layoutRef.current.boards.map((b) => ({
          x: b.x,
          y: b.y - 28,
          width: b.width,
          height: b.frame + 28,
        })),
        ...[...layoutRef.current.titles, ...layoutRef.current.sections].map((t) => ({
          x: t.x,
          y: t.y - GROUP_TITLE,
          width: t.width,
          height: GROUP_TITLE,
        })),
      ]),
    [bounds],
  )
  /** The board opened alone, in view: fitted whole, or filling the width from its top. */
  const fitFocused = useCallback(() => {
    const { focused: b, fill: filling } = focusRef.current
    if (!b || !size.width) return
    if (!filling) return fitTo({ x: b.x, y: b.y, width: b.width, height: b.frame })
    const pad = 24
    const zoom = clamp((size.width - pad * 2) / b.width, ZOOM_MIN, FILL_MAX)
    setView({ zoom, x: (size.width - b.width * zoom) / 2 - b.x * zoom, y: pad - b.y * zoom })
  }, [size, fitTo])
  /** Everything there is to see: every board, or the one opened alone. */
  const fitAll = useCallback(() => {
    if (focusRef.current.focused) fitFocused()
    else fitTo(allBounds())
  }, [fitFocused, fitTo, allBounds])
  const selectionBounds = useCallback(() => {
    const items = selection.flatMap((s) => {
      const board = boardOf(s.board)
      const r = rects[selectedKey(s)]
      return board && r ? [{ ...r, x: board.x + r.x, y: board.y + r.y }] : []
    })
    // No element selected: the boards selected, if any.
    if (!items.length)
      for (const key of boardSelRef.current) {
        const b = boardOf(key)
        if (b) items.push({ x: b.x, y: b.y, width: b.width, height: b.frame })
      }
    return bounds(items)
  }, [selection, rects, boardOf, bounds])
  /** The selection in view, else everything. */
  const zoomToSelection = useCallback(() => {
    const rect = selectionBounds()
    if (rect) fitTo(rect)
    else fitAll()
  }, [selectionBounds, fitTo, fitAll])

  // Fit everything once the boards are laid out, and again as they settle and the canvas changes
  // size (expanded), until the person moves the view themselves. Opening a board alone, going
  // back to all of them, or switching between fit and fill fits again.
  const shownKey = `${focus ?? ''}:${fill}`
  const lastShown = useRef(shownKey)
  useEffect(() => {
    if (lastShown.current !== shownKey) {
      lastShown.current = shownKey
      fitted.current = false
    }
    if (fitted.current || !size.width || layout.boards.length === 0) return
    fitAll()
  }, [size.width, size.height, layout, fitAll, shownKey])

  /** A wheel over the canvas, or forwarded by a page: x, y on the canvas. */
  const wheel = useCallback(
    (x: number, y: number, dx: number, dy: number, zoom: boolean, board?: string) => {
      if (zoom) return zoomAt(x, y, Math.exp(-clamp(dy, -60, 60) * 0.01))
      // Over a page that scrolls inside its board: the page first, the canvas with what is left.
      if (
        board &&
        layoutRef.current.boards.some((b) => b.key === board) &&
        scrollingRef.current[board]
      ) {
        const z = viewRef.current.zoom
        return post(board, { type: 'brigade:scroll', dx: dx / z, dy: dy / z })
      }
      panBy(dx, dy)
    },
    [zoomAt, panBy, post],
  )
  const scrollingRef = useRef(scrolling)
  scrollingRef.current = scrolling

  useEffect(() => {
    const element = box.current
    if (!element) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = element.getBoundingClientRect()
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1
      const board = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-board]')?.dataset
        .board
      wheel(
        e.clientX - r.left,
        e.clientY - r.top,
        e.deltaX * unit,
        e.deltaY * unit,
        e.ctrlKey || e.metaKey,
        board,
      )
    }
    // Safari's pinch.
    let last = 1
    const onGestureStart = (e: Event) => {
      e.preventDefault()
      last = 1
    }
    const onGesture = (e: Event) => {
      e.preventDefault()
      // Fingers on a screen: the touch handler below pinches, with the pointers.
      if (touching.current) return
      const g = e as Event & { scale: number; clientX: number; clientY: number }
      const r = element.getBoundingClientRect()
      zoomAt(g.clientX - r.left, g.clientY - r.top, g.scale / last)
      last = g.scale
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    element.addEventListener('gesturestart', onGestureStart)
    element.addEventListener('gesturechange', onGesture)
    return () => {
      element.removeEventListener('wheel', onWheel)
      element.removeEventListener('gesturestart', onGestureStart)
      element.removeEventListener('gesturechange', onGesture)
    }
  }, [wheel, zoomAt])

  // Fingers, on a board or not: one drags the view, two pinch it. A finger that barely moves is
  // a tap, left to the board (it selects); once it moves, the view takes it and the tap is off.
  const touching = useRef(false)
  useEffect(() => {
    const element = box.current
    if (!element) return
    const points = new Map<number, { x: number; y: number }>()
    let base: { view: typeof view; mid: { x: number; y: number }; dist: number } | null = null
    let moved = false
    const local = (e: PointerEvent) => {
      const r = element.getBoundingClientRect()
      return { x: e.clientX - r.left, y: e.clientY - r.top }
    }
    const measure = () => {
      const [a, b] = [...points.values()]
      if (!a) return null
      if (!b) return { mid: a, dist: 0 }
      return {
        mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        dist: Math.hypot(a.x - b.x, a.y - b.y),
      }
    }
    // From the fingers as they are now: what follows moves the view from here.
    const rebase = () => {
      const m = measure()
      base = m && { view: viewRef.current, ...m }
    }
    const down = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return
      // A page in Play takes its own touches; a frame's events never reach here anyway.
      points.set(e.pointerId, local(e))
      touching.current = true
      if (points.size === 1) moved = false
      if (points.size > 1) {
        moved = true
        for (const id of points.keys()) element.setPointerCapture?.(id)
      }
      rebase()
    }
    const move = (e: PointerEvent) => {
      if (!points.has(e.pointerId) || !base) return
      points.set(e.pointerId, local(e))
      const m = measure()
      if (!m) return
      if (!moved) {
        if (Math.hypot(m.mid.x - base.mid.x, m.mid.y - base.mid.y) < 8) return
        moved = true
        element.setPointerCapture?.(e.pointerId)
      }
      e.preventDefault()
      fitted.current = true
      const v = base.view
      const zoom =
        base.dist > 0 && m.dist > 0
          ? clamp((v.zoom * m.dist) / base.dist, ZOOM_MIN, ZOOM_MAX)
          : v.zoom
      // The point of the world under the fingers stays under them.
      const k = zoom / v.zoom
      setView({
        zoom,
        x: m.mid.x - (base.mid.x - v.x) * k,
        y: m.mid.y - (base.mid.y - v.y) * k,
      })
    }
    const up = (e: PointerEvent) => {
      if (!points.delete(e.pointerId)) return
      if (points.size === 0) {
        touching.current = false
        base = null
        // A tap on the canvas itself clears the selection, as a click does.
        const own = e.target === element || (e.target as HTMLElement).dataset?.world !== undefined
        if (!moved && own && selectionRef.current.length) onSelectRef.current([])
      } else rebase()
    }
    // After a drag, the click the lifted finger makes is not a tap.
    const click = (e: MouseEvent) => {
      if (!moved || touching.current) return
      moved = false
      e.stopPropagation()
      e.preventDefault()
    }
    element.addEventListener('pointerdown', down, true)
    element.addEventListener('pointermove', move, { capture: true, passive: false })
    element.addEventListener('pointerup', up, true)
    element.addEventListener('pointercancel', up, true)
    element.addEventListener('click', click, true)
    return () => {
      element.removeEventListener('pointerdown', down, true)
      element.removeEventListener('pointermove', move, true)
      element.removeEventListener('pointerup', up, true)
      element.removeEventListener('pointercancel', up, true)
      element.removeEventListener('click', click, true)
    }
  }, [])

  // Space + drag pans, wherever the pointer is.
  useEffect(() => {
    const element = box.current
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat || !element?.contains(document.activeElement)) return
      if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return
      e.preventDefault()
      setPanning((p) => p ?? 'space')
    }
    const up = (e: KeyboardEvent) =>
      e.code === 'Space' && setPanning((p) => (p === 'space' ? null : p))
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [])

  /** A point on screen, in the world. */
  const toWorld = (clientX: number, clientY: number) => {
    const r = box.current!.getBoundingClientRect()
    const v = viewRef.current
    return { x: (clientX - r.left - v.x) / v.zoom, y: (clientY - r.top - v.y) / v.zoom }
  }
  const meets = (a: Rect, b: Rect) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

  /** Select: a drag on the canvas draws a marquee; the boards it meets are selected. */
  function startMarquee(e: React.PointerEvent) {
    const from = toWorld(e.clientX, e.clientY)
    const start = { x: e.clientX, y: e.clientY }
    const adding = e.shiftKey ? boardSelRef.current : []
    let drawn = false
    const target = e.currentTarget as HTMLElement
    target.setPointerCapture(e.pointerId)
    const move = (m: PointerEvent) => {
      if (!drawn && Math.hypot(m.clientX - start.x, m.clientY - start.y) < 4) return
      drawn = true
      const to = toWorld(m.clientX, m.clientY)
      const rect = {
        x: Math.min(from.x, to.x),
        y: Math.min(from.y, to.y),
        width: Math.abs(to.x - from.x),
        height: Math.abs(to.y - from.y),
      }
      setMarquee(rect)
      const caught = layoutRef.current.boards
        .filter((b) => meets(rect, { x: b.x, y: b.y, width: b.width, height: b.frame }))
        .map((b) => b.key)
      setBoardSel([...new Set([...adding, ...caught])])
    }
    const end = () => {
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', end)
      target.removeEventListener('pointercancel', end)
      setMarquee(null)
      // A click on the canvas: nothing selected.
      if (!drawn) {
        setBoardSel([])
        if (selectionRef.current.length) onSelectRef.current([])
      }
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', end)
    target.addEventListener('pointercancel', end)
  }

  const SNAP = 6
  /**
   * A board's title pressed: it is selected (⇧ adds it), and a drag moves the selected boards,
   * snapping their edges and centres to the other boards', with the gaps to their neighbours.
   */
  function startMove(e: React.PointerEvent, key: string) {
    if (e.button !== 0) return
    e.stopPropagation()
    const current = boardSelRef.current
    const keys = e.shiftKey
      ? current.includes(key)
        ? current.filter((k) => k !== key)
        : [...current, key]
      : current.includes(key)
        ? current
        : [key]
    setBoardSel(keys)
    if (selectionRef.current.length) onSelectRef.current([])
    box.current?.focus({ preventScroll: true })
    if (!movable || !keys.includes(key)) return
    const start = { x: e.clientX, y: e.clientY }
    const all = layoutRef.current.boards
    const mine = all.filter((b) => keys.includes(b.key))
    const others = all.filter((b) => !keys.includes(b.key))
    const box0 = {
      l: Math.min(...mine.map((b) => b.x)),
      t: Math.min(...mine.map((b) => b.y)),
      r: Math.max(...mine.map((b) => b.x + b.width)),
      b: Math.max(...mine.map((b) => b.y + b.frame)),
    }
    let moved = false
    let last = { dx: 0, dy: 0 }
    const target = e.currentTarget as HTMLElement
    target.setPointerCapture(e.pointerId)
    const snap = (values: number[], targets: number[], limit: number) => {
      let best: { by: number; at: number } | null = null
      for (const v of values)
        for (const t of targets)
          if (Math.abs(t - v) <= limit && (!best || Math.abs(t - v) < Math.abs(best.by)))
            best = { by: t - v, at: t }
      return best
    }
    const move = (m: PointerEvent) => {
      const z = viewRef.current.zoom
      if (!moved && Math.hypot(m.clientX - start.x, m.clientY - start.y) < 4) return
      moved = true
      let dx = (m.clientX - start.x) / z
      let dy = (m.clientY - start.y) / z
      const limit = SNAP / z
      const bx = (d: number) => [box0.l + d, (box0.l + box0.r) / 2 + d, box0.r + d]
      const by = (d: number) => [box0.t + d, (box0.t + box0.b) / 2 + d, box0.b + d]
      const sx = snap(
        bx(dx),
        others.flatMap((o) => [o.x, o.x + o.width / 2, o.x + o.width]),
        limit,
      )
      const sy = snap(
        by(dy),
        others.flatMap((o) => [o.y, o.y + o.frame / 2, o.y + o.frame]),
        limit,
      )
      if (m.altKey === false && sx) dx += sx.by
      if (m.altKey === false && sy) dy += sy.by
      // The gaps to the nearest board on each side that faces it.
      const l = box0.l + dx
      const r = box0.r + dx
      const t = box0.t + dy
      const b = box0.b + dy
      const gaps: { x: number; y: number; length: number; across: boolean }[] = []
      const facingY = others.filter((o) => o.y < b && t < o.y + o.frame)
      const facingX = others.filter((o) => o.x < r && l < o.x + o.width)
      const midY =
        (Math.max(t, ...facingY.map((o) => o.y)) +
          Math.min(b, ...facingY.map((o) => o.y + o.frame))) /
        2
      const midX =
        (Math.max(l, ...facingX.map((o) => o.x)) +
          Math.min(r, ...facingX.map((o) => o.x + o.width))) /
        2
      const left = facingY
        .filter((o) => o.x + o.width <= l)
        .sort((p, q) => q.x + q.width - (p.x + p.width))[0]
      const right = facingY.filter((o) => o.x >= r).sort((p, q) => p.x - q.x)[0]
      const above = facingX
        .filter((o) => o.y + o.frame <= t)
        .sort((p, q) => q.y + q.frame - (p.y + p.frame))[0]
      const below = facingX.filter((o) => o.y >= b).sort((p, q) => p.y - q.y)[0]
      if (left)
        gaps.push({
          x: left.x + left.width,
          y: midY,
          length: l - (left.x + left.width),
          across: true,
        })
      if (right) gaps.push({ x: r, y: midY, length: right.x - r, across: true })
      if (above)
        gaps.push({
          x: midX,
          y: above.y + above.frame,
          length: t - (above.y + above.frame),
          across: false,
        })
      if (below) gaps.push({ x: midX, y: b, length: below.y - b, across: false })
      last = { dx, dy }
      setMoving({
        keys,
        dx,
        dy,
        guides: { x: sx && !m.altKey ? [sx.at] : [], y: sy && !m.altKey ? [sy.at] : [] },
        gaps,
      })
    }
    const done = (keep: boolean) => {
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', up)
      target.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', escape)
      setMoving(null)
      if (!moved || !keep || (last.dx === 0 && last.dy === 0)) return
      const next = { ...placedRef.current }
      for (const b of mine)
        next[b.key] = { x: Math.round(b.x + last.dx), y: Math.round(b.y + last.dy) }
      setPlaced(next)
      onPlaceBoards?.(
        layoutRef.current.boards.map((b) => ({
          key: b.key,
          x: next[b.key]?.x ?? b.x,
          y: next[b.key]?.y ?? b.y,
        })),
      )
    }
    const up = () => done(true)
    const cancel = () => done(false)
    const escape = (k: KeyboardEvent) => {
      if (k.key !== 'Escape') return
      k.preventDefault()
      k.stopPropagation()
      done(false)
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', up)
    target.addEventListener('pointercancel', cancel)
    window.addEventListener('keydown', escape, true)
  }
  /**
   * A selected board's handle dragged: its right edge sets its width (200 to 4000 px), its
   * bottom edge its height (200 to 8000 px, the page scrolling inside), the corner both.
   */
  function startResize(
    e: React.PointerEvent,
    key: string,
    edges: { left?: boolean; right?: boolean; top?: boolean; bottom?: boolean },
  ) {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    const board = layoutRef.current.boards.find((b) => b.key === key)
    if (!board) return
    const start = {
      cx: e.clientX,
      cy: e.clientY,
      x: board.x,
      y: board.y,
      width: board.width,
      height: board.frame,
    }
    const target = e.currentTarget as HTMLElement
    target.setPointerCapture(e.pointerId)
    let last: { width: number; height?: number; x?: number; y?: number } | null = null
    const move = (m: PointerEvent) => {
      const z = viewRef.current.zoom
      const dx = (m.clientX - start.cx) / z
      const dy = (m.clientY - start.cy) / z
      const horizontal = edges.left || edges.right
      const vertical = edges.top || edges.bottom
      let width = clamp(
        edges.right ? start.width + dx : edges.left ? start.width - dx : start.width,
        200,
        4000,
      )
      let height = clamp(
        edges.bottom ? start.height + dy : edges.top ? start.height - dy : start.height,
        200,
        BOARD_HEIGHT_MAX,
      )
      // ⇧: the shape it had. By a corner, the side that moved most leads; by an edge, that one.
      const ratio = start.width / start.height
      const keep = m.shiftKey
      if (keep) {
        const leadsWidth =
          horizontal &&
          (!vertical || Math.abs(width / start.width - 1) >= Math.abs(height / start.height - 1))
        if (leadsWidth) height = clamp(width / ratio, 200, BOARD_HEIGHT_MAX)
        else width = clamp(height * ratio, 200, 4000)
      }
      width = Math.round(width)
      height = Math.round(height)
      last = {
        width,
        ...(vertical || keep ? { height } : {}),
        // Dragged by its left or top: its other edge stays where it was.
        ...(edges.left ? { x: start.x + start.width - width } : {}),
        ...(edges.top ? { y: start.y + start.height - height } : {}),
      }
      setSized((all) => ({ ...all, [key]: last! }))
    }
    const end = (keep: boolean) => {
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', up)
      target.removeEventListener('pointercancel', cancel)
      if (!last || !keep) {
        setSized((all) => {
          const { [key]: _, ...rest } = all
          return rest
        })
        return
      }
      const { x, y, ...size } = last
      // Moved by its left or top edge: every board gets its place, as for a move.
      const places =
        x !== undefined || y !== undefined
          ? layoutRef.current.boards.map((b) => ({
              key: b.key,
              x: b.key === key ? (x ?? b.x) : b.x,
              y: b.key === key ? (y ?? b.y) : b.y,
            }))
          : undefined
      onResizeBoard?.(key, size, places)
    }
    const up = () => end(true)
    const cancel = () => end(false)
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', up)
    target.addEventListener('pointercancel', cancel)
  }

  const boardSelRef = useRef(boardSel)
  boardSelRef.current = boardSel
  const placedRef = useRef(placed)
  placedRef.current = placed

  function startDrag(e: React.PointerEvent) {
    fitted.current = true
    const start = { x: e.clientX, y: e.clientY, view: viewRef.current }
    const target = e.currentTarget as HTMLElement
    target.setPointerCapture(e.pointerId)
    const move = (m: PointerEvent) =>
      setView({
        ...start.view,
        x: start.view.x + m.clientX - start.x,
        y: start.view.y + m.clientY - start.y,
      })
    const end = () => {
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', end)
      target.removeEventListener('pointercancel', end)
      setPanning((p) => (p === 'drag' ? null : p))
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', end)
    target.addEventListener('pointercancel', end)
  }

  // -- The pages' messages ----------------------------------------------------

  /**
   * A board without a height of its own grows to its page. It starts a screen tall (what `100vh`
   * is); when the page is taller, the frame grows to it and the page measures again: a page that
   * grew with the frame is sized by it, and keeps a screen's height, scrolling inside.
   */
  const onSize = useCallback(
    (key: string, height: number, frame: number, resized: boolean) => {
      const board = boardOf(key)
      if (!board || board.height) return
      const screen = screenHeight(board.width)
      const current = heights[key] ?? screen
      // Measured in a frame of another height: the next report is the one.
      if (Math.abs(frame - current) > 1) return
      const s = sizing.current.get(key) ?? { phase: 'initial' }
      sizing.current.set(key, s)
      const set = (h: number, scrolls: boolean) => {
        setHeights((all) => (all[key] === h ? all : { ...all, [key]: h }))
        setScrolling((all) => (all[key] === scrolls ? all : { ...all, [key]: scrolls }))
      }
      if (s.phase === 'scrolls') return
      if (s.phase === 'checking' && resized && height > current + 1) {
        s.phase = 'scrolls'
        return set(screen, true)
      }
      if (Math.abs(height - current) <= 1) return void (s.phase = 'whole')
      if (height > BOARD_HEIGHT_MAX) {
        s.phase = 'scrolls'
        return set(BOARD_HEIGHT_MAX, true)
      }
      s.phase = height > current ? 'checking' : 'whole'
      set(Math.max(200, height), false)
    },
    [boardOf, heights],
  )
  /**
   * A page wider than its board (a fixed 1440px layout on a 1280px board) widens the board to it,
   * up to the widest a board may be. Measured in a frame of another width, the next report counts.
   */
  const onWidth = useCallback(
    (key: string, width: number, frame: number) => {
      const board = boardOf(key)
      if (!board || !width || Math.abs(frame - board.width) > 1) return
      if (width <= board.width + 1) return
      const wider = Math.min(BOARD_WIDTH_MAX, Math.ceil(width))
      setWidths((all) => (all[key] === wider ? all : { ...all, [key]: wider }))
    },
    [boardOf],
  )
  const onSizeRef = useRef(onSize)
  onSizeRef.current = onSize
  const onMessageRef = useRef(onMessage)
  onMessageRef.current = onMessage
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const selectionRef = useRef(selection)
  selectionRef.current = selection
  const rectsRef = useRef(rects)
  rectsRef.current = rects
  const onDragRef = useRef(onDrag)
  onDragRef.current = onDrag

  useEffect(() => {
    const onWindowMessage = (e: MessageEvent) => {
      let key: string | undefined
      for (const [k, frame] of frames.current) if (frame.contentWindow === e.source) key = k
      if (!key) return
      const m = e.data as FromPage & { source?: string }
      if (m?.source !== 'brigade-design') return
      const board = boardOf(key)
      if (!board) return
      // The page's own script could send these too: they only ever fill the canvas.
      if (m.type === 'hit') {
        const select = seqs.current.select.get(m.seq)
        if (select !== undefined) {
          seqs.current.select.delete(m.seq)
          const element = m.element
          if (!element) {
            seqs.current.dragAfter.delete(m.seq)
            return
          }
          const picked = {
            board: key,
            h: Number(element.h),
            bid: typeof element.bid === 'number' ? element.bid : null,
          }
          setRects((all) => ({ ...all, [selectedKey(picked)]: element.rect }))
          if (seqs.current.dragAfter.delete(m.seq) && press.current?.seq === m.seq)
            press.current.ready = true
          const current = selectionRef.current
          onSelectRef.current(
            select
              ? current.some((s) => selectedKey(s) === selectedKey(picked))
                ? current.filter((s) => selectedKey(s) !== selectedKey(picked))
                : [...current, picked]
              : [picked],
          )
        } else if (seqs.current.hover.get(key) === m.seq) {
          setHover(m.element ? { board: key, element: m.element } : null)
        }
      } else if (m.type === 'rects') {
        setRects((all) => {
          const next = { ...all }
          for (const [h, r] of Object.entries(m.rects ?? {})) next[`${key}:${h}`] = r
          return next
        })
      } else if (m.type === 'size') {
        onWidth(key, Number(m.width) || 0, Number(m.frameWidth) || 0)
        onSizeRef.current(key, Number(m.height) || 0, Number(m.frame) || 0, Boolean(m.resized))
      } else if (m.type === 'wheel') {
        const v = viewRef.current
        const unit = m.lines ? 16 : 1
        wheel(
          v.x + (board.x + Number(m.x)) * v.zoom,
          v.y + (board.y + Number(m.y)) * v.zoom,
          Number(m.dx) * unit * v.zoom,
          Number(m.dy) * unit * v.zoom,
          Boolean(m.zoom),
        )
      } else if (m.type === 'scrolled') {
        const z = viewRef.current.zoom
        panBy(Number(m.dx) * z || 0, Number(m.dy) * z || 0)
      } else if (m.type === 'captured') {
        captures.current.get(String(m.id))?.(m)
        captures.current.delete(String(m.id))
      } else if (m.type === 'typed') {
        stale.current.add(key)
        setRetyping(null)
        onMessageRef.current(board, m)
      } else if (m.type === 'ready') {
        shas.current.set(key, String(m.sha))
        setReady((all) => (all[key] ? all : { ...all, [key]: true }))
        for (const resolve of waiting.current.get(key) ?? []) resolve()
        waiting.current.delete(key)
        post(key, { type: 'brigade:canvas', play: modeRef.current === 'play' })
        onMessageRef.current(board, m)
      } else if (m.type === 'inspected') {
        onMessageRef.current(board, m)
      }
    }
    window.addEventListener('message', onWindowMessage)
    return () => window.removeEventListener('message', onWindowMessage)
  }, [boardOf, onWidth, post, wheel, panBy])

  const modeRef = useRef(mode)
  modeRef.current = mode
  useEffect(() => {
    for (const key of frames.current.keys())
      post(key, { type: 'brigade:canvas', play: mode === 'play' })
    if (mode === 'play') setHover(null)
  }, [mode, post])

  // The pages keep the selection's rects coming, and say what is selected.
  const selectionKey = selection.map(selectedKey).join(',')
  useEffect(() => {
    const byBoard = new Map<string, number[]>()
    for (const s of selection) byBoard.set(s.board, [...(byBoard.get(s.board) ?? []), s.h])
    for (const key of frames.current.keys())
      post(key, { type: 'brigade:watch', hs: byBoard.get(key) ?? [] })
    for (const s of selection.slice(-20)) post(s.board, { type: 'brigade:inspect', h: s.h })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- by what is selected
  }, [selectionKey, post])

  // -- The view's handle ------------------------------------------------------

  const captureBoard = useCallback(
    (board: string, options: { slides?: boolean; ratio?: number; maxHeight?: number }) => {
      const id = Math.random().toString(36).slice(2)
      return new Promise<Captured[]>((resolve, reject) => {
        if (!frames.current.has(board)) return reject(new Error('Show the board first'))
        const timer = setTimeout(() => {
          captures.current.delete(id)
          reject(new Error('The page did not answer. Reload it and try again.'))
        }, 60_000)
        captures.current.set(id, (m) => {
          clearTimeout(timer)
          if (m.error || !m.images) reject(new Error(m.error ?? 'Nothing was captured'))
          else resolve(m.images)
        })
        post(board, { type: 'brigade:capture', id, ...options })
      })
    },
    [post],
  )

  /** Keeps a board live, its page loaded and ready, while `work` runs. */
  const pinnedWhile = useCallback(async <T,>(board: string, work: () => Promise<T>): Promise<T> => {
    setPinned((all) => [...all, board])
    try {
      if (!readyRef.current[board])
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('The page did not load. Reload it and try again.')),
            60_000,
          )
          waiting.current.set(board, [
            ...(waiting.current.get(board) ?? []),
            () => {
              clearTimeout(timer)
              resolve()
            },
          ])
        })
      return await work()
    } finally {
      setPinned((all) => {
        const i = all.indexOf(board)
        return i < 0 ? all : [...all.slice(0, i), ...all.slice(i + 1)]
      })
    }
  }, [])

  useImperativeHandle(
    handle,
    () => ({
      post,
      postToFile: (folder, file, message) => {
        for (const b of layoutRef.current.boards)
          if (b.folder === folder && b.file === file) post(b.key, message)
      },
      reveal: (board, rect) => {
        const b = layoutRef.current.boards.find((x) => x.key === board)
        if (!b) return
        fitted.current = true
        const v = viewRef.current
        setView({
          ...v,
          x: size.width / 2 - (b.x + rect.x + rect.width / 2) * v.zoom,
          y: size.height / 2 - (b.y + rect.y + rect.height / 2) * v.zoom,
        })
      },
      reload: (folder, file) => {
        const keys = layoutRef.current.boards
          .filter((b) => b.folder === folder && (!file || b.file === file))
          .map((b) => b.key)
        for (const key of keys) {
          sizing.current.delete(key)
          stale.current.add(key)
        }
        recheck((n) => n + 1)
        setReloads((all) => ({
          ...all,
          ...Object.fromEntries(keys.map((k) => [k, (all[k] ?? 0) + 1])),
        }))
      },
      capture: (board, options = {}) => pinnedWhile(board, () => captureBoard(board, options)),
      retype: (selected) => {
        setRetyping(selected)
        frames.current.get(selected.board)?.focus()
        post(selected.board, { type: 'brigade:edit-text', h: selected.h })
      },
      fit: (what = 'all') => (what === 'selection' ? zoomToSelection() : fitAll()),
      boards: () => layoutRef.current.boards,
      changed: ({ added, changed }) => {
        // Still fitting everything by itself: the view follows, nothing to say.
        if (!fitted.current && !focusRef.current.focused) return
        const keys = [...added, ...changed]
        if (keys.length) setChanges({ added, changed, at: Date.now() })
      },
    }),
    [post, fitAll, zoomToSelection, captureBoard, pinnedWhile, size],
  )

  // -- Pointer over a board in Select -----------------------------------------

  /** Where the pointer is in a board's page: the layer over it is scaled with the world. */
  const pagePoint = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const z = viewRef.current.zoom
    return { x: (e.clientX - r.left) / z, y: (e.clientY - r.top) / z }
  }
  const hoverFrame = useRef(0)
  function onOverlayMove(e: React.MouseEvent, board: string) {
    if (modeRef.current === 'hand' || press.current?.dragging) return
    if (!frames.current.has(board)) return
    const point = pagePoint(e)
    cancelAnimationFrame(hoverFrame.current)
    hoverFrame.current = requestAnimationFrame(() => {
      const seq = seqs.current.next++
      seqs.current.hover.set(board, seq)
      post(board, { type: 'brigade:hit', seq, ...point })
    })
  }
  // -- Dragging the selection in Select --------------------------------------

  /**
   * The pointer down on a board in Select. On a selected element, a drag moves the selection
   * (a click without one selects what is under it, as before); elsewhere it selects what is
   * under it at once, and a drag then moves that once the page has said what it is.
   */
  const press = useRef<{
    board: string
    x: number
    y: number
    seq: number | null
    /** The selection to move is the one shown. */
    ready: boolean
    dragging: boolean
    /** It selected on the way down, or dragged: the click that follows is not another one. */
    done: boolean
  } | null>(null)

  function onOverlayDown(e: React.PointerEvent, board: string) {
    press.current = null
    if (boardSelRef.current.length) setBoardSel([])
    if (e.pointerType === 'touch' || e.button !== 0 || e.shiftKey || e.altKey) return
    if (modeRef.current !== 'select' || !frames.current.has(board)) return
    const point = pagePoint(e)
    const inside = selectionRef.current.some((s) => {
      const r = s.board === board ? rectsRef.current[selectedKey(s)] : null
      return (
        !!r &&
        point.x >= r.x &&
        point.x <= r.x + r.width &&
        point.y >= r.y &&
        point.y <= r.y + r.height
      )
    })
    let seq: number | null = null
    if (!inside) {
      seq = seqs.current.next++
      seqs.current.select.set(seq, false)
      seqs.current.dragAfter.add(seq)
      post(board, { type: 'brigade:hit', seq, ...point })
    }
    press.current = {
      board,
      x: e.clientX,
      y: e.clientY,
      seq,
      ready: inside,
      dragging: false,
      done: !inside,
    }
    // Moves outside the board, or the canvas, still come here.
    ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
    box.current?.focus({ preventScroll: true })
  }

  const cancelDrag = useCallback(() => {
    const p = press.current
    if (!p?.dragging) return false
    p.dragging = false
    p.ready = false
    setDragging(false)
    onDragRef.current?.('cancel', { x: 0, y: 0 })
    return true
  }, [])

  useEffect(() => {
    const delta = (e: PointerEvent, p: { x: number; y: number }) => ({
      x: (e.clientX - p.x) / viewRef.current.zoom,
      y: (e.clientY - p.y) / viewRef.current.zoom,
    })
    const move = (e: PointerEvent) => {
      const p = press.current
      if (!p?.ready || e.buttons === 0) return
      if (!p.dragging) {
        if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < 4) return
        p.dragging = true
        p.done = true
        setDragging(true)
        setHover(null)
        onDragRef.current?.('start', { x: 0, y: 0 })
      }
      onDragRef.current?.('move', delta(e, p))
    }
    const up = (e: PointerEvent) => {
      const p = press.current
      if (!p) return
      p.ready = false
      if (!p.dragging) return
      p.dragging = false
      setDragging(false)
      onDragRef.current?.(e.type === 'pointercancel' ? 'cancel' : 'end', delta(e, p))
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
  }, [])

  function onOverlayClick(e: React.MouseEvent, board: string) {
    if (modeRef.current === 'hand') return
    // Selected as the pointer went down, or dragged: done.
    const p = press.current
    press.current = null
    if (p?.board === board && p.done) return
    // A board showing its picture: brought close, where its page loads.
    if (!frames.current.has(board)) {
      const b = boardOf(board)
      if (b) fitTo({ x: b.x, y: b.y, width: b.width, height: b.frame })
      fitted.current = true
      setOpened(board)
      return
    }
    const seq = seqs.current.next++
    seqs.current.select.set(seq, e.shiftKey)
    post(board, { type: 'brigade:hit', seq, ...pagePoint(e) })
    box.current?.focus({ preventScroll: true })
  }

  function onKey(e: ReactKeyboardEvent) {
    if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return
    // Escape while dragging puts the selection back where it was.
    if (e.key === 'Escape' && cancelDrag()) {
      e.preventDefault()
      return
    }
    // Escape with boards selected: none.
    if (e.key === 'Escape' && boardSelRef.current.length) {
      e.preventDefault()
      setBoardSel([])
      return
    }
    // ⌫ deletes the selected boards, ⌘D duplicates them.
    if (boardSelRef.current.length && movable && (e.key === 'Backspace' || e.key === 'Delete')) {
      e.preventDefault()
      onDeleteBoards?.(boardSelRef.current)
      setBoardSel([])
      return
    }
    if (boardSelRef.current.length && movable && (e.metaKey || e.ctrlKey) && e.key === 'd') {
      e.preventDefault()
      onDuplicateBoards?.(boardSelRef.current)
      return
    }
    // The arrow keys move the selected boards by 10 px, ⇧ by 100; saved once they rest.
    const arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[
      e.key
    ]
    if (arrow && boardSelRef.current.length && movable && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault()
      const step = e.shiftKey ? 100 : 10
      const next = { ...placedRef.current }
      for (const b of layoutRef.current.boards)
        if (boardSelRef.current.includes(b.key))
          next[b.key] = { x: b.x + arrow[0]! * step, y: b.y + arrow[1]! * step }
      setPlaced(next)
      placedRef.current = next
      clearTimeout(nudged.current)
      nudged.current = setTimeout(() => {
        const at = placedRef.current
        onPlaceBoards?.(
          layoutRef.current.boards.map((b) => ({
            key: b.key,
            x: at[b.key]?.x ?? b.x,
            y: at[b.key]?.y ?? b.y,
          })),
        )
      }, 500)
      return
    }
    const mod = e.metaKey || e.ctrlKey
    if (e.shiftKey && e.code === 'Digit1') {
      e.preventDefault()
      fitAll()
    } else if (e.shiftKey && e.code === 'Digit2') {
      e.preventDefault()
      zoomToSelection()
    } else if (mod && e.code === 'Digit0') {
      e.preventDefault()
      zoomAt(size.width / 2, size.height / 2, 1 / viewRef.current.zoom)
    } else if (mod && (e.key === '=' || e.key === '+')) {
      e.preventDefault()
      zoomAt(size.width / 2, size.height / 2, 1.25)
    } else if (mod && e.key === '-') {
      e.preventDefault()
      zoomAt(size.width / 2, size.height / 2, 0.8)
    } else onKeyDown?.(e)
  }

  // -- Drawing ----------------------------------------------------------------

  const screen = (x: number, y: number) => ({
    left: view.x + x * view.zoom,
    top: view.y + y * view.zoom,
  })
  /** Boards whose picture could not be taken, at the version tried: not tried again. */
  const uncaptured = useRef(new Set<string>())
  // Live: the boards that fill most of the view, up to a few; a board kept small on screen shows its
  // picture once it has one; a selected one, or one being retyped or captured, stays live.
  const keep = [...selection.map((x) => x.board), ...(retyping ? [retyping.board] : []), ...pinned]
  const keepKey = keep.join(',')
  const live = useMemo(() => {
    const v = settled
    const margin = touch ? 0 : 0.25
    const mx = size.width * margin
    const my = size.height * margin
    const kept = new Set(keepKey ? keepKey.split(',') : [])
    // On a phone a board fitted to the view is narrower than PICTURE_BELOW, and still worth its page.
    const small = Math.min(PICTURE_BELOW, size.width / 2)
    const ranked = shownBoards.flatMap((b) => {
      const left = v.x + b.x * v.zoom
      const top = v.y + b.y * v.zoom
      const w = b.width * v.zoom
      const h = b.frame * v.zoom
      const across = Math.min(size.width + mx, left + w) - Math.max(-mx, left)
      const down = Math.min(size.height + my, top + h) - Math.max(-my, top)
      const inView = across > 0 && down > 0
      // A board opened alone is its page, however tall: the one to use.
      if (kept.has(b.key) || b.key === focused?.key) return [{ key: b.key, rank: Infinity }]
      // A tapped board stays live while it is in view.
      if (b.key === opened && inView) return [{ key: b.key, rank: Infinity }]
      if (!inView) return []
      // Too small to use: its picture, unless that is out of date.
      if (w < small && pictures[b.key] && !stale.current.has(b.key)) return []
      // Its picture could not be taken: last, so the others get theirs (and give back their place).
      if (uncaptured.current.has(`${b.key}:${shas.current.get(b.key) ?? ''}`))
        return [{ key: b.key, rank: (across * down) / 1e9 }]
      return [{ key: b.key, rank: across * down }]
    })
    return new Set(
      ranked
        .sort((x, y) => y.rank - x.rank)
        .slice(0, Math.max(kept.size + 1, touch ? LIVE_MAX_TOUCH : LIVE_MAX))
        .map((r) => r.key),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps -- checks: a picture went out of date
  }, [
    settled,
    touch,
    size.width,
    size.height,
    shownBoards,
    focused,
    pictures,
    keepKey,
    opened,
    checks,
  ])

  // A tapped board that left the view goes back to its picture when small.
  useEffect(() => {
    if (opened && !live.has(opened)) setOpened(null)
  }, [opened, live])

  // A live board whose page is ready and has no picture of this version: its picture is taken,
  // one board at a time, once the view holds still.
  const taking = useRef(false)
  useEffect(() => {
    if (taking.current) return
    const key = [...live].find(
      (k) =>
        ready[k] &&
        k !== retyping?.board &&
        !uncaptured.current.has(`${k}:${shas.current.get(k) ?? ''}`) &&
        (!pictures[k] || stale.current.has(k) || pictures[k].sha !== shas.current.get(k)),
    )
    if (!key) return
    const timer = setTimeout(async () => {
      const board = boardOf(key)
      if (!board || !frames.current.has(key)) return
      taking.current = true
      stale.current.delete(key)
      const sha = shas.current.get(key) ?? ''
      try {
        const [image] = await pinnedWhile(key, () =>
          captureBoard(key, {
            ratio: Math.min(1, PICTURE_WIDTH / board.width),
            maxHeight: board.frame,
          }),
        )
        if (image) {
          const url = URL.createObjectURL(blobOfDataUrl(image.data))
          const before = picturesRef.current[key]
          if (before) URL.revokeObjectURL(before.url)
          setPictures((all) => ({ ...all, [key]: { url, sha } }))
        } else uncaptured.current.add(`${key}:${sha}`)
      } catch {
        // No picture: the board stays live while it is in view, after the others.
        uncaptured.current.add(`${key}:${sha}`)
      } finally {
        taking.current = false
        recheck((n) => n + 1)
      }
    }, 600)
    return () => clearTimeout(timer)
  })
  useEffect(
    () => () => {
      for (const p of Object.values(picturesRef.current)) URL.revokeObjectURL(p.url)
    },
    [],
  )

  const onFrame = useCallback((key: string, frame: HTMLIFrameElement | null) => {
    if (frame) frames.current.set(key, frame)
    else {
      frames.current.delete(key)
      setReady((all) => (all[key] ? { ...all, [key]: false } : all))
    }
  }, [])
  const overlay = useRef({ onOverlayMove, onOverlayClick, onOverlayDown })
  overlay.current = { onOverlayMove, onOverlayClick, onOverlayDown }
  const onBoardMove = useCallback(
    (e: React.MouseEvent, key: string) => overlay.current.onOverlayMove(e, key),
    [],
  )
  const onBoardDown = useCallback(
    (e: React.PointerEvent, key: string) => overlay.current.onOverlayDown(e, key),
    [],
  )
  const onBoardClick = useCallback(
    (e: React.MouseEvent, key: string) => overlay.current.onOverlayClick(e, key),
    [],
  )
  const onBoardLeave = useCallback(
    (key: string) => setHover((h) => (h?.board === key ? null : h)),
    [],
  )
  const onDoubleClickRef = useRef(onDoubleClick)
  onDoubleClickRef.current = onDoubleClick
  const onBoardDoubleClick = useCallback((key: string) => {
    if (modeRef.current !== 'select') return
    const last = selectionRef.current.at(-1)
    if (last?.board === key) onDoubleClickRef.current?.(last)
  }, [])
  const outline = (board: string, r: Rect | null | undefined) => {
    // Only boards in sight: one opened alone puts the others away.
    const b = shownBoards.find((x) => x.key === board)
    if (!b || !r) return null
    const s = screen(b.x + r.x, b.y + r.y)
    // Within its board: a page scrolled away from it shows nothing.
    const top = Math.max(s.top, screen(b.x, b.y).top)
    const bottom = Math.min(s.top + r.height * view.zoom, screen(b.x, b.y + b.frame).top)
    if (bottom <= top) return null
    return { left: s.left, top, width: r.width * view.zoom, height: bottom - top }
  }

  return (
    <div
      ref={box}
      tabIndex={0}
      data-keyboard
      aria-label="Design canvas"
      onKeyDown={onKey}
      onPointerDown={(e) => {
        // Fingers: the touch handler, whatever they are on.
        if (e.pointerType === 'touch') return
        // Drag on the canvas itself, or with the middle button anywhere: pan.
        const own =
          e.target === e.currentTarget || (e.target as HTMLElement).dataset.world !== undefined
        const hand = mode === 'hand' && e.button === 0
        // Select: a drag on the canvas itself draws a marquee, as on a design tool's canvas.
        if (own && e.button === 0 && mode === 'select' && panning !== 'space' && !focused) {
          e.preventDefault()
          box.current?.focus({ preventScroll: true })
          startMarquee(e)
          return
        }
        if (panning === 'space' || hand || e.button === 1 || (own && e.button === 0)) {
          e.preventDefault()
          if (own && e.button === 0 && !hand && panning !== 'space' && selection.length)
            onSelect([])
          // preventDefault keeps focus where it was: the canvas takes it, for its keys (V, H, ⇧1).
          box.current?.focus({ preventScroll: true })
          setPanning((p) => p ?? 'drag')
          startDrag(e)
        }
      }}
      className={cn(
        'relative min-h-0 flex-1 overflow-hidden bg-muted/40 outline-none select-none',
        panning
          ? 'cursor-grabbing'
          : dragging
            ? 'cursor-move'
            : mode === 'hand'
              ? 'cursor-grab'
              : 'cursor-default',
        className,
      )}
      style={{ touchAction: 'none' }}
    >
      <div
        data-world
        className="absolute top-0 left-0 origin-top-left"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}
      >
        {shownBoards.map((b) => (
          <BoardView
            key={b.key}
            board={b}
            height={b.frame}
            live={live.has(b.key)}
            ready={Boolean(ready[b.key])}
            picture={pictures[b.key]?.url}
            reload={reloads[b.key] ?? 0}
            // In Hand too: the layer keeps the pages from taking the drag. In Play, over a board
            // showing its picture: a tap brings it close and makes it its page.
            select={
              (mode !== 'play' || !live.has(b.key)) &&
              !panning &&
              !(retyping && retyping.board === b.key)
            }
            onFrame={onFrame}
            onMove={onBoardMove}
            onDown={onBoardDown}
            onLeave={onBoardLeave}
            onClick={onBoardClick}
            onDoubleClick={onBoardDoubleClick}
          />
        ))}
      </div>

      {/* Above the world, in screen pixels. */}
      <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
        {!focused &&
          [...layout.titles, ...layout.sections].map((t) => {
            const s = screen(t.x, t.y)
            const group = layout.titles.includes(t)
            return (
              <div
                key={t.key}
                className={cn(
                  'absolute truncate font-semibold text-foreground',
                  group ? 'text-base' : 'text-sm',
                )}
                style={{
                  left: s.left,
                  top: s.top - (group ? 56 : 50),
                  maxWidth: Math.max(160, t.width * view.zoom),
                }}
              >
                {t.title}
              </div>
            )
          })}
        {!focused &&
          layout.boards
            .filter((b) => boardSel.includes(b.key))
            .map((b) => {
              const s = screen(b.x, b.y)
              return (
                <div
                  key={`sel-${b.key}`}
                  className="absolute rounded-[2px] border-2 border-primary"
                  style={{
                    left: s.left - 1,
                    top: s.top - 1,
                    width: b.width * view.zoom + 2,
                    height: b.frame * view.zoom + 2,
                  }}
                />
              )
            })}
        {marquee && (
          <div
            className="absolute border border-primary bg-primary/10"
            style={{
              left: screen(marquee.x, marquee.y).left,
              top: screen(marquee.x, marquee.y).top,
              width: marquee.width * view.zoom,
              height: marquee.height * view.zoom,
            }}
          />
        )}
        {moving?.guides.x.map((x) => (
          <div
            key={`gx-${x}`}
            className="absolute inset-y-0 w-px bg-rose-500"
            style={{ left: screen(x, 0).left }}
          />
        ))}
        {moving?.guides.y.map((y) => (
          <div
            key={`gy-${y}`}
            className="absolute inset-x-0 h-px bg-rose-500"
            style={{ top: screen(0, y).top }}
          />
        ))}
        {moving?.gaps
          .filter((g) => g.length > 0)
          .map((g, i) => {
            const s = screen(g.x, g.y)
            const length = g.length * view.zoom
            return (
              <div
                key={`gap-${i}`}
                className="absolute"
                style={
                  g.across
                    ? { left: s.left, top: s.top, width: length, height: 0 }
                    : { left: s.left, top: s.top, width: 0, height: length }
                }
              >
                <div
                  className={cn(
                    'absolute bg-rose-500',
                    g.across ? 'inset-x-0 top-0 h-px' : 'inset-y-0 left-0 w-px',
                  )}
                />
                <span className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-sm bg-rose-500 px-1 text-[0.625rem] leading-4 font-medium text-white tabular-nums">
                  {Math.round(g.length)}
                </span>
              </div>
            )
          })}
        {(mode === 'select' || mode === 'comment') &&
          !dragging &&
          hover &&
          !selection.some((s) => s.board === hover.board && s.h === hover.element.h) && (
            <Outline box={outline(hover.board, hover.element.rect)} kind="hover" />
          )}
        {selection.map((s) => (
          <Outline
            key={selectedKey(s)}
            box={outline(s.board, rects[selectedKey(s)])}
            kind="selected"
          />
        ))}
      </div>

      {/* Each board's title, as wide as the board on screen: titles never run into each other. */}
      {!focused && (
        <div className="pointer-events-none absolute inset-0 overflow-hidden">
          {layout.boards.map((b) => {
            const s = screen(b.x, b.y)
            const width = b.width * view.zoom
            if (width < TITLE_NONE) return null
            const title = b.title ?? b.file.replace(/\.html$/, '')
            const shown = width < TITLE_SHORT ? (boardNumber(title) ?? title) : title
            const selected = selection.some((x) => x.board === b.key)
            return (
              <div
                key={b.key}
                className="group/title pointer-events-auto absolute flex h-5 items-center gap-1 text-xs text-muted-foreground"
                style={{ left: s.left, top: s.top - 22, width }}
              >
                {renaming === b.key ? (
                  <input
                    aria-label="Screen name"
                    defaultValue={b.title ?? ''}
                    autoFocus
                    onFocus={(e) => e.currentTarget.select()}
                    onPointerDown={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      e.stopPropagation()
                      if (e.key === 'Escape') {
                        e.preventDefault()
                        cancelRename.current = true
                        e.currentTarget.blur()
                      }
                      if (e.key === 'Enter') e.currentTarget.blur()
                    }}
                    // Leaving the field keeps the name, once; Escape leaves it as it was.
                    onBlur={(e) => {
                      if (!cancelRename.current)
                        onRenameBoard?.(b.key, e.currentTarget.value.trim())
                      cancelRename.current = false
                      setRenaming(null)
                      box.current?.focus({ preventScroll: true })
                    }}
                    className="h-5 min-w-0 flex-1 rounded-sm border border-primary bg-background px-1 text-xs text-foreground outline-none"
                  />
                ) : (
                  <button
                    type="button"
                    aria-label={`${title}: click to select${movable ? ', drag to move' : ''}${onRenameBoard ? ', double-click to rename' : ''}, Enter to open it alone`}
                    className={cn(
                      'min-w-0 truncate rounded-sm text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
                      (selected || boardSel.includes(b.key)) && 'text-primary',
                      movable && mode === 'select' && 'cursor-move',
                    )}
                    onPointerDown={(e) => mode !== 'play' && startMove(e, b.key)}
                    onDoubleClick={() =>
                      onRenameBoard && movable ? setRenaming(b.key) : onOpenBoard?.(b.key)
                    }
                    onKeyDown={(e) => e.key === 'Enter' && onOpenBoard?.(b.key)}
                  >
                    {shown}
                    {scrolling[b.key] && width >= TITLE_ACTIONS && ' · scrolls'}
                  </button>
                )}
                {boardActions && width >= TITLE_ACTIONS && (
                  <span className="ml-auto flex shrink-0 items-center opacity-0 transition-opacity group-focus-within/title:opacity-100 group-hover/title:opacity-100">
                    {boardActions(b)}
                  </span>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* The handles of the one board selected, to resize it, and its size while they move. */}
      {!focused &&
        movable &&
        mode === 'select' &&
        boardSel.length === 1 &&
        onResizeBoard &&
        (() => {
          const b = layout.boards.find((x) => x.key === boardSel[0])
          if (!b) return null
          const s = screen(b.x, b.y)
          const w = b.width * view.zoom
          const h = b.frame * view.zoom
          // Each handle: a square to see, in a larger area to catch the pointer.
          const corner = (
            label: string,
            left: number,
            top: number,
            edges: { left?: boolean; right?: boolean; top?: boolean; bottom?: boolean },
            cursor: string,
          ) => (
            <div
              aria-label={label}
              className={cn(
                'pointer-events-auto absolute flex size-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center',
                cursor,
              )}
              style={{ left, top }}
              onPointerDown={(e) => startResize(e, b.key, edges)}
            >
              <span className="size-2.5 rounded-[2px] border-2 border-primary bg-background" />
            </div>
          )
          return (
            <div className="pointer-events-none absolute inset-0 overflow-hidden">
              <div
                aria-label="Resize from the left"
                className="pointer-events-auto absolute w-2 -translate-x-1/2 cursor-ew-resize"
                style={{ left: s.left, top: s.top, height: h }}
                onPointerDown={(e) => startResize(e, b.key, { left: true })}
              />
              <div
                aria-label="Resize the width"
                className="pointer-events-auto absolute w-2 -translate-x-1/2 cursor-ew-resize"
                style={{ left: s.left + w, top: s.top, height: h }}
                onPointerDown={(e) => startResize(e, b.key, { right: true })}
              />
              <div
                aria-label="Resize from the top"
                className="pointer-events-auto absolute h-2 -translate-y-1/2 cursor-ns-resize"
                style={{ left: s.left, top: s.top, width: w }}
                onPointerDown={(e) => startResize(e, b.key, { top: true })}
              />
              <div
                aria-label="Resize the height"
                className="pointer-events-auto absolute h-2 -translate-y-1/2 cursor-ns-resize"
                style={{ left: s.left, top: s.top + h, width: w }}
                onPointerDown={(e) => startResize(e, b.key, { bottom: true })}
              />
              {corner(
                'Resize',
                s.left + w,
                s.top + h,
                { right: true, bottom: true },
                'cursor-nwse-resize',
              )}
              {corner(
                'Resize from the top left',
                s.left,
                s.top,
                { left: true, top: true },
                'cursor-nwse-resize',
              )}
              {corner(
                'Resize from the top right',
                s.left + w,
                s.top,
                { right: true, top: true },
                'cursor-nesw-resize',
              )}
              {corner(
                'Resize from the bottom left',
                s.left,
                s.top + h,
                { left: true, bottom: true },
                'cursor-nesw-resize',
              )}
              {sized[b.key] && (
                <span
                  className="absolute -translate-x-1/2 rounded-sm bg-primary px-1.5 text-[0.6875rem] leading-5 font-medium text-primary-foreground tabular-nums"
                  style={{ left: s.left + w / 2, top: s.top + h + 8 }}
                >
                  {Math.round(b.width)} × {Math.round(b.frame)}
                </span>
              )}
            </div>
          )
        })()}

      {/* While panning, nothing below takes the pointer. */}
      {panning && <div className="absolute inset-0 cursor-grabbing" />}

      {/* Comments: their pins, and the bubble of the one open. They take the pointer. */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        {!panning &&
          pins?.map((p) => (
            <Pin
              key={p.key}
              box={outline(p.board, p.rect)}
              n={p.n}
              open={p.open}
              onOpen={onPin ? () => onPin(p.key) : undefined}
            />
          ))}
        {above?.(outline, size)}
      </div>

      {changes && (
        <ChangesNote
          changes={changes}
          title={(key) => {
            const b = layout.boards.find((x) => x.key === key)
            return b ? (b.title ?? b.file) : undefined
          }}
          onShow={(keys) => {
            setChanges(undefined)
            const found = layout.boards.filter((b) => keys.includes(b.key))
            if (!found.length) return
            if (focused || found.length === 1) return onOpenBoard?.(found[0]!.key)
            fitted.current = true
            fitTo(
              bounds(
                found.map((b) => ({ x: b.x, y: b.y - 28, width: b.width, height: b.frame + 28 })),
              ),
            )
          }}
          onClose={() => setChanges(undefined)}
        />
      )}

      <div className="pointer-events-none absolute right-3 bottom-3 flex flex-col items-end gap-2">
        {size.width >= 420 && (
          <Minimap
            boards={shownBoards}
            view={view}
            size={size}
            onMove={(x, y) => {
              fitted.current = true
              setView((v) => ({
                ...v,
                x: size.width / 2 - x * v.zoom,
                y: size.height / 2 - y * v.zoom,
              }))
            }}
          />
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`Zoom, ${Math.round(view.zoom * 100)}%`}
              className="pointer-events-auto flex h-7 items-center gap-0.5 rounded-md border bg-background/95 px-2 text-xs text-muted-foreground tabular-nums shadow-sm hover:text-foreground"
            >
              {Math.round(view.zoom * 100)}%
              <ChevronDown aria-hidden className="size-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="top" className="w-56">
            <DropdownMenuItem onSelect={() => zoomAt(size.width / 2, size.height / 2, 1.25)}>
              Zoom in
              <DropdownMenuShortcut>⌘+</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => zoomAt(size.width / 2, size.height / 2, 0.8)}>
              Zoom out
              <DropdownMenuShortcut>⌘−</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {[0.5, 1, 2].map((z) => (
              <DropdownMenuItem
                key={z}
                onSelect={() => zoomAt(size.width / 2, size.height / 2, z / viewRef.current.zoom)}
              >
                Zoom to {z * 100}%{z === 1 && <DropdownMenuShortcut>⌘0</DropdownMenuShortcut>}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => fitAll()}>
              {focused ? 'Fit the screen' : 'Fit everything'}
              <DropdownMenuShortcut>⇧1</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem disabled={selection.length === 0} onSelect={() => zoomToSelection()}>
              Zoom to the selection
              <DropdownMenuShortcut>⇧2</DropdownMenuShortcut>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}

/** A board's number, when its title starts with one ("8b · Share" → "8b"). */
export function boardNumber(title: string) {
  return /^\s*(\d{1,3}[a-z]?)\b/i.exec(title)?.[1]
}

/** Where the view is among the boards, once part of them is out of it: click or drag to move it. */
function Minimap({
  boards,
  view,
  size,
  onMove,
}: {
  boards: { x: number; y: number; width: number; frame: number }[]
  view: { x: number; y: number; zoom: number }
  size: { width: number; height: number }
  onMove: (x: number, y: number) => void
}) {
  if (boards.length === 0 || !size.width) return null
  const left = Math.min(...boards.map((b) => b.x))
  const top = Math.min(...boards.map((b) => b.y))
  const right = Math.max(...boards.map((b) => b.x + b.width))
  const bottom = Math.max(...boards.map((b) => b.y + b.frame))
  // What the view shows, in the world.
  const seen = {
    x: -view.x / view.zoom,
    y: -view.y / view.zoom,
    width: size.width / view.zoom,
    height: size.height / view.zoom,
  }
  const slack = 0.02 * Math.max(right - left, bottom - top)
  const all =
    seen.x <= left + slack &&
    seen.y <= top + slack &&
    seen.x + seen.width >= right - slack &&
    seen.y + seen.height >= bottom - slack
  if (all) return null
  const box = { width: 160, height: 104 }
  const k = Math.min(box.width / (right - left), box.height / (bottom - top))
  const w = (right - left) * k
  const h = (bottom - top) * k
  const toWorld = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    return { x: left + (e.clientX - r.left) / k, y: top + (e.clientY - r.top) / k }
  }
  const clip = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))
  return (
    <div
      role="presentation"
      className="pointer-events-auto relative cursor-pointer overflow-hidden rounded-md border bg-background/95 shadow-sm"
      style={{ width: w + 8, height: h + 8, padding: 4 }}
    >
      <div
        className="relative"
        style={{ width: w, height: h }}
        onPointerDown={(e) => {
          e.stopPropagation()
          e.currentTarget.setPointerCapture(e.pointerId)
          const p = toWorld(e)
          onMove(p.x, p.y)
        }}
        onPointerMove={(e) => {
          if (e.buttons !== 1) return
          const p = toWorld(e)
          onMove(p.x, p.y)
        }}
      >
        {boards.map((b, i) => (
          <div
            key={i}
            className="absolute rounded-[1px] bg-muted-foreground/25"
            style={{
              left: (b.x - left) * k,
              top: (b.y - top) * k,
              width: Math.max(1, b.width * k),
              height: Math.max(1, b.frame * k),
            }}
          />
        ))}
        <div
          className="absolute rounded-[2px] border border-primary bg-primary/10"
          style={{
            left: clip((seen.x - left) * k, 0, w),
            top: clip((seen.y - top) * k, 0, h),
            width: clip((seen.x + seen.width - left) * k, 0, w) - clip((seen.x - left) * k, 0, w),
            height: clip((seen.y + seen.height - top) * k, 0, h) - clip((seen.y - top) * k, 0, h),
          }}
        />
      </div>
    </div>
  )
}

/** Boards someone else added or changed, out of view: what, and a way to see them. */
function ChangesNote({
  changes,
  title,
  onShow,
  onClose,
}: {
  changes: { added: string[]; changed: string[] }
  title: (key: string) => string | undefined
  onShow: (keys: string[]) => void
  onClose: () => void
}) {
  const keys = [...changes.added, ...changes.changed]
  const first = title(keys[0]!)
  const text =
    keys.length === 1 && first
      ? `${changes.added.length ? 'New' : 'Updated'}: ${first}`
      : changes.added.length && changes.changed.length
        ? `${changes.added.length} new, ${changes.changed.length} updated`
        : changes.added.length
          ? `${changes.added.length} new screens`
          : `${changes.changed.length} screens updated`
  return (
    <div
      role="status"
      className="absolute top-2 left-1/2 z-10 flex max-w-[70%] -translate-x-1/2 items-center gap-1 rounded-full border bg-background py-0.5 pr-0.5 pl-3 text-xs shadow-sm"
    >
      <span className="min-w-0 truncate">{text}</span>
      <button
        type="button"
        className="shrink-0 rounded-full px-2 py-1 font-medium text-primary hover:bg-accent"
        onClick={() => onShow(keys)}
      >
        Show
      </button>
      <button
        type="button"
        aria-label="Dismiss"
        className="shrink-0 rounded-full p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={onClose}
      >
        <X aria-hidden className="size-3" />
      </button>
    </div>
  )
}

function Outline({
  box,
  kind,
}: {
  box: { left: number; top: number; width: number; height: number } | null
  kind: 'hover' | 'selected'
}) {
  if (!box) return null
  return (
    <div
      className={cn(
        'absolute rounded-[2px]',
        kind === 'selected' ? 'border-2 border-primary' : 'border border-primary/70',
      )}
      style={{ left: box.left - 1, top: box.top - 1, width: box.width + 2, height: box.height + 2 }}
    />
  )
}

/** A comment waiting in the composer, by its number there, at its element's top-left corner. */
function Pin({
  box,
  n,
  open = false,
  onOpen,
}: {
  box: { left: number; top: number; width: number; height: number } | null
  n: number
  open?: boolean | undefined
  onOpen?: (() => void) | undefined
}) {
  if (!box) return null
  // A bubble whose tail points at the element's top-left corner.
  return (
    <button
      type="button"
      aria-label={`Comment ${n}`}
      tabIndex={onOpen ? 0 : -1}
      onClick={onOpen}
      onPointerDown={(e) => e.stopPropagation()}
      className={cn(
        'pointer-events-auto absolute flex size-6 -translate-y-full items-center justify-center rounded-full rounded-bl-[3px] bg-primary text-[0.6875rem] font-semibold text-primary-foreground tabular-nums shadow-md ring-2 ring-background transition-transform hover:scale-110',
        open && 'scale-110 ring-primary/40',
      )}
      style={{ left: box.left, top: box.top }}
    >
      {n}
    </button>
  )
}

/**
 * One board: its page in a frame while it is live, else the picture of it; the picture stays over
 * the frame until the page is ready. The clear layer over it takes the pointer in Select.
 */
const BoardView = memo(function BoardView({
  board,
  height,
  live,
  ready,
  picture,
  reload,
  select,
  onFrame,
  onMove,
  onDown,
  onLeave,
  onClick,
  onDoubleClick,
}: {
  board: CanvasBoard
  height: number
  live: boolean
  ready: boolean
  picture: string | undefined
  reload: number
  select: boolean
  onFrame: (key: string, frame: HTMLIFrameElement | null) => void
  onMove: (e: React.MouseEvent, board: string) => void
  onDown: (e: React.PointerEvent, board: string) => void
  onLeave: (board: string) => void
  onClick: (e: React.MouseEvent, board: string) => void
  onDoubleClick: (board: string) => void
}) {
  const key = board.key
  const frameRef = useCallback(
    (frame: HTMLIFrameElement | null) => onFrame(key, frame),
    [onFrame, key],
  )
  return (
    <div
      data-board={key}
      className="absolute bg-white shadow-sm ring-1 ring-black/10"
      style={{ left: board.x, top: board.y, width: board.width, height }}
    >
      {live && (
        <iframe
          key={`${board.src}#${reload}`}
          ref={frameRef}
          title={board.title ?? board.file}
          src={board.src}
          // Its own site already; the sandbox keeps it from the top window and from forms that navigate it.
          sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"
          referrerPolicy="no-referrer"
          className="block size-full border-0"
        />
      )}
      {picture && !(live && ready) && (
        // eslint-disable-next-line @next/next/no-img-element -- a blob: URL made here
        <img
          src={picture}
          alt=""
          draggable={false}
          className="pointer-events-none absolute inset-0 size-full object-cover object-top"
        />
      )}
      {select && (
        <div
          data-board={key}
          // The canvas's cursor: an arrow in Select, a hand in Hand.
          className="absolute inset-0"
          onMouseMove={(e) => onMove(e, key)}
          onPointerDown={(e) => onDown(e, key)}
          onMouseLeave={() => onLeave(key)}
          onClick={(e) => onClick(e, key)}
          onDoubleClick={() => onDoubleClick(key)}
        />
      )}
    </div>
  )
})

export const DesignCanvas = DesignCanvasInner
