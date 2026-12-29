'use client'
// A web page in the thread's tabs, in Brigade.app only: the app lays a real browser view
// (apps/desktop/src/browser.ts) over the empty space this panel leaves under its toolbar, and
// moves it as the panel moves. Its cookies are its own, apart from the dashboard's. A menu or a
// dialog of the page over it would be hidden under the view: meanwhile the view shows as a still
// picture of itself, and comes back once nothing covers it.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { BrowserBar, RecentPages, type BrowserNav, type RecentPage } from '@/components/browser-bar'
import type { PickHandlers } from '@/components/preview-panel'
import { SidePanel, useSideAway } from '@/components/side-panel'
import { desktopBridge, type BrowserState } from '@/lib/desktop-bridge'

/** The panel's name among those beside a page. */
export const BROWSER_PANEL = 'browser'

/** Whether this page can show browser tabs: in a Brigade.app recent enough to lay them over it. */
export const browserAvailable = () => !!desktopBridge()?.browser

const browser = () => desktopBridge()?.browser

// The pages opened lately, in any thread, for a new tab to offer again: kept in this browser.
const RECENT_KEY = 'brigade:browser-recent'
const MAX_RECENT = 30

function readRecent(): RecentPage[] {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as unknown
    if (!Array.isArray(list)) return []
    return list.filter(
      (p): p is RecentPage =>
        !!p && typeof p.url === 'string' && /^https?:/.test(p.url) && typeof p.at === 'number',
    )
  } catch {
    return []
  }
}

function writeRecent(list: RecentPage[]) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENT)))
  } catch {
    // Full or blocked: not offered again.
  }
}

function rememberPage(page: Omit<RecentPage, 'at'>) {
  if (!/^https?:/.test(page.url)) return
  writeRecent([{ ...page, at: Date.now() }, ...readRecent().filter((p) => p.url !== page.url)])
}

function forgetPage(url: string) {
  writeRecent(readRecent().filter((p) => p.url !== url))
}

/** Clears the pages offered again, with the browsing data. */
function forgetPages() {
  writeRecent([])
}

/**
 * What is laid over the page and would hide under the view: menus, popovers, dialogs, and views
 * over the whole window (`data-overlay`: the computer expanded, teaching a task).
 */
const COVERS =
  '[data-radix-popper-content-wrapper], [role="dialog"], [role="alertdialog"], [data-overlay]'

function overlaps(a: DOMRect, b: DOMRect) {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
}

async function dataUrlFile(dataUrl: string, name: string) {
  const blob = await (await fetch(dataUrl)).blob()
  return new File([blob], name, { type: blob.type || 'image/png' })
}

export type BrowserTabProps = {
  threadId: string
  /** The tab's own id: the app's view goes by it. */
  id: string
  /** Where it was left; none for a new tab. */
  url?: string
  /** In front, the panel open and beside the thread. */
  shown: boolean
  /** What it went to: its address, title and icon, for its tab and next time. */
  onChange: (change: { url?: string; title?: string; favicon?: string }) => void
  /** A page asked for a new window: a new tab. */
  onOpenTab: (url: string) => void
  onClose: () => void
  /** An element clicked in the page, to the composer; without it, not offered. */
  onPick?: PickHandlers
  /** A picture of the page, to the composer; without it, not offered. */
  onAttach?: (file: File) => void
}

export function BrowserPanel({
  threadId,
  id,
  url,
  shown: shownHere,
  onChange,
  onOpenTab,
  onClose,
  onPick,
  onAttach,
}: BrowserTabProps) {
  const area = useRef<HTMLDivElement>(null)
  // Its thread away (kept while another shows): the app's view hidden, the page as it was.
  const away = useSideAway()
  const shown = shownHere && !away
  const [nav, setNav] = useState<BrowserNav>({
    ...(url && { url }),
    canGoBack: false,
    canGoForward: false,
    loading: false,
  })
  const [focusKey, setFocusKey] = useState<number | undefined>(url ? undefined : 0)
  const [picking, setPicking] = useState(false)
  // A still picture of the view while something of the page covers it.
  const [frozen, setFrozen] = useState<string>()
  const [covered, setCovered] = useState(false)
  const [discarded, setDiscarded] = useState(0)
  const [recent, setRecent] = useState<RecentPage[]>([])
  const [now, setNow] = useState(0)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onOpenTabRef = useRef(onOpenTab)
  onOpenTabRef.current = onOpenTab

  // Its state as the app sends it: for the bar, the tab and the pages offered again.
  useEffect(() => {
    const app = browser()
    if (!app) return
    const offState = app.onState((state: BrowserState) => {
      if (state.id !== id) return
      // Let go by the app (too many live, or it crashed): laid out again, it loads anew.
      if (state.discarded) return setDiscarded((n) => n + 1)
      setNav({
        ...(state.url && state.url !== 'about:blank' && { url: state.url }),
        canGoBack: state.canGoBack,
        canGoForward: state.canGoForward,
        loading: state.loading,
      })
      if (!state.url || state.url === 'about:blank') return
      const favicon = state.favicon && /^https?:/.test(state.favicon) ? state.favicon : undefined
      onChangeRef.current({
        url: state.url,
        ...(state.title && { title: state.title }),
        ...(favicon && { favicon }),
      })
      if (!state.loading)
        rememberPage({
          url: state.url,
          ...(state.title && { title: state.title }),
          ...(favicon && { favicon }),
        })
    })
    const offOpen = app.onOpenTab((request) => {
      if (request.from === id) onOpenTabRef.current(request.url)
    })
    const offFocus = app.onFocusAddress((from) => {
      if (from === id) setFocusKey((k) => (k ?? 0) + 1)
    })
    return () => {
      offState()
      offOpen()
      offFocus()
    }
  }, [id])

  // A new tab lists the pages opened lately.
  useEffect(() => {
    if (nav.url || !shown) return
    setRecent(readRecent())
    setNow(Date.now())
  }, [nav.url, shown])

  // Something of the page over the view: the view goes, a picture of it in its place.
  useEffect(() => {
    if (!shown || !nav.url) return
    const check = () => {
      const box = area.current?.getBoundingClientRect()
      if (!box) return
      const over = [...document.querySelectorAll<HTMLElement>(COVERS)].some((el) => {
        // A tooltip is left under it: freezing the page on each hover would flicker.
        if (el.querySelector('[data-slot="tooltip-content"], [role="tooltip"]')) return false
        const rect = el.getBoundingClientRect()
        // A menu not placed yet waits above the window (Radix's popper): it may come over the
        // view, so the view goes from its first frame, and comes back once it is placed away.
        return rect.bottom <= 0 || overlaps(rect, box)
      })
      setCovered(over)
    }
    check()
    // Menus come in the page, then move into place by their style: both are watched, checked
    // once a frame at most.
    let frame = 0
    const later = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0
          check()
        })
    }
    const observer = new MutationObserver(later)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'data-state'],
    })
    return () => {
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
    }
  }, [shown, nav.url])

  // Laid where the panel leaves room for it, as it moves; hidden while not shown or covered.
  // Its latest address: the view is made on it when the app has none (new, or let go).
  const latestUrl = useRef(nav.url)
  latestUrl.current = nav.url
  const place = useCallback(() => {
    const app = browser()
    const box = area.current?.getBoundingClientRect()
    if (!app || !box) return
    app.show(
      id,
      { x: box.left, y: box.top, width: box.width, height: box.height },
      latestUrl.current,
    )
  }, [id])
  useLayoutEffect(() => {
    const app = browser()
    if (!app) return
    if (!shown || !nav.url) return void app.hide(id)
    if (covered) {
      // The picture on screen first, then the view goes: hidden before it painted, neither
      // showed for a frame or two, and the page flickered on each menu.
      let gone = false
      void (async () => {
        const picture = await app.freeze(id)
        if (gone) return
        if (picture) {
          const image = new Image()
          image.src = picture
          await image.decode().catch(() => undefined)
          if (gone) return
          setFrozen(picture)
          await new Promise((painted) =>
            requestAnimationFrame(() => requestAnimationFrame(painted)),
          )
          if (gone) return
        }
        app.hide(id)
      })()
      return () => {
        gone = true
      }
    }
    // The view back first, then the picture under it goes, once the view is surely over it.
    place()
    const unfreeze = setTimeout(() => setFrozen(undefined), 150)
    const el = area.current
    if (!el) return () => clearTimeout(unfreeze)
    let frame = 0
    const again = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0
          place()
        })
    }
    const observer = new ResizeObserver(again)
    observer.observe(el)
    window.addEventListener('resize', again)
    // The panel slides in, or the page scrolls it: placed again once it settles.
    const settle = setTimeout(again, 250)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', again)
      clearTimeout(settle)
      clearTimeout(unfreeze)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [shown, nav.url, covered, discarded, id, place])
  // Leaving the thread hides it; it stays in the app for when the thread shows again.
  useEffect(() => () => browser()?.hide(id), [id])

  // ⌘L puts the keyboard in the address while the tab shows.
  useEffect(() => {
    if (!shown) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.code !== 'KeyL') return
      e.preventDefault()
      setFocusKey((k) => (k ?? 0) + 1)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [shown])

  const navigate = (to: string) => {
    const app = browser()
    if (!app) return
    if (!nav.url) {
      // The first page: the view is made on it, once laid out.
      setNav((n) => ({ ...n, url: to, loading: true }))
      onChange({ url: to })
      return
    }
    app.navigate(id, to)
  }

  const pick = async () => {
    const app = browser()
    if (!app || !onPick) return
    if (picking) {
      app.cancelPick(id)
      return setPicking(false)
    }
    setPicking(true)
    try {
      const picked = await app.pick(id)
      if (!picked) return
      const pickId = Math.random().toString(36).slice(2, 10)
      onPick.element(pickId, {
        label: picked.label.slice(0, 200),
        page: picked.page,
        selector: picked.selector,
        html: picked.html,
        ...(picked.size && { size: picked.size }),
        ...(picked.text && { text: picked.text }),
      })
      const image = picked.image ? await dataUrlFile(picked.image, 'element.png') : undefined
      onPick.picture(pickId, image)
    } finally {
      setPicking(false)
    }
  }

  const capture = async () => {
    const app = browser()
    if (!app || !onAttach) return
    const picture = await app.capture(id)
    if (!picture) return
    const host = nav.url ? new URL(nav.url).hostname.replace(/^www\./, '') : 'page'
    onAttach(await dataUrlFile(picture, `${host}-${Date.now()}.png`))
  }

  return (
    <SidePanel
      aria-label="Browser"
      name={BROWSER_PANEL}
      hidden={!shown}
      onClose={onClose}
      rememberFull={`brigade:browser-full:${threadId}`}
    >
      <BrowserBar
        nav={nav}
        {...(focusKey !== undefined && { focusKey })}
        picking={picking}
        onNavigate={navigate}
        onBack={() => browser()?.back(id)}
        onForward={() => browser()?.forward(id)}
        onReload={() => (nav.loading ? browser()?.stop(id) : browser()?.reload(id))}
        {...(onPick && { onPick: () => void pick() })}
        {...(onAttach && { onCapture: () => void capture() })}
        onOpenOutside={() => browser()?.openExternal(id)}
        onClearData={() => {
          forgetPages()
          setRecent([])
          void browser()?.clearData()
        }}
      />
      {nav.url ? (
        <div ref={area} className="relative min-h-0 flex-1 border-t bg-background">
          {frozen && (
            // eslint-disable-next-line @next/next/no-img-element -- a picture of the view, a data URL
            <img
              src={frozen}
              alt=""
              className="absolute inset-0 size-full object-cover object-top-left"
            />
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col border-t">
          <RecentPages
            pages={recent}
            now={now}
            onOpen={navigate}
            onForget={(page) => {
              forgetPage(page)
              setRecent(readRecent())
            }}
          />
        </div>
      )}
    </SidePanel>
  )
}

/** Its tab closed: the app's view goes for good. */
export const closeBrowserTab = (id: string) => browser()?.close(id)
