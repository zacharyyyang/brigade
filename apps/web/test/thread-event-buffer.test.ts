import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SequencedEvent } from '@brigade/contracts'
import { continuedReply, threadEventBuffer } from '../lib/thread-event-buffer'
import type { EventGap } from '../lib/use-thread-events'

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export {}' }
    return nextLoad(url, context)
  },
})
const { useThreadItems } = await import('../components/thread-view')

function view(events: SequencedEvent[], first = 1, gaps: EventGap[] = []) {
  let result: ReturnType<typeof useThreadItems>
  function Reader() {
    result = useThreadItems(events, first, gaps)
    return null
  }
  renderToStaticMarkup(createElement(Reader))
  return result!
}

const at = '2026-01-01T00:00:00Z'
function delta(seq: number, text = 'word', id = 'reply', teammateId = 'one'): SequencedEvent {
  return { seq, sessionId: 'a', event: { at, type: 'message.delta', id, text, teammateId } }
}

function fixture() {
  const frames = new Map<number, FrameRequestCallback>()
  let id = 0
  const paints: SequencedEvent[][] = []
  const buffer = threadEventBuffer('a', (events) => paints.push(events), {
    requestAnimationFrame(callback) {
      frames.set(id, callback)
      return id++
    },
    cancelAnimationFrame(handle) {
      frames.delete(handle)
    },
  })
  function tick() {
    for (const [key, callback] of [...frames]) {
      frames.delete(key)
      callback(0)
    }
  }
  return { buffer, frames, paints, tick }
}

test('history, socket replay and overlapping gap pages remain ordered, unique and immutable', () => {
  const { buffer, paints, tick } = fixture()
  buffer.add([delta(6), delta(3), delta(6), { ...delta(1), sessionId: 'b' }])
  assert.equal(buffer.has(1), false)
  buffer.add([delta(2), delta(1)])
  buffer.add([delta(8), delta(7), delta(6)], true)
  assert.equal(buffer.has(7), true)
  buffer.add([delta(3), delta(5), delta(4), delta(7)])
  tick()
  assert.deepEqual(
    paints.map((events) => events.map((e) => e.seq)),
    [
      [3, 6],
      [1, 2, 3, 6],
      [1, 2, 3, 4, 5, 6, 7, 8],
    ],
  )
  buffer.add([delta(8), delta(7)], true)
  tick()
  assert.equal(paints.length, 3)
})

test('approval, completion and disconnect flush pending text before the next frame', () => {
  const { buffer, paints, frames, tick } = fixture()
  buffer.add([delta(1)], true)
  buffer.add([delta(2)], true)
  assert.equal(frames.size, 1)
  assert.equal(paints.length, 0)
  buffer.add(
    [
      {
        sessionId: 'a',
        seq: 3,
        event: {
          at,
          type: 'approval.requested',
          approvalId: 'ask',
          toolCallId: 'call',
          toolName: 'shell',
          input: {},
        },
      },
    ],
    true,
  )
  assert.equal(paints[0]!.length, 3)
  assert.equal(frames.size, 0)
  buffer.add([delta(4)], true)
  buffer.flush()
  assert.equal(paints[1]!.length, 4)
  buffer.add(
    [
      delta(5),
      {
        sessionId: 'a',
        seq: 6,
        event: { at, type: 'message.done', id: 'reply', teammateId: 'one', text: 'final' },
      },
    ],
    true,
  )
  assert.equal(paints[2]!.length, 6)
  tick()
  assert.equal(paints.length, 3)
})

test('visibility, thread cache and page replacement retain pending text without stale paints', () => {
  const { buffer, paints, frames, tick } = fixture()
  buffer.add([delta(1)], true)
  buffer.setVisible(false)
  buffer.add([delta(2)], true)
  assert.equal(frames.size, 0)
  assert.equal(paints.length, 0)
  buffer.setVisible(true)
  assert.equal(paints[0]!.length, 2)
  buffer.add([delta(3)], true)
  const saved = buffer.snapshot()
  assert.equal(saved.length, 3)
  assert.equal(frames.size, 0)
  buffer.add([delta(4)], true)
  buffer.reset()
  assert.equal(buffer.has(4), false)
  buffer.add([delta(1, 'replacement')])
  tick()
  assert.deepEqual(paints[1], [delta(1, 'replacement')])
  assert.equal(saved.length, 3)
  assert.equal(paints.length, 2)
})

test('incremental view matches a complete fold including gaps, blank text and interleaved replies', () => {
  const { buffer, paints, tick } = fixture()
  for (const event of [
    delta(1, '\u200b'),
    delta(2),
    delta(3),
    delta(4, '!', 'other'),
    delta(5, 'a'),
    delta(6, 'b'),
    delta(7, 'c', 'reply', 'two'),
    delta(8, 'd', 'reply', 'two'),
    delta(9),
    delta(10),
    delta(11),
  ]) {
    buffer.add([event], true)
    tick()
    const log = paints.at(-1)!
    // A separate array has no continuation metadata, so it exercises the complete fold.
    assert.deepEqual(view(log), view(log.slice()))
    assert.deepEqual(view(log, event.seq), view(log.slice(), event.seq))
    const gaps = [{ from: 4, to: 7 }]
    assert.deepEqual(view(log, 1, gaps), view(log.slice(), 1, gaps))
  }
  assert.equal(continuedReply(paints[1]!, 1), undefined)
  assert.equal(continuedReply(paints[5]!, 1)?.text, 'b')
  assert.equal(continuedReply(paints[6]!, 1), undefined)
  assert.equal(continuedReply(paints[10]!, 1)?.text, 'wordword')
})

test('128 live packets on 10,000 loaded events need one paint and constant old sequence reads', () => {
  const { buffer, paints, frames, tick } = fixture()
  let reads = 0
  buffer.add(
    Array.from({ length: 10_000 }, (_, index) => ({
      ...delta(index + 1),
      get seq() {
        reads++
        return index + 1
      },
    })),
  )
  reads = 0
  for (let seq = 10_001; seq <= 10_128; seq++) buffer.add([delta(seq)], true)
  assert.equal(frames.size, 1)
  tick()
  assert.equal(paints.length, 2)
  assert.equal(paints[1]!.length, 10_128)
  assert.equal(continuedReply(paints[1]!, 1)?.base, paints[0])
  assert.ok(reads < 8, 'must not sort or walk all historical sequence numbers')
})
