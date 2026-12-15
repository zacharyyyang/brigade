// library_fetch, and search_workspace's word on a file kept off this computer.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'brigade-library-fetch-tool-'))
process.env.BRIGADE_HOME = home
after(() => rm(home, { recursive: true, force: true }))
const { libraryTools } = await import('../src/harness/tools.js')
const { STAND_IN } = await import('../src/library.js')

const mirror = join(home, 'mirror')
const asked: string[] = []
const toolsWith = (fetchFile?: (path: string) => Promise<string>, hits: unknown[] = []) =>
  libraryTools({
    access: 'read',
    libraryDir: mirror,
    readFile: async () => Buffer.from(''),
    stageFile: async () => {
      throw new Error('not here')
    },
    listFiles: async () => [],
    renderDesign: async () => ({ screenshots: [], errors: [] }),
    call: async () => hits,
    ...(fetchFile ? { fetchFile } : {}),
  })
const fetchFile = async (path: string) => {
  asked.push(path)
  return `${mirror}/${path}`
}
const run = (tool: { execute?: unknown }, input: unknown) =>
  (tool.execute as (input: unknown, options: unknown) => Promise<unknown>)(input, {
    toolCallId: 'c1',
    messages: [],
  })

test('library_fetch takes a library path, its path in the mirror or its stand-in', async () => {
  const tool = toolsWith(fetchFile).library_fetch!
  assert.deepEqual(await run(tool, { path: 'Projects/X/launch.mp4' }), {
    file: `${mirror}/Projects/X/launch.mp4`,
  })
  await run(tool, { path: `${mirror}/Projects/X/launch.mp4` })
  await run(tool, { path: `${mirror}/Projects/X/launch.mp4${STAND_IN}` })
  await run(tool, { path: '/Projects/X/launch.mp4' })
  assert.deepEqual(asked, Array(4).fill('Projects/X/launch.mp4'))
})

test('without a way to fetch, there is no library_fetch', () => {
  assert.equal(toolsWith().library_fetch, undefined)
})

test('search_workspace says to fetch a file kept off this computer, and only that one', async () => {
  await mkdir(join(mirror, 'Projects'), { recursive: true })
  await writeFile(join(mirror, `Projects/launch.mp4${STAND_IN}`), 'note')
  await writeFile(join(mirror, 'Projects/notes.md'), 'notes')
  const hits = [
    { kind: 'library', path: 'Projects/launch.mp4' },
    { kind: 'library', path: 'Projects/notes.md' },
  ]
  const [video, notes] = (await run(toolsWith(fetchFile, hits).search_workspace!, {
    query: 'launch',
  })) as Record<string, unknown>[]
  assert.equal(video!.file, `${mirror}/Projects/launch.mp4`)
  assert.match(String(video!.note), /library_fetch/)
  assert.equal(notes!.note, undefined)
  const [plain] = (await run(toolsWith(undefined, hits).search_workspace!, {
    query: 'launch',
  })) as Record<string, unknown>[]
  assert.equal(plain!.note, undefined)
})

test('a path in the mirror is taken on Windows too, whatever its case and slashes', async () => {
  const { libraryPathOf } = await import('../src/harness/tools.js')
  const { win32, posix } = await import('node:path')
  const dir = 'C:\\Users\\me\\.brigade\\library\\bt-riley'
  assert.equal(
    libraryPathOf(`${dir}\\Projects\\X\\launch.mp4`, dir, win32),
    'Projects/X/launch.mp4',
  )
  assert.equal(
    libraryPathOf(
      `c:\\users\\me\\.brigade\\library\\bt-riley\\Projects\\X\\launch.mp4${STAND_IN}`,
      dir,
      win32,
    ),
    'Projects/X/launch.mp4',
  )
  assert.equal(libraryPathOf('Projects\\X\\launch.mp4', dir, win32), 'Projects/X/launch.mp4')
  assert.equal(libraryPathOf('Projects/X/launch.mp4', dir, win32), 'Projects/X/launch.mp4')
  assert.equal(
    libraryPathOf('/Projects/X/launch.mp4', '/var/lib/x', posix),
    'Projects/X/launch.mp4',
  )
})
