// AI included under Claude Code or Codex (docs/included-ai.md). Those harnesses run as the
// teammate's own process (on a cloud computer, its Linux user in the thread's network), where the
// runner's token must never go: with it, any command of the teammate could call the API as the
// runner. So the harness calls this relay instead, on the runner's loopback, with a token of the
// relay's own: random, for this one session, and good for nothing but this relay. The relay checks
// it, takes only the one request the harness makes (Anthropic's Messages, or OpenAI's Responses)
// on its included model, and sends it on to the API's proxy (/runner/included-ai/v1) with the
// runner's token, streaming the answer back as it comes.
//
// On a cloud computer the thread's network does not reach the runner's loopback: the harness
// reaches the relay through a tunnel (included-tunnel.ts), a small process in the thread's network
// that passes each connection to the runner over its own standard input and output.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
import { Transform, type TransformCallback } from 'node:stream'
import { INCLUDED_NATIVE, includedEndpoint, type RelayedHarness } from './included-ai.js'

/** The most a request may weigh: a whole conversation, images included. */
const BODY_MAX = 64 * 1024 * 1024

/** A running relay: its port on the runner's loopback, its token, and how to stop it. */
export type IncludedRelay = {
  port: number
  token: string
  close: () => Promise<void>
}

/** The request's headers the API's proxy may use; the rest, credentials first, stay here. */
const FORWARDED =
  /^(content-type|accept|anthropic-version|anthropic-beta|openai-beta|x-stainless-[a-z-]+|user-agent|session_id|conversation_id|x-request-id)$/i
/** The answer's headers the harness may use. */
const RETURNED =
  /^(content-type|cache-control|retry-after|request-id|x-request-id|x-ratelimit-[a-z-]+|anthropic-ratelimit-[a-z-]+|openai-[a-z-]+)$/i

/** Constant-time comparison of a presented token with the relay's own. */
function same(given: string | undefined, token: string) {
  if (!given) return false
  const a = Buffer.from(given)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** The token a request presents: Anthropic's `x-api-key`, or a bearer token (both harnesses). */
function presented(request: IncomingMessage) {
  const key = request.headers['x-api-key']
  if (typeof key === 'string' && key) return key
  const auth = request.headers.authorization
  return typeof auth === 'string' ? auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() : undefined
}

/** An error as each vendor's API words one, which its harness then shows as the turn's error. */
function errorBody(harness: RelayedHarness, status: number, message: string) {
  return harness === 'claude_code'
    ? {
        type: 'error',
        error: { type: status === 401 ? 'authentication_error' : 'invalid_request_error', message },
      }
    : { error: { type: 'invalid_request_error', code: null, message } }
}

/** A text without `secret` in it, wherever an answer might quote it back. */
class Masking extends Transform {
  private tail = ''
  constructor(private readonly secret: string) {
    super()
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
    // Bytes as latin1 text, one character each: masked, and the end that may start the secret,
    // cut off by the chunk, kept back for the next.
    const text = (this.tail + chunk.toString('latin1')).split(this.secret).join('[token]')
    let keep = 0
    for (let k = Math.min(this.secret.length - 1, text.length); k > 0; k--)
      if (this.secret.startsWith(text.slice(text.length - k))) {
        keep = k
        break
      }
    this.tail = text.slice(text.length - keep)
    const out = text.slice(0, text.length - keep)
    done(null, out ? Buffer.from(out, 'latin1') : undefined)
  }
  override _flush(done: TransformCallback) {
    done(null, this.tail ? Buffer.from(this.tail, 'latin1') : undefined)
  }
}

/**
 * A relay for one session of `harness` on AI included: listens on the runner's loopback, at a
 * port of its own, until closed. `endpoint` is the API's proxy and the runner's token (included-ai.ts).
 */
export async function startIncludedRelay(
  harness: RelayedHarness,
  endpoint: () => { baseUrl: string; token: string } = includedEndpoint,
): Promise<IncludedRelay> {
  const token = `brigade-included-${randomBytes(24).toString('base64url')}`
  const { model, path } = INCLUDED_NATIVE[harness]
  // Claude Code names the path from its base URL (/v1/messages, with ?beta=true); Codex likewise
  // (/v1/responses).
  const route = `/v1${path}`
  const server = createServer((request, response) => {
    const fail = (status: number, message: string) => {
      if (response.headersSent) return response.destroy()
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(errorBody(harness, status, message)))
    }
    if (!same(presented(request), token)) return fail(401, 'Invalid relay token.')
    const url = new URL(request.url ?? '/', 'http://relay')
    if (request.method !== 'POST' || url.pathname !== route)
      return fail(404, `AI included takes only POST ${route} here.`)
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > BODY_MAX) {
        fail(413, 'The request is too large.')
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('error', () => response.destroy())
    request.on('end', () => {
      if (size > BODY_MAX) return
      const body = Buffer.concat(chunks)
      let asked: unknown
      try {
        asked = (JSON.parse(body.toString('utf8')) as { model?: unknown }).model
      } catch {
        return fail(400, 'The request is not JSON.')
      }
      // Only the included model: the API refuses others too, this says why sooner and plainer.
      if (asked !== model)
        return fail(
          400,
          `AI included runs ${model} on this harness, not ${String(asked)}. Pick ${model}, or another account.`,
        )
      let target: { baseUrl: string; token: string }
      try {
        target = endpoint()
      } catch (error) {
        return fail(503, (error as Error).message)
      }
      const to = new URL(`${target.baseUrl.replace(/\/+$/, '')}${path}${url.search}`)
      const headers: Record<string, string> = {}
      for (const [name, value] of Object.entries(request.headers))
        if (typeof value === 'string' && FORWARDED.test(name)) headers[name] = value
      headers.authorization = `Bearer ${target.token}`
      headers['content-length'] = String(body.length)
      const send = to.protocol === 'https:' ? httpsRequest : httpRequest
      const upstream = send(to, { method: 'POST', headers }, (answer) => {
        const out: Record<string, string> = {}
        for (const [name, value] of Object.entries(answer.headers))
          if (typeof value === 'string' && RETURNED.test(name)) out[name] = value
        response.writeHead(answer.statusCode ?? 502, out)
        // The runner's token never goes back, even quoted in an error.
        answer
          .pipe(new Masking(target.token))
          .on('error', () => response.destroy())
          .pipe(response)
        answer.on('error', () => response.destroy())
      })
      upstream.on('error', (error) => fail(502, `Could not reach Brigade: ${error.message}`))
      // The harness gave up (an interrupted turn): so does the call, and the API settles it.
      response.on('close', () => {
        if (!response.writableFinished) upstream.destroy()
      })
      upstream.end(body)
    })
  })
  // Long answers stream for minutes.
  server.requestTimeout = 0
  server.headersTimeout = 60_000
  await new Promise<void>((done, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => done())
  })
  const port = (server.address() as AddressInfo).port
  return {
    port,
    token,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done())
        server.closeAllConnections()
      }),
  }
}
