import { AsyncLocalStorage } from 'node:async_hooks'
import { PrismaPg } from '@prisma/adapter-pg'
import pg from 'pg'
import { Prisma, PrismaClient } from './generated/prisma/client.js'
import { env } from './config.js'
import { countQuery } from './timing.js'

export { Prisma }

/**
 * A Prisma client on its own pool of connections. pool: what limits it (a workspace's hub object
 * keeps few connections, and lets them go soon, so that it can hibernate).
 */
export function newPrismaClient(
  connectionString: string,
  pool: { max?: number; idleTimeoutMillis?: number } = {},
) {
  return pooledClient(new pg.Pool({ connectionString, ...pool }), true)
}

/** A Prisma client on `connections`; with disposePool, $disconnect ends the pool too. */
function pooledClient(connections: pg.Pool, disposePool: boolean) {
  retryReads(connections)
  const client = new PrismaClient({
    adapter: new PrismaPg(connections, { disposeExternalPool: disposePool }),
    log: [{ emit: 'event', level: 'query' }],
  })
  client.$on('query', (event) => countQuery(event.duration))
  return client
}

/**
 * How long a Durable Object's client stays connected with no query running: a little longer than
 * its pool keeps an idle connection.
 */
export const OBJECT_CLIENT_IDLE_MS = 6_000

/** The client of each Durable Object that has its own, by the object's id, in this isolate. */
const objectOwned = new Map<string, PrismaClient>()

/**
 * A client of its own for the Durable Object `objectId` (a workspace's hub, src/hub-object.ts),
 * made each time the object wakes.
 *
 * A connected client keeps its query compiler, about 1 MB of the isolate's WebAssembly memory that
 * only $disconnect frees, never the garbage collector. Made on every wake and never disconnected,
 * hubs waking every minute or so ran their shared isolate past its 128 MB and had it reset (Nov 25
 * to 29, 2026). So the client is disconnected once no query has run on it for
 * OBJECT_CLIENT_IDLE_MS, nor holds a connection (a transaction under way); a pending timer keeps
 * the object from hibernating until then. Every query counts, work the hub left running in the
 * background after its event included; one that comes after connects the client again by itself
 * (its pool outlives $disconnect), and the timer is set again once it is done. An instance let go
 * before its timer went (evicted) has its client closed when the object wakes again in this
 * isolate.
 */
export function objectPrismaClient(
  objectId: string,
  connectionString: string,
  pool: { max?: number; idleTimeoutMillis?: number } = {},
  idleMs = OBJECT_CLIENT_IDLE_MS,
): PrismaClient {
  const close = (client: PrismaClient) =>
    void client
      .$disconnect()
      .catch((error: unknown) => console.warn(`db: a hub's client not closed: ${String(error)}`))
  const before = objectOwned.get(objectId)
  if (before) close(before)

  const connections = new pg.Pool({ connectionString, ...pool })
  const base = pooledClient(connections, false)
  let running = 0
  let idle: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    clearTimeout(idle)
    idle = setTimeout(() => {
      // A connection checked out is a transaction under way: not yet.
      if (running || connections.totalCount > connections.idleCount) return arm()
      close(base)
    }, idleMs)
  }
  const client = base.$extends({
    query: {
      async $allOperations({ args, query }) {
        running++
        clearTimeout(idle)
        try {
          return await query(args)
        } finally {
          if (!--running) arm()
        }
      },
    },
  }) as unknown as PrismaClient
  objectOwned.set(objectId, base)
  return client
}

/**
 * An error of a connection the database (or Hyperdrive in front of it) closed, rather than of
 * the query: Postgres's connection exceptions (class 08, as Hyperdrive's 08006 "Connection to the
 * origin database was lost"), an administrator's shutdown (57P01), a reset socket, or node-postgres
 * finding the socket gone ("Connection terminated unexpectedly"). Hyperdrive also reports its own
 * dropped links as 58000 (system_error) "Egress connection severed outside of Hyperdrive" or "Node
 * shutting down.": only those messages, since 58000 is also Postgres's code for a server-side I/O
 * failure that another connection would meet again.
 */
export function isDeadConnection(error: unknown) {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  if (
    typeof code === 'string' &&
    (/^08/.test(code) || ['57P01', 'ECONNRESET', 'EPIPE'].includes(code))
  )
    return true
  if (code === '58000')
    return /egress connection severed outside of hyperdrive|node shutting down/i.test(error.message)
  return /connection terminated|not queryable|client was closed|connection to the origin database was lost/i.test(
    error.message,
  )
}

/** A query that only reads: run twice, it does nothing twice. */
const READ = /^\s*select\b/i

/**
 * A read outside a transaction that meets a connection the database closed (one dropped
 * connection failed 10 requests at once on 2026-11-01) is run once more: the pool has
 * dropped that connection by then (node-postgres releases it with its error), so it gets
 * another. Writes are not: one may have been applied before its answer was lost. Transactions
 * take their own connection (pool.connect) and are not either.
 */
export function retryReads(pool: pg.Pool) {
  const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>
  pool.query = ((...args: unknown[]) => {
    const first = args[0] as string | { text?: unknown } | undefined
    const text = typeof first === 'string' ? first : first?.text
    if (args.some((a) => typeof a === 'function') || typeof text !== 'string' || !READ.test(text))
      return query(...args)
    return query(...args).catch((error: unknown) => {
      if (!isDeadConnection(error)) throw error
      console.warn(`db: a read met a closed connection, run again on another: ${String(error)}`)
      return query(...args)
    })
  }) as typeof pool.query
}

/** The process's client: the API's on Node, the Api object's on Cloudflare. */
const processClient = newPrismaClient(env.DATABASE_URL)

/**
 * The client of the Durable Object the code runs for, when it has its own (a workspace's hub
 * object, src/hub-object.ts): objects may share an isolate, and a connection opened for one cannot
 * serve another.
 */
const objectClients = new AsyncLocalStorage<PrismaClient>()

/**
 * The client `prisma` stands for here and now: for work that outlives the request's context, such
 * as a streamed answer's end (src/included-ai.ts), which runs it again with withPrismaClient.
 */
export const currentPrisma = (): PrismaClient => objectClients.getStore() ?? processClient

/** Run `fn` with this client as `prisma`. */
export const withPrismaClient = <T>(client: PrismaClient, fn: () => T): T =>
  objectClients.run(client, fn)

/**
 * Unscoped client. Use only for auth, runner lookup by token hash, and scoped(). It is the
 * process's, or the running object's own (withPrismaClient).
 */
export const prisma: PrismaClient = new Proxy(processClient, {
  get(target, key) {
    const client = objectClients.getStore() ?? target
    const value = Reflect.get(client, key, client) as unknown
    return typeof value === 'function'
      ? (value as (...a: unknown[]) => unknown).bind(client)
      : value
  },
})

export type Scope = {
  organizationId: string
  workspaceId: string
}

const ORG_ONLY = new Set(['Member', 'Invitation'])
const UNSCOPED = new Set([
  'User',
  'AuthSession',
  'AuthAccount',
  'Verification',
  'Organization',
  'PushDevice',
  'McpClient',
  // A workspace's plan, an organization's deletion under way: src/billing.ts's only.
  'BillingSubscription',
  'BillingClosing',
  // Invitation mails sent, by organization: src/invitation-budget.ts's only.
  'InvitationSend',
  // Webhooks as they came, before anyone knows whose they are: src/inbound.ts's only.
  'InboundEvent',
  // Features opened to some people: src/features.ts's only.
  'FeatureFlag',
  // A library file's lock, by workspace and file: src/library.ts's withLibraryLock only.
  'LibraryLock',
])
const READS_AND_BULK = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'delete',
  'deleteMany',
])
const CREATES = new Set(['create', 'createMany', 'createManyAndReturn'])
const READS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
])

type WriteListener = (model: string, scope: Scope, operation: string, result: unknown) => void
const writeListeners: WriteListener[] = []

/** Called after every write through a scoped client, e.g. to tell dashboards. */
export function onScopedWrite(listener: WriteListener) {
  writeListeners.push(listener)
}

/**
 * A client whose every query is filtered by the session's organization and
 * workspace, and whose every create is stamped with them. Request input can
 * never widen it (spec hard constraint 5).
 */
export function scoped(scope: Scope) {
  return prisma.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (UNSCOPED.has(model)) return query(args)
          const stamp: Record<string, string> = ORG_ONLY.has(model)
            ? { organizationId: scope.organizationId }
            : model === 'Workspace'
              ? { organizationId: scope.organizationId, id: scope.workspaceId }
              : { organizationId: scope.organizationId, workspaceId: scope.workspaceId }
          const a = (args ?? {}) as Record<string, any>
          if (READS_AND_BULK.has(operation)) {
            a.where = { ...a.where, ...stamp }
          } else if (CREATES.has(operation)) {
            if (model === 'Workspace') throw new Error('Create workspaces with the unscoped client')
            const add = (row: object) => ({ ...row, ...stamp })
            a.data = Array.isArray(a.data) ? a.data.map(add) : add(a.data)
          } else if (operation === 'upsert') {
            a.where = { ...a.where, ...stamp }
            a.create = { ...a.create, ...stamp }
          } else {
            throw new Error(`scoped(): unsupported operation ${model}.${operation}`)
          }
          const result = await query(a)
          // A bulk write that matched nothing changed nothing.
          const none = (result as { count?: number } | null)?.count === 0
          if (!READS.has(operation) && !none)
            for (const listener of writeListeners) listener(model, scope, operation, result)
          return result
        },
      },
    },
  })
}
export type ScopedDb = ReturnType<typeof scoped>
