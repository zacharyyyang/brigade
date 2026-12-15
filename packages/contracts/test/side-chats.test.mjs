import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SIDE_DIGEST_MAX, sideDigest, sideChatNote } from '../dist/index.js'

test('the digest is what the thread did since its last finished turn', () => {
  const digest = sideDigest([
    { type: 'message.user', text: 'Old question' },
    { type: 'message.done', text: 'Old answer' },
    { type: 'turn.completed' },
    { type: 'message.user', text: 'Fix the\nlogin bug' },
    { type: 'tool.started', toolName: 'Bash', input: { command: 'pnpm test' } },
    { type: 'tool.finished', toolName: 'Bash', isError: true },
    { type: 'tool.started', toolName: 'mcp__harness-tools__open_ticket', input: { title: 'Ask' } },
    { type: 'message.done', text: 'Tests fail, looking.' },
    { type: 'usage.updated' },
  ])
  assert.equal(
    digest,
    [
      '- The person wrote: Fix the login bug',
      '- Ran Bash: pnpm test',
      '- Bash failed',
      '- Ran open_ticket: Ask',
      '- The teammate wrote: Tests fail, looking.',
    ].join('\n'),
  )
})

test('a thread whose last turn ended has nothing to tell', () => {
  assert.equal(sideDigest([{ type: 'message.user', text: 'Hi' }, { type: 'turn.completed' }]), '')
  assert.equal(sideDigest([]), '')
})

test('a long digest keeps its newest lines, within the cap', () => {
  const events = Array.from({ length: 400 }, (_, i) => ({
    type: 'tool.started',
    toolName: 'Bash',
    input: { command: `step ${i} ${'x'.repeat(40)}` },
  }))
  const digest = sideDigest(events)
  assert.ok(digest.length <= SIDE_DIGEST_MAX + 40, `${digest.length}`)
  assert.match(digest, /^- \(\d+ earlier steps left out\)/)
  assert.match(digest, /step 399/)
  assert.doesNotMatch(digest, /step 0 /)
})

test('a long message is cut to one line', () => {
  const digest = sideDigest([{ type: 'message.done', text: 'a'.repeat(5000) }])
  assert.ok(digest.length < 700)
  assert.ok(digest.endsWith('…'))
})

test('the note frames the side chat, then the digest', () => {
  const forked = sideChatNote({
    parentTitle: 'Fix "login"',
    digest: '- Ran Bash: ls',
    forked: true,
  })
  assert.match(forked, /side chat beside the thread "Fix login"/)
  assert.match(forked, /copy of that thread’s/)
  assert.match(forked, /do not continue or redo its task/)
  assert.match(forked, /since its last finished turn[^]*- Ran Bash: ls$/)
  const written = sideChatNote({ parentTitle: 'T', digest: '', forked: false })
  assert.match(written, /told below/)
  assert.doesNotMatch(written, /since its last finished turn/)
})
