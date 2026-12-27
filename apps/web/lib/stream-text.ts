// A reply as it comes in reads as it is written: its text arrives in bursts (the runner sends what
// came every 200 ms, DELTA_EVERY_MS; a long reply often comes whole, at once), and the thread
// reveals it word by word at a reading pace (useSmoothText), its Markdown closed early so no `**`
// or backtick shows on its own while the rest of the line is on its way (closeOpenMarkdown).
import { useEffect, useRef, useState } from 'react'

/** Characters a second it reveals at least, however little waits. */
const MIN_RATE = 150
/** At most: a reply that came whole still reads as written, over a second or two, not at once. */
const MAX_RATE = 1500
/** Between the two, what waits is revealed in about this many seconds: it never falls far behind. */
const CATCH_UP_S = 0.5

/**
 * Where to cut `text` to show about `chars` of it: at the end of a word, never inside one. All
 * of it once `chars` reaches its end.
 */
export function wordCut(text: string, chars: number) {
  if (chars >= text.length) return text.length
  if (chars <= 0) return 0
  // Up to the last space within reach, with that space: the next word shows whole, later.
  // Only the last LONGEST_WORD characters can affect the cut, even in a long reply.
  const start = Math.max(0, chars - LONGEST_WORD)
  const boundary = text.slice(start, chars + 1).search(/\s\S*$/)
  const space = boundary < 0 ? -1 : start + boundary
  // Text without spaces (Chinese, Japanese, a long address) goes character by character: a
  // word that never ends would never show.
  if (
    WRITTEN_WITHOUT_SPACES.test(text[chars - 1]!) ||
    (space < 0 ? chars : chars - space) > LONGEST_WORD
  ) {
    // Never between the two halves of a character outside the BMP (an emoji).
    const code = text.charCodeAt(chars - 1)
    return code >= 0xd800 && code <= 0xdbff ? chars - 1 : chars
  }
  return space < 0 ? 0 : space + 1
}

/** Scripts written without spaces between words: they can be cut after any character. */
const WRITTEN_WITHOUT_SPACES = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}]/u

/** Past this many characters without a space, the text shows as it comes, not by words. */
const LONGEST_WORD = 16

/** How many characters to reveal in `dt` seconds while `waiting` of them wait. */
export function revealStep(waiting: number, dt: number) {
  const rate = Math.min(MAX_RATE, Math.max(MIN_RATE, waiting / CATCH_UP_S))
  return rate * dt
}

// Each visible change parses the streaming Markdown again. Group display work even on
// high-refresh monitors. Model deltas and the completed response are never delayed by this.
export function revealElapsed(last: number, now: number) {
  const elapsed = now - last
  return elapsed < 50 ? 0 : Math.min(100, elapsed) / 1000
}

/** How much of `a` and `b` is the same from their start. */
function sharedStart(a: string, b: string) {
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return i
}

/** Whether the page is currently active in front of the user (visible and focused). */
export function isPageActive(
  doc: { visibilityState?: string; hasFocus?: () => boolean } | undefined = typeof document ===
  'undefined'
    ? undefined
    : document,
) {
  if (!doc) return true
  return doc.visibilityState === 'visible' && (doc.hasFocus ? doc.hasFocus() : true)
}

/**
 * The part of `text` to show: word by word as new chunks arrive while the page is active.
 * - When `fresh` is false (already completed when mounted) or the page is inactive, everything
 *   already generated shows immediately at once.
 * - When the page leaves active view or returns to active view, any buffered backlog snaps
 *   immediately to what is already generated; only chunks arriving after returning stream live.
 */
export function useSmoothText(text: string, fresh: boolean, done: boolean) {
  const startFull = !fresh || !isPageActive()
  const [shown, setShown] = useState(startFull ? text.length : 0)
  const target = useRef(text)
  // How far it got, in characters, fractions included: the cut shown rounds to a word.
  const at = useRef(startFull ? text.length : 0)
  const frame = useRef<number>(undefined)
  const last = useRef(0)

  const snapToFull = () => {
    if (frame.current !== undefined) {
      cancelAnimationFrame(frame.current)
      frame.current = undefined
    }
    const len = target.current.length
    at.current = len
    setShown(len)
  }

  useEffect(() => {
    if (done) return
    const before = target.current
    target.current = text
    if (!text.startsWith(before.slice(0, Math.floor(at.current))))
      at.current = Math.min(at.current, sharedStart(before, text))
    // Page is not active: show everything already generated at once, never queue up rAF backlog.
    if (!isPageActive() || at.current >= text.length) {
      snapToFull()
      return
    }
    if (frame.current !== undefined) return
    last.current = performance.now()
    const tick = (now: number) => {
      if (!isPageActive()) {
        snapToFull()
        return
      }
      const dt = revealElapsed(last.current, now)
      if (dt === 0) {
        frame.current = requestAnimationFrame(tick)
        return
      }
      last.current = now
      const full = target.current
      at.current = Math.min(full.length, at.current + revealStep(full.length - at.current, dt))
      setShown(wordCut(full, Math.floor(at.current)))
      frame.current = at.current < full.length ? requestAnimationFrame(tick) : undefined
    }
    frame.current = requestAnimationFrame(tick)
  }, [text, done])

  // Whenever the page leaves active view or comes back into view, flush everything already
  // generated so returning to a backgrounded tab never replays stale text.
  useEffect(() => {
    if (done || typeof document === 'undefined' || typeof window === 'undefined') return
    const flush = () => {
      if (at.current < target.current.length) snapToFull()
    }
    document.addEventListener('visibilitychange', flush)
    window.addEventListener('blur', flush)
    window.addEventListener('focus', flush)
    return () => {
      document.removeEventListener('visibilitychange', flush)
      window.removeEventListener('blur', flush)
      window.removeEventListener('focus', flush)
      if (frame.current !== undefined) cancelAnimationFrame(frame.current)
      frame.current = undefined
    }
  }, [done])

  return done ? text : text.slice(0, Math.min(shown, text.length))
}

/** Whether `text` ends inside a fenced code block (``` or ~~~ opened and not closed yet). */
function inFence(text: string) {
  let fence: string | undefined
  for (const line of text.split('\n')) {
    const mark = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1]
    if (!mark) continue
    if (!fence) fence = mark
    else if (mark[0] === fence[0] && mark.length >= fence.length && !line.trim().slice(mark.length))
      fence = undefined
  }
  return !!fence
}

/** `marker` closed at the end of `text`, before its trailing spaces; dropped when nothing follows it yet. */
function closeMarker(text: string, marker: string) {
  const body = text.trimEnd()
  if (body.endsWith(marker)) return body.slice(0, -marker.length)
  return body + marker + text.slice(body.length)
}

/**
 * `text` cut in the middle of a stream, its last paragraph's open Markdown closed: an inline code
 * span, bold or struck text runs to the end of what came, and a link whose address is still on
 * its way shows as its words. So nothing shows as markup and then turns into it. Inside a fenced
 * code block there is nothing to close: it runs to the end already. Italics with a single `*` or
 * `_` stay as they are: they read the same as a list's bullet or a word's underscore.
 */
export function closeOpenMarkdown(text: string) {
  if (inFence(text)) return text
  const cut = text.lastIndexOf('\n\n') + 1
  const head = text.slice(0, cut)
  let tail = text.slice(cut)
  // A link: its words while its address comes, nothing yet while they do.
  tail = tail.replace(/!?\[([^\]\n]*)\]\([^)\s]*$/, '$1').replace(/!?\[([^\]\n]*)$/, '$1')
  // Inline code: an odd number of backticks (not a fence) leaves one open.
  const ticks = tail.match(/`+/g) ?? []
  if (ticks.filter((t) => t.length === 1).length % 2) tail = closeMarker(tail, '`')
  // Bold and struck text, outside code spans.
  const prose = tail.replace(/`[^`]*`/g, '')
  if ((prose.match(/\*\*/g) ?? []).length % 2) tail = closeMarker(tail, '**')
  if ((prose.match(/__/g) ?? []).length % 2) tail = closeMarker(tail, '__')
  if ((prose.match(/~~/g) ?? []).length % 2) tail = closeMarker(tail, '~~')
  return head + tail
}
