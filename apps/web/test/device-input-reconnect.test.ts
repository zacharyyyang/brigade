import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  INPUT_RETRY_MAX_MS,
  INPUT_RETRY_MS,
  createInputReconnector,
  inputRetryDelay,
} from '../lib/device-input-reconnect'

/** Timers run by hand: `advance` fires those due. */
function clock() {
  let now = 0
  let next = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    setTimer: (fn: () => void, ms: number) => {
      const id = ++next
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clearTimer: (id: unknown) => void timers.delete(id as number),
    advance(ms: number) {
      const until = now + ms
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)
        if (!due.length) break
        const [id, t] = due[0]!
        timers.delete(id)
        now = t.at
        t.fn()
      }
      now = until
    },
    get pending() {
      return timers.size
    },
  }
}

test('inputRetryDelay doubles from INPUT_RETRY_MS up to INPUT_RETRY_MAX_MS', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 50].map(inputRetryDelay), [
    INPUT_RETRY_MS,
    4_000,
    8_000,
    16_000,
    INPUT_RETRY_MAX_MS,
    INPUT_RETRY_MAX_MS,
    INPUT_RETRY_MAX_MS,
  ])
})

test('an input channel that keeps failing while the runner reconnects is still tried, past the old three tries', () => {
  // As in the reported case: the runner's socket dropped (1006), the video went on, and each
  // open came back "The computer is offline" for longer than 2 + 4 + 6 s.
  const c = clock()
  let opens = 0
  const r = createInputReconnector({ open: () => void (opens += 1), online: true, ...c })
  for (let i = 0; i < 6; i++) {
    r.closed()
    c.advance(INPUT_RETRY_MAX_MS)
  }
  assert.equal(opens, 6, 'tried again after each close, not only three times')
  // Then the computer answers: the next failure waits the shortest again.
  r.opened()
  r.closed()
  c.advance(INPUT_RETRY_MS - 1)
  assert.equal(opens, 6)
  c.advance(1)
  assert.equal(opens, 7)
})

test('while the computer is offline nothing is tried, and coming back online opens the channel at once', () => {
  const c = clock()
  let opens = 0
  const r = createInputReconnector({ open: () => void (opens += 1), online: true, ...c })
  r.closed()
  r.setOnline(false)
  assert.equal(c.pending, 0, 'the retry waiting is dropped')
  c.advance(10 * 60_000)
  assert.equal(opens, 0, 'no try while offline')
  r.closed()
  c.advance(10 * 60_000)
  assert.equal(opens, 0)
  r.setOnline(true)
  assert.equal(opens, 1, 'opened as soon as the computer is online')
  // Online again with a channel that works: nothing more opens.
  r.setOnline(false)
  r.setOnline(true)
  assert.equal(opens, 1)
})

test('Reconnect opens a new channel now and starts the backoff over; dispose stops everything', () => {
  const c = clock()
  let opens = 0
  const r = createInputReconnector({ open: () => void (opens += 1), online: true, ...c })
  for (let i = 0; i < 5; i++) {
    r.closed()
    c.advance(INPUT_RETRY_MAX_MS)
  }
  assert.equal(opens, 5)
  r.closed()
  r.reconnect()
  assert.equal(opens, 6)
  assert.equal(c.pending, 0, 'the scheduled retry is replaced by the one opened')
  r.closed()
  c.advance(INPUT_RETRY_MS)
  assert.equal(opens, 7, 'backoff started over')

  r.closed()
  r.dispose()
  c.advance(INPUT_RETRY_MAX_MS)
  r.setOnline(false)
  r.setOnline(true)
  r.reconnect()
  assert.equal(opens, 7, 'nothing opens once disposed')
})
