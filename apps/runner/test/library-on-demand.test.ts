// Videos, audio and files over 100 MB stay off a computer until a teammate fetches one
// (library_fetch): a stand-in says so in the mirror. A fetched one stays a week after its last use.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'brigade-library-on-demand-'))
process.env.BRIGADE_HOME = home
after(() => rm(home, { recursive: true, force: true }))
const { Library, LIBRARY_DIR, libraryDirFor, onDemand, STAND_IN, KEEP_FETCHED_MS } =
  await import('../src/library.js')

const STORE = join(LIBRARY_DIR, '.files')
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
type File = { id: string; path: string; sha256: string; size: number }
const bytesById = new Map<string, string>()
const file = (path: string, text: string, size = text.length): File => {
  const id = `id-${path}`
  bytesById.set(id, text)
  return { id, path, sha256: sha(text), size }
}

type Manifest = {
  files: File[]
  memory: { workspace: string; teammates: Record<string, string> }
  access: {
    teammates: { id: string; library: 'read' | 'read_write' }[]
    folders: { path: string; restricted: boolean; grants: Record<string, 'read' | 'read_write'> }[]
  }
}
const manifestOf = (files: File[], folders: Manifest['access']['folders'] = []): Manifest => ({
  files,
  memory: { workspace: '', teammates: {} },
  access: {
    teammates: [
      { id: 'riley', library: 'read' },
      { id: 'cody', library: 'read' },
    ],
    folders,
  },
})

/** Files downloaded, by id; ids answered with a 500. */
let downloads: string[] = []
let failing = new Set<string>()
let served = manifestOf([])
globalThis.fetch = (async (url: URL | string) => {
  const path = new URL(String(url)).pathname
  if (path === '/runner/library') return Response.json(served)
  const id = decodeURIComponent(path.split('/').pop()!)
  if (failing.has(id)) return new Response('no', { status: 500 })
  downloads.push(id)
  return new Response(bytesById.get(id) ?? '')
}) as typeof fetch

const newLibrary = () => new Library({ apiUrl: 'http://api.test', token: 't' } as never)
const views = async () =>
  JSON.parse(await readFile(join(home, 'state', 'library-views.json'), 'utf8')) as Record<
    string,
    Record<string, string>
  >
const missing = (path: string) =>
  stat(path).then(
    () => false,
    () => true,
  )

beforeEach(async () => {
  await rm(LIBRARY_DIR, { recursive: true, force: true })
  await rm(join(home, 'state'), { recursive: true, force: true })
  downloads = []
  failing = new Set()
})

test('which files are kept on demand', () => {
  assert.equal(onDemand({ path: 'Projects/x/launch.mp4', size: 10 }), true)
  assert.equal(onDemand({ path: 'Projects/x/voice.M4A', size: 10 }), true)
  assert.equal(onDemand({ path: 'Projects/x/dump.zip', size: 200 * 1024 * 1024 }), true)
  assert.equal(onDemand({ path: 'Projects/x/notes.md', size: 10 }), false)
  assert.equal(onDemand({ path: 'Projects/x/cover.png', size: 10 }), false)
  // A design's or an app's page loads its files by path: its folder is mirrored whole.
  assert.equal(onDemand({ path: 'Projects/x/home.design/hero.mp4', size: 10 }), false)
  assert.equal(onDemand({ path: 'Library/clips.webapp/intro.mp4', size: 10 }), false)
})

test('a video is not downloaded: a stand-in says how to fetch it, the rest is mirrored', async () => {
  const video = file('Projects/launch.mp4', 'video bytes')
  const notes = file('Projects/notes.md', 'notes')
  const hero = file('Projects/home.design/hero.mp4', 'hero bytes')
  served = manifestOf([video, notes, hero])
  const library = newLibrary()
  const root = await library.view('riley')

  assert.equal(await readFile(join(root, 'Projects/notes.md'), 'utf8'), 'notes')
  assert.equal(await readFile(join(root, 'Projects/home.design/hero.mp4'), 'utf8'), 'hero bytes')
  assert.ok(await missing(join(root, 'Projects/launch.mp4')))
  const note = await readFile(join(root, `Projects/launch.mp4${STAND_IN}`), 'utf8')
  assert.match(note, /library_fetch/)
  assert.match(note, /"Projects\/launch\.mp4"/)
  assert.deepEqual(downloads.sort(), [notes.id, hero.id].sort())
  assert.ok(await missing(join(STORE, video.sha256)), 'its bytes are not on this computer')
  assert.equal((await views()).riley?.['Projects/launch.mp4'], 'remote')
})

test('a fetch downloads it once, in place of its stand-in, for every mirror that may read it', async () => {
  const video = file('Projects/launch.mp4', 'video bytes')
  served = manifestOf([video])
  const library = newLibrary()
  const riley = await library.view('riley')
  const cody = await library.view('cody')

  const path = await library.fetch('riley', 'Projects/launch.mp4')
  assert.equal(path, join(riley, 'Projects/launch.mp4'))
  assert.equal(await readFile(path, 'utf8'), 'video bytes')
  assert.ok(await missing(`${path}${STAND_IN}`))
  assert.deepEqual(downloads, [video.id])
  // Cody's mirror links the same bytes: no second copy.
  const codys = join(cody, 'Projects/launch.mp4')
  assert.equal((await stat(codys)).ino, (await stat(path)).ino)
  assert.equal((await stat(join(STORE, video.sha256))).ino, (await stat(path)).ino)

  // Later syncs keep it, without downloading it again.
  await library.sync()
  assert.equal(await readFile(path, 'utf8'), 'video bytes')
  assert.deepEqual(downloads, [video.id])
})

test('a file the teammate may not read is not fetched', async () => {
  const secret = file('Secret/cut.mp4', 'secret bytes')
  served = manifestOf([secret], [{ path: 'Secret', restricted: true, grants: { cody: 'read' } }])
  const library = newLibrary()
  await library.view('riley')
  await assert.rejects(library.fetch('riley', 'Secret/cut.mp4'), /No library file you may read/)
  await assert.rejects(library.fetch('riley', '../../etc/passwd'), /No library file you may read/)
  assert.deepEqual(downloads, [])
})

test('a download that fails leaves the stand-in and the rest of the sync', async () => {
  const video = file('Projects/launch.mp4', 'video bytes')
  served = manifestOf([video])
  const library = newLibrary()
  const root = await library.view('riley')
  failing.add(video.id)
  const notes = file('Projects/notes.md', 'notes')
  served = manifestOf([video, notes])
  await assert.rejects(library.fetch('riley', 'Projects/launch.mp4'), /Could not download/)
  assert.equal(await readFile(join(root, 'Projects/notes.md'), 'utf8'), 'notes')
  assert.ok(await stat(join(root, `Projects/launch.mp4${STAND_IN}`)))
  assert.deepEqual(await readdir(STORE).then((n) => n.filter((x) => x.startsWith('.tmp-'))), [])

  failing.clear()
  assert.equal(
    await readFile(await library.fetch('riley', 'Projects/launch.mp4'), 'utf8'),
    'video bytes',
  )
})

test('a fetched file unused for a week goes back to its stand-in, its bytes freed', async () => {
  const video = file('Projects/launch.mp4', 'video bytes')
  served = manifestOf([video])
  const library = newLibrary()
  const root = await library.view('riley')
  const path = await library.fetch('riley', 'Projects/launch.mp4')

  // Read 3 days ago: kept.
  const old = (ms: number) => new Date(Date.now() - ms)
  const age = async (ms: number) => {
    await writeFile(
      join(home, 'state', 'library-fetched.json'),
      JSON.stringify({ [video.sha256]: Date.now() - ms }),
    )
    await utimes(join(STORE, video.sha256), old(ms), old(ms))
  }
  await age(3 * 24 * 60 * 60_000)
  await library.sync()
  assert.equal(await readFile(path, 'utf8'), 'video bytes')

  await age(KEEP_FETCHED_MS + 60_000)
  await library.sync()
  assert.ok(await missing(path))
  assert.ok(await stat(join(root, `Projects/launch.mp4${STAND_IN}`)))
  assert.ok(await missing(join(STORE, video.sha256)))
  assert.equal((await views()).riley?.['Projects/launch.mp4'], 'remote')
})

test('a mirror from before keeps a video read this week and frees the others', async () => {
  const recent = file('Projects/recent.mp4', 'recent bytes')
  const stale = file('Projects/stale.mp4', 'stale bytes')
  // As the runner before this left it: both linked from the store and in the index.
  const root = libraryDirFor('riley')
  await mkdir(join(root, 'Projects'), { recursive: true })
  await mkdir(STORE, { recursive: true })
  for (const f of [recent, stale]) {
    await writeFile(join(STORE, f.sha256), bytesById.get(f.id)!)
    await writeFile(join(root, f.path), bytesById.get(f.id)!)
  }
  const twoWeeks = new Date(Date.now() - 14 * 24 * 60 * 60_000)
  await utimes(join(STORE, stale.sha256), twoWeeks, twoWeeks)
  await mkdir(join(home, 'state'), { recursive: true })
  await writeFile(
    join(home, 'state', 'library-views.json'),
    JSON.stringify({ riley: { [recent.path]: recent.sha256, [stale.path]: stale.sha256 } }),
  )
  served = manifestOf([recent, stale])
  await newLibrary().sync()

  assert.equal(await readFile(join(root, recent.path), 'utf8'), 'recent bytes')
  assert.ok(await missing(join(root, stale.path)))
  assert.ok(await stat(join(root, `${stale.path}${STAND_IN}`)))
  assert.ok(await missing(join(STORE, stale.sha256)))
  assert.deepEqual(downloads, [])
})

test('a file kept off this computer that leaves the library takes its stand-in with it', async () => {
  const video = file('Projects/launch.mp4', 'video bytes')
  served = manifestOf([video])
  const library = newLibrary()
  const root = await library.view('riley')
  served = manifestOf([])
  await library.sync()
  assert.ok(await missing(join(root, `Projects/launch.mp4${STAND_IN}`)))
  assert.equal((await views()).riley?.['Projects/launch.mp4'], undefined)
})

test('a stand-in never takes the name of a library folder', async () => {
  const video = file('Projects/launch.mp4', 'video bytes')
  const notes = file(`Projects/launch.mp4${STAND_IN}/notes.md`, 'notes')
  served = manifestOf([video, notes])
  const library = newLibrary()
  const root = await library.view('riley')
  assert.equal(
    await readFile(join(root, `Projects/launch.mp4${STAND_IN}/notes.md`), 'utf8'),
    'notes',
  )
  await library.sync()
  assert.equal(
    await readFile(join(root, `Projects/launch.mp4${STAND_IN}/notes.md`), 'utf8'),
    'notes',
  )
})

test('an index cut short by a crash does not stop the syncs', async () => {
  const notes = file('Projects/notes.md', 'notes')
  served = manifestOf([notes])
  const library = newLibrary()
  const root = await library.view('riley')
  await writeFile(join(home, 'state', 'library-fetched.json'), '')
  await writeFile(join(home, 'state', 'library-views.json'), '{"riley": {"Proj')
  const more = file('Projects/more.md', 'more')
  served = manifestOf([notes, more])
  await library.sync()
  assert.equal(await readFile(join(root, 'Projects/more.md'), 'utf8'), 'more')
  assert.deepEqual(
    JSON.parse(await readFile(join(home, 'state', 'library-fetched.json'), 'utf8')),
    {},
  )
  assert.equal((await views()).riley?.['Projects/more.md'], more.sha256)
  assert.deepEqual(
    (await readdir(join(home, 'state'))).filter((n) => n.startsWith('.tmp-')),
    [],
  )
})

test('a download that failed is not tried again until asked again', async () => {
  const video = file('Projects/launch.mp4', 'video bytes')
  served = manifestOf([video])
  const library = newLibrary()
  await library.view('riley')
  failing.add(video.id)
  let tried = 0
  const fetchBefore = globalThis.fetch
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    if (String(url).includes('/runner/library/files/')) tried++
    return fetchBefore(url, init)
  }) as typeof fetch
  try {
    await assert.rejects(library.fetch('riley', 'Projects/launch.mp4'), /Could not download/)
    const after = tried
    await library.sync()
    await library.sync()
    assert.equal(tried, after, 'routine syncs leave it')
    failing.clear()
    await library.fetch('riley', 'Projects/launch.mp4')
    assert.equal(tried, after + 1)
  } finally {
    globalThis.fetch = fetchBefore
  }
})

test('a stand-in is never written under another spelling of a library file', async () => {
  const real = file(`Projects/Launch.mp4${STAND_IN}`, 'real notes')
  const video = file('Projects/launch.mp4', 'video bytes')
  served = manifestOf([real, video])
  const library = newLibrary()
  const root = await library.view('riley')
  // Names as listed, since a case-insensitive disk (Windows CI) finds either spelling.
  assert.deepEqual(await readdir(join(root, 'Projects')), [`Launch.mp4${STAND_IN}`])
  assert.equal(await readFile(join(root, `Projects/Launch.mp4${STAND_IN}`), 'utf8'), 'real notes')
  assert.equal(await readFile(join(STORE, real.sha256), 'utf8'), 'real notes')
})

test('a stand-in whose name a library file now has is left to that file when its video is fetched', async () => {
  const video = file('Projects/launch.mp4', 'video bytes')
  served = manifestOf([video])
  const library = newLibrary()
  const root = await library.view('riley')
  const real = file(`Projects/Launch.mp4${STAND_IN}`, 'real notes')
  served = manifestOf([real, video])
  await library.fetch('riley', 'Projects/launch.mp4')
  assert.deepEqual((await readdir(join(root, 'Projects'))).sort(), [
    `Launch.mp4${STAND_IN}`,
    'launch.mp4',
  ])
  assert.equal(await readFile(join(root, `Projects/Launch.mp4${STAND_IN}`), 'utf8'), 'real notes')
})

test("a stand-in replaces what is in its way, never writes into it: the store's bytes stay", async () => {
  const shared = file('Projects/other.md', 'shared bytes')
  const video = file('Projects/launch.mp4', 'video bytes')
  served = manifestOf([shared])
  const library = newLibrary()
  const root = await library.view('riley')
  // A link to the store's bytes where the stand-in goes (what a case-insensitive disk shows).
  await link(join(STORE, shared.sha256), join(root, `Projects/launch.mp4${STAND_IN}`))
  served = manifestOf([shared, video])
  await library.sync()
  assert.match(
    await readFile(join(root, `Projects/launch.mp4${STAND_IN}`), 'utf8'),
    /library_fetch/,
  )
  assert.equal(await readFile(join(STORE, shared.sha256), 'utf8'), 'shared bytes')
  assert.equal(await readFile(join(root, 'Projects/other.md'), 'utf8'), 'shared bytes')
})
