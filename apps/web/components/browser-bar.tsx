'use client'
// The browser tab's toolbar and its first page, in Brigade.app (components/browser-panel.tsx):
// back, forward, reload, the address, then what the page can give the thread (an element of it,
// a picture of it) and the page in the computer's own browser. A new tab lists the pages opened
// lately, in any thread, to open one again.
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  ExternalLink,
  History,
  MoreHorizontal,
  RotateCw,
  SquareMousePointer,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

export type BrowserNav = {
  url?: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
}

/** What was typed: an address as it is, a host with a scheme added, else a search. */
export function addressOf(typed: string) {
  const text = typed.trim()
  if (!text) return undefined
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^(about|data):/i.test(text)) return text
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(text)) return `http://${text}`
  if (!/\s/.test(text) && /^[^/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(text)) return `https://${text}`
  return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`
}

/** The address as the bar shows it once loaded: without its scheme for the web's own. */
export const shownAddress = (url: string) => url.replace(/^https:\/\//, '').replace(/\/$/, '')

function IconButton({
  label,
  onClick,
  disabled,
  pressed,
  children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  pressed?: boolean
  children: ReactNode
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      tooltip={label}
      disabled={disabled}
      aria-pressed={pressed}
      className="size-7 shrink-0 text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground"
      onClick={onClick}
    >
      {children}
    </Button>
  )
}

export function BrowserBar({
  nav,
  focusKey,
  picking,
  onNavigate,
  onBack,
  onForward,
  onReload,
  onPick,
  onCapture,
  onOpenOutside,
  onClearData,
}: {
  nav: BrowserNav
  /** Changes each time the address should take the keyboard (a new tab, ⌘L). */
  focusKey?: number
  /** Selecting an element in the page. */
  picking?: boolean
  onNavigate: (url: string) => void
  onBack: () => void
  onForward: () => void
  onReload: () => void
  /** Select an element to put in the composer; without it, not offered. */
  onPick?: () => void
  /** A picture of the page, in the composer; without it, not offered. */
  onCapture?: () => void
  onOpenOutside: () => void
  onClearData: () => void
}) {
  const field = useRef<HTMLInputElement>(null)
  const [typed, setTyped] = useState<string>()
  const editing = typed !== undefined
  useEffect(() => {
    if (focusKey === undefined) return
    field.current?.focus()
    field.current?.select()
  }, [focusKey])
  const value = editing ? typed : nav.url ? shownAddress(nav.url) : ''
  return (
    <div className="flex h-10 shrink-0 flex-nowrap items-center gap-0.5 px-2">
      <IconButton label="Back" onClick={onBack} disabled={!nav.canGoBack}>
        <ArrowLeft aria-hidden />
      </IconButton>
      <IconButton label="Forward" onClick={onForward} disabled={!nav.canGoForward}>
        <ArrowRight aria-hidden />
      </IconButton>
      <IconButton label={nav.loading ? 'Stop' : 'Reload'} onClick={onReload} disabled={!nav.url}>
        {nav.loading ? <X aria-hidden /> : <RotateCw aria-hidden />}
      </IconButton>
      <form
        className="mx-1 min-w-0 flex-1"
        onSubmit={(e) => {
          e.preventDefault()
          const url = addressOf(typed ?? '')
          setTyped(undefined)
          field.current?.blur()
          if (url) onNavigate(url)
        }}
      >
        <input
          ref={field}
          type="text"
          inputMode="url"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          aria-label="Address"
          placeholder="Search or enter URL"
          value={value}
          onFocus={(e) => {
            setTyped(nav.url ?? '')
            requestAnimationFrame(() => e.target.select())
          }}
          onBlur={() => setTyped(undefined)}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              setTyped(undefined)
              field.current?.blur()
            }
          }}
          className={cn(
            'h-7 w-full min-w-0 rounded-[10px] border border-transparent bg-transparent px-2 text-[0.8125rem] outline-none placeholder:text-muted-foreground hover:bg-muted/60 focus:border-ring focus:bg-background',
            !editing && 'truncate',
          )}
        />
      </form>
      {onPick && (
        <IconButton
          label={picking ? 'Stop selecting' : 'Select an element'}
          onClick={onPick}
          pressed={picking}
          disabled={!nav.url}
        >
          <SquareMousePointer aria-hidden />
        </IconButton>
      )}
      {onCapture && (
        <IconButton label="Screenshot to the message" onClick={onCapture} disabled={!nav.url}>
          <Camera aria-hidden />
        </IconButton>
      )}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-7 shrink-0 text-muted-foreground"
            aria-label="More"
            tooltip="More"
          >
            <MoreHorizontal aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem disabled={!nav.url} onSelect={onOpenOutside}>
            <ExternalLink aria-hidden />
            Open in your browser
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onClearData}>
            <History aria-hidden />
            Clear browsing data
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

export type RecentPage = { url: string; title?: string; favicon?: string; at: number }

function ago(at: number, now: number) {
  const minutes = Math.round((now - at) / 60_000)
  if (minutes < 1) return 'Just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

/** A new tab: the pages opened lately, newest first. */
export function RecentPages({
  pages,
  now,
  onOpen,
  onForget,
}: {
  pages: RecentPage[]
  /** For "11h ago". */
  now: number
  onOpen: (url: string) => void
  onForget: (url: string) => void
}) {
  if (!pages.length)
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        Type an address or a search above.
      </div>
    )
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      <p className="mb-2 flex items-center gap-2 px-1 text-sm text-muted-foreground">
        <History aria-hidden className="size-4" />
        Recently used
      </p>
      <ul className="overflow-hidden rounded-xl border bg-card">
        {pages.map((page) => (
          <li key={page.url} className="group/page relative border-b last:border-b-0">
            <button
              type="button"
              onClick={() => onOpen(page.url)}
              className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors outline-none hover:bg-accent/50 focus-visible:bg-accent/50"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted">
                {page.favicon ? (
                  // eslint-disable-next-line @next/next/no-img-element -- a page's own icon, from anywhere
                  <img src={page.favicon} alt="" className="size-4 rounded-sm" />
                ) : (
                  <History aria-hidden className="size-4 text-muted-foreground" />
                )}
              </span>
              <span className="flex min-w-0 flex-1 flex-col pr-8">
                <span className="truncate text-sm font-medium">
                  {page.title || shownAddress(page.url)}
                </span>
                <span className="truncate text-xs text-muted-foreground">
                  {shownAddress(page.url)} · {ago(page.at, now)}
                </span>
              </span>
            </button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={`Forget ${shownAddress(page.url)}`}
              tooltip="Forget"
              onClick={() => onForget(page.url)}
              className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground opacity-0 group-hover/page:opacity-100 focus-visible:opacity-100"
            >
              <X aria-hidden />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )
}
