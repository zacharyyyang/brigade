import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScopedDb } from '../src/db.js'
import { childReviewText, reviewScope } from '../src/review-scope.js'

const root = { id: 'root', parentId: null, parent: null }
const pr = { id: 'review', parentId: 'author', parent: { parentId: 'root' } }
const reviewer = { name: 'Reviewer Jr.', title: 'Testing' }
const engineer = { name: 'A', title: 'Engineer' }
const msg = (text: string, seq: number, memberId: string | null = 'm', sessionId = 'root') => ({
  sessionId,
  seq,
  type: 'message.user',
  data: { memberId, text },
})
const answer = (seq: number, requestId: string, memberId = 'm') => ({
  sessionId: 'root',
  seq,
  type: 'ticket.answered',
  data: {
    memberId,
    requestId,
    answer: {
      action: 'answered',
      replies: {
        yes: { type: 'approval', approved: true },
        no: { type: 'approval', approved: false },
        pick: { type: 'decision', optionId: 'one' },
        vars: { type: 'variables', set: ['forbidden-setting'], skipped: [] },
      },
    },
  },
})
const ticket = {
  sessionId: 'root',
  resolvedByMemberId: 'm',
  payload: {
    requestId: 'actual',
    asks: [
      { id: 'yes', type: 'approval', title: 'Confirm', draft: 'Keep labels' },
      { id: 'no', type: 'approval', title: 'Denied', draft: 'Forbidden expansion' },
      {
        id: 'pick',
        type: 'decision',
        question: 'Choose format',
        options: [
          { id: 'one', label: 'CSV' },
          { id: 'two', label: 'XLSX' },
        ],
      },
      { id: 'vars', type: 'variables', repository: 'secret' },
    ],
  },
}

function stub(events: unknown[], tickets: unknown[] = [], goals: unknown[] = [], marker = false) {
  const calls: string[][] = []
  const db = {
    sessionEvent: {
      findMany: async ({ where }: { where: { sessionId: { in: string[] } } }) => {
        calls.push(where.sessionId.in)
        return events
      },
      findFirst: async () => (marker ? { seq: 2 } : null),
    },
    ticket: {
      findMany: async ({
        where,
      }: {
        where: { status: string; resolvedByMemberId: { not: null } }
      }) => {
        assert.equal(where.status, 'resolved')
        assert.equal(where.resolvedByMemberId.not, null)
        return tickets
      },
    },
    goal: { findMany: async () => goals },
  } as unknown as ScopedDb
  return { db, calls }
}

test('new review gets the root request, a later re-review reads the changed source again', async () => {
  const events = [msg('two charts', 1)]
  const { db, calls } = stub(events)
  const start = await childReviewText(db, root, reviewer, 'R1', 'Read this', false, false, 'win32')
  assert.match(start, /two charts/)
  assert.match(start, /不得新增验收项/)
  events.push(msg('no deployment', 2))
  const next = await childReviewText(db, pr, reviewer, 'R1', 'continue', true, false, 'win32')
  assert.match(next, /two charts/)
  assert.match(next, /no deployment/)
  assert.deepEqual(calls, [['root'], ['root', 'author', 'review']])
})

test('PR, task title, instruction and earlier review marker cover other assignees', async () => {
  const { db } = stub([msg('root scope', 1)], [], [], true)
  for (const [title, text, continuation, isPr] of [
    ['Other', 'go', true, true],
    ['Other', 'go', true, false],
    ['复审', 'go', false, false],
    ['Other', '独立验收', false, false],
  ] as const)
    assert.match(
      await childReviewText(db, pr, engineer, title, text, continuation, isPr, 'win32'),
      /root scope/,
    )
})

test('ordinary dispatch and other platforms preserve the prompt without reading member history', async () => {
  const { db, calls } = stub([])
  assert.equal(
    await childReviewText(db, root, engineer, 'code', 'build', false, false, 'win32'),
    'build',
  )
  assert.equal(await childReviewText(db, pr, reviewer, 'R1', 'again', true, true, 'linux'), 'again')
  assert.deepEqual(calls, [])
})

test('maintenance, auto-wakes, the PR boilerplate and side answers are not member objectives', async () => {
  const { db } = stub([
    msg('automatic report', 1, null),
    msg('【成员维护暂停 20261226】stop', 2),
    msg('G1226H stop', 3),
    msg('【成员 G1226R 恢复通知 20261226】resume', 4),
    msg('【20261226 纠正提前复工】stop', 5),
    msg('【G1226】notice', 6),
    msg('Review pull request #12 "Task" before it reaches a person: example', 7),
    { ...msg('', 8), data: { text: 'status check', memberId: 'm', side: { route: 'answer' } } },
    { ...msg('', 9), data: { text: 'report', memberId: 'm', messageId: 'wakeup-42' } },
    msg('Keep old chart', 10),
    msg('Also add comparison', 11),
  ])
  const text = await reviewScope(db, root)
  assert.match(text, /首条成员请求 #10/)
  assert.match(text, /Also add comparison/)
  assert.doesNotMatch(text, /G1226|stop|report|resume|notice|status check|pull request/)
})

test('only positive item decisions matched to a resolved ticket in the same session and member count', async () => {
  const { db } = stub(
    [msg('start', 1), answer(2, 'actual'), answer(3, 'actual', 'n'), answer(4, 'not-found')],
    [ticket],
  )
  const text = await reviewScope(db, root)
  // The approval's draft and the decision's question are the teammate's words, not the member's:
  // only the request's title (and the chosen option's label) is quoted.
  assert.equal(text.match(/Confirm/g)?.length, 1)
  assert.match(text, /请求草稿由队友撰写/)
  assert.match(text, /CSV/)
  assert.doesNotMatch(text, /Keep labels|Choose format|XLSX|Forbidden|Denied|setting|secret/)
  const mismatch = stub([answer(1, 'actual')], [{ ...ticket, sessionId: 'another' }])
  assert.doesNotMatch(await reviewScope(mismatch.db, root), /Confirm/)
})

test('a ticket approval quotes its title, never the teammate-written draft with old limits', async () => {
  const t = {
    sessionId: 'root',
    resolvedByMemberId: 'm',
    payload: {
      requestId: 'actual',
      asks: [
        {
          id: 'yes',
          type: 'approval',
          title: 'Allow build',
          draft: '当前限制为不得动生产、原仓只读',
        },
      ],
    },
  }
  const { db } = stub([answer(1, 'actual')], [t])
  const text = await reviewScope(db, root)
  assert.match(text, /Allow build/)
  assert.match(text, /请求草稿由队友撰写/)
  assert.doesNotMatch(text, /不得动生产/)
})

test('selected question options are source evidence, secret responses and declined drafts stay out', async () => {
  const { db } = stub(
    [
      {
        sessionId: 'root',
        seq: 1,
        type: 'question.answered',
        data: {
          memberId: 'm',
          questionId: 'q',
          answer: {
            action: 'answered',
            answers: {
              normal: { optionIds: ['yes'] },
              private: { optionIds: [], freeform: 'private-response' },
            },
          },
        },
      },
      {
        sessionId: 'root',
        seq: 2,
        type: 'ticket.answered',
        data: { memberId: 'm', requestId: 'actual', answer: { action: 'declined' } },
      },
    ],
    [
      ticket,
      {
        sessionId: 'root',
        resolvedByMemberId: 'm',
        payload: {
          questionId: 'q',
          questions: [
            { id: 'normal', question: 'Scope?', options: [{ id: 'yes', label: 'Local only' }] },
            { id: 'private', question: 'Private input?', allowFreeForm: { secret: true } },
          ],
        },
      },
    ],
  )
  const text = await reviewScope(db, root)
  assert.match(text, /Local only/)
  assert.doesNotMatch(text, /private-response|Keep labels/)
})

test('bounded excerpts preserve the first request, the latest decision and correction', async () => {
  const { db } = stub(
    [
      msg('Original', 1),
      answer(2, 'actual'),
      ...Array.from({ length: 32 }, (_, i) => msg('long'.repeat(700), i + 3)),
      msg('Revoke publishing', 36),
    ],
    [ticket],
    [
      {
        status: 'active',
        contract: {
          outcome: 'Scope of goal',
          recipe: { kind: 'person' },
          budget: { tokens: 100000, hours: 1 },
          permissions: [],
        },
      },
    ],
  )
  const text = await reviewScope(db, root)
  for (const word of [
    'Original',
    'Confirm',
    'CSV',
    'Revoke publishing',
    'Scope of goal',
    '节选',
  ])
    assert.ok(text.includes(word), word)
  assert.ok(text.length < 6000)
})

test('outside PR states missing source; a source read failure is never ignored', async () => {
  const { db, calls } = stub([])
  assert.match(await reviewScope(db, null), /不推定授权/)
  assert.deepEqual(calls, [])
  const error = new Error('read failed')
  const broken = {
    ...db,
    sessionEvent: {
      findMany: async () => {
        throw error
      },
    },
  } as unknown as ScopedDb
  await assert.rejects(reviewScope(broken, root), error)
})
