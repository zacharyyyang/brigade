// One shared MCP Streamable HTTP hub in the runner for turns whose harness (such as Codex)
// cannot defer stdio MCP servers on its own. Without this, every Codex turn spawns a full Node.js
// `browser-relay.js` process (~25–60 MB) just to answer `initialize` and `tools/list` even when
// the turn never uses the browser.
//
// Each turn registers an unguessable `/mcp/<token>` route here. Known handshakes (`initialize`,
// `notifications/initialized`, `ping`, `tools/list`) are answered directly from the runner's
// cached handshake file with zero child processes. On the first real call (e.g. `tools/call`) or
// a cache miss, the hub lazily spawns the thread's `browser-relay.js` process as the teammate
// inside the thread's namespaces, replays the handshake, and forwards JSON-RPC requests until the
// turn ends.
import type { ChildProcess } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { HANDSHAKE_KEEP_MS } from './lazy-mcp.js'

type Rpc = {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

type Handshake = {
  initialize: { params: unknown; result: Record<string, unknown> }
  tools: { tools: unknown[] }
}

export type BrowserMcpSlot = {
  /** What the tool list depends on besides the handshake (binary, relay path, target kind). */
  identity: unknown
  /** Where cached handshakes (and the hub's HMAC secret) are stored in runner state. */
  cacheDir?: string
  /**
   * Stable per-session key (e.g. HarnessThread's `key`). When set with `cacheDir`, the route token
   * is HMAC-derived from a runner-private secret so a live Codex bridge handed over across a runner
   * restart keeps reaching the same `/mcp/<token>` route on the new runner.
   */
  tokenKey?: string
  /** Optional async hook run once right before spawning the child (e.g. lazy profile relay). */
  beforeStart?: () => Promise<void>
  /** Spawn the stdio MCP child (e.g. `browser-relay.js` as the teammate in the thread's netns). */
  spawn: () => Promise<ChildProcess>
  /** Stop the spawned child when the turn ends (default closes stdin then SIGTERM). */
  stop?: (child: ChildProcess) => void
  /** Timeout for a single JSON-RPC call forwarded to the child (default 120 s). */
  callTimeoutMs?: number
}

export type BrowserMcpRegistration = {
  url: string
  token: string
  dispose: () => void
}

const RELAY_INITIALIZE = 'brigade-hub-initialize'
const MAX_BODY_BYTES = 16 * 1024 * 1024
const DEFAULT_CALL_TIMEOUT_MS = 120_000
/** Preferred loopback port on cloud computers so iptables rules stay stable across restarts. */
export const PREFERRED_BROWSER_MCP_PORT = 20_999

const isObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value)

const asked = (message: Rpc) => message.params ?? null

function parseRpc(line: string): Rpc | undefined {
  try {
    const parsed = JSON.parse(line) as unknown
    return isObject(parsed) ? (parsed as Rpc) : undefined
  } catch {
    return undefined
  }
}

function readHandshake(file: string): Handshake | undefined {
  try {
    const kept = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!isObject(kept) || !isObject(kept.initialize) || !isObject(kept.tools)) return undefined
    if (!('params' in kept.initialize) || !isObject(kept.initialize.result)) return undefined
    if (!Array.isArray(kept.tools.tools)) return undefined
    return kept as Handshake
  } catch {
    return undefined
  }
}

const SECRET_FILE = '.secret'
const PORT_FILE = '.port'

function readSavedPort(dir: string | undefined): number | undefined {
  if (!dir) return undefined
  try {
    const value = Number(readFileSync(join(dir, PORT_FILE), 'utf8').trim())
    return Number.isInteger(value) && value >= 1024 && value <= 65535 ? value : undefined
  } catch {
    return undefined
  }
}

function writeSavedPort(dir: string | undefined, port: number) {
  if (!dir) return
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, PORT_FILE)
    const partial = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(partial, `${port}\n`, { mode: 0o600 })
    renameSync(partial, file)
  } catch {
    // Best-effort port persistence.
  }
}

function loadOrCreateSecret(dir: string): Buffer {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, SECRET_FILE)
  try {
    const existing = readFileSync(file)
    if (existing.length >= 32) return existing
  } catch {
    // Not created yet.
  }
  const fresh = randomBytes(32)
  try {
    writeFileSync(file, fresh, { mode: 0o600, flag: 'wx' })
    return fresh
  } catch {
    // Another concurrent caller created it first (EEXIST).
    const loaded = readFileSync(file)
    if (loaded.length >= 32) return loaded
    writeFileSync(file, fresh, { mode: 0o600 })
    return fresh
  }
}

function keepHandshake(dir: string, file: string, handshake: Handshake) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const partial = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(partial, JSON.stringify(handshake), { mode: 0o600 })
    renameSync(partial, file)
    for (const name of readdirSync(dir)) {
      if (name === SECRET_FILE || name === PORT_FILE) continue
      const other = join(dir, name)
      if (Date.now() - statSync(other).mtimeMs > HANDSHAKE_KEEP_MS) rmSync(other, { force: true })
    }
  } catch {
    // Best-effort cache write.
  }
}

function onLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void, onEnd: () => void) {
  let pending: string[] = []
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    let start = 0
    for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
      pending.push(chunk.slice(start, end))
      const line = pending.join('')
      pending = []
      start = end + 1
      if (line.trim()) onLine(line)
    }
    if (start < chunk.length) pending.push(chunk.slice(start))
  })
  stream.on('end', () => {
    const line = pending.join('')
    if (line.trim()) onLine(line)
    onEnd()
  })
}

type PendingRequest = {
  originalId: string | number
  resolve: (response: Rpc) => void
  timer: NodeJS.Timeout
}

/** One registered turn's MCP session state inside the shared hub. */
class SlotState {
  readonly sessionId = randomBytes(16).toString('hex')
  private child: ChildProcess | undefined
  private starting: Promise<void> | undefined
  private ready = false
  private disposed = false
  private nextId = 1
  private readonly pending = new Map<string, PendingRequest>()
  private initializeReq: Rpc | undefined
  private initializedNotif: string | undefined
  private cacheFile: string | undefined
  private known: Handshake | undefined
  private keeping:
    | {
        initialize?: Handshake['initialize']
        tools?: Handshake['tools']
      }
    | undefined

  constructor(private readonly slot: BrowserMcpSlot) {}

  /** Whether a backend stdio child has been spawned for this turn (for diagnostics/tests). */
  get spawned() {
    return this.child !== undefined
  }

  async handle(message: Rpc): Promise<Rpc | null> {
    if (this.disposed) {
      return message.id != null
        ? { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Session closed' } }
        : null
    }
    const isNotification = message.id === undefined || message.id === null
    if (isNotification) {
      if (message.method === 'notifications/initialized') {
        this.initializedNotif = JSON.stringify({ jsonrpc: '2.0', ...message })
      }
      if (this.ready && this.child?.stdin?.writable) {
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
      }
      return null
    }
    const id = message.id as string | number

    // Fast path while no child is running: answer from cache with zero processes.
    if (!this.child && !this.starting) {
      if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} }
      if (message.method === 'initialize') {
        this.initializeReq = message
        if (this.slot.cacheDir) {
          this.cacheFile = join(
            this.slot.cacheDir,
            `${createHash('sha256')
              .update(JSON.stringify([this.slot.identity, 'initialize', asked(message)]))
              .digest('hex')
              .slice(0, 32)}.json`,
          )
          this.known = readHandshake(this.cacheFile)
          if (this.known && isDeepStrictEqual(this.known.initialize.params, asked(message))) {
            try {
              utimesSync(this.cacheFile, new Date(), new Date())
            } catch {}
            return { jsonrpc: '2.0', id, result: this.known.initialize.result }
          }
          this.keeping = { initialize: { params: asked(message), result: {} } }
        }
        // Cache miss: spawn now and capture initialize + tools/list.
        const response = await this.forward(message, false)
        if (this.keeping?.initialize && isObject(response.result)) {
          this.keeping.initialize.result = response.result
        } else {
          this.keeping = undefined
        }
        return response
      }
      if (
        message.method === 'tools/list' &&
        this.known &&
        this.initializeReq &&
        message.params?.cursor === undefined
      ) {
        return { jsonrpc: '2.0', id, result: this.known.tools }
      }
      // First real call (e.g. tools/call) after a cached handshake — or after a live runner
      // handover where the harness already ran `initialize` against the previous runner.
      if (!this.initializeReq) {
        this.initializeReq = {
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'brigade-hub', version: '1' },
          },
        }
      }
      return this.forward(message, true)
    }

    // Backend already running (or starting).
    if (message.method === 'tools/call') this.keeping = undefined
    const response = await this.forward(message, Boolean(this.initializeReq))
    if (
      message.method === 'tools/list' &&
      message.params?.cursor === undefined &&
      this.keeping?.initialize &&
      isObject(response.result) &&
      Array.isArray((response.result as { tools?: unknown }).tools) &&
      this.slot.cacheDir &&
      this.cacheFile
    ) {
      keepHandshake(this.slot.cacheDir, this.cacheFile, {
        initialize: this.keeping.initialize,
        tools: response.result as Handshake['tools'],
      })
      this.keeping = undefined
    }
    return response
  }

  private async ensureChild(replayInitialize: boolean): Promise<void> {
    if (this.ready && this.child) return
    if (!this.starting) {
      this.starting = this.startChild(replayInitialize).finally(() => {
        this.starting = undefined
      })
    }
    await this.starting
  }

  private async startChild(replayInitialize: boolean): Promise<void> {
    if (this.disposed) throw new Error('Session closed')
    await this.slot.beforeStart?.()
    if (this.disposed) throw new Error('Session closed')
    const child = await this.slot.spawn()
    if (this.disposed) {
      this.stopChild(child)
      throw new Error('Session closed')
    }
    this.child = child
    this.ready = !replayInitialize
    child.stdin?.on('error', () => undefined)
    child.stderr?.resume()

    const failAll = (reason: string) => {
      if (this.child === child) {
        this.child = undefined
        this.ready = false
      }
      for (const [key, entry] of this.pending) {
        clearTimeout(entry.timer)
        this.pending.delete(key)
        entry.resolve({
          jsonrpc: '2.0',
          id: entry.originalId,
          error: { code: -32000, message: reason },
        })
      }
    }

    let initResolve: ((err?: string) => void) | undefined
    const initDone = replayInitialize
      ? new Promise<string | undefined>((resolve) => {
          initResolve = resolve
        })
      : Promise.resolve(undefined)

    onLines(
      child.stdout!,
      (line) => {
        const msg = parseRpc(line)
        if (!msg || msg.id === undefined || msg.id === null) return
        const key = String(msg.id)
        if (key === RELAY_INITIALIZE && initResolve) {
          const done = initResolve
          initResolve = undefined
          if (msg.error) {
            done(`The browser's tools did not start: ${msg.error.message ?? 'no reason given'}`)
            return
          }
          this.ready = true
          child.stdin?.write(
            (this.initializedNotif ??
              JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })) + '\n',
          )
          done(undefined)
          return
        }
        const entry = this.pending.get(key)
        if (!entry) return
        clearTimeout(entry.timer)
        this.pending.delete(key)
        entry.resolve({ jsonrpc: '2.0', ...msg, id: entry.originalId })
      },
      () => {
        if (initResolve) {
          const done = initResolve
          initResolve = undefined
          done('Browser relay closed before initializing')
        }
        failAll('Browser relay closed')
      },
    )

    child.on('error', (error) => {
      if (initResolve) {
        const done = initResolve
        initResolve = undefined
        done(`Browser relay failed: ${error.message}`)
      }
      failAll(`Browser relay failed: ${error.message}`)
    })
    child.on('close', (code) => {
      if (initResolve) {
        const done = initResolve
        initResolve = undefined
        done(`Browser relay exited (${code ?? 'signal'})`)
      }
      failAll(`Browser relay exited (${code ?? 'signal'})`)
    })

    if (replayInitialize && this.initializeReq) {
      child.stdin?.write(
        JSON.stringify({ jsonrpc: '2.0', ...this.initializeReq, id: RELAY_INITIALIZE }) + '\n',
      )
      const initError = await initDone
      if (initError) {
        this.stopChild(child)
        this.child = undefined
        this.ready = false
        throw new Error(initError)
      }
    }
  }

  private async forward(message: Rpc, replayInitialize: boolean): Promise<Rpc> {
    const originalId = message.id as string | number
    try {
      await this.ensureChild(replayInitialize)
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id: originalId,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      }
    }
    const child = this.child
    if (!child?.stdin?.writable) {
      return {
        jsonrpc: '2.0',
        id: originalId,
        error: { code: -32000, message: 'Browser relay is not running' },
      }
    }
    const wireId = `hub-${this.nextId++}`
    const timeoutMs = this.slot.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    return new Promise<Rpc>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(wireId)
        resolve({
          jsonrpc: '2.0',
          id: originalId,
          error: { code: -32000, message: 'Browser tool call timed out' },
        })
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(wireId, { originalId, resolve, timer })
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...message, id: wireId }) + '\n')
    })
  }

  private stopChild(child: ChildProcess) {
    if (this.slot.stop) {
      this.slot.stop(child)
      return
    }
    try {
      child.stdin?.end()
    } catch {}
    const timer = setTimeout(() => {
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill('SIGTERM')
        } catch {}
      }
    }, 2_000)
    timer.unref?.()
  }

  stop() {
    const child = this.child
    this.child = undefined
    this.ready = false
    for (const [key, entry] of this.pending) {
      clearTimeout(entry.timer)
      this.pending.delete(key)
      entry.resolve({
        jsonrpc: '2.0',
        id: entry.originalId,
        error: { code: -32000, message: 'Session closed' },
      })
    }
    if (child) this.stopChild(child)
  }

  dispose() {
    this.disposed = true
    this.stop()
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        req.destroy()
        reject(new Error('Request body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export class BrowserMcpHub {
  private server: Server | undefined
  private listening: Promise<number> | undefined
  private readonly slots = new Map<string, SlotState>()

  constructor(private readonly options: { preferredPort?: number; portDir?: string } = {}) {}

  /**
   * Ensure the shared loopback HTTP server is listening and return its TCP port.
   * When `portDir` is given (or configured), tries the last bound port from `portDir/.port` first
   * so a restarted runner reclaims the same port after a fallback, then `preferredPort`, then `0`.
   */
  port(portDir?: string): Promise<number> {
    if (!this.listening) {
      const dir = portDir ?? this.options.portDir
      this.listening = this.listen(dir).catch((error) => {
        this.listening = undefined
        throw error
      })
    }
    return this.listening
  }

  private async listen(portDir?: string): Promise<number> {
    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((error) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: {
                code: -32603,
                message: error instanceof Error ? error.message : String(error),
              },
            }),
          )
        }
      })
    })
    const bind = (port: number) =>
      new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          const addr = server.address()
          resolve(typeof addr === 'object' && addr ? addr.port : port)
        })
      })
    const saved = readSavedPort(portDir)
    const candidates = [
      ...new Set(
        [saved, this.options.preferredPort, 0].filter((p): p is number => p !== undefined),
      ),
    ]
    let bound: number | undefined
    let lastError: unknown
    for (const candidate of candidates) {
      try {
        bound = await bind(candidate)
        break
      } catch (error) {
        lastError = error
      }
    }
    if (bound === undefined) throw lastError
    writeSavedPort(portDir, bound)
    server.unref()
    this.server = server
    return bound
  }

  /** Register a turn's browser MCP route; returns its loopback URL and a dispose callback. */
  async register(slot: BrowserMcpSlot): Promise<BrowserMcpRegistration> {
    const port = await this.port(slot.cacheDir)
    const token =
      slot.tokenKey && slot.cacheDir
        ? createHmac('sha256', loadOrCreateSecret(slot.cacheDir))
            .update(slot.tokenKey)
            .digest('hex')
            .slice(0, 48)
        : randomBytes(24).toString('hex')
    const prev = this.slots.get(token)
    if (prev) prev.dispose()
    const state = new SlotState(slot)
    this.slots.set(token, state)
    return {
      token,
      url: `http://127.0.0.1:${port}/mcp/${token}`,
      dispose: () => {
        if (this.slots.get(token) === state) this.slots.delete(token)
        state.dispose()
      },
    }
  }

  /** Whether a registered token has spawned a backend child process yet (for tests). */
  isSpawned(token: string) {
    return this.slots.get(token)?.spawned ?? false
  }

  async close() {
    for (const state of this.slots.values()) state.dispose()
    this.slots.clear()
    const server = this.server
    this.server = undefined
    this.listening = undefined
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse) {
    const path = (req.url ?? '').split('?')[0] ?? ''
    const match = /^\/mcp\/([0-9a-f]{48})$/.exec(path)
    const state = match ? this.slots.get(match[1]!) : undefined
    if (!state) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
      return
    }
    if (req.method === 'DELETE') {
      state.stop()
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE' })
      res.end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE' })
      res.end()
      return
    }
    let body: unknown
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } }))
      return
    }
    if (Array.isArray(body)) {
      const results: Rpc[] = []
      for (const item of body) {
        if (!isObject(item)) continue
        const reply = await state.handle(item as Rpc)
        if (reply) results.push(reply)
      }
      if (results.length === 0) {
        res.writeHead(202, { 'Mcp-Session-Id': state.sessionId })
        res.end()
        return
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': state.sessionId,
      })
      res.end(JSON.stringify(results))
      return
    }
    if (!isObject(body)) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' } }),
      )
      return
    }
    const reply = await state.handle(body as Rpc)
    if (!reply) {
      res.writeHead(202, { 'Mcp-Session-Id': state.sessionId })
      res.end()
      return
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Mcp-Session-Id': state.sessionId,
    })
    res.end(JSON.stringify(reply))
  }
}

/** Shared singleton hub used by turns on this runner. */
export const browserMcpHub = new BrowserMcpHub({
  preferredPort: PREFERRED_BROWSER_MCP_PORT,
})
