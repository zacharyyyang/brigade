// A turn whose harness stream went quiet with nothing running: the model's response stopped
// coming, and nothing will end it. On 2026-11-22 a member's Mac slept mid-response: Claude
// Code's request to the model never came back, the thread stayed running with no event for
// 2 h 20 min, and only Claude Code's own error ended it. On 2026-11-17 a Codex turn resumed
// with a ticket's answer sent nothing at all for 75 minutes, until the person stopped it.
//
// The runner hears every part of the stream; while a tool call is open (a command, a sub-agent,
// a ticket or question waiting on a person), an approval is asked, or the turn waits on work in
// the background (staleWait in index.ts), quiet is expected and not counted. A call still open when
// an update hands the turn over stays open in the next runner (handedOver.open). Otherwise, once
// nothing came for STALL_MS, the turn's stream is stopped and the turn fails with an error the
// thread shows.
//
// Counted on the monotonic clock (performance.now), which stands still while the computer
// sleeps on macOS and Linux: a computer asleep for the night does not stall a turn by sleeping
// alone; once awake, the harness has STALL_MS to go on.
//
// In a scheduled run nobody watches, open work is not quiet forever either: once nothing came
// from the harness for WORK_STALL_MS while a tool call or background work stayed open (never
// an approval, which waits on a person), the turn is stopped the same way. Kept under the
// hour after which ops raises "Threads running with nothing from their runner" (checks.ts):
// a command in the foreground ends within 10 min and a machine_run wait within 30.

/** Quiet this long, with nothing running, and the turn's stream is stuck. */
export const STALL_MS = Number(process.env.BRIGADE_STALL_MS) || 20 * 60_000
/** Quiet this long, with a tool call or background work open, and a scheduled run's turn is stuck. */
export const WORK_STALL_MS = Number(process.env.BRIGADE_WORK_STALL_MS) || 45 * 60_000
/** How often a turn's stream is looked at. */
const CHECK_MS = () => Math.min(STALL_MS, 30_000)

export const stalledMessage = (ms = STALL_MS) =>
  `Nothing came from the model for ${Math.round(ms / 60_000) || 1} min while nothing else ran ` +
  '(its connection may have broken, or the computer slept mid-response), so the turn was stopped. ' +
  'Send a message to go on.'

export const stalledWorkMessage = (ms = WORK_STALL_MS) =>
  `Nothing came for ${Math.round(ms / 60_000) || 1} min while a tool call or work in the background stayed open, ` +
  'in a scheduled run nobody watches, so the turn was stopped. ' +
  'Run long work in the background and set a wake-up rather than waiting on it.'

export type StallWatchOptions = {
  /**
   * Whether quiet is expected now: `work` while a tool call or background work is open, which
   * `workQuietMs` bounds; any other truthy value (an approval asked) without a bound.
   */
  busy: () => boolean | 'work'
  /** The stream is stuck: stop it. Called once. */
  onStall: (message: string) => void
  /** The monotonic clock, in ms (tests give their own). */
  now?: () => number
  quietMs?: number
  /** Quiet allowed while `busy` says `work`: unbounded when not given. */
  workQuietMs?: number
}

/** Watches one turn's streams: `streaming` while one is read, `heard` at each of its parts. */
export class StallWatch {
  private last: number
  /** When the harness was last heard, busy or not (workQuietMs). */
  private lastHeard: number
  private reading = 0
  private timer: NodeJS.Timeout | undefined
  /** The error the turn fails with, once stalled. */
  stalled: string | undefined
  private readonly now: () => number
  private readonly quietMs: number
  private readonly workQuietMs: number | undefined

  constructor(private readonly options: StallWatchOptions) {
    this.now = options.now ?? (() => performance.now())
    this.quietMs = options.quietMs ?? STALL_MS
    this.workQuietMs = options.workQuietMs
    this.last = this.lastHeard = this.now()
  }

  /** Something came from the harness: quiet counts from now. */
  heard() {
    this.last = this.lastHeard = this.now()
  }

  /** A stream of the turn is being read from now until the returned function is called. */
  streaming() {
    this.reading++
    this.heard()
    if (!this.timer) {
      this.timer = setInterval(() => this.check(), Math.min(this.quietMs, CHECK_MS()))
      this.timer.unref?.()
    }
    let done = false
    return () => {
      if (done) return
      done = true
      this.reading--
      if (this.reading === 0) this.stop()
    }
  }

  /** Looked at now: stalls the turn if its stream has been quiet too long with nothing running. */
  check() {
    if (this.stalled || this.reading === 0) return
    const busy = this.options.busy()
    if (busy) {
      // Busy, quiet is expected: counted again from when it no longer is.
      this.last = this.now()
      // Open work, bounded: quiet since the harness last said anything.
      if (busy === 'work' && this.workQuietMs !== undefined) {
        if (this.now() - this.lastHeard >= this.workQuietMs)
          this.stall(stalledWorkMessage(this.workQuietMs))
      }
      return
    }
    if (this.now() - this.last >= this.quietMs) this.stall(stalledMessage(this.quietMs))
  }

  private stall(message: string) {
    this.stalled = message
    this.stop()
    this.options.onStall(message)
  }

  stop() {
    clearInterval(this.timer)
    this.timer = undefined
  }
}
