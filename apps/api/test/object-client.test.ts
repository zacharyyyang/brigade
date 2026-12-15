import assert from 'node:assert/strict'
import { createServer, type Socket } from 'node:net'
import { test } from 'node:test'

// A workspace's hub object makes a database client each time it wakes (src/hub-object.ts). A
// connected client keeps its query compiler in the isolate's WebAssembly memory until it is
// disconnected: hubs waking every minute or so ran their isolate past 128 MB (Nov 25 to 29,
// 2026). A hub's client is disconnected once no query has run on it for a while, and the one of
// its instance before when it wakes again.
process.env.DATABASE_URL ??= 'postgresql://test@localhost/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
const { objectPrismaClient } = await import('../src/db.js')
const { PrismaClient } = await import('../src/generated/prisma/client.js')

// Nothing listens there: each query fails at once, after the client has made its compiler.
const NOWHERE = 'postgresql://nobody@127.0.0.1:1/none'
const POOL = { max: 3, idleTimeoutMillis: 5_000 }
const IDLE_MS = 5
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Idle timers from earlier tests may fire during a later assertion. Each query
// extension exposes the base client that objectPrismaClient closes as $parent.
const disconnects = new WeakMap<object, number>()
function closed(client: ReturnType<typeof objectPrismaClient>) {
  const base = Reflect.get(client, '$parent')
  assert.ok(base)
  return disconnects.get(base) ?? 0
}
const disconnect = PrismaClient.prototype.$disconnect
PrismaClient.prototype.$disconnect = function (this: InstanceType<typeof PrismaClient>) {
  disconnects.set(this, (disconnects.get(this) ?? 0) + 1)
  return disconnect.call(this)
}

async function external() {
  await sleep(50)
  global.gc?.()
  global.gc?.()
  return process.memoryUsage().external
}

/** Its message, once it failed: the database out of reach, or a client that cannot query. */
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => 'ok',
    (error: unknown) => String((error as Error).message),
  )

/** One wake of an object: its client made, one query run on it. */
async function wake(objectId: string, idleMs = IDLE_MS) {
  const client = objectPrismaClient(objectId, NOWHERE, POOL, idleMs)
  await failure(client.$queryRawUnsafe('select 1'))
  return client
}

test('an object woken again and again does not keep the memory of its clients before', async () => {
  assert.ok(global.gc, 'run with --expose-gc')
  await wake('warm-up')
  const before = await external()
  // Never idle long enough: each wake's client is closed by the next one.
  for (let i = 0; i < 60; i++) await wake('hub-a', 3_000)
  const grown = (await external()) - before
  // Each client left connected kept about 1 to 2.5 MB (130 MB for 50 of them, measured).
  assert.ok(grown < 20e6, `external memory grew by ${Math.round(grown / 1e6)} MB over 60 wakes`)
})

test('objects that wake once and go idle, then query again later, keep no compiler', async () => {
  await wake('warm-up-2')
  const before = await external()
  const clients = []
  for (let i = 0; i < 60; i++) clients.push(await wake(`hub-once-${i}`))
  await sleep(IDLE_MS * 4)
  // Work each left in the background queries after its client was closed, with no event since.
  for (const client of clients) await failure(client.$queryRawUnsafe('select 1'))
  await sleep(IDLE_MS * 4)
  const grown = (await external()) - before
  assert.ok(grown < 20e6, `external memory grew by ${Math.round(grown / 1e6)} MB over 60 objects`)
})

test('a client is closed once idle, and again after a query that came later', async () => {
  const client = objectPrismaClient('hub-b', NOWHERE, POOL, IDLE_MS)
  await failure(client.$queryRawUnsafe('select 1'))
  await sleep(IDLE_MS * 4)
  assert.equal(closed(client), 1, 'not closed once idle')
  // Connects again: the database out of reach, not a client that is done.
  assert.match(await failure(client.$queryRawUnsafe('select 1')), /can't reach database server/i)
  await sleep(IDLE_MS * 4)
  assert.equal(closed(client), 2, 'not closed again after the query that came later')
})

test('a query still running past the idle time keeps its client open until it is done', async () => {
  // A server that takes the connection and never answers: the query hangs until it is cut.
  const sockets: Socket[] = []
  let answering = true
  const server = createServer((socket) => {
    if (answering) sockets.push(socket)
    else socket.destroy()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  try {
    const client = objectPrismaClient(
      'hub-slow',
      `postgresql://nobody@127.0.0.1:${port}/none`,
      POOL,
      IDLE_MS,
    )
    const slow = failure(client.$queryRawUnsafe('select 1'))
    // Another hub can be replaced while this query is running.
    objectPrismaClient('other-hub', NOWHERE, POOL)
    objectPrismaClient('other-hub', NOWHERE, POOL)
    await sleep(300)
    assert.ok(sockets.length > 0, 'the query never connected')
    assert.equal(closed(client), 0, 'closed while its query ran')
    // Cut, and refused when it is tried again (a read is, once, on another connection).
    answering = false
    for (const socket of sockets) socket.destroy()
    await slow
    await sleep(IDLE_MS * 4)
    assert.equal(closed(client), 1, 'not closed once its query was done')
  } finally {
    answering = false
    for (const socket of sockets) socket.destroy()
    server.close()
  }
})

test("a wake closes only its own object's client before, not another's", async () => {
  const first = objectPrismaClient('object-a', NOWHERE, POOL, 3_000)
  const other = objectPrismaClient('object-b', NOWHERE, POOL, 3_000)
  const next = objectPrismaClient('object-a', NOWHERE, POOL, 3_000)
  assert.equal(closed(first), 1)
  assert.equal(closed(other), 0)
  objectPrismaClient('object-c', NOWHERE, POOL, 3_000)
  assert.equal(closed(first), 1)
  assert.equal(closed(other), 0)
  assert.equal(closed(next), 0)
})
