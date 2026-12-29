import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AgentEvent } from '@brigade/contracts'
import { AFTER_STEP, NO_REPLY, ReplyWatch, terminalTools } from '../src/harness/replies.js'
import { EventMapper } from '../src/harness/events.js'

const at = '2026-10-16T18:00:00.000Z'
const text = (value: string): AgentEvent => ({ at, type: 'message.done', id: value, text: value })
const call = (toolName: string): AgentEvent => ({
  at,
  type: 'tool.started',
  toolCallId: toolName,
  toolName,
  input: {},
})
const thinking: AgentEvent = { at, type: 'raw', source: 'reasoning', value: 'The answer is…' }

function turn(...events: AgentEvent[]) {
  const watch = new ReplyWatch()
  watch.start()
  for (const event of events) watch.see(event)
  return watch
}

test('an answer before a card, its plan or a wake-up is the reply: nothing is asked again', () => {
  for (const aside of ['suggest_replies', 'TodoWrite', 'ToolSearch', 'set_wakeup', 'complete_task'])
    assert.equal(turn(call('bash'), text('Here is what I found…'), call(aside)).ask(), undefined)
  // A card refused and called again is still no work after the answer.
  assert.equal(
    turn(text('Here is what I found…'), call('suggest_replies'), call('suggest_replies')).ask(),
    undefined,
  )
})

test('a turn the person read nothing of is asked for its reply', () => {
  // The answer only in its thinking, then reply buttons.
  assert.equal(turn(thinking, call('suggest_replies')).ask(), NO_REPLY)
  // A lone zero-width space is no reply.
  assert.equal(turn(call('bash'), text('\u200b')).ask(), NO_REPLY)
})

test('a turn that ended on work after its text is asked what came of it, not to repeat it', () => {
  assert.equal(turn(text('Running the tests.'), call('bash')).ask(), AFTER_STEP)
  assert.match(AFTER_STEP, /do not repeat that/)
  assert.equal(turn(text('Running the tests.'), call('bash'), text('All pass.')).ask(), undefined)
})

test('asked once, and never after a restart', () => {
  const watch = turn(call('bash'))
  assert.equal(watch.ask(), NO_REPLY)
  assert.equal(watch.ask(), undefined)
  const resumed = new ReplyWatch()
  resumed.resume()
  resumed.see(call('bash'))
  assert.equal(resumed.ask(), undefined)
})

test('a message steered into the turn needs a reply of its own, after what was read', () => {
  const read = turn(text('Here is the plan…'))
  read.steered()
  assert.equal(read.ask(), AFTER_STEP)
  const answered = turn(text('Here is the plan…'))
  answered.steered()
  answered.see(text('Done, with the change you asked for.'))
  assert.equal(answered.ask(), undefined)
  const silent = turn(call('bash'))
  silent.steered()
  assert.equal(silent.ask(), NO_REPLY)
})

test('a card written at the end of the reply is its card, and no part of its text', () => {
  const events: AgentEvent[] = []
  const mapper = new EventMapper((event) => events.push(event))
  const reply = 'Je merge #148 et je teste la connexion BigQuery ?'
  mapper.map({ type: 'text-start', id: 't1' })
  mapper.map({
    type: 'text-delta',
    id: 't1',
    text: `${reply}\n\n\`\`\`replies\nMerge #148\nPas encore\n\`\`\``,
  })
  mapper.map({ type: 'text-end', id: 't1' })
  const done = events.filter((e) => e.type !== 'message.delta').map(({ at: _, ...e }) => e)
  const card = { toolCallId: 't1:suggest_replies', toolName: 'suggest_replies' }
  assert.deepEqual(done, [
    { type: 'message.done', id: 't1', text: reply },
    { type: 'tool.started', ...card, input: { replies: ['Merge #148', 'Pas encore'] } },
    { type: 'tool.finished', ...card, output: { shown: 2 }, isError: false },
  ])
  // The reply then ends the turn: nothing is asked of the teammate.
  const watch = new ReplyWatch()
  watch.start()
  for (const event of events) watch.see(event)
  assert.equal(watch.ask(), undefined)
})

test("every tool ends a turn for Claude Code: Brigade's by its MCP name, and its own", () => {
  const names = terminalTools([
    'suggest_replies',
    'set_wakeup',
  ]).CLAUDE_CODE_TERMINAL_MCP_TOOLS.split(',')
  assert.ok(names.includes('mcp__harness-tools__suggest_replies'))
  assert.ok(names.includes('mcp__harness-tools__set_wakeup'))
  for (const own of ['Bash', 'Read', 'TodoWrite', 'ToolSearch']) assert.ok(names.includes(own))
})

test('file delivery checks local downloads only, once per answer', () => {
  for (const reply of [
    '[Download](C:/Users/me/movie.mp4)',
    '[Movie](file:///tmp/film.mov)',
    '[File](./report.pdf)',
    '[Download](export.zip)',
    '[Movie](./clip.mp4 "Play it")',
    "[Movie](<C:/My Videos/edit.mov> 'View')",
    '[Archive](output.zip (Saved file))',
  ]) {
    const watch = new ReplyWatch()
    watch.start(true)
    watch.see(text(reply))
    assert.ok(watch.owes())
    assert.match(watch.ask()!, /save_to_library/)
    watch.see(text(reply))
    assert.equal(watch.ask(), undefined)
  }
  for (const reply of [
    '@[Videos/clip.mp4](document:abc)',
    '[play](https://example.com/film.mp4)',
    '[source](./index.ts)',
    '![Already displayed](./chart.png)',
    '`[example](out.mp4)`',
    '[doc](//example.com/file.pdf)',
    '[play](https://example.com/film.mp4 "Film")',
    '[source](./index.ts "example.mp4")',
  ]) {
    const watch = new ReplyWatch()
    watch.start(true)
    watch.see(text(reply))
    assert.equal(watch.owes(), false)
    assert.equal(watch.ask(), undefined)
  }
})

test('a project chat’s news turn that told the person, or had nothing to tell, owes no reply', () => {
  const news = (...events: AgentEvent[]) => {
    const watch = new ReplyWatch()
    watch.start(false, true)
    for (const event of events) watch.see(event)
    return watch
  }
  const quiet = news(call('read_child'), call('end_turn'))
  assert.equal(quiet.owes(), false)
  assert.equal(quiet.ask(), undefined)
  const said = { ...text('The page is up.'), said: true } as AgentEvent
  assert.equal(news(call('message_user'), said, call('message_thread')).ask(), undefined)
  // Neither: it is asked, as any turn.
  assert.equal(news(call('read_child')).ask(), NO_REPLY)
  // A person wrote meanwhile: they are answered.
  const joined = news(call('end_turn'))
  joined.steered()
  assert.equal(joined.ask(), NO_REPLY)
  // A turn the person started owes them a reply, whatever it called.
  assert.equal(turn(call('end_turn')).ask(), NO_REPLY)
})
