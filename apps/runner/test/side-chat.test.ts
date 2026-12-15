import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sideStart } from '../src/harness/index.js'
import { sideFolder } from '../src/threads.js'

// A side chat (docs/side-panel.md): its first turn starts from a copy of its parent's
// conversation, saved on this computer, in its parent's folder.

const side = {
  parentId: 'parent',
  parentTitle: 'Fix the login',
  starter: true,
  digest: '- Ran Bash: ls',
}
const spec = (harness: string, accountId = 'acc') =>
  ({ side, teammate: { harness }, account: { id: accountId } }) as never

const claude = (data: Record<string, unknown>) => ({
  type: 'resume-session',
  specificationVersion: 'harness-v1',
  harnessId: 'claude-code',
  data,
})
const transcript = [
  { role: 'user' as const, text: 'Fix the login' },
  { role: 'assistant' as const, text: 'On it.' },
]

test("Claude Code forks the parent's session by its id, and is told where it is", () => {
  const start = sideStart(
    {
      accountId: 'acc',
      resume: claude({ claudeSessionId: 'abc', deferredToolUseId: 'x' }),
      transcript,
    },
    spec('claude_code'),
  )
  // Only the session's id: not the call the parent's turn waits on.
  assert.deepEqual((start.fork as { data: unknown }).data, { claudeSessionId: 'abc' })
  assert.match(start.text, /side chat beside the thread "Fix the login"/)
  assert.match(start.text, /copy of that thread’s/)
  assert.match(start.text, /- Ran Bash: ls/)
  // The copy has the conversation: it is not told it again.
  assert.doesNotMatch(start.text, /On it\./)
})

test("Codex forks the parent's thread", () => {
  const start = sideStart(
    {
      accountId: 'acc',
      resume: { type: 'resume-session', harnessId: 'codex', data: { threadId: 't1' } },
      transcript,
    },
    spec('codex'),
  )
  assert.deepEqual((start.fork as { data: unknown }).data, { threadId: 't1' })
})

test('without a conversation it can name, the parent’s is told as written', () => {
  for (const [parent, harness] of [
    // Claude Code's newest conversation in the folder could be another's: never forked so.
    [{ accountId: 'acc', resume: claude({}), transcript }, 'claude_code'],
    // On another account, whose saved conversations are elsewhere.
    [{ accountId: 'other', resume: claude({ claudeSessionId: 'abc' }), transcript }, 'claude_code'],
    // The parent ran on another harness since.
    [{ accountId: 'acc', resume: claude({ claudeSessionId: 'abc' }), transcript }, 'codex'],
    // Pi and Antigravity fork nothing.
    [{ accountId: 'acc', resume: { harnessId: 'pi', data: { entries: [] } }, transcript }, 'pi'],
    [
      {
        accountId: 'acc',
        resume: { harnessId: 'antigravity', data: { acpSessionId: 's' } },
        transcript,
      },
      'antigravity',
    ],
  ] as const) {
    const start = sideStart(parent, spec(harness))
    assert.equal(start.fork, undefined, harness)
    assert.match(start.text, /told below/)
    assert.match(
      start.text,
      /The main thread's conversation so far:\n\nUser: Fix the login\n\nYou: On it\./,
    )
  }
})

test('a parent never run on this computer leaves only the note', () => {
  const start = sideStart(undefined, spec('claude_code'))
  assert.equal(start.fork, undefined)
  assert.doesNotMatch(start.text, /conversation so far/)
  assert.match(start.text, /side chat beside the thread/)
})

test("a side chat works in its parent's folder; any other thread in its own", () => {
  assert.equal(sideFolder({ sessionId: 'chat', side }), 'parent')
  assert.equal(sideFolder({ sessionId: 'thread', side: null }), 'thread')
  assert.equal(sideFolder({ sessionId: 'thread' }), 'thread')
})
