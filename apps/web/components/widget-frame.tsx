'use client'
// Widgets a teammate showed (its show_widget tool, docs/widgets.md), in sandboxed frames: an
// opaque origin with scripts but no cookies, no access to the dashboard or the API, no popups
// or top navigation. Their rules (contracts' widgets.ts) block network requests besides scripts,
// styles and fonts from public CDNs.
//
// - A sketch (HTML in the call) is framed from the event itself (srcdoc). A srcdoc frame also
//   inherits the dashboard's CSP, should the dashboard ever set one.
// - A page (an HTML file the runner checked and kept with the thread) is framed live from the
//   sandbox origin under a short-lived address, inside a shell that lets its frame hold that
//   address only. Until it comes near the view, and until it has
//   loaded, its screenshot stands in (the dark one in a dark dashboard); several screens away,
//   it is unmounted again, and comes back at the height it last had. A page made for a wider
//   screen is scaled down to the column, and stays usable.
//
// Frames talk to the dashboard by postMessage: their height, their first script error and the
// links they open (another site's, in a new tab), and get the dashboard's theme when it changes.
// A frame loads once; a second load means it navigated itself away, and it is replaced with a
// notice. A script error shows above the widget, in its place when nothing was drawn.
import {
  WIDGET_HEIGHT_MAX,
  WIDGET_THEME_VARS,
  widgetMessage,
  widgetShellDocument,
  widgetSketchDocument,
  type WidgetTheme,
} from '@brigade/contracts'
import { Maximize2, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { themeFontHrefs } from '@/app/theme-fonts'
import { ActivityIndicator } from '@/components/ui/activity-indicator'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'

/** The dashboard's current theme, as a frame needs it. */
function currentTheme(): WidgetTheme {
  const style = getComputedStyle(document.documentElement)
  const vars: Record<string, string> = {}
  for (const name of WIDGET_THEME_VARS) vars[name] = style.getPropertyValue(name).trim()
  return { vars, scheme: style.colorScheme || 'normal' }
}

/**
 * A frame's messages and loads: its height, its error, whether it navigated away. Links it
 * asks to open go to a new tab. `reset` starts over, for a frame that loads anew.
 */
function useFrame(frame: RefObject<HTMLIFrameElement | null>) {
  const loads = useRef(0)
  const [height, setHeight] = useState<number>()
  const [navigated, setNavigated] = useState(false)
  const [error, setError] = useState<string>()

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      // Only from this frame's own document: after a navigation, the frame holds another page.
      if (!frame.current || event.source !== frame.current.contentWindow || loads.current > 1)
        return
      const message = widgetMessage(event.data)
      if (!message) return
      if (message.type === 'navigated') setNavigated(true)
      else if (message.type === 'error') setError(message.message)
      else if (message.type === 'open') window.open(message.url, '_blank', 'noopener,noreferrer')
      else setHeight(message.height <= 0 ? 0 : Math.max(Math.ceil(message.height), 24))
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [frame])

  // next-themes switches a class on <html>: send the new values instead of reloading.
  useEffect(() => {
    const observer = new MutationObserver(() => {
      if (loads.current !== 1) return
      frame.current?.contentWindow?.postMessage(
        { source: 'brigade-dashboard', type: 'theme', ...currentTheme() },
        '*',
      )
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    })
    return () => observer.disconnect()
  }, [frame])

  const reset = useCallback(() => {
    loads.current = 0
    setNavigated(false)
    setHeight(undefined)
    setError(undefined)
  }, [])
  const onLoad = useCallback(() => {
    loads.current += 1
    if (loads.current > 1) setNavigated(true)
  }, [])
  return { height, navigated, error, reset, onLoad }
}

function Navigated() {
  return (
    <div className="text-sm text-muted-foreground">
      This visual tried to open another page and was stopped.
    </div>
  )
}

/** A script error, above the widget, or in its place when nothing was drawn. */
function ErrorNotice({ error, empty }: { error: string; empty: boolean }) {
  return (
    <div className="text-sm text-muted-foreground">
      {empty ? 'This visual could not be drawn' : 'This visual hit an error and may be incomplete'}:{' '}
      <span className="font-mono text-xs wrap-anywhere">{error}</span>
    </div>
  )
}

/** A sketch, framed from its HTML. */
export function WidgetFrame({
  html,
  title,
  maxHeight = WIDGET_HEIGHT_MAX,
}: {
  html: string
  title: string
  /** Taller than this, the frame scrolls. */
  maxHeight?: number
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const { height, navigated, error, reset, onLoad } = useFrame(frame)
  const [doc, setDoc] = useState<string>()

  // Built on the client, where the theme can be read; once per widget.
  useEffect(() => {
    reset()
    setDoc(widgetSketchDocument(html, currentTheme(), themeFontHrefs))
  }, [html, reset])

  if (navigated) return <Navigated />
  if (!doc) return <div className="h-40" />
  // A script that failed before drawing anything leaves an empty frame: only the notice shows.
  const empty = error !== undefined && height === 0
  return (
    <div className="flex flex-col gap-2">
      {error !== undefined && <ErrorNotice error={error} empty={empty} />}
      <iframe
        ref={frame}
        title={title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        loading="lazy"
        srcDoc={doc}
        onLoad={onLoad}
        className="block w-full border-0 bg-transparent"
        style={{ height: height === undefined ? 160 : Math.min(height, maxHeight) }}
        hidden={empty}
      />
    </div>
  )
}

/** A page a teammate showed, as its call's result names it (contracts' widgetPageRef). */
export type WidgetPageInfo = {
  threadId: string
  title: string
  page: string
  shot?: string
  /** Its screenshot in dark mode, when it looks different in it. */
  shotDark?: string
  /** The width it is made for: scaled down to the column when wider. */
  width?: number
  /** Its height when it fills the window: the frame is that tall. */
  fixedHeight?: number
  /** Its height as the runner checked it: the frame's until the page says. */
  height?: number
}

type Addresses = { urls: Record<string, string>; expiresAt: string }

/**
 * Addresses already signed, by page: a widget mounted again (a thread opened again, earlier
 * turns loaded) shows its screenshot at once instead of an empty box while it asks.
 */
const signed = new Map<string, Addresses>()
const SIGNED_MAX = 200

const usable = (addresses: Addresses | undefined) =>
  !!addresses && Date.parse(addresses.expiresAt) - 60_000 > Date.now()

/** The page's and its screenshots' addresses, asked again once they expired. */
function useAddresses(info: WidgetPageInfo) {
  const key = [info.threadId, info.page, info.shot, info.shotDark].join(':')
  const [addresses, setAddresses] = useState(() => signed.get(key))
  const [failed, setFailed] = useState(false)
  const expired = !usable(addresses)
  useEffect(() => {
    if (!expired || failed) return
    const known = signed.get(key)
    if (usable(known)) return setAddresses(known)
    let current = true
    const ids = [info.page, info.shot, info.shotDark].filter((id): id is string => !!id)
    api<Addresses>(`/threads/${encodeURIComponent(info.threadId)}/widgets/view`, {
      body: { ids },
    }).then(
      (answer) => {
        signed.delete(key)
        signed.set(key, answer)
        if (signed.size > SIGNED_MAX) signed.delete(signed.keys().next().value!)
        if (current) setAddresses(answer)
      },
      () => current && setFailed(true),
    )
    return () => {
      current = false
    }
  }, [key, info.threadId, info.page, info.shot, info.shotDark, expired, failed])
  return { addresses: expired ? undefined : addresses, failed }
}

/** An element's width, as it changes. */
function useWidth(element: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState<number>()
  useEffect(() => {
    const node = element.current
    if (!node) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.floor(entry.contentRect.width))
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [element])
  return width
}

/** Whether the dashboard is dark, as it changes. */
function useDark() {
  const [dark, setDark] = useState(false)
  useEffect(() => {
    const read = () => setDark(currentTheme().scheme === 'dark')
    read()
    const observer = new MutationObserver(read)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    })
    return () => observer.disconnect()
  }, [])
  return dark
}

/** The element that scrolls the thread: the view it is near or far from. */
function scroller(node: HTMLElement): Element | null {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    if (/auto|scroll|overlay/.test(getComputedStyle(parent).overflowY)) return parent
  }
  return null
}

/** How near the view a page goes live, and how far it must go to be unmounted again. */
const LIVE_MARGIN = '1000px 0px'
const UNMOUNT_MARGIN = '4000px 0px'

/**
 * Whether a page frame should live: from about a screen before it reaches the view, until it is
 * several screens away. The gap between the two keeps a frame scrolled back and forth from
 * loading again and again.
 */
function useNearView(element: RefObject<HTMLElement | null>, always: boolean) {
  const [near, setNear] = useState(always)
  useEffect(() => {
    if (always) return setNear(true)
    const node = element.current
    if (!node) return
    // Margins count only around the observer's root: the thread's own scroller, not the window.
    const root = scroller(node)
    const enter = new IntersectionObserver(([entry]) => entry?.isIntersecting && setNear(true), {
      root,
      rootMargin: LIVE_MARGIN,
    })
    const leave = new IntersectionObserver(
      ([entry]) => entry && !entry.isIntersecting && setNear(false),
      { root, rootMargin: UNMOUNT_MARGIN },
    )
    enter.observe(node)
    leave.observe(node)
    return () => {
      enter.disconnect()
      leave.disconnect()
    }
  }, [element, always])
  return near
}

/** How long a loaded page that never says its height waits behind its screenshot. */
const SHOW_ANYWAY_MS = 5000

/** The height each page last reported, so a frame mounted again opens at it. */
const knownHeights = new Map<string, number>()
const KNOWN_HEIGHTS_MAX = 200

function rememberHeight(page: string, height: number) {
  knownHeights.delete(page)
  knownHeights.set(page, height)
  if (knownHeights.size > KNOWN_HEIGHTS_MAX) {
    const oldest = knownHeights.keys().next().value
    if (oldest !== undefined) knownHeights.delete(oldest)
  }
}

/**
 * A page, live: its screenshot until it comes near the view, then the page itself from the
 * sandbox origin, shown over its screenshot once loaded and drawn. `full`: in the full-screen
 * view, live at once.
 */
export function WidgetPageFrame({
  info,
  full = false,
  maxHeight = WIDGET_HEIGHT_MAX,
}: {
  info: WidgetPageInfo
  full?: boolean
  maxHeight?: number
}) {
  const box = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const column = useWidth(box)
  const near = useNearView(box, full)
  const dark = useDark()
  const { addresses, failed } = useAddresses(info)
  const { height: reported, navigated, error, reset, onLoad } = useFrame(frame)
  const pageUrl = addresses?.urls[info.page]
  const shotId = dark && info.shotDark ? info.shotDark : info.shot
  const shotUrl = shotId ? addresses?.urls[shotId] : undefined

  // One address per mount, with the theme at load in its fragment (changes come by message):
  // a new address for the same page, once the old one expires, must not load it again.
  // The page goes in a shell of the dashboard's own (contracts' widgetShellDocument): its
  // rules let the page's frame hold that address only, so a page that sends itself elsewhere
  // is stopped before any request leaves, and the shell says so.
  const [shell, setShell] = useState<string>()
  const [loaded, setLoaded] = useState(false)
  const [drawn, setDrawn] = useState(false)
  useEffect(() => {
    if (!near) {
      setShell(undefined)
      setLoaded(false)
      setDrawn(false)
    } else if (pageUrl && !shell) {
      reset()
      const src = `${pageUrl}#theme=${encodeURIComponent(JSON.stringify(currentTheme()))}`
      setShell(widgetShellDocument(src, info.title))
    }
  }, [near, pageUrl, shell, reset, info.title])

  const onShellLoad = useCallback(() => {
    onLoad()
    setLoaded(true)
  }, [onLoad])

  // Shown once loaded and its page has said its height (its bridge ran: the page's own
  // document, not an error page), then painted, in the same frame as its screenshot goes: no
  // fade, which would show the thread through both, nor a blank frame before it has drawn.
  useEffect(() => {
    if (!loaded || drawn) return
    // A page whose bridge never says its height shows anyway, after a while.
    if (reported === undefined) {
      const late = setTimeout(() => setDrawn(true), SHOW_ANYWAY_MS)
      return () => clearTimeout(late)
    }
    let next = requestAnimationFrame(() => {
      next = requestAnimationFrame(() => setDrawn(true))
    })
    return () => cancelAnimationFrame(next)
  }, [loaded, reported, drawn])

  useEffect(() => {
    if (reported !== undefined && reported > 0) rememberHeight(info.page, reported)
  }, [info.page, reported])

  if (navigated) return <Navigated />
  if (failed)
    return <div className="text-sm text-muted-foreground">This visual could not be loaded.</div>
  const scale = info.width && column ? Math.min(1, column / info.width) : 1
  const height = Math.min(
    info.fixedHeight ?? reported ?? knownHeights.get(info.page) ?? info.height ?? 160,
    maxHeight,
  )
  const empty = error !== undefined && reported === 0
  const shown = !!shell && drawn
  return (
    <div className="flex flex-col gap-2">
      {error !== undefined && <ErrorNotice error={error} empty={empty} />}
      <div
        ref={box}
        className={cn(
          'relative w-full overflow-hidden',
          !shown && !full && !shotUrl && 'rounded-md bg-muted/40',
        )}
        style={{ height: Math.ceil(height * scale) }}
        hidden={empty}
      >
        {full && !shown && (
          // Full screen: a spinner while it loads, in a box already its size.
          <div className="absolute inset-0 flex items-center justify-center text-muted-foreground">
            <ActivityIndicator className="scale-150" />
          </div>
        )}
        {!full && shotUrl && (
          // Kept while the page shows, hidden: decoded, it is back at once when the page goes.
          // eslint-disable-next-line @next/next/no-img-element -- a signed address on the sandbox origin
          <img
            src={shotUrl}
            alt=""
            aria-hidden
            decoding="sync"
            className={cn(
              'absolute top-0 left-0 block w-full object-cover object-top',
              shown && 'invisible',
            )}
            style={{ height: Math.ceil(height * scale) }}
          />
        )}
        {shell && (
          <iframe
            ref={frame}
            title={info.title}
            // Not sandboxed: the shell is the dashboard's own document, with its own rules, so
            // the sandbox host's frame-ancestors still sees the dashboard. The page inside is
            // sandboxed (scripts and forms: a component's own submit handler runs; its rules
            // stop any from leaving), on the sandbox origin, and cannot reach it.
            srcDoc={shell}
            onLoad={onShellLoad}
            className="absolute top-0 left-0 block border-0 bg-transparent"
            style={{
              // A page that fits the column fills it exactly: no sliver of the card beside it.
              width: info.width ?? '100%',
              height,
              opacity: shown ? 1 : 0,
              transform: scale < 1 ? `scale(${scale})` : undefined,
              transformOrigin: 'top left',
            }}
          />
        )}
      </div>
    </div>
  )
}

/** A widget at the size of the window, over the page. */
export function WidgetFullScreen({
  title,
  open,
  onOpenChange,
  width,
  children,
}: {
  title: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The width a page is made for: the dialog is no wider. */
  width?: number
  children: React.ReactNode
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* As tall as the widget, up to most of the window, where it scrolls. */}
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[92vh] w-[96vw] max-w-none flex-col gap-3 p-4 sm:max-w-none"
        style={width ? { width: `min(96vw, ${width + 34}px)` } : undefined}
      >
        <div className="flex items-center justify-between gap-2">
          <DialogTitle className="truncate text-sm font-medium">{title}</DialogTitle>
          <DialogClose asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Close" tooltip="Close (Esc)">
              <X />
            </Button>
          </DialogClose>
        </div>
        <div className="min-h-0 overflow-auto rounded-lg">{open && children}</div>
      </DialogContent>
    </Dialog>
  )
}

/** The button that opens a widget full screen. */
export function FullScreenButton({
  onClick,
  className,
}: {
  onClick: () => void
  className?: string
}) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label="Full screen"
      tooltip="Full screen"
      onClick={onClick}
      className={cn('text-muted-foreground', className)}
    >
      <Maximize2 />
    </Button>
  )
}
