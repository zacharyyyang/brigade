import assert from 'node:assert/strict'
import { test } from 'node:test'

// The front (src/front.ts) catches a forward to the Api object or a hub object that throws (the
// object resetting or overloaded): it logs which object and why, sends a read or a socket's
// upgrade once more, and otherwise answers 503 rather than throwing.
const { default: front } = await import('../src/front.js')

type Send = (request: Request) => Promise<Response>

/**
 * A namespace whose objects answer with `send`, counting each call by object name. A stub whose
 * call threw stays broken, as Cloudflare warns it may: only a new stub gets an answer.
 */
function namespace(send: Send) {
  const calls: string[] = []
  return {
    calls,
    idFromName: (name: string) => name,
    get: (id: string) => {
      let broken = false
      return {
        fetch: async (request: Request) => {
          calls.push(id)
          if (broken) throw new Error('This stub is broken')
          try {
            return await send(request)
          } catch (error) {
            broken = true
            throw error
          }
        },
      }
    },
  }
}

/** Throws the first `times` calls, then answers. */
function failing(times: number, error: () => Error = () => new Error('Durable Object reset')) {
  let n = 0
  return async () => {
    if (n++ < times) throw error()
    return new Response('ok')
  }
}

const overloaded = () =>
  Object.assign(new Error('Durable Object is overloaded'), { overloaded: true, retryable: false })

const call = (request: Request, env: unknown) =>
  (front as { fetch: (r: Request, e: unknown) => Promise<Response> }).fetch(request, env)

/** Calls `run` with console.error captured, and returns what it logged. */
async function logged<T>(run: () => Promise<T>) {
  const lines: unknown[][] = []
  const original = console.error
  console.error = (...args: unknown[]) => void lines.push(args)
  try {
    return { result: await run(), lines }
  } finally {
    console.error = original
  }
}

const WEB = 'https://app.test'

test('a read whose forward throws once is sent again and answered', async () => {
  const api = namespace(failing(1))
  const { result, lines } = await logged(() =>
    call(new Request('https://api.test/api/computers'), { API: api, WEB_URL: WEB }),
  )
  assert.equal(result.status, 200)
  assert.equal(await result.text(), 'ok')
  assert.equal(api.calls.length, 2)
  assert.equal(lines.length, 1)
  const [message, details] = lines[0] as [string, Record<string, unknown>]
  assert.match(message, /forward failed/)
  assert.equal(details.object, 'Api')
  assert.equal(details.path, '/api/computers')
  assert.equal(details.error, 'Durable Object reset')
  assert.equal(details.retrying, true)
})

test('a read whose forward throws twice answers 503, with the dashboard CORS headers', async () => {
  const api = namespace(failing(2))
  const { result, lines } = await logged(() =>
    call(new Request('https://api.test/api/pulls/attention', { headers: { origin: WEB } }), {
      API: api,
      WEB_URL: WEB,
    }),
  )
  assert.equal(result.status, 503)
  assert.equal(result.headers.get('retry-after'), '1')
  assert.equal(result.headers.get('access-control-allow-origin'), WEB)
  assert.equal(result.headers.get('access-control-allow-credentials'), 'true')
  assert.equal(api.calls.length, 2)
  assert.equal(lines.length, 2)
})

test('no CORS headers for an origin that is not the dashboard', async () => {
  const api = namespace(failing(2))
  const { result } = await logged(() =>
    call(new Request('https://api.test/api/x', { headers: { origin: 'https://evil.test' } }), {
      API: api,
      WEB_URL: WEB,
    }),
  )
  assert.equal(result.status, 503)
  assert.equal(result.headers.get('access-control-allow-origin'), null)
})

test('a write whose forward throws is not sent again: 503', async () => {
  const api = namespace(failing(1))
  const { result, lines } = await logged(() =>
    call(
      new Request('https://api.test/github/webhook', { method: 'POST', body: '{"action":"x"}' }),
      { API: api, WEB_URL: WEB },
    ),
  )
  assert.equal(result.status, 503)
  assert.equal(api.calls.length, 1)
  assert.equal(lines.length, 1)
  const details = (lines[0] as [string, Record<string, unknown>])[1]
  assert.equal(details.method, 'POST')
  assert.equal(details.retrying, false)
})

test('an overloaded object is not asked again at once: 503', async () => {
  const api = namespace(failing(1, overloaded))
  const { result, lines } = await logged(() =>
    call(new Request('https://api.test/api/computers'), { API: api, WEB_URL: WEB }),
  )
  assert.equal(result.status, 503)
  assert.equal(api.calls.length, 1)
  assert.equal((lines[0] as [string, Record<string, unknown>])[1].overloaded, true)
})

test('an OAuth callback is never sent twice: 503 after one try', async () => {
  for (const path of [
    '/api/connections/oauth/google/callback?code=c&state=s',
    '/api/connections/oauth/github/setup?installation_id=1&state=s',
    '/api/auth/callback/google?code=c&state=s',
    '/api/other/callback?code=c',
  ]) {
    // An Upgrade header does not make one resendable: only /runner/ws and /api/ws are sockets.
    for (const headers of [{}, { upgrade: 'websocket' }]) {
      const api = namespace(failing(1))
      const { result, lines } = await logged(() =>
        call(new Request(`https://api.test${path}`, { headers }), { API: api, WEB_URL: WEB }),
      )
      assert.equal(result.status, 503, path)
      assert.equal(api.calls.length, 1, path)
      assert.equal((lines[0] as [string, Record<string, unknown>])[1].retrying, false, path)
    }
  }
})

const upgrade = (workspace: string) =>
  new Request(`https://api.test/runner/ws?workspace=${workspace}`, {
    headers: { upgrade: 'websocket' },
  })

test("a runner's socket whose hub object throws once is upgraded on the second try", async () => {
  const api = namespace(async () => new Response('api'))
  const hubs = namespace(failing(1))
  const { result, lines } = await logged(() =>
    call(upgrade('w1'), { API: api, HUBS: hubs, WEB_URL: WEB, HUB_ROUTING: 'hubs' }),
  )
  assert.equal(await result.text(), 'ok')
  assert.deepEqual(hubs.calls, ['w1', 'w1'])
  assert.equal(api.calls.length, 0)
  const details = (lines[0] as [string, Record<string, unknown>])[1]
  assert.equal(details.object, 'WorkspaceHubObject w1')
  assert.equal(details.socket, true)
})

test("a runner's socket whose hub object keeps throwing answers 503, not a throw", async () => {
  const api = namespace(async () => new Response('api'))
  const hubs = namespace(failing(5))
  const { result, lines } = await logged(() =>
    call(upgrade('w2'), { API: api, HUBS: hubs, WEB_URL: WEB, HUB_ROUTING: 'hubs' }),
  )
  assert.equal(result.status, 503)
  assert.equal(hubs.calls.length, 2)
  assert.equal(lines.length, 2)
})

test('a socket routed to the Api object that throws twice answers 503', async () => {
  const api = namespace(failing(5))
  const hubs = namespace(async () => new Response('hub'))
  const { result } = await logged(() => call(upgrade('w3'), { API: api, HUBS: hubs, WEB_URL: WEB }))
  assert.equal(result.status, 503)
  assert.equal(api.calls.length, 2)
  assert.equal(hubs.calls.length, 0)
})
