import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ResumeUsagePaused } from '@brigade/contracts'

process.env.DATABASE_URL ??= 'postgresql://test@127.0.0.1:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
const { pausedThreadProvider, runStaggeredUsageResume } = await import('../src/usage-resume.js')

test('pausedThreadProvider prefers ticket payload provider and falls back to teammate harness/model', () => {
  assert.equal(
    pausedThreadProvider(
      { provider: 'antigravity', resetsAt: null },
      { teammate: { harness: 'claude_code', model: null } },
    ),
    'antigravity',
  )
  assert.equal(
    pausedThreadProvider(
      { resetsAt: null },
      { teammate: { harness: 'antigravity', model: 'gemini-3-pro' } },
    ),
    'antigravity',
  )
  assert.equal(
    pausedThreadProvider(null, {
      teammate: { harness: 'pi', model: 'openrouter/anthropic/claude-sonnet-4' },
    }),
    'openrouter',
  )
  assert.equal(pausedThreadProvider({}, { teammate: { harness: 'codex', model: null } }), 'codex')
})

test('ResumeUsagePaused requires either accountId or provider', () => {
  assert.equal(ResumeUsagePaused.safeParse({}).success, false)
  assert.equal(ResumeUsagePaused.safeParse({ accountId: 'acc_1' }).success, true)
  assert.equal(ResumeUsagePaused.safeParse({ provider: 'antigravity' }).success, true)
  assert.equal(ResumeUsagePaused.safeParse({ provider: 'unknown' }).success, false)
})

test('runStaggeredUsageResume skips malformed job keys safely', async () => {
  assert.equal(await runStaggeredUsageResume('not-json'), 'skipped')
  assert.equal(await runStaggeredUsageResume('{}'), 'skipped')
})
