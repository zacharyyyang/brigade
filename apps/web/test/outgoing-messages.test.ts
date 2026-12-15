import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Outgoing } from '../components/queued-messages'
import {
  expireAttempt,
  inThread,
  outgoingOf,
  showNotThrough,
  updateOutgoing,
} from '../lib/outgoing-messages'
import { STALE_HIDDEN_MS, shouldReconnectOnVisible, threadSync } from '../lib/use-thread-events'

const message = (messageId: string): Outgoing => ({
  messageId,
  text: 'Hello',
  files: 0,
  uploads: [],
  afterSeq: 0,
  at: 0,
  state: 'sending',
  queues: false,
  with: { attachmentIds: [] },
  draft: { text: 'Hello', elements: [], designEdits: [] },
})

// A thread's view goes when another thread opens (ThreadPanel keys it by thread): a message the
// API refuses after that must still be there, with its draft, when the thread opens again.
test('a message refused after its thread closed is still there, with its draft', () => {
  updateOutgoing('t1', (list) => [...list, message('m1')])
  // The thread's view is gone: the send answers, refused.
  updateOutgoing('t1', (list) =>
    list.map((o) => (o.messageId === 'm1' ? { ...o, state: 'unsent', error: 'Offline' } : o)),
  )
  const [kept] = outgoingOf('t1')
  assert.equal(kept?.state, 'unsent')
  assert.equal(kept?.error, 'Offline')
  assert.equal(kept?.draft?.text, 'Hello')
  // Another thread's are its own.
  assert.deepEqual(outgoingOf('t2'), [])
  // Discarded, it goes.
  updateOutgoing('t1', (list) => list.filter((o) => o.messageId !== 'm1'))
  assert.deepEqual(outgoingOf('t1'), [])
})

// Sent, the thread closed before the API answered, then the computer never confirmed: the
// deadline reads the store as it is then, not the view that sent it, which only saw it sending.
test('a message never confirmed fails after its thread closed and opened again', () => {
  updateOutgoing('t3', (list) => [...list, message('m3')])
  // The API takes it after the view went.
  updateOutgoing('t3', (list) => list.map((o) => ({ ...o, state: 'sent', sentAt: 1000 })))
  expireAttempt('t3', 'm3', 1000)
  assert.equal(outgoingOf('t3')[0]?.state, 'failed')
  // An attempt sent again since waits its own time.
  updateOutgoing('t3', (list) => list.map((o) => ({ ...o, state: 'sent', sentAt: 2000 })))
  expireAttempt('t3', 'm3', 1000)
  assert.equal(outgoingOf('t3')[0]?.state, 'sent')
  // One the thread showed is gone: its deadline changes nothing.
  updateOutgoing('t3', () => [])
  expireAttempt('t3', 'm3', 2000)
  assert.deepEqual(outgoingOf('t3'), [])
})

// Sent during its teammate's turn, it shows in the thread at once, where the queue is, and stays
// there once queued: no guess at an Aside, no card above the composer that it jumps out of.
test('a message sent during a turn shows in the thread, as one sent to an idle teammate', () => {
  const sent: Outgoing = { ...message('m4'), state: 'sent', queues: true }
  assert.equal(inThread(sent), true)
  assert.equal(inThread({ ...sent, queues: false }), true)
  // Not through: in the thread too, with Retry and Edit.
  assert.equal(inThread({ ...sent, state: 'unsent' }), true)
  // Going with its thread to another computer: above the composer until the thread is there.
  assert.equal(inThread({ ...sent, state: 'moving', movingTo: 'My Mac' }), false)
})

// A message marked failed while the thread was closed or disconnected holds its error until the
// server's fresh events arrive; one the API refused (`unsent`) shows its error immediately.
test('showNotThrough holds failed alerts until fresh events are in, but shows unsent at once', () => {
  const failed: Outgoing = { ...message('m5'), state: 'failed' }
  const unsent: Outgoing = { ...message('m6'), state: 'unsent', error: 'Offline' }
  const sent: Outgoing = { ...message('m7'), state: 'sent' }
  assert.equal(showNotThrough(failed, false), false)
  assert.equal(showNotThrough(failed, true), true)
  assert.equal(showNotThrough(unsent, false), true)
  assert.equal(showNotThrough(unsent, true), true)
  assert.equal(showNotThrough(sent, false), false)
  assert.equal(showNotThrough(sent, true), false)
})

// Reopening a thread from `shownLast` renders the cached snapshot at once (`loaded`) without
// treating it as up to date (`fresh`) until the latest page or socket replay lands.
test('threadSync distinguishes cached shownLast snapshots from fresh server events', () => {
  const sync = threadSync()
  // Hydrated from shownLast: loaded at once, not yet fresh.
  sync.openPage(1, 10, false)
  assert.deepEqual(
    sync.onEvents((seq) => seq <= 10),
    { loaded: true, fresh: false, pageEnd: 10 },
  )

  // Latest page arrives from the server: now fresh.
  sync.openPage(1, 12, true)
  assert.deepEqual(
    sync.onEvents((seq) => seq <= 12),
    { loaded: true, fresh: true, pageEnd: 12 },
  )

  // Socket drops after having been open: stale until reconnect replay finishes, even if older
  // pages load meanwhile.
  sync.onSocketOpen()
  assert.deepEqual(sync.onSocketDrop(), { loaded: true, fresh: false, pageEnd: 12 })
  assert.deepEqual(
    sync.onEvents((seq) => seq <= 12),
    { loaded: true, fresh: false, pageEnd: 12 },
  )

  // Reconnect replay completes (end-of-subscribe `thread.updated` with `computer`): fresh again.
  assert.deepEqual(sync.onSubscribed(), { loaded: true, fresh: true, pageEnd: 12 })
})

test('threadSync handles cached snapshot when HTTP events fail and socket replays instead', () => {
  const sync = threadSync()
  sync.openPage(1, 10, false)
  sync.onEvents((seq) => seq <= 10)
  assert.equal(sync.state().fresh, false)
  // Subscribe replays events after 10 and finishes with `thread.updated` (`computer`).
  assert.deepEqual(sync.onSubscribed(), { loaded: true, fresh: true, pageEnd: 10 })
})

test('threadSync does not clear fresh if a socket never opened', () => {
  const sync = threadSync()
  sync.openPage(1, 0, true)
  assert.equal(sync.state().fresh, true)
  assert.equal(sync.onSocketDrop().fresh, true)
})

test('shouldReconnectOnVisible reconnects when closed or hidden long enough to go stale', () => {
  assert.equal(shouldReconnectOnVisible(undefined, 0), false)
  assert.equal(shouldReconnectOnVisible(WebSocket.OPEN, 1_000), false)
  assert.equal(shouldReconnectOnVisible(WebSocket.CONNECTING, 1_000), false)
  assert.equal(shouldReconnectOnVisible(WebSocket.CLOSED, 1_000), true)
  assert.equal(shouldReconnectOnVisible(WebSocket.CLOSING, 1_000), true)
  assert.equal(shouldReconnectOnVisible(WebSocket.OPEN, STALE_HIDDEN_MS), true)
})
