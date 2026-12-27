import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RunnerToApi, ScheduleOperation } from '../dist/index.js'

const rework = {
  issue: 'rank/import',
  method: 'preserve manual rows',
  basis: 'fixture-2',
  previous: 'The sort changed nothing.',
  check: 'Reopen and compare the manual row.',
}

for (const op of [
  { name: 'start_child', title: 'Import', instructions: 'Test the import.', wait: true },
  { name: 'message_thread', threadId: 'child', text: 'Test the import.' },
]) {
  test(
    op.name + ' accepts older calls and carries the complete rework plan over schedule.call',
    () => {
      assert.deepEqual(ScheduleOperation.parse(op), op)
      const call = {
        type: 'schedule.call',
        callId: 'test',
        sessionId: 'parent',
        operation: { ...op, rework },
      }
      assert.deepEqual(RunnerToApi.parse(call), call)
    },
  )

  test(op.name + ' rejects partial, blank, oversized or undeclared rework data', () => {
    const accepts = (plan) => ScheduleOperation.safeParse({ ...op, rework: plan }).success
    for (const name of Object.keys(rework)) {
      const partial = { ...rework }
      delete partial[name]
      assert.equal(accepts(partial), false)
      assert.equal(accepts({ ...rework, [name]: '  ' }), false)
      assert.equal(accepts({ ...rework, [name]: 'x'.repeat(2001) }), false)
    }
    assert.equal(accepts(null), false)
    assert.equal(accepts({ ...rework, bypass: true }), false)
  })
}
