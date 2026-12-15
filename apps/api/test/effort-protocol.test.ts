import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EFFORT_PROTOCOL } from '@brigade/contracts'
import { forRunnerProtocol, runnerEffort } from '../src/runner-effort.js'

// Ultra and Persistent reach only runners that know them (EFFORT_PROTOCOL): an older runner's spec
// would refuse them, so it gets Max, whenever the spec was built.

test('Ultra and Persistent go to runners that know them, Max to older ones', () => {
  for (const effort of ['ultra', 'persistent'] as const) {
    assert.equal(runnerEffort(effort, EFFORT_PROTOCOL), effort)
    assert.equal(runnerEffort(effort, EFFORT_PROTOCOL - 1), 'max')
    // A runner whose protocol is not known yet passes, as the spec's other gates.
    assert.equal(runnerEffort(effort, undefined), effort)
  }
  assert.equal(runnerEffort('xhigh', EFFORT_PROTOCOL - 1), 'xhigh')
  assert.equal(runnerEffort(null, EFFORT_PROTOCOL - 1), null)
})

test('a prompt kept while its computer was away reaches an older runner at Max', () => {
  const spec = (effort: string | null) => ({ teammate: { id: 't' }, effort, other: 1 })
  const kept = {
    type: 'thread.prompt',
    commandId: 'c',
    thread: spec('persistent'),
    then: [spec('ultra'), spec('high')],
  } as never
  const older = forRunnerProtocol(kept, EFFORT_PROTOCOL - 1) as unknown as {
    thread: { effort: string; other: number }
    then: { effort: string }[]
  }
  assert.equal(older.thread.effort, 'max')
  assert.equal(older.thread.other, 1)
  assert.deepEqual(
    older.then.map((s) => s.effort),
    ['max', 'high'],
  )
  // Built for the old runner and kept as it was: the next runner, if updated, gets Persistent.
  assert.equal((kept as { thread: { effort: string } }).thread.effort, 'persistent')
  assert.equal(forRunnerProtocol(kept, EFFORT_PROTOCOL), kept)
  assert.equal(forRunnerProtocol(kept, undefined), kept)
  // A runner's hello answer: the threads it resumes too.
  const hello = { type: 'hello.ok', resume: [spec('persistent')] } as never
  const resumed = forRunnerProtocol(hello, EFFORT_PROTOCOL - 1) as unknown as {
    resume: { effort: string }[]
  }
  assert.equal(resumed.resume[0]!.effort, 'max')
  // Nothing to change: the same message.
  const plain = { type: 'library.changed' } as never
  assert.equal(forRunnerProtocol(plain, 1), plain)
})
