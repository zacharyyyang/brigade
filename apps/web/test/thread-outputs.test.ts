import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SequencedEvent } from '@brigade/contracts'
import { continuedReply, threadEventBuffer } from '../lib/thread-event-buffer'

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export {}' }
    return nextLoad(url, context)
  },
})
const { useThreadOutputs } = await import('../components/thread-outputs')

function outputs(events: SequencedEvent[]) {
  let result: ReturnType<typeof useThreadOutputs>
  function Reader() {
    result = useThreadOutputs(events)
    return null
  }
  renderToStaticMarkup(createElement(Reader))
  return result!
}

const at = '2026-12-01T00:00:00Z'

function fixture() {
  const buffer = threadEventBuffer('sample', () => {}, {
    requestAnimationFrame() {
      throw new Error('Only explicit flushes are expected')
    },
    cancelAnimationFrame() {
      throw new Error('No animation frame scheduled')
    },
  })
  let seq = 0
  return (event: SequencedEvent['event']) => {
    buffer.add([{ sessionId: 'sample', seq: ++seq, event }])
    const log = buffer.snapshot()
    const result = outputs(log)
    // Copying the array opts out of the event buffer's continuation metadata.
    assert.deepEqual(result, outputs([...log]))
    return { keys: result.map((r) => r.key), continued: !!continuedReply(log, 1) }
  }
}

function delta(text: string, id = 'a'): SequencedEvent['event'] {
  return { at, type: 'message.delta', id, text }
}

test('outputs pick up split links and discard temporary names when the final message arrives', () => {
  const send = fixture()
  assert.deepEqual(send(delta('See [report](docs/')).keys, [])
  assert.deepEqual(send(delta('final.pdf)')), { continued: true, keys: ['file:docs/final.pdf'] })
  // Existing output order collects inline code before markdown links, then reverses.
  assert.deepEqual(send(delta(' and `plot.png`')).keys, ['file:docs/final.pdf', 'file:plot.png'])
  assert.deepEqual(send({ at, type: 'message.done', id: 'a', text: 'Only `final.xlsx`' }), {
    continued: false,
    keys: ['file:final.xlsx'],
  })
})

test('an interrupted turn retains files in multiple replies, in order, without duplicates', () => {
  const send = fixture()
  send(delta('`a.pdf`'))
  send(delta('also `a.pdf` and `', 'b'))
  assert.deepEqual(send(delta('b.png`', 'b')).keys, ['file:b.png', 'file:a.pdf'])
  assert.deepEqual(send({ at, type: 'turn.completed', finishReason: 'stop' }).keys, [
    'file:b.png',
    'file:a.pdf',
  ])
})

test('saving to the library suppresses matching files from partial messages', () => {
  const send = fixture()
  const task = { at, toolCallId: 'save', toolName: 'save_to_library' }
  send({
    ...task,
    type: 'tool.started',
    input: { path: 'shared/brief.pdf', file: '/work/brief.pdf' },
  })
  send({ ...task, type: 'tool.finished', output: {}, isError: false })
  send(delta('Here is `brief.'))
  assert.deepEqual(send(delta('pdf`')).keys, ['library:shared/brief.pdf'])
})
