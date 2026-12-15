// The workspace library, mirrored on this computer, and the memory teammates
// load. The API is the source; this copy follows it. Each teammate that runs
// here gets its own mirror, of only the folders it may read: hard links into
// one private store of the files' bytes, so a file is kept once however many
// teammates see it. On a cloud computer a teammate's mirror belongs to its
// Linux user's group (the root helper makes it), so no other teammate can open
// it; the store is the runner's alone.
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import {
  copyFile,
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { promisify } from 'node:util'
import { DESIGN_SUFFIX, libraryAccessFor, LibraryManifest, TOOL_SUFFIX } from '@brigade/contracts'
import { CLOUD, HOME, paths, type RunnerConfig } from './config.js'
import type { MemorySnapshot } from './memory-layers.js'
import { teammateUser } from './teammates.js'

/** Where the library is mirrored: a folder per teammate, and the store. */
export const LIBRARY_DIR = CLOUD ? '/var/lib/brigade/library' : join(HOME, 'library')
/** The files' bytes, by SHA-256. Never shown to a teammate except through its own mirror. */
const STORE = join(LIBRARY_DIR, '.files')
/** Fetch again now and then, in case a change notice was missed. */
const RESYNC_MS = 15 * 60_000

const run = promisify(execFile)

/** A teammate's own mirror of the library. */
export const libraryDirFor = (teammateId: string) => join(LIBRARY_DIR, teammateUser(teammateId))

type Index = Record<string, string> // path -> sha256 of the mirrored copy, or REMOTE
type Views = Record<string, Index> // teammate id -> its mirror

/**
 * Videos, audio and files over 100 MB are kept on a computer only once a teammate fetches one
 * (library_fetch): 128 of them were 97% of a workspace's library (5.8 GB of 6), read by few turns,
 * while its 700 text files were 10 MB. A design's or an app's own folder is mirrored whole, since
 * its page loads its files by path.
 */
const ON_DEMAND_TYPES = /\.(mp4|m4v|mov|webm|mkv|avi|mp3|m4a|wav|aac|ogg|oga|opus|flac)$/i
const ON_DEMAND_SIZE = 100 * 1024 * 1024
export function onDemand(file: { path: string; size: number }) {
  const whole = (part: string, suffix: string) =>
    part.endsWith(suffix) && part.length > suffix.length
  if (file.path.split('/').some((p) => whole(p, DESIGN_SUFFIX) || whole(p, TOOL_SUFFIX)))
    return false
  return ON_DEMAND_TYPES.test(file.path) || file.size > ON_DEMAND_SIZE
}
/** Beside a file kept off this computer, in its mirror: says so, and how to fetch it. */
export const STAND_IN = '.not-downloaded'
/** The index's mark for a file kept off this computer, its stand-in in its place. */
const REMOTE = 'remote'
/** A fetched file stays this long after it was last fetched or read, then goes until fetched again. */
export const KEEP_FETCHED_MS = 7 * 24 * 60 * 60_000
const standIn = (path: string) =>
  `This file is in the workspace library but not on this computer: ${path}\n` +
  'Videos, audio and files over 100 MB are downloaded only when needed. ' +
  `Call the library_fetch tool with path "${path}" to download it here, in place of this note.\n`

export class Library {
  private memory: LibraryManifest['memory'] = { workspace: '', teammates: {} }
  private running: Promise<void> | undefined
  private again = false
  private readonly viewsFile = join(paths.state, 'library-views.json')
  private readonly memoryFile = join(paths.state, 'memory.json')
  /** The mirror before protocol 13: every file, readable by every teammate. */
  private readonly legacyIndexFile = join(paths.state, 'library.json')
  /** Teammates asked for since the last sync wrote the views file. */
  private readonly added = new Set<string>()
  /** When each file kept on demand was last fetched, by its bytes' SHA-256. */
  private readonly fetchedFile = join(paths.state, 'library-fetched.json')
  /** Files kept on demand a teammate asked for since the last sync began: teammate id -> paths. */
  private asked = new Map<string, Set<string>>()
  /** Syncs begun, and the last that ended: a fetch waits for one begun after its ask. */
  private begun = 0
  private ended = 0

  constructor(private readonly config: RunnerConfig) {
    // Memory from the last sync, until the first one of this process.
    void readFile(this.memoryFile, 'utf8')
      .then((text) => (this.memory = LibraryManifest.shape.memory.parse(JSON.parse(text))))
      .catch(() => undefined)
    setInterval(() => void this.sync(), RESYNC_MS).unref()
  }

  /** The memory a teammate loads: the workspace's and its own, with projects' and every line's date. */
  memoryFor(teammateId: string): MemorySnapshot {
    return {
      workspace: this.memory.workspace,
      teammate: this.memory.teammates[teammateId] ?? '',
      ...(this.memory.projects ? { projects: this.memory.projects } : {}),
      ...(this.memory.lines ? { lines: this.memory.lines } : {}),
      ...(this.memory.tidied ? { tidied: this.memory.tidied } : {}),
    }
  }

  /**
   * A teammate's mirror, filled before the first thread it runs here. On a
   * cloud computer its Linux user must exist first.
   */
  async view(teammateId: string) {
    // A sync already running may have started before this teammate was asked for: then the next one.
    for (let tries = 0; tries < 3 && !(await this.readViews())[teammateId]; tries++) {
      this.added.add(teammateId)
      await this.sync()
    }
    return libraryDirFor(teammateId)
  }

  /** Bring the mirrors and memory up to date. Calls during a sync run once more after it. */
  sync(): Promise<void> {
    if (this.running) {
      this.again = true
      return this.running
    }
    const run = ++this.begun
    this.running = this.syncOnce()
      .catch((error) => console.warn(`library sync failed: ${String(error)}`))
      .finally(() => {
        this.ended = run
        this.running = undefined
        if (this.again) {
          this.again = false
          void this.sync()
        }
      })
    return this.running
  }

  /**
   * Download a file kept off this computer (a video, audio, a file over 100 MB) into the teammate's
   * mirror, if it may read it: its path there. It stays KEEP_FETCHED_MS after its last use.
   */
  async fetch(teammateId: string, path: string): Promise<string> {
    const asked = this.asked.get(teammateId) ?? new Set<string>()
    asked.add(path)
    this.asked.set(teammateId, asked)
    const after = this.begun
    for (let tries = 0; tries < 3 && this.ended <= after; tries++) await this.sync()
    const target = inside(libraryDirFor(teammateId), path)
    if (target && (await exists(target))) return target
    throw new Error(
      (await exists(`${target}${STAND_IN}`))
        ? `Could not download ${path} now; try again shortly`
        : `No library file you may read at ${path}`,
    )
  }

  /** When each file kept on demand was fetched; none from a file cut short (a write interrupted). */
  private async readFetched(): Promise<Record<string, number>> {
    const read = await readJson(this.fetchedFile)
    return Object.fromEntries(
      Object.entries(read ?? {}).filter(([, at]) => typeof at === 'number'),
    ) as Record<string, number>
  }

  private async readViews(): Promise<Views> {
    return ((await readJson(this.viewsFile)) as Views | undefined) ?? {}
  }

  private async syncOnce() {
    const manifest = LibraryManifest.parse(await this.get('/runner/library').then((r) => r.json()))
    this.memory = manifest.memory
    await mkdir(paths.state, { recursive: true, mode: 0o700 })
    await writeFile(this.memoryFile, JSON.stringify(manifest.memory), { mode: 0o600 })

    const views = await this.readViews()
    // A teammate asked for (its first thread here) takes back a mirror left on disk, as below.
    for (const id of this.added) views[id] ??= (await leftOnDisk(libraryDirFor(id))) ?? {}
    this.added.clear()
    try {
      await mkdir(LIBRARY_DIR, { recursive: true })
      await mkdir(STORE, { recursive: true, mode: 0o700 })
    } catch (error) {
      // On a cloud computer the folder comes from the root setup, which the API applies.
      return console.warn(`no library folder at ${LIBRARY_DIR} yet: ${String(error)}`)
    }
    await this.removeLegacy()

    // What each teammate may read. An API without access rules gives everyone everything.
    const access = manifest.access
    // A mirror on disk that the index lacks (a disk put back with mirrors the runner's state no
    // longer lists, as on Dec 4) is taken back: otherwise no sync reaches it until its teammate
    // runs here again, and it keeps its own copy of every file (5.6 GB for two teammates).
    // Its files enter the index with no known bytes, so each is linked to the store again, and
    // those the teammate may no longer read are removed.
    for (const teammate of access?.teammates ?? []) {
      if (views[teammate.id]) continue
      const found = await leftOnDisk(libraryDirFor(teammate.id))
      if (found) views[teammate.id] = found
    }
    const wanted = new Map<string, LibraryManifest['files']>()
    for (const teammateId of Object.keys(views)) {
      const teammate = access?.teammates.find((t) => t.id === teammateId)
      if (access && !teammate) {
        // Archived or deleted: its mirror goes.
        await rm(libraryDirFor(teammateId), { recursive: true, force: true }).catch(() => undefined)
        delete views[teammateId]
        continue
      }
      wanted.set(
        teammateId,
        manifest.files.filter(
          (f) =>
            !access || !teammate || libraryAccessFor(f.path, teammate, access.folders) !== 'none',
        ),
      )
    }

    // Files kept on demand that are here: asked for now, or fetched or read within KEEP_FETCHED_MS
    // (the store file's access time, shared by its links, tells a read). Kept for every mirror
    // that may read them, since a link costs nothing.
    const asked = this.asked
    this.asked = new Map()
    const now = Date.now()
    const fetchedAt = await this.readFetched()
    for (const [teammateId, files] of wanted)
      for (const f of files) if (asked.get(teammateId)?.has(f.path)) fetchedAt[f.sha256] = now
    const here = new Set<string>()
    for (const files of wanted.values())
      for (const f of files) {
        if (!onDemand(f) || here.has(f.sha256)) continue
        const read = await stat(join(STORE, f.sha256)).then(
          (s) => s.atimeMs,
          () => 0,
        )
        if (Math.max(fetchedAt[f.sha256] ?? 0, read) > now - KEEP_FETCHED_MS) here.add(f.sha256)
      }
    const local = (f: LibraryManifest['files'][number]) => !onDemand(f) || here.has(f.sha256)

    // The bytes every mirror needs, fetched once each.
    const needed = new Map<string, string>() // sha256 -> a file id to fetch it by
    for (const files of wanted.values())
      for (const f of files) if (local(f)) needed.set(f.sha256, f.id)
    let fetched = 0
    for (const [sha, id] of needed) {
      if (!this.onDemandSha(wanted, sha)) {
        // Any other file that cannot be fetched stops the sync, to be tried again whole, as before.
        if (await this.store(sha, id)) fetched++
        continue
      }
      // One kept on demand that cannot be fetched now stays a stand-in, and is not tried again
      // until a teammate asks for it again: a download failing late would hold up every sync.
      const stored = await this.store(sha, id).catch((error: unknown) => {
        console.warn(`library: could not fetch ${id}: ${String(error)}`)
        return undefined
      })
      if (stored === undefined) {
        here.delete(sha)
        needed.delete(sha)
      } else if (stored) fetched++
    }
    for (const sha of Object.keys(fetchedAt)) if (!here.has(sha)) delete fetchedAt[sha]

    let changed = 0
    let relinked = 0
    for (const [teammateId, files] of wanted) {
      const root = await this.viewRoot(teammateId).catch((error) => {
        console.warn(`library: no mirror for ${teammateId}: ${String(error)}`)
        return undefined
      })
      if (!root) continue
      const index = views[teammateId]!
      const placing: { file: LibraryManifest['files'][number]; target: string }[] = []
      const away: { file: LibraryManifest['files'][number]; target: string }[] = []
      // Every path the library has, files and the folders above them, in any case: a stand-in takes
      // none of them, since on a case-insensitive disk (a Mac, Windows) writing one under another
      // spelling would reach that file, a link to the store's bytes.
      const paths = new Set<string>()
      for (const f of files)
        for (
          let at = fold(f.path);
          at && !paths.has(at);
          at = at.slice(0, Math.max(0, at.lastIndexOf('/')))
        )
          paths.add(at)
      // Removes the stand-in this runner wrote for a path, if it is still there: on a
      // case-insensitive disk a library file of the same name in another spelling may have taken
      // its place, and stays.
      const dropStandIn = async (path: string, target: string) => {
        if (index[path] !== REMOTE) return
        const note = `${target}${STAND_IN}`
        const text = standIn(path)
        const ours = await stat(note).then(
          async (s) =>
            s.isFile() &&
            s.size === Buffer.byteLength(text) &&
            (await readFile(note, 'utf8')) === text,
          () => false,
        )
        if (ours) await rm(note, { force: true })
      }
      for (const file of files) {
        const target = inside(root, file.path)
        if (!target) continue
        if (local(file) && (await exists(join(STORE, file.sha256)))) placing.push({ file, target })
        // Kept off this computer (or not fetched yet): a stand-in, unless a library file has its name.
        else if (onDemand(file) && !paths.has(fold(`${file.path}${STAND_IN}`)))
          away.push({ file, target })
      }
      // What left the mirror goes first: a folder it emptied may now be a file's name, and on a
      // case-insensitive disk an old spelling must not remove the file just placed under the new one.
      // A file now kept off this computer goes too, its stand-in written below.
      const keep = new Set(placing.map(({ file }) => file.path))
      const remote = new Set(away.map(({ file }) => file.path))
      for (const path of Object.keys(index)) {
        if (keep.has(path) || (remote.has(path) && index[path] === REMOTE)) continue
        const target = inside(root, path)
        if (target) {
          // One that cannot be removed (a folder it may not write in) stays in the index, to be
          // tried again next sync, rather than stopping this one before any index is written.
          const removed = await Promise.all([
            rm(target, { force: true }),
            dropStandIn(path, target),
          ]).then(
            () => true,
            (error: unknown) => {
              console.warn(`library: could not remove ${path} for ${teammateId}: ${String(error)}`)
              return false
            },
          )
          if (!removed) continue
          await pruneEmpty(dirname(target), root)
        }
        delete index[path]
        changed++
      }
      for (const { file, target } of away) {
        if (index[file.path] === REMOTE) continue
        const written = await mkdir(dirname(target), { recursive: true, mode: 0o750 })
          // A new file put in place, never written into one there (which may be a link).
          .then(() => writeAtomic(`${target}${STAND_IN}`, standIn(file.path), 0o644))
          .then(
            () => true,
            (error: unknown) => {
              console.warn(
                `library: could not note ${file.path} for ${teammateId}: ${String(error)}`,
              )
              return false
            },
          )
        if (!written) continue
        index[file.path] = REMOTE
        changed++
      }
      for (const { file, target } of placing) {
        // One file that cannot be placed (a folder in its way) is skipped, not the whole sync:
        // the index of every mirror is still written, so later changes, removals included, reach them.
        const placed = await place(join(STORE, file.sha256), target, root, {
          current: index[file.path] === file.sha256,
        }).catch((error) => {
          console.warn(`library: could not place ${file.path} for ${teammateId}: ${String(error)}`)
          return 'kept' as const
        })
        if (placed === 'relinked') relinked++
        if (placed !== 'written') continue
        // Fetched: its stand-in goes, only if this runner wrote one.
        await dropStandIn(file.path, target).catch(() => undefined)
        index[file.path] = file.sha256
        changed++
      }
    }

    // Bytes no mirror uses any more.
    for (const name of await readdir(STORE).catch(() => [])) {
      if (!needed.has(name)) await rm(join(STORE, name), { force: true })
    }
    await writeAtomic(this.viewsFile, JSON.stringify(views))
    await writeAtomic(this.fetchedFile, JSON.stringify(fetchedAt))
    if (changed > 0 || fetched > 0)
      console.log(
        `library: ${fetched} file(s) fetched, ${changed} change(s) across ${wanted.size} teammate mirror(s)`,
      )
    if (relinked > 0)
      console.log(`library: ${relinked} copied file(s) linked to the store again, kept once`)
  }

  /** Whether bytes the mirrors want are a file kept on demand. */
  private onDemandSha(wanted: Map<string, LibraryManifest['files']>, sha: string) {
    for (const files of wanted.values())
      for (const f of files) if (f.sha256 === sha) return onDemand(f)
    return false
  }

  /** Put a file's bytes in the store, unless they are there. True when fetched. */
  private async store(sha: string, fileId: string) {
    if (!/^[0-9a-f]{64}$/.test(sha)) return false
    const target = join(STORE, sha)
    if (await exists(target)) return false
    // A large file comes as a redirect to the bucket, where fetch does not send the token.
    const response = await this.get(`/runner/library/files/${encodeURIComponent(fileId)}`)
    if (!response.body) throw new Error(`the file ${fileId} came with no bytes`)
    // Written as it arrives, never held whole: a file can be hundreds of MB.
    const tmp = join(STORE, `.tmp-${randomUUID()}`)
    const hash = createHash('sha256')
    try {
      await pipeline(
        Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
        async function* (chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            hash.update(chunk)
            yield chunk
          }
        },
        createWriteStream(tmp, { mode: 0o640 }),
      )
      if (hash.digest('hex') !== sha) {
        await rm(tmp, { force: true })
        return false // changed meanwhile
      }
      await rename(tmp, target)
    } catch (error) {
      await rm(tmp, { force: true })
      throw error
    }
    return true
  }

  /** A teammate's mirror folder: made by the root helper on a cloud computer, for its user's group. */
  private async viewRoot(teammateId: string) {
    const root = libraryDirFor(teammateId)
    if (await exists(root)) return root
    if (CLOUD)
      await run(
        'sudo',
        ['-n', '/usr/local/sbin/brigade-teammate', 'library-view', teammateUser(teammateId)],
        {
          cwd: '/',
        },
      )
    else await mkdir(root, { recursive: true, mode: 0o700 })
    return root
  }

  /** The single mirror runners kept before protocol 13: removed, files and index. */
  private async removeLegacy() {
    const legacy = await readFile(this.legacyIndexFile, 'utf8').then(
      (text) => JSON.parse(text) as Index,
      () => undefined,
    )
    if (!legacy) return
    for (const path of Object.keys(legacy)) {
      const target = inside(LIBRARY_DIR, path)
      if (!target) continue
      await rm(target, { force: true })
      await pruneEmpty(dirname(target), LIBRARY_DIR)
    }
    await rm(this.legacyIndexFile, { force: true })
    console.log('library: removed the shared mirror; each teammate now has its own')
  }

  private async get(path: string) {
    const response = await fetch(new URL(path, this.config.apiUrl), {
      headers: { authorization: `Bearer ${this.config.token}` },
    })
    if (!response.ok) throw new Error(`${path}: ${response.status}`)
    return response
  }

  /** Remove leftovers from an interrupted sync. */
  async cleanTemp() {
    const roots = [
      LIBRARY_DIR,
      STORE,
      ...Object.keys(await this.readViews()).map((id) => libraryDirFor(id)),
    ]
    for (const root of roots) {
      const names = await readdir(root).catch(() => [])
      await Promise.all(
        names.filter((n) => n.startsWith('.tmp-')).map((n) => rm(join(root, n), { force: true })),
      )
    }
  }
}

/**
 * Put the store's `source` at a mirror's `target`, as a hard link, so its bytes are kept once.
 * `current`: the mirror's index already has these bytes there. Then a target that is a copy
 * rather than the store's own file (a disk put back without its hard links, as when a cloud
 * computer was replaced on Nov 18, which kept one copy per teammate) is linked again; where
 * no link can be made, or it cannot replace the copy, it stays as it is, rather than being copied
 * once more each sync or stopping it.
 * 'written': the target is new or changed; 'relinked': a copy became a link; 'kept'.
 */
export async function place(
  source: string,
  target: string,
  root: string,
  { current }: { current: boolean },
): Promise<'written' | 'relinked' | 'kept'> {
  const there = current ? await stat(target).catch(() => undefined) : undefined
  if (there) {
    const bytes = await stat(source).catch(() => undefined)
    if (!bytes || (there.ino === bytes.ino && there.dev === bytes.dev)) return 'kept'
    // Only a saving: whatever stops it (no link here, a folder it may not write in) leaves the
    // copy, and the rest of the sync goes on.
    const tmp = join(root, `.tmp-${randomUUID()}`)
    try {
      await link(source, tmp)
      await rename(tmp, target)
      return 'relinked'
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined)
      return 'kept'
    }
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o750 })
  const tmp = join(root, `.tmp-${randomUUID()}`)
  await link(source, tmp).catch(() => copyFile(source, tmp))
  await rename(tmp, target).catch(async (error: unknown) => {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  })
  return 'written'
}

/** The path of a library path under `root`, or undefined if it would leave it. */
function inside(root: string, path: string) {
  const target = resolve(root, path)
  const rel = relative(root, target)
  return rel && !rel.startsWith('..') && !rel.startsWith('/') ? target : undefined
}

/**
 * The files of a mirror folder, by library path, each with no known bytes (''), so the next sync
 * places them again; undefined when there is no such folder. Left-over temporary files are not
 * library files.
 */
export async function leftOnDisk(root: string): Promise<Index | undefined> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(
    () => undefined,
  )
  if (!entries) return undefined
  const index: Index = {}
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.tmp-')) continue
    const path = relative(root, join(entry.parentPath, entry.name)).split(sep).join('/')
    index[path] = ''
  }
  return index
}

/** A path as a case-insensitive disk compares it. */
const fold = (path: string) => path.normalize('NFC').toLowerCase()

/** A JSON object from a file; none when it is missing or cut short. */
const readJson = (file: string) =>
  readFile(file, 'utf8')
    .then((text) => JSON.parse(text) as unknown)
    .then(
      (value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : undefined,
      () => undefined,
    )

/** Written whole or not at all: a file cut short by a crash never replaces the last one. */
async function writeAtomic(file: string, text: string, mode = 0o600) {
  const tmp = join(dirname(file), `.tmp-${randomUUID()}`)
  try {
    await writeFile(tmp, text, { mode })
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

/** Remove empty folders up to `root`. */
async function pruneEmpty(dir: string, root: string) {
  while (dir.startsWith(`${root}${sep}`)) {
    if ((await readdir(dir).catch(() => ['?'])).length > 0) return
    await rmdir(dir).catch(() => undefined)
    dir = dirname(dir)
  }
}
