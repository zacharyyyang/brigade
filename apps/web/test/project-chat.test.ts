import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inboxLine, inboxNote } from '@brigade/contracts'
import { chatFirst, newsCount, newsTurn, quietReason } from '../lib/project-chat'

// How a project's chat reads (docs/project-chat.md): what its threads' news brought folds away.

test('a news turn shows what it told the person, or folds whole when it had nothing to tell', () => {
  assert.equal(newsTurn(['other', 'message', 'said', 'message'], false), 'said')
  assert.equal(newsTurn(['other', 'message'], true), 'quiet')
  // It only answered in words: they show, as in any thread.
  assert.equal(newsTurn(['other', 'message'], false), null)
})

test('a turn the person wrote in reads as any other, whatever its lead called', () => {
  assert.equal(newsTurn(['person', 'message', 'said'], false), null)
  assert.equal(newsTurn(['other', 'person', 'message'], true), null)
})

test('an inbox counts its reports, and what came with them as one', () => {
  const report = (id: string) =>
    inboxLine({
      id,
      title: 'Page',
      teammate: 'Cody',
      report: { status: 'report', summary: 'Done.', at: '2026-12-25T09:00:00.000Z' },
    })
  assert.equal(newsCount(inboxNote([report('a'), report('b')])), 2)
  assert.equal(newsCount(inboxNote([report('a'), 'A merge.'])), 2)
  assert.equal(newsCount(inboxNote(['A merge.'])), 1)
})

test('a quiet turn says why in its lead’s words', () => {
  const end = (input: unknown) => ({ toolName: 'mcp__harness-tools__end_turn', input })
  assert.equal(quietReason([end({ reason: 'Sent it\nback' })]), 'Sent it back')
  assert.equal(quietReason([end(null)]), '')
  assert.equal(quietReason([{ toolName: 'read_child', input: { reason: 'no' } }]), '')
})

test('on a project, the member’s own chat comes first; another member’s stays in its place', () => {
  const thread = (id: string, chatOfProjectId: string | null, by: string) => ({
    id,
    chatOfProjectId,
    startedBy: { id: by },
  })
  const shown = [thread('a', null, 'me'), thread('b', 'p', 'bob'), thread('c', 'p', 'me')]
  assert.equal(chatFirst(shown, 'p', 'me')?.id, 'c')
  assert.equal(chatFirst(shown, undefined, 'me'), undefined)
  assert.equal(chatFirst(shown, 'p', 'eve'), undefined)
})

test('the work strip groups each thread once, with decisions and failures first', async () => {
  const { workGroups } = await import('../lib/project-chat')
  const states = [
    'idle',
    'working',
    'ready',
    'queued',
    'review',
    'paused',
    'scheduled',
    // No work yet: shown apart, above the message box.
    'suggested',
    'blocked',
    'needs_parent',
    'done',
    'needs_you',
    'waiting',
    'failed',
    'cancelled',
  ] as const
  assert.deepEqual(
    workGroups(states.map((state) => ({ state }))).map((group) => [group.label, group.rows.length]),
    [
      ['Needs you', 2],
      ['Queued', 1],
      ['Ready', 1],
      ['Working', 1],
      ['In review', 1],
      ['Waiting', 2],
      ['Scheduled', 1],
      ['Blocked', 1],
      ['Paused', 1],
      ['Done', 1],
      ['Stopped', 2],
    ],
  )
  assert.deepEqual(workGroups([]), [])
})

test('the queue stays visible on a busy project with the oldest wait first and ready tasks in priority order', async () => {
  const { workGroups, workSummary } = await import('../lib/project-chat')
  const groups = workGroups([
    { state: 'needs_you' },
    { state: 'working' },
    { state: 'done' },
    { state: 'blocked' },
    { state: 'ready', title: 'Priority task' },
    { state: 'queued', title: 'Later', queue: { since: '2026-12-25T10:01:00Z' } },
    { state: 'ready', title: 'Second' },
    { state: 'queued', title: 'First', queue: { since: '2026-12-25T10:00:00Z' } },
  ])
  const { queue, visible, more } = workSummary(groups)
  assert.deepEqual(
    queue.map((g) => [g.label, g.rows.map((r) => r.title)]),
    [
      ['Queued', ['First', 'Later']],
      ['Ready', ['Priority task', 'Second']],
    ],
  )
  assert.deepEqual(
    visible.map((g) => g.label),
    ['Needs you', 'Working'],
  )
  assert.equal(more, 2)
  assert.deepEqual(workSummary([]), { queue: [], visible: [], more: 0 })
})
