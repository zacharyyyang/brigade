// Browser tabs in the dashboard window. The dashboard draws a Browser tab's bar (its tabs, back,
// forward, reload, its address) and leaves an empty rectangle under it; the app lays a page of
// Chromium's own (a WebContentsView) exactly over that rectangle, and moves, hides and shows it
// as the dashboard asks (`window.brigadeDesktop.browser`, preload.ts; its rules, browser-rules.ts).
//
// The tabs' pages are websites like any other: they share one session of their own (their
// cookies stay across launches, apart from the dashboard's), get no bridge, load only http(s),
// open other apps' links (mailto:, zoommtg:) only as the person allows, and use the camera, the
// microphone or the location only once the person said yes. They sit above the dashboard's page
// and below the find bar (find.ts), which finds in the tab with the keyboard.
import {
  app,
  type BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  Menu,
  type MenuItemConstructorOptions,
  session,
  type Session,
  shell,
  type WebContents,
  WebContentsView,
} from 'electron'
import { CANCEL_PICK_SCRIPT, PICK_SCRIPT, PICK_WORLD, type RawPick } from './browser-pick.js'
import {
  type Ask,
  asks,
  check,
  chromeHints,
  chromeUserAgent,
  clip,
  decide,
  type Destination,
  destination,
  question,
  type TabKey,
  tabKey,
  tabUrl,
  toDiscard,
  validId,
  validRect,
  viewBounds,
} from './browser-rules.js'
import type { BrowserPicked, BrowserRect, BrowserState } from './browser-types.js'
import { anchorFind, closeFind, findAgain, findOpen, findTarget, openFind } from './find.js'

/** The tabs' session: their own cookies and storage, kept across launches. */
const PARTITION = 'persist:brigade-browser'

type Tab = {
  id: string
  view: WebContentsView
  contents: WebContents
  /** The address it was made on, until its page has one. */
  url: string
  /** The dashboard asked to show it (`show`), and has not hidden it since. */
  shown: boolean
  /** Its rectangle in the dashboard's page, as last sent. */
  rect?: BrowserRect
  /** When it was last shown: the one shown longest ago gives way first. */
  shownAt: number
  favicon?: string
  /** Ends the pick running in it, with nothing. */
  picking?: () => void
  /** When it last opened another app: a page that keeps trying gets one in two seconds. */
  leftAt?: number
}

/** The dashboard window, and its page's view the tabs lie over. */
let host: { window: BrowserWindow; page: WebContentsView } | undefined
const tabs = new Map<string, Tab>()
/** Tabs let go (too many live, or crashed): what they last showed, sent again until shown. */
const discarded = new Map<string, BrowserState>()
let shows = 0
/** The tab that had the keyboard last, until the dashboard's page took it back. */
let focused: string | undefined

const pageContents = () =>
  host && !host.page.webContents.isDestroyed() ? host.page.webContents : undefined

const liveWindow = () => (host && !host.window.isDestroyed() ? host.window : undefined)

function toPage(channel: string, payload: unknown) {
  pageContents()?.send(`brigade:browser:${channel}`, payload)
}

/** Each tab's place in the dashboard window, above its page; called once the window has it. */
export function attachBrowsers(window: BrowserWindow, page: WebContentsView) {
  for (const tab of [...tabs.values()]) destroy(tab)
  discarded.clear()
  host = { window, page }
  const contents = page.webContents
  // Another page, or the same one again: it shows the tabs it has once it is up.
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) hideAll()
  })
  contents.on('render-process-gone', () => hideAll())
  contents.on('focus', () => {
    focused = undefined
  })
  window.on('closed', () => {
    if (host?.window !== window) return
    for (const tab of [...tabs.values()]) destroy(tab)
    discarded.clear()
    host = undefined
  })
}

/** The dashboard's view moved or the window resized: each tab shown goes back over its rectangle. */
export function placeBrowsers() {
  for (const tab of tabs.values()) if (tab.shown) place(tab)
}

/** The tab with the keyboard, while it shows: the menu's Reload, Zoom and Find act on it. */
export function focusedBrowser(): WebContents | undefined {
  const tab = focused ? tabs.get(focused) : undefined
  return tab?.shown && !tab.contents.isDestroyed() ? tab.contents : undefined
}

/** What gets the keyboard as the window comes to the front: the tab that had it, else `page`. */
export const keyboardTarget = (page: WebContents) => focusedBrowser() ?? page

// The session, set up once: what sites may use, a user agent sites take for Chrome's.

let tabSession: Session | undefined
/** The person's answers, by origin and what was asked ("https://meet.google.com camera"),
 * until the app quits. */
const answers = new Map<string, boolean>()
const asking = new Map<string, Promise<boolean>>()
let dialogs = Promise.resolve()

function originOf(url: string | undefined) {
  try {
    const { origin, protocol } = new URL(url ?? '')
    return protocol === 'http:' || protocol === 'https:' ? origin : undefined
  } catch {
    return undefined
  }
}

function browserSession() {
  if (tabSession) return tabSession
  const ses = session.fromPartition(PARTITION)
  ses.setUserAgent(chromeUserAgent(ses.getUserAgent(), app.getName()))
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    // A link to another app that reached Chromium: it opens as any other does, or not at all.
    if (permission === 'openExternal') {
      callback(false)
      const tab = tabOf(contents)
      const url = 'externalURL' in details ? details.externalURL : undefined
      if (tab && url && details.isMainFrame) leave(tab, url)
      return
    }
    const origin = originOf(details.requestingUrl || contents.getURL())
    const wants = asks(permission, 'mediaTypes' in details ? details.mediaTypes : undefined)
    const rule = origin ? decide(permission, wants, remembered(origin)) : 'deny'
    if (rule !== 'ask' || !origin) return callback(rule === 'allow')
    ask(origin, wants).then(callback, () => callback(false))
  })
  ses.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    const origin = originOf(details.requestingUrl || requestingOrigin)
    if (!origin) return permission === 'fullscreen' || permission === 'clipboard-sanitized-write'
    return check(permission, details.mediaType, remembered(origin))
  })
  // Downloads: Electron's own save dialog, as nothing handles `will-download`.
  tabSession = ses
  return ses
}

const remembered = (origin: string) => (ask: Ask) => answers.get(`${origin} ${ask}`)

/** Asks the person, one question at a time, once for the same request of the same site. */
function ask(origin: string, wants: Ask[]): Promise<boolean> {
  const key = `${origin} ${wants.join(',')}`
  const pending = asking.get(key)
  if (pending) return pending
  const answer = dialogs.then(async () => {
    // Answered meanwhile, for another of its requests.
    const known = wants.map(remembered(origin))
    if (known.some((a) => a === false)) return false
    if (known.every((a) => a === true)) return true
    const window = liveWindow()
    if (!window) return false
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      message: question(new URL(origin).host, wants),
      detail: 'Brigade remembers your answer until you quit it.',
      buttons: ['Allow', "Don't Allow"],
      // Enter, typed just as a page asks, never allows.
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    })
    const allowed = response === 0
    for (const want of wants) answers.set(`${origin} ${want}`, allowed)
    return allowed
  })
  dialogs = answer.then(
    () => {},
    () => {},
  )
  asking.set(key, answer)
  void answer.finally(() => asking.delete(key)).catch(() => {})
  return answer
}

/** Another app's link from a tab's page: opened (mailto:, tel:), opened once the person says yes,
 * or dropped. */
function leave(tab: Tab, url: string, where: Destination = destination(url, true)) {
  if (where !== 'open' && where !== 'ask') return
  const now = Date.now()
  if (tab.leftAt && now - tab.leftAt < 2000) return
  tab.leftAt = now
  if (where === 'open') return void shell.openExternal(url).catch(() => {})
  const window = liveWindow()
  if (!window) return
  const scheme = new URL(url).protocol
  const from = originOf(tab.contents.getURL())
  void dialog
    .showMessageBox(window, {
      type: 'question',
      message: `Open this “${scheme}” link in another app?`,
      detail: `${from ? new URL(from).host : 'This page'} wants to open it.`,
      buttons: ['Open', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    })
    .then(({ response }) => {
      if (response === 0) return shell.openExternal(url)
    })
    .catch(() => {})
}

const tabOf = (contents: WebContents) => {
  for (const tab of tabs.values()) if (tab.contents === contents) return tab
  return undefined
}

// The tabs.

function state(tab: Tab): BrowserState {
  const { contents } = tab
  const history = contents.navigationHistory
  return {
    id: tab.id,
    url: contents.getURL() || tab.url,
    title: contents.getTitle(),
    ...(tab.favicon && { favicon: tab.favicon }),
    canGoBack: history.canGoBack(),
    canGoForward: history.canGoForward(),
    loading: contents.isLoading(),
  }
}

function sendState(tab: Tab) {
  if (tabs.get(tab.id) !== tab || tab.contents.isDestroyed()) return
  toPage('state', state(tab))
}

function create(id: string, url: string): Tab | undefined {
  const window = liveWindow()
  if (!window || !host) return undefined
  browserSession()
  const view = new WebContentsView({
    webPreferences: {
      partition: PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
      // A page that keeps opening alerts gets a box to stop them.
      safeDialogs: true,
    },
  })
  view.setBackgroundColor('#ffffff')
  view.setVisible(false)
  // Just above the dashboard's page: below the find bar, which stays over everything.
  const index = window.contentView.children.indexOf(host.page)
  if (index >= 0) window.contentView.addChildView(view, index + 1)
  else window.contentView.addChildView(view)
  const tab: Tab = { id, view, contents: view.webContents, url, shown: false, shownAt: 0 }
  tabs.set(id, tab)
  discarded.delete(id)
  follow(tab)
  // Its hints set before the load starts, without waiting on them: the command reaches the
  // page's renderer only once a load has started one, so awaiting it first never loaded.
  void asChrome(tab.contents)
  void tab.contents.loadURL(url).catch(() => {})
  return tab
}

/**
 * The tab says it is Chrome in client hints too, as in its user agent (browserSession): set
 * through the page's DevTools protocol, the one way to set them, before its first page. Not
 * when another debugger holds it already: it then says what Chromium says. The command is sent
 * before the first await, so a load started right after already goes out with them; its answer
 * waits on the page's renderer, which only that load makes.
 */
async function asChrome(contents: Electron.WebContents) {
  try {
    if (!contents.debugger.isAttached()) contents.debugger.attach('1.3')
    await contents.debugger.sendCommand('Emulation.setUserAgentOverride', {
      userAgent: browserSession().getUserAgent(),
      userAgentMetadata: chromeHints(
        process.versions.chrome,
        process.platform,
        process.arch,
        process.platform === 'darwin' ? process.getSystemVersion() : '',
      ),
    })
  } catch {
    // Attached elsewhere, or the tab went: its own hints.
  }
}

/** What a tab's page does: where it goes, what it asks for, the keys it takes. */
function follow(tab: Tab) {
  const { contents, id } = tab
  const changed = () => sendState(tab)
  contents.on('did-start-loading', changed)
  contents.on('did-stop-loading', changed)
  contents.on('did-navigate', () => {
    tab.favicon = undefined
    changed()
  })
  contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => isMainFrame && changed())
  contents.on('page-title-updated', changed)
  contents.on('page-favicon-updated', (_event, favicons) => {
    const icon = favicons.find((f) => /^(https?:|data:image\/)/i.test(f) && f.length < 100_000)
    if (icon === tab.favicon) return
    tab.favicon = icon
    changed()
  })
  // Another document: a pick in the old one ends.
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) tab.picking?.()
  })
  contents.on('will-frame-navigate', (event) => {
    const where = destination(event.url, event.isMainFrame)
    if (where === 'view') return
    event.preventDefault()
    if (event.isMainFrame) leave(tab, event.url, where)
  })
  contents.on('will-redirect', (event) => {
    const where = destination(event.url, event.isMainFrame)
    if (where === 'view') return
    event.preventDefault()
    if (event.isMainFrame) leave(tab, event.url, where)
  })
  // A new window: a new tab, which the dashboard opens. A popup (window.open with a size: a
  // sign-in with Google, GitHub…) is a window of its own instead, on the page's session: the
  // page waits on it through window.opener, which a tab of its own would not have.
  contents.setWindowOpenHandler(({ url, disposition }) => {
    const where = destination(url, true)
    if (disposition === 'new-window' && where === 'view')
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 720,
          autoHideMenuBar: true,
          webPreferences: {
            partition: PARTITION,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: false,
            safeDialogs: true,
          },
        },
      }
    if (where === 'view' && url !== 'about:blank') toPage('open-tab', { url, from: id })
    else leave(tab, url, where)
    return { action: 'deny' }
  })
  // The popup keeps to the web, as the page does, and opens nothing further of its own.
  contents.on('did-create-window', (popup) => {
    const guard = (event: { url: string; preventDefault: () => void }) => {
      if (destination(event.url, true) !== 'view') event.preventDefault()
    }
    popup.webContents.on('will-navigate', guard)
    popup.webContents.on('will-redirect', guard)
    popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  })
  contents.on('before-input-event', (event, input) => {
    if (
      input.type === 'keyDown' &&
      input.key === 'Escape' &&
      findOpen() &&
      findTarget() === contents
    ) {
      event.preventDefault()
      return closeFind()
    }
    const key = tabKey(input, process.platform)
    if (!key) return
    event.preventDefault()
    press(tab, key)
  })
  contents.on('context-menu', (_event, params) => contextMenu(tab, params))
  contents.on('focus', () => {
    focused = id
  })
  // Its page crashed or was killed: let go, and loaded again on the next `show`.
  contents.on('render-process-gone', () => {
    if (tabs.get(id) === tab) discard(tab)
  })
}

function press(tab: Tab, key: TabKey) {
  const { contents } = tab
  const history = contents.navigationHistory
  switch (key) {
    case 'address': {
      const page = pageContents()
      page?.focus()
      toPage('focus-address', tab.id)
      return
    }
    case 'reload':
      return contents.reload()
    case 'hard-reload':
      return contents.reloadIgnoringCache()
    case 'back':
      if (history.canGoBack()) history.goBack()
      return
    case 'forward':
      if (history.canGoForward()) history.goForward()
      return
    case 'find':
      return void openFind(contents)
    case 'find-next':
      return void findAgain(true, contents)
    case 'find-previous':
      return void findAgain(false, contents)
  }
}

/** Right click in a tab's page: what a browser offers there, in short. */
function contextMenu(tab: Tab, params: Electron.ContextMenuParams) {
  const window = liveWindow()
  if (!window) return
  const mac = process.platform === 'darwin'
  const t = (title: string, sentence: string) => (mac ? title : sentence)
  const { contents } = tab
  const items: MenuItemConstructorOptions[] = []
  const section = (more: MenuItemConstructorOptions[]) => {
    if (!more.length) return
    if (items.length) items.push({ type: 'separator' })
    items.push(...more)
  }
  const link = params.linkURL
  if (link && destination(link, true) === 'view')
    section([
      {
        label: t('Open Link in New Tab', 'Open link in new tab'),
        click: () => toPage('open-tab', { url: link, from: tab.id }),
      },
      { label: t('Copy Link', 'Copy link'), click: () => clipboard.writeText(link) },
    ])
  if (params.mediaType === 'image' && params.srcURL)
    section([
      {
        label: t('Copy Image', 'Copy image'),
        click: () => contents.copyImageAt(params.x, params.y),
      },
    ])
  if (params.isEditable)
    section([
      { role: 'cut', enabled: params.editFlags.canCut },
      { role: 'copy', enabled: params.editFlags.canCopy },
      { role: 'paste', enabled: params.editFlags.canPaste },
      { role: 'selectAll' },
    ])
  else if (params.selectionText) section([{ role: 'copy' }])
  if (!items.length) {
    const history = contents.navigationHistory
    section([
      { label: 'Back', enabled: history.canGoBack(), click: () => history.goBack() },
      { label: 'Forward', enabled: history.canGoForward(), click: () => history.goForward() },
      { label: 'Reload', click: () => contents.reload() },
    ])
  }
  section([
    {
      label: t('Inspect Element', 'Inspect'),
      click: () => !contents.isDestroyed() && contents.inspectElement(params.x, params.y),
    },
  ])
  Menu.buildFromTemplate(items).popup({ window })
}

/** Puts a tab over its rectangle, or hides it while nothing of it would show. */
function place(tab: Tab) {
  const page = host?.page
  if (!page || page.webContents.isDestroyed() || !tab.rect) return
  const bounds = viewBounds(tab.rect, page.getBounds(), page.webContents.getZoomFactor())
  if (!bounds) {
    tab.view.setVisible(false)
    anchorFind(tab.contents, undefined)
    return
  }
  tab.view.setBounds(bounds)
  tab.view.setVisible(true)
  anchorFind(tab.contents, bounds)
}

function show(id: string, rect: BrowserRect, url: string | undefined) {
  let tab = tabs.get(id)
  let created = false
  if (!tab) {
    if (!url) {
      // Let go: the dashboard sends its address again.
      const last = discarded.get(id)
      toPage('state', {
        ...(last ?? { id, url: '', title: '', canGoBack: false, canGoForward: false }),
        loading: false,
        discarded: true,
      } satisfies BrowserState)
      return
    }
    tab = create(id, url)
    if (!tab) return
    created = true
  }
  tab.shown = true
  tab.rect = rect
  tab.shownAt = ++shows
  place(tab)
  if (created) {
    const live = [...tabs.values()].map((t) => ({ id: t.id, visible: t.shown, shownAt: t.shownAt }))
    for (const gone of toDiscard(live, id)) {
      const other = tabs.get(gone)
      if (other) discard(other)
    }
  }
  sendState(tab)
}

function hide(tab: Tab) {
  tab.picking?.()
  const hadKeyboard = !tab.contents.isDestroyed() && tab.contents.isFocused()
  tab.shown = false
  tab.view.setVisible(false)
  anchorFind(tab.contents, undefined)
  // The keyboard goes back to the dashboard rather than to a page no one sees.
  if (hadKeyboard) pageContents()?.focus()
}

function hideAll() {
  for (const tab of tabs.values()) if (tab.shown) hide(tab)
}

/** Lets a tab's page go, keeping what it showed: the next `show` passes its address again. */
function discard(tab: Tab) {
  const last = { ...state(tab), loading: false, discarded: true }
  discarded.set(tab.id, last)
  destroy(tab)
  toPage('state', last)
}

function destroy(tab: Tab) {
  tab.picking?.()
  if (tabs.get(tab.id) === tab) tabs.delete(tab.id)
  if (focused === tab.id) focused = undefined
  if (tab.contents.isDestroyed()) return
  anchorFind(tab.contents, undefined)
  const window = liveWindow()
  if (window) window.contentView.removeChildView(tab.view)
  // Closed with its debugger still attached (asChrome), the app crashes: let it go first.
  try {
    if (tab.contents.debugger.isAttached()) tab.contents.debugger.detach()
  } catch {}
  tab.contents.close()
}

const image = (picture: Electron.NativeImage) =>
  picture.isEmpty() ? undefined : picture.toDataURL()

async function capture(tab: Tab) {
  if (tab.contents.isDestroyed()) return undefined
  try {
    return image(await tab.contents.capturePage())
  } catch {
    return undefined
  }
}

async function pick(tab: Tab): Promise<BrowserPicked | undefined> {
  if (!tab.shown) return undefined
  tab.picking?.()
  const { contents } = tab
  contents.focus()
  let stop = () => {}
  const stopped = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined)
  })
  const end = () => {
    if (!contents.isDestroyed())
      void contents
        .executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: CANCEL_PICK_SCRIPT }])
        .catch(() => {})
    stop()
  }
  tab.picking = end
  try {
    const raw: unknown = await Promise.race([
      contents
        .executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: PICK_SCRIPT }], true)
        .catch(() => undefined),
      stopped,
    ])
    if (!raw || typeof raw !== 'object' || tab.picking !== end) return undefined
    return await describe(tab, raw as RawPick)
  } finally {
    if (tab.picking === end) tab.picking = undefined
  }
}

/** What the page's picker sent, checked and clipped, with a picture of the element. */
async function describe(tab: Tab, raw: RawPick): Promise<BrowserPicked | undefined> {
  const label = clip(raw.label, 200)
  const selector = clip(raw.selector, 1000)
  const html = clip(raw.html, 4000)
  if (!label || !selector || html === undefined || tab.contents.isDestroyed()) return undefined
  const picked: BrowserPicked = {
    label,
    page: clip(tab.contents.getURL(), 8192) ?? '',
    selector,
    html,
  }
  const size = clip(raw.size, 40)
  if (size) picked.size = size
  const text = clip(raw.text, 500)
  if (text) picked.text = text
  const rect = validRect(raw.rect)
  if (rect) {
    // The page's CSS pixels to the view's, at the page's zoom.
    const zoom = tab.contents.getZoomFactor()
    const area = {
      x: Math.floor(rect.x * zoom),
      y: Math.floor(rect.y * zoom),
      width: Math.ceil(rect.width * zoom),
      height: Math.ceil(rect.height * zoom),
    }
    if (area.width >= 1 && area.height >= 1)
      try {
        const drawn = image(await tab.contents.capturePage(area))
        if (drawn) picked.image = drawn
      } catch {}
  }
  return picked
}

async function clearData() {
  const ses = browserSession()
  await ses.clearStorageData()
  await ses.clearCache()
  await ses.clearAuthCache()
  answers.clear()
}

/**
 * What the dashboard's page asks of its tabs (preload.ts), from that page alone: `allowed` says
 * the request comes from the dashboard window's top frame, on the dashboard's site (ipc.ts).
 */
export function registerBrowser(allowed: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean) {
  const fromPage = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    allowed(event) && event.sender === pageContents()
  const on = (name: string, handle: (id: string, ...args: unknown[]) => void) =>
    ipcMain.on(`brigade:browser:${name}`, (event, id: unknown, ...args: unknown[]) => {
      if (fromPage(event) && validId(id)) handle(id, ...args)
    })
  const answer = <R>(name: string, handle: (...args: unknown[]) => Promise<R>) =>
    ipcMain.handle(`brigade:browser:${name}`, (event, ...args: unknown[]) => {
      if (!fromPage(event)) throw new Error('Not allowed.')
      return handle(...args)
    })
  const tab = (id: unknown) => (validId(id) ? tabs.get(id) : undefined)

  on('show', (id, rect, url) => {
    const at = validRect(rect)
    if (at) show(id, at, tabUrl(url))
  })
  on('hide', (id) => {
    const found = tabs.get(id)
    if (found?.shown) hide(found)
  })
  on('navigate', (id, url) => {
    const found = tabs.get(id)
    const to = tabUrl(url)
    if (!found || !to) return
    void found.contents.loadURL(to).catch(() => {})
    // As a browser does once an address is typed: the keyboard goes to the page.
    if (found.shown) found.contents.focus()
  })
  on('back', (id) => {
    const history = tabs.get(id)?.contents.navigationHistory
    if (history?.canGoBack()) history.goBack()
  })
  on('forward', (id) => {
    const history = tabs.get(id)?.contents.navigationHistory
    if (history?.canGoForward()) history.goForward()
  })
  on('reload', (id) => tabs.get(id)?.contents.reload())
  on('stop', (id) => tabs.get(id)?.contents.stop())
  on('close', (id) => {
    const found = tabs.get(id)
    if (found) destroy(found)
    discarded.delete(id)
  })
  on('cancel-pick', (id) => tabs.get(id)?.picking?.())
  on('open-external', (id) => {
    const url = tabs.get(id)?.contents.getURL() ?? discarded.get(id)?.url
    const to = tabUrl(url)
    if (to && to !== 'about:blank') void shell.openExternal(to).catch(() => {})
  })

  answer('freeze', async (id) => {
    const found = tab(id)
    if (!found?.shown) return undefined
    // The dashboard hides the view itself once the picture is on screen in its place: hidden
    // here, the place was empty for a frame or two, and the page flickered on each menu.
    return capture(found)
  })
  answer('capture', async (id) => {
    const found = tab(id)
    return found ? capture(found) : undefined
  })
  answer('pick', async (id) => {
    const found = tab(id)
    return found ? pick(found) : undefined
  })
  answer('clear-data', () => clearData())
}
