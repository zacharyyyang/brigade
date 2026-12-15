import assert from 'node:assert/strict'
import { test } from 'node:test'
import { KEEP_MAX, KEEP_MS, SignInRelay, type SignInMessage } from '../src/sign-in-relay.js'

// A sign-in's link or outcome said while the runner is not connected, or taken by a socket that
// died before it arrived, used to be lost: the member waited on "Installing…" or "Signing in"
// with nothing coming. Each sign-in's latest word is said again on each welcome for a while, and
// its hello names it meanwhile (waiting), so the API keeps it.
function relay() {
  let connected = true
  let clock = 0
  const sent: SignInMessage[] = []
  const r = new SignInRelay(
    (message) => {
      if (!connected) return false
      sent.push(message)
      return true
    },
    () => clock,
  )
  return {
    r,
    sent,
    connect: (on: boolean) => (connected = on),
    later: (ms: number) => (clock += ms),
  }
}

const prompt = (loginId: string, url = 'https://auth.openai.com/codex/device'): SignInMessage => ({
  type: 'account.login.prompt',
  loginId,
  url,
  userCode: 'ABCD-1234',
  flow: 'device',
})
const done = (loginId: string, ok = true): SignInMessage => ({
  type: 'account.login.done',
  loginId,
  ok,
})

test('said at once while connected', () => {
  const { r, sent } = relay()
  r.post(prompt('l1'))
  assert.deepEqual(sent, [prompt('l1')])
})

test('kept while away, the latest only, and said once welcomed again', () => {
  const { r, sent, connect } = relay()
  connect(false)
  r.post({ type: 'account.login.progress', loginId: 'l1', step: 'installing' })
  r.post(prompt('l1'))
  assert.deepEqual(r.waiting, ['l1'])
  connect(true)
  r.flush()
  assert.deepEqual(sent, [prompt('l1')])
})

test('an outcome the socket took but that never arrived is said again on the next welcome', () => {
  const { r, sent } = relay()
  // Handed to the socket, which died before it went out.
  r.post(done('l1'))
  assert.deepEqual(r.waiting, ['l1'], 'its hello still names it')
  r.flush()
  // Lost again during that replay: said again on the one after.
  r.flush()
  assert.deepEqual(sent, [done('l1'), done('l1'), done('l1')])
})

test('nothing replaces an outcome', () => {
  const { r, sent, connect } = relay()
  connect(false)
  r.post(done('l1'))
  r.post(prompt('l1'))
  connect(true)
  r.flush()
  assert.deepEqual(sent, [done('l1')])
})

test('a later word replaces the one kept from before', () => {
  const { r, sent, connect } = relay()
  connect(false)
  r.post(prompt('l1', 'https://example.com/old'))
  connect(true)
  r.post(done('l1'))
  r.flush()
  assert.deepEqual(sent, [done('l1'), done('l1')])
})

test('forgotten once past the time anything could still come of it', () => {
  const { r, sent, later } = relay()
  r.post(done('l1'))
  later(KEEP_MS - 1)
  r.post(prompt('l2'))
  assert.deepEqual(r.waiting, ['l1', 'l2'])
  later(2)
  assert.deepEqual(r.waiting, ['l2'])
  sent.length = 0
  r.flush()
  assert.deepEqual(sent, [prompt('l2')])
})

test('a link answered with a code is not said again over the code being checked', () => {
  const { r, sent } = relay()
  r.post(prompt('l1'))
  r.answered('l1')
  r.flush()
  assert.deepEqual(sent, [prompt('l1')])
  // Its outcome still is.
  r.post(done('l1'))
  r.answered('l1')
  r.flush()
  assert.deepEqual(sent, [prompt('l1'), done('l1'), done('l1')])
})

test('at most KEEP_MAX kept, the oldest going first, so hello stays within its limit', () => {
  const { r } = relay()
  for (let i = 0; i < KEEP_MAX + 81; i++) r.post(done(`l${i}`))
  assert.equal(r.waiting.length, KEEP_MAX)
  assert.equal(r.waiting[0], `l81`)
  assert.equal(r.waiting.at(-1), `l${KEEP_MAX + 80}`)
})

test('past KEEP_MAX, links go before outcomes, so an outcome not yet said is kept', () => {
  const { r, connect } = relay()
  connect(false)
  r.post(done('first'))
  for (let i = 0; i < KEEP_MAX; i++) r.post(prompt(`p${i}`))
  assert.equal(r.waiting.length, KEEP_MAX)
  assert.ok(r.waiting.includes('first'), 'the outcome stays')
  assert.equal(r.waiting.includes('p0'), false, 'the oldest link went')
})
