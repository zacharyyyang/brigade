import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { WebSocket, WebSocketServer } from 'ws'
import { readPages, trackPages, writePages } from '../src/thread-pages.js'

const run = promisify(execFile)
const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'thread-pages-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, tabs: join(dir, 'thread.json') }
}

async function until(what: string, check: () => boolean) {
  const deadline = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

test('the page worked on last is at the end; blank and error pages leave it', (t) => {
  const { tabs } = folder(t)
  const pages = trackPages(tabs)
  pages.at('a', 'https://a.example/')
  pages.at('b', 'https://b.example/')
  pages.at('a', 'https://a.example/check')
  pages.at('a', 'about:blank')
  pages.at('a', 'chrome-error://chromewebdata/')
  assert.deepEqual(readPages(tabs), [
    { id: 'b', url: 'https://b.example/' },
    { id: 'a', url: 'https://a.example/check' },
  ])
  pages.front('b')
  assert.equal(readPages(tabs).at(-1)?.id, 'b')
})

test('a tab the thread closed is forgotten, one closed with its browser is kept', (t) => {
  const { tabs } = folder(t)
  const pages = trackPages(tabs)
  pages.at('a', 'https://a.example/')
  pages.at('b', 'https://b.example/')
  pages.closed('a')
  pages.left()
  assert.deepEqual(readPages(tabs), [{ id: 'b', url: 'https://b.example/' }])
  pages.closed('b')
  pages.browserGone()
  pages.left()
  assert.deepEqual(readPages(tabs), [{ id: 'b', url: 'https://b.example/' }])
})

// The relay's Unix socket is a cloud computer's: Windows has none.
const noSocket = process.platform === 'win32' && 'no Unix sockets on Windows'

test(
  'the relay forgets a page the thread closes, and keeps the one open when the browser quits',
  { skip: noSocket },
  async (t) => {
    const { dir, tabs } = folder(t)
    let chrome: WebSocket | undefined
    let created = 0
    const http = createServer((_req, res) => {
      const { port } = http.address() as { port: number }
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/` }))
    })
    const wss = new WebSocketServer({ server: http })
    wss.on('connection', (ws) => {
      chrome = ws
      ws.on('message', (raw) => {
        const { id, method } = JSON.parse(String(raw)) as { id: number; method: string }
        const result = method === 'Target.createTarget' ? { targetId: `tab-${++created}` } : {}
        ws.send(JSON.stringify({ id, result }))
      })
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const { port } = http.address() as { port: number }
    const socket = join(dir, 'cdp.sock')
    const relay = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        join(src, 'browser-relay.ts'),
        '--host-bridge',
        String(port),
        tabs,
        socket,
      ],
      { stdio: 'ignore' },
    )
    t.after(() => {
      relay.kill('SIGTERM')
      wss.close()
      http.close()
    })
    await until('the relay listens', () => existsSync(socket))
    const client = new WebSocket(`ws+unix://${socket}:/`)
    await new Promise((resolve, reject) => client.once('open', resolve).once('error', reject))
    const closed = new Promise((resolve) => client.once('close', resolve))
    // As Chrome tells Playwright, which attaches to tabs without asking for targetDestroyed.
    const event = (method: string, params: object, sessionId?: string) =>
      chrome!.send(JSON.stringify({ method, params, sessionId }))
    const open = async (id: number, frame: object) => {
      const tab = `tab-${id}`
      client.send(JSON.stringify({ id, method: 'Target.createTarget', params: {} }))
      await until(
        `${tab} is the thread's`,
        () => existsSync(tabs) && readFileSync(tabs, 'utf8').includes(tab),
      )
      event('Target.attachedToTarget', {
        sessionId: `s${id}`,
        targetInfo: { targetId: tab, type: 'page', url: 'about:blank' },
      })
      event('Page.frameNavigated', { frame: { id: tab, ...frame } }, `s${id}`)
      await until(`${tab}'s address is kept`, () => readPages(tabs).at(-1)?.id === tab)
    }
    // A route in the address's fragment comes apart from it.
    await open(1, { url: 'https://site.example/', urlFragment: '#/verify' })
    assert.deepEqual(readPages(tabs), [{ id: 'tab-1', url: 'https://site.example/#/verify' }])
    // A frame inside the page is not the page.
    event(
      'Page.frameNavigated',
      { frame: { id: 'f', parentId: 'tab-1', url: 'https://captcha.example/' } },
      's1',
    )
    event(
      'Page.navigatedWithinDocument',
      { frameId: 'tab-1', url: 'https://site.example/#q' },
      's1',
    )
    await open(2, { url: 'https://dismissed.example/' })
    client.send(
      JSON.stringify({ id: 3, method: 'Target.closeTarget', params: { targetId: 'tab-2' } }),
    )
    event('Target.detachedFromTarget', { sessionId: 's2', targetId: 'tab-2' })
    await until('the closed page is forgotten', () => readPages(tabs).length === 1)
    // Chrome quits: it lets go of its tabs, then of the connection.
    event('Target.detachedFromTarget', { sessionId: 's1', targetId: 'tab-1' })
    chrome!.close()
    await closed
    assert.deepEqual(readPages(tabs), [{ id: 'tab-1', url: 'https://site.example/#q' }])
  },
)

test('taking control opens the page again only when none of its tabs is left', async (t) => {
  const { tabs } = folder(t)
  const url = 'https://site.example/search?q=a b&x=1#top'
  const live = ['other-thread']
  const calls: string[] = []
  const http = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`)
    if (req.url!.startsWith('/json/new?')) live.push('new-tab')
    const body =
      req.url === '/json/list' ? live.map((id) => ({ id, type: 'page' })) : { id: 'new-tab' }
    res.end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  t.after(() => http.close())
  const { port } = http.address() as { port: number }
  const focus = async (...options: string[]) => {
    calls.length = 0
    const script = join(src, 'browser-focus.ts')
    await run(process.execPath, ['--import', 'tsx', script, String(port), tabs, ...options])
    return [...calls]
  }
  writeFileSync(tabs, '["old-tab"]')
  writePages(tabs, [{ id: 'old-tab', url }])
  // Watching the desktop opens nothing.
  assert.deepEqual(await focus(), ['GET /json/list'])
  assert.deepEqual(await focus('--open'), [
    'GET /json/list',
    `PUT /json/new?${encodeURIComponent(url)}`,
    'GET /json/activate/new-tab',
  ])
  // It is the thread's, for its teammate to find.
  assert.deepEqual(JSON.parse(readFileSync(tabs, 'utf8')), ['old-tab', 'new-tab'])
  assert.deepEqual(readPages(tabs), [{ id: 'new-tab', url }])
  // There now: not opened twice, and shown by a focus.
  assert.deepEqual(await focus('--open'), ['GET /json/list'])
  assert.deepEqual(await focus(), ['GET /json/list', 'GET /json/activate/new-tab'])
})
