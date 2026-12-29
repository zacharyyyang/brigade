// One thread's view of its teammate's browser. The harness's browser MCP
// server connects here instead of to Chrome; this relay passes the DevTools
// protocol through, but shows the thread only the tabs it opened itself (and
// their popups), so threads sharing the teammate's browser each have their own
// tabs. The harness restarts its MCP servers between turns, so a thread's tabs
// are remembered in a file and kept; tabs of threads idle for a day are closed.
// The browser starts at the thread's first browser tool call (browsers.ts): the
// relay waits for it, and says why when it does not come up. The MCP server
// itself starts then too (lazy-mcp.ts): until then the relay answers the
// harness's handshake and tool list with the server's answers from an earlier
// turn, kept beside the tabs files (in .mcp).
//
// Usage (as the MCP server command):
//   Direct (private browser):  browser-relay <chrome-port> <tabs-file> <mcp-cli> [args...]
//   Shared profile (in thread): browser-relay --socket <socket-path> <cache-file> <mcp-cli> [args...]
//   Shared profile (on host):   browser-relay --host-bridge <chrome-port> <tabs-file> <socket-path> [lock-file] [session-id]
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { isHostBridgeDenied, isHostBridgeInitMethod } from './browser-policy.js'
import { chromeLog, chromeLogErrors } from './chrome-log.js'
import { serveMcpLazily } from './lazy-mcp.js'
import { PAGES_SUFFIX, trackPages } from './thread-pages.js'

type Message = {
  id?: number
  method?: string
  params?: Record<string, any>
  result?: Record<string, any>
  error?: unknown
  sessionId?: string
}

const args = process.argv.slice(2)
const mode =
  args[0] === '--host-bridge' ? 'host-bridge' : args[0] === '--socket' ? 'socket' : 'direct'
const [chromePort, tabsFile, cli, ...cliArgs] =
  mode === 'direct' ? args : mode === 'host-bridge' ? args.slice(1) : ['', '', '', ...[]]
if (mode === 'direct' && (!chromePort || !tabsFile || !cli)) {
  console.error('usage: browser-relay <chrome-port> <tabs-file> <mcp-cli> [args...]')
  process.exit(2)
}
/** Tabs of threads idle this long are closed. */
const STALE_MS = 24 * 3600_000
/** Their addresses stay longer: a person may take control days after the thread asked them to. */
const PAGES_KEEP_MS = 30 * 24 * 3600_000
/** How long a connection waits for the browser to start. */
const START_MS = 45_000

const readTabs = (file: string): string[] => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as string[]
  } catch {
    return []
  }
}
const writeTabs = (tabs: Set<string>) => {
  mkdirSync(dirname(tabsFile!), { recursive: true, mode: 0o700 })
  writeFileSync(tabsFile!, JSON.stringify([...tabs]), { mode: 0o600 })
}

/** Relay messages of its own, kept apart from the client's ids. */
let ownId = 1_000_000_000

async function browserEndpoint() {
  const response = await fetch(`http://127.0.0.1:${chromePort}/json/version`)
  return ((await response.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl
}

/** The browser's endpoint once it runs: the runner starts it when the thread calls a browser tool. */
async function startedEndpoint() {
  const deadline = Date.now() + START_MS
  for (;;) {
    try {
      return await browserEndpoint()
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
}

/** Why the browser is not there, for the teammate: Chrome's last errors, when it logged any. */
function notStarted() {
  let log = ''
  try {
    log = readFileSync(chromeLog(process.env.HOME ?? ''), 'utf8').slice(-4000)
  } catch {}
  const why = chromeLogErrors(log)
  return `Your browser did not start on this computer${why ? `: ${why}` : ''}. Try again in a moment.`
}

type RelayOptions = {
  /** Shared browser profile host bridge: deny cookie exfiltration and browser-wide destructive calls. */
  hostBridge?: boolean
  /**
   * Exclusive shared profile: checked before every client CDP message, even on an already-open
   * socket. `requireLock` is true for all non-handshake messages so a thread must actively hold the
   * lock (not merely see an empty lock file) before driving the shared browser.
   */
  waitExclusive?: (requireLock: boolean) => Promise<string | null>
}

function relay(client: WebSocket, upstream: WebSocket, options: RelayOptions = {}) {
  const owned = new Set(readTabs(tabsFile!)) // target ids this thread opened, across turns
  const sessions = new Map<string, string>() // protocol session attached to one of those -> target id
  const pages = trackPages(tabsFile!) // their addresses, for when the browser is gone
  const methods = new Map<number, string>() // client request id -> method
  const closes = new Map<number, string>() // client request id -> the tab it closes
  let creating = 0 // createTarget requests in flight
  let held: Message[] = [] // upstream messages held until they can be attributed

  const add = owned.add.bind(owned)
  const remove = owned.delete.bind(owned)
  owned.add = (id) => (owned.has(id) ? owned : (add(id), writeTabs(owned), owned))
  owned.delete = (id) => remove(id) && (writeTabs(owned), true)
  writeTabs(owned) // also marks the thread as active

  const toUpstream = (m: Message) => upstream.send(JSON.stringify(m))
  const toClient = (m: Message) =>
    client.readyState === WebSocket.OPEN && client.send(JSON.stringify(m))
  const isOurs = (info: { targetId?: string; openerId?: string } | undefined) => {
    if (!info?.targetId) return false
    if (!owned.has(info.targetId) && info.openerId && owned.has(info.openerId))
      owned.add(info.targetId)
    return owned.has(info.targetId)
  }

  function fromUpstream(m: Message) {
    // Replies to the relay's own requests.
    if (m.id !== undefined && m.id >= 1_000_000_000) return
    // Replies to the client.
    if (m.id !== undefined) {
      const method = methods.get(m.id)
      methods.delete(m.id)
      const closed = closes.get(m.id)
      closes.delete(m.id)
      if (closed && !m.error) pages.forget(closed)
      if (method === 'Target.getTargets' && m.result?.targetInfos)
        m.result.targetInfos = m.result.targetInfos.filter(
          (t: { type: string; targetId: string; openerId?: string }) =>
            t.type === 'browser' || isOurs(t),
        )
      return toClient(m)
    }
    // Events inside a session: only sessions of this thread's targets.
    if (m.sessionId && !sessions.has(m.sessionId)) return
    const p = m.params ?? {}
    switch (m.method) {
      case 'Target.attachedToTarget':
        if (m.sessionId || isOurs(p.targetInfo)) {
          sessions.set(p.sessionId, p.targetInfo?.targetId)
          if (p.targetInfo?.type === 'page') pages.at(p.targetInfo.targetId, p.targetInfo.url)
          return toClient(m)
        }
        // Another thread's tab, auto-attached to this connection: let it run, and let go of it.
        toUpstream({
          id: ownId++,
          method: 'Runtime.runIfWaitingForDebugger',
          sessionId: p.sessionId,
        })
        toUpstream({
          id: ownId++,
          method: 'Target.detachFromTarget',
          params: { sessionId: p.sessionId },
        })
        return
      case 'Target.detachedFromTarget':
        {
          // How a closed tab shows here: Playwright does not ask for targetDestroyed.
          const target = sessions.get(p.sessionId)
          if (!sessions.delete(p.sessionId)) return
          if (target && ![...sessions.values()].includes(target)) pages.closed(target)
        }
        return toClient(m)
      case 'Target.targetCreated':
      case 'Target.targetInfoChanged':
      case 'Target.targetCrashed':
        return isOurs(p.targetInfo ?? p) ? toClient(m) : undefined
      case 'Target.targetDestroyed':
        if (!owned.delete(p.targetId)) return
        pages.closed(p.targetId)
        return toClient(m)
      case 'Page.frameNavigated': {
        const target = m.sessionId && sessions.get(m.sessionId)
        if (target && owned.has(target) && !p.frame?.parentId)
          pages.at(target, `${p.frame?.url}${p.frame?.urlFragment ?? ''}`)
        return toClient(m)
      }
      case 'Page.navigatedWithinDocument': {
        // A page's main frame has its target's id.
        const target = m.sessionId && sessions.get(m.sessionId)
        if (target && owned.has(target) && p.frameId === target) pages.at(target, p.url)
        return toClient(m)
      }
      default:
        return toClient(m)
    }
  }

  upstream.on('message', (raw) => {
    const m = JSON.parse(String(raw)) as Message
    const isCreateReply = m.id !== undefined && methods.get(m.id) === 'Target.createTarget'
    // A new tab's events arrive before the reply naming it: hold everything
    // meanwhile, then pass it on in the original order once the tab is known.
    if (isCreateReply) {
      creating--
      if (m.result?.targetId) owned.add(m.result.targetId)
    }
    if (creating > 0 || held.length > 0) held.push(m)
    else fromUpstream(m)
    if (creating === 0 && held.length > 0) {
      const queue = held
      held = []
      queue.forEach(fromUpstream)
    }
  })

  const processClientMessage = (raw: Buffer) => {
    const m = JSON.parse(String(raw)) as Message
    const deny = (message: string) =>
      toClient({
        id: m.id,
        error: { code: -32000, message },
        ...(m.sessionId ? { sessionId: m.sessionId } : {}),
      })
    if (options.hostBridge && isHostBridgeDenied(m.method))
      return deny(`${m.method} is not allowed on a shared browser profile`)
    if (m.sessionId && !sessions.has(m.sessionId)) return deny('No such session')
    const target = m.params?.targetId as string | undefined
    if (
      target &&
      m.method?.startsWith('Target.') &&
      m.method !== 'Target.createTarget' &&
      !owned.has(target)
    )
      return deny('No such target')
    if (m.id !== undefined && m.method) methods.set(m.id, m.method)
    if (m.method === 'Target.createTarget') creating++
    if (m.method === 'Target.closeTarget' && m.id !== undefined && target) closes.set(m.id, target)
    if (m.method === 'Page.bringToFront' && m.sessionId) pages.front(sessions.get(m.sessionId)!)
    toUpstream(m)
  }

  let messageChain: Promise<void> = Promise.resolve()
  const onClientMessage = (raw: Buffer) => {
    if (!options.waitExclusive) {
      processClientMessage(raw)
      return
    }
    const wait = options.waitExclusive
    messageChain = messageChain.then(async () => {
      if (client.readyState !== WebSocket.OPEN || upstream.readyState !== WebSocket.OPEN) return
      const m = JSON.parse(String(raw)) as Message
      if (options.hostBridge && isHostBridgeDenied(m.method)) {
        toClient({
          id: m.id,
          error: {
            code: -32000,
            message: `${m.method} is not allowed on a shared browser profile`,
          },
          ...(m.sessionId ? { sessionId: m.sessionId } : {}),
        })
        return
      }
      const busy = await wait(!isHostBridgeInitMethod(m.method))
      if (busy) {
        toClient({
          id: m.id,
          error: { code: -32000, message: busy },
          ...(m.sessionId ? { sessionId: m.sessionId } : {}),
        })
        return
      }
      if (client.readyState !== WebSocket.OPEN || upstream.readyState !== WebSocket.OPEN) return
      processClientMessage(raw)
    })
  }
  client.on('message', onClientMessage)

  // The thread's tabs stay open for its next turn.
  client.on('close', () => {
    pages.left()
    upstream.close()
  })
  upstream.on('close', () => {
    pages.browserGone()
    client.close()
  })
  client.on('error', () => client.close())
  upstream.on('error', () => client.close())
  return onClientMessage
}

/** Close the tabs of this teammate's threads that have been idle for a day. */
async function closeStaleTabs() {
  const dir = dirname(tabsFile!)
  for (const name of readdirSync(dir)) {
    const file = join(dir, name)
    if (name.endsWith(PAGES_SUFFIX) && Date.now() - statSync(file).mtimeMs > PAGES_KEEP_MS)
      rmSync(file, { force: true })
  }
  const stale = readdirSync(dir)
    .map((name) => join(dir, name))
    .filter((file) => file !== tabsFile && file.endsWith('.json'))
    .filter((file) => Date.now() - statSync(file).mtimeMs > STALE_MS)
  if (stale.length === 0) return
  const upstream = new WebSocket(await browserEndpoint())
  await new Promise((resolve, reject) => upstream.once('open', resolve).once('error', reject))
  for (const file of stale) {
    for (const targetId of readTabs(file))
      upstream.send(
        JSON.stringify({ id: ownId++, method: 'Target.closeTarget', params: { targetId } }),
      )
    rmSync(file, { force: true })
  }
  setTimeout(() => upstream.close(), 500)
}

async function main() {
  void closeStaleTabs().catch(() => undefined)
  const token = randomBytes(24).toString('hex')
  // Another local user could reach this port; the random path keeps them out.
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: `/${token}` })
  await new Promise<void>((resolve) => server.once('listening', resolve))
  server.on('connection', (client) => {
    // The client speaks first; keep what it says until the browser connection is open.
    const early: Buffer[] = []
    const keep = (raw: Buffer) => early.push(raw)
    client.on('message', keep)
    void startedEndpoint().then(
      (endpoint) => {
        const upstream = new WebSocket(endpoint)
        upstream.once('open', () => {
          client.off('message', keep)
          const onMessage = relay(client, upstream)
          early.forEach(onMessage)
        })
        upstream.once('error', () => client.close())
      },
      () => {
        // The tool call fails with the reason, rather than a connection closed without one.
        const message = notStarted()
        for (const raw of early) {
          const m = JSON.parse(String(raw)) as Message
          if (m.id !== undefined)
            client.send(JSON.stringify({ id: m.id, error: { code: -32000, message } }))
        }
        client.close()
      },
    )
  })
  const { port } = server.address() as { port: number }

  // The MCP server speaks to the harness on stdio, through the relay until the browser is needed.
  // Its tools depend on its settings (PLAYWRIGHT_MCP_CAPS adds some), and on a config file's
  // contents, which can change under the same name: with one, nothing is kept.
  const settings = Object.entries(process.env)
    .filter(([name]) => name.startsWith('PLAYWRIGHT_MCP_'))
    .sort(([a], [b]) => a.localeCompare(b))
  const configured =
    process.env.PLAYWRIGHT_MCP_CONFIG !== undefined ||
    cliArgs.some((arg) => arg === '--config' || arg.startsWith('--config='))
  const mcp = serveMcpLazily({
    command: process.execPath,
    args: [cli!, ...cliArgs, '--cdp-endpoint', `ws://127.0.0.1:${port}/${token}`],
    identity: [cli, cliArgs, settings],
    dir: configured ? undefined : join(dirname(tabsFile!), '.mcp'),
    onExit: (code) => {
      server.close()
      process.exit(code)
    },
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => mcp.stop(signal))
}

/**
 * Host-side filtered CDP bridge for a shared browser profile (`bp-<id>`). Listens on a per-thread
 * Unix socket owned by `bp-<id>:<teammateUser>` (0660) so the teammate can reach only its own
 * thread's tabs without ever accessing Chrome's raw CDP port or `~/.browser` on disk.
 */
async function mainHostBridge() {
  const [, port, tabs, socketPath, lockFile, sessionId] = args
  if (!port || !tabs || !socketPath) {
    console.error(
      'usage: browser-relay --host-bridge <chrome-port> <tabs-file> <socket-path> [lock-file] [session-id]',
    )
    process.exit(2)
  }
  void closeStaleTabs().catch(() => undefined)
  rmSync(socketPath, { force: true })
  const httpServer = createServer()
  const server = new WebSocketServer({ server: httpServer })
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(socketPath, () => {
      chmodSync(socketPath, 0o660)
      resolve()
    })
  })
  const waitExclusive = async (requireLock: boolean) => {
    if (!lockFile || !sessionId) return null
    const timeoutMs = Number(process.env.BRIGADE_BROWSER_LOCK_WAIT_MS) || 60_000
    const deadline = Date.now() + timeoutMs
    for (;;) {
      let holder: string | undefined
      try {
        holder = readFileSync(lockFile, 'utf8').trim() || undefined
      } catch {
        holder = undefined
      }
      if (holder === sessionId || (!requireLock && !holder)) return null
      if (Date.now() > deadline)
        return 'This shared browser profile allows one thread at a time and is currently in use by another thread. Try again shortly.'
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  server.on('connection', (client) => {
    const early: Buffer[] = []
    const keep = (raw: Buffer) => early.push(raw)
    client.on('message', keep)
    const failEarly = (message: string) => {
      for (const raw of early) {
        const m = JSON.parse(String(raw)) as Message
        if (m.id !== undefined)
          client.send(JSON.stringify({ id: m.id, error: { code: -32000, message } }))
      }
      client.close()
    }
    void waitExclusive(false)
      .then((busy) => {
        if (busy) return failEarly(busy)
        return startedEndpoint().then(
          (endpoint) => {
            const upstream = new WebSocket(endpoint)
            upstream.once('open', () => {
              client.off('message', keep)
              const onMessage = relay(client, upstream, {
                hostBridge: true,
                ...(lockFile && sessionId ? { waitExclusive } : {}),
              })
              early.forEach(onMessage)
            })
            upstream.once('error', () => client.close())
          },
          () => failEarly(notStarted()),
        )
      })
      .catch((error) => failEarly(String(error)))
  })
  const cleanup = () => {
    server.close()
    httpServer.close()
    rmSync(socketPath, { force: true })
    process.exit(0)
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, cleanup)
}

/**
 * Thread-side proxy for a shared browser profile: exposes a local loopback WS endpoint for
 * `@playwright/mcp` and pipes WebSocket messages over the host-filtered Unix socket.
 */
async function mainSocket() {
  const [, socketPath, cacheFile, mcpCli, ...mcpArgs] = args
  if (!socketPath || !cacheFile || !mcpCli) {
    console.error('usage: browser-relay --socket <socket-path> <cache-file> <mcp-cli> [args...]')
    process.exit(2)
  }
  const token = randomBytes(24).toString('hex')
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: `/${token}` })
  await new Promise<void>((resolve) => server.once('listening', resolve))
  server.on('connection', (client) => {
    const early: Buffer[] = []
    const keep = (raw: Buffer) => early.push(raw)
    client.on('message', keep)
    const waitSocket = async () => {
      const deadline = Date.now() + START_MS
      while (!existsSync(socketPath)) {
        if (Date.now() > deadline) throw new Error('Shared browser relay did not start in time')
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
    }
    void waitSocket().then(
      () => {
        if (client.readyState !== WebSocket.OPEN) return
        const upstream = new WebSocket(`ws+unix://${socketPath}:/`)
        upstream.once('open', () => {
          client.off('message', keep)
          const forward = (raw: Buffer) =>
            upstream.readyState === WebSocket.OPEN && upstream.send(String(raw))
          client.on('message', forward)
          early.forEach(forward)
        })
        upstream.on('message', (raw) => {
          if (client.readyState === WebSocket.OPEN) client.send(String(raw))
        })
        client.on('close', () => upstream.close())
        upstream.on('close', () => client.close())
        client.on('error', () => client.close())
        upstream.on('error', () => client.close())
      },
      (error) => {
        const message = error instanceof Error ? error.message : String(error)
        for (const raw of early) {
          const m = JSON.parse(String(raw)) as Message
          if (m.id !== undefined)
            client.send(JSON.stringify({ id: m.id, error: { code: -32000, message } }))
        }
        client.close()
      },
    )
  })
  const { port } = server.address() as { port: number }
  const settings = Object.entries(process.env)
    .filter(([name]) => name.startsWith('PLAYWRIGHT_MCP_'))
    .sort(([a], [b]) => a.localeCompare(b))
  const configured =
    process.env.PLAYWRIGHT_MCP_CONFIG !== undefined ||
    mcpArgs.some((arg) => arg === '--config' || arg.startsWith('--config='))
  const mcp = serveMcpLazily({
    command: process.execPath,
    args: [mcpCli, ...mcpArgs, '--cdp-endpoint', `ws://127.0.0.1:${port}/${token}`],
    identity: [mcpCli, mcpArgs, settings, 'socket'],
    dir: configured ? undefined : join(dirname(cacheFile), '.mcp'),
    onExit: (code) => {
      server.close()
      process.exit(code)
    },
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => mcp.stop(signal))
}

void (mode === 'host-bridge' ? mainHostBridge() : mode === 'socket' ? mainSocket() : main())
