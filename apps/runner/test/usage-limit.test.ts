// Claude Code's out-of-usage messages: an account that ran out moves the thread to the member's
// next account, never shows as the teammate failing.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AgentEvent } from '@brigade/contracts'
import { EventMapper } from '../src/harness/events.js'

test('recognises the limits Claude Code names, as running out of usage', () => {
  for (const message of [
    "You've hit your 5-hour limit · resets 3:40pm (UTC)",
    "You've hit your weekly limit · resets Nov 20, 9am",
    "You've hit your Opus limit",
    "You've hit your limit",
    'Claude AI usage limit reached|1763307600',
  ])
    assert.ok(EventMapper.exhaustedBy(message), message)
  assert.equal(EventMapper.exhaustedBy('API Error: 500 Internal server error'), undefined)
})

test("a limit's error message is no error of the thread's, and keeps when its limit resets", () => {
  const events: AgentEvent[] = []
  const mapper = new EventMapper((event) => events.push(event))
  mapper.map({
    type: 'raw',
    rawValue: {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', resetsAt: 1763307600 },
    },
  } as never)
  mapper.map({
    type: 'error',
    error: new Error("You've hit your 5-hour limit · resets 3:40pm (UTC)"),
  } as never)
  assert.equal(events.filter((e) => e.type === 'error').length, 0)
  assert.equal(mapper.exhausted?.resetsAt, new Date(1763307600 * 1000).toISOString())
})

test('recognises Antigravity individual quota reached and parses relative reset duration', () => {
  const now = Date.UTC(2026, 11, 3, 10, 0, 0)
  const msg =
    '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h47m25s.'
  const parsed = EventMapper.exhaustedBy(msg, now)
  assert.ok(parsed)
  assert.equal(parsed.resetsAt, new Date(now + (3 * 3600 + 47 * 60 + 25) * 1000).toISOString())
  assert.equal(
    EventMapper.exhaustedBy('Daily quota reached. Resets in 1d 2h 30m.', now)?.resetsAt,
    new Date(now + (24 * 3600 + 2 * 3600 + 30 * 60) * 1000).toISOString(),
  )
})

test('suppresses Antigravity CLI warning text block and marks mapper exhausted only on Antigravity', () => {
  const warning =
    '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h47m25s.'

  const agyEvents: AgentEvent[] = []
  const agyMapper = new EventMapper(
    (event) => agyEvents.push(event),
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    true,
  )
  agyMapper.map({ type: 'text-delta', id: 'msg-1', text: warning } as never)
  agyMapper.map({ type: 'text-end', id: 'msg-1' } as never)
  assert.equal(
    agyEvents.filter((e) => e.type === 'message.delta' || e.type === 'message.done').length,
    0,
  )
  assert.ok(agyMapper.exhausted)
  assert.ok(agyMapper.exhausted.resetsAt)

  // Non-Antigravity harnesses never treat assistant text as an account quota stop.
  const otherEvents: AgentEvent[] = []
  const otherMapper = new EventMapper((event) => otherEvents.push(event))
  otherMapper.map({ type: 'text-delta', id: 'msg-2', text: warning } as never)
  otherMapper.map({ type: 'text-end', id: 'msg-2' } as never)
  assert.equal(otherMapper.exhausted, undefined)
  assert.equal(otherEvents.filter((e) => e.type === 'message.done').length, 1)
})

test('normal replies mentioning quota reached or external rate limits are not treated as exhausted', () => {
  for (const text of [
    'I checked the logs and saw "Individual quota reached" in the screenshot.',
    '⚠ Be careful when editing production migrations.',
    '⚠ GitHub API rate limit reached; waiting a minute before retrying.',
  ]) {
    const events: AgentEvent[] = []
    const mapper = new EventMapper(
      (event) => events.push(event),
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      true,
    )
    mapper.map({ type: 'text-delta', id: 'msg-1', text } as never)
    mapper.map({ type: 'text-end', id: 'msg-1' } as never)
    assert.equal(mapper.exhausted, undefined, text)
    assert.equal(events.filter((e) => e.type === 'message.done').length, 1, text)
  }
})
