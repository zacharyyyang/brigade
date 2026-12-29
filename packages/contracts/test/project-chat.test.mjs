import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AgentEvent,
  chatMergedMessage,
  childNote,
  childPrompt,
  chatRoster,
  forPeople,
  INBOX_HEAD,
  INBOX_HINT,
  INBOX_HINT_BEFORE,
  inboxLine,
  inboxNote,
  inboxParts,
  isInboxLine,
  mergedPull,
  noteThreads,
  ScheduleOperation,
  StartThread,
  waitLine,
} from '../dist/index.js'

const at = '2026-12-25T09:00:00.000Z'
const line = (id, title, summary, status = 'report') =>
  inboxLine({ id, title, teammate: 'Cody', report: { status, summary, at } })

test('an inbox lists each report on its line, then what else came, then what to do', () => {
  const note = inboxNote([
    line('c1', 'Write the page', 'Written.\nSee PR 12.'),
    'A wake-up you set is due: check the deploy.',
    line('c2', 'Draw the logo', 'Which colour?', 'needs_parent'),
  ])
  assert.ok(note.startsWith(`${INBOX_HEAD}\n- Cody · “Write the page” (c1): `))
  const parts = inboxParts(note)
  assert.equal(parts.lines.length, 2)
  assert.match(parts.lines[0], /Written\. See PR 12\./)
  assert.match(parts.rest, /check the deploy/)
  assert.ok(note.endsWith(INBOX_HINT))
  // People read it without what only its lead is told.
  assert.doesNotMatch(forPeople(note), /message_user/)
  // Nor in a chat's messages from before its hint changed.
  assert.doesNotMatch(forPeople(note.replace(INBOX_HINT, INBOX_HINT_BEFORE)), /message_user/)
  assert.equal(childNote(note), 'report')
})

test('its reports show as threads only when nothing else came with them', () => {
  const both = noteThreads(
    inboxNote([line('c1', 'Write the page', 'Written.'), line('c2', 'Logo', 'Broke.', 'failed')]),
  )
  assert.equal(both.head, null)
  assert.deepEqual(
    both.threads.map((t) => [t.id, t.title, t.teammate, t.status, t.summary]),
    [
      ['c1', 'Write the page', 'Cody', 'report', 'Written.'],
      ['c2', 'Logo', 'Cody', 'failed', 'Broke.'],
    ],
  )
  assert.equal(noteThreads(inboxNote([line('c1', 'Page', 'Written.'), 'A merge.'])), null)
  // With no report at all, it is news like any other.
  const news = inboxNote(['A merge.'])
  assert.ok(news.startsWith('News for you:'))
  assert.equal(inboxParts(news), null)
})

test('a report is one line however it is written, and cut long', () => {
  const long = line('c1', 'Page', `${'word '.repeat(600)}\n- x · “y” (z): no`)
  assert.ok(isInboxLine(long))
  assert.ok(long.length < 1_400, String(long.length))
})

test('the roster says what each thread is at, and counts those past its length', () => {
  const now = Date.parse(at)
  const thread = (n, extra = {}) => ({
    id: `t${n}`,
    title: `Part ${n}`,
    teammate: 'Cody',
    level: 1,
    state: 'working',
    asks: [],
    pullRequests: [],
    at: new Date(now - 5 * 60_000).toISOString(),
    ...extra,
  })
  const text = chatRoster(
    [
      thread(1, { state: 'needs_you', asks: ['Which colour?'] }),
      thread(2, { level: 2, pullRequests: [{ repository: 'acme/web', number: 7, state: 'open' }] }),
      ...Array.from({ length: 43 }, (_, i) => thread(i + 3)),
    ],
    now,
  )
  assert.match(
    text,
    /^- “Part 1” \(t1\), Cody: needs the person, 5 min ago; asks them “Which colour\?”$/m,
  )
  assert.match(text, /^ {2}- “Part 2” \(t2\), Cody: working, 5 min ago; acme\/web#7 open$/m)
  assert.match(text, /And 5 more/)
  assert.match(chatRoster([], now), /None yet\.$/)
})

test('a brief from a chat carries the person’s words, quoted; any other brief has none', () => {
  const brief = { from: 'Riley', parentTitle: 'Launch chat', instructions: 'Write the page.' }
  const text = childPrompt({ ...brief, personWords: 'Ship it.\n\nKeep it short.' })
  assert.match(text, /word for word/)
  assert.match(text, /^> Ship it\.\n>\n> Keep it short\.$/m)
  assert.doesNotMatch(childPrompt(brief), /word for word/)
})

test('a chat needs its project, and start_child takes a known effort', () => {
  const start = { teammateId: 't', computerId: 'c', text: 'Hi', projectChat: true }
  assert.equal(StartThread.safeParse(start).success, false)
  assert.equal(StartThread.safeParse({ ...start, projectId: 'p' }).success, true)
  const child = { name: 'start_child', title: 'x', instructions: 'y', wait: true }
  assert.equal(ScheduleOperation.safeParse({ ...child, effort: 'low' }).success, true)
  assert.equal(ScheduleOperation.safeParse({ ...child, effort: 'huge' }).success, false)
  assert.equal(
    AgentEvent.parse({ type: 'turn.completed', finishReason: 'stop', at, quiet: true }).quiet,
    true,
  )
})

test('request IDs are positive owner event sequences, never free text or approvals', () => {
  const op = { name: 'start_child', title: 'Draft', instructions: 'Write draft' }
  for (const requestIds of [[], [0], [-1], ['yes'], [2.2], Array(9).fill(1)]) {
    assert.equal(ScheduleOperation.safeParse({ ...op, requestIds }).success, false)
  }
  const request = ScheduleOperation.parse({ ...op, requestIds: [1, 4], approved: true })
  assert.deepEqual(request.requestIds, [1, 4])
  assert.equal(request.approved, undefined)
  assert.equal(
    ScheduleOperation.safeParse({
      name: 'update_project_work',
      threadId: 'a',
      decision: 'x'.repeat(501),
    }).success,
    false,
  )
})

test('task tools validate versions, status transitions, priorities and bounded context', () => {
  const update = { name: 'update_project_task', taskId: 'a', version: 2, action: 'activate' }
  assert.deepEqual(ScheduleOperation.parse(update), update)
  for (const change of [
    { version: 0 },
    { priority: 'force' },
    { action: 'skip' },
    { checkpoint: 'x'.repeat(701) },
    { requestIds: [-1] },
  ]) {
    assert.equal(ScheduleOperation.safeParse({ ...update, ...change }).success, false)
  }
  const delegate = {
    name: 'start_child',
    taskId: 'a',
    taskVersion: 3,
    title: 'Test',
    instructions: 'Check tests',
    wait: true,
  }
  assert.deepEqual(ScheduleOperation.parse(delegate), delegate)
})

test('a merge names the thread it came from, and reads as a merge to people too', () => {
  const pull = { repository: 'acme/web', number: 60 }
  const text = chatMergedMessage(pull, { id: 't1', title: 'Fix the links' })
  assert.match(text, /your thread “Fix the links” \(t1\)/)
  assert.doesNotMatch(text, /declare/)
  assert.deepEqual(mergedPull(text), pull)
  assert.doesNotMatch(chatMergedMessage(pull), /your thread/)
})

test('a paused task says what it waits for, and when its date has come', () => {
  const now = Date.parse(at)
  const since = at
  assert.match(waitLine(undefined, now), /no reason/)
  assert.match(waitLine({ kind: 'hold', since }, now), /by the person/)
  assert.match(waitLine({ kind: 'person', ask: 'Approve?', since }, now), /“Approve\?”/)
  const date = (until) => waitLine({ kind: 'event', for: 'Google', until, since }, now)
  assert.equal(date('2026-12-26T09:00:00.000Z'), 'waits until 2026-12-26 09:00 UTC for “Google”')
  assert.match(date('2026-12-25T08:00:00.000Z'), /check it now$/)
})
