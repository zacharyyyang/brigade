import assert from 'node:assert/strict'
import { test } from 'node:test'
import { childNote, singleNote } from '@brigade/contracts'
import { recoveredRuns } from '../lib/recovered-runs'

const text = singleNote({
  id: 'run1',
  title: 'Midday check',
  teammate: 'Mark',
  schedule: 'Midday',
  report: { status: 'failed', summary: 'Bridge timed out', at: new Date(10).toISOString() },
})
const notice = { kind: 'user', key: 'u1', text, brigade: childNote(text)!, at: 20 }
const error = {
  kind: 'error',
  key: 'e1',
  at: 30,
  message:
    "Could not put Mark's files for this thread back on this computer, so its turn did not start (Error: tar exited with null). Send a message to try again.",
}
const run = {
  id: 'run1',
  origin: 'schedule' as const,
  status: 'idle',
  tickets: [],
  report: { status: 'nothing' as const, summary: 'Nothing new', at: new Date(40).toISOString() },
}

test('a recovered schedule updates its parent card and explains the missed failure notice', () => {
  const result = recoveredRuns([notice, { kind: 'preparing', key: 'p' }, error], [run])
  assert.equal(result.cards.get('u1')?.summary, 'Nothing new')
  assert.equal(result.cards.get('u1')?.status, 'nothing')
  assert.deepEqual([...result.missedUpdates], ['e1'])
})

test('only the same completed run with a newer successful report can replace a failure', () => {
  for (const candidate of [
    { ...run, id: 'run2' },
    { ...run, origin: 'child' as const },
    { ...run, status: 'running' },
    { ...run, status: 'failed' },
    { ...run, report: null },
    { ...run, report: { ...run.report, status: 'needs_person' as const } },
    { ...run, report: { ...run.report, at: new Date(15).toISOString() } },
    {
      ...run,
      tickets: [{ id: 't', type: 'input', title: 'Review', createdAt: new Date().toISOString() }],
    },
  ]) {
    const result = recoveredRuns([notice, error], [candidate])
    assert.equal(result.cards.size, 0)
    assert.equal(result.missedUpdates.size, 0)
  }
})

test('a parent error stays active for new work, a later failure, or a report with news', () => {
  for (const kind of ['start', 'gap', 'user', 'assistant', 'turn']) {
    assert.equal(
      recoveredRuns([notice, { kind, key: 'boundary' }, error], [run]).missedUpdates.size,
      0,
    )
  }
  assert.equal(recoveredRuns([notice, { ...error, at: 50 }], [run]).missedUpdates.size, 0)
  assert.equal(
    recoveredRuns([notice, { ...error, message: 'Sign in again' }], [run]).missedUpdates.size,
    0,
  )
  const news = recoveredRuns(
    [notice, error],
    [{ ...run, report: { ...run.report, status: 'report' } }],
  )
  assert.equal(news.cards.get('u1')?.status, 'report')
  assert.equal(news.missedUpdates.size, 0)
})

test('a later report card for the same run shows the result only once', () => {
  const report = { ...run.report, status: 'report' as const, summary: 'New result' }
  const followUp = (id: string) => ({
    ...notice,
    key: 'u2',
    at: 50,
    text: singleNote({ id, title: 'Midday check', teammate: 'Mark', schedule: 'Midday', report }),
  })
  const cards = (id: string) =>
    recoveredRuns([notice, error, followUp(id)], [{ ...run, report }]).cards
  assert.equal(cards('run2').get('u1')?.summary, 'New result')
  assert.equal(cards('run1').get('u1'), null)
})
