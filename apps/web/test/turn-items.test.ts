import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recoveredErrors, TurnTracker } from '../lib/turn-items'

type Assistant = {
  kind: 'assistant'
  key: string
  text: string
  done: boolean
  images?: Record<string, string>
}

type Tool = {
  kind: 'tool'
  key: string
  toolName: string
  finished: boolean
  output?: unknown
}

function makeTracker() {
  const items: (Assistant | Tool)[] = []
  const tracker = new TurnTracker<Assistant, Tool>((item) => items.push(item))
  return { items, tracker }
}

test('reused harness block ids across turns create separate messages and reply cards', () => {
  const { items, tracker } = makeTracker()

  // Turn 1: acp-text-3 + acp-text-3:suggest_replies
  tracker.messageDelta(
    'mneon:acp-text-3',
    true,
    () => ({ kind: 'assistant', key: 'm10', text: 'First ', done: false }),
    (m) => (m.text += 'First '),
  )
  tracker.messageDone(
    'mneon:acp-text-3',
    true,
    () => ({ kind: 'assistant', key: 'm11', text: 'First reply', done: true }),
    (m) => {
      m.text = 'First reply'
      m.done = true
    },
  )
  tracker.toolStarted('tneon:acp-text-3:suggest_replies', 'suggest_replies', true, () => ({
    kind: 'tool',
    key: 't12',
    toolName: 'suggest_replies',
    finished: false,
  }))
  const card1 = tracker.toolFinished('tneon:acp-text-3:suggest_replies')
  assert.ok(card1)
  card1.finished = true
  tracker.endTurn()

  // Turn 2: @ai-sdk/harness-acp resets blockCounter and emits acp-text-3 again.
  tracker.messageDelta(
    'mneon:acp-text-3',
    true,
    () => ({ kind: 'assistant', key: 'm20', text: 'Second ', done: false }),
    (m) => (m.text += 'Second '),
  )
  tracker.messageDone(
    'mneon:acp-text-3',
    true,
    () => ({ kind: 'assistant', key: 'm21', text: 'Second reply', done: true }),
    (m) => {
      m.text = 'Second reply'
      m.done = true
    },
  )
  tracker.toolStarted('tneon:acp-text-3:suggest_replies', 'suggest_replies', true, () => ({
    kind: 'tool',
    key: 't22',
    toolName: 'suggest_replies',
    finished: false,
  }))
  const card2 = tracker.toolFinished('tneon:acp-text-3:suggest_replies')
  assert.ok(card2)
  card2.finished = true
  tracker.endTurn()

  // Async message.images arriving after turn.completed attaches to Turn 2's message.
  const imgTarget = tracker.messageImages('mneon:acp-text-3')
  assert.ok(imgTarget)
  imgTarget.images = { 'diagram.png': 'stored:1' }

  const assistants = items.filter((i): i is Assistant => i.kind === 'assistant')
  const tools = items.filter((i): i is Tool => i.kind === 'tool')
  assert.deepEqual(
    assistants.map((m) => ({ key: m.key, text: m.text, done: m.done, images: m.images })),
    [
      { key: 'm10', text: 'First reply', done: true, images: undefined },
      { key: 'm20', text: 'Second reply', done: true, images: { 'diagram.png': 'stored:1' } },
    ],
  )
  assert.deepEqual(
    tools.map((t) => t.key),
    ['t12', 't22'],
  )
})

test('a hidden context message or card before firstSeq never swallows a visible turn with the same id', () => {
  const { items, tracker } = makeTracker()

  // Context event before firstSeq (shown = false), without an intervening turn.completed.
  tracker.messageDone(
    'mneon:acp-text-5',
    false,
    () => ({ kind: 'assistant', key: 'm5', text: 'Old context reply', done: true }),
    (m) => {
      m.text = 'Old context reply'
      m.done = true
    },
  )
  tracker.toolStarted('tneon:acp-text-5:suggest_replies', 'suggest_replies', false, () => ({
    kind: 'tool',
    key: 't6',
    toolName: 'suggest_replies',
    finished: false,
  }))
  const oldCard = tracker.toolFinished('tneon:acp-text-5:suggest_replies')
  assert.ok(oldCard)
  oldCard.finished = true

  // Visible turn reuses acp-text-5.
  tracker.messageDelta(
    'mneon:acp-text-5',
    true,
    () => ({ kind: 'assistant', key: 'm100', text: 'Full draft', done: false }),
    (m) => (m.text += 'Full draft'),
  )
  tracker.messageDone(
    'mneon:acp-text-5',
    true,
    () => ({ kind: 'assistant', key: 'm101', text: 'Full draft complete', done: true }),
    (m) => {
      m.text = 'Full draft complete'
      m.done = true
    },
  )
  tracker.toolStarted('tneon:acp-text-5:suggest_replies', 'suggest_replies', true, () => ({
    kind: 'tool',
    key: 't102',
    toolName: 'suggest_replies',
    finished: false,
  }))

  assert.equal(items.length, 2)
  assert.deepEqual(items[0], {
    kind: 'assistant',
    key: 'm100',
    text: 'Full draft complete',
    done: true,
  })
  assert.equal(items[1]!.key, 't102')
})

test('an in-progress stream spanning firstSeq becomes visible when it reaches the page', () => {
  const { items, tracker } = makeTracker()

  tracker.messageDelta(
    'mneon:b1',
    false,
    () => ({ kind: 'assistant', key: 'm99', text: 'Part 1 ', done: false }),
    (m) => (m.text += 'Part 1 '),
  )
  assert.equal(items.length, 0)

  tracker.messageDone(
    'mneon:b1',
    true,
    () => ({ kind: 'assistant', key: 'm100', text: 'Part 1 Part 2', done: true }),
    (m) => {
      m.text = 'Part 1 Part 2'
      m.done = true
    },
  )
  assert.deepEqual(items, [{ kind: 'assistant', key: 'm99', text: 'Part 1 Part 2', done: true }])
})

test('duplicate tool calls in the same turn stay deduped, while crashed turns end cleanly', () => {
  const { items, tracker } = makeTracker()

  // Same call started twice in one turn: one item.
  const first = tracker.toolStarted('tneon:call-1', 'bash', true, () => ({
    kind: 'tool',
    key: 't1',
    toolName: 'bash',
    finished: false,
  }))
  const duplicate = tracker.toolStarted('tneon:call-1', 'bash', true, () => ({
    kind: 'tool',
    key: 't2',
    toolName: 'bash',
    finished: false,
  }))
  assert.ok(first)
  assert.equal(duplicate, undefined)

  // Crashed mid-stream without message.done, then a new turn starts (endTurn).
  tracker.messageDelta(
    'mneon:acp-text-1',
    true,
    () => ({ kind: 'assistant', key: 'm3', text: 'Partial...', done: false }),
    (m) => (m.text += 'Partial...'),
  )
  tracker.endTurn()

  tracker.messageDelta(
    'mneon:acp-text-1',
    true,
    () => ({ kind: 'assistant', key: 'm4', text: 'Fresh turn', done: false }),
    (m) => (m.text += 'Fresh turn'),
  )

  const assistants = items.filter((i): i is Assistant => i.kind === 'assistant')
  assert.deepEqual(
    assistants.map((m) => ({ key: m.key, text: m.text })),
    [
      { key: 'm3', text: 'Partial...' },
      { key: 'm4', text: 'Fresh turn' },
    ],
  )
})

const start = { kind: 'start', teammateId: 'mark', key: 's1' }
const failed = { kind: 'error', key: 'e2' }
const retry = { ...start, key: 's3' }
const done = { kind: 'turn', finishReason: 'stop', key: 'c4' }

test('a successful retry settles earlier failures, including a restore before startup', () => {
  assert.deepEqual([...recoveredErrors([failed, retry, done])], ['e2'])
  assert.deepEqual(
    [
      ...recoveredErrors([
        start,
        failed,
        { kind: 'note', key: 'n' },
        retry,
        { kind: 'error', key: 'again' },
        { ...start, key: 'next' },
        done,
        { kind: 'error', key: 'latest' },
      ]),
    ],
    ['e2', 'again'],
  )
})

test('an unfinished retry, interruption or unrelated turn leaves the alert visible', () => {
  for (const after of [
    [retry],
    [done],
    [retry, { ...done, finishReason: 'interrupted' }],
    [retry, { ...done, finishReason: 'error' }],
    [{ ...retry, teammateId: 'sam' }, done],
    [{ kind: 'gap', key: 'g' }, retry, done],
    [{ kind: 'user', key: 'u' }, retry, done],
  ])
    assert.equal(recoveredErrors([start, failed, ...after]).size, 0)
})
