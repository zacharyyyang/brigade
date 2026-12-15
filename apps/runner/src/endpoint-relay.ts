// The runner's relay to an OpenAI-compatible endpoint (endpoint.ts), for Pi (harness/pi.ts). Pi's
// OpenAI client follows redirects and looks names up on its own, which the runner cannot hold to
// its address rules on a cloud computer (endpoint-net.ts). So Pi never calls the endpoint itself:
// it calls this relay, on the runner's own loopback, which makes each request through
// endpointRequest (no redirect followed, only public addresses from a cloud computer) and streams
// the answer back as it comes.
//
// The relay also holds the key: Pi is given a token of the relay's instead, and the relay sends the
// account's key, read from its file at each request (a key signed in again is used at once). The
// token, random for each relay, is what keeps any other process on the computer from using the
// relay and the member's key: a teammate's commands run in their thread's own network on a cloud
// computer, which does not reach the runner's loopback, and where they share it (a member's own
// machine, an older cloud computer) they do not have the token.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Transform, type TransformCallback } from 'node:stream'
import { CLOUD } from './config.js'
import { type Endpoint, NO_KEY } from './endpoint.js'
import { REDIRECTED, endpointRequest, isRedirect } from './endpoint-net.js'

/** What Pi is given for an endpoint: the relay's address and its token, in place of the key. */
export type Relay = { baseUrl: string; token: string; close: () => void }

/** The most a request from Pi may weigh (its whole conversation, images included). */
const BODY_MAX = 64 * 1024 * 1024

/** The most of a streamed answer passed on: a whole streamed reply fits well within it. */
const ANSWER_MAX = 64 * 1024 * 1024
/** The most of an answer read whole (an error, a reply not streamed): Pi keeps it in memory. */
const WHOLE_MAX = 8 * 1024 * 1024
/** Likewise for an error, which Pi turns into the turn's error. */
const ERROR_MAX = 1024 * 1024
/** The most of a streamed answer between two events' ends (a blank line): Pi keeps it whole. */
const EVENT_MAX = 8 * 1024 * 1024

/** Where Pi's provider points under the relay: the endpoint's own host and path (relayPrefix). */
export const relayPrefix = (baseUrl: string) => {
  const url = new URL(baseUrl)
  return `/${url.host}${url.pathname.replace(/\/+$/, '')}`
}

/** A text without the key in it. */
function mask(text: string, key: string | undefined) {
  return key ? text.split(key).join('[key]') : text
}

/** A JSON value without the key in any of its strings, keys included. */
function maskValue(value: unknown, key: string): unknown {
  if (typeof value === 'string') return mask(value, key)
  if (Array.isArray(value)) return value.map((item) => maskValue(item, key))
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [mask(name, key), maskValue(item, key)]),
    )
  return value
}

/**
 * A text without the key, as Pi would read it: JSON is read as JSON (so a key written with escapes,
 * `\u0041`, is found once decoded, as Pi's client would decode it), anything else as it is.
 */
export function maskText(text: string, key: string | undefined): string {
  if (!key) return text
  const json = parsed(text)
  // JSON is passed on only masked as JSON: one too deep to mask throws, and the answer stops (never
  // the text as it came, whose escapes Pi would decode).
  return json.ok ? JSON.stringify(maskValue(json.value, key)) : mask(text, key)
}

/** A text read as JSON, or not JSON at all. */
function parsed(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

/** A server-sent event without the key: its data read as Pi reads it (data lines joined). */
function maskEvent(event: string, key: string): string {
  const lines = event.split(/\r?\n/)
  const data = lines.filter((line) => line.startsWith('data:'))
  if (data.length === 0) return mask(event, key)
  const payload = data.map((line) => line.slice(5).replace(/^ /, '')).join('\n')
  const rest = lines.filter((line) => !line.startsWith('data:')).map((line) => mask(line, key))
  // As for maskText: JSON masked as JSON, or the answer stops.
  const json = parsed(payload)
  const masked = json.ok ? JSON.stringify(maskValue(json.value, key)) : mask(payload, key)
  // One data line per line of the payload, as it was sent.
  return [...rest, ...masked.split('\n').map((line) => `data: ${line}`)].join('\n')
}

/**
 * The endpoint's answer on its way to Pi, never with the key in it (an error quoting it back would
 * reach the thread through Pi) nor more than Pi should hold in the runner's memory. Pi's client
 * reads a streamed answer event by event, and anything else whole: so is it read here, each event
 * or the whole answer masked as Pi would decode it, and past a limit the answer fails and stops.
 * - `events`: a streamed answer, as Pi's request asked (whatever its type says): each event up to
 *   EVENT_MAX, ANSWER_MAX in all.
 * - `whole`: anything else, up to `max`.
 */
class Guard extends Transform {
  private pending = ''
  private total = 0
  private readonly decoder = new TextDecoder()

  constructor(private readonly options: { key?: string; mode: 'events' | 'whole'; max: number }) {
    super()
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
    this.total += chunk.length
    if (this.total > this.options.max) return done(new Error('The endpoint’s answer is too long.'))
    const text = this.decoder.decode(chunk, { stream: true })
    if (this.options.mode === 'whole') {
      this.pending += text
      return done()
    }
    this.pending += text
    // Each event that ended (a blank line), masked and passed on; the rest waits for its end.
    const out: string[] = []
    for (;;) {
      const end = this.pending.search(/\r?\n\r?\n/)
      if (end < 0) break
      const sep = this.pending.slice(end).match(/^\r?\n\r?\n/)![0]
      const event = this.pending.slice(0, end)
      this.pending = this.pending.slice(end + sep.length)
      // Each event within the limit, as it came and as it goes on (masked).
      if (Buffer.byteLength(event) > EVENT_MAX) return done(tooLong())
      let passed: string
      try {
        passed = this.options.key ? maskEvent(event, this.options.key) : event
      } catch {
        return done(unmaskable())
      }
      if (Buffer.byteLength(passed) > EVENT_MAX) return done(tooLong())
      out.push(passed + '\n\n')
    }
    if (Buffer.byteLength(this.pending) > EVENT_MAX) return done(tooLong())
    done(null, out.length ? out.join('') : undefined)
  }

  override _flush(done: TransformCallback) {
    const rest = this.pending + this.decoder.decode()
    let passed: string
    try {
      passed =
        this.options.mode === 'whole'
          ? maskText(rest, this.options.key)
          : rest && this.options.key
            ? maskEvent(rest, this.options.key)
            : rest
    } catch {
      return done(unmaskable())
    }
    if (Buffer.byteLength(passed) > this.options.max) return done(tooLong())
    done(null, passed)
  }
}

const tooLong = () => new Error('The endpoint sent an answer too long to read.')
const unmaskable = () => new Error('The endpoint’s answer could not be checked for its key.')

/** Whether Pi's request asked for a streamed answer (OpenAI's `stream: true`). */
function streamed(body: Buffer | undefined) {
  if (!body) return false
  try {
    return (JSON.parse(body.toString('utf8')) as { stream?: unknown }).stream === true
  } catch {
    return false
  }
}

/** The answer's headers Pi may need; the rest (cookies, the endpoint's own) stay with the relay. */
const PASSED = /^(content-type|cache-control|retry-after|x-ratelimit-[a-z-]+|x-request-id)$/i

const relays = new Map<string, Promise<Relay>>()

/**
 * The relay for an endpoint account, started on first use and kept while the runner runs. `read`
 * gives the account's endpoint as its file has it now.
 */
export function relayFor(
  accountId: string,
  read: () => Promise<Endpoint>,
  cloud = CLOUD,
): Promise<Relay> {
  let relay = relays.get(accountId)
  if (!relay) {
    relay = startRelay(read, cloud)
    relay.catch(() => relays.delete(accountId))
    relays.set(accountId, relay)
  }
  return relay
}

/** Stop an account's relay (its account was removed): its port closes, its token is no more. */
export function closeRelay(accountId: string) {
  const relay = relays.get(accountId)
  relays.delete(accountId)
  void relay?.then((r) => r.close()).catch(() => undefined)
}

/** An OpenAI-shaped error, which Pi shows as the turn's error. */
function fail(response: ServerResponse, status: number, message: string) {
  if (response.headersSent) return void response.destroy()
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ error: { message, type: 'brigade_relay' } }))
}

const sameToken = (given: string | undefined, token: string) => {
  const a = Buffer.from(given ?? '')
  const b = Buffer.from(`Bearer ${token}`)
  return a.length === b.length && timingSafeEqual(a, b)
}

async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += (chunk as Buffer).byteLength
    if (size > BODY_MAX) return undefined
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

/** Start a relay: a server on the runner's loopback, at a port of the system's choosing. */
export async function startRelay(read: () => Promise<Endpoint>, cloud = CLOUD): Promise<Relay> {
  const token = randomBytes(32).toString('base64url')
  const server = createServer((request, response) => {
    void relay(request, response).catch((error: unknown) =>
      fail(response, 502, error instanceof Error ? error.message : String(error)),
    )
  })

  async function relay(request: IncomingMessage, response: ServerResponse) {
    if (!sameToken(request.headers.authorization, token))
      return fail(response, 401, 'Not this relay’s token.')
    const method = request.method
    if (method !== 'GET' && method !== 'POST') return fail(response, 405, 'GET or POST only.')
    // Pi stops waiting (the turn was stopped): nothing more goes to the endpoint, and its answer
    // is dropped.
    const stop = new AbortController()
    response.on('close', () => {
      if (!response.writableFinished) stop.abort()
    })
    const body = method === 'POST' ? await readBody(request) : undefined
    if (method === 'POST' && !body) return fail(response, 413, 'This request is too large.')
    const endpoint = await read()
    if (stop.signal.aborted) return
    // A path under the endpoint's own (relayPrefix), never another host's.
    const prefix = relayPrefix(endpoint.baseUrl)
    const path = request.url ?? '/'
    if (!path.startsWith(`${prefix}/`)) return fail(response, 404, 'Not under this endpoint.')
    const key = endpoint.key && endpoint.key !== NO_KEY ? endpoint.key : undefined
    let upstream: IncomingMessage
    try {
      upstream = await endpointRequest(
        `${endpoint.baseUrl.replace(/\/+$/, '')}${path.slice(prefix.length)}`,
        {
          method,
          headers: {
            accept: request.headers.accept ?? 'application/json',
            ...(request.headers['content-type']
              ? { 'content-type': request.headers['content-type'] }
              : {}),
            ...(key ? { authorization: `Bearer ${key}` } : {}),
          },
          ...(body ? { body } : {}),
          signal: stop.signal,
        },
        cloud,
      )
    } catch (error) {
      if (stop.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      return fail(
        response,
        502,
        mask(`Could not reach ${new URL(endpoint.baseUrl).host}: ${message}`, key),
      )
    }
    if (isRedirect(upstream.statusCode)) {
      upstream.destroy()
      return fail(response, 502, REDIRECTED)
    }
    const status = upstream.statusCode ?? 502
    const ok = status >= 200 && status < 300
    // A header is passed on only without the key in it (an id that quotes it, say).
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(upstream.headers)) {
      if (value === undefined || !PASSED.test(name)) continue
      const text = Array.isArray(value) ? value.join(', ') : value
      if (!key || !text.includes(key)) headers[name] = text
    }
    const events = ok && (streamed(body) || /event-stream/i.test(headers['content-type'] ?? ''))
    response.writeHead(status, headers)
    const guard = new Guard({
      ...(key ? { key } : {}),
      mode: events ? 'events' : 'whole',
      max: events ? ANSWER_MAX : ok ? WHOLE_MAX : ERROR_MAX,
    })
    // Past a limit: the endpoint's answer stops there, and Pi's request fails.
    guard.on('error', () => {
      upstream.destroy()
      response.destroy()
    })
    upstream.on('error', () => response.destroy())
    upstream.pipe(guard).pipe(response)
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  // The runner's other work decides when it exits, not this.
  server.unref()
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    close: () => {
      server.close()
      server.closeAllConnections()
    },
  }
}
