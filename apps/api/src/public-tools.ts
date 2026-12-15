// An app's public link (docs/apps.md, Public links): anyone with <web>/s/<token> uses the app, live,
// without signing in. Its page runs on the sandbox origin under `/s/<token>/`, as a shared design's
// does, and its bridge talks to the public page around it (apps/web/app/s/[token]), which asks the
// routes here, `/api/shared/:token/app/*`, with no session. What the page may do is decided here,
// never trusted to it:
//
// - It acts as the sharer: the member who turned the link on or last chose what it may call. Its
//   calls run with the accounts attached to the app, as they would for that member, and stop once
//   they leave, become a viewer or lose the apps feature.
// - It reads only. Its App calls are the read operations the sharer picked, among those the app
//   names in its app.json (none by default); a write is refused whatever was picked or attached. State is the
//   shared keys, read; a visitor keeps none and changes nothing. No message to the thread, no file
//   written. Library files only from the folders its app.json reads.
// - The app as it was when they were picked: once its files change, its calls wait until a member
//   picks again (`appRevision`), as an attachment waits to be allowed again (src/tools.ts).
// - Limits: calls a minute for the link and for each visitor, counted in the database, and each
//   call is in the audit log (`tool.public_call`) before it runs. Turning the link off deletes its
//   row: every route reads it, so calls stop at once.
import { createHmac } from 'node:crypto'
import {
  fillQuery,
  namesOperation,
  queriesOf,
  queryOf,
  SharedAppOperation,
  TOOL_ENTRY,
  toolName,
  type AppShareOptions,
  type LibraryShare,
  type PublicToolQuery,
  type PublicToolState,
  type ShareFileRequest,
  type SharedFile,
  type ToolCallResult,
  type ToolFile,
  type ToolOperation,
} from '@brigade/contracts'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { env } from './config.js'
import { prisma, type Scope, type ScopedDb } from './db.js'
import { askedFile, designHost, separateHost } from './designs.js'
import { featuresOfUser } from './features.js'
import { libraryFile } from './library.js'
import { shareFile, shareKind, shareOf, sharedRow, type SharedRow } from './library-shares.js'
import { customMcp } from './mcp-servers.js'
import { beingRemoved } from './member-fence.js'
import { rateLimit } from './routes/events.js'
import type { Role, WorkspaceScope } from './scope.js'
import {
  ACCOUNT_SELECT,
  appName,
  bridgeKey,
  needsOf,
  callToolOperation,
  encodePath,
  serveToolFile,
  TOOL_LIBRARY_PREFIX,
  toolAt,
  toolFiles,
  toolOperations,
  toolState,
} from './tools.js'

/** App calls a minute through one link, and from one visitor: a member's is 120. */
export const PUBLIC_CALLS_PER_MINUTE = { link: 60, visitor: 20 }
/** Every request of one visitor to a public app's routes, a minute, in each API process. */
const visitorRequests = rateLimit(240, 60_000)

/** The audit's action for each public call, whose count is the link's limit. */
export const PUBLIC_CALL = 'tool.public_call'

const Picked = z.array(SharedAppOperation).catch([])

/** What the sharer picked: none when unreadable or never picked (a link made before this). */
const pickedOf = (json: unknown) => Picked.parse(json ?? [])

const refused = (status: 403 | 404 | 409 | 429, message: string, code: string) =>
  new HTTPException(status, {
    message,
    res: Response.json({ error: message, code }, { status }),
  })

/** The address an app's link serves its files under, on the sandbox origin. */
const sharedBase = (token: string) => `${env.DESIGN_URL}/s/${encodeURIComponent(token)}/`

/** The key its page's bridge connects with: of its own, never a member's view's. */
export const sharedBridgeKey = (token: string) => bridgeKey(`share:${token}`)

// ---------------------------------------------------------------------------
// The sharer's side: what the link may call
// ---------------------------------------------------------------------------

/** The app whose `index.html` a library file is, or a 400. */
async function appOf(db: ScopedDb, scope: Scope, documentId: string) {
  const row = await libraryFile(db, documentId)
  const kind = shareKind(row)
  if (kind.kind !== 'app') throw new HTTPException(400, { message: 'That is not an app' })
  return toolAt(db, scope, kind.folder, row.id)
}

/**
 * What a member may let anyone with the link call, on their behalf: each account attached to the
 * app, and its read operations the app declares, as this member's calls would have them.
 */
export async function appShareOptions(
  db: ScopedDb,
  scope: WorkspaceScope,
  documentId: string,
): Promise<AppShareOptions> {
  const tool = await appOf(db, scope, documentId)
  const attached = await db.toolAccount.findMany({
    where: { toolId: tool.entry.id, connection: { status: { not: 'removed' } } },
    include: { connection: { select: ACCOUNT_SELECT } },
    orderBy: { createdAt: 'asc' },
  })
  const accounts = await Promise.all(
    attached.map(async (a) => {
      const base = {
        connectionId: a.connectionId,
        app: appName(a.connection),
        account: a.connection.externalAccount ?? a.connection.label,
      }
      try {
        const operations = await toolOperations(db, scope, {
          path: tool.folder,
          id: tool.entry.id,
          connectionId: a.connectionId,
        })
        return {
          ...base,
          unavailable: null,
          // Reads its app.json names: one that asks for an App without listing its operations
          // offers none to the public, rather than every read the App has.
          operations: operations
            .filter((o) => !o.write && namesOperation(needsOf(tool.manifest, a.connection), o.name))
            .map((o) => ({
              name: o.name,
              description: o.description,
              queries: queriesOf(needsOf(tool.manifest, a.connection), o.name),
            })),
        }
      } catch (error) {
        if (!(error instanceof HTTPException)) throw error
        return { ...base, unavailable: error.message, operations: [] }
      }
    }),
  )
  return { revision: tool.codeHash, accounts }
}

/**
 * Whether a read may run through a public link: some of the app's named queries run it, so a
 * visitor can only ask what the app itself asks. Even then only as those queries.
 */
const publicRead = (queries: number) => queries > 0

/**
 * Turns an app's link on, or shares a changed app again: it then runs, as this member, the app's
 * named queries of the reads it names, on the app as they saw it (`revision`). Nothing to pick:
 * which reads those are is the app's, checked here, never the request's (an older dashboard's
 * `operations` are refused: reload).
 */
export async function shareApp(
  db: ScopedDb,
  scope: WorkspaceScope,
  documentId: string,
  request: ShareFileRequest,
): Promise<LibraryShare> {
  if (!(await featuresOfUser(scope.userId, scope.workspaceId)).has('apps'))
    throw new HTTPException(403, { message: 'Apps are not available in this workspace yet' })
  if (!request.app)
    throw new HTTPException(400, { message: 'Say which version of the app you saw (`revision`)' })
  // An older dashboard's panel, where the member ticked reads: what it ran would no longer be
  // what they ticked. Refused rather than guessed, until the page is reloaded.
  if (request.app.operations !== undefined)
    throw refused(409, 'Brigade was updated: reload the page to share this app', 'reload')
  const options = await appShareOptions(db, scope, documentId)
  if (request.app.revision !== options.revision)
    throw refused(409, 'The app changed since you looked: look again', 'app_changed')
  const operations = options.accounts.flatMap((a) =>
    a.unavailable
      ? []
      : a.operations
          .filter((o) => publicRead(o.queries))
          .map((o) => ({ connectionId: a.connectionId, operation: o.name })),
  )
  await shareFile(db, scope, scope.memberId, documentId, {
    operations,
    revision: options.revision,
  })
  return (await appShareOf(db, scope, documentId))!
}

/** A file's link as members see it; an app's with what it may call and whether the app changed. */
export async function appShareOf(
  db: ScopedDb,
  scope: Scope,
  documentId: string,
): Promise<LibraryShare | null> {
  const share = await shareOf(db, documentId)
  if (!share) return null
  const row = await libraryFile(db, documentId)
  const kind = shareKind(row)
  if (kind.kind !== 'app') return share
  const stored = await db.libraryShare.findFirst({
    where: { documentId: row.id },
    select: { appOperations: true, appRevision: true },
  })
  const tool = await toolAt(db, scope, kind.folder, row.id).catch(() => null)
  return {
    ...share,
    app: {
      operations: pickedOf(stored?.appOperations),
      changed: !tool || stored?.appRevision !== tool.codeHash,
    },
  }
}

// ---------------------------------------------------------------------------
// The public side
// ---------------------------------------------------------------------------

/**
 * The member an app's link acts as, as a session would give them: null once they left (or their
 * removal started), became a viewer, or no longer have apps.
 */
async function sharerOf(shared: SharedRow): Promise<WorkspaceScope | null> {
  const id = shared.share.createdByMemberId
  if (!id) return null
  const member = await prisma.member.findFirst({
    where: { id, organizationId: shared.scope.organizationId },
  })
  if (!member || beingRemoved(member) || member.role === 'viewer') return null
  if (!(await featuresOfUser(member.userId, shared.scope.workspaceId)).has('apps')) return null
  return {
    ...shared.scope,
    userId: member.userId,
    memberId: member.id,
    role: member.role as Role,
  }
}

/** An app behind a link, with its sharer and what they picked: a 404 when the link is off. */
async function publicApp(shared: SharedRow) {
  const kind = shareKind(shared.document)
  if (kind.kind !== 'app')
    throw new HTTPException(404, { message: 'This link is off or no longer exists' })
  const sharer = await sharerOf(shared)
  // Without its sharer, nobody stands behind its calls: the link answers as off.
  if (!sharer) throw new HTTPException(404, { message: 'This link is off or no longer exists' })
  const tool = await toolAt(shared.db, shared.scope, kind.folder, shared.document.id)
  const picked = pickedOf(shared.share.appOperations)
  const ids = [...new Set(picked.map((p) => p.connectionId))]
  const connections = ids.length
    ? await shared.db.connection.findMany({
        where: { id: { in: ids }, status: { not: 'removed' } },
        select: ACCOUNT_SELECT,
      })
    : []
  // Each by a reference of the link's own, in the order picked: no account's id leaves.
  const accounts = ids.flatMap((id, i) => {
    const c = connections.find((c) => c.id === id)
    return c
      ? [
          {
            ref: `account-${i + 1}`,
            connectionId: c.id,
            kind: customMcp(c.app)?.prefix ?? c.kind,
            app: appName(c),
            connection: c,
          },
        ]
      : []
  })
  return { tool, sharer, picked, accounts, changed: shared.share.appRevision !== tool.codeHash }
}

type PublicApp = Awaited<ReturnType<typeof publicApp>>

/** What the public page needs to show an app: its page, its bridge's key, the accounts it may call. */
export async function publicAppView(shared: SharedRow): Promise<SharedFile> {
  const app = await publicApp(shared)
  // Its page is served only as shared (sharedAppFiles): say so rather than show it broken.
  unchanged(app)
  const row = shared.document
  return {
    kind: 'app',
    name: app.tool.manifest?.title || toolName(app.tool.folder),
    workspace: shared.workspace.name,
    contentType: row.contentType,
    size: row.size,
    updatedAt: row.updatedAt.toISOString(),
    url: `${sharedBase(shared.token)}${TOOL_ENTRY}`,
    app: {
      bridgeKey: sharedBridgeKey(shared.token),
      accounts: app.accounts.map(({ ref, kind, app }) => ({ ref, kind, app })),
    },
  }
}

/** Who calls, for the limits and the audit: a keyed hash of their address, never the address. */
export function visitorOf(headers: Headers) {
  const address =
    headers.get('cf-connecting-ip') ??
    headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown'
  return createHmac('sha256', `public-app-visitor:${env.BETTER_AUTH_SECRET}`)
    .update(address)
    .digest('base64url')
    .slice(0, 22)
}

/** The visitor's requests to a public app, in this process: a cheap first stop for a flood. */
export function takeVisitorRequest(visitor: string) {
  if (!visitorRequests.take(visitor))
    throw refused(429, 'Too many requests: wait a minute', 'rate_limited')
}

/** The account a page names, by the link's reference or its App's kind, if it was picked. */
const accountFor = (app: PublicApp, ref: string) =>
  app.accounts.find((a) => a.ref === ref) ?? app.accounts.find((a) => a.kind === ref)

/** Refused unless the app is as it was when its operations were picked. */
function unchanged(app: PublicApp) {
  if (app.changed)
    throw refused(
      409,
      'The app changed since it was shared: its calls wait until a member shares it again',
      'tool_changed',
    )
}

/**
 * Counts a call against the link's and the visitor's minute and records it in the audit log, as
 * the sharer, before it runs. One statement counts and records, after a lock on the link taken in
 * the same short transaction: two calls at once cannot both take the last place, and none holds a
 * connection longer than that statement (a burst waits in the database, not for the pool).
 */
async function spendCall(
  shared: SharedRow,
  app: PublicApp,
  visitor: string,
  call: { connectionId: string; operation: string },
) {
  const { organizationId, workspaceId } = shared.scope
  const shareId = shared.share.id
  const data = JSON.stringify({
    via: 'public_link',
    document: app.tool.entry.id,
    folder: app.tool.folder,
    connectionId: call.connectionId,
    operation: call.operation,
    visitor,
  })
  const [, recorded] = await prisma.$transaction([
    prisma.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`public-app:${shareId}`}, 0))`,
    prisma.$queryRaw<{ id: bigint }[]>`
      INSERT INTO "AuditEntry"
        ("organizationId", "workspaceId", "actorType", "actorId", "action", "targetType", "targetId", "data")
      SELECT ${organizationId}, ${workspaceId}, 'member'::"ActorType", ${app.sharer.memberId},
        ${PUBLIC_CALL}, 'library_share', ${shareId}, ${data}::jsonb
      WHERE (
        SELECT count(*) FROM "AuditEntry"
        WHERE "workspaceId" = ${workspaceId} AND "action" = ${PUBLIC_CALL}
          AND "targetType" = 'library_share' AND "targetId" = ${shareId}
          AND "at" > now() - interval '1 minute'
      ) < ${PUBLIC_CALLS_PER_MINUTE.link}
      AND (
        SELECT count(*) FROM "AuditEntry"
        WHERE "workspaceId" = ${workspaceId} AND "action" = ${PUBLIC_CALL}
          AND "targetType" = 'library_share' AND "targetId" = ${shareId}
          AND "at" > now() - interval '1 minute' AND "data"->>'visitor' = ${visitor}
      ) < ${PUBLIC_CALLS_PER_MINUTE.visitor}
      RETURNING "id"`,
  ])
  if (recorded.length === 0)
    throw refused(
      429,
      'This app was used a lot in the last minute: try again shortly',
      'rate_limited',
    )
}

/**
 * `apps.call` through a public link: never. A page there reads only through its app's named
 * queries (publicQuery), so no visitor sends an operation's input of their own.
 */
export function publicCall(): never {
  throw refused(
    403,
    'Through a public link, an app reads only with the queries its app.json names (brigade.apps.query)',
    'use_query',
  )
}

/**
 * One of the app's named queries (docs/apps.md, Queries), run as the sharer: its operation and
 * input as the app.json shared writes them, the visitor giving only values for its typed
 * parameters. Its operation must be a read the link makes (shared with the app as it is now) and
 * that the app names; never a write.
 */
export async function publicQuery(
  shared: SharedRow,
  input: PublicToolQuery,
  visitor: string,
): Promise<ToolCallResult> {
  const app = await publicApp(shared)
  unchanged(app)
  const candidates = input.account
    ? [accountFor(app, input.account)].filter((a) => a !== undefined)
    : app.accounts
  const found = candidates
    .map((account) => {
      const needs = needsOf(app.tool.manifest, account.connection)
      return { account, needs, query: queryOf(needs, input.name) }
    })
    .find((f) => f.query)
  if (!found) throw refused(404, `The app has no query ${input.name} open to this link`, 'no_query')
  const { account, needs, query } = found
  if (
    !app.picked.some(
      (p) => p.connectionId === account.connectionId && p.operation === query!.operation,
    ) ||
    !namesOperation(needs, query!.operation)
  )
    throw refused(403, `${input.name} is not one of the reads this link may make`, 'not_allowed')
  const filled = fillQuery(query!.input, input.params)
  if (!filled.ok) throw refused(403, filled.error, 'bad_params')
  await spendCall(shared, app, visitor, {
    connectionId: account.connectionId,
    operation: query!.operation,
  })
  return callToolOperation(
    shared.db,
    app.sharer,
    {
      path: app.tool.folder,
      id: app.tool.entry.id,
      connectionId: account.connectionId,
      operation: query!.operation,
      input: filled.input,
    },
    // The app as checked above: one saved meanwhile is refused, even if allowed again since.
    { readOnly: true, revision: app.tool.codeHash },
  )
}

/** The operations of an account the link may call, with their input schemas: the picked reads. */
export async function publicOperations(shared: SharedRow, ref: string): Promise<ToolOperation[]> {
  const app = await publicApp(shared)
  unchanged(app)
  const account = accountFor(app, ref)
  if (!account) throw refused(404, `No account ${ref} is open to this link`, 'no_account')
  const operations = await toolOperations(shared.db, app.sharer, {
    path: app.tool.folder,
    id: app.tool.entry.id,
    connectionId: account.connectionId,
  })
  const needs = needsOf(app.tool.manifest, account.connection)
  return operations.filter(
    (o) =>
      !o.write &&
      namesOperation(needs, o.name) &&
      app.picked.some((p) => p.connectionId === account.connectionId && p.operation === o.name),
  )
}

/** The app's shared keys, read: a visitor has none of their own and writes none. */
export async function publicState(shared: SharedRow, request: PublicToolState) {
  const app = await publicApp(shared)
  unchanged(app)
  return toolState(shared.db, app.sharer, {
    ...request,
    path: app.tool.folder,
    id: app.tool.entry.id,
    shared: true,
  })
}

/** The files of a folder the app's manifest reads, each with an address under the link. */
export async function publicFiles(shared: SharedRow, folder: string): Promise<ToolFile[]> {
  const app = await publicApp(shared)
  // Its reads are in its app.json: a save that adds one waits for a member to share it again.
  unchanged(app)
  const base = sharedBase(shared.token)
  return toolFiles(
    shared.db,
    app.sharer,
    { path: app.tool.folder, id: app.tool.entry.id, folder },
    (path) => `${base}${TOOL_LIBRARY_PREFIX}/${encodePath(path)}`,
    app.tool,
  )
}

/**
 * A shared app's files on the sandbox origin, under `/s/<token>/`: its pages with a bridge of the
 * link's own (no select mode), the library files its manifest reads under `_library/`. Read again
 * for each request, so a link turned off stops at once, and only while its sharer still stands
 * behind it and the app is as they shared it: its files and the folders it reads are served from
 * that app, never from a save made since. Nothing is kept by a browser (no-store), nor sent
 * through a signed address that would outlive the link. A design's are served after this
 * (src/designs.ts), which this leaves to.
 */
export const sharedAppFiles = new Hono().get('/:token/*', async (c: Context, next) => {
  if (separateHost && c.req.header('host') !== designHost) return c.text('Not found', 404)
  const shared = await sharedRow(c.req.param('token')!)
  const kind = shared && shareKind(shared.document)
  if (!shared || kind?.kind !== 'app') return next()
  const rest = askedFile(c.req.path, `/s/${c.req.param('token')}/`)
  if (!rest) return c.text('Not found', 404)
  const app = await publicApp(shared).catch((error: unknown) => {
    if (error instanceof HTTPException) return null
    throw error
  })
  if (!app)
    return c.text('This link is off or no longer exists', 404, { 'cache-control': 'no-store' })
  if (app.changed)
    return c.text(
      'This app changed since it was shared: it opens again once a member shares it again',
      409,
      { 'cache-control': 'no-store' },
    )
  return serveToolFile(c, {
    scope: shared.scope,
    folder: kind.folder,
    entryId: shared.document.id,
    rest,
    base: sharedBase(shared.token),
    key: sharedBridgeKey(shared.token),
    select: false,
    snapshot: app.tool,
  })
})
