// What shows beside a thread: the tabs of its panel (components/side-tabs.tsx), the one in
// front, and whether the panel is open. Per thread, kept in this browser, so going to another
// thread and back, a reload or another day finds the tabs as they were left; the code beside a
// preview is kept apart (lib/code-tabs.ts). The changes are pure functions (sideOpen,
// sideClose…), so the rules hold the same wherever a tab opens from.

/** One tab. Preview, changes, files, computer and details are one each per thread. */
export type SideTab =
  | { kind: 'preview' }
  /**
   * A simulator or emulator: `deviceId` once one is picked or opened there, else its picker.
   * `avd`: an Android emulator's AVD name, which stays when its serial (its id) changes.
   */
  | { kind: 'device'; id: string; deviceId?: string; avd?: string }
  | { kind: 'changes' }
  | { kind: 'files' }
  | { kind: 'computer' }
  | { kind: 'details' }
  /**
   * Shells; `n` names it (Terminal, Terminal 2…). Split, it holds `panes` (the first is `id`)
   * laid out side by side (`row`) or stacked (`column`).
   */
  | { kind: 'terminal'; id: string; n: number; panes?: string[]; split?: TerminalSplit }
  /** A page of the web, in Brigade.app; `url` once it went somewhere. */
  | { kind: 'browser'; id: string; url?: string; title?: string; favicon?: string }
  /** A file the thread names, a library design or app. */
  | { kind: 'file'; path: string; teammateId?: string }
  /** A side chat beside the thread (docs/side-panel.md): a thread of its own, by its id. */
  | { kind: 'side-chat'; id: string }

export type SideKind = SideTab['kind']

export type TerminalSplit = 'row' | 'column'
type TerminalTab = Extract<SideTab, { kind: 'terminal' }>

/** Shells in one terminal tab, at most. */
export const MAX_PANES = 4
/** Shells open beside one thread, at most: the API's cap (apps/api/src/terminal-access.ts). */
export const MAX_SHELLS = 8

export type ThreadSide = { open: boolean; tabs: SideTab[]; active?: string }

export const EMPTY_SIDE: ThreadSide = { open: false, tabs: [] }

/**
 * Its key among the thread's tabs: one per kind, but terminals, pages, devices and files each
 * their own.
 */
export function tabKey(tab: SideTab): string {
  if (
    tab.kind === 'terminal' ||
    tab.kind === 'browser' ||
    tab.kind === 'device' ||
    tab.kind === 'side-chat'
  )
    return `${tab.kind}:${tab.id}`
  if (tab.kind === 'file') return `file:${tab.teammateId ?? ''}:${tab.path}`
  return tab.kind
}

export const activeTab = (side: ThreadSide) => side.tabs.find((t) => tabKey(t) === side.active)

/**
 * Opens a tab, in front: the one already there when it is the same (its key), else a new one
 * after the tab in front, as a browser does.
 */
export function sideOpen(side: ThreadSide, tab: SideTab): ThreadSide {
  const key = tabKey(tab)
  if (side.tabs.some((t) => tabKey(t) === key)) return { ...side, open: true, active: key }
  const at = side.tabs.findIndex((t) => tabKey(t) === side.active)
  const tabs = [...side.tabs]
  tabs.splice(at < 0 ? tabs.length : at + 1, 0, tab)
  return { open: true, tabs, active: key }
}

/** Closes a tab: the one before it comes in front (or after, for the first), as in a browser. */
export function sideClose(side: ThreadSide, key: string): ThreadSide {
  const at = side.tabs.findIndex((t) => tabKey(t) === key)
  if (at < 0) return side
  const tabs = side.tabs.filter((_, i) => i !== at)
  if (side.active !== key) return { ...side, tabs }
  const next = tabs[at - 1] ?? tabs[at]
  return { ...side, tabs, ...(next ? { active: tabKey(next) } : { active: undefined }) }
}

/** Brings a tab in front, the panel open. */
export function sideSelect(side: ThreadSide, key: string): ThreadSide {
  return side.tabs.some((t) => tabKey(t) === key) ? { ...side, open: true, active: key } : side
}

/** Moves a tab before another (`before`), or to the end without one: dragged in the bar. */
export function sideMove(side: ThreadSide, key: string, before?: string): ThreadSide {
  const tab = side.tabs.find((t) => tabKey(t) === key)
  if (!tab || before === key) return side
  const rest = side.tabs.filter((t) => t !== tab)
  const at = before === undefined ? -1 : rest.findIndex((t) => tabKey(t) === before)
  const tabs = at < 0 ? [...rest, tab] : [...rest.slice(0, at), tab, ...rest.slice(at)]
  return tabs.every((t, i) => t === side.tabs[i]) ? side : { ...side, tabs }
}

/** Changes what a tab holds (a page's address and title), not which it is. */
export function sideUpdate(side: ThreadSide, key: string, change: Partial<SideTab>): ThreadSide {
  let changed = false
  const tabs = side.tabs.map((t) => {
    if (tabKey(t) !== key) return t
    const next = { ...t, ...change } as SideTab
    if (tabKey(next) !== key) return t
    changed = JSON.stringify(next) !== JSON.stringify(t)
    return next
  })
  return changed ? { ...side, tabs } : side
}

/**
 * A tab whose file moved (a library document renamed from its menu): it shows it at its new
 * path, in its place and in front if it was. One already open on that path takes over instead.
 */
export function sideRetarget(side: ThreadSide, key: string, tab: SideTab): ThreadSide {
  const at = side.tabs.findIndex((t) => tabKey(t) === key)
  if (at < 0) return side
  const next = tabKey(tab)
  if (next === key) return side
  if (side.tabs.some((t) => tabKey(t) === next)) {
    const closed = sideClose(side, key)
    return side.active === key ? { ...closed, active: next } : closed
  }
  const tabs = side.tabs.map((t, i) => (i === at ? tab : t))
  return { ...side, tabs, ...(side.active === key ? { active: next } : {}) }
}

/** Removes tabs whose surface can no longer show here (no device, no changes…). */
export function sideKeep(side: ThreadSide, keep: (tab: SideTab) => boolean): ThreadSide {
  let next = side
  for (const tab of side.tabs) if (!keep(tab)) next = sideClose(next, tabKey(tab))
  return next
}

/** What a device tab shows, all of it: a device (`deviceId`, `avd`), or none (its picker). */
function tabShows(
  side: ThreadSide,
  key: string,
  shows: { deviceId?: string; avd?: string },
): ThreadSide {
  let changed = false
  const tabs = side.tabs.map((t) => {
    if (t.kind !== 'device' || tabKey(t) !== key) return t
    if (t.deviceId === shows.deviceId && t.avd === shows.avd) return t
    changed = true
    return {
      kind: t.kind,
      id: t.id,
      ...(shows.deviceId && { deviceId: shows.deviceId }),
      ...(shows.avd && { avd: shows.avd }),
    }
  })
  return changed ? { ...side, tabs } : side
}

/**
 * A device opened or picked in a tab (`key`): that tab shows it. Already in another tab, that
 * one comes in front instead, and this one goes if it showed nothing yet. Another device than the
 * tab showed drops the emulator it was for (`avd`): a launch of that emulator no longer takes it.
 */
export function deviceShown(side: ThreadSide, key: string, deviceId: string): ThreadSide {
  const other = side.tabs.find(
    (t) => t.kind === 'device' && t.deviceId === deviceId && tabKey(t) !== key,
  )
  if (other) {
    const tab = side.tabs.find((t) => tabKey(t) === key)
    const next = tab?.kind === 'device' && !tab.deviceId ? sideClose(side, key) : side
    return sideSelect(next, tabKey(other))
  }
  const tab = side.tabs.find((t) => tabKey(t) === key)
  if (tab?.kind === 'device' && tab.deviceId === deviceId) return side
  return tabShows(side, key, { deviceId })
}

/** A tab whose device was closed from its view: back to its picker, for no device. */
export const deviceCleared = (side: ThreadSide, key: string) => tabShows(side, key, {})

/**
 * A device the thread runs, in front: in its own tab, else in a tab showing none yet (the one in
 * front first), else in a new one (`id`).
 *
 * An Android emulator (`avd`, its AVD name) is listed and starts under its AVD name, then runs
 * under a serial that may differ from one boot to the next (`emulator-5554`, then
 * `emulator-5556`), and another emulator may take a serial it had. So its tabs are those of its
 * AVD: under its AVD name, its own (the tab's `avd`, even with no device left), or a serial the
 * thread's events give to it (`avdOf`, for tabs saved without `avd`); the one kept shows it and the
 * others go. A tab on its serial but of another AVD is not its own: it keeps its AVD, and no
 * longer shows a device.
 */
export function sideOpenDevice(
  side: ThreadSide,
  deviceId: string,
  id: string,
  avd?: string,
  avdOf?: (deviceId: string) => string | undefined,
): ThreadSide {
  const shows = { deviceId, ...(avd && { avd }) }
  // Of another emulator, known by both: never this one's.
  const another = (t: Extract<SideTab, { kind: 'device' }>) => !!avd && !!t.avd && t.avd !== avd
  let next = side
  for (const t of side.tabs)
    if (t.kind === 'device' && t.deviceId === deviceId && another(t))
      next = tabShows(next, tabKey(t), { ...(t.avd && { avd: t.avd }) })
  const devices = next.tabs.filter((t) => t.kind === 'device')
  const own = devices.filter(
    (t) =>
      !another(t) &&
      (t.deviceId === deviceId ||
        (!!avd &&
          (t.avd === avd || t.deviceId === avd || (!!t.deviceId && avdOf?.(t.deviceId) === avd)))),
  )
  const front = activeTab(next)
  if (own.length) {
    const kept = own.find((t) => t.deviceId === deviceId) ?? own.find((t) => t === front) ?? own[0]!
    for (const t of own) if (t !== kept) next = sideClose(next, tabKey(t))
    return sideSelect(tabShows(next, tabKey(kept), shows), tabKey(kept))
  }
  const free = (t: SideTab | undefined) => t?.kind === 'device' && !t.deviceId && !t.avd
  const empty = free(front) ? front : devices.find(free)
  if (empty) return sideSelect(tabShows(next, tabKey(empty), shows), tabKey(empty))
  return sideOpen(next, { kind: 'device', id, ...shows })
}

/**
 * Without the tabs of side chats that are no longer there (deleted, here or elsewhere), once the
 * thread's side chats are known (`ids`); as it is before.
 */
export function sideChatsKept(side: ThreadSide, ids: string[] | undefined): ThreadSide {
  if (!ids) return side
  const there = new Set(ids)
  return sideKeep(side, (tab) => tab.kind !== 'side-chat' || there.has(tab.id))
}

/** A new terminal tab: the next number after those open. */
export function newTerminal(side: ThreadSide, id: string): SideTab {
  const n = Math.max(0, ...side.tabs.map((t) => (t.kind === 'terminal' ? t.n : 0))) + 1
  return { kind: 'terminal', id, n }
}

/** The shells of a terminal tab, in order. */
export const terminalPanes = (tab: TerminalTab) => tab.panes ?? [tab.id]

/** Shells open in all the thread's terminal tabs. */
export const shellCount = (side: ThreadSide) =>
  side.tabs.reduce((n, t) => n + (t.kind === 'terminal' ? terminalPanes(t).length : 0), 0)

/**
 * Splits a terminal tab: a new shell (`pane`) after the one it is split from (`from`), the
 * whole tab laid out `split`. Nothing past MAX_PANES in it or MAX_SHELLS in the thread.
 */
export function terminalSplit(
  side: ThreadSide,
  key: string,
  from: string,
  pane: string,
  split: TerminalSplit,
): ThreadSide {
  const tab = side.tabs.find((t) => tabKey(t) === key)
  if (tab?.kind !== 'terminal' || shellCount(side) >= MAX_SHELLS) return side
  const panes = terminalPanes(tab)
  if (panes.length >= MAX_PANES || panes.includes(pane)) return side
  const at = panes.indexOf(from)
  const next = [...panes]
  next.splice(at < 0 ? next.length : at + 1, 0, pane)
  return {
    ...side,
    tabs: side.tabs.map((t) => (t === tab ? { ...tab, panes: next, split } : t)),
  }
}

/** Closes one shell of a terminal tab; its last closes the tab. */
export function terminalClosePane(side: ThreadSide, key: string, pane: string): ThreadSide {
  const tab = side.tabs.find((t) => tabKey(t) === key)
  if (tab?.kind !== 'terminal') return side
  const panes = terminalPanes(tab).filter((p) => p !== pane)
  if (panes.length === terminalPanes(tab).length) return side
  if (!panes.length) return sideClose(side, key)
  // The tab keeps its key (`id`), whichever shell went.
  const next: TerminalTab = { kind: 'terminal', id: tab.id, n: tab.n }
  if (panes.length > 1 || panes[0] !== tab.id) next.panes = panes
  if (panes.length > 1 && tab.split) next.split = tab.split
  return { ...side, tabs: side.tabs.map((t) => (t === tab ? next : t)) }
}

// Kept in this browser, all threads under one key, the latest few hundred.
const STORAGE_KEY = 'brigade:thread-sides'
const MAX_THREADS = 200
/** Before tabs: one thing beside each thread, for the browser tab's session. */
const legacyKey = (threadId: string) => `brigade:thread-side:${threadId}`

type Stored = Record<string, ThreadSide & { at: number }>

const KINDS = new Set<SideKind>([
  'preview',
  'device',
  'changes',
  'files',
  'computer',
  'details',
  'terminal',
  'browser',
  'file',
  'side-chat',
])

/** A tab as stored, checked: anything else is dropped. */
function parseTab(value: unknown): SideTab | undefined {
  if (!value || typeof value !== 'object') return undefined
  const t = value as Record<string, unknown>
  const kind = t.kind as SideKind
  if (!KINDS.has(kind)) return undefined
  const str = (v: unknown) => (typeof v === 'string' && v.length <= 4000 ? v : undefined)
  if (kind === 'terminal') {
    const id = str(t.id)
    if (!id || typeof t.n !== 'number') return undefined
    const panes = Array.isArray(t.panes)
      ? [...new Set(t.panes.map(str).filter((p): p is string => !!p))].slice(0, MAX_PANES)
      : []
    const split = t.split === 'row' || t.split === 'column' ? t.split : undefined
    return {
      kind,
      id,
      n: t.n,
      ...(panes.length > 0 && { panes }),
      ...(panes.length > 1 && split && { split }),
    }
  }
  if (kind === 'device') {
    // Before one tab per device, the one Device tab had no id.
    const id = str(t.id) ?? 'device'
    const deviceId = str(t.deviceId)
    const avd = str(t.avd)
    return { kind, id, ...(deviceId && { deviceId }), ...(avd && { avd }) }
  }
  if (kind === 'browser') {
    const id = str(t.id)
    if (!id) return undefined
    const url = str(t.url)
    const title = str(t.title)
    const favicon = str(t.favicon)
    return {
      kind,
      id,
      ...(url && { url }),
      ...(title && { title }),
      // A page's own icon, by address only: a data: icon would grow the store.
      ...(favicon && /^https?:/.test(favicon) && { favicon }),
    }
  }
  if (kind === 'side-chat') {
    const id = str(t.id)
    return id ? { kind, id } : undefined
  }
  if (kind === 'file') {
    const path = str(t.path)
    if (!path) return undefined
    const teammateId = str(t.teammateId)
    return { kind, path, ...(teammateId && { teammateId }) }
  }
  return { kind } as SideTab
}

export function parseSide(value: unknown): ThreadSide | undefined {
  if (!value || typeof value !== 'object') return undefined
  const s = value as Record<string, unknown>
  if (!Array.isArray(s.tabs)) return undefined
  const tabs: SideTab[] = []
  for (const raw of s.tabs.slice(0, 50)) {
    const tab = parseTab(raw)
    if (tab && !tabs.some((t) => tabKey(t) === tabKey(tab))) tabs.push(tab)
  }
  // The one Device tab before tabs per device was `device`.
  const was = s.active === 'device' ? 'device:device' : s.active
  const active = typeof was === 'string' && tabs.some((t) => tabKey(t) === was) ? was : undefined
  return { open: s.open === true && tabs.length > 0, tabs, ...(active && { active }) }
}

function readStore(): Stored {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Stored) : {}
  } catch {
    return {}
  }
}

/** What was beside the thread when it was left, if anything. */
export function readThreadSide(threadId: string): ThreadSide | undefined {
  const stored = parseSide(readStore()[threadId])
  if (stored) return stored
  // Left before tabs, in this browser tab: that one thing, as a tab.
  try {
    const legacy = JSON.parse(sessionStorage.getItem(legacyKey(threadId)) ?? 'null') as {
      kind?: unknown
      path?: unknown
      teammateId?: unknown
    } | null
    const tab = parseTab(legacy)
    if (tab) return sideOpen(EMPTY_SIDE, tab)
  } catch {
    // Nothing saved, or no storage: nothing beside it.
  }
  return undefined
}

export function rememberThreadSide(threadId: string, side: ThreadSide) {
  try {
    const store = readStore()
    if (side.tabs.length) store[threadId] = { ...side, at: Date.now() }
    else delete store[threadId]
    const kept = Object.entries(store)
      .sort(([, a], [, b]) => (b.at ?? 0) - (a.at ?? 0))
      .slice(0, MAX_THREADS)
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)))
    sessionStorage.removeItem(legacyKey(threadId))
  } catch {
    // Full or blocked: forgotten on leaving the thread.
  }
}

/** Opens a tab beside a thread not shown yet (a design's "Ask" opening its thread). */
export function openBesideThread(threadId: string, tab: SideTab) {
  rememberThreadSide(threadId, sideOpen(readThreadSide(threadId) ?? EMPTY_SIDE, tab))
}

const pageKey = (threadId: string) => `brigade:preview-page:${threadId}`

/** The page a thread's preview was last on, for the same run only: a new run starts afresh. */
export function readPreviewPage(threadId: string, previewId: string): string | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(pageKey(threadId)) ?? 'null') as {
      previewId?: unknown
      page?: unknown
    } | null
    if (saved?.previewId === previewId && typeof saved.page === 'string') return saved.page
  } catch {
    // Nothing saved, or no storage: its first page.
  }
  return undefined
}

export function rememberPreviewPage(threadId: string, previewId: string, page: string) {
  try {
    sessionStorage.setItem(pageKey(threadId), JSON.stringify({ previewId, page }))
  } catch {
    // Full or blocked: its first page next time.
  }
}
