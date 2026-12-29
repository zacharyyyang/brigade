import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import type { RunnerToApi, StoredAnswer } from '@brigade/contracts'
import { Connection } from '../src/connection.js'
import { readStoredAnswer } from '../src/large-answers.js'

// A connected App's large answer, fetched from storage in parts (src/large-answers.ts): put
// together whatever character a part ends on, asked for again when a part fails, read as the
// answer it is, then removed.
const value = { items: Array.from({ length: 200 }, (_, i) => ({ i, text: 'é日😀' })) }
const rpc = Buffer.from(JSON.stringify({ id: 2, result: { structuredContent: value } }))
/** Cut at any byte, even inside a character. */
const parts = [rpc.subarray(0, 1001), rpc.subarray(1001, 2002), rpc.subarray(2002)]

let failures = 0
let status = 503
const requests: string[] = []
const redirected: (string | undefined)[] = []
const bucket = createServer((req, res) => {
  redirected.push(req.headers.authorization)
  res.end(parts[Number(req.url!.slice(1))])
})
const api = createServer((req, res) => {
  requests.push(`${req.method} ${req.url}`)
  if (req.headers.authorization !== 'Bearer secret') return res.writeHead(401).end()
  if (req.method === 'DELETE') return res.end('{}')
  if (failures > 0) {
    failures--
    return res.writeHead(status).end()
  }
  const { port } = bucket.address() as AddressInfo
  // Another origin, as the bucket is.
  res.writeHead(302, { location: `http://127.0.0.1:${port}/${req.url!.split('/').at(-1)}` }).end()
})
let config: { apiUrl: string; token: string }
before(async () => {
  for (const server of [api, bucket])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  config = { apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, token: 'secret' }
})
after(() => {
  for (const server of [api, bucket]) {
    server.closeAllConnections()
    server.close()
  }
})

const answer = (kind: StoredAnswer['kind'] = 'rpc'): StoredAnswer => ({
  id: randomUUID(),
  parts: 3,
  size: rpc.length,
  kind,
})
const removed = async (id: string) => {
  for (let i = 0; i < 100; i++) {
    if (requests.includes(`DELETE /runner/answers/s1/${id}?parts=3`)) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return false
}

test('an answer is put together from its parts, then removed', async () => {
  const stored = answer()
  failures = 2
  assert.deepEqual(await readStoredAnswer(config, 's1', stored, { retriesMs: [1, 1] }), value)
  assert.ok(await removed(stored.id))
  // The token stays with the API: the bucket's URL is signed.
  assert.deepEqual(new Set(redirected), new Set([undefined]))
})

test('one others may read stays; one that is gone says the call was made', async () => {
  const shared = answer()
  await readStoredAnswer(config, 's1', shared, { keep: true })
  failures = 1
  status = 404
  const gone = answer()
  await assert.rejects(
    readStoredAnswer(config, 's1', gone, { retriesMs: [1, 1] }),
    /The call was made .* could not be fetched: status 404/,
  )
  assert.ok(!requests.some((r) => r.startsWith('DELETE') && r.includes(shared.id)))
})

test('a call whose answer waits in storage gives its output', async () => {
  const connection = new Connection(
    config as never,
    { unacknowledged: () => [] } as never,
    () => undefined,
    async () => ({}),
    () => false,
  )
  const hooks = { onPending: () => undefined, onDecision: () => undefined }
  Object.assign(connection, {
    call: async (request: RunnerToApi) => {
      assert.equal(request.type, 'connector.call')
      return { type: 'connector.result', callId: 'c', ok: true, stored: answer() }
    },
  })
  const { output } = await connection.callConnector(
    { sessionId: 's1', connectionId: 'c1', operation: 'search', input: {} } as never,
    hooks,
  )
  assert.deepEqual(output, value)
})
