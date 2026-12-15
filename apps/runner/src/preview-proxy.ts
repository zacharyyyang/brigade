// The proxy in front of a preview: what a person's browser reaches, at one
// address, whatever the app is doing.
//
// - The app's other ports (its API) are served under /__ports/<port>/ on the
//   same address: one origin, one token from the provider, no CORS.
// - The dashboard shows the preview in a frame on another site, where a
//   browser drops SameSite=Lax cookies: over HTTPS, or at the computer's own
//   <thread>.localhost on a member's machine, the app's cookies become
//   SameSite=None; Secure; Partitioned (kept for that frame only) with no
//   Domain, so signing in works in the frame without changing the app.
// - While the app starts, restarts or is down, a page that says so and reloads
//   itself, instead of a blank frame.
// - Its pages get the script that lets people pick elements in them from the
//   dashboard (preview-select.ts).
import type { LookupFunction } from 'node:net'
import http from 'node:http'
import net from 'node:net'
import { pipeline } from 'node:stream'
import {
  SCREENSHOT_SCRIPT_PATH,
  SELECT_SCRIPT,
  SELECT_SCRIPT_PATH,
  screenshotScript,
  withSelectScript,
} from './preview-select.js'

/** Where an app's other ports are served on the preview's address. */
export const PORTS_PREFIX = '/__ports/'

export type ProxyState = 'starting' | 'restarting' | 'running' | 'down'

export type PreviewProxyOptions = {
  /** Where the app listens: its thread's own address; unset for the computer's loopback (LOOPBACK). */
  host?: string
  /** Where people reach the proxy: all the computer's addresses (default), or its loopback only. */
  bind?: string
  /** The app's port: everything not under PORTS_PREFIX. */
  port: number
  /** Its other ports, served under PORTS_PREFIX. */
  ports: number[]
  /** Rewrite cookies for a cross-site frame: the address people open is HTTPS, or this computer's. */
  crossSiteCookies: boolean
  /**
   * Before each rewritten cookie, clear the plain one of its name that a tab still holds: on a
   * member's machine, runners before this rewrite let the app's own cookies through as they were.
   */
  clearPlainCookies?: boolean
  /**
   * The host people open (the preview gateway's, apps/preview-gateway): the app gets it as
   * the Host it was asked for, not the provider's that forwarded it, as on a real deploy.
   */
  publicHost?: string
  /** What the app is doing, for the page shown while it does not answer. */
  state: () => ProxyState
  /** Someone used the preview. */
  onUse: () => void
  /** Before a request goes through: a promise while the app is woken (thawed), else nothing. */
  wake?: () => Promise<unknown> | undefined
  /**
   * The app runs elsewhere (a preview's own machine, preview-machine.ts): the local port each of
   * its ports is forwarded to; undefined until it is.
   */
  forward?: (port: number) => number | undefined
}

/** A Set-Cookie value a browser keeps in a cross-site frame: Secure, SameSite=None, partitioned, host-only. */
export function crossSiteCookie(cookie: string) {
  const [pair = '', ...attributes] = cookie.split(';')
  const kept = attributes
    .map((a) => a.trim())
    .filter((a) => a && !/^(samesite|domain|secure|partitioned)\s*(=|$)/i.test(a))
  return [pair.trim(), ...kept, 'Secure', 'SameSite=None', 'Partitioned'].join('; ')
}

/**
 * A Set-Cookie value that removes the plain (unpartitioned) cookie a rewritten one replaces:
 * in a tab, a browser keeps both, sends the stale one too, and a sign-out cleared only the
 * partitioned one (Chrome 158). Same name, path (the directory of the address the browser
 * asked for when it had none, as the browser chose then) and domain; Secure, which
 * `__Secure-` and `__Host-` names need and this computer's name allows over http, and HttpOnly
 * when it had it. In the frame, the browser ignores it.
 */
export function plainCookieRemoval(cookie: string, requestUrl: string) {
  const [pair = '', ...attributes] = cookie.split(';').map((a) => a.trim())
  const name = pair.split('=')[0]!.trim()
  const attribute = (key: string) =>
    attributes.find((a) => new RegExp(`^${key}\\s*=`, 'i').test(a))?.replace(/^[^=]*=\s*/, '')
  const pathname = requestUrl.split('?')[0] ?? '/'
  const path =
    attribute('path') ??
    (pathname.lastIndexOf('/') > 0 ? pathname.slice(0, pathname.lastIndexOf('/')) : '/')
  const domain = attribute('domain')
  const httpOnly = attributes.some((a) => /^httponly$/i.test(a))
  return [
    `${name}=`,
    `Path=${path}`,
    ...(domain ? [`Domain=${domain}`] : []),
    'Max-Age=0',
    'Secure',
    ...(httpOnly ? ['HttpOnly'] : []),
  ].join('; ')
}

/** A proxy behind the address people open: cookies for the dashboard's frame, and its host. */
export function behind(options: PreviewProxyOptions, origin: string) {
  const url = new URL(origin)
  // In the dashboard's frame (another site), only Secure, partitioned cookies are kept. They
  // need HTTPS, or the computer's own name: browsers keep Secure cookies from
  // http://<thread>.localhost as from HTTPS (Chrome, Brigade.app and WebKit, in a frame and a tab).
  const loopback = url.hostname === 'localhost' || url.hostname.endsWith('.localhost')
  options.crossSiteCookies = url.protocol === 'https:' || loopback
  options.clearPlainCookies = loopback
  // Behind the preview gateway, the app is asked for the gateway's host, not the provider's.
  if (url.protocol === 'https:') options.publicHost = url.host
}

/**
 * The Origin the app gets behind the preview gateway: the provider refuses any request whose
 * Origin is not its own address's (WebSockets, and writes: a POST, a DELETE), so the gateway
 * sends the preview's own pages with that one (apps/preview-gateway). The app checks the
 * Origin against the address people open (CSRF, Next's server actions, trusted origins): it
 * gets that one back. Another origin goes as it came.
 */
export function appOrigin(origin: string, providerHost: string | undefined, publicHost: string) {
  return providerHost && origin === `https://${providerHost}` ? `https://${publicHost}` : origin
}

/** The port a request goes to and the path the app sees; null for an unknown /__ports/ port. */
export function route(url: string, options: Pick<PreviewProxyOptions, 'port' | 'ports'>) {
  if (!url.startsWith(PORTS_PREFIX)) return { port: options.port, path: url, prefix: '' }
  const match = /^\/__ports\/(\d+)(\/.*|\?.*)?$/.exec(url)
  const port = Number(match?.[1])
  if (!match || !options.ports.includes(port)) return null
  const rest = match[2] ?? '/'
  return { port, path: rest.startsWith('?') ? `/${rest}` : rest, prefix: `${PORTS_PREFIX}${port}` }
}

const PAGES: Record<Exclude<ProxyState, 'running'>, [title: string, text: string]> = {
  starting: ['Starting…', 'The app is starting. This page reloads by itself.'],
  restarting: [
    'Restarting…',
    'The app stopped and is starting again. This page reloads by itself.',
  ],
  down: ['Not answering', 'The app does not answer. This page reloads by itself.'],
}

function waitingPage(state: ProxyState) {
  const [title, text] = PAGES[state === 'running' ? 'down' : state]
  return (
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
    `<meta http-equiv="refresh" content="2"><title>${title}</title>` +
    '<body style="margin:0;display:grid;place-items:center;min-height:100vh;font:15px system-ui,sans-serif;color:GrayText">' +
    `<p>${text}</p></body></html>`
  )
}

/** Headers about one connection, which the proxy's own connections replace. */
function withoutHopHeaders(headers: http.IncomingHttpHeaders) {
  const { connection: _c, 'keep-alive': _k, ...rest } = headers
  return rest
}

/** The computer's loopback addresses, IPv4 first. */
const loopbackLookup: LookupFunction = (_hostname, options, callback) => {
  const all = [
    { address: '127.0.0.1', family: 4 },
    { address: '::1', family: 6 },
  ]
  if (options.all) callback(null, all)
  else callback(null, all[0]!.address, all[0]!.family)
}

/**
 * Where an app on the computer's loopback is reached, at 127.0.0.1 or ::1, whichever answers
 * (Node's autoSelectFamily tries one, then the other): a dev server listening on "localhost"
 * may take only ::1 (Node from 17 on; Metro started with --localhost).
 */
export const LOOPBACK = {
  host: 'localhost',
  lookup: loopbackLookup,
  autoSelectFamily: true,
} as const

/** Where to reach an app: its own address when it has one (a thread's own network), else the loopback. */
export const appAddress = (host: string | undefined) => (host ? { host } : LOOPBACK)

/** A browser loading a page, as opposed to a script fetching data. */
const isNavigation = (req: http.IncomingMessage) =>
  req.headers['sec-fetch-mode'] === 'navigate' ||
  (req.method === 'GET' && (req.headers.accept ?? '').includes('text/html'))

export class PreviewProxy {
  private readonly server: http.Server
  private readonly agent = new http.Agent({ keepAlive: true })
  private readonly sockets = new Set<net.Socket>()
  private lastUse = 0

  constructor(private readonly options: PreviewProxyOptions) {
    // A frozen app is thawed first; the request waits in its socket meanwhile. Its idle
    // connections are dropped: thawed, the app closes them at once (their keep-alive
    // timeouts all passed while it was frozen), under the request sent on one.
    const woken = (go: () => void) => {
      const waking = this.options.wake?.()
      if (!waking) return go()
      void waking.finally(() => {
        for (const free of Object.values(this.agent.freeSockets))
          for (const s of free ?? []) s.destroy()
        go()
      })
    }
    this.server = http.createServer((req, res) => woken(() => this.request(req, res)))
    this.server.on('upgrade', (req, socket, head) =>
      woken(() => this.upgrade(req, socket as net.Socket, head)),
    )
    this.server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.once('close', () => this.sockets.delete(socket))
    })
  }

  /** Listen on the first free port from `from`, skipping `avoid`; resolves to the port. */
  async listen(from: number, avoid: number[]) {
    for (let port = from; port < from + 100 && port <= 65535; port++) {
      if (avoid.includes(port)) continue
      if (await this.tryListen(port)) return port
    }
    throw new Error(`No free port for the preview's proxy from ${from}`)
  }

  /**
   * Listen on this very port, where the proxy of the runner before this one was (an update handed
   * its preview over): tried again while that one lets go of it, for `waitMs` at most.
   */
  async listenAt(port: number, waitMs = 5000) {
    const deadline = Date.now() + waitMs
    while (!(await this.tryListen(port))) {
      if (Date.now() > deadline) throw new Error(`Port ${port} of the preview's proxy is taken`)
      await new Promise((done) => setTimeout(done, 100))
    }
    return port
  }

  private tryListen(port: number) {
    return new Promise<boolean>((done) => {
      const fail = () => done(false)
      this.server.once('error', fail)
      this.server.listen(port, this.options.bind ?? '0.0.0.0', () => {
        this.server.off('error', fail)
        done(true)
      })
    })
  }

  close() {
    this.server.close()
    for (const socket of this.sockets) socket.destroy()
    this.agent.destroy()
  }

  /** Where the app's port is reached here: itself, or where it is forwarded (port 1, closed, until it is). */
  private portOf(port: number) {
    return this.options.forward ? (this.options.forward(port) ?? 1) : port
  }

  private used() {
    // Requests come in bursts: once a second is enough.
    const now = Date.now()
    if (now - this.lastUse < 1000) return
    this.lastUse = now
    this.options.onUse()
  }

  private request(req: http.IncomingMessage, res: http.ServerResponse) {
    const path = req.url?.split('?')[0]
    if (path === SELECT_SCRIPT_PATH || path === SCREENSHOT_SCRIPT_PATH)
      return void res
        .writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-cache',
        })
        .end(path === SELECT_SCRIPT_PATH ? SELECT_SCRIPT : screenshotScript())
    this.used()
    const target = route(req.url ?? '/', this.options)
    if (!target)
      return void res.writeHead(404, { 'content-type': 'text/plain' }).end('No such port')
    // A page gets the select script: asked for uncompressed, to add its tag on the way.
    const page = req.method === 'GET' && isNavigation(req)
    const upstream = http.request(
      {
        ...appAddress(this.options.host),
        port: this.portOf(target.port),
        path: target.path,
        method: req.method,
        headers: {
          ...withoutHopHeaders(req.headers),
          ...(this.options.publicHost && {
            host: this.options.publicHost,
            'x-forwarded-host': this.options.publicHost,
            ...(req.headers.origin && {
              origin: appOrigin(req.headers.origin, req.headers.host, this.options.publicHost),
            }),
          }),
          ...(target.prefix && { 'x-forwarded-prefix': target.prefix }),
          ...(page && { 'accept-encoding': 'identity' }),
        },
        agent: this.agent,
      },
      (response) => {
        // The browser left before the app answered (a reload, a page left): nobody to answer.
        // Piping to it now would throw (Node 24), out of any handler, and stop the runner.
        if (res.destroyed) return void response.destroy()
        const headers = withoutHopHeaders(response.headers)
        const tagged =
          page &&
          /^text\/html/i.test(headers['content-type'] ?? '') &&
          (headers['content-encoding'] ?? 'identity') === 'identity' &&
          response.statusCode !== 204 &&
          response.statusCode !== 304
        if (tagged) delete headers['content-length']
        if (this.options.crossSiteCookies && headers['set-cookie'])
          headers['set-cookie'] = headers['set-cookie'].flatMap((cookie) => [
            ...(this.options.clearPlainCookies ? [plainCookieRemoval(cookie, req.url ?? '/')] : []),
            crossSiteCookie(cookie),
          ])
        // A redirect to the app's own path stays under its prefix.
        const location = headers.location
        if (target.prefix && location?.startsWith('/') && !location.startsWith('//'))
          headers.location = target.prefix + location
        res.writeHead(response.statusCode ?? 502, headers)
        if (tagged) pipeline(response, withSelectScript(), res, () => undefined)
        else response.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (res.headersSent) return void res.destroy()
      if (isNavigation(req))
        res
          .writeHead(503, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          })
          .end(waitingPage(this.options.state()))
      else res.writeHead(502, { 'content-type': 'text/plain' }).end('The app does not answer')
    })
    req.pipe(upstream)
  }

  /** WebSockets (hot reload, live data): the handshake as sent, then bytes both ways. */
  private upgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer) {
    this.used()
    const target = route(req.url ?? '/', this.options)
    if (!target) return void socket.destroy()
    const upstream = net.connect(
      { ...appAddress(this.options.host), port: this.portOf(target.port) },
      () => {
        const lines = [`${req.method} ${target.path} HTTP/${req.httpVersion}`]
        const publicHost = this.options.publicHost
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const name = req.rawHeaders[i]!
          let value = req.rawHeaders[i + 1]!
          if (publicHost && /^(host|x-forwarded-host)$/i.test(name)) value = publicHost
          // The page's origin, at the public host, is what the app checks (Next's dev origins).
          else if (publicHost && /^origin$/i.test(name))
            value = appOrigin(value, req.headers.host, publicHost)
          lines.push(`${name}: ${value}`)
        }
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (head.length) upstream.write(head)
        upstream.pipe(socket).pipe(upstream)
        // What the person sends on it is use, and wakes a frozen app; what the app sends
        // (a dev server's pings) is not, so a tab left open lets it freeze.
        socket.on('data', () => {
          this.used()
          void this.options.wake?.()
        })
      },
    )
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  }
}
