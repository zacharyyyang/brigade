import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BrowserMcpHub } from '../src/browser-mcp-hub.js'
import { stripRunnerMemoryEnv } from '../src/harness/env.js'
import { warmSeats } from '../src/threads.js'

const GB = 1024 ** 3

test('stripRunnerMemoryEnv drops runner memory caps when marker is set and leaves user env untouched', () => {
  const cloudEnv: NodeJS.ProcessEnv = {
    NODE_OPTIONS: '--max-old-space-size=384',
    MALLOC_ARENA_MAX: '2',
    BRIGADE_RUNNER_MEMORY_ENV: '1',
    KEEP_ME: 'yes',
  }
  stripRunnerMemoryEnv(cloudEnv)
  assert.equal(cloudEnv.NODE_OPTIONS, undefined)
  assert.equal(cloudEnv.MALLOC_ARENA_MAX, undefined)
  assert.equal(cloudEnv.BRIGADE_RUNNER_MEMORY_ENV, undefined)
  assert.equal(cloudEnv.KEEP_ME, 'yes')

  const macEnv: NodeJS.ProcessEnv = {
    NODE_OPTIONS: '--max-old-space-size=8192',
    MALLOC_ARENA_MAX: '4',
  }
  stripRunnerMemoryEnv(macEnv)
  assert.equal(macEnv.NODE_OPTIONS, '--max-old-space-size=8192')
  assert.equal(macEnv.MALLOC_ARENA_MAX, '4')
})

test('warmSeats scales with total memory and respects explicit overrides including 0', () => {
  assert.equal(warmSeats(4 * GB, ''), 0)
  assert.equal(warmSeats(8 * GB, ''), 1)
  assert.equal(warmSeats(7.8 * GB, undefined), 1)
  assert.equal(warmSeats(16 * GB, undefined), 2)
  assert.equal(warmSeats(32 * GB, undefined), 3)
  assert.equal(warmSeats(32 * GB, '0'), 0)
  assert.equal(warmSeats(8 * GB, '2'), 2)
  assert.equal(warmSeats(8 * GB, '-5'), 0)
})

/** Minimal stdio MCP server for testing BrowserMcpHub caching, lazy spawn, and replay. */
function writeFakeMcpServer(dir: string) {
  const file = join(dir, 'fake-mcp.mjs')
  writeFileSync(
    file,
    `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
let initialized = false
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'notifications/initialized') {
    initialized = true
    return
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-browser', version: '1.0' } }
    }) + '\\n')
    return
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: 'browser_snapshot', description: 'snap', inputSchema: { type: 'object' } }] }
    }) + '\\n')
    return
  }
  if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: 'ok:' + msg.params?.name + ':init=' + initialized }] }
    }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown' } }) + '\\n')
})
`,
  )
  return file
}

async function postRpc(url: string, payload: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null }
}

test('BrowserMcpHub caches handshake across turns, spawns zero processes when idle, and lazy-spawns on tools/call', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-mcp-hub-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cacheDir = join(dir, 'cache')
  const fakeMcp = writeFakeMcpServer(dir)
  const hub = new BrowserMcpHub()
  t.after(() => hub.close())

  let spawns = 0
  let beforeStarts = 0
  const makeSlot = () => ({
    identity: ['fake-mcp', 'v1'],
    cacheDir,
    beforeStart: async () => {
      beforeStarts++
    },
    spawn: async () => {
      spawns++
      return spawn(process.execPath, [fakeMcp], { stdio: ['pipe', 'pipe', 'pipe'] })
    },
  })

  // Turn 1 (cold cache): spawns once to capture initialize + tools/list into cache.
  const turn1 = await hub.register(makeSlot())
  const init1 = await postRpc(turn1.url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'codex', version: '0.177' } },
  })
  assert.equal(init1.status, 200)
  assert.equal(spawns, 1)
  assert.equal(beforeStarts, 1)
  assert.equal(hub.isSpawned(turn1.token), true)
  const notif1 = await postRpc(turn1.url, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  })
  assert.equal(notif1.status, 202)
  const list1 = await postRpc(turn1.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(list1.status, 200)
  assert.deepEqual(
    (list1.body?.result as { tools: { name: string }[] }).tools[0]?.name,
    'browser_snapshot',
  )
  turn1.dispose()

  // Turn 2 (warm cache, never browses): initialize + ping + tools/list spawn ZERO child processes.
  const turn2 = await hub.register(makeSlot())
  const init2 = await postRpc(turn2.url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'codex', version: '0.177' } },
  })
  assert.equal(init2.status, 200)
  assert.equal(spawns, 1, 'cached initialize must not spawn a child')
  assert.equal(beforeStarts, 1, 'beforeStart must not run on cache hit')
  await postRpc(turn2.url, { jsonrpc: '2.0', method: 'notifications/initialized' })
  const ping2 = await postRpc(turn2.url, { jsonrpc: '2.0', id: 2, method: 'ping' })
  assert.equal(ping2.status, 200)
  const list2 = await postRpc(turn2.url, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
  assert.equal(list2.status, 200)
  assert.equal(
    (list2.body?.result as { tools: { name: string }[] }).tools[0]?.name,
    'browser_snapshot',
  )
  assert.equal(spawns, 1, 'cached tools/list must not spawn a child')
  assert.equal(hub.isSpawned(turn2.token), false)

  // Now Turn 2 calls a browser tool: hub runs beforeStart, spawns child, replays initialize + initialized, and returns tool result.
  const call2 = await postRpc(turn2.url, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'browser_snapshot', arguments: {} },
  })
  assert.equal(call2.status, 200)
  assert.equal(spawns, 2)
  assert.equal(beforeStarts, 2)
  assert.equal(hub.isSpawned(turn2.token), true)
  assert.equal(
    (call2.body?.result as { content: { text: string }[] }).content[0]?.text,
    'ok:browser_snapshot:init=true',
  )

  // GET returns 405, unknown token returns 404, DELETE stops child cleanly.
  assert.equal((await fetch(turn2.url, { method: 'GET' })).status, 405)
  assert.equal(
    (await fetch(turn2.url.replace(turn2.token, '0'.repeat(48)), { method: 'POST', body: '{}' }))
      .status,
    404,
  )
  assert.equal((await fetch(turn2.url, { method: 'DELETE' })).status, 204)
  assert.equal(hub.isSpawned(turn2.token), false)
  turn2.dispose()
})

test('BrowserMcpHub preserves fallback port and URL across runner handover and replays initialize on tools/call', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-mcp-handover-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cacheDir = join(dir, 'cache')
  const fakeMcp = writeFakeMcpServer(dir)

  // Occupy preferredPort during runner v1 startup so hub1 falls back to an ephemeral port.
  const blocker = createServer()
  const preferredPort = await new Promise<number>((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(0, '127.0.0.1', () => {
      const addr = blocker.address()
      resolve(typeof addr === 'object' && addr ? addr.port : 0)
    })
  })
  t.after(() => blocker.close())

  // Runner v1 starts with preferredPort occupied -> binds an ephemeral port and persists it.
  const hub1 = new BrowserMcpHub({ preferredPort })
  const actualPort = await hub1.port(cacheDir)
  assert.notEqual(actualPort, preferredPort, 'hub1 should fall back when preferredPort is busy')
  const reg1 = await hub1.register({
    tokenKey: 'sess-handover-1',
    identity: ['fake-mcp', 'v1'],
    cacheDir,
    spawn: async () => spawn(process.execPath, [fakeMcp], { stdio: ['pipe', 'pipe', 'pipe'] }),
  })
  await hub1.close()
  // Release preferredPort so it is now free when runner v2 starts (the exact handover race).
  await new Promise<void>((resolve) => blocker.close(() => resolve()))

  // Runner v2 starts with the SAME preferredPort (NOT passing actualPort): it must reclaim
  // actualPort from cacheDir/.port first so the adopted Codex bridge keeps a live URL.
  const hub2 = new BrowserMcpHub({ preferredPort })
  t.after(() => hub2.close())
  let spawns = 0
  const reg2 = await hub2.register({
    tokenKey: 'sess-handover-1',
    identity: ['fake-mcp', 'v1'],
    cacheDir,
    spawn: async () => {
      spawns++
      return spawn(process.execPath, [fakeMcp], { stdio: ['pipe', 'pipe', 'pipe'] })
    },
  })
  assert.equal(
    reg2.url,
    reg1.url,
    'adopted session must keep the exact same host:port/token across restart',
  )

  // Live Codex bridge calls tools/call directly on the old URL without sending a fresh initialize.
  const call = await postRpc(reg1.url, {
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: 'browser_snapshot', arguments: {} },
  })
  assert.equal(call.status, 200)
  assert.equal(spawns, 1)
  assert.equal(
    (call.body?.result as { content: { text: string }[] }).content[0]?.text,
    'ok:browser_snapshot:init=true',
  )
  reg2.dispose()
})

test('Threads evicts completely idle threads after parking and quiet pass finish', async () => {
  const home = mkdtempSync(join(tmpdir(), 'brigade-evict-'))
  const prevHome = process.env.BRIGADE_HOME
  const prevQuiet = process.env.BRIGADE_QUIET_MS
  const prevBg = process.env.BRIGADE_BACKGROUND_PARK_MS
  process.env.BRIGADE_HOME = home
  process.env.BRIGADE_QUIET_MS = '60'
  process.env.BRIGADE_BACKGROUND_PARK_MS = '50'
  try {
    // Load Threads in a fresh module cache key? Reuse imported Threads class with stubbed harness:
    const { Threads } = await import('../src/threads.js')
    const threads = new Threads({
      concurrency: 4,
      emit: () => undefined,
      folders: {
        arrive: async () => undefined,
        ready: async () => undefined,
        takeNote: async () => '',
        touch: () => undefined,
      },
      previews: { threadBusy: async () => undefined },
      attachments: { deliver: async () => [] },
      context: { memoryFor: () => ({ workspace: '', teammate: '' }) },
    } as unknown as ConstructorParameters<typeof Threads>[0])
    ;(threads as unknown as { harness: (thread: unknown, spec: unknown) => unknown }).harness = (
      thread,
      spec,
    ) => {
      const harnesses = (thread as { harnesses: Map<string, unknown> }).harnesses
      if (harnesses.has('mark')) return harnesses.get('mark')
      const seat = {
        harness: {
          active: false,
          run: async () => ({ status: 'idle' }),
          park: async () => undefined,
          backup: async () => undefined,
          awaitingPerson: async () => false,
          holdsMessages: async () => false,
          decidesNothing: () => false,
          awaitsApproval: async () => true,
          holdsAnswer: () => false,
          keepsAnswer: () => false,
          answersToGive: async () => [],
        },
        folder: { key: `${(spec as { sessionId: string }).sessionId}-mark`, workDir: home },
        parkTimer: undefined,
        turn: [],
        waiting: false,
        told: new Set(),
        background: [],
      }
      harnesses.set('mark', seat)
      return seat
    }
    threads.handle({
      type: 'thread.prompt',
      commandId: 'c1',
      thread: {
        sessionId: 'evict-me',
        parent: { sessionId: 'parent' },
        teammate: { id: 'mark', name: 'Mark', harness: 'claude_code', model: null },
        teammates: [{ id: 'mark', name: 'Mark', harness: 'claude_code', model: null }],
        account: { id: 'a1' },
        project: null,
        starter: true,
        effort: null,
      } as never,
      then: [],
      attachments: [],
      text: 'hello',
    })
    assert.equal(threads.trackedCount, 1)
    // Trigger park + quiet memorize manually so the test doesn't wait 5 minutes for module-level constants.
    await new Promise((r) => setTimeout(r, 120))
    const internals = threads as unknown as {
      threads: Map<
        string,
        {
          quietTimer?: NodeJS.Timeout
          harnesses: Map<string, unknown>
          answers: Map<string, number>
        }
      >
      parkNow: (sessionId: string, seat: unknown) => void
      memorize: (sessionId: string) => void
    }
    const t = internals.threads.get('evict-me')
    assert.ok(t, 'thread is still tracked before quiet pass finishes')
    // Simulate a previously answered question/ticket (answers counter stays non-zero).
    t.answers.set('mark', 1)
    clearTimeout(t.quietTimer)
    t.quietTimer = undefined
    internals.parkNow('evict-me', t.harnesses.get('mark'))
    internals.memorize('evict-me')
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(
      threads.trackedCount,
      0,
      'idle thread should be evicted once parked and memorized, even after answered asks',
    )
  } finally {
    if (prevHome === undefined) delete process.env.BRIGADE_HOME
    else process.env.BRIGADE_HOME = prevHome
    if (prevQuiet === undefined) delete process.env.BRIGADE_QUIET_MS
    else process.env.BRIGADE_QUIET_MS = prevQuiet
    if (prevBg === undefined) delete process.env.BRIGADE_BACKGROUND_PARK_MS
    else process.env.BRIGADE_BACKGROUND_PARK_MS = prevBg
    rmSync(home, { recursive: true, force: true })
  }
})
