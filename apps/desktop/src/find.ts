// Find in the dashboard's page (⌘F; Ctrl+F on Windows and Linux), as in a browser: a small bar
// over the page's top right, with what it found ("2/7") and the next and previous ones. The bar
// is a view of its own (page/find.html) over the dashboard's, so the search never finds the
// words typed in its own field, and the dashboard's page is left as it is.
//
// The dashboard's page opens it (preload.ts: ⌘F the page itself left alone, so a code editor's
// own search still wins), and on macOS the Edit menu (menu.ts). A browser tab laid over the
// dashboard (browser.ts) opens it too, with the keyboard in it: the bar then finds in that tab's
// page, at its top right, until it opens for another page.
import { join } from 'node:path'
import {
  type BrowserWindow,
  ipcMain,
  type IpcMainEvent,
  type Rectangle,
  WebContentsView,
  type WebContents,
} from 'electron'

/** The bar's view: its card, and room around it for the card's shadow. */
export const FIND_SIZE = { width: 372, height: 60 }
/** Below the dashboard's top bar, at its right. */
const TOP = 40
const RIGHT = 6

type Bar = {
  view: WebContentsView
  /** The bar's own page. */
  own: WebContents
  /** The dashboard's page. */
  page: WebContents
  /** The page it searches: the dashboard's, or a browser tab's (browser.ts). */
  target: WebContents
  /** Where the dashboard's view is in the window. */
  bounds?: Rectangle
  ready: Promise<void>
  open: boolean
  text: string
  /** The last search asked: results of older ones are dropped. */
  request: number
  /** The page changed since the last search started: the next one starts over. */
  stale: boolean
}

let bar: Bar | undefined
let dark = true

/** Where each browser tab shows in the window, while it does: the bar goes over its top right. */
const anchors = new WeakMap<WebContents, Rectangle>()
/** The pages whose results and navigations the bar follows. */
const watched = new WeakSet<WebContents>()

const live = () => (bar && !bar.own.isDestroyed() && !bar.page.isDestroyed() ? bar : undefined)

/** Adds the bar, hidden, to the dashboard window, over `page`. */
export function attachFind(window: BrowserWindow, page: WebContents) {
  const view = new WebContentsView({
    webPreferences: {
      preload: join(__dirname, 'find-preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  view.setBackgroundColor('#00000000')
  view.setVisible(false)
  window.contentView.addChildView(view)
  const own = view.webContents
  own.on('will-navigate', (event) => event.preventDefault())
  own.setWindowOpenHandler(() => ({ action: 'deny' }))
  const ready = new Promise<void>((resolve) => own.once('did-finish-load', () => resolve()))
  void own.loadFile(join(__dirname, '..', 'page', 'find.html'))
  void ready.then(() => !own.isDestroyed() && own.send('find:theme', dark))

  const state: Bar = {
    view,
    own,
    page,
    target: page,
    ready,
    open: false,
    text: '',
    request: 0,
    stale: false,
  }
  bar = state
  watch(page)
  window.on('closed', () => {
    if (bar === state) bar = undefined
    if (!own.isDestroyed()) own.close()
  })
}

/** Follows a page the bar may search: its results, and its navigations, which close the bar. */
function watch(contents: WebContents) {
  if (watched.has(contents)) return
  watched.add(contents)
  contents.on('found-in-page', (_event, result) => {
    const state = live()
    if (!state || state.target !== contents || result.requestId !== state.request) return
    state.own.send('find:result', { active: result.activeMatchOrdinal, matches: result.matches })
  })
  // Another page: what was found went with the old one, and so does the bar, as in a browser.
  contents.on('did-navigate', () => {
    if (live()?.target === contents) closeFind(false)
  })
  // The dashboard moved within its page (another thread): the next search starts over.
  contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    const state = live()
    if (isMainFrame && state?.target === contents) state.stale = true
  })
  contents.once('destroyed', () => {
    const state = bar
    if (state?.target !== contents) return
    if (state.open) closeFind(false)
    state.target = state.page
    placeFind()
  })
}

/** Keeps the bar at the top right of the page it searches, as the window resizes. */
export function placeFind(page?: Rectangle) {
  const state = live()
  if (!state) return
  if (page) state.bounds = page
  const anchor = state.target !== state.page ? anchors.get(state.target) : undefined
  const area = anchor ?? state.bounds
  if (!area) return
  const width = Math.min(FIND_SIZE.width, area.width)
  state.view.setBounds({
    x: area.x + Math.max(0, area.width - width - RIGHT),
    // Below the dashboard's top bar; a tab's page has none of its own.
    y: area.y + (anchor ? RIGHT : TOP),
    width,
    height: FIND_SIZE.height,
  })
}

/**
 * Where a browser tab's page shows in the window, or that it is hidden (undefined): the bar
 * follows it, and closes with it.
 */
export function anchorFind(contents: WebContents, bounds: Rectangle | undefined) {
  if (bounds) anchors.set(contents, bounds)
  else anchors.delete(contents)
  const state = live()
  if (!state || state.target !== contents) return
  if (!bounds && state.open) closeFind(false)
  else placeFind()
}

/** The page the bar searches now. */
export const findTarget = () => live()?.target

/** The bar in the page's theme. */
export function setFindTheme(isDark: boolean) {
  dark = isDark
  const state = live()
  if (state)
    void state.ready.then(() => !state.own.isDestroyed() && state.own.send('find:theme', dark))
}

/**
 * Shows the bar with the keyboard in its field, its text selected to type over, to find in
 * `target`: a browser tab's page, or the dashboard's.
 */
export async function openFind(target?: WebContents) {
  const state = live()
  if (!state) return
  const to = target && !target.isDestroyed() ? target : state.page
  if (to !== state.target) {
    // Another page: the old one's highlights go, and the search starts over in the new one.
    if (state.open && !state.target.isDestroyed()) state.target.stopFindInPage('clearSelection')
    state.target = to
    state.request = 0
    state.stale = true
    watch(to)
    placeFind()
    if (state.open && state.text) search(state, state.text)
  }
  const reopened = !state.open
  state.open = true
  if (reopened) state.page.send('brigade:find-open', true)
  state.view.setVisible(true)
  await state.ready
  if (state.own.isDestroyed() || state.target.isDestroyed()) return
  state.own.focus()
  state.own.send('find:open', state.text)
  // Closing took the highlights away: they come back, from the match it was on.
  if (reopened && state.text) search(state, state.text)
}

/** The next match (⌘G), or the previous one, in `target` (the dashboard's page by default); the
 * bar shows again if it was closed. */
export async function findAgain(forward = true, target?: WebContents) {
  const state = live()
  if (!state) return
  const to = target && !target.isDestroyed() ? target : state.page
  if (!state.open || to !== state.target) return openFind(to)
  step(state, forward)
}

/** Hides the bar; the match it was on stays selected in the page, which gets the keyboard back. */
export function closeFind(focusPage = true) {
  const state = live()
  if (!state || !state.open) return
  state.open = false
  state.page.send('brigade:find-open', false)
  state.view.setVisible(false)
  if (state.target.isDestroyed()) return
  state.target.stopFindInPage('keepSelection')
  if (focusPage) state.target.focus()
}

export const findOpen = () => !!live()?.open

function search(state: Bar, text: string) {
  state.text = text
  state.stale = false
  if (!text) {
    state.request = 0
    state.target.stopFindInPage('clearSelection')
    state.own.send('find:result', { active: 0, matches: 0 })
    return
  }
  state.request = state.target.findInPage(text, { findNext: true })
}

function step(state: Bar, forward: boolean) {
  if (!state.text) return
  if (state.stale) return search(state, state.text)
  state.request = state.target.findInPage(state.text, { forward, findNext: false })
}

/** What the bar's page asks (find-preload.ts), from that page alone. */
export function registerFind() {
  const sender = (event: IpcMainEvent) => {
    const state = live()
    return state && event.sender === state.own ? state : undefined
  }
  ipcMain.on('find:search', (event, text: unknown) => {
    const state = sender(event)
    if (state && typeof text === 'string') search(state, text.slice(0, 1000))
  })
  ipcMain.on('find:step', (event, forward: unknown) => {
    const state = sender(event)
    if (state) step(state, forward !== false)
  })
  ipcMain.on('find:close', (event) => {
    if (sender(event)) closeFind()
  })
}
