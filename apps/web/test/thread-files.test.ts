import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ThreadFile } from '@brigade/contracts'
import {
  isTargetFile,
  joinFrontMatter,
  opensAsDocument,
  splitFrontMatter,
  threadFileQuery,
  threadFileTarget,
} from '../lib/thread-files'

const file = (over: Partial<ThreadFile>): ThreadFile => ({
  source: 'thread',
  path: 'drafts/post.md',
  contentType: 'text/markdown',
  size: 10,
  text: '# Post\n',
  truncated: false,
  teammateId: 'neon',
  hash: 'abc',
  ...over,
})

test('a Markdown file of a working folder or given to the thread opens as a document', () => {
  assert.equal(opensAsDocument(file({})), true)
  assert.equal(opensAsDocument(file({ source: 'attachment', teammateId: undefined })), true)
})

test('a library file, another text file or a binary one does not', () => {
  assert.equal(opensAsDocument(file({ source: 'library', documentId: 'd1' })), false)
  assert.equal(opensAsDocument(file({ contentType: 'text/plain', path: 'notes.txt' })), false)
  assert.equal(opensAsDocument(file({ text: undefined })), false)
})

test("a working folder's file is read again as it was opened, from its teammate's folder", () => {
  // Opened by its absolute path: read again by that path, not the one the read answered with,
  // which may name a library file of the same path.
  const target = threadFileTarget('t1', file({}), '/home/neon/thread/drafts/post.md:12')
  assert.deepEqual(target, {
    kind: 'thread_file',
    threadId: 't1',
    teammateId: 'neon',
    path: '/home/neon/thread/drafts/post.md',
  })
  assert.equal(
    threadFileQuery(target),
    '/threads/t1/file?path=%2Fhome%2Fneon%2Fthread%2Fdrafts%2Fpost.md&teammateId=neon',
  )
})

test('a read that fell back to another folder, the library or an attachment is not the file', () => {
  const target = threadFileTarget('t1', file({}), 'drafts/post.md')
  assert.equal(isTargetFile(target, file({})), true)
  assert.equal(isTargetFile(target, file({ teammateId: 'cody' })), false)
  assert.equal(isTargetFile(target, file({ source: 'library', documentId: 'd1' })), false)
  assert.equal(isTargetFile(target, file({ source: 'attachment', teammateId: undefined })), false)
})

test('a Markdown file cut at 1 MB stays in the file panel', () => {
  assert.equal(opensAsDocument(file({ truncated: true })), false)
})

test('a file given to the thread is named as the thread names it, with its original to download', () => {
  const target = threadFileTarget(
    't1',
    file({
      source: 'attachment',
      path: 'brief.md',
      attachmentId: 'a1',
      teammateId: undefined,
      hash: undefined,
    }),
    'attachments/brief.md',
  )
  assert.deepEqual(target, {
    kind: 'thread_file',
    threadId: 't1',
    path: 'attachments/brief.md',
    attachmentId: 'a1',
  })
  assert.equal(isTargetFile(target, file({ source: 'attachment', teammateId: undefined })), true)
  assert.equal(isTargetFile(target, file({})), false)
  assert.equal(threadFileQuery(target), '/threads/t1/file?path=attachments%2Fbrief.md')
})

test('front matter is kept aside and written back as it was', () => {
  const text = '---\nname: ship\ndescription: Ship it\n---\n# Ship\n\nSteps.\n'
  const { front, body } = splitFrontMatter(text)
  assert.equal(front, '---\nname: ship\ndescription: Ship it\n---\n')
  assert.equal(body, '# Ship\n\nSteps.\n')
  assert.equal(joinFrontMatter(front, body, true), text)
})

test('a file without front matter is all body', () => {
  assert.deepEqual(splitFrontMatter('# Title\n---\nmore'), {
    front: '',
    body: '# Title\n---\nmore',
  })
  // A rule at the very top with no end is no front matter.
  assert.deepEqual(splitFrontMatter('---\nno end'), { front: '', body: '---\nno end' })
})

test('the final newline the file had is kept, and none is added', () => {
  assert.equal(joinFrontMatter('', '# A', true), '# A\n')
  assert.equal(joinFrontMatter('', '# A', false), '# A')
  assert.equal(joinFrontMatter('', '# A\n', true), '# A\n')
})
