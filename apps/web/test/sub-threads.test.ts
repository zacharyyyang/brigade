import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SidebarChild, ThreadSummary } from '../lib/api'
import { groupByList } from '../lib/list-groups'
import { groupWith, holds, subThreadRows, withAsks, withoutReviews } from '../lib/sub-threads'

const child = (id: string, status = 'idle') => ({
  id,
  title: id,
  status,
  updatedAt: '2026-10-29T00:00:00.000Z',
  unread: false,
})

test('a thread holds itself and its child threads, not others', () => {
  const parent = { id: 'p', children: [child('c1'), child('c2')] }
  assert.equal(holds(parent, 'p'), true)
  assert.equal(holds(parent, 'c2'), true)
  assert.equal(holds(parent, 'x'), false)
  assert.equal(holds({ id: 'q' }, 'c1'), false)
})

test('the open child of a sixth idle parent finds that parent among those loaded', () => {
  // Six idle roots, the list shows five: the open child's parent is the one to bring up.
  const roots = Array.from({ length: 6 }, (_, i) => ({
    id: `r${i}`,
    children: [child(`r${i}-c`)],
  }))
  const visible = roots.slice(0, 5)
  assert.equal(
    visible.some((t) => holds(t, 'r5-c')),
    false,
  )
  assert.equal(roots.find((t) => holds(t, 'r5-c'))?.id, 'r5')
})

test('unfolded: waiting, then working, then the latest, capped, with the open one kept', () => {
  const items = [
    child('a'),
    child('b', 'running'),
    child('c'),
    child('d'),
    child('e', 'waiting'),
    child('f'),
    child('g'),
  ]
  const { shown, hidden } = subThreadRows(items, {
    needsYou: { f: 'approve' },
    activeId: 'g',
    all: false,
    cap: 3,
  })
  // f has a ticket for this member: it waits, after e (its own status) in the list's order.
  assert.deepEqual(
    shown.map((c) => c.id),
    ['e', 'f', 'b', 'g'],
  )
  assert.equal(shown.find((c) => c.id === 'f')?.status, 'waiting')
  assert.equal(shown.find((c) => c.id === 'f')?.ask, 'approve')
  assert.equal(hidden, 3)
  const every = subThreadRows(items, { needsYou: {}, activeId: null, all: true, cap: 3 })
  assert.equal(every.shown.length, 7)
  assert.equal(every.hidden, 0)
})

test("a list's row holds its threads' child threads, and keeps the one holding the open one", () => {
  const list = { id: 'list:L', children: [{ ...child('t'), children: [child('t-c')] }] }
  assert.equal(holds(list, 't-c'), true)
  const items = [child('a'), child('b'), { ...child('t'), children: [child('t-c')] }]
  const { shown } = subThreadRows(items, { needsYou: {}, activeId: 't-c', all: false, cap: 1 })
  assert.deepEqual(
    shown.map((c) => c.id),
    ['a', 't'],
  )
})

test('a failed child waiting on the member keeps its red dot, listed with those waiting', () => {
  const items = [child('a'), child('b', 'running'), child('f', 'failed'), child('x', 'failed')]
  const { shown } = subThreadRows(items, {
    needsYou: { f: 'failed' },
    activeId: null,
    all: true,
    cap: 3,
  })
  assert.deepEqual(
    shown.map((c) => c.id),
    ['f', 'b', 'a', 'x'],
  )
  assert.equal(shown[0]?.status, 'failed')
  assert.equal(groupWith('failed', 'failed'), 'waiting')
  // Nobody's to mend (a child's, which its parent's teammate hears of): with the rest.
  assert.equal(groupWith('failed', undefined), 'rest')
  assert.equal(groupWith('idle', 'approve'), 'rest')
})

test("a pull request's review leaves the sidebar, unless it needs the member or is open", () => {
  const review = (id: string, status = 'idle') => ({ ...child(id, status), review: true })
  const parent = {
    id: 'p',
    children: [child('work'), review('r1'), review('r2', 'running'), review('r3'), review('r4')],
  }
  const shown = (needsYou: Record<string, string>, openId: string | null) =>
    withoutReviews(parent, needsYou, openId).children.map((c) => c.id)
  // Running or done, a review is not a row: its parent's pull request card opens it.
  assert.deepEqual(shown({}, null), ['work'])
  // A ticket in it, or a failed review waiting on the member: it stays, as Needs you has it.
  assert.deepEqual(shown({ r3: 'approve' }, null), ['work', 'r3'])
  // The one open stays under its parent, so the sidebar shows where the member is.
  assert.deepEqual(shown({}, 'r4'), ['work', 'r4'])
  // Under a list's row, the reviews of its threads go too.
  const listRow = { id: 'list:doc', children: [{ ...child('t'), children: [review('r5')] }] }
  assert.deepEqual(withoutReviews(listRow, {}, null).children[0]!.children, [])
  // A thread with no child threads is left as it is.
  const lone = { id: 'q', children: undefined }
  assert.equal(withoutReviews(lone, {}, null), lone)
})

const thread = (props: Partial<ThreadSummary>): ThreadSummary => ({
  ...child('root'),
  teammate: { id: 'chief', name: 'Chief' },
  teammates: [],
  startedBy: { id: 'member', user: { name: 'Member' } },
  computer: { kind: 'workspace', name: 'Workspace' },
  projectId: null,
  createdAt: '2026-10-29T00:00:00.000Z',
  replies: 0,
  lastReplyAt: null,
  childrenWorking: 0,
  ...props,
})

test('the parent follows every active child independently of the number being waited for', () => {
  const first = child('batch', 'running')
  const second = child('each', 'running')
  const parent = (children: SidebarChild[], childrenWorking: number) =>
    withAsks([thread({ children, childrenWorking })], {}, null).all[0]!.status
  assert.equal(parent([first, second], 1), 'running')
  assert.equal(parent([child('batch'), second], 0), 'running')
  assert.equal(parent([child('batch'), child('each')], 0), 'idle')
  assert.equal(parent([child('each', 'starting')], 0), 'running')
  assert.equal(parent([], 1), 'running')
})

test('a running grandchild survives folding, list grouping and a hidden review row', () => {
  for (const review of [false, true]) {
    const grandchild = { ...child('grandchild', 'running'), review }
    const root = thread({
      children: [{ ...child('builder'), children: [grandchild] }],
      list: { documentId: 'list', title: 'Tasks' },
    })
    for (const openId of [null, 'grandchild']) {
      const { all } = withAsks([root], {}, openId)
      assert.equal(all[0]!.status, 'running')
      assert.equal(groupByList(all)[0]!.status, 'running')
      const { shown } = subThreadRows(all[0]!.children!, {
        needsYou: {},
        activeId: openId,
        all: true,
        cap: 1,
      })
      assert.equal(shown[0]!.status, 'running')
      assert.equal(shown[0]!.children!.length, review && !openId ? 0 : 1)
    }
    assert.equal(root.status, 'idle')
    assert.equal(root.children![0]!.children!.length, 1)
    grandchild.status = 'idle'
    assert.equal(withAsks([root], {}, null).all[0]!.status, 'idle')
  }
})

test('work never hides a waiting sibling, a ticket, a paused parent or a failed parent', () => {
  const children = [child('worker', 'running'), child('other')]
  const root = thread({ children })
  const waiting = withAsks([root], { other: 'approve' }, null)
  assert.equal(waiting.all[0]!.status, 'waiting')
  assert.equal(waiting.asks.get(root.id), 'approve')
  assert.equal(withAsks([root], { [root.id]: 'answer' }, null).all[0]!.status, 'waiting')
  assert.equal(withAsks([{ ...root, pullsWaiting: 1 }], {}, null).all[0]!.status, 'waiting')
  children[1]!.status = 'waiting'
  assert.equal(withAsks([root], {}, null).all[0]!.status, 'waiting')
  children[1]!.status = 'idle'
  for (const status of ['paused', 'waiting', 'failed']) {
    const parent = { ...root, status, childrenWorking: 1 }
    assert.equal(withAsks([parent], {}, null).all[0]!.status, status)
  }
})
