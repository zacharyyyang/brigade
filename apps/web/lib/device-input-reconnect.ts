// When the device view's input channel (taps, keys) opens again after closing on its own
// (components/device-view.tsx). The video can come back from a runner that reconnects while the
// input channel failed meanwhile with "The computer is offline": its runner waits up to about ten
// seconds before connecting again, longer than a few quick retries last. So the channel is tried
// again for as long as the device shows, ever less often, and at once when its computer is back
// online; while the computer is offline, nothing is tried.

/** The first wait before opening a closed input channel again. */
export const INPUT_RETRY_MS = 2_000
/** The longest wait between two tries. */
export const INPUT_RETRY_MAX_MS = 30_000

/** How long to wait before the given try (1 for the first): doubling, up to INPUT_RETRY_MAX_MS. */
export function inputRetryDelay(attempt: number): number {
  const doublings = Math.max(0, Math.min(attempt - 1, 10))
  return Math.min(INPUT_RETRY_MS * 2 ** doublings, INPUT_RETRY_MAX_MS)
}

export type InputReconnector = {
  /** The channel works (the computer sent its screen, or a new video answer opened one). */
  opened: () => void
  /** The channel closed on its own: it opens again later, or once the computer is online. */
  closed: () => void
  /** The computer's online state, as the dashboard knows it now. */
  setOnline: (online: boolean) => void
  /** A person asked (Reconnect): opens a new channel now, and tries again from the start. */
  reconnect: () => void
  dispose: () => void
}

export function createInputReconnector(options: {
  /** Opens a new input channel, closing the one before. */
  open: () => void
  online: boolean
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}): InputReconnector {
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer =
    options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  let online = options.online
  let attempts = 0
  /** The channel is closed and waits to open again. */
  let down = false
  let disposed = false
  let timer: unknown

  const cancel = () => {
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
  }
  const open = () => {
    cancel()
    if (disposed) return
    down = false
    options.open()
  }
  const schedule = () => {
    cancel()
    if (disposed || !down || !online) return
    attempts += 1
    timer = setTimer(() => {
      timer = undefined
      open()
    }, inputRetryDelay(attempts))
  }

  return {
    opened: () => {
      attempts = 0
    },
    closed: () => {
      if (disposed) return
      down = true
      schedule()
    },
    setOnline: (next) => {
      if (next === online) return
      online = next
      if (!online) return cancel()
      // Back online: a channel that waits opens now rather than after its backoff.
      if (down) {
        attempts = 0
        open()
      }
    },
    reconnect: () => {
      attempts = 0
      open()
    },
    dispose: () => {
      disposed = true
      cancel()
    },
  }
}
