// A mirror left on disk that the runner's index no longer lists (a disk put back, Dec 4): the
// next sync takes it back, links its copies to the store and removes what is gone.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'brigade-library-adopt-'))
process.env.BRIGADE_HOME = home
after(() => rm(home, { recursive: true, force: true }))
const { Library, LIBRARY_DIR, libraryDirFor, leftOnDisk } = await import('../src/library.js')

const bytes = 'video bytes'
const sha = createHash('sha256').update(bytes).digest('hex')
type Manifest = {
  files: { id: string; path: string; sha256: string; size: number }[]
  memory: { workspace: string; teammates: Record<string, string> }
  access: {
    teammates: { id: string; library: 'read' | 'read_write' }[]
    folders: { path: string; restricted: boolean; grants: Record<string, 'read' | 'read_write'> }[]
  }
}
const manifest: Manifest = {
  files: [{ id: 'f1', path: 'Projects/deck.pdf', sha256: sha, size: bytes.length }],
  memory: { workspace: '', teammates: {} },
  access: { teammates: [{ id: 'rose', library: 'read' }], folders: [] },
}

const newLibrary = () => new Library({ apiUrl: 'http://api.test', token: 't' } as never)

async function withApi(served: Manifest, run: () => Promise<unknown>) {
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: URL | string) =>
    String(url).endsWith('/runner/library')
      ? Response.json(served)
      : new Response(bytes)) as typeof fetch
  try {
    await run()
  } finally {
    globalThis.fetch = realFetch
  }
}

const views = async () =>
  JSON.parse(await readFile(join(home, 'state', 'library-views.json'), 'utf8')) as Record<
    string,
    Record<string, string>
  >

test('a mirror the index lacks is taken back: copies linked, removed files gone', async () => {
  const root = libraryDirFor('rose')
  await mkdir(join(root, 'Projects'), { recursive: true })
  await writeFile(join(root, 'Projects', 'deck.pdf'), bytes) // a copy, not a link
  await writeFile(join(root, 'Projects', 'deleted.md'), 'gone from the library')
  await writeFile(join(root, '.tmp-left'), 'an interrupted write')

  assert.deepEqual(await leftOnDisk(root), { 'Projects/deck.pdf': '', 'Projects/deleted.md': '' })
  assert.equal(await leftOnDisk(join(home, 'nowhere')), undefined)

  await withApi(manifest, () => newLibrary().sync())

  const target = join(root, 'Projects', 'deck.pdf')
  const stored = join(LIBRARY_DIR, '.files', sha)
  assert.equal((await stat(target)).ino, (await stat(stored)).ino, 'linked to the store')
  assert.equal(await readFile(target, 'utf8'), bytes)
  await assert.rejects(stat(join(root, 'Projects', 'deleted.md')))
  assert.deepEqual(await views(), { rose: { 'Projects/deck.pdf': sha } })
})

const file = (path: string) => ({ id: path, path, sha256: sha, size: bytes.length })
const secret = (granted: string) => ({
  path: 'Secret',
  restricted: true,
  grants: { [granted]: 'read' as const },
})

test('a mirror taken back when its teammate is first asked for loses what it may no longer read', async () => {
  const root = libraryDirFor('cyber')
  await mkdir(join(root, 'Secret'), { recursive: true })
  await writeFile(join(root, 'Secret', 'note.md'), 'readable once')
  const served: Manifest = {
    files: [file('Secret/note.md')],
    memory: { workspace: '', teammates: {} },
    access: {
      teammates: [
        { id: 'cyber', library: 'read' },
        { id: 'other', library: 'read' },
      ],
      folders: [secret('other')],
    },
  }
  // view() asks for the teammate before the sync that fills its mirror.
  await withApi(served, () => newLibrary().view('cyber'))
  await assert.rejects(stat(join(root, 'Secret', 'note.md')))
  assert.deepEqual((await views()).cyber, {})
})

test('a folder of an old mirror where a file now goes neither stops the sync nor stays', async () => {
  const orphan = libraryDirFor('mark')
  await mkdir(join(orphan, 'Projects'), { recursive: true })
  await writeFile(join(orphan, 'Projects', 'old.md'), 'deleted since')
  const served: Manifest = {
    files: [file('Secret/note.md'), file('Projects')],
    memory: { workspace: '', teammates: {} },
    access: {
      teammates: [
        { id: 'neon', library: 'read' },
        { id: 'mark', library: 'read' },
      ],
      folders: [],
    },
  }
  const library = newLibrary()
  await withApi(served, () => library.view('neon'))
  const healthy = libraryDirFor('neon')
  assert.equal(await readFile(join(healthy, 'Secret', 'note.md'), 'utf8'), bytes)
  assert.equal(await readFile(join(orphan, 'Projects'), 'utf8'), bytes, 'the folder made way')

  // Revoked later: the healthy mirror, indexed in that same sync, loses the file.
  served.access.folders = [secret('mark')]
  await withApi(served, () => library.sync())
  await assert.rejects(stat(join(healthy, 'Secret', 'note.md')))
})

test('a file that cannot be placed is skipped, and the other mirrors are still indexed', async () => {
  const served: Manifest = {
    files: [file('Notes.md')],
    memory: { workspace: '', teammates: {} },
    access: {
      teammates: [
        { id: 'ada', library: 'read' },
        { id: 'bob', library: 'read' },
      ],
      folders: [],
    },
  }
  const library = newLibrary()
  await withApi(served, async () => {
    await library.view('ada')
    await library.view('bob')
  })
  // Then a folder no index knows appears where a new file goes.
  const blocked = libraryDirFor('ada')
  await mkdir(join(blocked, 'Report', 'inside'), { recursive: true })
  await writeFile(join(blocked, 'Report', 'inside', 'x'), 'in the way')
  served.files.push(file('Report'))
  await withApi(served, () => library.sync())

  const index = await views()
  assert.deepEqual(index.bob, { 'Notes.md': sha, Report: sha })
  assert.deepEqual(index.ada, { 'Notes.md': sha }, 'not placed, so not recorded')
  assert.deepEqual(
    (await readdir(blocked)).filter((n) => n.startsWith('.tmp-')),
    [],
    'no temporary file left',
  )
})

test(
  'a file that cannot be removed is kept for the next sync, and the other mirrors are still indexed',
  // POSIX permissions: Windows ignores a read-only folder, and root writes in one anyway.
  { skip: process.platform === 'win32' || process.getuid?.() === 0 },
  async () => {
    const orphan = libraryDirFor('rose2')
    const locked = join(orphan, 'Old')
    await mkdir(locked, { recursive: true })
    await writeFile(join(locked, 'gone.md'), 'deleted since')
    await chmod(locked, 0o550)
    try {
      const served: Manifest = {
        files: [file('Secret/note.md')],
        memory: { workspace: '', teammates: {} },
        access: {
          teammates: [
            { id: 'kim', library: 'read' },
            { id: 'rose2', library: 'read' },
          ],
          folders: [],
        },
      }
      const library = newLibrary()
      await withApi(served, () => library.view('kim'))
      const index = await views()
      assert.deepEqual(index.kim, { 'Secret/note.md': sha })
      assert.equal(index.rose2?.['Old/gone.md'], '', 'still to remove')

      // Revoked later: the healthy mirror, indexed in that same sync, loses the file.
      served.access.folders = [secret('rose2')]
      await withApi(served, () => library.sync())
      await assert.rejects(stat(join(libraryDirFor('kim'), 'Secret', 'note.md')))
    } finally {
      await chmod(locked, 0o750)
    }
  },
)
