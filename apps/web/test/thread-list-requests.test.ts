import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  answerOf,
  api,
  ApiError,
  isList,
  preload,
  setAnswersScope,
  WORKSPACE_PIN_HEADER,
} from '../lib/api'
import { fetchFar } from '../lib/far-threads'
import { affectsSidebarRows } from '../lib/thread-list-requests'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  setAnswersScope(undefined)
})

test('100 parallel readers and 100 changes: 200 GETs before sharing, 2 after', async (t) => {
  let calls = 0
  globalThis.fetch = async () => Response.json([++calls])
  const readers = Array.from({ length: 100 })
  await Promise.all(readers.map(() => api('/threads')))
  await Promise.all(readers.map(() => api('/threads')))
  const baseline = calls
  assert.equal(baseline, 200)
  calls = 0
  const opening = readers.map(() => answerOf('/threads', { opening: true }))
  const changes = readers.map(() => answerOf('/threads', { refresh: true }))
  const joined = answerOf('/threads')
  assert.equal(calls, 1)
  assert.deepEqual(
    await Promise.all(opening),
    readers.map(() => [1]),
  )
  assert.deepEqual(
    await Promise.all(changes),
    readers.map(() => [2]),
  )
  assert.deepEqual(await joined, [2])
  assert.equal(calls, 2)
  t.diagnostic(`Identical workload, fetch calls: ${baseline} -> ${calls}`)
  // No retained result: another change after settlement starts immediately.
  const next = answerOf('/threads', { refresh: true })
  assert.equal(calls, 3)
  assert.deepEqual(await next, [3])
})

test('one socket dispatch or reconnect to many subscribers needs one GET after idle', async () => {
  let calls = 0
  globalThis.fetch = async () => Response.json([++calls])
  const message = { type: 'thread.updated' as const, sessionId: 't1', status: 'waiting' }
  const dispatch = (refresh: typeof message | symbol) =>
    Promise.all(Array.from({ length: 25 }, () => answerOf('/threads', { refresh })))
  await dispatch(message)
  assert.equal(calls, 1)
  await dispatch(Symbol())
  assert.equal(calls, 2)
  // Two different messages can describe the same thread and state.
  const first = dispatch({ ...message })
  const later = dispatch({ ...message })
  assert.equal(calls, 3)
  assert.deepEqual(await first, Array(25).fill([3]))
  assert.deepEqual(await later, Array(25).fill([4]))
  assert.equal(calls, 4)
})

test('a change during the follow-up also has a fresh last read', async () => {
  const second = Promise.withResolvers<Response>()
  let calls = 0
  globalThis.fetch = async () => (++calls === 2 ? second.promise : Response.json([calls]))
  const opening = answerOf('/threads')
  const change = answerOf('/threads', { refresh: true })
  await opening
  assert.equal(calls, 2)
  const reconnect = answerOf('/threads', { refresh: true })
  second.resolve(Response.json([2]))
  assert.deepEqual(await change, [2])
  assert.deepEqual(await reconnect, [3])
})

test('preload shares with readers, a change retires the earlier preload', async () => {
  let calls = 0
  globalThis.fetch = async () => Response.json([++calls])
  preload('/threads')
  const read = answerOf('/threads')
  const change = answerOf('/threads', { refresh: true })
  const opened = answerOf('/threads', { opening: true })
  assert.deepEqual(await Promise.all([read, change, opened]), [[1], [2], [2]])
  assert.equal(calls, 2)
})

test('identical GETs share their flight, while different queries and writes do not', async () => {
  let calls = 0
  globalThis.fetch = async () => Response.json([++calls])
  const get = (path: string) => answerOf(path)
  const post = () => api('/threads', { body: {} })
  const requests = [
    get('/threads?id=a'),
    get('/threads?id=a'),
    get('/threads?id=b'),
    get('/threads?archived=1'),
    get('/threads'),
    get('/threads/a'),
    get('/threads/a'),
    get('/tickets'),
    get('/tickets'),
    post(),
    post(),
  ]
  // A page opening asks several components for the same data: identical reads share one GET,
  // not only the thread list. Different queries and writes each go out on their own.
  assert.equal(calls, 8)
  assert.deepEqual((await Promise.all(requests)).flat(), [1, 1, 2, 3, 4, 5, 5, 6, 6, 7, 8])
})

test('leaving a workspace cancels its queued refresh and isolates its preload', async () => {
  const previous = Promise.withResolvers<Response>()
  let calls = 0
  globalThis.fetch = async () => (++calls === 1 ? previous.promise : Response.json(['new']))
  setAnswersScope('member:a')
  preload('/threads')
  const first = answerOf('/threads')
  const queued = answerOf('/threads', { refresh: true })
  setAnswersScope('member:b')
  assert.deepEqual(await answerOf('/threads', { opening: true }), ['new'])
  const rejected = Promise.all(
    [first, queued].map((read) => assert.rejects(read, { name: 'AbortError' })),
  )
  previous.resolve(Response.json(['old']))
  await rejected
  assert.equal(calls, 2)
})

test('a window bound to a different workspace cannot consume an earlier preload', async () => {
  const location = { pathname: '/app/apps/window', search: '?workspace=a' }
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { value: { location }, configurable: true })
  try {
    const pins: (string | null)[] = []
    globalThis.fetch = async (_, init) => {
      const pin = new Headers(init?.headers).get(WORKSPACE_PIN_HEADER)
      pins.push(pin)
      return Response.json([pin])
    }
    preload('/threads')
    location.search = '?workspace=b'
    assert.deepEqual(await answerOf('/threads', { opening: true }), ['b'])
    assert.deepEqual(pins, ['a', 'b'])
  } finally {
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('errors reach every reader, with independent shape checks and no implicit retry', async () => {
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({ error: 'unavailable' }, { status: 503 })
  }
  const failed = [answerOf('/threads'), answerOf('/threads')]
  await Promise.all(failed.map((p) => assert.rejects(p, { status: 503 })))
  assert.equal(calls, 1)
  globalThis.fetch = async () => Response.json({ bad: true })
  const raw = answerOf('/threads')
  const checked = answerOf('/threads', { accept: isList })
  assert.deepEqual(await raw, { bad: true })
  await assert.rejects(checked, ApiError)
})

test('234 older asks: unrelated thread changes need no more batches, nested rows still update', async (t) => {
  const ids = Array.from({ length: 234 }, (_, i) => `old-${i}`)
  let calls = 0
  const read = () =>
    fetchFar(ids, async (path) => {
      calls++
      return new URLSearchParams(path.split('?')[1]).getAll('id').map((id) => ({ id }))
    })
  const messages = Array.from({ length: 99 }, (_, i) => ({
    type: 'thread.updated' as const,
    sessionId: `recent-${i}`,
    status: 'running',
  }))
  await read()
  for (const _ of messages) await read()
  const baseline = calls
  calls = 0
  const rows = await read()
  for (const event of messages) if (affectsSidebarRows(event, ids, rows)) await read()
  assert.deepEqual([baseline, calls], [300, 3])
  t.diagnostic(`Older thread batches: ${baseline} -> ${calls}`)
  const family = [{ id: 'parent', children: [{ id: 'old-0', children: [{ id: 'nested' }] }] }]
  for (const sessionId of ['old-233', 'parent', 'nested']) {
    assert.ok(
      affectsSidebarRows({ type: 'thread.updated', sessionId, status: 'waiting' }, ids, family),
    )
  }
  assert.ok(affectsSidebarRows({ type: 'lists.updated' }, ids, rows))
  assert.ok(affectsSidebarRows({ type: 'pulls.updated' }, ids, rows))
})
