import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentEvent } from '@brigade/contracts'

// The thread view imports the terminal's stylesheet.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
    return nextLoad(url, context)
  },
})
const { useThreadItems } = await import('../components/thread-view')

function read(events: AgentEvent[], firstSeq = 1) {
  const log = events.map((event, i) => ({ sessionId: 'chat', seq: i + 1, event }))
  let items: ReturnType<typeof useThreadItems>['items'] = []
  function Thread() {
    items = useThreadItems(log, firstSeq).items
    return null
  }
  renderToStaticMarkup(createElement(Thread))
  return items
}

const at = '2026-12-26T12:53:52.384Z'
const update = {
  at,
  type: 'message.done',
  id: 'm',
  said: true,
  text: 'I found the cause.',
} as const
const block = '\n\n```replies\nFix the install bug\nNot now\n```'
const old = { ...update, text: update.text + block }
const input = { replies: ['Fix the install bug', 'Not now'] }

test('a saved message_user update reads like one from a runner that split out the buttons', () => {
  const call = { at, toolName: 'suggest_replies', toolCallId: 'm:suggest_replies' }
  const current = read([
    update,
    { type: 'tool.started', ...call, input },
    { type: 'tool.finished', ...call, output: { shown: 2 }, isError: false },
  ])
  assert.equal(current.length, 2)
  const saved = read([old])
  assert.equal(saved.length, 2)
  assert.deepEqual(saved[0], current[0])
  assert.ok(current[1]?.kind === 'tool' && saved[1]?.kind === 'tool')
  assert.deepEqual(saved[1], { ...current[1], key: saved[1].key, seq: 1 })
  assert.deepEqual(read([old], 2), [])
})

test('quoted examples and ordinary messages stay intact', () => {
  const quoted = { ...update, text: 'Example\n\n> ```replies\n> Stay here\n> ```' }
  for (const event of [quoted, { at, type: 'message.done' as const, id: 'm', text: old.text }]) {
    const items = read([event])
    assert.equal(items.length, 1)
    assert.ok(items[0]?.kind === 'assistant' && items[0].text === event.text)
  }
})

test('a saved update filters unsafe buttons just like a new reply', () => {
  const [message, card] = read([
    { ...update, text: update.text + '\n~~~replies\n/test\n@team\nNot now\n~~~' },
  ])
  assert.ok(message?.kind === 'assistant' && message.text === update.text)
  assert.ok(card?.kind === 'tool')
  assert.deepEqual(card.input, { replies: ['Not now'] })
})

test('a saved update about another repository cannot reuse the chat’s earlier PR for a merge', () => {
  const call = { at, toolName: 'github_create_pull_request', toolCallId: 'site' }
  const output = { url: 'https://github.com/acme/site/pull/42' }
  const opened: AgentEvent[] = [
    { type: 'tool.started', ...call, input: { repository: 'acme/site' } },
    { type: 'tool.finished', ...call, output, isError: false },
  ]
  const news = 'The API fix is ready. https://github.com/acme/api/pull/42'
  const saved = (extra: string) =>
    read([
      ...opened,
      { ...update, text: news + '\n```replies\n[merge] Merge #42\n' + extra + '```' },
    ])
  const [pull, message, card] = saved('Not now\n')
  assert.deepEqual(pull, read(opened)[0])
  assert.ok(message?.kind === 'assistant' && message.text === news)
  assert.ok(card?.kind === 'tool' && card.toolName === 'suggest_replies')
  assert.deepEqual(card.input, { replies: ['Not now'] })
  assert.deepEqual(saved(''), [pull, message])
})
