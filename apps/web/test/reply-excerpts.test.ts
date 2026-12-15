import assert from 'node:assert/strict'
import test from 'node:test'
import { addExcerpt, setExcerpts, takeExcerpts } from '../lib/reply-drafts'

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
