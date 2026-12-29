import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { maintenanceActive, parkJob, requireDispatchOpen } from '../src/local-maintenance.js'

test('maintenance defers execution before claim, keeps interrupt and ack available', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'brigade-maintenance-test-'))
  const prev = process.env.BRIGADE_HOME
  process.env.BRIGADE_HOME = dir
  const file = join(dir, 'local-maintenance.lock')
  try {
    assert.equal(maintenanceActive(), false)
    writeFileSync(file, 'test', {flag: 'wx'})
    for (const job of ['schedules','wakeups','goals','missions','project-checks','chief-pass','merges','held-calls']) assert.ok(parkJob(job))
    assert.equal(parkJob('cold-events'), false)
    for (const cmd of ['thread.prompt','thread.retry']) assert.throws(() => requireDispatchOpen(cmd), {status:503})
    for (const cmd of ['thread.interrupt','thread.settle']) assert.doesNotThrow(() => requireDispatchOpen(cmd))
    unlinkSync(file)
    assert.equal(parkJob('wakeups'), false)
    assert.equal(parkJob('project-checks'), false)
    assert.doesNotThrow(() => requireDispatchOpen('thread.prompt'))
  } finally {
    if (prev === undefined) delete process.env.BRIGADE_HOME
    else process.env.BRIGADE_HOME = prev
    rmdirSync(dir)
  }
})
