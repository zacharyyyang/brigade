'use client'
import { ApiToBrowser, SequencedEvent } from '@brigade/contracts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, preload, preloaded } from './api'
import { latestJump } from './latest-jump'
import { keepAlive, liveSocket, reconnectDelay } from './live-socket'
import { threadEventBuffer } from './thread-event-buffer'

/**
 * An event this dashboard does not know (a newer runner or API) becomes an
 * ignored placeholder, so the rest of its batch still shows and the sequence
 * stays contiguous.
 */
function known(e: unknown): unknown {
  if (SequencedEvent.safeParse(e).success) return e
  const { sessionId, seq } = e as { sessionId: string; seq: number }
  return {
    sessionId,
    seq,
    event: { type: 'raw', source: 'unsupported', value: null, at: new Date(0).toISOString() },
  }
}

/** A thread's latest page of events, and what the whole thread needs from before it. */
const latestPage = (sessionId: string) => `/threads/${sessionId}/events`

type LatestPage = { firstSeq: number; lastSeq: number; context: unknown[]; events: unknown[] }

/**
 * What each thread showed when it was left, in this tab: opened again (Back most of all), it
 * shows that at once while its latest page is asked for, which then replaces it. On iPhone,
 * Safari's Back keeps a picture of the page until it is drawn about as full as it was left, or
 * for 3 seconds: a thread that opened on its skeleton every time froze that long.
 */
const shownLast = new Map<string, { firstSeq: number; lastSeq: number; events: SequencedEvent[] }>()
const THREADS_KEPT = 10

let shownScope: string | undefined
/** Counts scopes left: a thread opened in one left since is not kept. */
let shownGeneration = 0

/**
 * Whose threads are kept (person and workspace), as lib/api.ts's setAnswersScope: another one,
 * or none (signed out), forgets them all.
 */
export function setThreadsShownScope(scope: string | undefined) {
  if (scope === shownScope) return
  if (shownScope !== undefined) {
    shownGeneration++
    // A request begun before the person or workspace was known still belongs to the first scope
    // that comes: only leaving one scope for another drops what is still on its way.
    pagesInFlight.clear()
  }
  shownScope = scope
  shownLast.clear()
}

/** Sends a thread's latest page ahead (lib/api.ts's `preload`), for it to open on. */
export const preloadThreadEvents = (sessionId: string) => preload(latestPage(sessionId))

/**
 * A latest page asked for and not yet in. React's dev double-run of the effect, or opening the
 * thread again while its first request is still going, takes the same request rather than a second.
 */
const pagesInFlight = new Map<string, Promise<LatestPage>>()

function latestPageOf(sessionId: string, path: string) {
  const going = pagesInFlight.get(sessionId)
  if (going) return going
  const request = (preloaded<LatestPage>(path) ?? api<LatestPage>(path)).finally(() => {
    if (pagesInFlight.get(sessionId) === request) pagesInFlight.delete(sessionId)
  })
  pagesInFlight.set(sessionId, request)
  return request
}

/**
 * Follow a thread live. Opens on its latest page of events, asked for with the
 * thread (one trip, where a socket takes two: it opens, then it is asked), then
 * replays after every reconnect from the last contiguous sequence number seen.
 * `firstSeq` is the oldest event loaded in order: `events` also holds a few
 * older ones the whole thread needs (its context); `loadOlder` pages in more.
 * `loaded` turns true once there are events to show (including a cached snapshot
 * from `shownLast`); `fresh` turns true only once the server's latest events are
 * in, and turns false while a dropped socket is catching up. `reconnect` tries
 * again at once.
 */
/** Whether a thread's computer is there, as its socket says on subscribing. */
export type ComputerAvailability = {
  /** The computer it is about: the thread may have moved since the page loaded it. */
  id: string
  online: boolean
  restarting: boolean
  status?: string
}

/**
 * Events not loaded between two stretches that are: `from` up to, not including, `to`. One
 * opens when the timeline jumps to an older message, which loads only that message's page.
 */
export type EventGap = { from: number; to: number }

/** A page the timeline asked for: where it starts and ends, not included. */
type JumpPage = { firstSeq: number; endSeq: number; events: SequencedEvent[] }

/** How long a hidden tab may have had its socket silently dropped by an OS or proxy. */
export const STALE_HIDDEN_MS = 45_000

/**
 * Whether returning to a visible tab should reconnect the thread's socket at once, instead of
 * waiting out a reconnect backoff or a silently dead connection's keep-alive.
 */
export function shouldReconnectOnVisible(readyState: number | undefined, awayMs: number) {
  if (readyState === undefined) return false
  if (awayMs >= STALE_HIDDEN_MS) return true
  return readyState !== WebSocket.OPEN && readyState !== WebSocket.CONNECTING
}

/**
 * Tracks whether a thread's events are merely displayable (`loaded`, including a cached
 * `shownLast` snapshot) or confirmed up to date from the server (`fresh`).
 */
export function threadSync() {
  let pageEnd: number | undefined
  let pageFresh = false
  let loaded = false
  let fresh = false
  let openedOnce = false
  const state = () => ({ loaded, fresh, pageEnd })
  return {
    state,
    openPage(firstSeq: number, lastSeq: number, fromServer: boolean) {
      pageEnd = lastSeq
      pageFresh = fromServer
      if (lastSeq < firstSeq) {
        loaded = true
        if (fromServer) fresh = true
      }
      return state()
    },
    onEvents(hasSeq: (seq: number) => boolean) {
      if (pageEnd !== undefined && hasSeq(pageEnd)) {
        loaded = true
        if (pageFresh) fresh = true
      }
      return state()
    },
    onSocketOpen() {
      openedOnce = true
      return state()
    },
    onSocketDrop() {
      if (openedOnce) {
        pageFresh = false
        fresh = false
      }
      return state()
    },
    /** End-of-subscribe marker (`thread.updated` with `computer`): all missed events replayed. */
    onSubscribed() {
      loaded = true
      fresh = true
      return state()
    },
  }
}

export function useThreadEvents(
  sessionId: string,
  onStatus?: (status: string, computer?: ComputerAvailability) => void,
) {
  const [events, setEvents] = useState<SequencedEvent[]>([])
  const [connected, setConnected] = useState(false)
  const [firstSeq, setFirstSeq] = useState(1)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [freshFor, setFreshFor] = useState<string>()
  const [gaps, setGaps] = useState<EventGap[]>([])
  const sync = useRef(threadSync())
  const reconnectRef = useRef<() => void>(() => undefined)
  const buffer = useRef<ReturnType<typeof threadEventBuffer> | null>(null)
  const first = useRef(1)
  // In order, oldest first; what the socket follows starts after the last one.
  const gapsRef = useRef<EventGap[]>([])
  const loading = useRef(false)
  // The thread shown now: a page or batch that arrives for another one is dropped.
  const thread = useRef(sessionId)
  const statusRef = useRef(onStatus)
  statusRef.current = onStatus

  const add = useCallback((list: SequencedEvent[], live = false) => {
    const log = buffer.current!
    const fresh = sync.current.state().fresh
    // Never delay the initial page, an explicit page load, or reconnect replay.
    log.add(list, live && fresh)
    if (fresh) return
    const s = sync.current.onEvents(log.has)
    if (s.loaded) setLoaded(true)
    if (s.fresh) setFreshFor(thread.current)
  }, [])
  const begin = (seq: number) => {
    first.current = seq
    setFirstSeq(seq)
  }
  const holes = (list: EventGap[]) => {
    gapsRef.current = list.filter((g) => g.from < g.to)
    setGaps(gapsRef.current)
  }

  useEffect(() => {
    thread.current = sessionId
    const log = threadEventBuffer(sessionId, setEvents, window)
    log.setVisible(document.visibilityState !== 'hidden')
    buffer.current = log
    loading.current = false
    setLoadingOlder(false)
    sync.current = threadSync()
    setEvents([])
    setLoaded(false)
    setFreshFor(undefined)
    begin(1)
    holes([])
    jumps.clear()
    let socket: WebSocket | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let delay = 500
    let stopped = false

    const applySync = (s: { loaded: boolean; fresh: boolean }) => {
      setLoaded(s.loaded)
      setFreshFor(s.fresh ? sessionId : undefined)
    }

    // From the end of the last gap: what is before it is not for the socket to bring.
    const contiguous = () => {
      let seq = (gapsRef.current.at(-1)?.to ?? first.current) - 1
      while (log.has(seq + 1)) seq++
      return seq
    }
    // The latest page: where it starts, where it ends (in, the thread has loaded), its events.
    const openOn = (
      firstSeq: number,
      lastSeq: number,
      events: SequencedEvent[],
      fromServer: boolean,
    ) => {
      begin(firstSeq)
      const s = sync.current.openPage(firstSeq, lastSeq, fromServer)
      if (s.loaded) setLoaded(true)
      if (s.fresh) setFreshFor(sessionId)
      add(events)
    }

    // A socket asks once the page is in, for what follows it: asked from nothing, the API
    // would send the page again. Without it (an API too old to send it), it asks for the page.
    let paged = false
    const subscribe = () => {
      if (!paged || socket?.readyState !== WebSocket.OPEN) return
      socket.send(
        JSON.stringify({ type: 'subscribe', sessionId, afterSeq: contiguous(), tail: true }),
      )
    }
    // Kept on leaving only for the person and workspace it opened for.
    const generation = shownGeneration
    // Shown as it was left until its latest page is in, which replaces it.
    const kept = shownLast.get(sessionId)
    if (kept) openOn(kept.firstSeq, kept.lastSeq, kept.events, false)
    const path = latestPage(sessionId)
    void latestPageOf(sessionId, path)
      .then((page) => {
        if (stopped) return
        const events = [...page.context, ...page.events].map((e) => known(e) as SequencedEvent)
        if (kept) {
          log.reset()
          setEvents([])
          holes([])
        }
        openOn(page.firstSeq, page.lastSeq, events, true)
      })
      .catch(() => undefined)
      .finally(() => {
        paged = true
        if (!stopped) subscribe()
      })

    let alive: (() => void) | undefined
    const connect = () => {
      alive?.()
      socket = liveSocket()
      alive = keepAlive(socket)
      socket.onopen = () => {
        if (stopped) return
        delay = 500
        sync.current.onSocketOpen()
        setConnected(true)
        subscribe()
      }
      socket.onmessage = (message) => {
        if (stopped) return
        const raw = JSON.parse(String(message.data)) as {
          type?: string
          events?: unknown[]
          context?: unknown[]
        }
        const parsed = ApiToBrowser.safeParse(
          raw.type === 'events'
            ? { ...raw, events: (raw.events ?? []).map(known) }
            : raw.type === 'history'
              ? { ...raw, context: (raw.context ?? []).map(known) }
              : raw,
        )
        if (!parsed.success) return
        const data = parsed.data
        if (data.type === 'events') add(data.events, true)
        else if (data.type === 'history' && data.sessionId === sessionId)
          // An empty thread, or an API too old to say where the page ends: loaded now.
          openOn(data.firstSeq, data.lastSeq ?? 0, data.context, true)
        else if (data.type === 'thread.updated' && data.sessionId === sessionId) {
          log.flush()
          if (paged && data.computer) applySync(sync.current.onSubscribed())
          statusRef.current?.(data.status, data.computer)
        }
      }
      socket.onclose = () => {
        if (stopped) return
        log.flush()
        setConnected(false)
        applySync(sync.current.onSocketDrop())
        retry = setTimeout(connect, reconnectDelay(delay))
        delay = Math.min(delay * 2, 10_000)
      }
    }
    connect()
    // Tried again now, not after the backoff: a connection that hangs is dropped first.
    reconnectRef.current = () => {
      clearTimeout(retry)
      delay = 500
      const old = socket
      if (old) {
        old.onopen = null
        old.onclose = null
        old.onmessage = null
        old.close()
      }
      log.flush()
      setConnected(false)
      applySync(sync.current.onSocketDrop())
      connect()
    }
    let hiddenAt: number | undefined
    const onVisibility = () => {
      log.setVisible(document.visibilityState !== 'hidden')
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now()
        return
      }
      const away = hiddenAt === undefined ? 0 : Date.now() - hiddenAt
      hiddenAt = undefined
      if (!stopped && shouldReconnectOnVisible(socket?.readyState, away)) reconnectRef.current()
    }
    const onOnline = () => {
      if (!stopped && shouldReconnectOnVisible(socket?.readyState, 0)) reconnectRef.current()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('online', onOnline)
    return () => {
      stopped = true
      buffer.current = null
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', onOnline)
      clearTimeout(retry)
      alive?.()
      socket?.close()
      // Kept for when it opens again: only all of it from its first event loaded, and only
      // once its latest page was in (no gap, nothing missing before the end).
      const events = log.snapshot()
      const end = sync.current.state().pageEnd
      if (
        shownScope === undefined ||
        shownGeneration !== generation ||
        end === undefined ||
        gapsRef.current.length ||
        (end >= first.current && !log.has(end))
      )
        return
      shownLast.delete(sessionId)
      shownLast.set(sessionId, {
        firstSeq: first.current,
        lastSeq: Math.max(end, events.at(-1)?.seq ?? 0),
        events,
      })
      if (shownLast.size > THREADS_KEPT) shownLast.delete(shownLast.keys().next().value!)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jumps is the same object for the hook's life (useState)
  }, [sessionId, add])

  /**
   * Load the page before the oldest event loaded; resolves at once when there is
   * none or one is loading. `beforeShow` runs just before the page goes in.
   */
  const loadOlder = useCallback(
    async (beforeShow?: () => void) => {
      const before = first.current
      const log = buffer.current
      if (!log || before <= 1 || loading.current || thread.current !== sessionId) return
      loading.current = true
      setLoadingOlder(true)
      try {
        const page = await api<{ firstSeq: number; events: SequencedEvent[] }>(
          `/threads/${sessionId}/events?before=${before}`,
        )
        if (buffer.current !== log || first.current !== before) return
        beforeShow?.()
        add(page.events.map((e) => known(e) as SequencedEvent))
        begin(page.firstSeq)
      } finally {
        if (buffer.current === log) {
          loading.current = false
          setLoadingOlder(false)
          jumpWaiting()
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jumpWaiting only reads jumps, the same object for the hook's life
    [sessionId, add],
  )

  /**
   * Load the page holding `seq`, an event before the oldest loaded or in a gap, and only
   * it: what lies between stays a gap, loaded as someone scrolls into it. Resolves once it
   * is in, at once when the event is loaded already.
   */
  // Loads a message's page; false when what was loaded changed meanwhile.
  const go = useRef<(seq: number) => Promise<boolean>>(async () => true)
  const [jumps] = useState(() =>
    latestJump(
      () => loading.current,
      (seq) => go.current(seq),
    ),
  )
  go.current = async (seq: number) => {
    const log = buffer.current
    if (!log || thread.current !== sessionId) return true
    if (log.has(seq) && !inGap(gapsRef.current, seq)) return true
    const gap = gapsRef.current.find((g) => g.from <= seq && seq < g.to)
    // Before the oldest loaded: as a gap from the thread's start.
    const top = first.current
    const until = gap ? gap.to : top
    if (seq >= until) return true
    loading.current = true
    try {
      const page = await api<JumpPage>(`/threads/${sessionId}/events?from=${seq}&until=${until}`)
      if (buffer.current !== log) return true
      // What was loaded changed meanwhile: tried again with what is loaded now.
      if (first.current !== top || (gap && !gapsRef.current.includes(gap))) return false
      add(page.events.map((e) => known(e) as SequencedEvent))
      if (gap)
        holes(
          gapsRef.current.flatMap((g) =>
            g === gap
              ? [
                  { from: g.from, to: Math.max(g.from, page.firstSeq) },
                  { from: Math.min(page.endSeq, g.to), to: g.to },
                ]
              : [g],
          ),
        )
      else {
        holes([{ from: page.endSeq, to: top }, ...gapsRef.current])
        begin(page.firstSeq)
      }
      return true
    } finally {
      if (buffer.current === log) loading.current = false
    }
  }
  /**
   * Load the page holding `seq`, an event before the oldest loaded or in a gap, and only
   * it: what lies between stays a gap, loaded as someone scrolls into it. Clicked while
   * another page loads, it goes once that one is in; only the latest clicked goes. Resolves
   * once it went (at once when the event is loaded already) or gave way to a newer one.
   */
  const jumpTo = useCallback((seq: number) => jumps.want(seq), [jumps])
  // A page that loaded: a message clicked meanwhile goes now.
  const jumpWaiting = () => void jumps.next().catch(() => undefined)

  /**
   * Load a page of a gap: its first one, read down into it, or its last one, read up
   * into it. `beforeShow` runs just before the page goes in.
   */
  const fillGap = useCallback(
    async (gap: EventGap, end: 'first' | 'last', beforeShow?: () => void) => {
      const log = buffer.current
      if (!log || loading.current || thread.current !== sessionId) return
      loading.current = true
      try {
        const page =
          end === 'first'
            ? await api<JumpPage>(`/threads/${sessionId}/events?from=${gap.from}&until=${gap.to}`)
            : await api<{ firstSeq: number; events: SequencedEvent[] }>(
                `/threads/${sessionId}/events?before=${gap.to}&since=${gap.from}`,
              ).then((p) => ({ ...p, endSeq: gap.to }))
        const now = gapsRef.current.find((g) => g.from === gap.from && g.to === gap.to)
        if (buffer.current !== log || !now) return
        beforeShow?.()
        add(page.events.map((e) => known(e) as SequencedEvent))
        holes(
          gapsRef.current.flatMap((g) =>
            g === now
              ? [
                  { from: g.from, to: Math.max(g.from, page.firstSeq) },
                  { from: Math.min(page.endSeq, g.to), to: g.to },
                ]
              : [g],
          ),
        )
      } finally {
        if (buffer.current === log) {
          loading.current = false
          jumpWaiting()
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jumpWaiting only reads jumps, the same object for the hook's life
    [sessionId, add],
  )

  const reconnect = useCallback(() => reconnectRef.current(), [])

  return {
    events,
    connected,
    firstSeq,
    gaps,
    loadOlder,
    loadingOlder,
    jumpTo,
    fillGap,
    loaded,
    fresh: freshFor === sessionId,
    reconnect,
  }
}

/** Whether `seq` falls in one of the gaps. */
export const inGap = (gaps: EventGap[], seq: number) =>
  gaps.some((g) => g.from <= seq && seq < g.to)
