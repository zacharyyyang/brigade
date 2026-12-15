'use client'
// Where you are on a design's canvas, and how a screen shows: the card at its top left (all the
// screens or one at a time, previous and next, the list of screens by section) and the Fit / Fill
// toggle of a screen open alone. The library's canvas (design-view.tsx) and a design's public
// link (shared-design.tsx) both show them.
import { ChevronDown, ChevronLeft, ChevronRight, LayoutGrid, Square } from 'lucide-react'
import { Fragment } from 'react'
import type { CanvasBoard, CanvasGroup } from '@/components/design-canvas'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Hint } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

/**
 * The screen before or after the one open alone (from all of them: the first, or the last), by
 * its key; null when there is none.
 */
export function stepScreen(boards: CanvasBoard[], focus: string | null, by: 1 | -1) {
  if (!focus) return (by > 0 ? boards[0] : boards.at(-1))?.key ?? null
  const at = boards.findIndex((b) => b.key === focus)
  return (at >= 0 && boards[at + by]?.key) || null
}

/** Whether ← and → in this element step through the screens (not in a field, menu or toggle). */
export function stepsScreens(target: EventTarget) {
  return !(target as HTMLElement).closest(
    'input, textarea, select, [contenteditable], [role="menu"], [role="slider"], [role="radiogroup"]',
  )
}

/** The card at the canvas's top left: all the screens or one, previous and next, the list. */
export function ScreenNav({
  groups,
  focus,
  onOpen,
  start,
}: {
  groups: CanvasGroup[]
  /** The screen open alone, by its key; null: all of them. */
  focus: string | null
  onOpen: (key: string | null) => void
  /** The screen "one at a time" opens on when none is open (the one selected), else the first. */
  start?: string | undefined
}) {
  const boards = groups.flatMap((g) => g.boards)
  const focused = focus ? boards.find((b) => b.key === focus) : undefined
  const step = (by: 1 | -1) => {
    const next = stepScreen(boards, focus, by)
    if (next) onOpen(next)
  }
  return (
    <div className="pointer-events-none flex min-w-0 items-center gap-0.5 rounded-full border bg-background p-1 shadow-sm [&>*]:pointer-events-auto">
      <div role="radiogroup" aria-label="Show" className="flex shrink-0 gap-0.5">
        {(
          [
            [false, LayoutGrid, 'All the screens'],
            [true, Square, 'One screen at a time (← →)'],
          ] as const
        ).map(([one, Icon, label]) => (
          <Hint key={label} label={label}>
            <button
              type="button"
              role="radio"
              aria-checked={!!focus === one}
              aria-label={label}
              onClick={() => onOpen(one ? (focus ?? start ?? boards[0]?.key ?? null) : null)}
              className={cn(
                'flex size-7 items-center justify-center rounded-full',
                !!focus === one
                  ? 'bg-accent text-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <Icon aria-hidden className="size-3.5" />
            </button>
          </Hint>
        ))}
      </div>
      {/* Previous and next, side by side before the screen's name: they stay where they are
          whatever its length. */}
      <div className="flex shrink-0 items-center">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-7 rounded-full"
          tooltip="Previous screen (←)"
          aria-label="Previous screen"
          disabled={boards[0]?.key === focus}
          onClick={() => step(-1)}
        >
          <ChevronLeft aria-hidden />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-7 rounded-full"
          tooltip="Next screen (→)"
          aria-label="Next screen"
          disabled={boards.at(-1)?.key === focus}
          onClick={() => step(1)}
        >
          <ChevronRight aria-hidden />
        </Button>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-w-0 shrink justify-start gap-1 px-2"
            tooltip="Go to a screen"
          >
            <span className="truncate">
              {focused ? (focused.title ?? focused.file) : `All screens · ${boards.length}`}
            </span>
            <ChevronDown aria-hidden className="shrink-0 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-[60vh] w-72 overflow-y-auto">
          <DropdownMenuRadioGroup value={focus ?? ''} onValueChange={(v) => onOpen(v || null)}>
            <DropdownMenuRadioItem value="">
              All screens
              <span className="ml-auto text-xs text-muted-foreground tabular-nums">
                {boards.length}
              </span>
            </DropdownMenuRadioItem>
            {groups.map((g) => (
              <BoardList
                key={g.key}
                title={groups.length > 1 ? g.title : undefined}
                boards={g.boards}
              />
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/** A screen open alone: fitted whole, or as wide as the canvas (and it scrolls). */
export function FitFill({ fill, onFill }: { fill: boolean; onFill: (fill: boolean) => void }) {
  return (
    <div role="radiogroup" aria-label="Size" className="flex gap-0.5">
      {(
        [
          [false, 'Fit', 'The whole screen in view'],
          [true, 'Fill', 'As wide as the canvas, scroll to see the rest'],
        ] as const
      ).map(([filling, label, tip]) => (
        <Hint key={label} label={tip}>
          <button
            type="button"
            role="radio"
            aria-checked={fill === filling}
            onClick={() => onFill(filling)}
            className={cn(
              'h-7 rounded-full px-2.5 text-xs',
              fill === filling
                ? 'bg-accent font-medium text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {label}
          </button>
        </Hint>
      ))}
    </div>
  )
}

/** A design's boards in the screen list, a section under its name. */
function BoardList({ title, boards }: { title?: string | undefined; boards: CanvasBoard[] }) {
  let section: string | undefined
  return (
    <>
      {title && (
        <DropdownMenuLabel className="mt-1 truncate text-xs text-muted-foreground">
          {title}
        </DropdownMenuLabel>
      )}
      {boards.map((b) => {
        const heading = b.section && b.section !== section ? b.section : undefined
        section = b.section
        return (
          <Fragment key={b.key}>
            {heading && (
              <DropdownMenuLabel className="mt-1 truncate pl-8 text-xs font-medium text-muted-foreground">
                {heading}
              </DropdownMenuLabel>
            )}
            <DropdownMenuRadioItem value={b.key}>
              <span className="truncate">{b.title ?? b.file}</span>
            </DropdownMenuRadioItem>
          </Fragment>
        )
      })}
    </>
  )
}
