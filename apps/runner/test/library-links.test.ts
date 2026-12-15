import assert from 'node:assert/strict'
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'brigade-library-links-'))
process.env.BRIGADE_HOME = home
after(() => rm(home, { recursive: true, force: true }))
const { place } = await import('../src/library.js')

async function setup(name: string) {
  const dir = join(home, name)
  const store = join(dir, 'store')
  const root = join(dir, 'mirror')
  await mkdir(store, { recursive: true })
  await mkdir(root, { recursive: true })
  const source = join(store, 'abc')
  await writeFile(source, 'bytes')
  return { source, root, target: join(root, 'Projects', 'video.mp4') }
}

const sameFile = async (a: string, b: string) => (await stat(a)).ino === (await stat(b)).ino

test('a new file is linked from the store', async () => {
  const { source, root, target } = await setup('new')
  assert.equal(await place(source, target, root, { current: false }), 'written')
  assert.ok(await sameFile(source, target))
})

test('a current file already linked is kept', async () => {
  const { source, root, target } = await setup('kept')
  await place(source, target, root, { current: false })
  assert.equal(await place(source, target, root, { current: true }), 'kept')
  assert.ok(await sameFile(source, target))
})

test('a current file that is a copy (a disk put back without its links) is linked again', async () => {
  const { source, root, target } = await setup('copy')
  await mkdir(join(root, 'Projects'), { recursive: true })
  await copyFile(source, target)
  assert.ok(!(await sameFile(source, target)))
  assert.equal(await place(source, target, root, { current: true }), 'relinked')
  assert.ok(await sameFile(source, target))
  assert.equal(await readFile(target, 'utf8'), 'bytes')
  assert.equal((await stat(source)).nlink, 2)
})

test('copies shared between two mirrors both come back to the store', async () => {
  const { source, root, target } = await setup('pair')
  const other = join(root, 'other.mp4')
  await mkdir(join(root, 'Projects'), { recursive: true })
  await copyFile(source, target)
  await link(target, other)
  await place(source, target, root, { current: true })
  await place(source, other, root, { current: true })
  assert.equal((await stat(source)).nlink, 3)
})

test('a current file gone from the mirror is written again', async () => {
  const { source, root, target } = await setup('gone')
  assert.equal(await place(source, target, root, { current: true }), 'written')
  assert.ok(await sameFile(source, target))
})

test(
  'a copy it cannot replace (a folder it may not write in) is kept, with no link left over',
  {
    skip:
      process.platform === 'win32'
        ? 'Windows ignores read-only on folders'
        : process.getuid?.() === 0 && 'root writes in any folder',
  },
  async () => {
    const { source, root, target } = await setup('locked')
    const folder = join(root, 'Projects')
    await mkdir(folder, { recursive: true })
    await copyFile(source, target)
    await chmod(folder, 0o550)
    try {
      assert.equal(await place(source, target, root, { current: true }), 'kept')
      assert.ok(!(await sameFile(source, target)))
      assert.deepEqual(
        (await readdir(root)).filter((name) => name.startsWith('.tmp-')),
        [],
      )
      assert.equal((await stat(source)).nlink, 1)
    } finally {
      await chmod(folder, 0o750)
    }
  },
)
