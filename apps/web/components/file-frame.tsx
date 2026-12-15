'use client'
// One frame for every file a panel opens (docs, lists, designs, apps, images, video, PDFs and
// other files; the design: Projects/Brigade/designs/file-viewers.design): the same header (the
// kind, the name with its menu, then Share and what acts on the panel) and one floating bar at
// the bottom, with the kind's own tools and Ask, always in the same place.
import { ChevronDown, EllipsisVertical } from 'lucide-react'
import type { ComponentType, ReactNode } from 'react'
import { kindStyle, type CardKind } from '@/components/library-cards'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

/** The kind's icon on a tile of its colour, as on the Library's cards. */
export function FileKindTile({
  kind,
  icon: Icon,
}: {
  kind: CardKind
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
}) {
  return (
    <span
      style={kindStyle(kind)}
      className="grid size-6 shrink-0 place-items-center rounded-md bg-[color-mix(in_oklch,var(--kind)_16%,transparent)] text-[var(--kind)]"
    >
      <Icon aria-hidden className="size-3.5" />
    </span>
  )
}

/** The header: its name with its menu first, then what acts on the file, then on the panel. */
export function FileHeader({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'flex h-12 shrink-0 flex-nowrap items-center gap-1 border-b pr-2 pl-1.5',
        className,
      )}
    >
      {children}
    </div>
  )
}

/**
 * The file's kind and name, as the button that opens its menu (`children`). `compact`, in a tab
 * whose own label names the file: the menu behind a ⋮ instead, at the header's end.
 */
export function FileTitleMenu({
  kind,
  icon,
  name,
  tooltip,
  children,
  menuClassName,
  compact,
}: {
  kind: CardKind
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
  name: string
  tooltip?: string
  children: ReactNode
  menuClassName?: string
  compact?: boolean
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {compact ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`${name}: more`}
            tooltip={tooltip ?? 'More'}
          >
            <EllipsisVertical aria-hidden />
          </Button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            className="h-9 min-w-0 shrink justify-start gap-2 rounded-lg px-1.5"
            {...(tooltip ? { tooltip } : {})}
          >
            <FileKindTile kind={kind} icon={icon} />
            <span className="truncate text-[0.9375rem] font-semibold">{name}</span>
            <ChevronDown aria-hidden className="shrink-0 text-muted-foreground" />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={compact ? 'end' : 'start'} className={cn('w-72', menuClassName)}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Between what acts on the file and what acts on the panel. */
export function HeaderDivider() {
  return <span aria-hidden className="mx-1 h-5 w-px shrink-0 bg-border" />
}

/**
 * The floating bar at the bottom of the panel: the kind's own tools (`children`), then Ask. Its
 * parent is `relative`; what it floats over keeps room for it at its end (`FLOATING_BAR_ROOM`).
 */
export function FloatingBar({ children, ask }: { children?: ReactNode; ask?: ReactNode }) {
  if (!children && !ask) return null
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-10 flex justify-center px-3">
      <div className="pointer-events-auto flex max-w-full items-center gap-0.5 rounded-full border bg-background p-1 shadow-sm">
        {children}
        {children && ask && <span aria-hidden className="mx-0.5 h-5 w-px shrink-0 bg-border" />}
        {ask}
      </div>
    </div>
  )
}

/** Room at the end of what scrolls under the floating bar, so its last lines clear it. */
export const FLOATING_BAR_ROOM = 'pb-20'

/** Ask in the floating bar: the teammate's face (`icon`) and "Ask Riley". */
export function AskButton({
  label,
  icon,
  tooltip,
  onClick,
}: {
  label: string
  icon: ReactNode
  tooltip?: string
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-7 shrink-0 rounded-full px-3"
      {...(tooltip ? { tooltip } : {})}
      onClick={onClick}
    >
      {icon}
      {label}
    </Button>
  )
}

/** A text the bar shows beside its tools: "3 / 12", "2 of 6 done". */
export function BarNote({ children }: { children: ReactNode }) {
  return (
    <span className="px-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
      {children}
    </span>
  )
}
