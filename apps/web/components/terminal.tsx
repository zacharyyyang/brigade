'use client'
import { DemoMachine } from '@/components/demo-machine'
import { ActivityIndicator } from '@/components/ui/activity-indicator'
import { DEMO } from '@/lib/demo/flag'
import '@xterm/xterm/css/xterm.css'
import { ApiToBrowser } from '@brigade/contracts'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { keepAlive, liveSocket } from '@/lib/live-socket'
import { isMac } from '@/lib/platform'

/** Its size inside the computer view, and before a filling one is measured. */
const COLS = 110
const ROWS = 28
/** What the API takes (TerminalCols, TerminalRows in @brigade/contracts). */
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, Math.floor(n)))

/** The system's monospace, as an editor shows it: the app's own font is drawn for text. */
const FONT =
  'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, "Cascadia Mono", Consolas, "Liberation Mono", monospace'

/** ANSI colours readable on a dark panel, and on a light one. */
const DARK = {
  black: '#3f4451',
  red: '#e06c75',
  green: '#98c379',
  yellow: '#e5c07b',
  blue: '#61afef',
  magenta: '#c678dd',
  cyan: '#56b6c2',
  white: '#d7dae0',
  brightBlack: '#6b7280',
  brightRed: '#ff7a85',
  brightGreen: '#b5e890',
  brightYellow: '#f0d197',
  brightBlue: '#8cc8ff',
  brightMagenta: '#de9bf0',
  brightCyan: '#7fd3dd',
  brightWhite: '#ffffff',
}
const LIGHT = {
  black: '#24292f',
  red: '#cf222e',
  green: '#116329',
  yellow: '#9a6700',
  blue: '#0969da',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#a40e26',
  brightGreen: '#1a7f37',
  brightYellow: '#633c01',
  brightBlue: '#218bff',
  brightMagenta: '#a475f9',
  brightCyan: '#3192aa',
  brightWhite: '#8c959f',
}

let pen: CanvasRenderingContext2D | null | undefined
/** A CSS colour (oklch, a variable's value…) as red, green and blue; none if clear. */
function rgb(css: string): [number, number, number] | undefined {
  if (pen === undefined) {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    pen = canvas.getContext('2d', { willReadFrequently: true })
  }
  if (!pen) return undefined
  pen.clearRect(0, 0, 1, 1)
  pen.fillStyle = '#000'
  pen.fillStyle = css
  pen.fillRect(0, 0, 1, 1)
  const [r = 0, g = 0, b = 0, a = 0] = pen.getImageData(0, 0, 1, 1).data
  return a ? [r, g, b] : undefined
}
const hex = ([r, g, b]: [number, number, number]) =>
  `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`

/** Colours from where it shows: the panel's background and text, so it is one with it. */
function themeOf(host: HTMLElement): import('@xterm/xterm').ITheme {
  let back: [number, number, number] | undefined
  for (let node: HTMLElement | null = host; node && !back; node = node.parentElement)
    back = rgb(getComputedStyle(node).backgroundColor)
  back ??= [0, 0, 0]
  const fore = rgb(getComputedStyle(host).color) ?? [230, 230, 230]
  const dark = 0.2126 * back[0] + 0.7152 * back[1] + 0.0722 * back[2] < 128
  return {
    ...(dark ? DARK : LIGHT),
    background: hex(back),
    foreground: hex(fore),
    // A soft blue block, as in t3code; the letter under it in the background's colour.
    cursor: dark ? '#a5b4fc' : '#6366f1',
    cursorAccent: hex(back),
    selectionBackground: dark ? '#ffffff33' : '#0000002a',
  }
}

/** Keys a terminal keeps from the shell, on a Mac: ⌘D splits it side by side, ⇧⌘D stacked. */
export type TerminalShortcut = 'split-row' | 'split-column'

/**
 * A shell in the thread's directory: on the workspace computer as the teammate's user, on the
 * member's own computer as them.
 */
function LiveTerminal({
  sessionId,
  onExit,
  actions,
  fill = false,
  title = 'Terminal',
  autoFocus = false,
  onShortcut,
}: {
  sessionId: string
  /** The shell ended (`exit`, or the computer closed it). */
  onExit?: () => void
  /** At the end of its title row: a close button, say. */
  actions?: ReactNode
  /**
   * Fill its parent, which gives it its size: no title row, and the shell takes the size it
   * shows, again whenever it changes. Read once, as it opens.
   */
  fill?: boolean
  /** Its title row's text. */
  title?: string
  /** Takes the keyboard as it opens: a shell just split off. */
  autoFocus?: boolean
  /** ⌘D, ⇧⌘D (TerminalShortcut), kept from the shell; ⌘K clears it in any case. */
  onShortcut?: (shortcut: TerminalShortcut) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const exited = useRef(onExit)
  exited.current = onExit
  const shortcut = useRef(onShortcut)
  shortcut.current = onShortcut
  const focused = useRef(autoFocus)
  const fills = useRef(fill)
  const [state, setState] = useState<'connecting' | 'open' | 'closed'>('connecting')

  useEffect(() => {
    let disposed = false
    let socket: WebSocket | undefined
    let alive: (() => void) | undefined
    let term: import('@xterm/xterm').Terminal | undefined
    let observer: ResizeObserver | undefined
    let themes: MutationObserver | undefined
    let scheme: MediaQueryList | undefined
    let rethemeNow: (() => void) | undefined
    let frame = 0
    const terminalId = crypto.randomUUID()
    /** The size the shell was last given; set once it answered, so a resize finds it open. */
    let sent = { cols: COLS, rows: ROWS }
    let live = false

    const send = (message: object) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
    }
    /** Tell the shell the size shown, once it is open and when it changed. */
    const sync = () => {
      if (!term || !live || (term.cols === sent.cols && term.rows === sent.rows)) return
      sent = { cols: term.cols, rows: term.rows }
      send({ type: 'terminal.resize', terminalId, ...sent })
    }

    void Promise.all([
      import('@xterm/xterm'),
      fills.current ? import('@xterm/addon-fit') : Promise.resolve(null),
    ]).then(([{ Terminal: XTerm }, addon]) => {
      if (disposed || !host.current) return
      const box = host.current
      term = new XTerm({
        cols: COLS,
        rows: ROWS,
        convertEol: false,
        fontFamily: FONT,
        fontSize: 12,
        lineHeight: 1.2,
        cursorBlink: true,
        cursorStyle: 'block',
        cursorInactiveStyle: 'outline',
        scrollback: 5000,
        theme: themeOf(box),
      })
      term.open(box)
      // The theme changed (light, dark, a Brigade theme): its colours follow.
      rethemeNow = () => {
        if (term) term.options.theme = themeOf(box)
      }
      themes = new MutationObserver(rethemeNow)
      themes.observe(document.documentElement, { attributes: true })
      scheme = window.matchMedia('(prefers-color-scheme: dark)')
      scheme.addEventListener('change', rethemeNow)
      const mac = isMac()
      term.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown' || !mac || !event.metaKey || event.altKey || event.ctrlKey)
          return true
        if (event.code === 'KeyK' && !event.shiftKey) {
          event.preventDefault()
          term!.clear()
          return false
        }
        if (event.code === 'KeyD' && shortcut.current) {
          event.preventDefault()
          shortcut.current(event.shiftKey ? 'split-column' : 'split-row')
          return false
        }
        return true
      })
      if (focused.current) term.focus()
      const fit = addon ? new addon.FitAddon() : undefined
      /** The size its box holds, within what the API takes. */
      const measure = () => {
        // Hidden (another tab in front, or its thread away): its size stays as it was.
        if (!host.current?.offsetWidth || !host.current.offsetHeight) return
        const size = fit?.proposeDimensions()
        if (!term || !size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return
        const cols = clamp(size.cols, 20, 400)
        const rows = clamp(size.rows, 5, 200)
        if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows)
      }
      if (fit) {
        term.loadAddon(fit)
        measure()
        // At most once a frame, however often its box changes while dragged.
        observer = new ResizeObserver(() => {
          if (frame) return
          frame = requestAnimationFrame(() => {
            frame = 0
            measure()
            sync()
          })
        })
        observer.observe(host.current)
      }
      sent = { cols: term.cols, rows: term.rows }
      socket = liveSocket()
      alive = keepAlive(socket)
      socket.onopen = () => send({ type: 'terminal.open', terminalId, sessionId, ...sent })
      socket.onmessage = (event) => {
        const parsed = ApiToBrowser.safeParse(JSON.parse(String(event.data)))
        if (!parsed.success) return
        const message = parsed.data
        if (message.type === 'terminal.output' && message.terminalId === terminalId) {
          setState('open')
          term!.write(message.data)
          // The shell answers: a size changed meanwhile reaches it now.
          if (!live) {
            live = true
            sync()
          }
        } else if (message.type === 'terminal.exit' && message.terminalId === terminalId) {
          live = false
          setState('closed')
          term!.write('\r\n[terminal closed]\r\n')
          exited.current?.()
        }
      }
      socket.onclose = () => {
        live = false
        setState('closed')
      }
      term.onData((data) => send({ type: 'terminal.input', terminalId, data }))
    })

    return () => {
      disposed = true
      observer?.disconnect()
      themes?.disconnect()
      if (rethemeNow) scheme?.removeEventListener('change', rethemeNow)
      if (frame) cancelAnimationFrame(frame)
      send({ type: 'terminal.close', terminalId })
      alive?.()
      socket?.close()
      term?.dispose()
    }
  }, [sessionId])

  if (fill)
    return (
      // Its colours are the panel's (themeOf), so it has no box of its own. The margin is
      // outside the box xterm fills: it sizes itself to all of it.
      <div className="relative flex h-full w-full min-h-0 min-w-0 flex-col py-1.5 pl-3 pr-1">
        {/* Its keys go to the shell, Escape included: no panel closes on it. */}
        <div ref={host} data-keyboard className="min-h-0 min-w-0 flex-1 overflow-hidden" />
        {state === 'connecting' && (
          // Until the shell answers (its computer may be starting): a spinner in its middle.
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-muted-foreground">
            <ActivityIndicator label="Starting the terminal" className="scale-150" />
          </div>
        )}
      </div>
    )

  return (
    <div className="min-w-0">
      <div className="mb-1.5 flex items-center gap-2 text-sm text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">
          {title}{' '}
          {state === 'connecting'
            ? '(starting the computer if needed…)'
            : state === 'closed'
              ? '(closed)'
              : ''}
        </span>
        {actions}
      </div>
      {/* Black to match xterm's own default background. */}
      {/* Its keys go to the shell, Escape included: no panel closes on it. */}
      <div ref={host} data-keyboard className="overflow-x-auto rounded-lg bg-black p-1.5" />
    </div>
  )
}

/** In the demo, what it would show: there is no computer behind it (components/demo-machine.tsx). */
export function Terminal(props: Parameters<typeof LiveTerminal>[0]) {
  return DEMO ? <DemoMachine what="terminal" /> : <LiveTerminal {...props} />
}
