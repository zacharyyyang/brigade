import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codexBridgeTurn } from './fixtures/codex-bridge.js'

// harness-codex 1.0.198 waits, before a turn ends, until the Codex thread has no background
// terminal left. A dev server or watcher a teammate left running is one for good: the turn would
// stay open with nothing coming, until the runner's stall check failed it. Brigade's patch keeps
// the turn ending when Codex ends it, as before.

test(
  'a Codex turn ends when Codex ends it, with a background terminal still running',
  { timeout: 60_000 },
  async () => {
    const turn = await codexBridgeTurn({
      env: { FAKE_CODEX_TERMINAL: '1', FAKE_CODEX_REPLY: 'Dev server started on port 3000.' },
    })
    assert.equal(turn.error, undefined)
    assert.equal(turn.text, 'Dev server started on port 3000.')
    // Never asked: the turn does not wait on them.
    assert.equal(
      turn.requests.some((r) => r.method === 'thread/backgroundTerminals/list'),
      false,
    )
  },
)
