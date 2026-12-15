'use client'
// The tabs of the panel beside a thread: what it has open there (its preview, its device, a
// browser page, its changes, a file…), one shown at a time, and + to open another. The bar sits
// at the top of whichever panel shows (SidePanel renders it from SideTabsSlot), so every panel
// beside a thread shares one row of tabs, its expand and its close; each keeps its own toolbar
// below it. A tab whose surface cannot work here (the browser outside Brigade.app, a device on a
// cloud computer) is never offered.
import {
  AppWindow,
  FileDiff,
  Files,
  Globe,
  Info,
  MessagesSquare,
  Monitor,
  PanelRight,
  Plus,
  Smartphone,
  SquareTerminal,
  X,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useRef, useState, type ComponentType, type SVGProps } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { PanelExpandButton, useSideAway } from '@/components/side-panel'
import { cn } from '@/lib/utils'

/** What a tab can show. A file tab is one of the thread's files, a design or an app. */
export type SurfaceKind =
  | 'preview'
  | 'browser'
  | 'device'
  | 'changes'
  | 'files'
  | 'terminal'
  | 'computer'
  | 'details'
  | 'side-chat'

/** In the + menu's order, with the letter that opens each while the menu is open. */
export const SURFACES: {
  kind: SurfaceKind
  label: string
  icon: LucideIcon
  key: string
}[] = [
  { kind: 'preview', label: 'Preview', icon: AppWindow, key: 'P' },
  { kind: 'browser', label: 'Browser', icon: Globe, key: 'B' },
  { kind: 'device', label: 'Device', icon: Smartphone, key: 'M' },
  { kind: 'changes', label: 'Changes', icon: FileDiff, key: 'D' },
  { kind: 'files', label: 'Files', icon: Files, key: 'F' },
  { kind: 'terminal', label: 'Terminal', icon: SquareTerminal, key: 'T' },
  { kind: 'computer', label: 'Computer', icon: Monitor, key: 'C' },
  { kind: 'side-chat', label: 'Side chat', icon: MessagesSquare, key: 'S' },
  { kind: 'details', label: 'Thread details', icon: Info, key: 'I' },
]

/** A tab as the bar shows it. */
export type SideTabView = {
  /** Unique among the thread's tabs. */
  key: string
  label: string
  /** A Lucide icon, or a mark of its own (a device's platform: components/platform-logos.tsx). */
  icon: LucideIcon | ComponentType<SVGProps<SVGSVGElement>>
  /** A page's own icon (a browser tab), in place of `icon`. */
  favicon?: string
  /** What runs there, as a small dot: its colour class (bg-success, bg-warning…). */
  dot?: string
  /** Shown while it loads. */
  loading?: boolean
}

export type SideTabsProps = {
  tabs: SideTabView[]
  active?: string
  onSelect: (key: string) => void
  onCloseTab: (key: string) => void
  /** The surfaces that can open here, in the + menu. */
  surfaces: SurfaceKind[]
  onOpen: (kind: SurfaceKind) => void
  /** Closes the panel; its tabs stay for next time. */
  onClosePanel: () => void
  /** A tab dragged (or moved with ⌥⇧←/→) before another, or last without one. */
  onMove?: (key: string, before?: string) => void
}

function surface(kind: SurfaceKind) {
  return SURFACES.find((s) => s.kind === kind)!
}

/** The + menu's items: a letter opens one while the menu is open. */
function SurfaceItems({
  surfaces,
  onOpen,
}: {
  surfaces: SurfaceKind[]
  onOpen: (kind: SurfaceKind) => void
}) {
  return SURFACES.filter((s) => surfaces.includes(s.kind)).map(
    ({ kind, label, icon: Icon, key }) => (
      <DropdownMenuItem key={kind} onSelect={() => onOpen(kind)}>
        <Icon aria-hidden />
        {label}
        <DropdownMenuShortcut className="tracking-normal">{key}</DropdownMenuShortcut>
      </DropdownMenuItem>
    ),
  )
}

/** The letter typed while the menu is open: the surface it opens, if any. */
function surfaceForKey(e: React.KeyboardEvent, surfaces: SurfaceKind[]) {
  if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return undefined
  const key = e.key.toUpperCase()
  return SURFACES.find((s) => s.key === key && surfaces.includes(s.kind))?.kind
}

export function SideTabsBar({
  tabs,
  active,
  onSelect,
  onCloseTab,
  surfaces,
  onOpen,
  onClosePanel,
  onMove,
}: SideTabsProps) {
  const strip = useRef<HTMLDivElement>(null)
  // A tab being dragged follows the pointer along the row, and the tabs it passes slide out of
  // its way: the gap that opens is where it lands, on release. A press that moves less than a few
  // pixels stays a click.
  const [drag, setDrag] = useState<{ key: string; x: number; shifts: Record<string, number> }>()
  // Just dropped: the order changes and the offsets go in the same frame, without sliding.
  const [settling, setSettling] = useState(false)
  const justDragged = useRef(false)
  const startDrag = (key: string) => (e: React.PointerEvent) => {
    if (!onMove || e.button !== 0 || tabs.length < 2) return
    const row = strip.current
    if (!row) return
    const from = e.clientX
    // The row as it is at the press: each tab's place, in order.
    const all = [...row.querySelectorAll<HTMLElement>('[role="tab"]')].map((el) => {
      const box = el.getBoundingClientRect()
      return { key: el.dataset.key!, left: box.left, width: box.width }
    })
    const at = all.findIndex((t) => t.key === key)
    const self = all[at]
    if (!self) return
    const gap = all.length > 1 ? Math.max(0, all[1]!.left - all[0]!.left - all[0]!.width) : 4
    const slot = self.width + gap
    // Kept within the row: it never goes over the page below.
    const min = all[0]!.left - self.left
    const max = all.at(-1)!.left + all.at(-1)!.width - (self.left + self.width)
    let moved = false
    let target = at
    const move = (m: PointerEvent) => {
      if (!moved && Math.abs(m.clientX - from) < 5) return
      if (!moved) {
        moved = true
        document.body.classList.add('select-none', 'cursor-grabbing')
      }
      const x = Math.min(max, Math.max(min, m.clientX - from))
      // Where it lands: past a tab once its leading edge passed that tab's middle, so a wide
      // tab reaches the first place, or the last, as a narrow one does.
      const left = self.left + x
      const right = left + self.width
      target = all.filter((t, i) => {
        const middle = t.left + t.width / 2
        return i < at ? middle <= left : i > at && middle < right
      }).length
      const shifts: Record<string, number> = {}
      all.forEach((t, i) => {
        if (i > at && i <= target) shifts[t.key] = -slot
        else if (i < at && i >= target) shifts[t.key] = slot
      })
      setDrag({ key, x, shifts })
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      document.body.classList.remove('select-none', 'cursor-grabbing')
      if (moved) {
        // The click that ends a drag is not one on the tab.
        justDragged.current = true
        setTimeout(() => (justDragged.current = false), 0)
        const others = all.filter((t) => t.key !== key)
        if (target !== at) onMove(key, others[target]?.key)
        // Then in front, as in a browser. Not as it is taken: the bar is the first row of the
        // panel in front, so bringing another in front would move the bar mid-drag.
        onSelect(key)
        setSettling(true)
        requestAnimationFrame(() => requestAnimationFrame(() => setSettling(false)))
      }
      setDrag(undefined)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }
  /** ⌥⇧←/→ on a tab: one place left or right. */
  const moveBy = (key: string, by: -1 | 1) => {
    if (!onMove) return
    const keys = tabs.map((t) => t.key)
    const at = keys.indexOf(key)
    if (by < 0 && at > 0) onMove(key, keys[at - 1])
    else if (by > 0 && at < keys.length - 1) onMove(key, keys[at + 2])
  }
  // The tab shown stays in sight as tabs come and go.
  useEffect(() => {
    // By the strip's own scroll: scrollIntoView would move the page around it too.
    const row = strip.current
    const tab = row?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!row || !tab) return
    if (tab.offsetLeft < row.scrollLeft) row.scrollLeft = tab.offsetLeft
    else if (tab.offsetLeft + tab.offsetWidth > row.scrollLeft + row.clientWidth)
      row.scrollLeft = tab.offsetLeft + tab.offsetWidth - row.clientWidth
  }, [active, tabs.length])
  return (
    <div className="flex h-11 shrink-0 flex-nowrap items-center gap-1 px-2">
      <div
        ref={strip}
        role="tablist"
        aria-label="Panel"
        className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((tab) => (
          <SideTab
            key={tab.key}
            tab={tab}
            selected={tab.key === active}
            dragging={tab.key === drag?.key}
            offset={tab.key === drag?.key ? drag.x : (drag?.shifts[tab.key] ?? 0)}
            slide={!!drag && tab.key !== drag.key && !settling}
            onSelect={() => {
              if (!justDragged.current) onSelect(tab.key)
            }}
            onClose={() => onCloseTab(tab.key)}
            onPointerDown={startDrag(tab.key)}
            onMoveBy={(by) => moveBy(tab.key, by)}
          />
        ))}
      </div>
      {surfaces.length > 0 && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-7 shrink-0 text-muted-foreground"
              aria-label="Open a surface"
              tooltip="Open a surface"
            >
              <Plus aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="w-60"
            onKeyDown={(e) => {
              const kind = surfaceForKey(e, surfaces)
              if (!kind) return
              e.preventDefault()
              e.stopPropagation()
              onOpen(kind)
            }}
          >
            <SurfaceItems surfaces={surfaces} onOpen={onOpen} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <div className="min-w-2 flex-1" />
      <PanelExpandButton inBar className="size-7 text-muted-foreground" />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-pressed
        onClick={onClosePanel}
        aria-label="Hide the panel"
        tooltip="Hide the panel (⌥⌘B)"
        className="size-7 bg-muted text-foreground hover:bg-muted"
      >
        <PanelRight aria-hidden />
      </Button>
    </div>
  )
}

function SideTab({
  tab,
  selected,
  dragging,
  offset,
  slide,
  onSelect,
  onClose,
  onPointerDown,
  onMoveBy,
}: {
  tab: SideTabView
  selected: boolean
  dragging: boolean
  /** Its offset along the row while a tab is dragged: the dragged one's, or making way for it. */
  offset: number
  /** Making way for the dragged one: it slides there. */
  slide: boolean
  onSelect: () => void
  onClose: () => void
  onPointerDown: (e: React.PointerEvent) => void
  onMoveBy: (by: -1 | 1) => void
}) {
  const Icon = tab.icon
  return (
    <div
      role="tab"
      data-key={tab.key}
      aria-selected={selected}
      tabIndex={selected ? 0 : -1}
      title={tab.label}
      onClick={onSelect}
      onPointerDown={onPointerDown}
      style={offset ? { transform: `translateX(${offset}px)` } : undefined}
      onAuxClick={(e) => {
        // A middle click closes it, as in a browser.
        if (e.button === 1) onClose()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect()
        } else if (e.altKey && e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
          e.preventDefault()
          onMoveBy(e.key === 'ArrowLeft' ? -1 : 1)
        }
      }}
      className={cn(
        'group/tab relative flex h-7 max-w-48 shrink-0 cursor-default items-center gap-1.5 rounded-[6px] px-2 text-[0.8125rem] transition-colors outline-none select-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
        selected ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground',
        dragging && 'z-10 cursor-grabbing bg-muted text-foreground shadow-sm',
        slide && 'transition-[transform,color,background-color] duration-150 ease-out',
      )}
    >
      {tab.favicon ? (
        // eslint-disable-next-line @next/next/no-img-element -- a page's own icon, from anywhere
        <img src={tab.favicon} alt="" className="size-3.5 shrink-0 rounded-sm" />
      ) : (
        <Icon aria-hidden className={cn('size-3.5 shrink-0', tab.loading && 'animate-pulse')} />
      )}
      <span className="min-w-0 truncate">{tab.label}</span>
      {tab.dot && <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', tab.dot)} />}
      {/* Over the label's end, on hover only: tabs keep their width. */}
      <button
        type="button"
        tabIndex={-1}
        aria-label={`Close ${tab.label}`}
        onClick={(e) => {
          e.stopPropagation()
          onClose()
        }}
        className={cn(
          'absolute top-1/2 right-1 flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover/tab:opacity-100 hover:text-foreground focus-visible:opacity-100',
          selected ? 'bg-muted' : 'bg-card',
          // Moved, its name shows whole.
          dragging && 'hidden',
        )}
      >
        <X aria-hidden className="size-3" />
      </button>
    </div>
  )
}

/** No tab open: what can open, as the + menu lists it, in the middle of the panel. */
export function SurfacePicker({
  surfaces,
  onOpen,
}: {
  surfaces: SurfaceKind[]
  onOpen: (kind: SurfaceKind) => void
}) {
  const shown = SURFACES.filter((s) => surfaces.includes(s.kind))
  // Kept while another thread shows: its letters are not for that page.
  const away = useSideAway()
  useEffect(() => {
    if (away) return
    // The letters open them here too, while nothing else has the keyboard.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return
      const target = e.target as HTMLElement | null
      if (target?.closest('input, textarea, [contenteditable="true"], [role="menu"]')) return
      const kind = shown.find((s) => s.key === e.key.toUpperCase())?.kind
      if (!kind) return
      e.preventDefault()
      e.stopPropagation()
      onOpen(kind)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [shown, onOpen, away])
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto p-6">
      <div className="w-full max-w-72">
        <p className="mb-3 text-center text-sm font-medium">Open a surface</p>
        <ul className="flex flex-col">
          {shown.map(({ kind, label, icon: Icon, key }) => (
            <li key={kind}>
              <button
                type="button"
                onClick={() => onOpen(kind)}
                className="flex h-9 w-full items-center gap-3 rounded-md px-2.5 text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
              >
                <Icon aria-hidden className="size-4 text-muted-foreground" />
                <span className="flex-1 text-left">{label}</span>
                <kbd className="flex size-5 items-center justify-center rounded border bg-muted font-sans text-[0.6875rem] text-muted-foreground">
                  {key}
                </kbd>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

/** A surface's icon and label, for its tab. */
export function surfaceTab(kind: SurfaceKind) {
  const { label, icon } = surface(kind)
  return { label, icon }
}
