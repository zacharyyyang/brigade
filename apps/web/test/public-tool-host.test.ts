import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ToolBridgeRequest } from '@brigade/contracts'
import { answerPublic, PublicRefusal, type PublicToolHost } from '../lib/public-tool-host'

// The public page's side of an app's bridge (lib/public-tool-host.ts): what the app's page asks
// for a visitor goes to the link's own routes, and what the API would refuse anyway is refused
// here first, with the code the app gets.
const host = (answers: Record<string, unknown> = {}) => {
  const asked: [string, unknown][] = []
  const value: PublicToolHost = {
    app: { bridgeKey: 'k', accounts: [{ ref: 'account-1', kind: 'posthog', app: 'PostHog' }] },
    post: async <T>(path: string, body: unknown) => {
      asked.push([path, body])
      const reply = answers[path]
      if (reply instanceof Error) throw reply
      return reply as T
    },
  }
  return { host: value, asked }
}
const ask = (method: ToolBridgeRequest['method'], params: Record<string, unknown> = {}) =>
  ({ source: 'brigade-tool', id: 'c1', method, params }) as ToolBridgeRequest

test('a read goes to the link, by the account the page names', async () => {
  const { host: h, asked } = host({ call: { ok: true, output: { rows: [1] } } })
  const reply = await answerPublic(
    h,
    ask('apps.call', { account: 'account-1', operation: 'q', input: { a: 1 } }),
  )
  assert.deepEqual(reply, { source: 'brigade-host', id: 'c1', ok: true, result: { rows: [1] } })
  assert.deepEqual(asked, [['call', { account: 'account-1', operation: 'q', input: { a: 1 } }]])
})

test("a query goes to the link by name with its values: never a query's text", async () => {
  const { host: h, asked } = host({ query: { ok: true, output: { rows: [2] } } })
  const reply = await answerPublic(
    h,
    ask('apps.query', { name: 'visits', params: { from: '2026-11-01' } }),
  )
  assert.deepEqual(reply.ok && reply.result, { rows: [2] })
  assert.deepEqual(asked, [['query', { name: 'visits', params: { from: '2026-11-01' } }]])
  const unnamed = await answerPublic(h, ask('apps.query', {}))
  assert.equal(unnamed.ok, false)
})

test("the API's refusal reaches the page with its code; an App's error as app_error", async () => {
  const { host: refused } = host({ call: new PublicRefusal('not picked', 'not_allowed') })
  const no = await answerPublic(refused, ask('apps.call', { account: 'posthog', operation: 'w' }))
  assert.equal(no.ok, false)
  assert.equal(!no.ok && no.code, 'not_allowed')
  const { host: failed } = host({ call: { ok: false, error: 'bad query' } })
  const bad = await answerPublic(failed, ask('apps.call', { account: 'posthog', operation: 'q' }))
  assert.equal(!bad.ok && bad.code, 'app_error')
})

test('nothing written: state writes and messages are refused before anything is asked', async () => {
  for (const method of ['state.set', 'state.delete', 'thread.send'] as const) {
    const { host: h, asked } = host()
    const reply = await answerPublic(h, ask(method, { shared: true, key: 'k', text: 'hi' }))
    assert.equal(!reply.ok && reply.code, 'read_only', method)
    assert.deepEqual(asked, [])
  }
})

test("a visitor's own state is empty; the shared keys come from the link", async () => {
  const { host: h, asked } = host({ state: { result: { key: 'goal', value: 3, version: 1 } } })
  const own = await answerPublic(h, ask('state.get', { shared: false, key: 'mine' }))
  assert.deepEqual(own.ok && own.result, { key: 'mine', value: null, version: 0, updatedAt: null })
  const list = await answerPublic(h, ask('state.list', { shared: false }))
  assert.deepEqual(list.ok && list.result, { entries: [] })
  const shared = await answerPublic(h, ask('state.get', { shared: true, key: 'goal' }))
  assert.deepEqual(shared.ok && shared.result, { key: 'goal', value: 3, version: 1 })
  assert.deepEqual(asked, [['state', { op: 'get', key: 'goal' }]])
})

test("apps.list names accounts by the link's references, read only", async () => {
  const { host: h } = host()
  const reply = await answerPublic(h, ask('apps.list'))
  assert.deepEqual(reply.ok && reply.result, [
    {
      connectionId: 'account-1',
      kind: 'posthog',
      app: 'PostHog',
      account: '',
      access: 'read',
      usable: true,
      changed: false,
    },
  ])
  const me = await answerPublic(h, ask('me'))
  assert.deepEqual(me.ok && me.result, { memberId: null, name: 'Guest' })
})
