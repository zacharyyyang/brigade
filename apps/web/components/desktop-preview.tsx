'use client'
import { Maximize2, Minimize2, Moon, RotateCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { isAdmin, useMaybeDashboard } from '@/components/dashboard'
import { ActivityIndicator } from '@/components/ui/activity-indicator'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/ui/tooltip'
import {
  KeyboardField,
  TouchButtons,
  useKeyboardInset,
  useTouchScreen,
} from '@/components/desktop-touch'
import { api, ApiError, subscribeToCloud } from '@/lib/api'
import type { DesktopInput } from '@/lib/desktop-input'
import { useIsMac } from '@/lib/platform'
import { useRememberedFlag } from '@/lib/use-remembered'
import { cn } from '@/lib/utils'
import { DesktopView, type DesktopConnection } from './desktop-view'

/** Whether the computer panel is open, remembered in this browser. */
export const useDesktopPreview = () => useRememberedFlag('brigade.desktopPreview', false)

/** Reconnects in a row before giving up and showing the error. */
const RETRIES = 5

/**
 * The workspace computer's screen. In the details panel a thumbnail, view only,
 * that opens the computer on a click. Open, it fills its place: mouse and
 * keyboard once this member has taken over, its controls in a toolbar floating
 * over its foot. On a touch screen, two fingers zoom, and with control the toolbar
 * adds a keyboard and copy and paste. A stopped cloud computer shows as asleep,
 * with Wake up. A workspace without Brigade Cloud has no screen to show: the teammate
 * sleeps there, with an offer of Cloud.
 */
export function DesktopScreen({
  source,
  teammateName,
  control,
  mode,
  onOpen,
  onCollapse,
  onConnect,
  toolbar,
}: {
  /**
   * Whose view of the workspace computer: a thread's, which may take control, a
   * teammate's, to watch or to record a task, or a shared browser profile's, to sign in.
   */
  source: { thread: string } | { teammate: string } | { browserProfile: string }
  teammateName: string
  /** This member has taken over: the screen takes the mouse and keyboard (open only). */
  control: boolean
  mode: 'thumbnail' | 'open'
  /** Thumbnail: a click opens the computer. */
  onOpen?: () => void
  /** Open: back to the thread, if there is one to go back to. */
  onCollapse?: () => void
  /** Open: what goes first in the toolbar, before Reconnect and Collapse (Take control, the shell). */
  toolbar?: ReactNode
  /** The screen shows: each time it connects, and again after a reconnect. */
  onConnect?: () => void
}) {
  const threadId = 'thread' in source ? source.thread : undefined
  const base =
    'thread' in source
      ? `/threads/${source.thread}`
      : 'browserProfile' in source
        ? `/browser-profiles/${source.browserProfile}`
        : `/teammates/${source.teammate}`
  const [connection, setConnection] = useState<DesktopConnection>()
  const [error, setError] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  const [retries, setRetries] = useState(0)

  const [waiting, setWaiting] = useState<string>()
  /** The cloud computer is stopped: the screen offers Wake up. */
  const [asleep, setAsleep] = useState(false)
  /** No cloud computer and no Cloud plan: the screen offers Brigade Cloud. */
  const [noCloud, setNoCloud] = useState(false)
  /**
   * This member asked it to wake: ask with it until it is up. A ref, not state, so
   * that ending it does not ask again (a refused wake keeps its error on screen).
   */
  const waking = useRef(false)
  const [input, setInput] = useState<DesktopInput>()
  const touch = useTouchScreen()
  const keys = touch && mode === 'open' && control
  const field = useRef<HTMLTextAreaElement>(null)
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const frame = useRef<HTMLElement>(null)
  const inset = useKeyboardInset(frame, keyboardOpen)

  useEffect(() => {
    let live = true
    let retry: ReturnType<typeof setTimeout> | undefined
    setConnection(undefined)
    setError(undefined)
    api<DesktopConnection>(`${base}/desktop${waking.current ? '?wake=1' : ''}`, { method: 'POST' })
      .then((r) => {
        if (!live) return
        setWaiting(undefined)
        setAsleep(false)
        setNoCloud(false)
        waking.current = false
        setConnection(r)
      })
      .catch((e: Error) => {
        if (!live) return
        // 503: the computer is starting for this member. Ask again until it is up.
        if (e instanceof ApiError && e.status === 503) {
          setAsleep(false)
          setWaiting(
            waking.current ? 'Waking up the cloud computer… It takes a minute or so.' : e.message,
          )
          retry = setTimeout(() => setAttempt((n) => n + 1), 4000)
          return
        }
        setWaiting(undefined)
        waking.current = false
        const body =
          e instanceof ApiError
            ? (e.body as { asleep?: boolean; noCloud?: boolean } | undefined)
            : undefined
        setNoCloud(!!body?.noCloud)
        if (body?.noCloud) return
        if (body?.asleep) {
          setAsleep(true)
          return
        }
        setAsleep(false)
        setError(e.message)
      })
    return () => {
      live = false
      clearTimeout(retry)
    }
  }, [base, attempt])

  const onLost = useCallback(
    (reason: string) => {
      if (reason === 'refused' || retries >= RETRIES) {
        setConnection(undefined)
        setError(
          reason === 'refused'
            ? "The desktop refused the computer's password."
            : 'The desktop connection was lost.',
        )
        return
      }
      setRetries((n) => n + 1)
      setTimeout(() => setAttempt((n) => n + 1), 1000 * 2 ** retries)
    },
    [retries],
  )

  // Copy and paste come with control: a thread's, or a teammate's while recording a task.
  const clipboard = useMemo(() => {
    const path = `${base}/desktop/clipboard`
    return {
      set: (text: string) => api(path, { body: { text } }).then(() => undefined),
      get: () => api<{ text: string }>(path, { body: {} }).then((r) => r.text),
    }
  }, [base])

  const reload = () => {
    setRetries(0)
    setAttempt((n) => n + 1)
  }

  const wake = () => {
    setAsleep(false)
    setWaiting('Waking up the cloud computer… It takes a minute or so.')
    waking.current = true
    setAttempt((n) => n + 1)
  }

  const sleeping = asleep && !connection && !waiting
  const offer = noCloud && !connection && !waiting

  const screen = connection ? (
    <DesktopView
      connection={connection}
      control={mode === 'open' && control}
      focus={mode === 'open'}
      zoom={mode === 'open'}
      clipboard={clipboard}
      onInput={setInput}
      onConnect={() => {
        setRetries(0)
        onConnect?.()
      }}
      onLost={onLost}
    />
  ) : offer ? (
    <CloudOffer teammateName={teammateName} size={mode === 'open' ? 'large' : 'small'} />
  ) : sleeping ? (
    <div className="flex flex-col items-center gap-3 p-4 text-center">
      <Moon aria-hidden className="size-5 text-muted-foreground" />
      <p className="text-sm font-medium text-foreground">The cloud computer is asleep</p>
      <Button type="button" size="sm" onClick={wake}>
        Wake up
      </Button>
    </div>
  ) : (
    <p
      className={cn(
        'p-4 text-center text-sm',
        error ? 'text-destructive-text' : 'text-muted-foreground',
      )}
    >
      {error ?? waiting ?? 'Connecting to the desktop…'}
    </p>
  )

  const badge = (
    <Badge
      variant="secondary"
      className="absolute top-2 left-2 bg-background/85 text-muted-foreground"
    >
      {control ? 'You have control' : 'View only'}
    </Badge>
  )

  // Asleep, the thumbnail holds Wake up: a button inside the one that opens the computer cannot be.
  // Without Cloud, nothing opens, and nothing is viewed either.
  if (mode === 'thumbnail' && (sleeping || offer))
    return (
      <div className="relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-lg border bg-black">
        {screen}
        {!offer && badge}
      </div>
    )

  if (mode === 'thumbnail')
    return (
      <Hint label="Open the computer">
        <button
          type="button"
          onClick={onOpen}
          aria-label={`Open ${teammateName}'s computer`}
          className="group relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-lg border bg-black outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          {/* The screen shows, but the click is the button's: control is once it is open. */}
          <span className="pointer-events-none flex size-full items-center justify-center">
            {screen}
          </span>
          {badge}
          <span className="absolute inset-0 flex items-center justify-center gap-2 bg-background/60 text-sm font-semibold opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
            <Maximize2 aria-hidden className="size-4" />
            Open computer
          </span>
        </button>
      </Hint>
    )

  return (
    <section
      ref={frame}
      className="relative size-full min-h-0 overflow-hidden bg-black"
      aria-label={`${teammateName}'s screen`}
    >
      {keys && <KeyboardField input={input} fieldRef={field} onOpen={setKeyboardOpen} />}
      {/* What the on-screen keyboard leaves visible: the screen and its toolbar stay above it. */}
      <div
        className="absolute inset-x-0 flex items-center justify-center"
        style={{ top: inset.top, bottom: inset.bottom }}
      >
        {screen}
      </div>
      <div
        role="toolbar"
        aria-label="Computer"
        className="absolute left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-xl border bg-background/95 p-1.5 shadow-lg backdrop-blur"
        style={{ bottom: inset.bottom + 16 }}
      >
        {toolbar}
        {keys && (
          <TouchButtons
            input={input}
            keyboardOpen={keyboardOpen}
            onKeyboard={() => {
              if (keyboardOpen) field.current?.blur()
              else field.current?.focus({ preventScroll: true })
            }}
          />
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={reload}
          aria-label="Reconnect"
          tooltip="Reconnect"
        >
          <RotateCw aria-hidden />
        </Button>
        {onCollapse && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onCollapse}
            aria-label="Back to the thread"
            tooltip="Back to the thread (Esc)"
          >
            <Minimize2 aria-hidden />
          </Button>
        )}
      </div>
    </section>
  )
}

/**
 * In place of the screen, without Brigade Cloud: the teammate asleep, since it works only while
 * a member's machine is awake, and Cloud's Starter plan to keep it working. Members who may not
 * subscribe are told who can.
 */
export function CloudOffer({
  teammateName,
  size,
}: {
  teammateName: string
  size: 'small' | 'large'
}) {
  const dashboard = useMaybeDashboard()
  const admin = !dashboard || isAdmin(dashboard.me)
  const mac = useIsMac()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const large = size === 'large'

  const subscribe = () => {
    setBusy(true)
    setError(undefined)
    subscribeToCloud('billing', 'starter')
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false))
  }

  return (
    <div
      className={cn(
        'flex flex-col items-center text-center',
        large ? 'max-w-sm gap-2 p-6' : 'gap-1 p-3',
      )}
    >
      <SleepingTeammate className={large ? 'h-20 w-32' : 'h-11 w-17'} />
      <p className={cn('font-semibold text-zinc-100', large ? 'mt-2 text-lg' : 'text-sm')}>
        {teammateName} sleeps when your {mac ? 'Mac' : 'computer'} does
      </p>
      <p className={cn('text-zinc-400', large ? 'text-sm' : 'text-xs')}>
        Give it a computer that never closes its lid.
      </p>
      {admin ? (
        <Button
          type="button"
          size={large ? 'default' : 'sm'}
          className={large ? 'mt-3' : 'mt-1.5'}
          disabled={busy}
          onClick={subscribe}
        >
          {busy && <ActivityIndicator label="Opening checkout" />}
          <span>Wake it up on Cloud</span>
        </Button>
      ) : (
        <p className={cn('text-zinc-400', large ? 'mt-3 text-sm' : 'mt-1.5 text-xs')}>
          Ask an owner or admin to get Brigade Cloud.
        </p>
      )}
      {error && <p className="text-xs text-destructive-text">{error}</p>}
    </div>
  )
}

/** A teammate asleep: a soft blob with closed eyes, and two z's in the brand's colour. */
function SleepingTeammate({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 80 52" aria-hidden className={className}>
      <ellipse cx="34" cy="34" rx="22" ry="17" fill="#3b3a52" />
      <path
        d="M24 33 q4 3 8 0 M38 33 q4 3 8 0"
        stroke="#9e9bc0"
        strokeWidth="2"
        fill="none"
        strokeLinecap="round"
      />
      <g className="fill-primary" fontWeight="700">
        <text x="56" y="16" fontSize="11">
          z
        </text>
        <text x="64" y="8" fontSize="8">
          z
        </text>
      </g>
    </svg>
  )
}
