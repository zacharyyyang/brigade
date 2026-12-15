import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiToRunner, BrowserToApi, TERMINAL_PROTOCOL, PROTOCOL_VERSION } from '../dist/index.js'

test('a resize is a message on both sides, within the sizes a terminal opens with', () => {
  const resize = { type: 'terminal.resize', terminalId: 't1', cols: 132, rows: 41 }
  assert.deepEqual(BrowserToApi.parse(resize), resize)
  assert.deepEqual(ApiToRunner.parse(resize), resize)
  for (const [cols, rows] of [
    [19, 24],
    [401, 24],
    [80, 4],
    [80, 201],
    [80.5, 24],
  ])
    assert.equal(BrowserToApi.safeParse({ ...resize, cols, rows }).success, false)
})

test("the runner's terminal.open names who opened it, which an older runner drops", () => {
  const open = {
    type: 'terminal.open',
    terminalId: 't1',
    memberId: 'm1',
    cols: 80,
    rows: 24,
  }
  const shape = ApiToRunner.options.find((o) => o.shape.type.value === 'terminal.open')
  assert.ok(shape)
  const { thread: _thread, ...rest } = shape.shape
  const withoutSpec = shape.pick(Object.fromEntries(Object.keys(rest).map((k) => [k, true])))
  assert.equal(withoutSpec.parse({ ...open, memberName: 'Ada' }).memberName, 'Ada')
  assert.equal(withoutSpec.parse(open).memberName, undefined)
})

test('the protocol says from which version runners take them', () => {
  assert.ok(PROTOCOL_VERSION >= TERMINAL_PROTOCOL)
})
