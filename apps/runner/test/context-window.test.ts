import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  autoCompactWindow,
  claudeProjectDir,
  SHELL_COMPACT_WINDOW,
  TRANSCRIPT_ROTATE_BYTES,
} from '../src/harness/context-window.js'

test('a 1M shell model gets a compaction window; others none', () => {
  for (const model of ['claude-mythos-2', 'claude-mythos-4', 'claude-mythos-8', 'claude-mythos-9'])
    assert.equal(autoCompactWindow(model), SHELL_COMPACT_WINDOW, model)
  for (const model of ['claude-opus-5-5', 'claude-mythos-1', 'gpt-6.2-sol', '', null, undefined])
    assert.equal(autoCompactWindow(model), undefined, String(model))
  // Well under the 1M window: the reply, tools and the summary still fit.
  assert.ok(SHELL_COMPACT_WINDOW < 1_000_000)
})

test("Claude Code's project folder for a thread's working directory", () => {
  assert.equal(
    claudeProjectDir(
      'C:\\Users\\zacha\\.brigade\\teammates\\cmwztxrgi00d20slhqewvx5yh\\threads\\cmwztzn3400d60slheyg14ql7',
      'C:\\cfg',
    ),
    'C:\\cfg\\projects\\C--Users-zacha--brigade-teammates-cmwztxrgi00d20slhqewvx5yh-threads-cmwztzn3400d60slheyg14ql7',
  )
})

test('transcripts rotate below any 1M window in practice', () => {
  // ~18 bytes per token in a Claude Code transcript: 10 MB is far under 1M tokens.
  assert.ok(TRANSCRIPT_ROTATE_BYTES / 18 < 700_000)
})
