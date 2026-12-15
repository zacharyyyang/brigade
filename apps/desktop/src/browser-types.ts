// What the dashboard's page sees of the browser tabs Brigade.app lays over it (browser.ts), as
// `window.brigadeDesktop.browser` (preload.ts). apps/web declares the same types for its side
// (apps/web/lib/desktop-bridge.ts): keep them in step.

/** A rectangle of the dashboard's page, in its CSS pixels (what getBoundingClientRect gives). */
export type BrowserRect = { x: number; y: number; width: number; height: number }

/** Where a browser tab is, sent on each change (loading, a new address, a title, an icon). */
export type BrowserState = {
  id: string
  url: string
  title: string
  /** The page's icon's address, once it gave one. */
  favicon?: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
  /**
   * The app let the page go to keep memory (more than six tabs live), or it crashed: the next
   * `show` passes its `url` again, which loads it anew.
   */
  discarded?: boolean
}

/** An element the person clicked in a page (`pick`). */
export type BrowserPicked = {
  /** Its tag and first class, after the link or button it is in: "button.primary", "a › span". */
  label: string
  /** The page's full address. */
  page: string
  /** A CSS selector that finds it. */
  selector: string
  /** Its size in the page, "672×419". */
  size?: string
  /** Its text, clipped to 500 characters. */
  text?: string
  /** Its HTML, clipped to 4000 characters. */
  html: string
  /** A picture of it as a PNG data URL, when it could be drawn. */
  image?: string
}

/** A page asked for a new window (a link with target=_blank, window.open): a new tab for it. */
export type BrowserOpenTab = { url: string; from: string }

export type BrowserBridge = {
  /** Shows the view at rect (CSS px in the page), creating it on url when missing or discarded. */
  show(id: string, rect: BrowserRect, url?: string): void
  hide(id: string): void
  /** A picture of the view (PNG data URL), shown in its place while a menu is open over it: the page hides the view once it shows. */
  freeze(id: string): Promise<string | undefined>
  navigate(id: string, url: string): void
  back(id: string): void
  forward(id: string): void
  reload(id: string): void
  stop(id: string): void
  /** Destroys it: its tab closed. */
  close(id: string): void
  /** The visible page as a PNG data URL. */
  capture(id: string): Promise<string | undefined>
  /** Lets the person click an element in the page (outline on hover, Esc cancels); resolves with it or undefined. */
  pick(id: string): Promise<BrowserPicked | undefined>
  cancelPick(id: string): void
  /** Its page in the system's browser. */
  openExternal(id: string): void
  /** Clears cookies, storage and cache of the browser session, and the sites' permissions. */
  clearData(): Promise<void>
  onState(handler: (state: BrowserState) => void): () => void
  /** A page asked for a new window: open it as a new tab. */
  onOpenTab(handler: (request: BrowserOpenTab) => void): () => void
  /** ⌘L in a view: put the keyboard in that tab's address. */
  onFocusAddress(handler: (id: string) => void): () => void
}
