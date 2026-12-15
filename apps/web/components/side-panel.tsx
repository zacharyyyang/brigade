'use client'
// The panel beside a page: a document, a file a thread mentions, a teammate's
// computer. Fixed to the right on wide screens (the page makes room for it,
// see globals.css), a sheet from the bottom on narrow ones, and the whole
// screen on a phone: the page behind holds still, so a glimpse of it is no
// use. Its width is one --desktop-w for all of them: drag the left edge to
// change it, double-click to reset; remembered in this browser. Escape closes it. Panels open together
// share the right edge: the last one opened, or brought forward, is on top.
// PanelExpandButton in its header lays it over the whole window and back; not
// on a phone, where it already is. A document stops at the sidebar instead, so
// the sidebar still shows (besideSidebar); between a phone and a wide screen,
// where a sheet from the bottom would leave little of either, it always lies so.
import { Maximize2, Minimize2 } from 'lucide-react'
import { usePathname } from 'next/navigation'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from 'react'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/ui/tooltip'
import { useMediaQuery } from '@/lib/use-media-query'
import { cn } from '@/lib/utils'

const WIDTH_KEY = 'brigade:panel-width'
/** Narrowest panel, and the least the page beside it keeps. */
const MIN_PANEL = 360
const MIN_PAGE = 420

function maxWidth() {
  const page = document.querySelector('[data-slot="sidebar-inset"]')?.getBoundingClientRect()
  return Math.max(MIN_PANEL, (page?.width ?? window.innerWidth) - MIN_PAGE)
}

function setWidth(px: number | null, max = maxWidth()) {
  const root = document.documentElement.style
  if (px === null) {
    root.removeProperty('--desktop-w')
    try {
      localStorage.removeItem(WIDTH_KEY)
    } catch {}
    return
  }
  const width = Math.round(Math.min(max, Math.max(MIN_PANEL, px)))
  root.setProperty('--desktop-w', `${width}px`)
  return width
}

function saveWidth(width: number | undefined) {
  if (width === undefined) return
  try {
    localStorage.setItem(WIDTH_KEY, String(width))
  } catch {}
}

/** The width chosen earlier in this browser, if any. */
function useSavedWidth() {
  useEffect(() => {
    let saved: number | undefined
    try {
      saved = Number(localStorage.getItem(WIDTH_KEY)) || undefined
    } catch {}
    if (saved) saveWidth(setWidth(saved))
  }, [])
}

/**
 * The panel's left edge: drag to resize, arrow keys too, double-click to
 * reset. Inside a positioned panel, on wide screens only.
 */
export function PanelResizeHandle() {
  useSavedWidth()
  const panel = useRef<HTMLDivElement>(null)

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget
    handle.setPointerCapture(e.pointerId)
    document.body.classList.add('select-none', 'cursor-col-resize')
    // Measured once: reading the layout on each move, right after the last
    // move changed the width, forced a whole-page layout per pointer event.
    const max = maxWidth()
    let x = e.clientX
    let frame = 0
    let width: number | undefined
    // At most one width per frame, however often the pointer reports.
    const move = (m: PointerEvent) => {
      x = m.clientX
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0
          width = setWidth(window.innerWidth - x, max)
        })
    }
    const up = () => {
      if (frame) {
        cancelAnimationFrame(frame)
        frame = 0
        width = setWidth(window.innerWidth - x, max)
      }
      saveWidth(width)
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      handle.removeEventListener('pointercancel', up)
      document.body.classList.remove('select-none', 'cursor-col-resize')
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
    handle.addEventListener('pointercancel', up)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const current = panel.current?.parentElement?.getBoundingClientRect().width ?? MIN_PANEL
    saveWidth(setWidth(current + (e.key === 'ArrowLeft' ? 32 : -32)))
  }

  return (
    <Hint side="left" label="Drag to resize, double-click to reset">
      <div
        ref={panel}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        tabIndex={0}
        onPointerDown={onPointerDown}
        onDoubleClick={() => setWidth(null)}
        onKeyDown={onKeyDown}
        className="group absolute inset-y-0 -left-1.5 z-20 hidden w-3 cursor-col-resize touch-none outline-none xl:block"
      >
        <span
          aria-hidden
          className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent transition-colors group-hover:bg-primary/60 group-focus-visible:bg-primary group-active:bg-primary"
        />
      </div>
    </Hint>
  )
}

/** The panels beside the page, bottom to top. */
let stack: string[] = []
const listeners = new Set<() => void>()
function setStack(next: string[]) {
  stack = next
  for (const listener of listeners) listener()
}
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}
const readStack = () => stack
const NO_PANELS: string[] = []

/** Brings an open panel in front of the others; opening one already does. */
export function raisePanel(name: string) {
  if (stack.includes(name) && stack.at(-1) !== name)
    setStack([...stack.filter((p) => p !== name), name])
}

/** Whether the panel is open and on top. */
export function panelInFront(name: string) {
  return stack.at(-1) === name
}

/** The same, kept up to date. */
export function usePanelInFront(name: string) {
  return useSyncExternalStore(subscribe, readStack, () => NO_PANELS).at(-1) === name
}

/**
 * A panel's place in the stack while it is open (`stacked`): its z-index, from
 * --panel-z beside the page and --sheet-z as a sheet on narrow screens, and
 * whether it is on top. It comes in front as it opens, and each time `raiseKey`
 * changes.
 */
export function usePanelStack(stacked = true, name?: string, raiseKey?: unknown) {
  const generated = useId()
  const id = name ?? generated
  useEffect(() => {
    if (!stacked) return
    setStack([...stack.filter((p) => p !== id), id])
    return () => setStack(stack.filter((p) => p !== id))
  }, [stacked, id])
  useEffect(() => {
    if (stacked) raisePanel(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raiseKey])
  const order = useSyncExternalStore(subscribe, readStack, () => NO_PANELS)
  const rank = Math.min(Math.max(order.indexOf(id), 0), 8)
  return {
    front: stacked && order.at(-1) === id,
    style: { '--panel-z': 10 + rank, '--sheet-z': 40 + rank } as CSSProperties,
  }
}

/** Menus, popovers and dialogs that take Escape first: the editor's, the dashboard's. */
export const OPEN_LAYER =
  '.bn-suggestion-menu, .bn-grid-suggestion-menu, .bn-panel, .bn-menu-dropdown, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'

export const editable = (el: Element) =>
  el instanceof HTMLInputElement ||
  el instanceof HTMLTextAreaElement ||
  el instanceof HTMLSelectElement ||
  (el instanceof HTMLElement && el.isContentEditable)

/**
 * Escape closes the panel, unless something open takes it (a menu in the
 * editor, a dialog), the person is typing elsewhere on the page, or what has
 * focus takes every key itself (`data-keyboard`: a remote desktop, a terminal).
 */
export function useEscapeToClose(
  panel: RefObject<HTMLElement | null>,
  onClose?: () => void,
  /**
   * Last in line: only once no panel took it (they go first), and never while typing,
   * in it or not. For a view whose Escape leaves it, not one that closes beside a page.
   */
  last = false,
) {
  useEffect(() => {
    if (!onClose) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return
      if (document.querySelector(OPEN_LAYER)) return
      const focus = document.activeElement
      if (focus && (last || !panel.current?.contains(focus)) && editable(focus)) return
      if (focus?.closest('[data-keyboard]')) return
      // Before the editor's own Escape, which only takes focus out of it.
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
    // Panels listen as the key goes down to the page; the last one as it comes back up.
    window.addEventListener('keydown', onKeyDown, !last)
    return () => window.removeEventListener('keydown', onKeyDown, !last)
  }, [panel, onClose, last])
}

/** The tabs of the panel beside a thread (components/side-tabs.tsx): SidePanel puts them first. */
const SideTabsContext = createContext<ReactNode>(null)

/** Panels inside take the bar as their first row, and leave out their own expand and close. */
export function SideTabsSlot({ bar, children }: { bar: ReactNode; children: ReactNode }) {
  return <SideTabsContext.Provider value={bar}>{children}</SideTabsContext.Provider>
}

/** Inside a thread's tabs: the panel's own expand and close are the bar's. */
export const useInSideTabs = () => useContext(SideTabsContext) !== null

/**
 * A thread's panel kept while another thread shows (components/kept-previews.tsx): every
 * panel inside stays in the page, hidden, as it was left.
 */
const AwayContext = createContext(false)

export function SideAway({ away, children }: { away: boolean; children: ReactNode }) {
  // Inside a panel away, all of it is.
  const outer = useContext(AwayContext)
  return <AwayContext.Provider value={away || outer}>{children}</AwayContext.Provider>
}

/** Its thread is away: kept, not shown. */
export const useSideAway = () => useContext(AwayContext)

/** The bar of tabs, for a panel that is not a SidePanel (the thread's details). */
export function SideTabsBarSlot() {
  const bar = useContext(SideTabsContext)
  // What is inside the bar is not a panel in the tabs: its expand shows.
  return bar ? <SideTabsContext.Provider value={null}>{bar}</SideTabsContext.Provider> : null
}

/** A panel laid over the whole window, and the way to toggle it; none outside a SidePanel. */
const FullContext = createContext<{ full: boolean; setFull: (full: boolean) => void } | null>(null)

/** Over the whole window, above the sidebar and the other panels; the same element, so what it shows keeps its state. */
const FULL =
  'inset-0 z-50 h-auto rounded-none border-0 xl:inset-0 xl:left-0 xl:z-50 xl:w-auto xl:border-l-0'

/** Whether the panel around it is laid over the whole window (PanelExpandButton). */
export const usePanelFull = () => useContext(FullContext)?.full ?? false

/** Lays the panel around it back beside the page, when it is laid over the whole window. */
export function useLeaveFull() {
  const context = useContext(FullContext)
  return useCallback(() => context?.setFull(false), [context])
}

/** For a panel's header: lays it over the whole window, and back. Escape brings it back too. */
export function PanelExpandButton({
  className,
  inBar,
}: { className?: string; /** The tabs' own, which shows in them. */ inBar?: boolean } = {}) {
  const context = useContext(FullContext)
  const tabbed = useInSideTabs()
  if (!context || (tabbed && !inBar)) return null
  const { full, setFull } = context
  const label = full ? 'Back to the panel' : 'Expand'
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      tooltip={label}
      aria-label={label}
      className={cn('max-md:hidden', className)}
      onClick={() => setFull(!full)}
    >
      {full ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
    </Button>
  )
}

/** Panels laid over the window, by the key they remember it under: for this tab only. */
const fullListeners = new Set<() => void>()
function subscribeFull(listener: () => void) {
  fullListeners.add(listener)
  return () => void fullListeners.delete(listener)
}
function readFull(key: string) {
  try {
    return sessionStorage.getItem(key) === '1'
  } catch {
    return false
  }
}
function writeFull(key: string, full: boolean) {
  try {
    if (full) sessionStorage.setItem(key, '1')
    else sessionStorage.removeItem(key)
  } catch {}
  for (const listener of fullListeners) listener()
}

/**
 * Where the page beside the sidebar starts, in pixels from the window's left, while `on`:
 * kept up to date as the sidebar folds, unfolds or the window is resized.
 */
function usePageLeft(on: boolean) {
  const [left, setLeft] = useState<number>()
  useEffect(() => {
    if (!on) return setLeft(undefined)
    const page = document.querySelector('[data-slot="sidebar-inset"]')
    if (!page) return
    const measure = () => setLeft(Math.max(0, Math.round(page.getBoundingClientRect().left)))
    measure()
    // Folding the sidebar animates its width: the page's left edge moves, not its size alone.
    const sidebar = document.querySelector('[data-slot="sidebar-gap"]')
    const observer = new ResizeObserver(measure)
    observer.observe(page)
    if (sidebar) observer.observe(sidebar)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [on])
  return left
}

/**
 * A panel beside the page. Put a header row and a scrolling body inside.
 * Expanded, the same panel takes the page's place instead: in the page's flow,
 * its full width and the window's height, with nothing beside it to resize.
 */
export function SidePanel({
  className,
  children,
  onClose,
  expanded = false,
  name,
  raiseKey,
  rememberFull,
  hidden: hiddenHere = false,
  besideSidebar = false,
  onPageChange,
  style,
  ...props
}: ComponentProps<'aside'> & {
  children: ReactNode
  /** Escape calls it, while it is on top. */
  onClose?: () => void
  expanded?: boolean
  /** For raisePanel. */
  name?: string
  /** Changes each time what it shows does: it comes in front again. */
  raiseKey?: unknown
  /**
   * Opens laid over the window again when it was so as it closed: remembered under
   * this key for the browser tab (the preview, per thread). Without it, it opens as a panel.
   */
  rememberFull?: string
  /**
   * Kept but not shown (a thread's preview while another thread shows): out of the stack and
   * of the page's layout, and what it shows keeps its state. Shown again, it comes in front.
   */
  hidden?: boolean
  /**
   * Laid over the page only, not the whole window: the sidebar still shows beside it. Going
   * to another page, from the sidebar or elsewhere, brings it back to the panel, so that page
   * shows. Between a phone and a wide screen it is always laid so, with no panel to go back
   * to: going to another page calls onPageChange (the document panel minimizes), as on a phone.
   */
  besideSidebar?: boolean
  /** With besideSidebar: another page shows while it covers the page (below wide screens). */
  onPageChange?: () => void
}) {
  const panel = useRef<HTMLElement>(null)
  const away = useSideAway()
  const hidden = hiddenHere || away
  const stack = usePanelStack(!expanded && !hidden, name, raiseKey)
  const [own, setOwn] = useState(false)
  const remembered = useSyncExternalStore(
    subscribeFull,
    () => (rememberFull ? readFull(rememberFull) : false),
    () => false,
  )
  const full = rememberFull ? remembered : own
  const setFull = useCallback(
    (next: boolean) => (rememberFull ? writeFull(rememberFull, next) : setOwn(next)),
    [rememberFull],
  )
  // Between a phone and a wide screen: no room beside the page, and a sheet hides most of it.
  const medium = useMediaQuery('(min-width: 768px) and (max-width: 1279.98px)', false)
  const wide = useMediaQuery('(min-width: 1280px)')
  const overPage = besideSidebar && medium && !expanded
  const over = (full && !expanded) || overPage
  const back = useCallback(() => setFull(false), [setFull])
  const pageLeft = usePageLeft(over && besideSidebar)
  const pathname = usePathname()
  const shownAt = useRef(pathname)
  const latest = useRef({ covers: !wide && !hidden, onPageChange })
  latest.current = { covers: !wide && !hidden, onPageChange }
  useEffect(() => {
    if (shownAt.current === pathname) return
    shownAt.current = pathname
    if (!besideSidebar) return
    setFull(false)
    if (latest.current.covers) latest.current.onPageChange?.()
  }, [pathname, besideSidebar, setFull])
  // Another panel brought in front: it goes back, so it does not hide that one.
  // Only once it was in front: as it opens, it is not yet.
  const wasFront = useRef(false)
  useEffect(() => {
    if (wasFront.current && !stack.front && !hidden) setFull(false)
    wasFront.current = stack.front
  }, [stack.front, hidden, setFull])
  // Laid over the window, Escape brings it back to the panel first.
  useEscapeToClose(panel, stack.front ? (over && !overPage ? back : onClose) : undefined)
  return (
    // Laid over the page for good, it has no panel to go back to: no Expand.
    <FullContext.Provider value={expanded || overPage ? null : { full, setFull }}>
      <aside
        ref={panel}
        // The page makes room for it only while it shows (globals.css).
        data-desktop-panel={expanded || hidden ? undefined : ''}
        data-expanded={expanded || undefined}
        // Over the whole window: on macOS its first row makes room for the traffic lights (globals.css).
        data-over-window={(over && !besideSidebar) || undefined}
        className={cn(
          expanded
            ? 'relative flex h-svh min-w-0 flex-col overflow-hidden bg-background'
            : [
                'fixed inset-x-0 bottom-0 z-(--sheet-z) flex h-[70vh] flex-col overflow-hidden rounded-t-xl border-t bg-card shadow-lg',
                'max-md:top-0 max-md:h-auto max-md:rounded-none max-md:border-t-0',
                'xl:inset-y-0 xl:right-0 xl:left-auto xl:z-(--panel-z) xl:h-auto xl:w-(--desktop-w) xl:overflow-visible xl:rounded-none xl:border-t-0 xl:border-l xl:shadow-none',
              ],
          over && FULL,
          className,
          hidden && 'hidden',
        )}
        style={
          expanded
            ? style
            : {
                ...stack.style,
                ...(pageLeft !== undefined && { left: pageLeft }),
                ...style,
              }
        }
        {...props}
      >
        {!expanded && !over && <PanelResizeHandle />}
        <SideTabsBarSlot />
        {children}
      </aside>
    </FullContext.Provider>
  )
}
