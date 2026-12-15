// The API's front door on Cloudflare, the Worker brigade-api-front: it forwards each
// request to the Api object, which runs the whole API in the Worker brigade-api
// (src/worker.ts), except the reads of STATELESS_ROUTES, which run in brigade-api's own
// isolates; and each runner's and dashboard's socket to its workspace's hub: the Api
// object's, or the workspace's own hub object (src/hub-object.ts) once its hubMode is
// 'object' (docs/workspace-hubs-plan.md). It is a Worker of its own to stay small. A
// new connection can land on a machine that has not loaded the Worker yet: loading
// brigade-api's 13 MB there made a connection's first request 0.3 to 0.6 s slower, and
// each WebSocket has a connection of its own. This one loads at once.
//
// Browsers' preflights for the API it answers itself, as the API would (src/cors.ts):
// forwarded, each crossed to the object in Frankfurt and back before the write it asks
// about could leave, one more trip (about 200 ms from Los Angeles).
import { Hono } from 'hono/tiny'
import { apiObject } from './api-object.js'
import { apiCors } from './cors.js'
import {
  HUB_HEADER,
  MISDIRECTED,
  STATELESS_HEADER,
  statelessRoute,
  WORKSPACE_HEADER,
  workspaceOfSocket,
} from './hub/route.js'
import type { WorkspaceHubObject } from './hub-object.js'
import type { Api } from './worker.js'

type Env = {
  API: DurableObjectNamespace<Api>
  /** The workspaces' hub objects, in brigade-api; unset, every socket goes to the Api object. */
  HUBS?: DurableObjectNamespace<WorkspaceHubObject>
  /** The dashboard's origins, comma-separated: brigade-api's WEB_URL (wrangler.front.jsonc). */
  WEB_URL: string
  /** brigade-api's own isolates, for the routes that run there (STATELESS_ROUTES). */
  API_WORKER?: Fetcher
  /** Paths whose reads run in brigade-api's own isolates, not the Api object; empty: none. */
  STATELESS_ROUTES?: string
  /**
   * 'hubs': a socket goes to its workspace's hub object first, as it does once most workspaces'
   * hubs have their own (an Api object down does not keep them from connecting). Else to the
   * Api object first, which passes on those of workspaces whose hub has its own object.
   */
  HUB_ROUTING?: string
}

const origins = (list: string) =>
  list
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)

const preflights = new Hono<{ Bindings: Env }>().options('/api/*', (c, next) =>
  apiCors(origins(c.env.WEB_URL))(c, next),
)

/**
 * Reads that always run in brigade-api's own isolates, whatever STATELESS_ROUTES says: an App's
 * catalog can weigh megabytes (src/catalogs.ts), which the Api object, which runs the whole API,
 * must not hold; the runner bundle, from the Worker's static assets, which every new computer
 * and every runner updating after a deploy downloads, would hold the Api object's requests for
 * as long as each download lasts.
 */
const ALWAYS_STATELESS = '/runner/catalogs,/runner/bundle.tgz'

/** AI included's proxy, whose calls run in brigade-api's own isolates (writes, but streamed). */
const INCLUDED_AI_PREFIX = '/runner/included-ai/'

/** Where each workspace's sockets went lately, in this isolate: so most go there at once. */
const ROUTE_MS = 30_000
const routes = new Map<string, { to: 'api' | 'object'; at: number }>()

const remember = (workspaceId: string, to: 'api' | 'object') => {
  if (routes.size > 10_000) routes.clear()
  routes.set(workspaceId, { to, at: Date.now() })
}

/**
 * GETs that do something once: sign-ins' and OAuth's callbacks (better-auth's under /api/auth, the
 * Apps' under /api/connections/oauth, GitHub's setup redirect there too), which consume a state or
 * a code. Sent twice, the second finds it consumed and shows the browser an error, though the
 * first one connected the account. Any path with a `callback` segment counts, for those to come.
 */
const ONE_SHOT = ['/api/auth/', '/api/connections/oauth/']

/**
 * Whether a request can go again after its forward threw: a read with no body (a socket's upgrade
 * is one) that is not one of ONE_SHOT's, whatever its headers say. A write may have run before
 * the object failed to answer, so it is never sent twice.
 */
const resendable = (request: Request) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false
  if (request.body !== null) return false
  const { pathname } = new URL(request.url)
  return (
    !ONE_SHOT.some((prefix) => pathname.startsWith(prefix)) &&
    !pathname.split('/').includes('callback')
  )
}

/** An object that says it is overloaded is not asked again at once: that would add to its load. */
const overloaded = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  (error as { overloaded?: unknown }).overloaded === true

/**
 * The answer when the object could not answer: 503, which runners and the dashboard retry, rather
 * than the Worker throwing (a bare 500, with nothing in its logs). The dashboard's own origins get
 * CORS's headers, so the page reads the 503 rather than a network error.
 */
function unavailable(request: Request, env: Env) {
  const headers = new Headers({ 'Content-Type': 'application/json', 'Retry-After': '1' })
  const origin = request.headers.get('origin')
  if (origin && origins(env.WEB_URL).includes(origin)) {
    headers.set('Access-Control-Allow-Origin', origin)
    headers.set('Access-Control-Allow-Credentials', 'true')
    headers.set('Vary', 'Origin')
  }
  return new Response(JSON.stringify({ error: 'Brigade is busy for a moment: try again' }), {
    status: 503,
    headers,
  })
}

/**
 * A request forwarded to a Durable Object (the Api object or a hub object): `send` gets a new
 * stub each time, since one whose call threw may stay broken. When the object resets or is
 * overloaded the call throws; this logs which object and why, sends a read or a socket's upgrade
 * once more, and otherwise answers 503.
 */
async function forward(
  object: string,
  request: Request,
  env: Env,
  send: () => Promise<Response>,
): Promise<Response> {
  try {
    return await send()
  } catch (error) {
    const again = resendable(request) && !overloaded(error)
    log(object, request, error, again)
    if (!again) return unavailable(request, env)
  }
  try {
    return await send()
  } catch (error) {
    log(object, request, error, false)
    return unavailable(request, env)
  }
}

function log(object: string, request: Request, error: unknown, retrying: boolean) {
  const { pathname } = new URL(request.url)
  const e = error as { message?: unknown; retryable?: unknown; overloaded?: unknown } | undefined
  console.error('front: forward failed', {
    object,
    method: request.method,
    path: pathname,
    socket: request.headers.get('upgrade') === 'websocket',
    error: error instanceof Error ? error.message : String(error),
    retryable: e?.retryable === true,
    overloaded: e?.overloaded === true,
    retrying,
  })
}

/** The Api object's answer to a request, through forward(). */
const toApi = (request: Request, env: Env) =>
  forward('Api', request, env, () => apiObject(env.API).fetch(request))

/** The request again, as the given workspace's: a body-less upgrade can be sent more than once. */
function named(request: Request, workspaceId?: string) {
  const url = new URL(request.url)
  if (workspaceId) url.searchParams.set('workspace', workspaceId)
  return new Request(url, request)
}

/**
 * A runner's or a dashboard's socket. To its workspace's hub object, unless the workspace's
 * sockets went to the Api object lately; the object that does not hold them answers 421 and says
 * where they go, and the socket goes there. A socket that names no workspace (a runner linked
 * before tokens named it, a dashboard before it knew its workspace) goes to the Api object, which
 * finds the workspace and says so when its hub is an object.
 */
async function socket(
  request: Request,
  env: Env & { HUBS: DurableObjectNamespace<WorkspaceHubObject> },
  again = false,
): Promise<Response> {
  // Made as its workspace was, or when its hub moved (POST /ops/hubs), next to the database: the
  // hint only places one a socket asks for first.
  const hub = (workspaceId: string) =>
    forward(`WorkspaceHubObject ${workspaceId}`, request, env, () =>
      env.HUBS.get(env.HUBS.idFromName(workspaceId), { locationHint: 'weur' }).fetch(
        named(request, workspaceId),
      ),
    )
  const api = () => forward('Api', request, env, () => apiObject(env.API).fetch(named(request)))
  const workspaceId = workspaceOfSocket(request)
  const known = workspaceId ? routes.get(workspaceId) : undefined
  const fresh = known && Date.now() - known.at < ROUTE_MS
  const hubFirst =
    env.HUB_ROUTING === 'hubs' ? known?.to !== 'api' || !fresh : known?.to === 'object' && fresh
  if (!workspaceId || !hubFirst) {
    const answer = await api()
    const elsewhere = answer.status === MISDIRECTED && answer.headers.get(HUB_HEADER) === 'object'
    const owner = answer.headers.get(WORKSPACE_HEADER) ?? workspaceId
    if (!elsewhere || !owner) return answer
    remember(owner, 'object')
    return hub(owner)
  }
  const answer = await hub(workspaceId)
  if (answer.status !== MISDIRECTED) {
    remember(workspaceId, 'object')
    return answer
  }
  // Not this workspace's runner after all: once more, by its own workspace.
  const owner = answer.headers.get(WORKSPACE_HEADER)
  if (owner && owner !== workspaceId && !again) return socket(named(request, owner), env, true)
  remember(workspaceId, 'api')
  return api()
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    if (request.method === 'OPTIONS' && pathname.startsWith('/api/'))
      return preflights.fetch(request, env)
    if (
      env.HUBS &&
      request.headers.get('upgrade') === 'websocket' &&
      (pathname === '/runner/ws' || pathname === '/api/ws')
    )
      return socket(request, { ...env, HUBS: env.HUBS })
    // AI included's calls (src/routes/runner-included-ai.ts) stream for minutes, each with a request
    // of megabytes: never through the one Api object, which runs the whole API. Not sent twice.
    if (env.API_WORKER && request.method === 'POST' && pathname.startsWith(INCLUDED_AI_PREFIX)) {
      const forwarded = new Request(request)
      forwarded.headers.set(STATELESS_HEADER, '1')
      return env.API_WORKER.fetch(forwarded).catch(
        () =>
          new Response(
            JSON.stringify({ error: { message: 'Brigade could not take this call. Try again.' } }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          ),
      )
    }
    // Reads that need no socket run in brigade-api's own isolates, next to the database: not
    // through the one Api object (docs/workspace-hubs-plan.md, Phase 4).
    if (
      env.API_WORKER &&
      (statelessRoute(request, ALWAYS_STATELESS) || statelessRoute(request, env.STATELESS_ROUTES))
    ) {
      const forwarded = new Request(request)
      forwarded.headers.set(STATELESS_HEADER, '1')
      // Should the isolates fail it, the Api object answers, as it did before these reads moved:
      // a read is safe to run twice, and a runner without its Apps' tools, or a page that does
      // not load, is worse than the object answering it for once.
      const answer = await env.API_WORKER.fetch(forwarded).catch(() => null)
      if (answer && answer.status < 500) return answer
      await answer?.body?.cancel().catch(() => undefined)
      return toApi(request, env)
    }
    // Only the front says so.
    if (request.headers.has(STATELESS_HEADER)) {
      const plain = new Request(request)
      plain.headers.delete(STATELESS_HEADER)
      return toApi(plain, env)
    }
    return toApi(request, env)
  },
} satisfies ExportedHandler<Env>
