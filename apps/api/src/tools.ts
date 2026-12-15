// Apps (docs/apps.md, tools in the code): small web apps saved in the library as
// `<name>.webapp` folders. Their pages run the teammate's script, so like designs they are
// served only from DESIGN_URL, under a short-lived signed address, as sandboxed
// documents with no cookies. What a tool does beyond its page goes through the
// dashboard around it (src/tool-bridge.ts), which calls the routes here with the
// person's session: library folders the tool declares, state it keeps, and App
// accounts people attached to it. An account works for a viewer only as it would
// for a thread they started (a personal one for its owner alone), only while the
// tool's files are those it was attached to, and a write only once the person
// confirmed it in the dashboard's own dialog.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import {
  TOOL_ENTRY,
  TOOL_MANIFEST,
  TOOL_STATE_KEYS_MAX,
  TOOL_STATE_VALUE_MAX,
  TOOL_THUMBNAIL,
  ToolManifest,
  declaresOperation,
  declaredOperations,
  fillQuery,
  queryOf,
  toolFolderOf,
  toolManifestPath,
  addToHead,
  elementSelectScript,
  LIBRARY_READ_MAX,
  type ToolAccount,
  type ToolCall,
  type ToolCallResult,
  type ToolFile,
  type ToolQuery,
  type ToolOperation,
  type ToolStateEntry,
  type ToolStateRequest,
  type ToolView,
} from '@brigade/contracts'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { mayWrite } from './account-sharing.js'
import { audit } from './audit.js'
import { directUploads, presignGet } from './bucket.js'
import { grantOperations } from './catalogs.js'
import { env } from './config.js'
import { authorisedFetch } from './connector-calls.js'
import { appCatalog, connectors } from './connectors/index.js'
import { leases } from './connector-leases.js'
import {
  redact,
  type ConnectorContext,
  type ConnectorKind,
  type Operation,
} from './connectors/types.js'
import { prisma, Prisma, scoped, type Scope, type ScopedDb } from './db.js'
import { askedFile, designHost, separateHost, STATIC_HOSTS } from './designs.js'
import { readLibraryFile } from './library.js'
import { fileKey } from './library-objects.js'
import { customMcp } from './mcp-servers.js'
import { isMcp, mcpOperation } from './mcp-tools.js'
import { rateLimit } from './routes/events.js'
import type { WorkspaceScope } from './scope.js'
import { serveObject } from './serve-object.js'
import { SCREENSHOT_MODULE } from './generated/screenshot.js'
import { toolBridgeScript } from './tool-bridge.js'

// ---------------------------------------------------------------------------
// A tool's folder
// ---------------------------------------------------------------------------

const libraryRow = (db: ScopedDb, path: string) =>
  db.document.findFirst({ where: { kind: 'library', deletedAt: null, path } })

/** A tool's files: every library file in its folder. */
const toolRows = (db: ScopedDb, folder: string) =>
  db.document.findMany({
    where: { kind: 'library', deletedAt: null, path: { startsWith: `${folder}/` } },
    orderBy: { path: 'asc' },
  })

type Row = Awaited<ReturnType<typeof toolRows>>[number]
/** A row as the sandbox serves it: without its search text, never needed there. */
type Served = Omit<Row, 'text'>

/** `app.json`, parsed leniently; null when missing or unreadable. */
async function readManifest(scope: Scope, row: Served | null | undefined) {
  if (!row) return null
  try {
    const text = new TextDecoder().decode(await readLibraryFile(scope, row))
    return ToolManifest.safeParse(JSON.parse(text)).data ?? null
  } catch {
    return null
  }
}

/**
 * What a tool's files are now: each file's path and sha256, its picture aside. Attaching an
 * account keeps it; once it differs, the tool's code may do something else than the person
 * attaching it saw, and its calls wait until someone allows it again.
 */
export const codeHashOf = (folder: string, rows: { path: string; sha256: string }[]) =>
  createHash('sha256')
    .update(
      rows
        .filter((r) => r.path !== `${folder}/${TOOL_THUMBNAIL}`)
        .map((r) => `${r.path.slice(folder.length + 1)}\n${r.sha256}`)
        .sort()
        .join('\n') +
        // Which file is its manifest: kept from when apps could also be `.tool` folders read
        // through `tool.json`, so that what was allowed since stays allowed.
        `\nmanifest\n${TOOL_MANIFEST}`,
    )
    .digest('hex')

export type Tool = {
  folder: string
  rows: Row[]
  entry: Row
  manifest: ToolManifest | null
  codeHash: string
}

/** The tool a library path is in, or is: its folder, files, page and manifest. */
export async function toolAt(db: ScopedDb, scope: Scope, path: string, id?: string): Promise<Tool> {
  const folder = toolFolderOf(path)
  if (!folder) throw new HTTPException(400, { message: 'That is not in an app folder' })
  const rows = await toolRows(db, folder)
  const entry = rows.find((r) => r.path === `${folder}/${TOOL_ENTRY}`)
  if (!entry) throw new HTTPException(404, { message: `The app has no ${TOOL_ENTRY} yet` })
  // Another app at this folder than the one asked for (it moved, its folder reused): never it.
  if (id !== undefined && entry.id !== id) throw new HTTPException(409, { message: 'app_moved' })
  const manifest = await readManifest(
    scope,
    rows.find((r) => r.path === toolManifestPath(folder)),
  )
  return { folder, rows, entry, manifest, codeHash: codeHashOf(folder, rows) }
}

/** Whether a library path is one of the folders a tool reads (or the tool's own). */
export const readable = (tool: { folder: string; manifest: ToolManifest | null }, path: string) =>
  [tool.folder, ...(tool.manifest?.reads ?? [])].some(
    (folder) => path === folder || path.startsWith(`${folder}/`),
  )

// ---------------------------------------------------------------------------
// The tool's address on the sandbox origin
// ---------------------------------------------------------------------------

/** How long a tool's address works. Reopening the tool gets a new one. */
const VIEW_SECONDS = 4 * 60 * 60

/** The address's claim: organization, workspace, folder, expiry and the app's index.html id. */
type ViewClaim = { o: string; w: string; p: string; e: number; i?: string }

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url')
// Its own key: a design's address never opens a tool, nor a tool's a design.
const sign = (payload: string) =>
  b64url(createHmac('sha256', `tool-view:${env.BETTER_AUTH_SECRET}`).update(payload).digest())

export function toolToken(scope: Scope, folder: string, now = Date.now(), id?: string) {
  const claim: ViewClaim = {
    o: scope.organizationId,
    w: scope.workspaceId,
    p: folder,
    e: Math.floor(now / 1000) + VIEW_SECONDS,
    // The app it was made for: another app saved at its folder since is not served under it.
    ...(id && { i: id }),
  }
  const payload = b64url(JSON.stringify(claim))
  return { token: `${payload}.${sign(payload)}`, expiresAt: new Date(claim.e * 1000) }
}

export function readToolToken(token: string): ViewClaim | null {
  const [payload, signature] = token.split('.')
  if (!payload || !signature) return null
  const expected = Buffer.from(sign(payload))
  const given = Buffer.from(signature)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  try {
    const claim = JSON.parse(Buffer.from(payload, 'base64url').toString()) as ViewClaim
    return claim.e * 1000 > Date.now() ? claim : null
  } catch {
    return null
  }
}

/**
 * The key the bridge of a page under this address connects with (`toolBridgeScript`): written into
 * the page, and given to the dashboard with the view. Another document in the tool's frame (a site
 * a link went to) does not know it.
 */
export const bridgeKey = (token: string) =>
  b64url(createHmac('sha256', `tool-bridge:${env.BETTER_AUTH_SECRET}`).update(token).digest())

/** Library files a tool reads are under this, in its address: `/t/<token>/_library/<path>`. */
export const TOOL_LIBRARY_PREFIX = '_library'

export const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

// ---------------------------------------------------------------------------
// Opening a tool
// ---------------------------------------------------------------------------

/** A new row's workspace: its own columns, not the member's (scoped() stamps them on the rest). */
const inWorkspace = (scope: Scope) => ({
  organizationId: scope.organizationId,
  workspaceId: scope.workspaceId,
})

const admin = (scope: WorkspaceScope) => scope.role === 'owner' || scope.role === 'admin'

type AccountRow = {
  id: string
  kind: ConnectorKind
  label: string
  externalAccount: string | null
  status: string
  reach: 'mine' | 'workspace'
  createdByMemberId: string
  app: { name: string | null; mcp: unknown }
}

/** The App's name for people: a custom one's, else the catalog's. */
export const appName = (c: AccountRow) => c.app.name ?? appCatalog[c.kind]?.name ?? c.kind

/** Whether a viewer's calls may use an account: as in a thread they started (apps.ts usableIn). */
export const usableBy = (c: { reach: string; createdByMemberId: string }, memberId: string) =>
  c.reach === 'workspace' || c.createdByMemberId === memberId

/**
 * Whether a member may attach an account to a tool: what attaching does is let everyone who may
 * use the account call it through the tool, so as for giving it to a teammate, its owner or an
 * owner or admin (apps.ts requireAccountManager); a personal account its owner only.
 */
export const mayAttachAccount = (
  scope: WorkspaceScope,
  c: { reach: string; createdByMemberId: string },
) =>
  scope.role !== 'viewer' &&
  (c.createdByMemberId === scope.memberId || (c.reach === 'workspace' && admin(scope)))

/** What a tool asks of an account's App: its needs of that kind, or a custom server's prefix. */
export const needsOf = (
  manifest: ToolManifest | null,
  c: { kind: string; app: { mcp: unknown } },
) =>
  (manifest?.apps ?? []).filter(
    (need) => need.kind === c.kind || need.kind === customMcp(c.app)?.prefix,
  )

/** Whether an account is of an App a tool asks for. */
const askedFor = (manifest: ToolManifest | null, c: { kind: string; app: { mcp: unknown } }) =>
  needsOf(manifest, c).length > 0

export const ACCOUNT_SELECT = {
  id: true,
  kind: true,
  label: true,
  externalAccount: true,
  status: true,
  reach: true,
  createdByMemberId: true,
  app: { select: { name: true, mcp: true } },
} as const

/**
 * A tool's address on the sandbox origin, what it says about itself, the accounts attached to it
 * and those this member could attach, and where its messages go: the thread that saved it last,
 * when this member may see it.
 */
export async function openToolView(
  db: ScopedDb,
  scope: WorkspaceScope,
  path: string,
  /** The app's index.html it must be (an installed app's window): another one there is refused. */
  id?: string,
): Promise<ToolView> {
  const tool = await toolAt(db, scope, path, id)
  const latest = [...tool.rows].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
  const sessionId = latest.find((r) => r.updatedInSessionId)?.updatedInSessionId
  const teammateId = latest.find((r) => r.updatedByType === 'teammate')?.updatedById
  const [session, teammate, attached, accounts] = await Promise.all([
    sessionId
      ? db.session.findFirst({
          where: {
            id: sessionId,
            OR: [{ private: false }, { startedByMemberId: scope.memberId }],
          },
          include: { computer: { select: { kind: true } } },
        })
      : null,
    teammateId ? db.teammate.findFirst({ where: { id: teammateId, archivedAt: null } }) : null,
    db.toolAccount.findMany({
      where: { toolId: tool.entry.id, connection: { status: { not: 'removed' } } },
      include: { connection: { select: ACCOUNT_SELECT } },
      orderBy: { createdAt: 'asc' },
    }),
    tool.manifest?.apps?.length
      ? db.connection.findMany({
          where: { status: 'active' },
          select: ACCOUNT_SELECT,
          orderBy: { createdAt: 'asc' },
        })
      : [],
  ])
  const names = await memberNames(
    db,
    attached.flatMap((a) => (a.attachedByMemberId ? [a.attachedByMemberId] : [])),
  )
  const { token, expiresAt } = toolToken(scope, tool.folder, Date.now(), tool.entry.id)
  const taken = new Set(attached.map((a) => a.connectionId))
  return {
    url: `${env.DESIGN_URL}/t/${token}/${TOOL_ENTRY}`,
    bridgeKey: bridgeKey(token),
    folder: tool.folder,
    manifest: tool.manifest,
    toolId: tool.entry.id,
    thread: session
      ? { id: session.id, title: session.title, mayPrompt: mayWrite(session, scope) }
      : null,
    teammate: teammate ? { id: teammate.id, name: teammate.name } : null,
    accounts: attached.map((a): ToolAccount => ({
      connectionId: a.connectionId,
      kind: customMcp(a.connection.app)?.prefix ?? a.connection.kind,
      app: appName(a.connection),
      account: a.connection.externalAccount ?? a.connection.label,
      access: a.access,
      usable: a.connection.status === 'active' && usableBy(a.connection, scope.memberId),
      changed: a.codeHash !== tool.codeHash,
      attachedBy: a.attachedByMemberId ? (names.get(a.attachedByMemberId) ?? null) : null,
      operations: declaredOperations(needsOf(tool.manifest, a.connection)) ?? null,
    })),
    attachable: accounts
      .filter((c) => !taken.has(c.id) && askedFor(tool.manifest, c) && mayAttachAccount(scope, c))
      .map((c) => ({
        connectionId: c.id,
        kind: customMcp(c.app)?.prefix ?? c.kind,
        app: appName(c),
        account: c.externalAccount ?? c.label,
        operations: declaredOperations(needsOf(tool.manifest, c)) ?? null,
      })),
    mayAttach: scope.role !== 'viewer',
    revision: tool.codeHash,
    expiresAt: expiresAt.toISOString(),
  }
}

async function memberNames(db: ScopedDb, ids: string[]) {
  if (ids.length === 0) return new Map<string, string>()
  const members = await db.member.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: { id: true, user: { select: { name: true } } },
  })
  return new Map(members.map((m) => [m.id, m.user.name]))
}

// ---------------------------------------------------------------------------
// Attaching accounts
// ---------------------------------------------------------------------------

/** Attach an account to a tool, or change its access: its calls work with the tool as it is now. */
/** Refused when the app changed since the person looked at it (ToolRevision). */
function sameRevision(tool: Tool, revision: string | undefined) {
  if (revision === undefined || revision === tool.codeHash) return
  const message = 'The app changed since its accounts were shown: look at them again'
  throw new HTTPException(409, {
    message,
    res: Response.json({ error: message, code: 'app_changed' }, { status: 409 }),
  })
}

export async function attachToolAccount(
  db: ScopedDb,
  scope: WorkspaceScope,
  input: {
    path: string
    id?: string
    connectionId: string
    access: 'read' | 'read_write'
    revision?: string | undefined
  },
) {
  const tool = await toolAt(db, scope, input.path, input.id)
  sameRevision(tool, input.revision)
  const connection = await db.connection.findFirst({
    where: { id: input.connectionId, status: 'active' },
    select: ACCOUNT_SELECT,
  })
  if (!connection) throw new HTTPException(404, { message: 'Account not found' })
  if (!askedFor(tool.manifest, connection))
    throw new HTTPException(400, {
      message: `The app does not ask for ${appName(connection)} in its ${TOOL_MANIFEST}`,
    })
  if (!mayAttachAccount(scope, connection))
    throw new HTTPException(403, {
      message:
        connection.reach === 'mine'
          ? 'Only the member who connected this personal account can attach it'
          : 'Only the member who connected this account, or an owner or admin, can attach it',
    })
  const data = {
    access: input.access,
    codeHash: tool.codeHash,
    attachedByMemberId: scope.memberId,
  }
  await db.toolAccount.upsert({
    where: { toolId_connectionId: { toolId: tool.entry.id, connectionId: connection.id } },
    create: { ...inWorkspace(scope), toolId: tool.entry.id, connectionId: connection.id, ...data },
    update: data,
  })
  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: 'tool.account_attached',
    target: { type: 'document', id: tool.entry.id },
    data: { folder: tool.folder, connectionId: connection.id, access: input.access },
  })
}

/** Take an account off a tool: the people allowed to attach it, and anyone who could not use it anyway. */
export async function detachToolAccount(
  db: ScopedDb,
  scope: WorkspaceScope,
  input: { path: string; id?: string; connectionId: string },
) {
  const tool = await toolAt(db, scope, input.path, input.id)
  const attached = await db.toolAccount.findFirst({
    where: { toolId: tool.entry.id, connectionId: input.connectionId },
    include: { connection: { select: ACCOUNT_SELECT } },
  })
  if (!attached) return
  if (scope.role === 'viewer' || !mayAttachAccount(scope, attached.connection))
    throw new HTTPException(403, {
      message: 'Only the member who connected this account, or an owner or admin, can take it off',
    })
  await db.toolAccount.deleteMany({ where: { id: attached.id } })
  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: 'tool.account_detached',
    target: { type: 'document', id: tool.entry.id },
    data: { folder: tool.folder, connectionId: input.connectionId },
  })
}

/**
 * Allow a tool's accounts again once its files changed: those this member may attach, as the
 * tool is now. Returns how many.
 */
export async function approveToolChange(
  db: ScopedDb,
  scope: WorkspaceScope,
  path: string,
  id?: string,
  revision?: string,
) {
  const tool = await toolAt(db, scope, path, id)
  sameRevision(tool, revision)
  const attached = await db.toolAccount.findMany({
    where: { toolId: tool.entry.id, codeHash: { not: tool.codeHash } },
    include: { connection: { select: ACCOUNT_SELECT } },
  })
  const mine = attached.filter((a) => mayAttachAccount(scope, a.connection))
  if (attached.length > 0 && mine.length === 0)
    throw new HTTPException(403, {
      message: "Only the members who may attach this app's accounts can allow it again",
    })
  if (mine.length === 0) return 0
  await db.toolAccount.updateMany({
    where: { id: { in: mine.map((a) => a.id) } },
    data: { codeHash: tool.codeHash, attachedByMemberId: scope.memberId },
  })
  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: 'tool.change_allowed',
    target: { type: 'document', id: tool.entry.id },
    data: { folder: tool.folder, connectionIds: mine.map((a) => a.connectionId) },
  })
  return mine.length
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Whose keys: everyone's who opens the tool, or this member's own. */
const ownerOf = (shared: boolean, memberId: string) => (shared ? 'shared' : memberId)

const entryOf = (row: {
  key: string
  value: unknown
  version: number
  updatedAt: Date
  deletedAt: Date | null
}): ToolStateEntry => ({
  key: row.key,
  // A deleted key keeps its row and version (a tombstone): a write over a version read before it
  // was deleted and made again never lands on the new one.
  value: row.deletedAt ? null : row.value,
  version: row.version,
  updatedAt: row.updatedAt.toISOString(),
})

const none = (key: string): ToolStateEntry => ({ key, value: null, version: 0, updatedAt: null })

/** A write over another version than the one the tool read: what is there now. */
const conflict = (current: ToolStateEntry) =>
  new HTTPException(409, {
    message: 'The key changed since it was read',
    res: Response.json(
      { error: 'The key changed since it was read', code: 'conflict', current },
      { status: 409 },
    ),
  })

const isUnique = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'

/** Most bytes of values one listing reads, and most keys: an API isolate has 128 MB in all. */
export const TOOL_STATE_PAGE_BYTES = 1_000_000
const TOOL_STATE_PAGE_KEYS = 500
/** Rows an owner keeps, tombstones included: keys deleted and not made again count until then. */
const TOOL_STATE_ROWS_MAX = TOOL_STATE_KEYS_MAX * 5

/**
 * One page of an owner's live keys, in key order, after `after`: as many as fit in `bytes` of
 * values (at least one), decided in one statement, so what it measures is what it returns (two
 * reads could see another writer's larger values in between).
 */
async function statePage(
  scope: Scope,
  toolId: string,
  owner: string,
  options: { prefix?: string; after?: string; bytes: number },
) {
  const found = await prisma.$queryRaw<
    {
      key: string
      value: unknown
      version: number
      updatedAt: Date
      deletedAt: Date | null
      total: bigint
    }[]
  >`
    WITH page AS (
      SELECT "key", "value", "version", "updatedAt", "deletedAt",
        octet_length("value"::text) AS "size"
      FROM "ToolState"
      WHERE "workspaceId" = ${scope.workspaceId} AND "toolId" = ${toolId} AND "owner" = ${owner}
        AND "deletedAt" IS NULL
        AND starts_with("key", ${options.prefix ?? ''})
        AND "key" COLLATE "C" > ${options.after ?? ''}
      ORDER BY "key" COLLATE "C"
      LIMIT ${TOOL_STATE_PAGE_KEYS + 1}
    ), summed AS (
      SELECT *,
        row_number() OVER (ORDER BY "key" COLLATE "C") AS "n",
        sum("size") OVER (ORDER BY "key" COLLATE "C") AS "running",
        count(*) OVER () AS "total"
      FROM page
    )
    SELECT "key", "value", "version", "updatedAt", "deletedAt", "total" FROM summed
    WHERE "n" <= ${TOOL_STATE_PAGE_KEYS} AND ("n" = 1 OR "running" <= ${options.bytes})
    ORDER BY "key" COLLATE "C"`
  const total = Number(found[0]?.total ?? 0)
  const rows = found.map(({ total: _, ...row }) => row)
  return { rows, next: rows.length < total ? rows.at(-1)?.key : undefined }
}

/** Read or write a tool's state. A viewer reads the shared keys and keeps their own, as people do. */
export async function toolState(
  db: ScopedDb,
  scope: WorkspaceScope,
  request: ToolStateRequest,
): Promise<ToolStateEntry | { entries: ToolStateEntry[]; next?: string } | null> {
  const tool = await toolAt(db, scope, request.path, request.id)
  const owner = ownerOf(request.shared, scope.memberId)
  const where = { toolId: tool.entry.id, owner }
  const current = async (key: string) => {
    const row = await db.toolState.findFirst({ where: { ...where, key } })
    return row ? entryOf(row) : none(key)
  }
  if (request.op === 'get') return current(request.key)
  if (request.op === 'list') {
    const page = await statePage(scope, tool.entry.id, owner, {
      ...(request.prefix ? { prefix: request.prefix } : {}),
      ...(request.after ? { after: request.after } : {}),
      bytes: TOOL_STATE_PAGE_BYTES,
    })
    return { entries: page.rows.map(entryOf), ...(page.next ? { next: page.next } : {}) }
  }
  if (request.shared && scope.role === 'viewer')
    throw new HTTPException(403, { message: 'Viewers cannot change what everyone sees' })
  const by = { updatedByMemberId: scope.memberId }
  if (request.op === 'delete') {
    // A tombstone: the key's row stays, one version on, so a write over an older version fails.
    const gone = await db.toolState.updateMany({
      where: {
        ...where,
        key: request.key,
        deletedAt: null,
        ...(request.version !== undefined ? { version: request.version } : {}),
      },
      data: { deletedAt: new Date(), version: { increment: 1 }, ...by },
    })
    if (gone.count === 0 && request.version !== undefined)
      throw conflict(await current(request.key))
    return null
  }
  // set
  const value = (request.value ?? null) as Prisma.InputJsonValue
  if (JSON.stringify(value).length > TOOL_STATE_VALUE_MAX)
    throw new HTTPException(413, {
      message: `A value takes at most ${TOOL_STATE_VALUE_MAX} characters of JSON`,
    })
  const write = { value, version: { increment: 1 }, deletedAt: null, ...by }
  const room = async () => {
    const [live, rows] = await Promise.all([
      db.toolState.count({ where: { ...where, deletedAt: null } }),
      db.toolState.count({ where }),
    ])
    if (live >= TOOL_STATE_KEYS_MAX || rows >= TOOL_STATE_ROWS_MAX)
      throw new HTTPException(413, {
        message: `An app keeps at most ${TOOL_STATE_KEYS_MAX} keys for each person, and as many shared`,
      })
  }
  const create = async () => {
    await room()
    return db.toolState.create({
      data: { ...inWorkspace(scope), toolId: tool.entry.id, owner, key: request.key, value, ...by },
    })
  }
  if (request.version === 0) {
    // Only a key that never was: a deleted one has a version of its own.
    try {
      return entryOf(await create())
    } catch (error) {
      if (isUnique(error)) throw conflict(await current(request.key))
      throw error
    }
  }
  if (request.version !== undefined) {
    // Decided as it applies: only over the version the tool read.
    if (request.version > 0) {
      const tomb = await db.toolState.findFirst({
        where: { ...where, key: request.key, deletedAt: { not: null } },
        select: { id: true },
      })
      if (tomb) await room()
    }
    const updated = await db.toolState.updateMany({
      where: { ...where, key: request.key, version: request.version },
      data: write,
    })
    if (updated.count === 0) throw conflict(await current(request.key))
    return current(request.key)
  }
  // Whatever is there: over it (a tombstone made live again), or new.
  const existing = await db.toolState.findFirst({
    where: { ...where, key: request.key },
    select: { deletedAt: true },
  })
  if (existing?.deletedAt) await room()
  const over = await db.toolState.updateMany({ where: { ...where, key: request.key }, data: write })
  if (over.count > 0) return current(request.key)
  try {
    return entryOf(await create())
  } catch (error) {
    // Made meanwhile: write over it.
    if (!isUnique(error)) throw error
    await db.toolState.updateMany({ where: { ...where, key: request.key }, data: write })
    return current(request.key)
  }
}

/**
 * A tool's state as its thread's teammate reads it: the shared keys, and one member's own, as many
 * as fit in a budget (`truncated` when some did not: the tool shows the rest).
 */
export async function toolStateFor(
  db: ScopedDb,
  scope: Scope,
  path: string,
  memberId: string | null,
) {
  const tool = await toolAt(db, scope, path)
  const owners = ['shared', ...(memberId ? [memberId] : [])]
  const bytes = Math.floor(TOOL_STATE_PAGE_BYTES / owners.length)
  const pages = await Promise.all(
    owners.map((owner) => statePage(scope, tool.entry.id, owner, { bytes })),
  )
  const of = (i: number) => Object.fromEntries(pages[i]!.rows.map((r) => [r.key, r.value]))
  return {
    folder: tool.folder,
    shared: of(0),
    ...(memberId ? { own: of(1) } : {}),
    ...(pages.some((p) => p.next) ? { truncated: true } : {}),
  }
}

// ---------------------------------------------------------------------------
// Library files a tool reads
// ---------------------------------------------------------------------------

/** Most files one listing returns. */
const FILES_MAX = 1000

/** The files of a folder the tool declares, with where its page loads each from. */
export async function toolFiles(
  db: ScopedDb,
  scope: WorkspaceScope,
  input: { path: string; id?: string; folder: string },
  /** Where its page loads a file from: under the app's signed address, else under its public link's. */
  urlOf?: (path: string) => string,
  /** Through a public link: the app as it was checked to be as shared, whose reads it keeps to. */
  snapshot?: Tool,
): Promise<ToolFile[]> {
  const tool = snapshot ?? (await toolAt(db, scope, input.path, input.id))
  const folder = input.folder.replace(/\/+$/, '')
  if (!readable(tool, folder))
    throw new HTTPException(403, {
      message: `The app reads ${folder} only once its ${TOOL_MANIFEST} lists it in "reads"`,
    })
  const rows = await db.document.findMany({
    where: { kind: 'library', deletedAt: null, path: { startsWith: `${folder}/` } },
    orderBy: { path: 'asc' },
    take: FILES_MAX,
    select: { path: true, contentType: true, size: true, updatedAt: true },
  })
  const { token } = toolToken(scope, tool.folder, Date.now(), tool.entry.id)
  const url =
    urlOf ??
    ((path: string) => `${env.DESIGN_URL}/t/${token}/${TOOL_LIBRARY_PREFIX}/${encodePath(path)}`)
  return rows.map((r) => ({
    path: r.path,
    name: r.path.split('/').pop()!,
    contentType: r.contentType,
    size: r.size,
    updatedAt: r.updatedAt.toISOString(),
    url: url(r.path),
  }))
}

// ---------------------------------------------------------------------------
// Calling an App
// ---------------------------------------------------------------------------

/** Calls one member makes through tools, a minute: enough for a dashboard, not for a loop. */
const calls = rateLimit(120, 60_000)

/** An attached account a viewer may call now, with its App's state; throws why not. */
export async function callableAccount(
  db: ScopedDb,
  scope: WorkspaceScope,
  tool: Tool,
  connectionId: string,
) {
  const attached = await db.toolAccount.findFirst({
    where: { toolId: tool.entry.id, connectionId },
    include: {
      connection: {
        select: {
          ...ACCOUNT_SELECT,
          appId: true,
          vaultSecretId: true,
          mcpUrl: true,
          settings: true,
          updatedAt: true,
          app: { select: { name: true, mcp: true, disabledTools: true, updatedAt: true } },
        },
      },
    },
  })
  if (!attached || attached.connection.status === 'removed')
    throw new HTTPException(404, { message: 'That account is not attached to this app' })
  const connection = attached.connection
  if (!usableBy(connection, scope.memberId))
    throw new HTTPException(403, {
      message: `${connection.externalAccount ?? connection.label} is a personal account: only its owner's calls use it`,
    })
  if (attached.codeHash !== tool.codeHash)
    throw new HTTPException(409, {
      message: 'The app changed since this account was attached: allow it again to use it',
      res: Response.json(
        {
          error: 'The app changed since this account was attached: allow it again to use it',
          code: 'tool_changed',
        },
        { status: 409 },
      ),
    })
  if (connection.status !== 'active')
    throw new HTTPException(409, {
      message: `The sign-in of ${connection.externalAccount ?? connection.label} expired: its owner reconnects it in Connected apps`,
    })
  return { attached, connection }
}

/** The operations of an attached account the tool may call: reads, and writes when attached so. */
export async function toolOperations(
  db: ScopedDb,
  scope: WorkspaceScope,
  input: { path: string; id?: string; connectionId: string },
): Promise<ToolOperation[]> {
  const tool = await toolAt(db, scope, input.path, input.id)
  const { attached, connection } = await callableAccount(db, scope, tool, input.connectionId)
  if (connectors[connection.kind]?.auth === 'brigade') return []
  const operations = await grantOperations(db, scope, connection, attached.access)
  const needs = needsOf(tool.manifest, connection)
  return (
    operations
      .filter((o) => !('filesField' in o && o.filesField))
      // Only those its app.json declares, when it lists them.
      .filter((o) => declaresOperation(needs, o.name))
      .map((o) => ({
        name: o.name,
        description: o.description,
        write: o.write,
        inputSchema: o.inputSchema,
      }))
  )
}

/** An App's operation by name, as connector-calls finds it; undefined when it has none. */
async function operationOf(
  db: ScopedDb,
  scope: Scope,
  connection: Parameters<typeof mcpOperation>[2],
  name: string,
): Promise<Operation | undefined> {
  if (isMcp(connection.kind))
    return mcpOperation(db, scope, connection, name).catch(() => undefined)
  return connectors[connection.kind]?.operations[name] as Operation | undefined
}

/** A write through an app's public link: never, whatever was picked or attached. */
export const readOnly = (what: string) => {
  const message = `${what} changes things: an app's public link only reads`
  return new HTTPException(403, {
    message,
    res: Response.json({ error: message, code: 'read_only' }, { status: 403 }),
  })
}

/** Files go to an App only from a thread. */
const noFiles = () => Promise.reject(new Error('Files are not available to apps'))

/**
 * Call an attached account's operation for the member viewing a tool. A write needs the account
 * attached with read_write and the person's confirmation in the dashboard (`confirmed`).
 */
export async function callToolOperation(
  db: ScopedDb,
  scope: WorkspaceScope,
  input: ToolCall,
  /**
   * For an app's public link (src/public-tools.ts), as its sharer: reads only, whatever the
   * attachment allows, and within the link's own limits rather than the member's.
   */
  options: {
    readOnly?: boolean
    /** The app's code it must still be (codeHashOf), as the link checked it: else refused. */
    revision?: string
  } = {},
): Promise<ToolCallResult> {
  if (scope.role === 'viewer')
    throw new HTTPException(403, { message: 'Viewers cannot use the connected apps of apps' })
  if (!options.readOnly && !calls.take(scope.memberId))
    throw new HTTPException(429, { message: 'Too many calls from apps: wait a minute' })
  const tool = await toolAt(db, scope, input.path, input.id)
  if (options.revision !== undefined && tool.codeHash !== options.revision)
    throw new HTTPException(409, {
      message: 'The app changed since it was shared: its calls wait until a member shares it again',
      res: Response.json(
        {
          error:
            'The app changed since it was shared: its calls wait until a member shares it again',
          code: 'tool_changed',
        },
        { status: 409 },
      ),
    })
  const { attached, connection } = await callableAccount(db, scope, tool, input.connectionId)
  if (connectors[connection.kind]?.auth === 'brigade')
    throw new HTTPException(400, { message: `${appName(connection)} is not available to apps` })
  // Its app.json lists the operations it calls: none other, whatever its code asks. The list is
  // in the hashed files, so a save that widens it waits to be allowed again (callableAccount).
  if (!declaresOperation(needsOf(tool.manifest, connection), input.operation))
    throw new HTTPException(403, {
      message: `The app does not declare ${input.operation} in its ${TOOL_MANIFEST}`,
      res: Response.json(
        {
          error: `The app does not declare ${input.operation} in its ${TOOL_MANIFEST}`,
          code: 'not_declared',
        },
        { status: 403 },
      ),
    })
  if (connection.app.disabledTools.includes(input.operation))
    throw new HTTPException(403, { message: `${input.operation} is turned off for this App` })
  const operation = await operationOf(db, scope, connection, input.operation)
  if (!operation)
    throw new HTTPException(404, {
      message: `${appName(connection)} has no operation ${input.operation}`,
    })
  if (operation.files)
    throw new HTTPException(400, { message: `${input.operation} sends files: not from an app` })
  if (operation.write && options.readOnly) throw readOnly(input.operation)
  if (operation.write && attached.access !== 'read_write')
    throw new HTTPException(403, {
      message: `${input.operation} changes things: the account is attached to read only`,
    })
  if (operation.write && !input.confirmed)
    throw new HTTPException(428, { message: 'A person confirms each write first' })
  const parsed = operation.input.safeParse(input.input ?? {})
  if (!parsed.success)
    throw new HTTPException(400, {
      message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    })
  const fetch = await authorisedFetch(db, scope, connection)
  const callId = `tool-${crypto.randomUUID()}`
  const ctx: ConnectorContext = {
    fetch,
    callId,
    keepFile: noFiles,
    openFile: noFiles,
    settings: connection.settings,
    exclusive: leases(scope, connection.id, callId),
    // Gmail reads what Brigade keeps of its mailbox: its workspace and account.
    ...(connection.kind === 'gmail' ? { scope, connectionId: connection.id } : {}),
  }
  if (operation.check) {
    const refused = await operation.check(ctx, parsed.data).catch((e: unknown) => String(e))
    if (refused) return { ok: false, error: refused }
  }
  let target = ''
  try {
    target = operation.target(parsed.data)
  } catch {
    // Only for the audit.
  }
  try {
    const output = await operation.run(ctx, parsed.data)
    if (operation.write)
      await audit({
        ...scope,
        actor: { type: 'member', id: scope.memberId },
        action: 'tool.app_write',
        target: { type: 'document', id: tool.entry.id },
        data: {
          folder: tool.folder,
          connectionId: connection.id,
          operation: input.operation,
          target,
        },
      })
    // What the App answered, as JSON: anything else is not the page's to see.
    return { ok: true, output: JSON.parse(JSON.stringify(output ?? null)) as unknown }
  } catch (error) {
    return { ok: false, error: redact(error instanceof Error ? error.message : String(error)) }
  }
}

/** A query an app cannot run: by name, with its code. */
export const queryRefused = (status: 400 | 403 | 404, message: string, code: string) =>
  new HTTPException(status, { message, res: Response.json({ error: message, code }, { status }) })

/**
 * Runs one of an app's named queries (docs/apps.md, Queries) for the member viewing it: its
 * operation and input as its app.json writes them, the page giving only values for its typed
 * parameters. With the first attached account whose App the query is of (or the one named). A
 * query reads: a write goes through `apps.call`, which a person confirms.
 */
export async function queryTool(
  db: ScopedDb,
  scope: WorkspaceScope,
  input: ToolQuery,
): Promise<ToolCallResult> {
  if (scope.role === 'viewer')
    throw new HTTPException(403, { message: 'Viewers cannot use the connected apps of apps' })
  const tool = await toolAt(db, scope, input.path, input.id)
  const attached = await db.toolAccount.findMany({
    where: {
      toolId: tool.entry.id,
      connection: { status: { not: 'removed' } },
      ...(input.connectionId && { connectionId: input.connectionId }),
    },
    include: { connection: { select: ACCOUNT_SELECT } },
    orderBy: { createdAt: 'asc' },
  })
  const found = attached
    .map((a) => ({ a, query: queryOf(needsOf(tool.manifest, a.connection), input.name) }))
    .find((f) => f.query)
  if (!found)
    throw queryRefused(404, `The app's ${TOOL_MANIFEST} has no query ${input.name}`, 'no_query')
  const filled = fillQuery(found.query!.input, input.params)
  if (!filled.ok) throw queryRefused(400, filled.error, 'bad_params')
  if (!calls.take(scope.memberId))
    throw new HTTPException(429, { message: 'Too many calls from apps: wait a minute' })
  return callToolOperation(
    db,
    scope,
    {
      path: input.path,
      id: input.id,
      connectionId: found.a.connectionId,
      operation: found.query!.operation,
      input: filled.input,
    },
    // Reads only, counted above.
    { readOnly: true, revision: tool.codeHash },
  )
}

// ---------------------------------------------------------------------------
// Serving a tool on the sandbox origin
// ---------------------------------------------------------------------------

/**
 * What a tool page may do: what a design's may (src/designs.ts), and call the public APIs its
 * manifest lists. Its calls to Apps go through the dashboard, never from here. Its scripts come
 * only from its own folder under this address (`scripts`), or are written in its pages: the code
 * that runs is the files whose hash an attached account was allowed with (codeHashOf). No script
 * from a CDN, which can change without the tool changing; no eval, no script made from data.
 * Stylesheets, fonts and images still load from anywhere.
 */
export const toolCsp = (hosts: readonly string[] = [], scripts = "'none'") =>
  [
    'sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads',
    "default-src 'self' https: data: blob: 'unsafe-inline'",
    `script-src ${scripts} 'unsafe-inline'`,
    `connect-src 'self' data: blob: ${[...STATIC_HOSTS, ...hosts].join(' ')}`,
    "form-action 'none'",
    `frame-ancestors ${[...env.WEB_URL, ...env.SANDBOX_FRAME_ANCESTORS].join(' ')}`,
  ].join('; ')

const MEDIA = /^(audio|video)\//

/**
 * Types a browser runs as code (a script, a module, a worker, WebAssembly): a library file a tool
 * reads is never one of them, since it can change without the tool changing.
 */
const RUNNABLE = /javascript|ecmascript|wasm|jscript|livescript/i

/** A library file a tool reads: as the library serves it, never as a page that runs script. */
async function serveLibraryFile(
  c: Context,
  scope: Scope,
  row: Served,
  /** Through a public link: never kept by a browser, never by a signed address it could reuse. */
  shared = false,
) {
  const key = fileKey(scope, row)
  const disposition = `inline; filename*=UTF-8''${encodeURIComponent(row.path.split('/').pop()!)}`
  // Video and large files from the bucket's own address, which answers a player's ranges. Not
  // through a public link: a signed address would still work for a while once the link is off, so
  // those go through here (serveObject answers ranges too), checked at each request.
  if (!shared && directUploads && (MEDIA.test(row.contentType) || row.size > LIBRARY_READ_MAX)) {
    const signed = await presignGet(key, { contentType: row.contentType, disposition })
    c.header('cache-control', `private, max-age=${Math.max(0, signed.seconds - 60)}`)
    return c.redirect(signed.url, 302)
  }
  return serveObject(c, key, {
    // With nosniff, a browser refuses to run text/plain as a script.
    'content-type': RUNNABLE.test(row.contentType) ? 'text/plain; charset=utf-8' : row.contentType,
    'content-disposition': disposition,
    // An HTML or SVG file here is shown, never run.
    'content-security-policy': 'sandbox',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'access-control-allow-origin': '*',
    'cache-control': shared ? 'no-store' : 'private, max-age=60',
  })
}

/**
 * Where a tool page's scripts may come from: its own address, by path. A CSP path ending in `/`
 * matches everything under it, `_library/` too, whose files are never served as scripts.
 */
const toolScripts = (token: string) => `${env.DESIGN_URL}/t/${token}/`

/**
 * Where a tool page loads modern-screenshot from, under its own address (its scripts may come
 * only from there), once a person picked an element in it: never a file of the tool's.
 */
const TOOL_SCREENSHOT = '__brigade/screenshot.mjs'

/**
 * A tool's files under `/t/<token>/`, the library files it reads under `_library/`, and the
 * module that draws an element picked in it (TOOL_SCREENSHOT).
 */
export const toolPages = new Hono().get('/:token/*', async (c) => {
  if (separateHost && c.req.header('host') !== designHost) return c.text('Not found', 404)
  const token = c.req.param('token')
  const claim = readToolToken(token)
  if (!claim) return c.text('This link has expired. Open the app again.', 410)
  const rest = askedFile(c.req.path, `/t/${c.req.param('token')}/`)
  if (!rest) return c.text('Not found', 404)
  return serveToolFile(c, {
    scope: { organizationId: claim.o, workspaceId: claim.w },
    folder: claim.p,
    ...(claim.i && { entryId: claim.i }),
    rest,
    base: toolScripts(token),
    key: bridgeKey(token),
    select: true,
  })
})

/**
 * A file of an app under its address (`base`, ending in `/`): its own files, the library files it
 * reads under `_library/`, and with `select`, the module that draws an element picked in it. Its
 * pages get the bridge with `key`. Under its signed address (`/t/`, above), or its public link's
 * (`/s/`, src/public-tools.ts), which has no select mode.
 */
export async function serveToolFile(
  c: Context,
  input: {
    scope: Scope
    folder: string
    /** The app's index.html it is for: another app at its folder is never served. */
    entryId?: string
    rest: string[]
    base: string
    key: string
    select: boolean
    /**
     * Through a public link (src/public-tools.ts): the app as it was checked to be as shared. Its
     * own files and its manifest come from it, never read again, so what is served and which
     * folders it reads are those the sharer chose, and nothing is kept by a browser.
     */
    snapshot?: Tool
  },
) {
  const { scope, folder, rest, snapshot } = input
  const db = scoped(scope)
  // What it serves, read in one query: the app's entry (checked), its manifest and the file asked
  // for, when it is the app's own (under _library/ too). Made for one app, the address serves
  // nothing once another is at its folder (it moved, the folder reused), not even when that
  // happens while this page is asked for. Only those rows, without their search text: a page
  // loads many assets at once.
  const library = rest[0] === TOOL_LIBRARY_PREFIX && rest.length > 1
  const asked = library ? rest.slice(1).join('/') : [folder, ...rest].join('/')
  const own = asked.startsWith(`${folder}/`)
  const rows: Served[] = snapshot
    ? snapshot.rows
    : await db.document.findMany({
        where: {
          kind: 'library',
          deletedAt: null,
          path: {
            in: [`${folder}/${TOOL_ENTRY}`, toolManifestPath(folder), ...(own ? [asked] : [])],
          },
        },
        omit: { text: true },
      })
  const rowAt = (path: string) => rows.find((r) => r.path === path)
  if (input.entryId && rowAt(`${folder}/${TOOL_ENTRY}`)?.id !== input.entryId)
    return c.text('This app moved. Open it again.', 410)
  const manifest = snapshot
    ? snapshot.manifest
    : await readManifest(scope, rowAt(toolManifestPath(folder)))
  if (library) {
    if (!readable({ folder, manifest }, asked)) return c.text('Not found', 404)
    // Its own folder's from the read above; another folder it reads, on its own.
    const row = own ? rowAt(asked) : await libraryRow(db, asked)
    return row ? serveLibraryFile(c, scope, row, !!snapshot) : c.text('Not found', 404)
  }
  if (input.select && rest.join('/') === TOOL_SCREENSHOT)
    return c.body(SCREENSHOT_MODULE, 200, {
      'content-type': 'text/javascript; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      // Imported by a sandboxed page, whose origin is opaque: a cross-origin request.
      'access-control-allow-origin': '*',
      'cache-control': 'private, max-age=3600',
    })
  const row = rowAt(asked)
  if (!row) return c.text('Not found', 404)
  const html = row.contentType === 'text/html'
  const headers = {
    'content-type': row.contentType.startsWith('text/')
      ? `${row.contentType}; charset=utf-8`
      : row.contentType,
    // Scripts from the tool's own files only: not the _library files beside them under this address.
    'content-security-policy': toolCsp(manifest?.hosts, input.base),
    'x-content-type-options': 'nosniff',
    // The address carries the token: never sent on to the sites a tool loads from.
    'referrer-policy': 'no-referrer',
    // A sandboxed page's origin is opaque: its module scripts and fonts are cross-origin requests.
    'access-control-allow-origin': '*',
    'cache-control': html || snapshot ? 'no-store' : 'private, max-age=60',
    'x-robots-tag': 'noindex, nofollow',
  }
  if (!html) return serveObject(c, fileKey(scope, row), headers)
  const page = addToHead(
    new TextDecoder().decode(await readLibraryFile(scope, row)),
    // The bridge, then picking elements for the panel's select mode (contracts' element-select.ts).
    toolBridgeScript(input.key) +
      (input.select
        ? `<script data-brigade-select>${elementSelectScript(`${input.base}${TOOL_SCREENSHOT}`)}</script>`
        : ''),
    { first: true },
  )
  return c.body(new TextEncoder().encode(page), 200, headers)
}
