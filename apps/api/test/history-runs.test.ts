import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lastRuns } from '../src/history-runs.js'

const row = (seq: number, type: string, data: Record<string, unknown> = {}) => ({
  seq,
  type,
  data: { type, ...data },
})

test('each teammate’s latest turn comes with the model its usage named and its end', () => {
  const rows = [
    row(1, 'turn.started', { teammateId: 'a', harness: 'claude_code', model: null }),
    row(2, 'turn.completed'),
    row(3, 'turn.started', {
      teammateId: 'a',
      harness: 'claude_code',
      model: null,
      effort: 'high',
    }),
    row(4, 'usage.updated', { model: 'claude-opus-5-5' }),
    row(5, 'usage.updated', { model: 'claude-haiku-5-5' }),
    row(6, 'turn.completed'),
    // B answers last: A's turn would be lost with only the thread's latest.
    row(7, 'turn.started', { teammateId: 'b', harness: 'codex', model: 'gpt-6.2-sol' }),
    row(8, 'turn.completed'),
    // Claude Code's usage after its turn ended (suggestions) still names its model.
    row(9, 'usage.updated', { model: 'gpt-6-luna', teammateId: 'b' }),
  ]
  assert.deepEqual(
    lastRuns(rows).map((r) => r.seq),
    [3, 4, 6, 7, 9, 8],
  )
})

test('another teammate’s usage, or one after the next turn started, is not its own', () => {
  const rows = [
    row(1, 'turn.started', { teammateId: 'a' }),
    row(2, 'usage.updated', { model: 'x', teammateId: 'b' }),
    row(3, 'turn.completed'),
    row(4, 'turn.started', { teammateId: 'b' }),
    row(5, 'usage.updated', { model: 'y' }),
  ]
  assert.deepEqual(
    lastRuns(rows).map((r) => r.seq),
    [1, 3, 4, 5],
  )
})

test('after an account switch in it, the model the next account ran', () => {
  const rows = [
    row(1, 'turn.started', { teammateId: 'a', harness: 'codex', model: 'gpt-6.2-sol' }),
    row(2, 'usage.updated', { model: 'gpt-6.2-sol' }),
    row(3, 'account.switched', { toAccountId: 'free' }),
    row(4, 'usage.updated', { model: 'gpt-6-luna' }),
    row(5, 'turn.completed'),
  ]
  assert.deepEqual(
    lastRuns(rows).map((r) => r.seq),
    [1, 4, 5],
  )
})
