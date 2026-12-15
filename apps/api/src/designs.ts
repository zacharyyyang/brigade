// Design systems, and designs shown in the dashboard. A design is a library
// folder whose page runs the teammate's script, so it is served only from
// DESIGN_URL, another site than the dashboard and the API, with no cookies:
// under a short-lived signed address, as a sandboxed document.
import { mayWrite } from './account-sharing.js'
import type { Role } from './scope.js'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  DESIGN_ENTRY,
  DESIGN_KNOBS,
  DESIGN_MANIFEST,
  DESIGN_SYSTEM_README,
  DESIGN_THUMBNAIL,
  Choices,
  DesignBoard,
  designBoards,
  designFolderOf,
  DesignKnobs,
  designOptionsOf,
  DesignManifest,
  designName,
  addToHead,
  knobsStyle,
  OFFER_CHOICES_TOOL,
  pickedDesignPath,
  type DesignEdit,
  type DesignEditResult,
  type DesignPersonEdit,
  type DesignSystem,
  type DesignView,
  type DesignOption,
  type DesignWhere,
  type SaveDesignThumbnail,
  type SaveBoards,
  type SaveKnobs,
  type SaveDesignSystem,
  type TeammateDesignSystem,
  type ThreadDesignSystem,
} from '@brigade/contracts'
import { zipSync } from 'fflate'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { z } from 'zod'
import { audit, type Actor } from './audit.js'
import { directUploads, readHead } from './bucket.js'
import { serveObject } from './serve-object.js'
import { env } from './config.js'
import { scoped, type Scope, type ScopedDb } from './db.js'
import { bridgeScript } from './design-bridge.js'
import { annotate, applyEdits, EditError } from './design-source.js'
import { actorNames, trashLibraryFile } from './library-history.js'
import { fileKey } from './library-objects.js'
import { readLibraryFile, saveLibraryFile, StaleMemory } from './library.js'
import { sharedRow, shareKind } from './library-shares.js'
import { discardUpload, readyUpload, uploadBytesKey } from './uploads.js'

type Row = Awaited<ReturnType<ScopedDb['designSystem']['findFirstOrThrow']>>

export const toDesignSystem = (row: Row): DesignSystem => ({
  id: row.id,
  name: row.name,
  description: row.description,
  path: row.path,
  isDefault: row.isDefault,
  folders: row.folders,
  repositories: row.repositories,
  teammateIds: row.teammateIds,
  projectIds: row.projectIds,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
})

export const listDesignSystems = (db: ScopedDb) =>
  db.designSystem.findMany({ orderBy: { name: 'asc' } })

/** Create one, or change the one with `id`. Making it the default unsets the last one. */
export async function saveDesignSystem(
  db: ScopedDb,
  scope: Scope,
  actor: Actor,
  input: z.output<typeof SaveDesignSystem>,
  id?: string,
) {
  if (id && !(await db.designSystem.findFirst({ where: { id } })))
    throw new HTTPException(404, { message: 'Design system not found' })
  const clash = await db.designSystem.findFirst({
    where: { name: { equals: input.name, mode: 'insensitive' }, ...(id ? { NOT: { id } } : {}) },
  })
  if (clash) throw new HTTPException(409, { message: 'A design system already has that name' })
  const teammates = await db.teammate.findMany({
    where: { id: { in: input.teammateIds }, archivedAt: null },
    select: { id: true },
  })
  const projects = await db.project.findMany({
    where: { id: { in: input.projectIds } },
    select: { id: true },
  })
  const data = {
    ...input,
    folders: [...new Set(input.folders)],
    repositories: [...new Set(input.repositories)],
    teammateIds: teammates.map((t) => t.id),
    projectIds: projects.map((p) => p.id),
  }
  if (data.isDefault)
    await db.designSystem.updateMany({
      where: { isDefault: true, ...(id ? { NOT: { id } } : {}) },
      data: { isDefault: false },
    })
  const row = id
    ? await db.designSystem.update({ where: { id }, data })
    : await db.designSystem.create({ data: data as never })
  await audit({
    ...scope,
    actor,
    action: id ? 'design_system.updated' : 'design_system.created',
    target: { type: 'design_system', id: row.id },
    data: { name: row.name, path: row.path },
  })
  return row
}

/**
 * A teammate registers the design system it saved, or changes the one with that
 * name: it needs to save to its folder (the old one too, when it moves). What it
 * leaves out keeps its value; a new one is the default when there is none yet.
 */
export async function saveTeammateDesignSystem(
  db: ScopedDb,
  scope: Scope,
  teammateId: string,
  input: TeammateDesignSystem,
  mayWrite: (path: string) => boolean,
) {
  const path = input.path.replace(/\/+$/, '')
  if (designFolderOf(path))
    throw new HTTPException(400, {
      message: `A design system is a plain folder, not a design: put its preview design inside it`,
    })
  if (!mayWrite(path))
    throw new HTTPException(403, { message: `You may not save to ${path} in the library` })
  const readme = await db.document.findFirst({
    where: { kind: 'library', path: `${path}/${DESIGN_SYSTEM_README}`, deletedAt: null },
    select: { id: true },
  })
  if (!readme)
    throw new HTTPException(400, {
      message: `Save the folder first: ${path}/${DESIGN_SYSTEM_README} is not in the library`,
    })
  const existing = await db.designSystem.findFirst({
    where: { name: { equals: input.name, mode: 'insensitive' } },
  })
  if (existing && !mayWrite(existing.path))
    throw new HTTPException(403, {
      message: `The design system ${existing.name} is in ${existing.path}, where you may not save`,
    })
  const first = !existing && (await db.designSystem.count()) === 0
  const row = await saveDesignSystem(
    db,
    scope,
    { type: 'teammate', id: teammateId },
    {
      name: input.name,
      path,
      description: input.description ?? existing?.description ?? '',
      isDefault: input.isDefault ?? existing?.isDefault ?? first,
      folders: input.folders ?? existing?.folders ?? [],
      repositories: input.repositories ?? existing?.repositories ?? [],
      teammateIds: existing?.teammateIds ?? [],
      projectIds: existing?.projectIds ?? [],
    },
    existing?.id,
  )
  return { row, created: !existing }
}

export async function deleteDesignSystem(db: ScopedDb, scope: Scope, actor: Actor, id: string) {
  const row = await db.designSystem.findFirst({ where: { id } })
  if (!row) throw new HTTPException(404, { message: 'Design system not found' })
  await db.designSystem.delete({ where: { id } })
  await audit({
    ...scope,
    actor,
    action: 'design_system.deleted',
    target: { type: 'design_system', id },
    data: { name: row.name, path: row.path },
  })
}

/** The design systems as a thread's teammate sees them. The library folder stays theirs to read. */
export async function threadDesignSystems(
  db: ScopedDb,
  teammateId: string,
  projectId: string | null = null,
): Promise<ThreadDesignSystem[]> {
  const rows = await listDesignSystems(db)
  return rows.map((r) => ({
    name: r.name,
    description: r.description,
    path: r.path,
    folders: r.folders,
    repositories: r.repositories,
    teammate: r.teammateIds.includes(teammateId),
    project: !!projectId && r.projectIds.includes(projectId),
    isDefault: r.isDefault,
  }))
}

// ---------------------------------------------------------------------------
// Viewing a design
// ---------------------------------------------------------------------------

/** How long a design's address works. Reopening the design gets a new one. */
const VIEW_SECONDS = 4 * 60 * 60

/** `n`: a nonce, so each view has its own address and its pages' files are fetched anew. */
type ViewClaim = { o: string; w: string; p: string; e: number; n?: string }

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url')
const sign = (payload: string) =>
  b64url(createHmac('sha256', `design-view:${env.BETTER_AUTH_SECRET}`).update(payload).digest())

/**
 * A design's address for one view. Never the same twice, even within a second: a canvas that
 * reloads a page after its styles or images changed gets their new versions, not the ones the
 * browser cached under the last address.
 */
export function viewToken(scope: Pick<Scope, 'organizationId' | 'workspaceId'>, folder: string) {
  const claim: ViewClaim = {
    o: scope.organizationId,
    w: scope.workspaceId,
    p: folder,
    e: Math.floor(Date.now() / 1000) + VIEW_SECONDS,
    n: randomBytes(6).toString('base64url'),
  }
  const payload = b64url(JSON.stringify(claim))
  return { token: `${payload}.${sign(payload)}`, expiresAt: new Date(claim.e * 1000) }
}

function readViewToken(token: string): ViewClaim | null {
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

const libraryRow = (db: ScopedDb, path: string) =>
  db.document.findFirst({ where: { kind: 'library', deletedAt: null, path } })

/** A JSON file of the library, parsed by `schema`; null when missing or unreadable. */
async function readJson<T>(
  scope: Scope,
  row: { id: string; objectKey: string | null; size: number } | null,
  schema: { safeParse: (v: unknown) => { data?: T } },
) {
  if (!row) return null
  try {
    const text = new TextDecoder().decode(await readLibraryFile(scope, row))
    return schema.safeParse(JSON.parse(text)).data ?? null
  } catch {
    // Not JSON: the design still shows.
    return null
  }
}

/** A design's files: every library file in its folder. */
const designRows = (db: ScopedDb, folder: string) =>
  db.document.findMany({
    where: { kind: 'library', deletedAt: null, path: { startsWith: `${folder}/` } },
    orderBy: { path: 'asc' },
  })

/**
 * What the pages of a design load besides themselves (styles, scripts, images), as one digest:
 * it changes when one of those does, so a canvas showing the design loads its pages again.
 */
export function designAssets(
  folder: string,
  rows: { path: string; sha256: string; contentType: string }[],
) {
  const own = new Set(
    [DESIGN_MANIFEST, DESIGN_KNOBS, DESIGN_THUMBNAIL].map((n) => `${folder}/${n}`),
  )
  const lines = rows
    .filter((r) => r.contentType !== 'text/html' && !own.has(r.path))
    .map((r) => `${r.path}\n${r.sha256}`)
    .sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 32)
}

/**
 * A design's address on the sandbox origin, what it says about itself, and
 * where comments go: the thread that saved it last, when this member may see
 * it. `path` is the folder or a file in it.
 */
export async function openDesignView(
  db: ScopedDb,
  scope: Scope & { memberId: string; role: Role },
  path: string,
): Promise<DesignView> {
  const folder = designFolderOf(path)
  if (!folder) throw new HTTPException(400, { message: 'That is not in a design folder' })
  const rows = await designRows(db, folder)
  const at = (name: string) => rows.find((r) => r.path === `${folder}/${name}`) ?? null
  const entry = at(DESIGN_ENTRY)
  if (!entry) throw new HTTPException(404, { message: `The design has no ${DESIGN_ENTRY} yet` })
  const [rawManifest, knobs] = await Promise.all([
    readJson(scope, at(DESIGN_MANIFEST), { safeParse: (v: unknown) => ({ data: v }) }),
    readJson(scope, at(DESIGN_KNOBS), DesignKnobs),
  ])
  const manifest = DesignManifest.safeParse(rawManifest ?? undefined).data ?? null
  // The latest save from a thread, and the latest by a teammate.
  const latest = [...rows].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
  const sessionId = latest.find((r) => r.updatedInSessionId)?.updatedInSessionId
  const teammateId = latest.find((r) => r.updatedByType === 'teammate')?.updatedById
  const [session, teammate, projects] = await Promise.all([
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
    db.project.findMany({
      where: { archivedAt: null, folder: { not: null } },
      select: { id: true, folder: true },
    }),
  ])
  // The project whose folder holds the design, the deepest one when folders nest.
  const project = projects
    .filter((p) => folder.startsWith(`${p.folder!.replace(/\/+$/, '')}/`))
    .sort((a, b) => b.folder!.length - a.folder!.length)[0]
  const { token, expiresAt } = viewToken(scope, folder)
  return {
    url: `${env.DESIGN_URL}/v/${token}/${DESIGN_ENTRY}`,
    manifest,
    knobs: knobs?.knobs ?? [],
    entryId: entry.id,
    files: Object.fromEntries(
      rows
        .filter((r) => r.contentType === 'text/html')
        .map((r) => [r.path.slice(folder.length + 1), r.sha256]),
    ),
    assets: designAssets(folder, rows),
    thread: session
      ? {
          id: session.id,
          title: session.title,
          mayPrompt: mayWrite(session, scope),
        }
      : null,
    teammate: teammate ? { id: teammate.id, name: teammate.name } : null,
    projectId: project?.id ?? null,
    manifestSha: at(DESIGN_MANIFEST)?.sha256 ?? null,
    boards: writtenBoards(rawManifest),
    expiresAt: expiresAt.toISOString(),
  }
}

/** A design's boards as written in its `design.json`: those that read as boards, in order. */
const writtenBoards = (raw: unknown): Record<string, unknown>[] =>
  raw && typeof raw === 'object' && Array.isArray((raw as { boards?: unknown }).boards)
    ? ((raw as { boards: unknown[] }).boards.filter(
        (w) => DesignBoard.safeParse(w).success,
      ) as Record<string, unknown>[])
    : []

/**
 * The boards as a person arranged them on the canvas, into `design.json` as a new version of
 * it, each written as given (fields the canvas does not know came with it). Made on the version
 * the canvas had (`base`): when someone saved it since, nothing is written (409). Boards that
 * are copies (a duplicate) get a page of their own, made here: a copy no list was written with
 * goes to the trash before anyone could show it. Then pages no board shows any more, asked for,
 * go to the trash.
 */
export async function saveBoards(
  db: ScopedDb,
  scope: Scope,
  actor: Actor,
  input: z.output<typeof SaveBoards>,
) {
  const folder = designFolderOf(input.path)
  if (!folder) throw new HTTPException(400, { message: 'That is not in a design folder' })
  const rows = await designRows(db, folder)
  const pages = new Set(
    rows.filter((r) => r.path.endsWith('.html')).map((r) => r.path.slice(folder.length + 1)),
  )
  const copies = input.copies ?? []
  if (new Set(copies.map((c) => c.index)).size !== copies.length)
    throw new HTTPException(400, { message: 'One copy per board' })
  for (const c of copies) {
    if (!input.boards[c.index])
      throw new HTTPException(400, { message: `No board at place ${c.index}` })
    if (!pages.has(c.from))
      throw new HTTPException(409, {
        message: `${c.from} is not in the design any more. Reload it and try again.`,
      })
  }
  const copied = new Set(copies.map((c) => c.index))
  const missing = input.boards.find((b, i) => !copied.has(i) && !pages.has(b.file))
  if (missing)
    throw new HTTPException(409, {
      message: `${missing.file} is not in the design any more. Reload it and try again.`,
    })
  const changed = () =>
    new HTTPException(409, {
      message: 'The design changed since it was shown. Its new version shows now: try again.',
    })
  const row = rows.find((r) => r.path === `${folder}/${DESIGN_MANIFEST}`) ?? null
  if ((row?.sha256 ?? null) !== input.base) throw changed()
  let raw: Record<string, unknown> = {}
  if (row) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(await readLibraryFile(scope, row)))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed
    } catch {
      // Unreadable: written anew, with what the canvas showed.
    }
  }
  const boards = input.boards.map((b) => ({ ...b }))
  // The copies' pages, made for this save only: nobody else can name them until it is written.
  const made: string[] = []
  // Past this, the manifest may be written even when the save throws (its commit done, a later
  // step failing): its copies are then kept, since a page left over is harmless and a missing one
  // is not. Before it, or refused at its commit (StaleMemory), nothing shows them.
  let writing = false
  let saved
  try {
    for (const c of copies) {
      const file = await copyPage(db, scope, actor, folder, rows, c.from)
      made.push(file)
      boards[c.index] = { ...boards[c.index]!, file }
    }
    writing = true
    saved = await saveLibraryFile(
      db,
      scope,
      actor,
      {
        path: `${folder}/${DESIGN_MANIFEST}`,
        bytes: new TextEncoder().encode(`${JSON.stringify({ ...raw, boards }, null, 2)}\n`),
        contentType: 'application/json',
      },
      {},
      // Checked again as it commits: a save landing in between wins, this one is refused.
      { expect: input.base ? { sha256: input.base } : { absent: true } },
    )
  } catch (error) {
    // Not written: the copies it made show nowhere, so they go.
    const unwritten = !writing || error instanceof StaleMemory
    for (const file of unwritten ? made : []) {
      const page = await db.document.findFirst({
        where: { kind: 'library', path: `${folder}/${file}`, deletedAt: null },
        select: { id: true },
      })
      if (page)
        await trashLibraryFile(db, scope, actor, page.id).catch((e) =>
          console.warn(`designs: copy ${file} not trashed: ${String(e)}`),
        )
    }
    if (error instanceof StaleMemory) throw changed()
    throw error
  }
  const shown = new Set(boards.map((b) => b.file))
  for (const file of new Set(input.trash ?? [])) {
    if (shown.has(file) || file === DESIGN_ENTRY) continue
    const page = rows.find((r) => r.path === `${folder}/${file}`)
    if (page) await trashLibraryFile(db, scope, actor, page.id)
  }
  return { boards, sha256: saved.sha256 }
}

/**
 * A copy of a page, beside it (`signin-copy.html`, `signin-copy-2.html`): its new name. Made
 * only where no file is, checked as it commits, so two copies made at once never share a name.
 */
async function copyPage(
  db: ScopedDb,
  scope: Scope,
  actor: Actor,
  folder: string,
  rows: { path: string }[],
  from: string,
) {
  const source = await db.document.findFirst({
    where: { kind: 'library', path: `${folder}/${from}`, deletedAt: null },
  })
  if (!source) throw new HTTPException(409, { message: `${from} is not in the design any more` })
  const bytes = await readLibraryFile(scope, source)
  // A page's name is 200 characters at most (DesignFile): a long one is cut to fit its suffix.
  const base = from.slice(0, -'.html'.length)
  const names = new Set(rows.map((r) => r.path.slice(folder.length + 1)))
  for (let n = 1; n <= 100; n++) {
    const suffix = n === 1 ? '-copy.html' : `-copy-${n}.html`
    const file = `${base.slice(0, 200 - suffix.length)}${suffix}`
    if (names.has(file)) continue
    try {
      await saveLibraryFile(
        db,
        scope,
        actor,
        { path: `${folder}/${file}`, bytes, contentType: 'text/html' },
        {},
        { expect: { absent: true } },
      )
      return file
    } catch (error) {
      // Taken meanwhile: the next name.
      if (!(error instanceof StaleMemory)) throw error
      names.add(file)
    }
  }
  throw new HTTPException(409, { message: `Too many copies of ${from}` })
}

/** Save the values chosen in the viewer into `knobs.json`, as a new version of it. */
export async function saveKnobs(
  db: ScopedDb,
  scope: Scope,
  actor: Actor,
  input: z.output<typeof SaveKnobs>,
) {
  const folder = designFolderOf(input.path)
  if (!folder) throw new HTTPException(400, { message: 'That is not in a design folder' })
  const row = await libraryRow(db, `${folder}/${DESIGN_KNOBS}`)
  const knobs = await readJson(scope, row, DesignKnobs)
  if (!row || !knobs)
    throw new HTTPException(404, { message: `The design has no readable ${DESIGN_KNOBS}` })
  const unknown = Object.keys(input.values).filter((v) => !knobs.knobs.some((k) => k.var === v))
  if (unknown.length)
    throw new HTTPException(400, { message: `${DESIGN_KNOBS} has no knob ${unknown.join(', ')}` })
  const next = {
    knobs: knobs.knobs.map((k) =>
      k.var in input.values ? { ...k, value: input.values[k.var]! } : k,
    ),
  }
  await saveLibraryFile(db, scope, actor, {
    path: row.path,
    bytes: new TextEncoder().encode(`${JSON.stringify(next, null, 2)}\n`),
    contentType: 'application/json',
  })
  return next.knobs
}

/**
 * The page as people see it: the knobs' values on top of the design's own. On
 * the canvas (`page`), also its elements numbered and the bridge, first in its
 * head so it sees the page before the page's own scripts run.
 */
async function withKnobs(
  scope: Scope,
  db: ScopedDb,
  folder: string,
  html: string,
  page?: { file: string; sha256: string },
) {
  const knobs = await readJson(
    scope,
    await libraryRow(db, `${folder}/${DESIGN_KNOBS}`),
    DesignKnobs,
  )
  const style = knobs ? knobsStyle(knobs.knobs) : ''
  // The knobs' selector outranks the design's own :root wherever it stands.
  const knobbed = addToHead(html, style ? `<style data-brigade-knobs>${style}</style>` : '')
  return page ? addToHead(annotate(knobbed), bridgeScript(page), { first: true }) : knobbed
}

/** The design's folder as a zip, its page with the knobs' values: to open anywhere. */
export async function designZip(db: ScopedDb, scope: Scope, path: string) {
  const folder = designFolderOf(path)
  if (!folder) throw new HTTPException(400, { message: 'That is not in a design folder' })
  const rows = await designRows(db, folder)
  if (rows.length === 0) throw new HTTPException(404, { message: 'Design not found' })
  const name = designName(folder)
  const files: Record<string, Uint8Array> = {}
  let total = 0
  for (const row of rows) {
    total += row.size
    if (total > ZIP_MAX) throw new HTTPException(413, { message: 'The design is too large to zip' })
    let bytes = await readLibraryFile(scope, row)
    if (row.contentType === 'text/html')
      bytes = new TextEncoder().encode(
        await withKnobs(scope, db, folder, new TextDecoder().decode(bytes)),
      )
    files[`${name}/${row.path.slice(folder.length + 1)}`] = bytes
  }
  return { name: `${name}.zip`, bytes: zipSync(files, { level: 6 }) }
}

/** Largest design the API zips. */
const ZIP_MAX = 100 * 1024 * 1024

export const designHost = new URL(env.DESIGN_URL).host
/** The sandbox origin is its own host only when it differs from the API's. */
export const separateHost = designHost !== new URL(env.API_URL).host
if (!separateHost)
  console.warn(
    `Designs are served from the API's own host (${designHost}). Set DESIGN_URL to another host that points at this API, ideally on another domain.`,
  )

/** On the sandbox host, only designs, tools and widgets answer: nothing else of the API is reachable there. */
export const sandboxHostOnlyDesigns: MiddlewareHandler = async (c, next) => {
  if (
    separateHost &&
    c.req.header('host') === designHost &&
    !c.req.path.startsWith('/v/') &&
    !c.req.path.startsWith('/t/') &&
    !c.req.path.startsWith('/w/') &&
    !c.req.path.startsWith('/s/')
  )
    return c.text('Not found', 404)
  await next()
}

/**
 * Public CDNs of static files a design's script may fetch from: to inline fonts
 * and images when the viewer captures the page. Nothing there acts for anyone.
 */
export const STATIC_HOSTS = [
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
  'https://cdn.jsdelivr.net',
  'https://cdnjs.cloudflare.com',
  'https://unpkg.com',
  'https://esm.sh',
  'https://images.unsplash.com',
  'https://picsum.photos',
  'https://fastly.picsum.photos',
]

/**
 * What a design page may do: run its script and load scripts, styles, fonts and
 * images from anywhere, as a sandboxed document. It may not call other sites
 * (fetch, sockets), beyond public CDNs, or submit forms, so its script cannot
 * act on the API with a member's session, wherever the sandbox host is.
 */
const DESIGN_CSP = [
  'sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads',
  "default-src 'self' https: data: blob: 'unsafe-inline' 'unsafe-eval'",
  `connect-src 'self' data: blob: ${STATIC_HOSTS.join(' ')}`,
  "form-action 'none'",
  `frame-ancestors ${[...env.WEB_URL, ...env.SANDBOX_FRAME_ANCESTORS].join(' ')}`,
].join('; ')

/** The file a design's address asks for, under `prefix`: its parts in the folder, or null. */
export function askedFile(path: string, prefix: string) {
  let rest: string[]
  try {
    rest = path.slice(prefix.length).split('/').map(decodeURIComponent)
  } catch {
    return null
  }
  if (rest.some((part) => part === '..' || part === '.' || part.startsWith('.'))) return null
  if (rest.at(-1) === '') rest[rest.length - 1] = DESIGN_ENTRY
  return rest
}

/**
 * A file of a design's folder on the sandbox origin, its pages with the knobs' values. Its pages
 * also carry the bridge and their elements' numbers: the canvas around them (in the library, or
 * read-only behind a public link: `shared`, kept out of search engines) talks to them through it.
 */
async function serveDesignFile(
  c: Context,
  scope: Scope,
  folder: string,
  rest: string[],
  from: 'canvas' | 'shared',
) {
  const db = scoped(scope)
  const row = await libraryRow(db, [folder, ...rest].join('/'))
  if (!row) return c.text('Not found', 404)
  const html = row.contentType === 'text/html'
  const headers = {
    'content-type': row.contentType.startsWith('text/')
      ? `${row.contentType}; charset=utf-8`
      : row.contentType,
    'content-security-policy': DESIGN_CSP,
    'x-content-type-options': 'nosniff',
    // The address carries the token: never sent on to the sites a design loads from.
    'referrer-policy': 'no-referrer',
    // A sandboxed page's origin is opaque: its module scripts and fonts are cross-origin requests.
    'access-control-allow-origin': '*',
    // A page is numbered from its bytes of now: a cached one would number another version.
    'cache-control': html ? 'no-store' : 'private, max-age=60',
    ...(from === 'shared' && { 'x-robots-tag': 'noindex, nofollow' }),
  }
  // Any other file as it streams, by ranges: a video beside the page can be hundreds of MB.
  if (!html) return serveObject(c, fileKey(scope, row), headers)
  const page = await withKnobs(
    scope,
    db,
    folder,
    new TextDecoder().decode(await readLibraryFile(scope, row)),
    { file: rest.join('/'), sha256: row.sha256 },
  )
  return c.body(new TextEncoder().encode(page), 200, headers)
}

/** A design's files, under `/v/<token>/`: relative links resolve inside its folder. */
export const designFiles = new Hono().get('/:token/*', async (c) => {
  if (separateHost && c.req.header('host') !== designHost) return c.text('Not found', 404)
  const claim = readViewToken(c.req.param('token'))
  if (!claim) return c.text('This link has expired. Open the design again.', 410)
  const rest = askedFile(c.req.path, `/v/${c.req.param('token')}/`)
  if (!rest) return c.text('Not found', 404)
  return serveDesignFile(
    c,
    { organizationId: claim.o, workspaceId: claim.w },
    claim.p,
    rest,
    'canvas',
  )
})

/**
 * A shared design's files, under `/s/<share token>/` (src/library-shares.ts): as people see it,
 * with the bridge for the read-only canvas of the page at <web>/s/<token>, which frames them,
 * for as long as its link is on.
 */
export const sharedDesignFiles = new Hono().get('/:token/*', async (c) => {
  if (separateHost && c.req.header('host') !== designHost) return c.text('Not found', 404)
  const shared = await sharedRow(c.req.param('token'))
  const design = shared && shareKind(shared.document)
  if (!shared || design?.kind !== 'design')
    return c.text('This link is off or no longer exists.', 404)
  const rest = askedFile(c.req.path, `/s/${c.req.param('token')}/`)
  if (!rest) return c.text('Not found', 404)
  return serveDesignFile(c, shared.scope, design.folder, rest, 'shared')
})

/** A shared design's title and manifest, for the canvas its public link shows. */
export async function sharedDesign(scope: Scope, db: ScopedDb, folder: string) {
  const manifest = await readJson(
    scope,
    await libraryRow(db, `${folder}/${DESIGN_MANIFEST}`),
    DesignManifest,
  )
  return { title: manifest?.title || designName(folder), manifest: manifest ?? null }
}

/** A design's title for people: its `design.json` title, else its folder's name. */
export async function designTitle(scope: Scope, db: ScopedDb, folder: string) {
  const manifest = await readJson(
    scope,
    await libraryRow(db, `${folder}/${DESIGN_MANIFEST}`),
    DesignManifest,
  )
  return manifest?.title || designName(folder)
}

// ---------------------------------------------------------------------------
// Editing a design on the canvas
// ---------------------------------------------------------------------------

/** One edit of a file at a time in this process: each checks the version the last one made. */
const editing = new Map<string, Promise<unknown>>()
async function oneAtATime<T>(key: string, work: () => Promise<T>) {
  const before = editing.get(key) ?? Promise.resolve()
  const run = before.then(work, work)
  const settled = run.catch(() => undefined)
  editing.set(key, settled)
  try {
    return await run
  } finally {
    if (editing.get(key) === settled) editing.delete(key)
  }
}

/**
 * A person's changes to a page of a design, made on the canvas: spliced into
 * its HTML and saved as a new version by them. Refused when the page was saved
 * since they loaded it, since its elements may be numbered differently now.
 */
export async function editDesign(
  db: ScopedDb,
  scope: Scope,
  actor: Actor,
  input: DesignEdit,
): Promise<DesignEditResult> {
  const folder = input.path.replace(/\/+$/, '')
  if (designFolderOf(folder) !== folder)
    throw new HTTPException(400, { message: 'That is not a design folder' })
  const path = `${folder}/${input.file}`
  const first = await libraryRow(db, path)
  if (!first || first.contentType !== 'text/html')
    throw new HTTPException(404, { message: `The design has no page ${input.file}` })
  return oneAtATime(first.id, async () => {
    const row = await libraryRow(db, path)
    if (!row) throw new HTTPException(404, { message: `The design has no page ${input.file}` })
    if (row.sha256 !== input.sha256)
      throw new HTTPException(409, {
        message: `Someone saved ${input.file} meanwhile: it was reloaded, make the change again`,
      })
    const html = new TextDecoder().decode(await readLibraryFile(scope, row))
    let next: string
    try {
      next = applyEdits(html, input.ops)
    } catch (error) {
      if (error instanceof EditError) throw new HTTPException(400, { message: error.message })
      throw error
    }
    const saved = await saveLibraryFile(db, scope, actor, {
      path,
      bytes: new TextEncoder().encode(next),
      contentType: 'text/html',
    })
    await audit({
      ...scope,
      actor,
      action: 'design.edited',
      target: { type: 'document', id: saved.id },
      data: {
        folder,
        file: input.file,
        ops: [
          ...new Set(
            input.ops.map((o) => ('style' in o ? 'style' : 'text' in o ? 'text' : 'attrs')),
          ),
        ],
      },
    })
    return { sha256: saved.sha256, updatedAt: saved.updatedAt.toISOString() }
  })
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
/** Largest picture the canvas saves for the gallery. */
const THUMBNAIL_MAX = 2 * 1024 * 1024

/** The canvas's picture of a design's first board after a person's edits: the gallery's. */
export async function saveDesignThumbnail(
  db: ScopedDb,
  scope: Scope,
  actor: Actor,
  input: z.output<typeof SaveDesignThumbnail>,
) {
  const folder = input.path.replace(/\/+$/, '')
  if (designFolderOf(folder) !== folder || !(await libraryRow(db, `${folder}/${DESIGN_ENTRY}`)))
    throw new HTTPException(400, { message: 'That is not a design folder' })
  const path = `${folder}/${DESIGN_THUMBNAIL}`
  const isPng = (head: Uint8Array | null) =>
    head !== null && PNG_SIGNATURE.every((b, i) => head[i] === b)
  if (input.uploadId) {
    // Uploaded straight to the bucket by the canvas, and checked (uploads.ts).
    const upload = await readyUpload(db, { memberId: actor.id }, input.uploadId, 'library')
    const key = uploadBytesKey(scope, upload)
    if (upload.size > THUMBNAIL_MAX || !isPng(await readHead(key, PNG_SIGNATURE.length))) {
      await discardUpload(scope, upload.id)
      throw new HTTPException(400, { message: 'A PNG picture up to 2 MB' })
    }
    await saveLibraryFile(db, scope, actor, {
      path,
      contentType: 'image/png',
      upload: { key, size: upload.size, sha256: upload.sha256, text: '' },
    })
    await discardUpload(scope, upload.id)
    return
  }
  // The picture in the body: only without R2, in development.
  if (directUploads) throw new HTTPException(400, { message: 'Upload to the bucket' })
  const bytes = Buffer.from(input.png ?? '', 'base64')
  if (bytes.byteLength > THUMBNAIL_MAX || !isPng(bytes))
    throw new HTTPException(400, { message: 'A PNG picture up to 2 MB' })
  await saveLibraryFile(db, scope, actor, { path, bytes, contentType: 'image/png' })
}

/**
 * Files of a design a person changed since this thread last saved them (or,
 * never having saved them, since it started): a teammate asks before saving the
 * design, so it does not save over their edits unawares. The picture is the
 * canvas's to keep up to date, not an edit.
 */
export async function personEdits(
  db: ScopedDb,
  session: { id: string; createdAt: Date },
  path: string,
): Promise<DesignPersonEdit[]> {
  const folder = path.replace(/\/+$/, '')
  if (designFolderOf(folder) !== folder) return []
  const rows = (await designRows(db, folder)).filter(
    (r) => r.updatedByType === 'member' && r.path !== `${folder}/${DESIGN_THUMBNAIL}`,
  )
  if (rows.length === 0) return []
  const ours = await db.documentVersion.findMany({
    where: { documentId: { in: rows.map((r) => r.id) }, sessionId: session.id },
    select: { documentId: true, updatedAt: true },
  })
  // A version's last change: saves moments apart fold into one version (recordVersion).
  const lastSaved = (id: string) =>
    Math.max(
      session.createdAt.getTime(),
      ...ours.filter((v) => v.documentId === id).map((v) => v.updatedAt.getTime()),
    )
  const edited = rows.filter((r) => r.updatedAt.getTime() > lastSaved(r.id))
  const name = await actorNames(
    db,
    edited.map((r) => ({ type: 'member', id: r.updatedById! })),
  )
  return edited.map((r) => ({
    file: r.path.slice(folder.length + 1),
    by: name('member', r.updatedById)?.name ?? 'A person',
    at: r.updatedAt.toISOString(),
  }))
}

/**
 * A design a thread offered as one of the options in an options folder
 * (`a/x.options/b.design`), checked before the message that picks it is sent:
 * where it goes, and whether a design is there to replace.
 */
export async function checkPick(db: ScopedDb, threadId: string, path: string) {
  const folder = path.replace(/\/+$/, '')
  const options = designOptionsOf(folder)
  if (designFolderOf(folder) !== folder || !options)
    throw new HTTPException(400, { message: `"${folder}" is not one of a design's options` })
  const offers = await db.sessionEvent.findMany({
    where: {
      sessionId: threadId,
      type: 'tool.started',
      data: { path: ['toolName'], string_ends_with: OFFER_CHOICES_TOOL },
    },
    select: { data: true },
  })
  const offered = offers.some((e) =>
    Choices.safeParse((e.data as { input?: unknown }).input).data?.options.some(
      (o) => o.design?.replace(/\/+$/, '') === folder,
    ),
  )
  if (!offered) throw new HTTPException(400, { message: 'This thread did not offer that design' })
  const live = { kind: 'library' as const, deletedAt: null }
  if (!(await db.document.findFirst({ where: { ...live, path: `${folder}/${DESIGN_ENTRY}` } })))
    throw new HTTPException(409, { message: 'That option is no longer in the library' })
  const to = pickedDesignPath(options)
  if (await db.document.findFirst({ where: { ...live, path: to } }))
    throw new HTTPException(409, { message: `A file is already at ${to}` })
  const replaces = !!(await db.document.findFirst({
    where: { ...live, path: { startsWith: `${to}/` } },
  }))
  return { threadId, folder, options, to, replaces }
}

/**
 * Where a design is now: itself while it is there; for an option of an options
 * folder that has been picked from, the design it became, or the trash. Options
 * a teammate cleared by saving the design itself (no pick) lead to that design.
 */
export async function findDesign(db: ScopedDb, path: string): Promise<DesignWhere> {
  const folder = path.replace(/\/+$/, '')
  const here = { path: folder, trashed: false }
  const options = designOptionsOf(folder)
  if (!options) return here
  const live = { kind: 'library' as const, deletedAt: null }
  if (await db.document.findFirst({ where: { ...live, path: `${folder}/${DESIGN_ENTRY}` } }))
    return here
  const to = pickedDesignPath(options)
  const last = await db.auditEntry.findFirst({
    where: { action: 'design.picked', targetId: to },
    orderBy: { at: 'desc' },
  })
  const pick = last?.data as { from?: string; to?: string } | undefined
  // The options folder trashed after the last pick (a pick trashes it before it
  // is recorded): a later round, settled by saving the design itself. The audit
  // outlives the trash.
  const cleared =
    last &&
    (await db.auditEntry.findFirst({
      where: { action: 'library.folder_trashed', targetId: options, at: { gt: last.at } },
      select: { at: true },
    }))
  if (!last || !pick?.to || cleared) {
    const settled = await db.document.findFirst({
      where: { ...live, path: `${to}/${DESIGN_ENTRY}` },
    })
    return settled ? { path: to, trashed: false } : here
  }
  return pick.from === folder ? { path: pick.to, trashed: false } : { ...here, trashed: true }
}

/**
 * The options offered with a design, it included, in the order offered (a, b,
 * c…), each with its title: none when it is not an option. Only those that
 * have a page.
 */
export async function listDesignOptions(
  db: ScopedDb,
  scope: Scope,
  path: string,
): Promise<DesignOption[]> {
  const folder = designFolderOf(path)
  const options = folder && designOptionsOf(folder)
  if (!options) return []
  const rows = await db.document.findMany({
    where: { kind: 'library', deletedAt: null, path: { startsWith: `${options}/` } },
    orderBy: { path: 'asc' },
  })
  const designs = new Map<string, (typeof rows)[number] | null>()
  for (const row of rows) {
    const design = designFolderOf(row.path)
    if (!design || designOptionsOf(design) !== options) continue
    if (row.path === `${design}/${DESIGN_ENTRY}` && !designs.has(design)) designs.set(design, null)
  }
  for (const row of rows) {
    const design = designFolderOf(row.path)
    if (design && designs.has(design) && row.path === `${design}/${DESIGN_MANIFEST}`)
      designs.set(design, row)
  }
  return Promise.all(
    [...designs].map(async ([design, manifest]) => ({
      path: design,
      title: (await readJson(scope, manifest, DesignManifest))?.title ?? null,
    })),
  )
}

/**
 * Make the picked option the design: its files are copied there, over the
 * design it replaces, if any (whose earlier versions the library keeps, and
 * whose files the option lacks go to the trash). The options stay, so the
 * thread still shows each of them and the person can change their mind.
 */
export async function applyPick(
  db: ScopedDb,
  scope: Scope,
  actor: Actor,
  pick: Awaited<ReturnType<typeof checkPick>>,
) {
  const live = { kind: 'library' as const, deletedAt: null }
  const files = await db.document.findMany({
    where: { ...live, path: { startsWith: `${pick.folder}/` } },
    select: {
      id: true,
      path: true,
      objectKey: true,
      contentType: true,
      size: true,
      sha256: true,
      text: true,
    },
  })
  const copied = new Set<string>()
  for (const file of files) {
    const path = pick.to + file.path.slice(pick.folder.length)
    // Copied inside the bucket, never read here: a design's assets can be large. Saved from the
    // thread, as its teammate's own saves are: the design is not a person's edit that its next
    // save_design would stop at (personEdits).
    const upload = {
      key: fileKey(scope, file),
      size: file.size,
      sha256: file.sha256,
      text: file.text,
    }
    await saveLibraryFile(
      db,
      scope,
      actor,
      { path, upload, contentType: file.contentType },
      { sessionId: pick.threadId },
    )
    copied.add(path)
  }
  if (pick.replaces) {
    const stale = await db.document.findMany({
      where: { ...live, path: { startsWith: `${pick.to}/` } },
      select: { id: true, path: true },
    })
    for (const file of stale.filter((f) => !copied.has(f.path)))
      await trashLibraryFile(db, scope, actor, file.id)
  }
  await audit({
    ...scope,
    actor,
    action: 'design.picked',
    target: { type: 'library_folder', id: pick.to },
    data: { from: pick.folder, to: pick.to, replaced: pick.replaces },
  })
}
