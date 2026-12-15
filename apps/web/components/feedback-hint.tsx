'use client'
// The sidebar's card that points at Give feedback: above Connect apps, until its ✕ or once it
// showed the way. A click on it opens the member's menu (the photo's) and a pointer glides from
// the click to the menu's Give feedback line, which lights up as if hovered, so they learn where
// it lives. Closing the menu after that, or giving feedback from anywhere, puts the card away for
// good in this browser.
import { MessageCircle, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { FEEDBACK_OPEN_EVENT } from '@/components/feedback'
import { Hint } from '@/components/ui/tooltip'
import { DEMO } from '@/lib/demo/flag'

const DISMISSED_KEY = 'brigade.feedbackHint.dismissed'

type Point = { x: number; y: number }

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * Whether the card shows, and the pointer's start while it plays. `start` from the card's click,
 * `end` when the menu closes: once it played, the card is gone for good.
 */
export function useFeedbackHint(allowed: boolean) {
  // Hidden until the browser's choice is read, so a dismissed card never flashes.
  const [dismissed, setDismissed] = useState(true)
  const [from, setFrom] = useState<Point | null>(null)

  useEffect(() => {
    try {
      setDismissed(localStorage.getItem(DISMISSED_KEY) === '1')
    } catch {
      setDismissed(false)
    }
  }, [])

  const dismiss = useCallback(() => {
    setDismissed(true)
    setFrom(null)
    try {
      localStorage.setItem(DISMISSED_KEY, '1')
    } catch {}
  }, [])

  // Found Give feedback on their own: the card has nothing left to show.
  useEffect(() => {
    window.addEventListener(FEEDBACK_OPEN_EVENT, dismiss)
    return () => window.removeEventListener(FEEDBACK_OPEN_EVENT, dismiss)
  }, [dismiss])

  const end = useCallback(() => {
    if (from) dismiss()
  }, [from, dismiss])

  return { visible: allowed && !DEMO && !dismissed, from, start: setFrom, end, dismiss }
}

/** The card itself, at the foot of the sidebar; none when the sidebar is folded to icons. */
export function FeedbackHintCard({
  onShow,
  onDismiss,
}: {
  onShow: (from: Point) => void
  onDismiss: () => void
}) {
  return (
    <div className="relative mx-2 group-data-[collapsible=icon]:hidden">
      <button
        type="button"
        onClick={(e) => {
          // From the keyboard there is no pointer: start from the card's middle.
          const box = e.currentTarget.getBoundingClientRect()
          const keyboard = e.clientX === 0 && e.clientY === 0
          onShow(
            keyboard
              ? { x: box.left + box.width / 2, y: box.top + box.height / 2 }
              : { x: e.clientX, y: e.clientY },
          )
        }}
        className="bg-card hover:bg-accent/40 focus-visible:ring-sidebar-ring flex w-full flex-col gap-1 rounded-lg border p-3 pr-9 text-left text-sm transition-colors outline-none focus-visible:ring-2"
      >
        <span className="flex items-center gap-2 font-semibold">
          <MessageCircle className="text-primary size-4 shrink-0" aria-hidden />
          Tell us what you think
        </span>
        <span className="text-muted-foreground text-[0.8125rem] leading-snug">
          Ideas, bugs, frustrations: it goes straight to the team.
        </span>
      </button>
      <Hint label="Dismiss">
        <button
          type="button"
          aria-label="Dismiss"
          onClick={onDismiss}
          className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-sidebar-ring absolute top-2 right-2 flex size-6 items-center justify-center rounded-md outline-none focus-visible:ring-2"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </Hint>
    </div>
  )
}

/** When the pointer leaves the click, how long it travels, and how long it stays on the line. */
const DEPART_MS = 350
const TRAVEL_MS = 1000
const STAY_MS = 1900

/** The pointer's size, and where its tip sits in it (its drawing is 40 × 40, scaled up). */
const SIZE = 56
const TIP = { x: (7 * SIZE) / 40, y: (4 * SIZE) / 40 }

/** Its little burst on the click: four sparkles, each its way out. */
const SPARKLES = [
  { x: -30, y: -22, size: 14, delay: 0 },
  { x: 32, y: -26, size: 11, delay: 40 },
  { x: -24, y: 28, size: 10, delay: 80 },
  { x: 40, y: 14, size: 12, delay: 20 },
]

/**
 * The pointer: a big glossy violet cursor that leaves the card's click with a tilt, glides to
 * the target (the menu's Give feedback line), presses with a bounce, a ring and a few sparkles,
 * and focuses the line, which highlights it as a hover would; it glows there a moment, then
 * fades. With reduced motion, the line is only focused.
 */
export function FeedbackPointer({
  from,
  target,
}: {
  from: Point
  target: RefObject<HTMLElement | null>
}) {
  const [at, setAt] = useState(from)
  const [phase, setPhase] = useState<'start' | 'travel' | 'press' | 'shown' | 'gone'>('start')
  const timers = useRef<number[]>([])
  const body = useRef<HTMLDivElement>(null)
  const glow = useRef<HTMLDivElement>(null)
  const ring = useRef<HTMLSpanElement>(null)
  const sparkles = useRef<(HTMLSpanElement | null)[]>([])

  useEffect(() => {
    const later = (fn: () => void, ms: number) => timers.current.push(window.setTimeout(fn, ms))
    const focus = () => target.current?.focus({ preventScroll: true })
    // Lit as if hovered until the member's own pointer moves: focus alone does not hold, since
    // the menu takes it back when the real pointer sits over it (it opened over the card).
    // Chrome sends moves of its own when what lies under a still pointer changes: only a move
    // away from where the member clicked counts.
    let item: HTMLElement | null = null
    const unpoint = () => {
      item?.removeAttribute('data-pointed')
      window.removeEventListener('pointermove', onMove)
    }
    const onMove = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - from.x, e.clientY - from.y) > 6) unpoint()
    }
    const point = () => {
      // The menu's line exists only once the menu is open: looked up now, not on mount.
      item = target.current
      item?.setAttribute('data-pointed', '')
      window.addEventListener('pointermove', onMove)
    }
    if (reducedMotion()) {
      setPhase('gone')
      later(() => {
        focus()
        point()
      }, 150)
    } else {
      later(() => {
        const box = target.current?.getBoundingClientRect()
        if (!box) return setPhase('gone')
        // Just past its label, so the words stay readable under the pointer.
        setAt({ x: box.left + Math.min(box.width * 0.6, 130), y: box.top + box.height * 0.6 })
        setPhase('travel')
      }, DEPART_MS)
      later(() => {
        focus()
        point()
        setPhase('press')
      }, DEPART_MS + TRAVEL_MS)
      later(() => setPhase('shown'), DEPART_MS + TRAVEL_MS + 450)
      later(() => setPhase('gone'), DEPART_MS + TRAVEL_MS + STAY_MS)
    }
    const pending = timers.current
    return () => {
      pending.forEach(clearTimeout)
      unpoint()
    }
    // Once, from where it started: a new click starts a new pointer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target])

  // Each phase's motion, with the Web Animations API: the transforms stack on the travel's.
  useEffect(() => {
    const el = body.current
    if (!el) return
    if (phase === 'start')
      el.animate(
        [
          { transform: 'scale(0.4) rotate(-30deg)', opacity: 0 },
          { transform: 'scale(1.1) rotate(-12deg)', opacity: 1, offset: 0.7 },
          { transform: 'scale(1) rotate(-14deg)', opacity: 1 },
        ],
        { duration: DEPART_MS, easing: 'ease-out', fill: 'forwards' },
      )
    if (phase === 'travel')
      el.animate(
        [
          { transform: 'scale(1) rotate(-14deg)' },
          { transform: 'scale(1.12) rotate(-4deg)', offset: 0.5 },
          { transform: 'scale(1) rotate(0deg)' },
        ],
        { duration: TRAVEL_MS, easing: 'ease-in-out', fill: 'forwards' },
      )
    if (phase === 'press') {
      el.animate(
        [
          { transform: 'scale(1)' },
          { transform: 'scale(0.78)', offset: 0.3 },
          { transform: 'scale(1.12)', offset: 0.65 },
          { transform: 'scale(1)' },
        ],
        { duration: 450, easing: 'ease-out', fill: 'forwards' },
      )
      ring.current?.animate(
        [
          { transform: 'scale(0.3)', opacity: 0.9 },
          { transform: 'scale(2.4)', opacity: 0 },
        ],
        { duration: 800, easing: 'ease-out', iterations: 2 },
      )
      sparkles.current.forEach((s, i) => {
        const { x, y, delay } = SPARKLES[i]!
        s?.animate(
          [
            { transform: 'translate(0, 0) scale(0) rotate(0deg)', opacity: 1 },
            {
              transform: `translate(${x}px, ${y}px) scale(1) rotate(90deg)`,
              opacity: 1,
              offset: 0.6,
            },
            {
              transform: `translate(${x * 1.2}px, ${y * 1.2}px) scale(0.4) rotate(140deg)`,
              opacity: 0,
            },
          ],
          { duration: 700, delay, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)', fill: 'forwards' },
        )
      })
    }
    if (phase === 'shown')
      glow.current?.animate(
        [{ opacity: 0.55 }, { opacity: 1, transform: 'scale(1.25)' }, { opacity: 0.55 }],
        { duration: 900, easing: 'ease-in-out', iterations: 2 },
      )
  }, [phase])

  // Fades out at the end rather than vanishing.
  const leaving = useRef(false)
  useEffect(() => {
    if (phase !== 'shown' || leaving.current) return
    leaving.current = true
    body.current?.parentElement?.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 250,
      delay: STAY_MS - 450 - 250,
      fill: 'forwards',
    })
  }, [phase])

  if (phase === 'gone') return null
  return createPortal(
    <div
      aria-hidden
      className="pointer-events-none fixed top-0 left-0 z-[60]"
      style={{
        transform: `translate(${at.x}px, ${at.y}px)`,
        transition:
          phase === 'travel' ? `transform ${TRAVEL_MS}ms cubic-bezier(0.6, 0, 0.3, 1)` : undefined,
      }}
    >
      {/* What happens at the tip: the glow, the ring and the sparkles. */}
      <div
        ref={glow}
        className="absolute -top-10 -left-10 size-20 rounded-full opacity-55 blur-lg"
        style={{ background: 'radial-gradient(circle, rgb(167 139 250 / 0.9), transparent 70%)' }}
      />
      <span
        ref={ring}
        className="absolute -top-7 -left-7 size-14 rounded-full border-[3px] opacity-0"
        style={{ borderColor: 'rgb(167 139 250)', boxShadow: '0 0 12px rgb(139 92 246 / 0.8)' }}
      />
      {SPARKLES.map((s, i) => (
        <span
          key={i}
          ref={(el) => {
            sparkles.current[i] = el
          }}
          className="absolute opacity-0"
          style={{ left: -s.size / 2, top: -s.size / 2, width: s.size, height: s.size }}
        >
          <svg viewBox="0 0 10 10" className="size-full">
            <path
              d="M5 0 Q5.8 4.2 10 5 Q5.8 5.8 5 10 Q4.2 5.8 0 5 Q4.2 4.2 5 0Z"
              fill={i % 2 ? '#fde68a' : '#c4b5fd'}
            />
          </svg>
        </span>
      ))}
      <div
        ref={body}
        className="absolute"
        style={{
          left: -TIP.x,
          top: -TIP.y,
          width: SIZE,
          height: SIZE,
          transformOrigin: `${TIP.x}px ${TIP.y}px`,
          filter:
            'drop-shadow(0 0 10px rgb(139 92 246 / 0.75)) drop-shadow(0 6px 8px rgb(0 0 0 / 0.35))',
        }}
      >
        <svg width={SIZE} height={SIZE} viewBox="0 0 40 40">
          <defs>
            <linearGradient id="feedback-pointer-face" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#ddd6fe" />
              <stop offset="0.45" stopColor="#a78bfa" />
              <stop offset="1" stopColor="#7c3aed" />
            </linearGradient>
          </defs>
          {/* The side, under the face: what makes it look raised. */}
          <path
            d="M8.5 6.5 Q7 4.2 9.3 5 L33 22.6 Q34.6 24 32.6 24.6 L22.6 26 L17.3 35.2 Q16 37 15.3 35 Z"
            fill="#5b21b6"
          />
          <path
            d="M7 4 Q5.6 2 7.9 2.8 L31.5 20.3 Q33.2 21.7 31.1 22.2 L21.2 23.6 L15.9 32.8 Q14.7 34.6 14 32.6 Z"
            fill="url(#feedback-pointer-face)"
            stroke="white"
            strokeWidth="2.2"
            strokeLinejoin="round"
          />
          {/* The shine on its face. */}
          <path d="M9.6 7.2 L21 15.6 Q16 15.4 12.6 19.6 Z" fill="white" opacity="0.55" />
        </svg>
      </div>
    </div>,
    document.body,
  )
}
