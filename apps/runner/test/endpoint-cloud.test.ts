import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { AccountRef } from '@brigade/contracts'

// On a cloud computer, an OpenAI-compatible endpoint signs in and runs only at a public address
// (endpoint-net.ts): the runner there reaches what its teammates may not (the computer itself, its
// private networks, the provider's metadata). Here a stand-in on the computer's own loopback plays
// such a service: the runner never calls it, by its address nor by a name resolving to it.

const home = await mkdtemp(join(tmpdir(), 'brigade-endpoint-cloud-'))
process.env.BRIGADE_HOME = home
process.env.BRIGADE_ACCOUNTS_DIR = join(home, 'accounts')
process.env.BRIGADE_CLOUD = '1'
const { Accounts } = await import('../src/accounts.js')
const { ENDPOINT_FILE } = await import('../src/endpoint.js')
const { NOT_PUBLIC, endpointRequest, guardedLookup } = await import('../src/endpoint-net.js')
const { endpointOf } = await import('../src/harness/pi.js')

let server: Server
let port = 0
let calls = 0

before(async () => {
  server = createServer((_request, response) => {
    calls++
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ data: [{ id: 'secret-model' }] }))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  port = (server.address() as AddressInfo).port
})

after(async () => {
  await new Promise<void>((done) => server.close(() => done()))
  await rm(home, { recursive: true, force: true })
})

const account: AccountRef = { id: 'ep-cloud', provider: 'endpoint', source: 'brigade' }

test('an endpoint at the computer’s own address neither signs in nor runs, and is never called', async () => {
  let resolve!: (done: { ok: boolean; error?: string }) => void
  const done = new Promise<{ ok: boolean; error?: string }>((r) => (resolve = r))
  // The runner's own way out (no fetcher given): the one that holds to the address rules.
  const accounts = new Accounts(
    { prompt: () => undefined, done: (_id, d) => resolve(d) },
    async () => {
      throw new Error('An endpoint’s sign-in runs no CLI')
    },
  )
  await accounts.start('l', account, `http://localhost:${port}/v1`)
  accounts.submit('l', 'a-key-123')
  assert.deepEqual(await done, { ok: false, error: NOT_PUBLIC })
  // One whose file is there (restored from a member's machine's backup, say) does not run either.
  await mkdir(join(home, 'accounts', account.id), { recursive: true })
  await writeFile(
    join(home, 'accounts', account.id, ENDPOINT_FILE),
    JSON.stringify({ baseUrl: `http://localhost:${port}/v1`, key: 'k', models: ['m'] }),
  )
  await assert.rejects(endpointOf(account), (error: Error) => error.message === NOT_PUBLIC)
  for (const url of [
    `https://127.0.0.1:${port}/v1/models`,
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/v1/models',
    // IPv4 written as IPv6, which Node's URL turns to hex (::ffff:7f00:1): still the computer.
    `https://[::ffff:127.0.0.1]:${port}/v1/models`,
    'https://[::ffff:169.254.169.254]/latest/meta-data',
    'https://[::ffff:a00:1]/v1/models',
    `https://[0:0:0:0:0:0:0:1]:${port}/v1/models`,
    'https://[64:ff9b::a9fe:a9fe]/v1/models',
  ])
    await assert.rejects(
      endpointRequest(url, { method: 'GET', headers: {} }),
      (error: Error) => error.message === NOT_PUBLIC,
      url,
    )
  assert.equal(calls, 0)
})

test('a name resolving to a private address is refused at the connection itself', async () => {
  // What a name answering a public address when checked, then a private one (DNS rebinding), meets
  // when connected: the lookup the connection makes refuses it.
  const lookup = guardedLookup(true)
  const error = await new Promise<NodeJS.ErrnoException | null>((done) =>
    lookup('localhost', {}, (e) => done(e)),
  )
  assert.equal(error?.code, 'ENOTPUBLIC')
  const all = await new Promise<NodeJS.ErrnoException | null>((done) =>
    lookup('localhost', { all: true }, (e) => done(e)),
  )
  assert.equal(all?.code, 'ENOTPUBLIC')
  // On a member's own machine, their own addresses are theirs (a local Ollama).
  const own = await new Promise<string>((done, fail) =>
    guardedLookup(false)('localhost', {}, (e, address) => (e ? fail(e) : done(String(address)))),
  )
  assert.ok(own === '127.0.0.1' || own === '::1', own)
  assert.equal(calls, 0)
})
