import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FirstTurns } from '../lib/turn-run'

test("each teammate's first turn is its first, later ones are not", () => {
  const firsts = new FirstTurns()
  firsts.see(1)
  assert.equal(firsts.start('riley'), true)
  firsts.see(2)
  firsts.see(3)
  assert.equal(firsts.start('riley'), false)
  // Another teammate brought in later: its own first turn.
  firsts.see(4)
  assert.equal(firsts.start('kai'), true)
})

test('a page that starts later in the thread knows no first turn', () => {
  const firsts = new FirstTurns()
  firsts.see(40)
  assert.equal(firsts.start('riley'), false)
})

test('past events missing (a gap, or a seq skipped) no turn after them is taken for a first', () => {
  const gap = new FirstTurns()
  gap.see(1)
  gap.see(2, true)
  assert.equal(gap.start('riley'), false)
  const skipped = new FirstTurns()
  skipped.see(1)
  skipped.see(5)
  assert.equal(skipped.start('riley'), false)
})
