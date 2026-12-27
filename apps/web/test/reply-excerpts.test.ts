import assert from 'node:assert/strict'
import test from 'node:test'
import { addExcerpt, createMessageDraft, setExcerpts, takeExcerpts } from '../lib/reply-drafts'

test('sending after a model save leaves later selections in their own draft', () => {
  addExcerpt('side', 'first')
  addExcerpt('side', 'second')
  assert.equal(takeExcerpts('side', ['first']), true)
  assert.equal(takeExcerpts('side', ['second']), true)
  assert.equal(takeExcerpts('side', ['second']), false)
})

test('removing a submitted selection cancels the stale send and preserves the replacement', () => {
  setExcerpts('main', ['replacement'])
  assert.equal(takeExcerpts('main', ['removed']), false)
  assert.equal(takeExcerpts('main', ['replacement']), true)
})

test('inline and quick compose share current text while other drafts stay independent', () => {
  const message = createMessageDraft()
  const other = createMessageDraft()
  const updates: string[] = []
  const stop = message.subscribe(() => updates.push(message.get()))
  message.set('hello')
  message.set((current) => current + ' world')
  message.set('hello world')
  stop()
  assert.deepEqual(updates, ['hello', 'hello world'])
  assert.equal(other.get(), '')
  assert.equal(message.get(), 'hello world')
  message.set('')
  assert.equal(message.get(), '')
  assert.equal(updates.length, 2)
})
