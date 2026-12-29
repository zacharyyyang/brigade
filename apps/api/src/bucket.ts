// The one bucket (Cloudflare R2, through its S3 API). Every key starts with
// the organization and workspace (spec hard constraint 5); callers pass a
// scope and a document id, never a path from request input.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { STORED_FILE_NAME } from '@brigade/contracts'
import { AwsClient } from 'aws4fetch'
import { env } from './config.js'
import { byteRange } from './byte-range.js'
import type { Scope } from './db.js'
import { fixedLength } from './platform/node.js'

const r2 =
  env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET
    ? {
        client: new AwsClient({
          accessKeyId: env.R2_ACCESS_KEY_ID,
          secretAccessKey: env.R2_SECRET_ACCESS_KEY,
          service: 's3',
          region: 'auto',
        }),
        base: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET}`,
      }
    : null

if (!r2) {
  if (process.env.NODE_ENV === 'production') throw new Error('Set R2_* to use the library')
  console.warn(`R2 is not configured: library files go to ${env.BUCKET_DIR}`)
}

const SAFE = /^[A-Za-z0-9_-]{1,64}$/

/**
 * The legacy bucket key of a library file's bytes, which every save overwrote: still where a file
 * not saved since objects per save came keeps them (`Document.objectKey` null).
 */
export function documentKey(scope: Scope, documentId: string) {
  for (const part of [scope.organizationId, scope.workspaceId, documentId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/library/${documentId}`
}

/** The bucket folder of a library file's objects, one per save (LibraryObject). */
export function libraryObjectsPrefix(scope: Scope, documentId: string) {
  for (const part of [scope.organizationId, scope.workspaceId, documentId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/library-objects/${documentId}/`
}

/** The bucket key of one save of a library file's bytes: written once, never changed. */
export function libraryObjectKey(scope: Scope, documentId: string, objectId: string) {
  if (!SAFE.test(objectId)) throw new Error('Invalid bucket key part')
  return `${libraryObjectsPrefix(scope, documentId)}${objectId}`
}

/** The legacy bucket key of a saved version of a library file (`DocumentVersion.objectKey` null). */
export function versionKey(scope: Scope, versionId: string) {
  for (const part of [scope.organizationId, scope.workspaceId, versionId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/library-versions/${versionId}`
}

/** The bucket key of an attachment's bytes: a file given to a thread. */
export function attachmentKey(scope: Scope, attachmentId: string) {
  for (const part of [scope.organizationId, scope.workspaceId, attachmentId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/attachments/${attachmentId}`
}

/** The bucket key of a file put in a document from the editor. */
export function assetKey(scope: Scope, assetId: string) {
  for (const part of [scope.organizationId, scope.workspaceId, assetId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/assets/${assetId}`
}

/** The bucket key of an image or font of a member's theme (src/themes.ts). */
export function themeFileKey(scope: Scope, fileId: string) {
  for (const part of [scope.organizationId, scope.workspaceId, fileId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/theme-files/${fileId}`
}

/** The bucket key of a project's logo: one per project, replaced by a new one. */
export function projectLogoKey(scope: Scope, projectId: string) {
  for (const part of [scope.organizationId, scope.workspaceId, projectId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/project-logos/${projectId}`
}

/** The bucket key of a version of a workspace's logo ("k2x9f1.png"): a new one gets a key of its own. */
export function workspaceLogoKey(scope: Scope, version: string) {
  for (const part of [scope.organizationId, scope.workspaceId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  if (!/^[a-z0-9]{1,16}\.[a-z]{2,4}$/.test(version)) throw new Error('Invalid logo version')
  return `${scope.organizationId}/${scope.workspaceId}/workspace-logos/${version}`
}

/**
 * The bucket key of a version of a person's chosen picture ("k2x9f1.png"), in the workspace they
 * chose it in: a new one gets a key of its own.
 */
export function userAvatarKey(scope: Scope, userId: string, version: string) {
  for (const part of [scope.organizationId, scope.workspaceId, userId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  if (!/^[a-z0-9]{1,16}\.[a-z]{2,4}$/.test(version)) throw new Error('Invalid avatar version')
  return `${scope.organizationId}/${scope.workspaceId}/avatars/${userId}/${version}`
}

/** The bucket key of a skill's file, by its SHA-256: the same bytes are kept once. */
export function skillFileKey(scope: Scope, sha256: string) {
  for (const part of [scope.organizationId, scope.workspaceId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/skill-files/${sha256}`
}

/** The bucket folder of everything a workspace holds: every key of it starts so. */
export function workspacePrefix(scope: Scope) {
  for (const part of [scope.organizationId, scope.workspaceId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/`
}

/** The bucket folder of the images and PDFs a thread's events refer to (event-files.ts). */
export function threadFilesPrefix(scope: Scope, sessionId: string) {
  for (const part of [scope.organizationId, scope.workspaceId, sessionId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/thread-files/${sessionId}/`
}

/** The bucket key of a file a thread's events refer to, by its name: `<sha256>.<ext>`. */
export function threadFileKey(scope: Scope, sessionId: string, name: string) {
  if (!STORED_FILE_NAME.test(name)) throw new Error('Invalid bucket key part')
  return `${threadFilesPrefix(scope, sessionId)}${name}`
}

/**
 * The bucket key of a part of a connected App's large answer (large-answers.ts). In the thread's
 * files folder: deleted with the thread, should its runner not remove it first.
 */
export function answerPartKey(scope: Scope, sessionId: string, answerId: string, part: number) {
  if (!SAFE.test(answerId) || !Number.isSafeInteger(part) || part < 0)
    throw new Error('Invalid bucket key part')
  return `${threadFilesPrefix(scope, sessionId)}answers/${answerId}/${part}`
}

/**
 * The bucket key of a chunk of a quiet thread's events, those from `firstSeq` to `lastSeq`, as the
 * run that wrote it (`attempt`) put it there (cold-events.ts). In the thread's files folder:
 * deleted with the thread, as its files are.
 */
export function coldEventsKey(
  scope: Scope,
  sessionId: string,
  firstSeq: number,
  lastSeq: number,
  attempt: string,
) {
  if (!Number.isSafeInteger(firstSeq) || !Number.isSafeInteger(lastSeq) || firstSeq < 1)
    throw new Error('Invalid bucket key part')
  if (lastSeq < firstSeq || !SAFE.test(attempt)) throw new Error('Invalid bucket key part')
  return `${threadFilesPrefix(scope, sessionId)}events/${firstSeq}-${lastSeq}.${attempt}.jsonl.gz`
}

/** The bucket key an upload's client PUTs to, with its signed URL (uploads.ts). */
export function uploadKey(scope: Scope, uploadId: string) {
  for (const part of [scope.organizationId, scope.workspaceId, uploadId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/uploads/${uploadId}`
}

/** The bucket folder of an upload's checked bytes (one object per completion that checked them). */
export function checkedUploadsPrefix(scope: Scope, uploadId: string) {
  for (const part of [scope.organizationId, scope.workspaceId, uploadId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/uploads-checked/${uploadId}/`
}

/**
 * The bucket key of an upload's bytes once checked: copied there from the very version read,
 * where no signed URL reaches, so a PUT replayed later cannot change what was checked. Each
 * completion copies to a key of its own (`attempt`); the one that marks the upload ready wins.
 */
export function checkedUploadKey(scope: Scope, uploadId: string, attempt: string) {
  if (!SAFE.test(attempt)) throw new Error('Invalid bucket key part')
  return `${checkedUploadsPrefix(scope, uploadId)}${attempt}`
}

/** The bucket folders of a workspace's uploads, to find what no upload's row names any more. */
export function uploadsPrefixes(scope: Scope) {
  for (const part of [scope.organizationId, scope.workspaceId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  const base = `${scope.organizationId}/${scope.workspaceId}`
  return [`${base}/uploads/`, `${base}/uploads-checked/`]
}

const REPO_PART = /^[a-z0-9_.-]{1,100}$/

/**
 * The bucket key of a thread's git backup: a bundle of what a teammate had not
 * pushed in one checkout, kept when GitHub would not take it.
 */
export function repoBackupKey(
  scope: Scope,
  backup: { repository: string; sessionId: string; teammateId: string; folder: string },
) {
  const [owner = '', name = ''] = backup.repository.split('/')
  for (const part of [scope.organizationId, scope.workspaceId, backup.sessionId, backup.teammateId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  for (const part of [owner, name, backup.folder])
    if (!REPO_PART.test(part) || part === '.' || part === '..')
      throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/repos/${owner}/${name}/${backup.sessionId}/${backup.teammateId}/${backup.folder}.bundle`
}

/** The bucket key of a thread folder a computer cleared to free disk, kept until the thread comes back. */
export function folderArchiveKey(scope: Scope, folder: { sessionId: string; teammateId: string }) {
  for (const part of [scope.organizationId, scope.workspaceId, folder.sessionId, folder.teammateId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/folders/${folder.sessionId}/${folder.teammateId}.tar.gz`
}

/**
 * The bucket key of a thread folder's backup (FolderBackup), encrypted by its computer. In the
 * thread's files folder: deleted with the thread, and a late upload too (BucketCleanup).
 */
export function folderBackupKey(scope: Scope, folder: { sessionId: string; teammateId: string }) {
  if (!SAFE.test(folder.teammateId)) throw new Error('Invalid bucket key part')
  return `${threadFilesPrefix(scope, folder.sessionId)}backups/${folder.teammateId}.bin`
}

/** The bucket key of a teammate's backup (TeammateBackup): its tasks, or its browser profile. */
export function teammateBackupKey(scope: Scope, teammateId: string, kind: 'tasks' | 'browser') {
  for (const part of [scope.organizationId, scope.workspaceId, teammateId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/teammate-backups/${teammateId}/${kind}.bin`
}

/** The bucket key of a shared browser profile's backup (BrowserProfileBackup). */
export function browserProfileBackupKey(scope: Scope, profileId: string) {
  for (const part of [scope.organizationId, scope.workspaceId, profileId])
    if (!SAFE.test(part)) throw new Error('Invalid bucket key part')
  return `${scope.organizationId}/${scope.workspaceId}/profile-backups/${profileId}/browser.bin`
}

/** What every encrypted backup starts with (the runner's sealed.ts): "BGE1". */
export const SEALED_MAGIC = [0x42, 0x47, 0x45, 0x31]

const url = (key: string) => `${r2!.base}/${key.split('/').map(encodeURIComponent).join('/')}`

/** Browsers can upload straight to the bucket: only with R2, not the local stand-in. */
export const directUploads = Boolean(r2)

/** How long a signed upload URL works. */
export const UPLOAD_URL_SECONDS = 10 * 60

/**
 * A short-lived URL a browser can PUT one object to, without credentials.
 * Size and type are signed: R2 refuses a body of any other length or type.
 */
export async function presignPut(key: string, size: number, contentType: string) {
  if (!r2) throw new Error('Direct uploads need R2')
  const headers = { 'content-type': contentType, 'content-length': String(size) }
  const signed = await r2.client.sign(`${url(key)}?X-Amz-Expires=${UPLOAD_URL_SECONDS}`, {
    method: 'PUT',
    headers,
    aws: { signQuery: true, allHeaders: true },
  })
  // The browser sets content-length itself; it only sends the type.
  return { url: signed.url, headers: { 'content-type': contentType } }
}

/**
 * Where a client PUTs one object: R2's signed URL, or without R2 (development only: production
 * refuses to start without it) a signed path of the API's stand-in, PUT /api/bucket (routes/bucket.ts),
 * which the client resolves against the API's address. Either takes exactly `size` bytes.
 */
export async function uploadTarget(key: string, size: number, contentType: string) {
  if (r2) return presignPut(key, size, contentType)
  const expires = String(Math.floor(Date.now() / 1000) + UPLOAD_URL_SECONDS)
  const query = new URLSearchParams({ key, size: String(size), type: contentType, expires })
  query.set('sig', localSignature(query))
  return { url: `/api/bucket?${query}`, headers: { 'content-type': contentType } }
}

const localSignature = (query: URLSearchParams) =>
  createHmac('sha256', `bucket-upload:${env.BETTER_AUTH_SECRET}`)
    .update(['key', 'size', 'type', 'expires'].map((k) => query.get(k) ?? '').join('\n'))
    .digest('hex')

/** What a signed path of the stand-in allows: the key and size, or null when it is not one, or expired. */
export function localUploadAllowed(query: URLSearchParams) {
  if (r2) return null
  const sig = Buffer.from(query.get('sig') ?? '', 'hex')
  const expected = Buffer.from(localSignature(query), 'hex')
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null
  if (Number(query.get('expires')) * 1000 < Date.now()) return null
  return {
    key: query.get('key')!,
    size: Number(query.get('size')),
    contentType: query.get('type')!,
  }
}

/**
 * Write a stream to the stand-in's folder, as it arrives: exactly `size` bytes, or nothing
 * (the object keeps what it held). Development only, without R2.
 */
export async function putLocalStream(key: string, body: ReadableStream<Uint8Array>, size: number) {
  if (r2) throw new Error('The stand-in is for development without R2')
  const file = join(env.BUCKET_DIR, key)
  await mkdir(dirname(file), { recursive: true })
  const partial = `${file}.${process.pid}-${Date.now()}.part`
  let read = 0
  const count = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) {
      read += chunk.byteLength
      if (read > size) throw new Error('More bytes than signed for')
      out.enqueue(chunk)
    },
  })
  try {
    await pipeline(Readable.fromWeb(body.pipeThrough(count) as never), createWriteStream(partial))
    if (read !== size) throw new Error(`${read} bytes came, not ${size}`)
    await rename(partial, file)
  } catch (error) {
    await rm(partial, { force: true })
    throw error
  }
}

/** How long a signed download URL works. */
const DOWNLOAD_URL_SECONDS = 5 * 60

/**
 * A short-lived URL the browser can GET one object from, served with the
 * given type and disposition. The bucket answers range requests, so video
 * seeks without the API in the way. `seconds`: how long it works, when not the usual.
 * `signedAt`: when it counts from, when not now; the same time signs the same URL, which a
 * browser keeps in its cache (a theme's files, src/themes.ts).
 */
export async function presignGet(
  key: string,
  response: { contentType: string; disposition: string },
  seconds = DOWNLOAD_URL_SECONDS,
  signedAt?: Date,
) {
  if (!r2) throw new Error('Signed downloads need R2')
  const query = new URLSearchParams({
    'X-Amz-Expires': String(seconds),
    'response-content-type': response.contentType,
    'response-content-disposition': response.disposition,
  })
  const signed = await r2.client.sign(`${url(key)}?${query}`, {
    method: 'GET',
    aws: {
      signQuery: true,
      ...(signedAt ? { datetime: signedAt.toISOString().replace(/[:-]|\.\d{3}/g, '') } : {}),
    },
  })
  return { url: signed.url, seconds }
}

/** The object's size, or null when it is not there. Without reading it. */
export async function objectSize(key: string): Promise<number | null> {
  if (!r2)
    return stat(join(env.BUCKET_DIR, key)).then(
      (s) => s.size,
      () => null,
    )
  const response = await r2.client.fetch(url(key), { method: 'HEAD' })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`bucket head failed: ${response.status}`)
  return Number(response.headers.get('content-length'))
}

/**
 * The body's own bytes in an ArrayBuffer of their size. A Node Buffer under 4 KB
 * is a view into a shared 8 KB pool, and its `slice()` is another view: its
 * `.buffer` would upload the whole pool.
 */
export const exactBytes = (body: Uint8Array) => new Uint8Array(body).buffer

export async function putObject(key: string, body: Uint8Array, contentType: string) {
  if (!r2) {
    const file = join(env.BUCKET_DIR, key)
    await mkdir(dirname(file), { recursive: true })
    return writeFile(file, body)
  }
  const response = await r2.client.fetch(url(key), {
    method: 'PUT',
    body: exactBytes(body),
    headers: { 'content-type': contentType },
  })
  if (!response.ok) throw new Error(`bucket put failed: ${response.status}`)
}

/**
 * Put an object from a stream of exactly `size` bytes, never held whole: the bytes go on to the
 * bucket as they arrive (a signed PUT, whose length R2 checks).
 */
export async function putObjectStream(
  key: string,
  body: ReadableStream<Uint8Array>,
  size: number,
  contentType: string,
) {
  if (!r2) {
    const file = join(env.BUCKET_DIR, key)
    await mkdir(dirname(file), { recursive: true })
    return pipeline(Readable.fromWeb(body as never), createWriteStream(file))
  }
  const signed = await presignPut(key, size, contentType)
  const sized = fixedLength(body, size)
  const response = await fetch(signed.url, {
    method: 'PUT',
    headers: { ...signed.headers, ...sized.headers },
    body: sized.body,
    duplex: 'half',
  } as RequestInit)
  if (!response.ok) throw new Error(`bucket put failed: ${response.status}`)
}

/**
 * Copy an object to another key inside the bucket (S3 CopyObject): the API never holds its
 * bytes. With a type, the copy is stored with it. False when the source is not there.
 */
export async function copyObject(
  from: string,
  to: string,
  contentType?: string,
  /** Only the version of the source with this tag (openObject's): false when it changed since. */
  options: { ifMatch?: string } = {},
) {
  if (!r2) {
    const source = join(env.BUCKET_DIR, from)
    if (options.ifMatch !== undefined) {
      const found = await stat(source).catch(() => null)
      if (!found || localTag(found) !== options.ifMatch) return false
    }
    const target = join(env.BUCKET_DIR, to)
    await mkdir(dirname(target), { recursive: true })
    return copyFile(source, target).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false
        throw error
      },
    )
  }
  const bucket = new URL(r2.base).pathname
  const response = await r2.client.fetch(url(to), {
    method: 'PUT',
    headers: {
      'x-amz-copy-source': `${bucket}/${from.split('/').map(encodeURIComponent).join('/')}`,
      ...(options.ifMatch ? { 'x-amz-copy-source-if-match': options.ifMatch } : {}),
      ...(contentType
        ? { 'x-amz-metadata-directive': 'REPLACE', 'content-type': contentType }
        : {}),
    },
  })
  if (response.status === 404 || response.status === 412) {
    await response.body?.cancel()
    return false
  }
  // S3 may answer 200 with an error in the body when a copy fails part way.
  const body = await response.text()
  if (!response.ok || body.includes('<Error>'))
    throw new Error(`bucket copy failed: ${response.status} ${body.slice(0, 200)}`)
  return true
}

/** The stand-in's tag of a file: a PUT writes a new one (putLocalStream renames into place). */
const localTag = (found: { ino: number; mtimeMs: number; size: number }) =>
  `${found.ino}-${found.mtimeMs}-${found.size}`

/**
 * The object's bytes as they arrive, with the tag of the version read (its ETag): a copy
 * made with it (copyObject's ifMatch) is of these bytes, whatever a PUT did since. Null when
 * it is gone.
 */
export async function openObject(
  key: string,
): Promise<{ body: ReadableStream<Uint8Array>; etag: string } | null> {
  if (!r2) {
    const file = join(env.BUCKET_DIR, key)
    const found = await stat(file).catch(() => null)
    if (!found) return null
    return {
      body: Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>,
      etag: localTag(found),
    }
  }
  const response = await r2.client.fetch(url(key))
  if (response.status === 404) return null
  const etag = response.headers.get('etag')
  if (!response.ok || !response.body || !etag) {
    await response.body?.cancel()
    throw new Error(`bucket get failed: ${response.status}`)
  }
  return { body: response.body, etag }
}

/** The object's first bytes (up to `length`), or null when it is gone. */
export async function readHead(key: string, length: number): Promise<Uint8Array | null> {
  const part = await streamRange(key, `bytes=0-${length - 1}`)
  if (!part) return null
  // Past its end: an empty object.
  if (part.status === 416) return new Uint8Array(0)
  return new Uint8Array(await new Response(part.body).arrayBuffer())
}

/** The object's bytes, or null when it is gone. */
export async function getObject(key: string): Promise<Uint8Array | null> {
  if (!r2) return readFile(join(env.BUCKET_DIR, key)).catch(() => null)
  const response = await r2.client.fetch(url(key))
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`bucket get failed: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

/** The object's bytes as they arrive, or null when it is gone: for files too large to hold. */
export async function streamObject(key: string): Promise<ReadableStream<Uint8Array> | null> {
  if (!r2) {
    const file = join(env.BUCKET_DIR, key)
    if (!(await stat(file).catch(() => null))) return null
    return Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>
  }
  const response = await r2.client.fetch(url(key))
  if (response.status === 404) return null
  if (!response.ok || !response.body) throw new Error(`bucket get failed: ${response.status}`)
  return response.body
}

/**
 * Part of the object (`bytes=…`, one range) as it arrives, as the bucket answers it: from what it
 * holds now, not from a size recorded elsewhere (a file may have been replaced since). Null when
 * it is gone; 416 when the range is past its end.
 */
export async function streamRange(
  key: string,
  range: string,
): Promise<
  | { status: 206; body: ReadableStream<Uint8Array>; contentRange: string }
  | { status: 416; size: number | null }
  | null
> {
  if (!r2) {
    const file = join(env.BUCKET_DIR, key)
    const found = await stat(file).catch(() => null)
    if (!found) return null
    const part = byteRange(range, found.size)
    if (!part) return { status: 416, size: found.size }
    const [start, end] = part
    return {
      status: 206,
      body: Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream<Uint8Array>,
      contentRange: `bytes ${start}-${end}/${found.size}`,
    }
  }
  const response = await r2.client.fetch(url(key), { headers: { range } })
  if (response.status === 404) return null
  if (response.status === 416) {
    await response.body?.cancel()
    const size = Number(response.headers.get('content-range')?.match(/\/(\d+)$/)?.[1])
    return { status: 416, size: Number.isFinite(size) ? size : null }
  }
  const contentRange = response.headers.get('content-range')
  if (response.status !== 206 || !response.body || !contentRange) {
    await response.body?.cancel()
    throw new Error(`bucket get failed: ${response.status}`)
  }
  return { status: 206, body: response.body, contentRange }
}

/**
 * The keys of every object in a folder, such as `threadFilesPrefix`: it ends with a slash. With
 * a limit, at most that many: a workspace's whole folder may hold more than one request can delete.
 */
export async function listObjects(prefix: string, options: { limit?: number } = {}) {
  if (!prefix.endsWith('/')) throw new Error('List a folder')
  const limit = options.limit ?? Infinity
  if (!r2) {
    const root = join(env.BUCKET_DIR, prefix)
    const entries = await readdir(root, { withFileTypes: true, recursive: true }).catch(() => [])
    return entries
      .filter((e) => e.isFile() && !e.name.endsWith('.part'))
      .map((e) => `${prefix}${relative(root, join(e.parentPath, e.name)).split(sep).join('/')}`)
      .slice(0, limit)
  }
  const keys: string[] = []
  let token: string | undefined
  do {
    const query = new URLSearchParams({ 'list-type': '2', prefix })
    if (token) query.set('continuation-token', token)
    if (Number.isFinite(limit)) query.set('max-keys', String(Math.min(1000, limit - keys.length)))
    const response = await r2.client.fetch(`${r2.base}?${query}`)
    if (!response.ok) throw new Error(`bucket list failed: ${response.status}`)
    const xml = await response.text()
    for (const [, key] of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(unescapeXml(key!))
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
      ? unescapeXml(xml.match(/<NextContinuationToken>([^<]*)</)?.[1] ?? '') || undefined
      : undefined
  } while (token && keys.length < limit)
  return keys.slice(0, limit)
}

const unescapeXml = (text: string) =>
  text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')

export async function deleteObject(key: string) {
  if (!r2) return rm(join(env.BUCKET_DIR, key), { force: true })
  const response = await r2.client.fetch(url(key), { method: 'DELETE' })
  if (!response.ok && response.status !== 404)
    throw new Error(`bucket delete failed: ${response.status}`)
}
