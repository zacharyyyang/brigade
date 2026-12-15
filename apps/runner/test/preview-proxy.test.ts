import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import type { Duplex } from 'node:stream'
import { test } from 'node:test'
import {
  PreviewProxy,
  appOrigin,
  behind,
  crossSiteCookie,
  plainCookieRemoval,
} from '../src/preview-proxy.js'

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/**
 * An app in a process of its own that closes idle connections after 300 ms without
 * saying when it will (as Go's and Python's servers do), so the proxy keeps them.
 */
function app() {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const s = require('node:http').createServer((req, res) => {
         res.setHeader('keep-alive', 'timeout=3600')
         res.end('ok ' + Date.now())
       })
       s.keepAliveTimeout = 300
       // Thawed by Linux's freezer, its wait is interrupted and those timeouts are long past.
       process.on('SIGCONT', () => s.closeIdleConnections())
       s.listen(0, '127.0.0.1', () => console.log(s.address().port))`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const port = new Promise<number>((done) =>
    child.stdout.once('data', (d: Buffer) => done(Number(d.toString().trim()))),
  )
  return { child, port }
}

function get(port: number) {
  return new Promise<{ status: number; body: string }>((done, fail) => {
    // A new connection each time: the browser's side does not matter here, the proxy's does.
    http
      .get({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
        let body = ''
        res.on('data', (d: Buffer) => (body += d.toString()))
        res.on('end', () => done({ status: res.statusCode ?? 0, body }))
      })
      .on('error', fail)
  })
}

// Windows freezes no app (no SIGSTOP): its previews are never paused (docs/windows.md).
test(
  'a request to a frozen app waits for it to wake, then gets its answer',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { child, port } = app()
    t.after(() => child.kill('SIGKILL'))
    let frozen = false
    let woken = 0
    let resumedAt = 0
    const proxy = new PreviewProxy({
      port: await port,
      ports: [],
      crossSiteCookies: false,
      state: () => 'running',
      onUse: () => undefined,
      // Thawing a cgroup: the app runs again at once, all its timers late, and closes its idle
      // connections while the runner is still busy (here, for 50 ms): the proxy has not seen
      // them close when it sends the request.
      wake: () => {
        if (!frozen) return undefined
        frozen = false
        woken++
        return sleep(100).then(() => {
          resumedAt = Date.now()
          child.kill('SIGCONT')
          while (Date.now() < resumedAt + 50);
        })
      },
    })
    t.after(() => proxy.close())
    const at = await proxy.listen(20_000 + Math.floor(Math.random() * 20_000), [])

    // Warm: the proxy keeps a connection to the app for the next request.
    for (let i = 0; i < 3; i++) assert.equal((await get(at)).status, 200)

    for (let round = 0; round < 5; round++) {
      // Frozen past its keep-alive: thawed, it closes those connections at once.
      child.kill('SIGSTOP')
      frozen = true
      await sleep(500)
      const answer = await get(at)
      assert.equal(answer.status, 200, `round ${round}: ${answer.body}`)
      assert.match(answer.body, /^ok \d+$/)
      // Answered by the app once it ran again, not before.
      assert.ok(Number(answer.body.slice(3)) >= resumedAt)
    }
    assert.equal(woken, 5)

    // Running: nothing to wake.
    assert.equal((await get(at)).status, 200)
    assert.equal(woken, 5)
  },
)

test('a page the browser left before the app answered does not stop the proxy', async (t) => {
  // An app slow to render its page, as a dev server compiling after an edit.
  const server = http.createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>page</body></html>')
    }, 200)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const proxy = new PreviewProxy({
    port: (server.address() as { port: number }).port,
    ports: [],
    crossSiteCookies: false,
    state: () => 'running',
    onUse: () => undefined,
  })
  t.after(() => proxy.close())
  const at = await proxy.listen(20_000 + Math.floor(Math.random() * 20_000), [])

  // A reload or a navigation away: the browser closes the request before the page comes.
  const left = http.get({
    host: '127.0.0.1',
    port: at,
    path: '/',
    agent: false,
    headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
  })
  left.on('error', () => undefined)
  await sleep(50)
  left.destroy()
  await sleep(300)

  // Still answering, with the select script in the page.
  const page = await new Promise<string>((done, fail) => {
    http
      .get(
        { host: '127.0.0.1', port: at, path: '/', agent: false, headers: { accept: 'text/html' } },
        (res) => {
          let body = ''
          res.on('data', (d: Buffer) => (body += d.toString()))
          res.on('end', () => done(body))
        },
      )
      .on('error', fail)
  })
  assert.match(page, /page/)
})

test("behind the preview gateway, the app is asked for the gateway's host, WebSockets too", async (t) => {
  const seen: { host?: string; forwarded?: string; origin?: string }[] = []
  const server = http.createServer((req, res) => {
    seen.push({
      host: req.headers.host,
      forwarded: req.headers['x-forwarded-host'] as string,
      ...(req.headers.origin && { origin: req.headers.origin }),
    })
    res.end('ok')
  })
  server.on('upgrade', (req, socket) => {
    seen.push({
      host: req.headers.host,
      forwarded: req.headers['x-forwarded-host'] as string,
      origin: req.headers.origin,
    })
    socket.end(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    )
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const proxy = new PreviewProxy({
    port: (server.address() as { port: number }).port,
    ports: [],
    crossSiteCookies: true,
    publicHost: 'abc.brigade.surf',
    state: () => 'running',
    onUse: () => undefined,
  })
  t.after(() => proxy.close())
  const at = await proxy.listen(20_000 + Math.floor(Math.random() * 20_000), [])
  // As the provider forwards it: its own host in both.
  const provider = { host: 'box-1.on.boat.dev', 'x-forwarded-host': 'box-1.on.boat.dev' }

  await new Promise<void>((done, fail) => {
    http
      .get({ host: '127.0.0.1', port: at, path: '/', agent: false, headers: provider }, (res) =>
        res.resume().on('end', done),
      )
      .on('error', fail)
  })
  // A write from the preview's page: the gateway sends it with the provider's origin too,
  // since the provider refuses a POST with any other ("cross-origin request denied").
  const post = (origin: string) =>
    new Promise<void>((done, fail) => {
      http
        .request(
          {
            host: '127.0.0.1',
            port: at,
            path: '/api/library/text',
            method: 'POST',
            agent: false,
            headers: { ...provider, origin, 'content-type': 'application/json' },
          },
          (res) => res.resume().on('end', done),
        )
        .on('error', fail)
        .end('{}')
    })
  await post('https://box-1.on.boat.dev')
  // Another site's, as it came: the app's own checks refuse it.
  await post('https://evil.example')
  await new Promise<void>((done, fail) => {
    http
      .get({
        host: '127.0.0.1',
        port: at,
        path: '/hmr',
        agent: false,
        // The gateway sends it with the provider's origin, the only one the provider lets in.
        headers: {
          ...provider,
          origin: 'https://box-1.on.boat.dev',
          connection: 'Upgrade',
          upgrade: 'websocket',
        },
      })
      .on('upgrade', (_res, socket) => {
        socket.destroy()
        done()
      })
      .on('error', fail)
  })
  const gatewayHost = { host: 'abc.brigade.surf', forwarded: 'abc.brigade.surf' }
  assert.deepEqual(seen, [
    gatewayHost,
    { ...gatewayHost, origin: 'https://abc.brigade.surf' },
    { ...gatewayHost, origin: 'https://evil.example' },
    { ...gatewayHost, origin: 'https://abc.brigade.surf' },
  ])
})

test("appOrigin: the provider's origin becomes the public one; any other stays", () => {
  const at = (origin: string, host?: string) => appOrigin(origin, host, 'abc.brigade.surf')
  assert.equal(at('https://box-1.on.boat.dev', 'box-1.on.boat.dev'), 'https://abc.brigade.surf')
  assert.equal(at('http://box-1.on.boat.dev', 'box-1.on.boat.dev'), 'http://box-1.on.boat.dev')
  assert.equal(at('https://evil.example', 'box-1.on.boat.dev'), 'https://evil.example')
  assert.equal(at('null', 'box-1.on.boat.dev'), 'null')
  assert.equal(at('https://box-1.on.boat.dev'), 'https://box-1.on.boat.dev')
})

test("the app's cookies are rewritten for the dashboard's frame over HTTPS and on this computer", () => {
  const options = () => ({
    port: 1,
    ports: [],
    crossSiteCookies: false,
    state: () => 'running' as const,
    onUse: () => undefined,
  })
  const gateway = options()
  behind(gateway, 'https://abc.brigade.surf')
  assert.equal(gateway.crossSiteCookies, true)
  assert.equal((gateway as { publicHost?: string }).publicHost, 'abc.brigade.surf')
  assert.equal((gateway as { clearPlainCookies?: boolean }).clearPlainCookies, false)
  // A member's machine: Secure, partitioned cookies are kept at <thread>.localhost over http,
  // and the app keeps its own Host.
  for (const origin of ['http://t1.localhost:31234', 'http://localhost:31234']) {
    const local = options()
    behind(local, origin)
    assert.equal(local.crossSiteCookies, true, origin)
    assert.equal((local as { clearPlainCookies?: boolean }).clearPlainCookies, true, origin)
    assert.equal((local as { publicHost?: string }).publicHost, undefined, origin)
  }
  const plain = options()
  behind(plain, 'http://10.0.0.5:31234')
  assert.equal(plain.crossSiteCookies, false)
  assert.equal(
    crossSiteCookie('sid=1; Path=/; HttpOnly; SameSite=Lax; Domain=t1.localhost'),
    'sid=1; Path=/; HttpOnly; Secure; SameSite=None; Partitioned',
  )
})

test('on this computer, the plain cookie a rewritten one replaces is removed, where it was set', () => {
  // A tab kept the plain one an older runner let through: Chrome sent both, and a sign-out
  // cleared only the partitioned one.
  assert.equal(
    plainCookieRemoval('session=new; Path=/; HttpOnly; SameSite=Lax', '/api/auth/sign-in'),
    'session=; Path=/; Max-Age=0; Secure; HttpOnly',
  )
  // No Path: the browser took the request's directory.
  assert.equal(
    plainCookieRemoval('sid=1; HttpOnly', '/api/auth/sign-in?x=1'),
    'sid=; Path=/api/auth; Max-Age=0; Secure; HttpOnly',
  )
  assert.equal(plainCookieRemoval('sid=1', '/login'), 'sid=; Path=/; Max-Age=0; Secure')
  // Secure-prefixed names are refused without Secure, so their removal has it too.
  assert.equal(
    plainCookieRemoval('__Host-sid=1; Path=/; Secure; HttpOnly', '/'),
    '__Host-sid=; Path=/; Max-Age=0; Secure; HttpOnly',
  )
  assert.equal(
    plainCookieRemoval('sid=1; domain=t1.localhost; path=/app', '/app/x'),
    'sid=; Path=/app; Domain=t1.localhost; Max-Age=0; Secure',
  )
})

test('through the proxy on this computer, each cookie comes after the removal of its plain one', async (t) => {
  const server = http.createServer((req, res) =>
    res
      .writeHead(200, {
        'set-cookie': [req.url === '/auth/login' ? 'b=2; HttpOnly' : 'a=1; Path=/; SameSite=Lax'],
      })
      .end('ok'),
  )
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const options = {
    port: (server.address() as { port: number }).port,
    ports: [(server.address() as { port: number }).port],
    crossSiteCookies: false,
    state: () => 'running' as const,
    onUse: () => undefined,
  }
  behind(options, 'http://t1.localhost:31234')
  const proxy = new PreviewProxy(options)
  t.after(() => proxy.close())
  const at = await proxy.listen(20_000 + Math.floor(Math.random() * 20_000), [])
  const cookies = (path: string) =>
    new Promise<string[] | undefined>((done, fail) => {
      http
        .get({ host: '127.0.0.1', port: at, path, agent: false }, (res) => {
          res.resume()
          done(res.headers['set-cookie'])
        })
        .on('error', fail)
    })
  assert.deepEqual(await cookies('/'), [
    'a=; Path=/; Max-Age=0; Secure',
    'a=1; Path=/; Secure; SameSite=None; Partitioned',
  ])
  // On another port, a cookie without Path was the browser's at the address it asked for.
  const other = `/__ports/${options.port}`
  assert.deepEqual(await cookies(`${other}/auth/login`), [
    `b=; Path=${other}/auth; Max-Age=0; Secure; HttpOnly`,
    'b=2; HttpOnly; Secure; SameSite=None; Partitioned',
  ])
})

test("an app listening on the loopback's IPv6 address only is reached, its pages and its sockets", async (t) => {
  // As Metro started with --localhost on Node 17 and later: "localhost" is ::1 there.
  const app = http.createServer((_req, res) => res.end('on ::1'))
  const sockets: Duplex[] = []
  app.on('upgrade', (_req, socket: Duplex) => {
    sockets.push(socket)
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    )
    socket.on('data', (data: Buffer) => socket.write(`echo ${data.toString()}`))
  })
  await new Promise<void>((done) => app.listen(0, '::1', done))
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    app.close()
  })
  const { port } = app.address() as { port: number }
  const proxy = new PreviewProxy({
    port,
    ports: [],
    crossSiteCookies: false,
    state: () => 'running',
    onUse: () => undefined,
  })
  t.after(() => proxy.close())
  const at = await proxy.listen(20_000 + Math.floor(Math.random() * 20_000), [])

  assert.deepEqual(await get(at), { status: 200, body: 'on ::1' })

  const echoed = await new Promise<string>((done, fail) => {
    const request = http.request({
      host: '127.0.0.1',
      port: at,
      path: '/hot',
      headers: { connection: 'Upgrade', upgrade: 'websocket' },
    })
    request.on('upgrade', (_res, socket) => {
      socket.once('data', (data: Buffer) => {
        socket.destroy()
        done(data.toString())
      })
      socket.write('reload')
    })
    request.on('error', fail)
    request.end()
  })
  assert.equal(echoed, 'echo reload')
})
